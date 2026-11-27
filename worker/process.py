"""Gale Worker: HRRR GRIB2 -> one web-mercator PNG per layer per forecast hour.

One code path for every writer (KICKOFF item C): GitHub Actions runs it through
`worker/render_all.py`, volunteers run it through `process_packet` (Phase 1).

    render_image(variable, hour, size, run=...) -> R2 key

Keys are the same every run, so an upload is a pure overwrite: no deletes, no
lists. Old z/x/y tile objects stay in the bucket (deleting them costs Class A).

Layers (key = img/<variable>/fHH-<size>.png):
- temperature    TMP 2 m, f00-f18, palette PNG along temperature_ramp.txt
- precipitation  APCP surface hourly rate, f01-f18, palette PNG along precip_ramp.txt
- wind           UGRD+VGRD 10 m, f00-f18, RGBA PNG: R = u, G = v
                 (byte / 255 * 80 - 40 = m/s, same scale as the old wind-u/v tiles),
                 B = 0, A = 255 where both are valid, 0 = no data
- atmosphere     6 levels x 5 vars -> profile.bin (unchanged)

Sizes: `lo` for the overview zooms, `hi` for close zooms (frontend swaps at
IMG_HI_ZOOM). Extent lon -130..-60, lat 20..55, EPSG:3857, so a MapLibre `image`
source with these four corners lines up pixel for pixel.

PNG is written here with zlib (no Pillow): stdlib + numpy + GDAL CLI only.
"""

import struct
import subprocess
import os
import math
import shutil
import hashlib
import zlib
import numpy as np
from datetime import datetime, timezone, timedelta
from urllib.request import urlopen, Request
from urllib.error import URLError

RAMP_DIR = os.path.join(os.path.dirname(os.path.abspath(__file__)), "ramps")
WORK_DIR = "/tmp/gale-worker"
NOMADS_BASE = "https://nomads.ncep.noaa.gov/cgi-bin/filter_hrrr_2d.pl"
NOMADS_PRS = "https://nomads.ncep.noaa.gov/cgi-bin/filter_hrrr_prs.pl"
USER_AGENT = "Gale Weather (galeweather.com)"
MAX_FORECAST_HOUR = 18

# Image extent in lon/lat (the old pipeline warped to the same box before tiling).
IMG_LON_MIN, IMG_LAT_MIN, IMG_LON_MAX, IMG_LAT_MAX = -130.0, 20.0, -60.0, 55.0

SIZES = ("lo", "hi")
# ASSUMPTION: hi = 3600 px wide matches the old z6 tile resolution (360/(64*256) =
#   0.022 deg/px vs 70/3600 = 0.0194 deg/px), so close zooms look the same, at full
#   precision. lo exists only to keep the overview (default zoom) payload under
#   100 KB per layer-hour (KICKOFF item C). Measured on run 45934950608 (2026-11-27
#   02Z): lo 1000 px at full precision = temperature 151 KB, wind 460 KB, so lo is
#   850 px with 128 colour levels (temperature ~83 KB est.) and wind lo is 450 px
#   with 2-byte-step components (~82 KB est.; the old particle texture was 4 z3
#   tiles = ~398 px across this extent, so 450 px is still finer).
# KPI: the SIZE lines render_all.py prints; any lo over 100 KB = re-tune here.
# CHECK: every run prints them; re-measure if a ramp or the extent changes.
IMG_WIDTHS = {
    "temperature": {"lo": 850, "hi": 3600},
    "precipitation": {"lo": 850, "hi": 3600},
    "wind": {"lo": 450, "hi": 3600},
}
# Colour levels (palette layers) and component byte step (wind) per size
PALETTE_LEVELS = {"lo": 128, "hi": 255}
WIND_STEP = {"lo": 2, "hi": 1}

LAYERS = {
    # variable: (first forecast hour, kind)
    "temperature": (0, "palette"),
    "precipitation": (1, "palette"),
    "wind": (0, "uv"),
}
RAMP_FILES = {
    "temperature": "temperature_ramp.txt",
    "precipitation": "precip_ramp.txt",
}

