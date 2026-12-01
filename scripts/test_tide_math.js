// Unit tests for the tide math in frontend/ocean-lab.js (the king-tide rank and the offset match).
//   node scripts/test_tide_math.js [year.json ...]
// Each optional argument is a saved NOAA datagetter answer (interval=hilo, time_zone=gmt, one
// calendar year); for each, the test prints the king-tide cut-off and checks that the highest
// high flags and the median high does not. Exit 1 on any failure.
'use strict';
const fs = require('fs');
const path = require('path');
const T = require(path.join(__dirname, '..', 'frontend', 'ocean-lab.js'));

let fails = 0;
function ok(cond, msg) { console.log((cond ? 'PASS ' : 'FAIL ') + msg); if (!cond) fails++; }

// 1. Fixture: 100 highs 1..100. Top 5% = 100, 99, 98, 97, 96.
const h100 = Array.from({ length: 100 }, (_, i) => i + 1);
let r = T.rankHigh(96, h100);
ok(r.king && r.cutoff === 96 && r.k === 5 && r.atOrAbove === 5, 'fixture: 96 of 1..100 is in the top 5% (cut-off 96)');
r = T.rankHigh(95, h100);
ok(!r.king && r.atOrAbove === 6, 'fixture: 95 is not');
r = T.rankHigh(50, h100);
ok(!r.king && Math.round(r.pct) === 51, 'fixture: median 50 is not, ranks top 51%');
// n not a multiple of 20: 705 highs -> ceil(35.25) = 36 in the top band.
const h705 = Array.from({ length: 705 }, (_, i) => i);
r = T.rankHigh(704 - 35, h705);
ok(r.k === 36 && r.king, '705 highs: the 36th highest is in');
ok(!T.rankHigh(704 - 36, h705).king, '705 highs: the 37th is not');
// Ties at the cut-off count as in.
const ties = h100.slice(0, 94).concat([96, 96, 96, 96, 96, 96]);
ok(T.rankHigh(96, ties).king, 'tie at the cut-off counts as in');
ok(T.rankHigh(1, []) === null && T.rankHigh(NaN, h100) === null, 'empty year or bad value gives no rank');

// 2. Offset match: local wall time = UTC - 5 h (EST), then - 4 h (EDT).
const g = [{ t: Date.UTC(2026, 11, 1, 21, 5), m: 1512 }, { t: Date.UTC(2026, 11, 2, 9, 25), m: 1587 }];
const loc = [{ t: Date.UTC(2026, 11, 1, 16, 5), m: 1512 }];
ok(T.matchOffset(loc, g, -5) === -300, 'offset: EST station matched at -300 min');
ok(T.matchOffset([{ t: Date.UTC(2026, 11, 1, 17, 5), m: 1512 }], g, -5) === -240, 'offset: daylight time found at -240 min');
ok(T.matchOffset([{ t: Date.UTC(2026, 11, 1, 16, 5), m: 9999 }], g, -5) === null, 'offset: no height match gives null');
ok(T.parseWall('2026-12-01 16:05') === Date.UTC(2026, 11, 1, 16, 5) && isNaN(T.parseWall('junk')), 'parseWall');
ok(T.upcoming([{ t: 1 }, { t: 5 }, { t: 3600e3 * 48 + 2 }], 1, 48).length === 1, 'upcoming: after now and within 48 h');

// 3. Real station years.
for (const f of process.argv.slice(2)) {
  const d = JSON.parse(fs.readFileSync(f, 'utf8'));
  const highs = d.predictions.filter(e => /^H/.test(e.type)).map(e => ({ t: e.t, v: parseFloat(e.v) }));
  const vals = highs.map(h => h.v);
  const sorted = highs.slice().sort((a, b) => b.v - a.v);
  const top = sorted[0], med = sorted[Math.floor(sorted.length / 2)];
  const rt = T.rankHigh(top.v, vals), rm = T.rankHigh(med.v, vals);
  console.log(`${path.basename(f)}: ${vals.length} highs, top 5% = ${rt.k} highs from ${rt.cutoff.toFixed(3)} ft; ` +
    `highest ${top.v} ft at ${top.t} UTC; median ${med.v} ft at ${med.t} UTC`);
  ok(rt.king && !rm.king, `${path.basename(f)}: highest flags, median does not`);
  const kings = highs.filter(h => h.v >= rt.cutoff);
  console.log('  king highs (UTC): ' + kings.map(h => `${h.t} ${h.v}`).join('; '));
}
console.log(fails ? `${fails} FAILED` : 'all passed');
process.exit(fails ? 1 : 0);
