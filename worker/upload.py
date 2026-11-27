"""Gale Worker — parallel image upload via presigned PUT URLs (keys = relative paths)."""

import os
import json
from concurrent.futures import ThreadPoolExecutor, as_completed
from urllib.request import Request, urlopen
from datetime import datetime, timezone

def _put_file(url: str, filepath: str, content_type: str) -> str:
    """Upload a single file via presigned PUT URL."""
    with open(filepath, "rb") as f:
        data = f.read()
    req = Request(url, data=data, method="PUT")
    req.add_header("Content-Type", content_type)
    with urlopen(req, timeout=30) as resp:
        if resp.status not in (200, 201):
            raise RuntimeError(f"Upload failed: {resp.status}")
    return filepath


def upload_tiles(
    output_dirs: list[str],
    presigned_urls: dict[str, str],
    layer: str,
    hrrr_date: str,
    hrrr_hour: str,
    forecast_hour: str,
    max_workers: int = 16,
) -> int:
    """Upload all tiles from output_dirs using presigned URLs.

    Returns count of files uploaded.
    """
    # Files under output_dirs sit at their R2 keys (process.py writes
    # img/<variable>/fHH-<size>.png and atmosphere/profile.bin), so the key is
    # the relative path and the coordinator presigns by key.
    uploads = []  # (local_path, url, content_type)
    for out_root in output_dirs:
        _collect_uploads(out_root, presigned_urls, uploads, layer)

    if not uploads:
        print("  WARNING: No files matched presigned URLs")
        return 0

    print(f"  Uploading {len(uploads)} files...")
    uploaded = 0
    failed = 0

    with ThreadPoolExecutor(max_workers=max_workers) as executor:
        futures = {
            executor.submit(_put_file, url, path, ct): path
            for path, url, ct in uploads
        }
        for future in as_completed(futures):
            try:
                future.result()
                uploaded += 1
            except Exception as e:
                failed += 1
                print(f"  Upload error: {e}")

    print(f"  Uploaded {uploaded} files ({failed} failed)")
    return uploaded


def _collect_uploads(out_root: str, presigned_urls: dict[str, str],
                    uploads: list, layer: str):
    """Collect (local_path, url, content_type) for every file under out_root."""
    for root, _, files in os.walk(out_root):
        for fname in files:
            local_path = os.path.join(root, fname)
            key = os.path.relpath(local_path, out_root)
            if layer == "atmosphere" and fname == "profile.bin":
                key = "atmosphere/profile.bin"
            ct = "image/png" if fname.endswith(".png") else "application/octet-stream"
            if key in presigned_urls:
                uploads.append((local_path, presigned_urls[key], ct))


def upload_metadata(
    presigned_urls: dict[str, str],
    layer: str,
    hrrr_date: str,
    hrrr_hour: str,
    forecast_hour: str,
    tile_count: int,
    output_prefixes: list[str],
):
    """Upload metadata.json for each output prefix."""
    for prefix in output_prefixes:
        key = f"{prefix}/metadata.json"
        url = presigned_urls.get(key)
        if not url:
            print(f"  WARNING: No presigned URL for {key}")
            continue

        metadata = {
            "generated_at": datetime.now(timezone.utc).isoformat(),
            "hrrr_run": f"{hrrr_date} {hrrr_hour}Z",
            "hrrr_date": hrrr_date,
            "hrrr_hour": hrrr_hour,
            "zoom_range": "2-6",
            "tile_count": tile_count,
            "source": "distributed_worker",
        }

        # Layer-specific metadata fields
        if prefix == "temperature":
            metadata["variable"] = "TMP:2m above ground"
            metadata["forecast_hours"] = ["f00", "f01"]
            run_hour = int(hrrr_hour)
            f00_valid = f"{hrrr_date[:4]}-{hrrr_date[4:6]}-{hrrr_date[6:]}T{run_hour:02d}:00:00+00:00"
            f01_valid = f"{hrrr_date[:4]}-{hrrr_date[4:6]}-{hrrr_date[6:]}T{run_hour + 1:02d}:00:00+00:00"
            metadata["valid_times"] = {"f00": f00_valid, "f01": f01_valid}
        elif prefix == "temperature-f01":
            metadata["variable"] = "TMP:2m above ground (f01)"
        elif prefix == "precipitation":
            metadata["variable"] = "APCP:surface (0-1h accumulation from f01)"
        elif prefix == "wind":
            metadata["variable"] = "WIND:10m above ground (speed from UGRD+VGRD)"
        elif prefix == "wind-direction":
            metadata["variable"] = "WDIR:10m above ground (direction from UGRD+VGRD)"
        elif prefix == "wind-u":
            metadata["variable"] = "UGRD:10m above ground (u-component)"
            metadata["encoding"] = "grayscale: pixel / 255 * 80 - 40 = m/s"
        elif prefix == "wind-v":
            metadata["variable"] = "VGRD:10m above ground (v-component)"
            metadata["encoding"] = "grayscale: pixel / 255 * 80 - 40 = m/s"
        elif prefix == "atmosphere":
            metadata["variable"] = "HRRR pressure-level profile (6 levels × 5 vars)"
            metadata["levels_mb"] = [1000, 925, 850, 700, 500, 250]
            metadata["grid"] = {
                "width": 281, "height": 141,
                "lon_min": -130, "lon_max": -60,
                "lat_min": 20, "lat_max": 55,
                "resolution_deg": 0.25,
            }
            metadata["encoding"] = "binary profile.bin: int16 per value (TMP×10, UGRD×100, VGRD×100, RH×100, HGT)"

        data = json.dumps(metadata, indent=2).encode()
        req = Request(url, data=data, method="PUT")
        req.add_header("Content-Type", "application/json")
        with urlopen(req, timeout=15) as resp:
            if resp.status not in (200, 201):
                print(f"  WARNING: metadata upload failed for {key}: {resp.status}")
            else:
                print(f"  Uploaded {key}")
