#!/usr/bin/env python3
"""R2 Class A budget guard for the HRRR tile workflow.

Cloudflare R2's free tier includes 1,000,000 Class A operations per month
(PutObject, DeleteObject, ListObjects, multipart calls). Source: Cloudflare
R2 pricing page, https://developers.cloudflare.com/r2/pricing/ (read 2026-09-16).
July 2026 this bucket used ~3.95M Class A, so the workflow meters itself.

The meter is the workflow's own work, not Cloudflare analytics (no extra token):
  * every `upload:` / `delete:` line (including `... failed:`) from aws s3 = 1 op
    (since item C the workflow uploads with `aws s3 cp`: upload lines only, no
    deletes, no lists, no ##SYNC markers)
  * every `aws s3 sync` (legacy tile path, marked `##SYNC`) lists the destination prefix: ListObjectsV2 returns at most
    1,000 keys per call, so lists = ceil((local files + deletes) / 1000), plus 1
    spare call per prefix as a conservative margin (the destination holds at most
    the local set plus what sync deleted)
  * files over 8 MiB go multipart in aws cli (create + parts + complete): counted
    as ceil(size / 8 MiB) + 2 each, on top of their upload line
  * the counter write itself = 1 op; the counter read is Class B (not counted)

Counter object: s3://gale-tiles/_ops/classA-YYYY-MM.json (UTC month).

Subcommands
  gate    read the counter; exit 0 = go, 3 = paused (budget), 2 = counter unreadable.
          On pause, writes a `paused` field into temperature/metadata.json (the
          file the site reads) and adds those ops to the counter.
          Fails CLOSED: any read error other than "no object yet this month" = exit 2,
          and nothing is uploaded or written.
  record  parse the sync log, add this run's ops to the base the gate read, write
          the counter, print the run's count.

Fixture mode: --counter-file PATH reads/writes a local file instead of R2, and
--dry never touches R2. Used to prove the guard before enabling the schedule.
"""

import argparse
import json
import math
import os
import re
import subprocess
import sys
import tempfile
from datetime import datetime, timezone

BUCKET = "gale-tiles"

# ASSUMPTION: 900K of the 1M free Class A per month is the safe ceiling for this bucket.
# KPI: Cloudflare analytics month total for gale-tiles vs this counter; if they differ >10%, re-derive the meter.
# CHECK: monthly bill read (maintenance SOP); note the 1M allowance is ACCOUNT-wide, other buckets share it.
LIMIT = 900_000

# ASSUMPTION: one run never exceeds 20,000 Class A. July measured ~5,300 per run; the
# first run on 2026-11-27 (run 45932575557) measured 17,161 (4,737 one-time .aux.xml
# deletes + ~4,183 png keys deleted and re-uploaded in the same sync).
# KPI: the `run_ops` printed by `record`; if any run passes 16,000, raise this or cut the run.
# CHECK: every run prints its count; reviewed at item C.
RESERVE = 20_000

MULTIPART_THRESHOLD = 8 * 1024 * 1024  # aws cli default multipart_threshold, 8 MiB

EXIT_GO, EXIT_UNREADABLE, EXIT_PAUSED = 0, 2, 3


def month_key(now=None):
    now = now or datetime.now(timezone.utc)
    return now.strftime("%Y-%m")


def counter_key(month):
    return f"_ops/classA-{month}.json"


def endpoint():
    acct = os.environ.get("R2_ACCOUNT_ID", "")
    if not acct:
        raise RuntimeError("R2_ACCOUNT_ID not set")
    return f"https://{acct}.r2.cloudflarestorage.com"


def aws(args):
    return subprocess.run(["aws", *args, "--endpoint-url", endpoint()],
                          capture_output=True, text=True)


def parse_counter(text, month):
    data = json.loads(text)
    count = data["count"]
    if not isinstance(count, int) or count < 0:
        raise ValueError(f"bad count {count!r}")
    if data.get("month") != month:
        raise ValueError(f"counter month {data.get('month')!r} != {month}")
    return count


def read_counter(month, counter_file):
    """Return the month's count. Raises on anything except 'no counter yet'."""
    if counter_file:
        if not os.path.exists(counter_file):
            return 0
        with open(counter_file) as fh:
            return parse_counter(fh.read(), month)
    with tempfile.NamedTemporaryFile(delete=False) as tmp:
        path = tmp.name
    try:
        r = aws(["s3api", "get-object", "--bucket", BUCKET,
                 "--key", counter_key(month), path])
        if r.returncode != 0:
            if "NoSuchKey" in r.stderr:
                return 0  # first run of the month
            raise RuntimeError(f"counter read failed: {r.stderr.strip()[:300]}")
        with open(path) as fh:
            return parse_counter(fh.read(), month)
    finally:
        os.unlink(path)


def write_counter(month, count, counter_file, dry, run_ops):
    body = json.dumps({
        "month": month,
        "count": count,
        "limit": LIMIT,
        "last_run_ops": run_ops,
        "updated_at": datetime.now(timezone.utc).isoformat(),
        "note": "Class A ops metered by scripts/r2_budget.py from the workflow's own aws output",
    }, indent=2)
    if dry:
        print(f"[dry] would write {counter_key(month)}: {body}")
        return
    if counter_file:
        with open(counter_file, "w") as fh:
            fh.write(body)
        return
    with tempfile.NamedTemporaryFile("w", delete=False, suffix=".json") as tmp:
        tmp.write(body)
        path = tmp.name
    try:
        r = aws(["s3api", "put-object", "--bucket", BUCKET, "--key", counter_key(month),
                 "--body", path, "--content-type", "application/json",
                 "--cache-control", "no-store"])
        if r.returncode != 0:
            raise RuntimeError(f"counter write failed: {r.stderr.strip()[:300]}")
    finally:
        os.unlink(path)


