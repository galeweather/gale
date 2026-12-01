"""Trim NOAA's tide-prediction station list into the small file the Ocean mode loads.

Run by hand when the station list should be refreshed (stations are added or retired a few
times a year; nothing on the page depends on a fixed count):

    curl -sS -A 'galeweather-tide-stations/1.0 (+https://galeweather.com)' \
      'https://api.tidesandcurrents.noaa.gov/mdapi/prod/webapi/stations.json?type=tidepredictions' \
      -o RAW/stations_tidepredictions.json
    python3 scripts/tide_stations.py --src RAW/stations_tidepredictions.json

The raw file (2,042,754 bytes, 3,502 stations on 2026-12-01) is fetched ONCE per refresh and
kept outside this repo with its sha256. This script makes no network call.

Source: NOAA CO-OPS Metadata API, https://api.tidesandcurrents.noaa.gov/mdapi/prod/ .
Terms: CO-OPS disclaimers, https://tidesandcurrents.noaa.gov/disclaimers.html (read 2026-12-01):
"The information on government servers are in the public domain, unless specifically annotated
otherwise, and may be used freely by the public." NOS "requests that attribution be given
whenever NOS material is reproduced"; the information "shall not be modified in content and then
presented as official government material". Data are provided "as is".
robots.txt (read 2026-12-01): api.tidesandcurrents.noaa.gov answers every unknown path, robots.txt
included, with the API gateway's 403 {"message":"Forbidden"} (a made-up path gives the same), so
there is no robots file there; tidesandcurrents.noaa.gov/robots.txt is a 404 page. No rule
disallows the API.

Output (docs/data/ocean/tide_stations.json, mirrored to frontend/data/ocean/):
    {"source": ..., "fetched": ..., "count": N,
     "fields": ["id", "name", "lat", "lon", "type", "tz", "ref"],
     "stations": [[id, name, lat, lon, type, tz, ref], ...]}
    type  "R" reference (harmonic) station, "S" subordinate (predicted from a reference station
          by time and height offsets)
    tz    the station's standard-time offset from UTC in hours (timezonecorr); the page only uses
          it if the year's predictions did not load (see ocean-lab.js, localOffset)
    ref   for S stations, the reference station id; "" for R
Coordinates are rounded to 4 decimals (about 11 m), enough to place a dot.
"""
import argparse
import hashlib
import json
import os
import sys

HERE = os.path.dirname(os.path.abspath(__file__))
REPO = os.path.dirname(HERE)
OUT = os.path.join(REPO, 'docs', 'data', 'ocean')
OUT_MIRROR = os.path.join(REPO, 'frontend', 'data', 'ocean')
NAME = 'tide_stations.json'
SOURCE_URL = 'https://api.tidesandcurrents.noaa.gov/mdapi/prod/webapi/stations.json?type=tidepredictions'


def trim(raw):
    rows, seen = [], set()
    for s in raw['stations']:
        sid = str(s.get('id') or '').strip()
        typ = s.get('type')
        lat, lon = s.get('lat'), s.get('lng')
        if not sid or sid in seen or typ not in ('R', 'S'):
            raise ValueError(f'bad station row: {s.get("id")!r} type {typ!r}')
        if not (isinstance(lat, (int, float)) and isinstance(lon, (int, float)) and -90 <= lat <= 90 and -180 <= lon <= 180):
            raise ValueError(f'bad coordinates for {sid}: {lat}, {lon}')
        tz = s.get('timezonecorr')
        if not isinstance(tz, (int, float)) or not -12 <= tz <= 14:
            raise ValueError(f'bad timezonecorr for {sid}: {tz!r}')
        seen.add(sid)
        ref = str(s.get('reference_id') or '') if typ == 'S' else ''
        rows.append([sid, ' '.join(str(s.get('name') or sid).split()), round(lat, 4), round(lon, 4), typ, tz, ref])
    rows.sort(key=lambda r: r[0])
    return rows


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('--src', required=True, help='raw stations.json?type=tidepredictions saved by curl')
    ap.add_argument('--fetched', default='2026-12-01', help='date the raw file was fetched (UTC)')
    a = ap.parse_args()
    blob = open(a.src, 'rb').read()
    raw = json.loads(blob)
    rows = trim(raw)
    if raw.get('count') != len(rows):
        sys.exit(f'count field {raw.get("count")} does not match {len(rows)} rows')
    if len(rows) < 1000:
        sys.exit(f'only {len(rows)} stations; refusing to write a short list')
    out = {
        'source': SOURCE_URL,
        'fetched': a.fetched,
        'source_sha256': hashlib.sha256(blob).hexdigest(),
        'count': len(rows),
        'fields': ['id', 'name', 'lat', 'lon', 'type', 'tz', 'ref'],
        'stations': rows,
    }
    text = json.dumps(out, separators=(',', ':'), ensure_ascii=False)
    for d in (OUT, OUT_MIRROR):
        os.makedirs(d, exist_ok=True)
        with open(os.path.join(d, NAME), 'w', encoding='utf-8') as f:
            f.write(text)
    nr = sum(1 for r in rows if r[4] == 'R')
    print(f'SIZE {NAME} {len(text.encode())} bytes, {len(rows)} stations ({nr} R, {len(rows) - nr} S), '
          f'from {len(blob)} bytes raw')


if __name__ == '__main__':
    main()
