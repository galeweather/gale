"""Bake the Earth's main magnetic field (NOAA World Magnetic Model) into value PNGs.

Run by hand, once per model release (next: WMM2030, due late 2029):

    /opt/anaconda3/bin/python3 scripts/magnetic_grid.py            # self-test, then bake
    /opt/anaconda3/bin/python3 scripts/magnetic_grid.py --test-only
    /opt/anaconda3/bin/python3 scripts/magnetic_grid.py --test-only --cof /path/to/altered.COF

Source: NOAA NCEI World Magnetic Model WMM2025,
https://www.ncei.noaa.gov/products/world-magnetic-model . "The WMM source code is in the
public domain and not licensed or under copyright." Coefficients come with pygeomag 1.1.0
(WMM_2025.COF, WMM_2015.COF). Test values: NOAA's WMM2025_TEST_VALUES.txt, saved unchanged at
scripts/data/WMM2025_TEST_VALUES.txt from
https://www.ncei.noaa.gov/sites/default/files/2025-02/WMM2025_TEST_VALUES.txt (fetched 2026-12-01).

Output (docs/data/mag/, served as static files by GitHub Pages, no fetch at run time):
    x2025.png y2025.png z2025.png   north, east, down components at 2025.0
    x2030.png y2030.png z2030.png   the same at 2030.0
    f2015.png                       total intensity at 2015.0 (WMM2015)
    meta.json                       grid geometry, encoding, sources, model uncertainty

Grid: nodes every 0.5 degree of longitude from -180 to 180 (721 columns, both ends kept so
bilinear lookup never wraps) and rows evenly spaced in Web Mercator y from 84 N to 80 S, with
the same spacing in Mercator radians as the columns (0.5 degree), so pixels are square on the
map. Values are at sea level (0 km above the WGS84 ellipsoid).

Encoding (RGB PNG, no alpha, no colour chunks): each row holds the SECOND DIFFERENCE along the
row of the value in units of SCALE nT, zigzag-coded into a 24-bit integer (R high byte):
    u = R * 65536 + G * 256 + B;  d2 = u / 2 if u is even else -(u + 1) / 2
    d1 = running sum of d2 along the row;  q = running sum of d1;  value_nT = q * SCALE
A smooth field has tiny second differences, so each file is about 150 KB instead of about
690 KB for the plain value (measured 2026-12-01). Integer sums are exact in the browser.
SCALE 0.1 nT; the grid's own bilinear error is larger than the rounding (0.05 nT).

The model is linear in time inside its 5-year life (g(t) = g0 + gdot * (t - 2025)), and X, Y, Z
are linear in the coefficients, so the browser gets the components for any date in 2025.0 to
2030.0 exactly by interpolating between the two epochs.
"""
import argparse
import json
import math
import os
import sys
import time
from multiprocessing import Pool

import numpy as np
from PIL import Image
from pygeomag import GeoMag

HERE = os.path.dirname(os.path.abspath(__file__))
REPO = os.path.dirname(HERE)
OUT = os.path.join(REPO, 'docs', 'data', 'mag')
OUT_MIRROR = os.path.join(REPO, 'frontend', 'data', 'mag')
TEST_FILE = os.path.join(HERE, 'data', 'WMM2025_TEST_VALUES.txt')

# ASSUMPTION: 0.5 degree nodes are fine enough for a degree-12 model.
# KPI: bilinear error against direct pygeomag at random points (printed by --check-interp);
#      measured 0.63 nT max on 2026-12-01, under the 2 nT page tolerance.
# CHECK: if a higher-degree model (WMMHR) is ever baked, this spacing is too coarse.
STEP_DEG = 0.5
LAT_N, LAT_S = 84.0, -80.0
SCALE = 0.1   # nT per integer unit
ALT_KM = 0.0

# Tolerances for the self-test against NOAA's printed test values (printed to 0.1 nT and
# 0.01 degree, so a correct implementation agrees to within rounding).
TOL_NT, TOL_DEG = 0.15, 0.011


def merc_y(lat):
    return math.log(math.tan(math.pi / 4 + math.radians(lat) / 2))


def inv_merc_y(y):
    return math.degrees(2 * math.atan(math.exp(y)) - math.pi / 2)


