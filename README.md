# Gale

Free, open-source weather map for the United States. Radar, satellite, forecasts and alerts on one dark map. No accounts, no API keys, no tracking.

**[galeweather.com](https://galeweather.com/)**

## What It Does

- **Radar**: MRMS mosaic, refreshed every 2 minutes, with a radar loop on the timeline
- **Temperature, wind and precipitation**: HRRR forecast layers out to 18 hours, played on the timeline; wind drawn as moving particles
- **Elevation**: radar drawn in 3D over terrain
- **Satellite**: GOES imagery
- **Alerts**: NWS warning polygons colored by severity
- **Jet stream**: 250 mb winds in knots
- **2D, Tilt and 3D** views over terrain
- **Point forecast**: click anywhere for the temperature there and the NWS hourly forecast
- **Search**: find any US place by name

The badge at the bottom right shows which forecast run is on the map and how old it is, and says so plainly when the run is late.

## Tech

One HTML file, no build step, no backend.

MapLibre GL JS draws the map on an OpenFreeMap vector basemap (OpenStreetMap data). Radar, satellite, alerts and point forecasts come straight from free public sources (Iowa State Mesonet, NWS). HRRR forecast images are rendered by a GitHub Actions workflow (`worker/render_all.py`, one image per layer per forecast hour) and served from Cloudflare R2.

## Run Locally

Serve `docs/` with any static server (for example `python3 -m http.server` inside `docs/`) and open it in a browser.

## Project Structure

```
docs/index.html         the app, served by GitHub Pages
docs/sw.js              service worker for image caching
frontend/               copy of docs/
worker/                 HRRR image renderer (used by the Actions workflow)
scripts/                atmosphere profile, R2 write budget guard
coordinator/            volunteer compute work queue (not deployed)
.github/workflows/      HRRR forecast image pipeline
```

## Data Sources

All free, no API keys required:

| Source | Data |
|--------|------|
| Iowa State Mesonet | MRMS radar, GOES satellite |
| NOAA HRRR | Temperature, wind and precipitation forecasts |
| NWS API | Alerts, point forecasts |
| Nominatim | Place search |
| OpenFreeMap | Basemap, place names (OpenStreetMap data) |
| AWS Terrain Tiles | Elevation for 3D |
| NOAA World Magnetic Model WMM2025 (public domain) | Magnetic field test mode (`?lab=1` only): baked once by `scripts/magnetic_grid.py` into `docs/data/mag/`. Model values, not for navigation |
| EMAG2v3 crustal magnetic anomaly (Meyer, Saltus, Chulliat 2017, doi 10.7289/V5H70CVX; not subject to US copyright) | Crust and local-field estimate in the magnetic test mode, lower 48 box only: baked once by `scripts/emag2_grid.py`, graded against six USGS observatories by `scripts/mag_grade.py`. Measured 4 km up, not for navigation. See `DATA_SOURCES.md` |
| NOAA SWPC planetary K-index (`services.swpc.noaa.gov/products/noaa-planetary-k-index.json`) | Magnetic test mode card only: the latest 3-hour Kp with a plain word (SWPC glossary activity levels, NOAA G scale). Fetched by the browser when a card opens, kept in memory 10 minutes |
| USGS Geomagnetism Program observatories BOU, BSL, FRD, FRN, NEW, TUC (`geomag.usgs.gov/ws/data`, station list `geomag.usgs.gov/ws/observatories`) | Magnetic test mode card only: the last 24 hours of 1-minute total field from the nearest observatory with recent readings, drawn as one small line beside the yearly drift. Provisional data; fetched by the browser when a card opens, kept in memory 10 minutes |
| NOAA CO-OPS tide predictions (`api.tidesandcurrents.noaa.gov`; public domain per https://tidesandcurrents.noaa.gov/disclaimers.html) | Ocean test mode (`?lab=1` only): 3,502 tide-prediction stations trimmed once by `scripts/tide_stations.py` into `docs/data/ocean/` (dots from zoom 6). Clicking a dot fetches the next days of highs and lows (station local time), the year's highs for the king-tide rank (kept in the browser per station and year) and, for reference stations, the minor flood level. Astronomical tide only, not for navigation. "King tide" is a popular, non-scientific term (https://oceanservice.noaa.gov/facts/kingtide.html); the page's rule is the top 5% of the year's predicted highs at that station. See `DATA_SOURCES.md` |

## License

MIT
