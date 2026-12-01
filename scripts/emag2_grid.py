"""Bake the crustal magnetic anomaly (EMAG2v3, 4 km above the geoid) into value PNGs.

Run by hand, once (the source is a fixed 2017 release):

    /opt/anaconda3/bin/python3 scripts/emag2_grid.py --src DIR

DIR holds four tiles of the GMT remote data server's copy of EMAG2v3 at 4 km altitude,
original 2 arc-minute pixel grid (earth_mag4km_02m_p), named N30W120, N30W180, S30W120 and
S30W180 + '.earth_mag4km_02m_p.jp2'. See DATA_SOURCES.md for the endpoint and why this copy is
used instead of the NOAA GeoTIFF (the NOAA data path is disallowed in its robots.txt).

Source data: Meyer, B., Saltus, R., Chulliat, A. (2017). EMAG2v3: Earth Magnetic Anomaly Grid
(2-arc-minute resolution). Version 3. NOAA National Centers for Environmental Information.
doi:10.7289/V5H70CVX. "Not subject to copyright protection within the United States."
"Not to be used for navigation." Values are the total-field anomaly in nT as it would read
4 km above the geoid; wavelengths over about 300 km come from the MF7 satellite model.

GMT tile encoding (earth_mag4km_server.txt, read 2026-12-01): int16, value_nT = int * 0.4 + 2600,
-32768 = no data. Pixel registered: tile row r, column c covers the cell whose centre is at
(top - (r + 0.5) / 30, left + (c + 0.5) / 30) degrees.

Output (docs/data/mag/, mirrored to frontend/data/mag/):
    crust_hi.png   the source's own 2 arc-minute cells over the image box (lon -130 to -60,
                   lat 20 to 55), 2100 x 1050, no resampling
    crust_lo.png   6 arc-minute cells, the mean of each 3 x 3 block of source cells (5 of 9 needed)
    crust_meta.json

Grid layout 'latlon': node (i, j) is the centre of a source cell, at lon_west + i * spacing and
lat_north - j * spacing (rows evenly spaced in LATITUDE, not Mercator y). Baking onto Mercator
rows, as magnetic_grid.py does, would resample measured cells and add 31% more rows at 2 arc
minutes (measured 2026-12-01: 1,371 rows against 1,050), so this layer keeps the source rows and
ScalarGrid reads either layout.

Encoding (opaque RGB PNG, no colour chunks, so a browser hands back the exact bytes):
    q = round(value / SCALE)
    d = q[j, i] - q[j, i-1] - q[j-1, i] + q[j-1, i-1]   (terms outside the grid are 0)
    R, G = 16-bit zigzag of d:  u = R * 256 + G;  d = u / 2 if u is even else -(u + 1) / 2
    decode: q = running sum of d along each row, then running sum down each column
    B = 255 no data (no survey); 0 = no error estimate; 1 to 254 = error estimate * ERR_SCALE nT.
    The EMAG2v3 error grid sits only on the NOAA data path, so this bake carries no error
    estimate (B is 0 or 255; OPEN, see DATA_SOURCES.md). A no-data cell holds the value that
    makes its d zero, so it costs nothing in the file.
Measured 2026-12-01 at 1 nT steps: plain 16-bit value 2.34 MB, first difference 1.93 MB, this
2-D difference 1.83 MB; at 2 nT steps 1.53 MB (all Mercator rows, hi level).
"""
import argparse
import json
import os
import sys
import time

import numpy as np
from PIL import Image

HERE = os.path.dirname(os.path.abspath(__file__))
REPO = os.path.dirname(HERE)
OUT = os.path.join(REPO, 'docs', 'data', 'mag')
OUT_MIRROR = os.path.join(REPO, 'frontend', 'data', 'mag')

BOX = (-130.0, 20.0, -60.0, 55.0)          # W, S, E, N: the HRRR image box in index.html
CELL = 2.0 / 60.0                           # source cell, degrees
GMT_SCALE, GMT_OFFSET, GMT_NODATA = 0.4, 2600.0, -32768
TILES = {'N30W180': (-180, 90), 'N30W120': (-120, 90), 'S30W180': (-180, 30), 'S30W120': (-120, 30)}
TILE_N = 1800                               # 60 degrees / 2 arc-minutes