def grid_geometry():
    step_rad = math.radians(STEP_DEG)
    y_n, y_s = merc_y(LAT_N), merc_y(LAT_S)
    rows = int(round((y_n - y_s) / step_rad)) + 1
    dy = (y_n - y_s) / (rows - 1)
    cols = int(round(360 / STEP_DEG)) + 1
    lats = [inv_merc_y(y_n - j * dy) for j in range(rows)]
    lons = [-180 + i * STEP_DEG for i in range(cols)]
    return lats, lons, y_n, y_s


def self_test(cof_path):
    """Compare pygeomag on the given coefficient file with NOAA's test table. Returns failures."""
    g = GeoMag(coefficients_file=cof_path)
    fails, n = [], 0
    for line in open(TEST_FILE):
        if line.startswith('#') or not line.strip():
            continue
        v = [float(t) for t in line.split()]
        t, h, lat, lon = v[0], v[1], v[2], v[3]
        if lon > 180:
            lon -= 360
        r = g.calculate(glat=lat, glon=lon, alt=h, time=t)
        want = {'X': v[4], 'Y': v[5], 'Z': v[6], 'F': v[8], 'I': v[9], 'D': v[10]}
        got = {'X': r.x, 'Y': r.y, 'Z': r.z, 'F': r.f, 'I': r.i, 'D': r.d}
        for k in want:
            tol = TOL_DEG if k in 'ID' else TOL_NT
            if abs(got[k] - want[k]) > tol:
                fails.append(f'{t} {h} {lat} {lon} {k}: got {got[k]:.3f} want {want[k]}')
        n += 1
    print(f'self-test: {n} NOAA test rows, {len(fails)} mismatches ({os.path.basename(cof_path)})')
    for f in fails[:10]:
        print('  ', f)
    return fails if n else ['no test rows read']


def _row(args):
    cof, epoch, lat, lons, comps = args
    g = GeoMag(coefficients_file=cof)
    out = []
    for lon in lons:
        r = g.calculate(glat=lat, glon=lon, alt=ALT_KM, time=epoch)
        out.append([getattr(r, c) for c in comps])
    return out


def bake_epoch(cof, epoch, comps, lats, lons, pool):
    rows = pool.map(_row, [(cof, epoch, lat, lons, comps) for lat in lats])
    return np.array(rows, dtype=np.float64)   # rows x cols x len(comps)


def encode_png(values, path):
    q = np.round(values / SCALE).astype(np.int64)
    d2 = np.diff(np.diff(q, axis=1, prepend=0), axis=1, prepend=0)
    u = np.where(d2 >= 0, 2 * d2, -2 * d2 - 1)
    if u.max() >= 2 ** 24:
        raise ValueError(f'{path}: value out of the 24-bit range')
    rgb = np.zeros(values.shape + (3,), dtype=np.uint8)
    rgb[..., 0] = (u >> 16) & 255
    rgb[..., 1] = (u >> 8) & 255
    rgb[..., 2] = u & 255
    # No gAMA / sRGB / iCCP chunk: the browser must hand back the exact bytes.
    Image.fromarray(rgb, 'RGB').save(path, optimize=True)