# Wind component byte scale, shared with the frontend shaders (u = r * 80 - 40).
WIND_MIN, WIND_MAX = -40.0, 40.0

R_EARTH = 6378137.0


def merc_x(lon):
    return R_EARTH * math.radians(lon)


def merc_y(lat):
    return R_EARTH * math.log(math.tan(math.pi / 4 + math.radians(lat) / 2))


def image_size(variable: str, size: str) -> tuple[int, int]:
    """(width, height) of a layer's image; height keeps pixels square in mercator."""
    w = IMG_WIDTHS[variable][size]
    span_x = merc_x(IMG_LON_MAX) - merc_x(IMG_LON_MIN)
    span_y = merc_y(IMG_LAT_MAX) - merc_y(IMG_LAT_MIN)
    return w, int(round(w * span_y / span_x))


def image_key(variable: str, hour: int, size: str) -> str:
    return f"img/{variable}/f{hour:02d}-{size}.png"


def download(url: str, dest: str, label: str = "GRIB2"):
    """Download a file from URL to local path."""
    print(f"  Downloading {label}...")
    req = Request(url)
    req.add_header("User-Agent", USER_AGENT)
    with urlopen(req, timeout=180) as resp, open(dest, "wb") as f:
        total = 0
        while True:
            chunk = resp.read(65536)
            if not chunk:
                break
            f.write(chunk)
            total += len(chunk)
    print(f"  Downloaded {total / 1024:.0f} KB")


def run_cmd(args: list[str], label: str):
    """Run a subprocess, raising on failure."""
    print(f"  {label}...")
    result = subprocess.run(args, capture_output=True, text=True)
    if result.returncode != 0:
        print(f"  STDERR: {result.stderr[:500]}")
        raise RuntimeError(f"{label} failed with code {result.returncode}")


def nomads_url(date_str: str, hour_str: str, forecast_hour: str,
               variable: str, level: str) -> str:
    """Build NOMADS filter URL for a specific HRRR variable (forecast_hour like 'f00')."""
    return (
        f"{NOMADS_BASE}?dir=%2Fhrrr.{date_str}%2Fconus"
        f"&file=hrrr.t{hour_str}z.wrfsfc{forecast_hour}.grib2"
        f"&var_{variable}=on&lev_{level}=on"
    )


def find_latest_hrrr_run() -> tuple[str | None, str | None]:
    """Latest HRRR run whose f18 exists (so f00-f18 all exist)."""
    now = datetime.now(timezone.utc)
    for hours_ago in range(6):
        t = now - timedelta(hours=hours_ago)
        date_str, hour_str = t.strftime("%Y%m%d"), t.strftime("%H")
        url = nomads_url(date_str, hour_str, f"f{MAX_FORECAST_HOUR:02d}", "TMP", "2_m_above_ground")
        try:
            req = Request(url, method="HEAD")
            req.add_header("User-Agent", USER_AGENT)
            if urlopen(req, timeout=15).status == 200:
                print(f"Found HRRR run: {date_str} {hour_str}Z (f00-f{MAX_FORECAST_HOUR:02d} available)")
                return date_str, hour_str
        except (URLError, OSError):
            continue
    return None, None


# ─── GRIB -> mercator float grid (cached per run) ──────────────

