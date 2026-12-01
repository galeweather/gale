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
