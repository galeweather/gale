#!/usr/bin/env python3
"""Render every layer-hour image for the latest HRRR run (GitHub Actions entry).

    python3 worker/render_all.py --out build/r2

Writes files at their R2 keys under --out:
    img/<variable>/fHH-<size>.png   (process.render_image, the one render path)
    temperature/metadata.json       (the file the site reads; written LAST by the
                                     workflow's upload step so it never points at
                                     images that are not up yet)
Exit 0 = rendered (or NOMADS had no run: nothing written), 1 = f00 temperature
failed (no metadata written, the site keeps the previous run).
"""

import argparse
import json
import os
import sys
from datetime import datetime, timezone, timedelta

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import process as P  # noqa: E402


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--out", required=True)
    a = ap.parse_args()

    date_str, hour_str = P.find_latest_hrrr_run()
    if date_str is None:
        print("NOMADS unavailable: no HRRR run with f18 in the last 6 hours. Nothing written.")
        return 0
    run = P.Run(date_str, hour_str)
    run_dt = datetime.strptime(date_str + hour_str, "%Y%m%d%H").replace(tzinfo=timezone.utc)

    done = {v: [] for v in P.LAYERS}
    for hour in range(P.MAX_FORECAST_HOUR + 1):
        for variable in P.LAYERS:
            if hour not in P.layer_hours(variable):
                continue
            try:
                for size in P.SIZES:
                    P.render_image(variable, hour, size, run=run, out_root=a.out)
                done[variable].append(hour)
            except Exception as exc:  # one bad hour must not sink the run
                print(f"WARNING: {variable} f{hour:02d} failed, previous run's image stays: {exc}")
        run.drop_hour(hour + 1)

    if 0 not in done["temperature"]:
        print("ERROR: temperature f00 failed. No metadata written.")
        return 1

    sizes = {v: {s: list(P.image_size(v, s)) for s in P.SIZES} for v in P.LAYERS}
    meta = {
        "generated_at": datetime.now(timezone.utc).isoformat(),
        "hrrr_run": f"{date_str} {hour_str}Z",
        "hrrr_date": date_str,
        "hrrr_hour": hour_str,
        "variable": "TMP:2m above ground",
        "forecast_hours": [f"f{h:02d}" for h in done["temperature"]],
        "valid_times": {f"f{h:02d}": (run_dt + timedelta(hours=h)).isoformat()
                        for h in done["temperature"]},
        "images": {
            "version": f"{date_str}{hour_str}",
            "key": "img/<variable>/fHH-<size>.png",
            "bounds": [P.IMG_LON_MIN, P.IMG_LAT_MIN, P.IMG_LON_MAX, P.IMG_LAT_MAX],
            "crs": "EPSG:3857",
            "sizes": sizes,
            "hours": {v: [f"f{h:02d}" for h in hs] for v, hs in done.items()},
            "wind_encoding": "R = u, G = v, byte / 255 * 80 - 40 = m/s; A 255 valid, 0 no data",
        },
    }
    path = os.path.join(a.out, "temperature", "metadata.json")
    os.makedirs(os.path.dirname(path), exist_ok=True)
    with open(path, "w") as fh:
        json.dump(meta, fh, indent=2)

    total = 0
    for root, _d, files in os.walk(os.path.join(a.out, "img")):
        for f in files:
            total += 1
    print(f"Rendered {total} images; hours: " +
          ", ".join(f"{v} {len(h)}" for v, h in done.items()))
    # Largest file per layer and size across all hours (the payload check reads these)
    for v in P.LAYERS:
        for s in P.SIZES:
            got = [(os.path.getsize(os.path.join(a.out, P.image_key(v, h, s))), h)
                   for h in done[v] if os.path.exists(os.path.join(a.out, P.image_key(v, h, s)))]
            if got:
                mx, hmax = max(got)
                print(f"SIZE {v} {s} {sizes[v][s][0]}x{sizes[v][s][1]}: max {mx / 1024:.1f} KB (f{hmax:02d}), "
                      f"mean {sum(g for g, _ in got) / len(got) / 1024:.1f} KB over {len(got)} hours")
    return 0


if __name__ == "__main__":
    sys.exit(main())
