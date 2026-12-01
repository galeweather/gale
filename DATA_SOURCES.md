# Data sources for baked files

Files under `docs/data/` that are made once by a script and served as static files (no fetch at
run time). The live weather layers are made by the Actions pipeline and are described in the README.

## Magnetic main field (WMM2025)

| | |
|---|---|
| Source | NOAA NCEI World Magnetic Model WMM2025 and WMM2015, https://www.ncei.noaa.gov/products/world-magnetic-model . Public domain. |
| Endpoint | None at bake time: the coefficient files ship with pygeomag 1.1.0. Test values: `scripts/data/WMM2025_TEST_VALUES.txt`. |
| Script | `scripts/magnetic_grid.py` (self-test against NOAA's test values first) |
| Output | `docs/data/mag/{x,y,z}{2025,2030}.png`, `f2015.png`, `meta.json` (about 1.0 MB) |
| Cadence | Once per model release. WMM2025 is valid to 2030.0; the page stops showing values after that. |
| Gotchas | Values at sea level. Components are linear in time inside the model's life, so two epochs give any date exactly. |

## Crustal anomaly (EMAG2v3)

| | |
|---|---|
| Source | Meyer, B., Saltus, R., Chulliat, A. (2017). EMAG2v3: Earth Magnetic Anomaly Grid (2-arc-minute resolution). NOAA NCEI. doi:10.7289/V5H70CVX. Product page https://www.ncei.noaa.gov/products/earth-magnetic-model-anomaly-grid-2 . "Not subject to copyright protection within the United States." "Not to be used for navigation." |
| Endpoint | The GMT remote data server copy, EMAG2v3 at 4 km altitude, original 2 arc-minute pixel grid: `https://oceania.generic-mapping-tools.org/server/earth/earth_mag4km/earth_mag4km_02m_p/{N30W180,N30W120,S30W180,S30W120}.earth_mag4km_02m_p.jp2` (5.1 MB for the four tiles that cover the box). Encoding from `earth_mag4km_server.txt`: int16, value = int x 0.4 + 2600 nT, -32768 no data. |
| Why that copy | NOAA's own GeoTIFFs (239,593,097 bytes each) sit under `www.ngdc.noaa.gov/geomag/data/`, which that host's robots.txt disallows for every agent (read 2026-12-01). The GMT server has no robots.txt, serves only the tiles needed, and labels the grid "EMAG2v3 at 4km altitude ... original at 02x02 arc minutes [Meyer et al., 2017]". |
| Script | `scripts/emag2_grid.py --src <folder with the four tiles>`; raw tiles are kept outside the repo with their sha256 sums. |
| Output | `docs/data/mag/crust_hi.png` (2100 x 1050, the source cells, about 1.29 MB), `crust_lo.png` (700 x 350, 3 x 3 block means, about 250 KB), `crust_meta.json`. The page loads `lo` in Magnetic mode and `hi` from zoom 6. |
| Cadence | Never (fixed 2017 release). |
| Gotchas | Values are the anomaly as it would read 4 km above the geoid, so features smaller than a few km are smoothed. Wavelengths over about 300 km come from the MF7 satellite model. No-data cells (no survey) are marked in the file and drawn hatched. |
| OPEN | The EMAG2v3 error grid (`EMAG2_V3_Error_DataTiff.tif`) exists only on the NOAA path above, so this bake carries no per-cell error estimate (blue channel 0). A single download of it by hand, then a rebake, would add it. |

## Observatory grade (USGS)

| | |
|---|---|
| Source | USGS Geomagnetism Program observatory data (US Government work), `https://geomag.usgs.gov/ws/data/?id=<ID>&elements=F&sampling_period=60&format=json`; station list `https://geomag.usgs.gov/ws/observatories/`. |
| Script | `scripts/mag_grade.py --usgs <folder> [--fetch] [--pattern]` |
| Output | `docs/data/mag/crust_grade.json`: quiet-night measured field at BOU, BSL, FRD, FRN, NEW, TUC against the main-field model, main + crust, and WMMHR2025; median errors; whether the sum ships. `--pattern` also checks the crust grid against WMMHR's crust (correlation), and `--pattern-bad` proves that check fails on a flipped grid. |
| Cadence | By hand, when a grid changes. |
| Gotchas | Seen 2026-12-01: the hourly product returned only nulls, so hourly means are made from 1-minute data; FRD has no scalar F after 2026-06-26 and NEW none in June 2026, so each station uses its own month (in the script). |

## Live card rows (fetched by the browser, not baked)

Only in the magnetic test mode (`?lab=1`), only when a card opens. At most one request per host per
card, answers kept in memory 10 minutes (failures 2 minutes), 8 s deadline per request. Code:
`frontend/mag-lab.js`, section "Today's wiggle".

| | |
|---|---|
| Kp | NOAA SWPC `https://services.swpc.noaa.gov/products/noaa-planetary-k-index.json` (about 4.9 KB, 7 days of 3-hour rows, `access-control-allow-origin: *`). SWPC's footer points to the NWS disclaimer, https://www.weather.gov/disclaimer : public domain unless noted, no implied endorsement. Words: SWPC glossary activity levels by a index (quiet 0-7, unsettled 8-15, active 16-29, storm 30 up) on the feed's `a_running`; storm level from the G scale on https://www.swpc.noaa.gov/products/planetary-k-index . |
| F, 24 h | USGS `https://geomag.usgs.gov/ws/data/?id=<ID>&elements=F&sampling_period=60&format=json&starttime=...&endtime=...` (about 53 KB). Nearest of BOU, BSL, FRD, FRN, NEW, TUC within 2,000 km (coordinates from `https://geomag.usgs.gov/ws/observatories/`). |
| Ladder | Nearest station first; a station with fewer than 720 of 1,441 readings, or an HTTP error, hands to the next nearest (3 tries); no answer at all from a host ends the ladder; terminal state "live reading unavailable". |
| Gotchas | Seen 2026-12-01: FRD has no F after 2026-06-26, so a Virginia card uses the next station and names it. USGS 1-minute values are provisional ("adjusted"). Neither host has a robots.txt. OPEN: the usgs.gov copyrights page answered 403 to a plain request, so USGS reuse terms are Assumed public domain (US Government work) until read. |

## Tide stations and predictions (NOAA CO-OPS)

Only in the ocean test mode (`?lab=1`). Code: `frontend/ocean-lab.js`; ranking tests: `node scripts/test_tide_math.js [year.json ...]`.

| | |
|---|---|
| Source | NOAA Center for Operational Oceanographic Products and Services (CO-OPS). Terms: https://tidesandcurrents.noaa.gov/disclaimers.html (read 2026-12-01): "The information on government servers are in the public domain, unless specifically annotated otherwise, and may be used freely by the public"; NOS asks for attribution. |
| robots.txt | `api.tidesandcurrents.noaa.gov/robots.txt` answers with the API gateway's 403 JSON, the same answer as any made-up path, so there is no robots file; `tidesandcurrents.noaa.gov/robots.txt` is a 404 page (both read 2026-12-01). |
| Baked file | `docs/data/ocean/tide_stations.json` (235,648 bytes, 71 KB gzipped; 3,502 stations: 1,260 reference, 2,242 subordinate) from `https://api.tidesandcurrents.noaa.gov/mdapi/prod/webapi/stations.json?type=tidepredictions` (2,042,754 bytes, fetched once 2026-12-01, raw kept outside the repo with its sha256). Script: `scripts/tide_stations.py --src <raw file>`; no network call. Fields: id, name, lat, lon, type (R/S), tz (standard-time offset), ref (reference station of an S station). |
| Fetched by the browser on a dot click only | `datagetter?product=predictions&interval=hilo&datum=MLLW&units=english&application=galeweather` for the next 4 days from yesterday in `time_zone=lst_ldt` (about 800 bytes) and the calendar year in `time_zone=gmt` (about 70 KB; only its highs are kept, in localStorage per station and year, 30 station-years at most); `mdapi/prod/webapi/stations/<id>/floodlevels.json` and `datums.json` for reference stations. All send `access-control-allow-origin: *`. 10 s deadline per request; a 429 or 403 stops every further tide request until reload. |
| Cadence | Station list by hand, a few times a year. Predictions do not change once published. |
| Gotchas | Subordinate stations answer `interval=hilo` (checked 2026-12-01 on 1610367) and have no flood levels (404), so they get no flood line. `floodlevels.json` carries no datum field; its values are on the station datum (STND): Key West `nos_minor` 8.08 = MHHW 6.37 + 1.71 ft, which is NOAA's derived minor threshold 0.04 x GT + 0.50 m (Sweet et al. 2018) for GT 1.81 ft, and San Francisco 13.69 = 11.82 + 1.87 the same way. The page converts with `datums.json`: minor above MLLW = nos_minor - MLLW. `lst_ldt` applies daylight time outside US states too (Bermuda, checked), so the page finds each station's offset by matching the local-time highs to the GMT highs instead of using a zone table. NOAA's own prediction page labels its table "Time (GMT)" while showing LST/LDT times. |