class Run:
    """One HRRR run: downloads and warped grids are cached here, so the two sizes
    of an image and the precip hour-minus-previous-hour share one download."""

    def __init__(self, date_str: str, hour_str: str, work_dir: str = WORK_DIR):
        self.date_str, self.hour_str = date_str, hour_str
        self.work = os.path.join(work_dir, f"{date_str}{hour_str}")
        os.makedirs(self.work, exist_ok=True)
        self._gribs: dict = {}
        self._grids: dict = {}

    def grib(self, var: str, level: str, hour: int) -> str:
        k = (var, level, hour)
        if k not in self._gribs:
            path = os.path.join(self.work, f"{var}_{hour:02d}.grib2")
            download(nomads_url(self.date_str, self.hour_str, f"f{hour:02d}", var, level),
                     path, f"{var} f{hour:02d}")
            self._gribs[k] = path
        return self._gribs[k]

    def grid(self, var: str, level: str, hour: int, w: int, h: int) -> np.ndarray:
        """Band 1 of the GRIB, warped to the image extent in EPSG:3857, float32,
        NaN = no data. GDAL normalises GRIB units (TMP in deg C, APCP in mm)."""
        k = (var, level, hour, w)
        if k in self._grids:
            return self._grids[k]
        shrink = w < 3000  # average when shrinking ~3 km cells into coarser pixels
        raw = os.path.join(self.work, f"{var}_{hour:02d}_{w}.raw")
        run_cmd([
            "gdalwarp", "-overwrite",
            "-t_srs", "EPSG:3857",
            "-te", f"{merc_x(IMG_LON_MIN):.3f}", f"{merc_y(IMG_LAT_MIN):.3f}",
            f"{merc_x(IMG_LON_MAX):.3f}", f"{merc_y(IMG_LAT_MAX):.3f}",
            "-ts", str(w), str(h),
            "-r", "average" if shrink else "bilinear",
            "-dstnodata", "-9999",
            "-ot", "Float32", "-of", "ENVI",
            self.grib(var, level, hour), raw,
        ], f"{var} f{hour:02d}: warp to EPSG:3857 {w}x{h}")
        # ENVI is band-sequential: band 1 is the first w*h floats (APCP files carry
        # two messages; band 1 is the run-total accumulation, as the old pipeline used).
        a = np.fromfile(raw, dtype=np.float32, count=w * h).reshape(h, w)
        for f in (raw, raw[:-4] + ".hdr", raw + ".aux.xml"):
            if os.path.exists(f):
                os.remove(f)
        a = np.where((a <= -9998) | ~np.isfinite(a), np.nan, a).astype(np.float32)
        self._grids[k] = a
        return a

    def drop_hour(self, hour: int):
        """Free grids and GRIBs of hours before `hour` (precip needs hour - 1)."""
        for k in [k for k in self._grids if k[2] < hour - 1]:
            del self._grids[k]
        for k in [k for k in self._gribs if k[2] < hour - 1]:
            p = self._gribs.pop(k)
            if os.path.exists(p):
                os.remove(p)


# ─── Colour ramps -> 8-bit palette ─────────────────────────────

def load_ramp(name: str) -> np.ndarray:
    """gdaldem colour file -> array of (value, r, g, b, a); `nv` row skipped."""
    rows = []
    with open(os.path.join(RAMP_DIR, name)) as fh:
        for line in fh:
            parts = line.split()
            if len(parts) < 5 or parts[0] == "nv":
                continue
            rows.append([float(p) for p in parts[:5]])
    return np.array(rows, dtype=np.float64)


def ramp_palette(ramp: np.ndarray):
    """Index 0 = no data (transparent). Indices 1..255 sit evenly along the ramp,
    the same number per ramp segment, so every colour is one gdaldem would have
    produced (linear between entries) and the frontend's colour-to-value lookup
    still lands on the ramp. Returns (palette 256x3 uint8, alpha 256 uint8)."""
    nseg = len(ramp) - 1
    t = np.linspace(0, nseg, 255)
    pal = np.zeros((256, 3), np.uint8)
    alpha = np.zeros(256, np.uint8)
    seg = np.arange(len(ramp))
    for c in range(4):
        vals = np.interp(t, seg, ramp[:, 1 + c])
        if c < 3:
            pal[1:, c] = np.round(vals)
        else:
            alpha[1:] = np.round(vals)
    return pal, alpha


def values_to_index(a: np.ndarray, ramp: np.ndarray, levels: int = 255) -> np.ndarray:
    """Float grid -> palette index. Values outside the ramp clamp to its ends
    (gdaldem's behaviour); NaN -> 0. levels < 255 uses every (254/(levels-1))th
    palette entry (128 levels = every 2nd), which compresses ~40% smaller."""
    nseg = len(ramp) - 1
    t = np.interp(np.nan_to_num(a, nan=ramp[0, 0]), ramp[:, 0], np.arange(len(ramp)))
    k = np.round(t / nseg * (levels - 1))
    idx = (1 + np.round(k * 254 / (levels - 1))).astype(np.uint8)
    idx[np.isnan(a)] = 0
    return idx