# ASSUMPTION: 2 nT steps are fine; the source is stored in 0.4 nT steps and the grid's own
#   error is tens of nT (EMAG2v3 readme; the observatory grade prints ours), so rounding to the
#   nearest 2 nT (at most 1 nT off) hides nothing a reader could use. 2 nT instead of 1 saves
#   about 17% of the file (measured 2026-12-01).
# KPI: SIZE lines below; the committed total is kept near the 1 MB of the main-field set.
# CHECK: if a finer source (sea level, or a national survey grid) replaces this one.
SCALE = 2.0
ERR_SCALE = 4.0

# Sanity limits for the crust grid's own check (plan ladder rung 3). EMAG2v3 at 4 km over
# North America: anomalies of a few hundred nT, a few places past 1,000 nT. A mean far from 0
# or values past +-5,000 mean the tile scale/offset or orientation was read wrong.
SANE_ABS_MAX = 5000.0
SANE_MEAN_MAX = 60.0
SANE_NODATA_MAX = 0.10


def read_mosaic(src):
    """Source cells for lon -180..-60, lat -30..90 as float64 nT with NaN for no data."""
    import rasterio
    a = np.full((2 * TILE_N, 2 * TILE_N), np.nan)
    for name, (left, top) in TILES.items():
        p = os.path.join(src, f'{name}.earth_mag4km_02m_p.jp2')
        with rasterio.open(p) as r:
            if r.width != TILE_N or r.height != TILE_N:
                raise SystemExit(f'{name}: unexpected size {r.width} x {r.height}')
            b = r.bounds
            if (round(b.left), round(b.top)) != (left, top):
                raise SystemExit(f'{name}: unexpected bounds {b}')
            t = r.read(1).astype(np.float64)
        t = np.where(t == GMT_NODATA, np.nan, t * GMT_SCALE + GMT_OFFSET)
        r0 = int(round((90 - top) / CELL))
        c0 = int(round((left + 180) / CELL))
        a[r0:r0 + TILE_N, c0:c0 + TILE_N] = t
    return a   # row 0 centre at lat 90 - CELL/2, column 0 centre at lon -180 + CELL/2


def box_cells(mos):
    """Crop the mosaic to the cells inside the box."""
    r0 = int(round((90 - BOX[3]) / CELL)); r1 = int(round((90 - BOX[1]) / CELL))
    c0 = int(round((BOX[0] + 180) / CELL)); c1 = int(round((BOX[2] + 180) / CELL))
    return mos[r0:r1, c0:c1]   # row 0 centre at BOX N - CELL/2


def geometry(cells, cell):
    return {'lon_west': BOX[0] + cell / 2, 'lon_east': BOX[2] - cell / 2,
            'lat_north': BOX[3] - cell / 2, 'lat_south': BOX[1] + cell / 2,
            'width': cells.shape[1], 'height': cells.shape[0], 'node_spacing_deg': cell,
            'rows': 'latlon'}