def decode_png(path):
    a = np.asarray(Image.open(path).convert('RGB')).astype(np.int64)
    u = a[..., 0] * 65536 + a[..., 1] * 256 + a[..., 2]
    d2 = np.where(u % 2 == 0, u // 2, -(u + 1) // 2)
    return np.cumsum(np.cumsum(d2, axis=1), axis=1) * SCALE


def check_interp(grids, lats, lons, y_n, y_s, cof, n=400):
    """Bilinear lookup in the baked grid against direct pygeomag at random points (2027.0)."""
    rng = np.random.default_rng(1)
    g = GeoMag(coefficients_file=cof)
    worst = 0.0
    rows, cols = len(lats), len(lons)
    for _ in range(n):
        lat, lon = rng.uniform(-79, 83), rng.uniform(-180, 180)
        fx = (lon + 180) / STEP_DEG
        fy = (y_n - merc_y(lat)) / (y_n - y_s) * (rows - 1)
        i, j = min(int(fx), cols - 2), min(int(fy), rows - 2)
        tx, ty = fx - i, fy - j
        comp = []
        for c in 'xyz':
            v = {}
            for ep in ('2025', '2030'):
                a = grids[c + ep]
                v[ep] = (a[j, i] * (1 - tx) * (1 - ty) + a[j, i + 1] * tx * (1 - ty)
                         + a[j + 1, i] * (1 - tx) * ty + a[j + 1, i + 1] * tx * ty)
            comp.append(v['2025'] + (v['2030'] - v['2025']) * (2027.0 - 2025.0) / 5)
        f = math.sqrt(sum(c * c for c in comp))
        r = g.calculate(glat=lat, glon=lon, alt=ALT_KM, time=2027.0)
        worst = max(worst, abs(f - r.f))
    print(f'bilinear check: worst |F grid - F model| over {n} random points = {worst:.2f} nT')
    return worst


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('--test-only', action='store_true')
    ap.add_argument('--cof', default='wmm/WMM_2025.COF', help='coefficient file (absolute, or relative to pygeomag)')
    a = ap.parse_args()

    if self_test(a.cof):
        print('SELF-TEST FAILED: nothing baked')
        sys.exit(1)
    if a.test_only:
        return

    lats, lons, y_n, y_s = grid_geometry()
    print(f'grid {len(lons)} x {len(lats)} nodes')
    os.makedirs(OUT, exist_ok=True)
    t0 = time.time()
    grids = {}
    with Pool() as pool:
        for ep in (2025.0, 2030.0):
            arr = bake_epoch(a.cof, ep, ['x', 'y', 'z'], lats, lons, pool)
            for k, c in enumerate('xyz'):
                grids[f'{c}{int(ep)}'] = arr[..., k]
        arr = bake_epoch('wmm/WMM_2015.COF', 2015.0, ['f'], lats, lons, pool)
        grids['f2015'] = arr[..., 0]
    print(f'computed in {time.time() - t0:.0f} s')

    sizes = {}
    for name, v in grids.items():
        p = os.path.join(OUT, f'{name}.png')
        encode_png(v, p)
        back = decode_png(p)
        err = float(np.abs(back - v).max())
        if err > SCALE / 2 + 1e-6:
            raise SystemExit(f'{name}: round trip error {err} nT')
        sizes[name] = os.path.getsize(p)
        print(f'SIZE {name}.png {sizes[name]:,} bytes (round trip max {err:.3f} nT)')

    decoded = {k: decode_png(os.path.join(OUT, f'{k}.png')) for k in grids}
    worst = check_interp(decoded, lats, lons, y_n, y_s, a.cof)

    meta = {
        'model': 'WMM2025',
        'source': 'NOAA World Magnetic Model WMM2025 (public domain), ncei.noaa.gov/products/world-magnetic-model',
        'source_2015': 'NOAA World Magnetic Model WMM2015, total intensity at 2015.0',
        'valid_from': 2025.0,
        'valid_until': 2030.0,
        'altitude_km': ALT_KM,
        'lon_west': -180.0, 'lon_east': 180.0, 'lat_north': LAT_N, 'lat_south': LAT_S,
        'width': len(lons), 'height': len(lats),
        'node_spacing_deg': STEP_DEG,
        'layout': 'nodes: column i at lon_west + i*spacing; row j evenly spaced in Web Mercator y from lat_north to lat_south',
        'encoding': 'zigzag second difference along each row: u=R*65536+G*256+B; d2=u/2 (even) or -(u+1)/2 (odd); value_nT = scale * cumsum(cumsum(d2))',
        'scale': SCALE, 'units': 'nT',
        'files': {k: f'{k}.png' for k in grids},
        # Model uncertainty, WMM2025 technical report as coded in pygeomag 1.1.0
        # (GeoMagUncertaintyResult._error_model_wmm_2025): F 138 nT, H 133 nT,
        # declination sqrt(0.26^2 + (5417/H)^2) degrees.
        'uncertainty': {'f_nT': 138.0, 'h_nT': 133.0, 'd_base_deg': 0.26, 'd_h_nT': 5417.0},
        'bilinear_worst_nT': round(worst, 2),
        'baked': time.strftime('%Y-%m-%d'),
        'computed_with': 'pygeomag 1.1.0',
    }
    with open(os.path.join(OUT, 'meta.json'), 'w') as f:
        json.dump(meta, f, indent=1)
    print('wrote', OUT, 'total', f'{sum(sizes.values()):,}', 'bytes of PNG')

    # frontend/ is the source tree and docs/ is what Pages serves; keep them identical.
    os.makedirs(OUT_MIRROR, exist_ok=True)
    for fn in os.listdir(OUT):
        with open(os.path.join(OUT, fn), 'rb') as s, open(os.path.join(OUT_MIRROR, fn), 'wb') as d:
            d.write(s.read())
    print('mirrored to', OUT_MIRROR)


if __name__ == '__main__':
    main()
