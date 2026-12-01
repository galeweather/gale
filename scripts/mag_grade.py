"""Grade the magnetic layers against measured field strength at the USGS observatories.

Run by hand after emag2_grid.py:

    /opt/anaconda3/bin/python3 scripts/mag_grade.py --usgs DIR [--fetch]

DIR holds one file per observatory, <ID>_<YYYY-MM>_F_60.json, as returned by the USGS
Geomagnetism web service (US Government work):
    https://geomag.usgs.gov/ws/data/?id=<ID>&elements=F&sampling_period=60&format=json
        &starttime=<month start>T00:00:00Z&endtime=<month end>T23:59:00Z
Gotchas seen 2026-12-01: the hourly product (sampling_period=3600) came back all null for every
station, so hourly means are made here from the 1-minute values (an hour counts with 50 or more
minutes). FRD has no scalar F after 2026-06-26 and NEW none in June 2026, so each station uses
the latest month that has it (STATION_MONTH); quiet days are picked within each month.
--fetch downloads any missing file, one at a time, 5 to 10 s apart, honest User-Agent, and stops
on the first answer that is not 200.

Observatories: the six USGS observatories in the lower 48 (station list read from
https://geomag.usgs.gov/ws/observatories/ on 2026-12-01): BOU Boulder, BSL Stennis Space
Center, FRD Fredericksburg, FRN Fresno, NEW Newport, TUC Tucson.

Measured value per observatory: hourly F on its month's QUIET_DAYS quietest days (days ranked by
the largest daily range of hourly F across the stations graded in that month), night hours
NIGHT_UTC only, median.
What remains in it besides core + crust: the quiet-night ring current and other outside fields
(roughly -10 to -30 nT on quiet days, Assumed from the usual Dst range) and the site's own very
local crust, finer than any grid here.

Compared, each at the observatory's latitude, longitude and height, for the mean date of the
measured hours:
    main      WMM2025 total field (pygeomag 1.1.0)
    main+crust  WMM2025 + EMAG2v3 anomaly read from the baked crust_hi.png the way the page reads it
    WMMHR     WMMHR2025 (degree 133, pygeomag high_resolution) as a cross-check only

Sanity check of the crust grid itself (ladder rung 3), --pattern: on a 1.5 degree lattice over the
box, the EMAG2v3 anomaly averaged over each 1.5 degree block against WMMHR minus WMM (the crust
that WMMHR carries, features wider than about 300 km) at 4 km. They are built from overlapping
satellite crust models, so the pattern correlation should be clearly positive; a grid read upside
down or offset scores near zero. --pattern-bad runs the same check on the grid flipped north to
south, which must FAIL, to show the check can fail.

Ladder (plan U2): main+crust ships as the "Local field (estimate)" only if its median absolute
error is lower than main alone; otherwise the crust ships alone and is not summed. Output:
docs/data/mag/crust_grade.json (mirrored to frontend/), which the page reads for the card.
"""
import argparse
import calendar
import json
import os
import statistics
import sys
import time
import urllib.request
from datetime import datetime, timezone

import numpy as np
from pygeomag import GeoMag

HERE = os.path.dirname(os.path.abspath(__file__))
REPO = os.path.dirname(HERE)
sys.path.insert(0, HERE)
import emag2_grid  # noqa: E402

OUT = os.path.join(REPO, 'docs', 'data', 'mag')
OUT_MIRROR = os.path.join(REPO, 'frontend', 'data', 'mag')

STATIONS = ['BOU', 'BSL', 'FRD', 'FRN', 'NEW', 'TUC']
STATION_MONTH = {'BOU': '2026-06', 'BSL': '2026-06', 'FRD': '2026-06', 'FRN': '2026-06',
                 'NEW': '2026-11', 'TUC': '2026-06'}
# ASSUMPTION: five quiet days and 06-11 UTC (local night in the lower 48) leave the outside
#   field small and steady. KPI: the spread of the measured hours per station (printed).
# CHECK: if a station's spread on those hours is over 10 nT, the days were not quiet.
QUIET_DAYS = 5
NIGHT_UTC = range(6, 12)
UA = 'GaleWeather-mag-grade/1.0 (+https://galeweather.com)'


def fname(d, sid):
    return os.path.join(d, f'{sid}_{STATION_MONTH[sid]}_F_60.json')


def fetch(d):
    first = True
    for sid in STATIONS:
        p = fname(d, sid)
        if os.path.exists(p):
            continue
        month = STATION_MONTH[sid]
        y, m = map(int, month.split('-'))
        last = calendar.monthrange(y, m)[1]
        if not first:
            time.sleep(5 + 5 * (time.time() % 1))
        first = False
        url = (f'https://geomag.usgs.gov/ws/data/?id={sid}&elements=F&sampling_period=60&format=json'
               f'&starttime={month}-01T00:00:00Z&endtime={month}-{last:02d}T23:59:00Z')
        req = urllib.request.Request(url, headers={'User-Agent': UA})
        with urllib.request.urlopen(req, timeout=60) as r:
            if r.status != 200:
                raise SystemExit(f'{sid}: HTTP {r.status}; stopping')
            body = r.read()
        with open(p, 'wb') as f:
            f.write(body)
        print('fetched', sid, len(body), 'bytes')