# ─── PNG writer (zlib, no Pillow) ──────────────────────────────

def _chunk(tag: bytes, data: bytes) -> bytes:
    return (struct.pack(">I", len(data)) + tag + data
            + struct.pack(">I", zlib.crc32(tag + data) & 0xFFFFFFFF))


def _filtered(img: np.ndarray, bpp: int, ftype: int) -> bytes:
    """img: H x (W*bpp) uint8. ftype 0 = None, 1 = Sub, 2 = Up (PNG spec 9.2)."""
    if ftype == 0:
        f = img
    elif ftype == 1:
        f = img.copy()
        f[:, bpp:] = img[:, bpp:] - img[:, :-bpp]
    else:
        f = img.copy()
        f[1:, :] = img[1:, :] - img[:-1, :]
    h = img.shape[0]
    return np.hstack([np.full((h, 1), ftype, np.uint8), f]).tobytes()


def _write_png(path: str, img: np.ndarray, bpp: int, color_type: int,
               extra: bytes = b"", filters=(0, 1, 2)):
    h, wb = img.shape
    best = min((zlib.compress(_filtered(img, bpp, ft), 9) for ft in filters), key=len)
    ihdr = struct.pack(">IIBBBBB", wb // bpp, h, 8, color_type, 0, 0, 0)
    os.makedirs(os.path.dirname(path), exist_ok=True)
    with open(path, "wb") as fh:
        fh.write(b"\x89PNG\r\n\x1a\n" + _chunk(b"IHDR", ihdr) + extra
                 + _chunk(b"IDAT", best) + _chunk(b"IEND", b""))


def write_png_palette(path: str, idx: np.ndarray, pal: np.ndarray, alpha: np.ndarray):
    extra = _chunk(b"PLTE", pal.tobytes()) + _chunk(b"tRNS", alpha.tobytes())
    _write_png(path, idx, 1, 3, extra)


def write_png_rgba(path: str, rgba: np.ndarray):
    h, w, _ = rgba.shape
    _write_png(path, rgba.reshape(h, w * 4), 4, 6)


def encode_wind(u: np.ndarray, v: np.ndarray, step: int = 1) -> np.ndarray:
    """R = u, G = v as byte/255*80-40 m/s, rounded to a multiple of `step` bytes."""
    span = WIND_MAX - WIND_MIN
    rgba = np.zeros(u.shape + (4,), np.uint8)
    valid = ~(np.isnan(u) | np.isnan(v))
    for c, comp in ((0, u), (1, v)):
        b = np.clip((np.nan_to_num(comp) - WIND_MIN) / span, 0, 1) * 255
        rgba[..., c] = np.clip(np.round(b / step) * step, 0, 255)
    rgba[..., 3] = np.where(valid, 255, 0)
    rgba[~valid, :3] = 0
    return rgba


# ─── The one render path ───────────────────────────────────────

def render_image(variable: str, hour: int, size: str, *, run: Run,
                 out_root: str) -> str:
    """Render one layer-hour at one size into out_root/<key>; return the key."""
    first, kind = LAYERS[variable]
    if hour < first or hour > MAX_FORECAST_HOUR:
        raise ValueError(f"{variable} has no f{hour:02d}")
    key = image_key(variable, hour, size)
    path = os.path.join(out_root, key)
    w, h = image_size(variable, size)
    if variable == "temperature":
        a = run.grid("TMP", "2_m_above_ground", hour, w, h)
    elif variable == "precipitation":
        a = run.grid("APCP", "surface", hour, w, h)
        if hour > 1:
            # Hourly rate = this hour's run total minus last hour's, floored at 0
            prev = run.grid("APCP", "surface", hour - 1, w, h)
            a = np.maximum(a - prev, 0)
    if kind == "palette":
        ramp = load_ramp(RAMP_FILES[variable])
        pal, alpha = ramp_palette(ramp)
        write_png_palette(path, values_to_index(a, ramp, PALETTE_LEVELS[size]), pal, alpha)
    else:
        u = run.grid("UGRD", "10_m_above_ground", hour, w, h)
        v = run.grid("VGRD", "10_m_above_ground", hour, w, h)
        write_png_rgba(path, encode_wind(u, v, WIND_STEP[size]))
    print(f"  {key}: {os.path.getsize(path) / 1024:.0f} KB")
    return key


def layer_hours(variable: str) -> list[int]:
    return list(range(LAYERS[variable][0], MAX_FORECAST_HOUR + 1))


def file_hash(paths: list[str]) -> str:
    """SHA-256 over sorted 'name:filehash' pairs (deterministic result hash)."""
    entries = []
    for p in sorted(paths):
        with open(p, "rb") as f:
            entries.append(f"{os.path.basename(p)}:{hashlib.sha256(f.read()).hexdigest()}")
    return hashlib.sha256("\n".join(entries).encode()).hexdigest()


def _nomads_prs_url(date_str: str, hour_str: str, variable: str, level_mb: int) -> str:
    """Build NOMADS filter URL for a HRRR pressure-level variable."""
    level_name = ATMOS_LEVEL_NAMES[level_mb]
    return (
        f"{NOMADS_PRS}?dir=%2Fhrrr.{date_str}%2Fconus"
        f"&file=hrrr.t{hour_str}z.wrfprsf00.grib2"
        f"&var_{variable}=on&lev_{level_name}=on"
    )


def _grib_to_array(grib_path: str, work_dir: str, tag: str) -> np.ndarray:
    """Convert GRIB2 → warped GeoTIFF → numpy array (GRID_H × GRID_W)."""
    tif_path = os.path.join(work_dir, f"{tag}.tif")
    raw_path = os.path.join(work_dir, f"{tag}.raw")

    run_cmd([
        "gdalwarp",
        "-t_srs", "EPSG:4326",
        "-te", str(ATMOS_LON_MIN), str(ATMOS_LAT_MIN),
        str(ATMOS_LON_MAX), str(ATMOS_LAT_MAX),
        "-ts", str(ATMOS_GRID_W), str(ATMOS_GRID_H),
        "-r", "bilinear",
        "-of", "GTiff",
        grib_path, tif_path,
    ], f"{tag}: GRIB2 → GeoTIFF")

    run_cmd([
        "gdal_translate", "-of", "ENVI", "-ot", "Float32",
        tif_path, raw_path,
    ], f"{tag}: GeoTIFF → raw")

    data = np.fromfile(raw_path, dtype=np.float32)
    grid = data.reshape(ATMOS_GRID_H, ATMOS_GRID_W)
    grid = np.flipud(grid)  # north-first → south-first (lat 20→55)

    for f in [grib_path, tif_path, raw_path, raw_path + ".hdr"]:
        if os.path.exists(f):
            os.remove(f)

    return grid


def process_atmosphere(date_str: str, hour_str: str) -> tuple[list[str], str]:
    """Process atmosphere profile: 6 levels × 5 vars → profile.bin.

    Returns (output_dirs, result_hash) where output_dirs contains
    a single directory with profile.bin.
    """
    work = os.path.join(WORK_DIR, "atmosphere")
    os.makedirs(work, exist_ok=True)
    output_dir = os.path.join(work, "output")
    os.makedirs(output_dir, exist_ok=True)

    all_data = {}
    downloaded = 0

    for level in ATMOS_LEVELS:
        for var in ATMOS_VARS:
            tag = f"{var}_{level}mb"
            grib_path = os.path.join(work, f"{tag}.grib2")
            url = _nomads_prs_url(date_str, hour_str, var, level)
            try:
                download(url, grib_path, tag)
                all_data[(level, var)] = _grib_to_array(grib_path, work, tag)
                downloaded += 1
            except Exception as e:
                print(f"  WARNING: Failed {tag}: {e}")
                all_data[(level, var)] = np.zeros(
                    (ATMOS_GRID_H, ATMOS_GRID_W), dtype=np.float32
                )

    if downloaded < 20:
        raise RuntimeError(f"Only got {downloaded}/30 atmosphere variables")

    print(f"  Atmosphere: {downloaded}/30 variables downloaded")

    # Pack binary profile
    header = bytearray(64)
    header[0:4] = b"GALE"
    struct.pack_into("<H", header, 4, 1)  # version
    struct.pack_into("<H", header, 6, ATMOS_GRID_W)
    struct.pack_into("<H", header, 8, ATMOS_GRID_H)
    struct.pack_into("<H", header, 10, len(ATMOS_LEVELS))
    struct.pack_into("<i", header, 12, int(ATMOS_LON_MIN * 1000))
    struct.pack_into("<i", header, 16, int(ATMOS_LON_MAX * 1000))
    struct.pack_into("<i", header, 20, int(ATMOS_LAT_MIN * 1000))
    struct.pack_into("<i", header, 24, int(ATMOS_LAT_MAX * 1000))
    for i, p in enumerate(ATMOS_LEVELS):
        struct.pack_into("<H", header, 28 + i * 2, p)
    struct.pack_into("<I", header, 40, int(date_str))
    struct.pack_into("<I", header, 44, int(hour_str))

    num_values = len(ATMOS_LEVELS) * ATMOS_GRID_H * ATMOS_GRID_W * 5
    data_buf = np.zeros(num_values, dtype=np.int16)

    idx = 0
    for level in ATMOS_LEVELS:
        tmp = all_data[(level, "TMP")]
        ugrd = all_data[(level, "UGRD")]
        vgrd = all_data[(level, "VGRD")]
        rh = all_data[(level, "RH")]
        hgt = all_data[(level, "HGT")]

        for row in range(ATMOS_GRID_H):
            for col in range(ATMOS_GRID_W):
                data_buf[idx]     = int(np.clip(tmp[row, col] * 10, -32768, 32767))
                data_buf[idx + 1] = int(np.clip(ugrd[row, col] * 100, -32768, 32767))
                data_buf[idx + 2] = int(np.clip(vgrd[row, col] * 100, -32768, 32767))
                data_buf[idx + 3] = int(np.clip(rh[row, col] * 100, -32768, 32767))
                data_buf[idx + 4] = int(np.clip(hgt[row, col], -32768, 32767))
                idx += 5

    profile_path = os.path.join(output_dir, "profile.bin")
    with open(profile_path, "wb") as f:
        f.write(bytes(header))
        f.write(data_buf.tobytes())

    file_size = os.path.getsize(profile_path)
    print(f"  Wrote profile.bin ({file_size / 1024:.0f} KB)")

    # Hash the output
    with open(profile_path, "rb") as f:
        result_hash = hashlib.sha256(f.read()).hexdigest()

    return [output_dir], result_hash


def process_packet(layer: str, hrrr_date: str, hrrr_hour: str,
                   forecast_hour: str) -> tuple[list[str], str]:
    """Volunteer entry point (coordinator packets). Image layers go through
    render_image, both sizes; returns ([out_root], result_hash). The files under
    out_root sit at their R2 keys, so the uploader maps relpath -> presigned URL.
    """
    if os.path.exists(WORK_DIR):
        shutil.rmtree(WORK_DIR)
    os.makedirs(WORK_DIR, exist_ok=True)
    out_root = os.path.join(WORK_DIR, "out")

    if layer == "atmosphere":
        return process_atmosphere(hrrr_date, hrrr_hour)
    base = layer.split("-f")[0]
    if base not in LAYERS:
        raise ValueError(f"Unknown layer: {layer}")
    hour = int(forecast_hour.lstrip("f"))
    run = Run(hrrr_date, hrrr_hour)
    keys = [render_image(base, hour, size, run=run, out_root=out_root)
            for size in SIZES]
    return [out_root], file_hash([os.path.join(out_root, k) for k in keys])