def mark_paused(month, count, dry):
    """Write a visible `paused` field into temperature/metadata.json. Returns Class A used."""
    paused = {
        "reason": "r2_class_a_budget",
        "month": month,
        "class_a_count": count,
        "limit": LIMIT,
        "at": datetime.now(timezone.utc).isoformat(),
    }
    if dry:
        print(f"[dry] would set temperature/metadata.json paused = {json.dumps(paused)}")
        return 0
    key = "temperature/metadata.json"
    with tempfile.NamedTemporaryFile(delete=False, suffix=".json") as tmp:
        path = tmp.name
    try:
        r = aws(["s3api", "get-object", "--bucket", BUCKET, "--key", key, path])  # Class B
        meta = {}
        if r.returncode == 0:
            with open(path) as fh:
                meta = json.load(fh)
        meta["paused"] = paused
        with open(path, "w") as fh:
            json.dump(meta, fh, indent=2)
        r = aws(["s3api", "put-object", "--bucket", BUCKET, "--key", key, "--body", path,
                 "--content-type", "application/json", "--cache-control", "public, max-age=300"])
        if r.returncode != 0:
            print(f"paused-flag write failed: {r.stderr.strip()[:300]}", file=sys.stderr)
        return 1
    finally:
        os.unlink(path)


def cmd_gate(a):
    month = month_key()
    try:
        current = read_counter(month, a.counter_file)
    except Exception as exc:  # fail CLOSED
        print(f"GUARD: counter unreadable ({exc}); NOT uploading.", file=sys.stderr)
        return EXIT_UNREADABLE
    projected = current + RESERVE
    print(f"GUARD: month {month} Class A so far {current:,}; "
          f"projected after this run <= {projected:,}; limit {LIMIT:,}")
    if projected > LIMIT:
        print("GUARD: PAUSED, budget would pass the limit. Skipping pipeline and upload.")
        used = mark_paused(month, current, a.dry)
        try:
            write_counter(month, current + used + 1, a.counter_file, a.dry, used + 1)
        except Exception as exc:
            print(f"GUARD: counter write failed ({exc})", file=sys.stderr)
        return EXIT_PAUSED
    if a.state:
        with open(a.state, "w") as fh:
            json.dump({"month": month, "base": current}, fh)
    print("GUARD: go")
    return EXIT_GO


LINE_OP = re.compile(r"^(upload|delete)( failed)?:")
LINE_PREFIX = re.compile(r"^##SYNC (\S+) (\d+)$")


def count_ops(log_path, output_dir):
    puts = deletes = lists = 0
    syncs = []  # [layer, local_files, deletes]
    with open(log_path, errors="replace") as fh:
        for line in fh:
            line = line.strip()
            m = LINE_PREFIX.match(line)
            if m:
                syncs.append([m.group(1), int(m.group(2)), 0])
                continue
            m = LINE_OP.match(line)
            if not m:
                continue
            if m.group(1) == "upload":
                puts += 1
            else:
                deletes += 1
                if syncs:
                    syncs[-1][2] += 1
    for _layer, local, dels in syncs:
        lists += math.ceil((local + dels) / 1000) + 1
    multipart = 0
    if output_dir and os.path.isdir(output_dir):
        for root, _dirs, files in os.walk(output_dir):
            for f in files:
                size = os.path.getsize(os.path.join(root, f))
                if size > MULTIPART_THRESHOLD:
                    multipart += math.ceil(size / MULTIPART_THRESHOLD) + 2
    return {"puts": puts, "deletes": deletes, "lists": lists,
            "list_prefixes": len(syncs), "multipart_extra": multipart}


def cmd_record(a):
    with open(a.state) as fh:
        state = json.load(fh)
    ops = count_ops(a.log, a.output_dir)
    run_ops = ops["puts"] + ops["deletes"] + ops["lists"] + ops["multipart_extra"] + 1
    total = state["base"] + run_ops
    print(f"RUN CLASS A: {run_ops:,} = puts {ops['puts']:,} + deletes {ops['deletes']:,} "
          f"+ lists {ops['lists']:,} ({ops['list_prefixes']} prefixes, conservative) "
          f"+ multipart {ops['multipart_extra']:,} + counter write 1")
    print(f"MONTH {state['month']} CLASS A: {state['base']:,} -> {total:,} of {LIMIT:,}")
    write_counter(state["month"], total, a.counter_file, a.dry, run_ops)
    if a.summary and os.environ.get("GITHUB_STEP_SUMMARY"):
        with open(os.environ["GITHUB_STEP_SUMMARY"], "a") as fh:
            fh.write(f"R2 Class A this run: {run_ops:,}; month {state['month']}: "
                     f"{total:,} of {LIMIT:,}\n")
    return 0


def main():
    p = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    sub = p.add_subparsers(dest="cmd", required=True)
    g = sub.add_parser("gate")
    g.add_argument("--state", help="write {month, base} here for `record`")
    r = sub.add_parser("record")
    r.add_argument("--state", required=True)
    r.add_argument("--log", required=True)
    r.add_argument("--output-dir")
    r.add_argument("--summary", action="store_true")
    for sp in (g, r):
        sp.add_argument("--counter-file", help="fixture: local counter instead of R2")
        sp.add_argument("--dry", action="store_true", help="never write to R2")
    a = p.parse_args()
    return cmd_gate(a) if a.cmd == "gate" else cmd_record(a)


if __name__ == "__main__":
    sys.exit(main())