def load(d, sid):
    j = json.load(open(fname(d, sid)))
    lon, lat, elev = j['metadata']['intermagnet']['imo']['coordinates']
    hours = {}
    for t, v in zip(j['times'], j['values'][0]['values']):
        if v is not None:
            hours.setdefault(t[:13], []).append(v)
    series = [(datetime.fromisoformat(h + ':30:00+00:00'), sum(vs) / len(vs))
              for h, vs in sorted(hours.items()) if len(vs) >= 50]
    return {'lat': lat, 'lon': lon, 'elev_m': elev, 'series': series}


def decimal_year(t):
    a = datetime(t.year, 1, 1, tzinfo=timezone.utc)
    b = datetime(t.year + 1, 1, 1, tzinfo=timezone.utc)
    return t.year + (t - a).total_seconds() / (b - a).total_seconds()


def crust_at(lat, lon, values, geo):
    """Bilinear read of the baked grid, the same arithmetic as ScalarGrid.valueAt."""
    fx = (lon - geo['lon_west']) / (geo['lon_east'] - geo['lon_west']) * (geo['width'] - 1)
    fy = (geo['lat_north'] - lat) / (geo['lat_north'] - geo['lat_south']) * (geo['height'] - 1)
    i, j = int(fx), int(fy)
    tx, ty = fx - i, fy - j
    a = values
    return (a[j, i] * (1 - tx) * (1 - ty) + a[j, i + 1] * tx * (1 - ty)
            + a[j + 1, i] * (1 - tx) * ty + a[j + 1, i + 1] * tx * ty)


# ASSUMPTION: a correct grid correlates with WMMHR's crust at r >= 0.5 at this smoothing.
# KPI: r printed for the real grid and the flipped one; measured 2026-12-01 (see BUILD notes).
# CHECK: if the box or the block size changes.
PATTERN_STEP = 1.5
PATTERN_MIN_R = 0.5


def _hr_minus_main(args):
    lat, lons, T = args
    hr = GeoMag(coefficients_file='wmm/WMMHR_2025.COF', high_resolution=True)
    wmm = GeoMag(coefficients_file='wmm/WMM_2025.COF')
    return [hr.calculate(glat=lat, glon=lon, alt=4.0, time=T).f - wmm.calculate(glat=lat, glon=lon, alt=4.0, time=T).f
            for lon in lons]