def block_mean(cells, k, need=5):
    h, w = cells.shape[0] // k * k, cells.shape[1] // k * k
    b = cells[:h, :w].reshape(h // k, k, w // k, k)
    n = np.isfinite(b).sum(axis=(1, 3))
    s = np.nansum(b, axis=(1, 3))
    return np.where(n >= need, s / np.maximum(n, 1), np.nan)


def encode_png(values, path):
    valid = np.isfinite(values)
    q = np.where(valid, np.round(np.nan_to_num(values) / SCALE), 0).astype(np.int64)
    # Give each no-data cell the value its neighbours predict, so its d is 0 (row-major order:
    # the left, upper and upper-left cells are always settled first).
    H, W = q.shape
    for j, i in zip(*np.nonzero(~valid)):
        left = q[j, i - 1] if i else 0
        up = q[j - 1, i] if j else 0
        ul = q[j - 1, i - 1] if i and j else 0
        q[j, i] = left + up - ul
    p = np.pad(q, ((1, 0), (1, 0)))
    d = p[1:, 1:] - p[1:, :-1] - p[:-1, 1:] + p[:-1, :-1]
    u = np.where(d >= 0, 2 * d, -2 * d - 1)
    if u.max() >= 2 ** 16:
        raise ValueError(f'{path}: difference out of the 16-bit range')
    rgb = np.zeros(values.shape + (3,), dtype=np.uint8)
    rgb[..., 0] = (u >> 8) & 255
    rgb[..., 1] = u & 255
    rgb[..., 2] = np.where(valid, 0, 255)            # 255 = no data; error estimate not available
    Image.fromarray(rgb, 'RGB').save(path, optimize=True)


def decode_png(path):
    a = np.asarray(Image.open(path).convert('RGB')).astype(np.int64)
    u = a[..., 0] * 256 + a[..., 1]
    d = np.where(u % 2 == 0, u // 2, -(u + 1) // 2)
    v = np.cumsum(np.cumsum(d, axis=1), axis=0) * SCALE
    return np.where(a[..., 2] == 255, np.nan, v)


def sanity(name, v):
    fin = v[np.isfinite(v)]
    nod = 1 - fin.size / v.size
    msg = (f'{name}: min {fin.min():.0f} max {fin.max():.0f} mean {fin.mean():.1f} '
           f'median {np.median(fin):.1f} nT, no data {nod * 100:.2f}%')
    ok = abs(fin.mean()) <= SANE_MEAN_MAX and np.abs(fin).max() <= SANE_ABS_MAX and nod <= SANE_NODATA_MAX
    print(('SANE ' if ok else 'NOT SANE ') + msg)
    return ok, {'min': round(float(fin.min()), 1), 'max': round(float(fin.max()), 1),
                'mean': round(float(fin.mean()), 1), 'no_data_fraction': round(nod, 4)}


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('--src', required=True, help='folder with the four GMT earth_mag4km_02m_p tiles')
    a = ap.parse_args()

    t0 = time.time()
    cells = box_cells(read_mosaic(a.src))
    ok, stats = sanity('source cells in box', cells)
    if not ok:
        print('CRUST GRID FAILED ITS OWN SANITY CHECK: nothing written')
        sys.exit(1)

    os.makedirs(OUT, exist_ok=True)
    levels = {}
    for name, arr, cell in (('hi', cells, CELL), ('lo', block_mean(cells, 3), 3 * CELL)):
        v, geo = arr, geometry(arr, cell)
        p = os.path.join(OUT, f'crust_{name}.png')
        encode_png(v, p)
        back = decode_png(p)
        both = np.isfinite(v)
        if not np.array_equal(both, np.isfinite(back)):
            raise SystemExit(f'{name}: no-data mask changed in the round trip')
        err = float(np.abs(back[both] - v[both]).max())
        if err > SCALE / 2 + 1e-6:
            raise SystemExit(f'{name}: round trip error {err} nT')
        size = os.path.getsize(p)
        print(f'SIZE crust_{name}.png {size:,} bytes, {geo["width"]} x {geo["height"]} nodes (round trip max {err:.2f} nT)')
        levels[name] = dict(geo, file=f'crust_{name}.png', bytes=size)

    meta = {
        'name': 'EMAG2v3 crustal magnetic anomaly, 4 km above the geoid',
        'citation': 'Meyer, B., Saltus, R., Chulliat, A. (2017). EMAG2v3: Earth Magnetic Anomaly Grid (2-arc-minute resolution). NOAA NCEI. doi:10.7289/V5H70CVX',
        'source': 'NOAA NCEI EMAG2v3, ncei.noaa.gov/products/earth-magnetic-model-anomaly-grid-2; tiles from the GMT remote data server copy (earth_mag4km_02m_p)',
        'use_limits': 'Not subject to copyright protection within the United States. Not to be used for navigation.',
        'altitude_km': 4.0,
        'units': 'nT', 'scale': SCALE,
        'encoding': 'd2grad: u=R*256+G; d=u/2 (even) or -(u+1)/2 (odd); value_nT = scale * cumsum(cumsum(d) along each row) down each column; B=255 no data, 0 no error estimate, else error = B * err_scale nT',
        'err_scale': ERR_SCALE,
        'error_grid': None,
        'layout': 'latlon: node (i, j) at lon_west + i*spacing, lat_north - j*spacing (cell centres)',
        'levels': levels,
        'hi_from_zoom': 6,
        'stats_in_box': stats,
        'baked': time.strftime('%Y-%m-%d'),
    }
    with open(os.path.join(OUT, 'crust_meta.json'), 'w') as f:
        json.dump(meta, f, indent=1)
    print(f'baked in {time.time() - t0:.0f} s; total {sum(l["bytes"] for l in levels.values()):,} bytes of PNG')

    os.makedirs(OUT_MIRROR, exist_ok=True)
    for fn in ('crust_hi.png', 'crust_lo.png', 'crust_meta.json'):
        with open(os.path.join(OUT, fn), 'rb') as s, open(os.path.join(OUT_MIRROR, fn), 'wb') as d:
            d.write(s.read())
    print('mirrored to', OUT_MIRROR)


if __name__ == '__main__':
    main()