def pattern_check(flip=False):
    from multiprocessing import Pool
    meta = json.load(open(os.path.join(OUT, 'crust_meta.json')))
    geo = meta['levels']['hi']
    c = emag2_grid.decode_png(os.path.join(OUT, geo['file']))
    if flip:
        c = c[::-1]
    k = int(round(PATTERN_STEP / geo['node_spacing_deg']))
    blocks = emag2_grid.block_mean(c, k, need=k * k // 2)
    lat0, lon0 = geo['lat_north'] + geo['node_spacing_deg'] / 2, geo['lon_west'] - geo['node_spacing_deg'] / 2
    lats = [lat0 - (j + 0.5) * PATTERN_STEP for j in range(blocks.shape[0])]
    lons = [lon0 + (i + 0.5) * PATTERN_STEP for i in range(blocks.shape[1])]
    with Pool() as pool:
        ref = np.array(pool.map(_hr_minus_main, [(lat, lons, 2026.0) for lat in lats]))
    ok = np.isfinite(blocks)
    r = float(np.corrcoef(blocks[ok], ref[ok])[0, 1])
    passed = r >= PATTERN_MIN_R
    print(f'pattern check{" (grid FLIPPED, must fail)" if flip else ""}: {ok.sum()} blocks, '
          f'r = {r:.3f} against WMMHR crust; {"PASS" if passed else "FAIL"} (needs r >= {PATTERN_MIN_R})')
    return passed, r


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('--usgs', required=True)
    ap.add_argument('--fetch', action='store_true')
    ap.add_argument('--pattern', action='store_true', help='also run the crust sanity check against WMMHR')
    ap.add_argument('--pattern-bad', action='store_true', help='run the sanity check on a flipped grid (must fail) and stop')
    a = ap.parse_args()
    if a.pattern_bad:
        passed, _ = pattern_check(flip=True)
        sys.exit(1 if not passed else 0)
    pattern = None
    if a.pattern:
        passed, r = pattern_check()
        if not passed:
            print('CRUST GRID FAILED ITS SANITY CHECK: layer stays off (OPEN)')
            sys.exit(1)
        pattern = {'r': round(r, 3), 'blocks_deg': PATTERN_STEP, 'min_r': PATTERN_MIN_R}
    if a.fetch:
        fetch(a.usgs)

    st = {sid: load(a.usgs, sid) for sid in STATIONS}

    # Quiet days, per month: rank days by the largest daily range of hourly F across the
    # stations graded in that month (a day counts only when every one of them has 20+ hours).
    quiet = set()
    for month in sorted(set(STATION_MONTH.values())):
        group = [sid for sid in STATIONS if STATION_MONTH[sid] == month]
        days = {}
        for sid in group:
            per = {}
            for t, v in st[sid]['series']:
                per.setdefault(t.date(), []).append(v)
            for day, vs in per.items():
                if len(vs) >= 20:
                    days.setdefault(day, {})[sid] = max(vs) - min(vs)
        ranked = sorted((max(r.values()), day) for day, r in days.items() if len(r) == len(group))
        if len(ranked) < QUIET_DAYS:
            raise SystemExit(f'{month}: only {len(ranked)} days with data at {group}')
        pick = sorted(day for _, day in ranked[:QUIET_DAYS])
        quiet.update(pick)
        print(f'{month} ({" ".join(group)}) quiet days:', ', '.join(str(d) for d in pick),
              f'| largest daily range on them: {ranked[QUIET_DAYS - 1][0]:.1f} nT')

    meta = json.load(open(os.path.join(OUT, 'crust_meta.json')))
    geo = meta['levels']['hi']
    crust = emag2_grid.decode_png(os.path.join(OUT, geo['file']))

    wmm = GeoMag(coefficients_file='wmm/WMM_2025.COF')
    hr = GeoMag(coefficients_file='wmm/WMMHR_2025.COF', high_resolution=True)
    rows = []
    for sid in STATIONS:
        s = st[sid]
        pick = [(t, v) for t, v in s['series'] if t.date() in quiet and t.hour in NIGHT_UTC]
        meas = statistics.median(v for _, v in pick)
        spread = max(v for _, v in pick) - min(v for _, v in pick)
        T = sum(decimal_year(t) for t, _ in pick) / len(pick)
        lat, lon, alt = s['lat'], s['lon'], s['elev_m'] / 1000
        lon = lon - 360 if lon > 180 else lon
        f_main = wmm.calculate(glat=lat, glon=lon, alt=alt, time=T).f
        f_hr = hr.calculate(glat=lat, glon=lon, alt=alt, time=T).f
        c = float(crust_at(lat, lon, crust, geo))
        rows.append({'id': sid, 'lat': lat, 'lon': round(lon, 3), 'elev_m': s['elev_m'], 'hours': len(pick),
                     'measured_nT': round(meas, 1), 'spread_nT': round(spread, 1), 'date': round(T, 4),
                     'main_nT': round(f_main, 1), 'crust_nT': round(c, 1), 'wmmhr_nT': round(f_hr, 1),
                     'err_main': round(f_main - meas, 1), 'err_sum': round(f_main + c - meas, 1),
                     'err_wmmhr': round(f_hr - meas, 1)})

    print(f'{"obs":4s} {"measured":>9s} {"spread":>6s} | {"main":>9s} {"err":>7s} | {"crust":>6s} {"main+crust err":>14s} | {"WMMHR":>9s} {"err":>7s}')
    for r in rows:
        print(f'{r["id"]:4s} {r["measured_nT"]:9.1f} {r["spread_nT"]:6.1f} | {r["main_nT"]:9.1f} {r["err_main"]:+7.1f} | '
              f'{r["crust_nT"]:+6.1f} {r["err_sum"]:+14.1f} | {r["wmmhr_nT"]:9.1f} {r["err_wmmhr"]:+7.1f}')
    med = {k: statistics.median(abs(r[k]) for r in rows) for k in ('err_main', 'err_sum', 'err_wmmhr')}
    print('median |error| nT: main {err_main:.1f}, main+crust {err_sum:.1f}, WMMHR {err_wmmhr:.1f}'.format(**med))
    sum_wins = med['err_sum'] < med['err_main']
    print('LADDER:', 'main+crust has the lower median error: ship the sum' if sum_wins
          else 'main+crust does NOT beat main alone: crust ships alone, no sum')

    out = {'station_month': STATION_MONTH, 'quiet_days': [str(d) for d in sorted(quiet)], 'night_utc_hours': list(NIGHT_UTC),
           'stations': rows,
           'median_abs_error_nT': {'main': round(med['err_main'], 1), 'main_plus_crust': round(med['err_sum'], 1),
                                   'wmmhr': round(med['err_wmmhr'], 1)},
           'ship_sum': sum_wins,
           'pattern_check': pattern,
           'source': 'USGS Geomagnetism Program observatory data, geomag.usgs.gov/ws/data, hourly F',
           'graded': time.strftime('%Y-%m-%d')}
    for d in (OUT, OUT_MIRROR):
        with open(os.path.join(d, 'crust_grade.json'), 'w') as f:
            json.dump(out, f, indent=1)
    print('wrote crust_grade.json')


if __name__ == '__main__':
    main()
