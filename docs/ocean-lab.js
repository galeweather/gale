// Ocean mode (lab): NOAA tide stations, the next 48 hours of highs and lows, and a king-tide flag.
// Loaded only with ?lab=1, after mag-lab.js, and registers itself with that file's mode switch
// (window.__galeLab.addMode). Without the flag this file is never requested.
//
// Data:
//   data/ocean/tide_stations.json  baked by scripts/tide_stations.py from the NOAA CO-OPS station
//     list (3,502 tide-prediction stations); loaded once, on the first switch to Ocean.
//   NOAA CO-OPS API, only when a station dot is clicked (never on load, pan or zoom):
//     datagetter product=predictions interval=hilo datum=MLLW units=english, application=galeweather
//       - the next days in time_zone=lst_ldt (station local time, as NOAA's station page shows it)
//       - the whole calendar year in time_zone=gmt, for ranking; kept in localStorage per
//         station and year, so a station costs this request once a year per browser
//     mdapi floodlevels.json + datums.json (reference stations only; subordinate stations have none)
//   Terms: https://tidesandcurrents.noaa.gov/disclaimers.html (read 2026-12-01): public domain
//   unless annotated; NOS asks for attribution. No robots.txt rule covers the API (see
//   scripts/tide_stations.py).
// Polite fetch: 10 s deadline per request; a 429 or 403 from NOAA stops every further tide
// request for the rest of the visit.
// Tide values are predictions of the astronomical tide and are not for navigation.
(function () {
  'use strict';

  // ─── Tide math (pure; tested by scripts/test_tide_math.js under node) ───
  // King tide is "a popular, non-scientific term" (NOAA Ocean Service,
  // https://oceanservice.noaa.gov/facts/kingtide.html), so the flag states its own rule.
  // ASSUMPTION: the top 5% of a year's predicted highs is a fair reading of "king tide".
  // KPI: a station flags about 35 of its ~705 yearly highs (fewer at once-a-day stations).
  // CHECK: revisit if readers say the flag fires on ordinary spring tides.
  const KING_SHARE = 0.05;
  const TideMath = {
    KING_SHARE,
    // "2026-12-01 16:05" -> ms, read as if UTC (a wall-clock instant with no zone attached).
    parseWall(t) {
      const m = /^(\d{4})-(\d{2})-(\d{2}) (\d{2}):(\d{2})$/.exec(t);
      return m ? Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4], +m[5]) : NaN;
    },
    // Rank one high against a year's highs. king = among the highest KING_SHARE of them
    // (the top ceil(n * share) values; a tie with the cut-off counts as in).
    rankHigh(v, highs) {
      const n = highs.length;
      if (!n || !isFinite(v)) return null;
      const sorted = highs.slice().sort((a, b) => b - a);
      const k = Math.ceil(n * KING_SHARE);
      const cutoff = sorted[k - 1];
      let atOrAbove = 0;
      for (const h of highs) if (h >= v) atOrAbove++;
      return { n, k, cutoff, atOrAbove, pct: atOrAbove / n * 100, king: v >= cutoff };
    },
    // Station offset from UTC in minutes, found by matching highs given in station local time
    // (lst_ldt) to the same highs given in GMT: same height to the millifoot, within 3 hours of
    // the standard-time guess. This picks up daylight time wherever NOAA applies it, with no
    // zone table. null when nothing matches.
    matchOffset(localHighs, gmtHighs, tzHours) {
      for (const L of localHighs) {
        const guess = L.t - tzHours * 3600e3;
        for (const G of gmtHighs) {
          if (G.m === L.m && Math.abs(G.t - guess) <= 3 * 3600e3) {
            const off = Math.round((L.t - G.t) / 60e3);
            if (off % 15 === 0) return off;
          }
        }
      }
      return null;
    },
    // Events after nowWall and up to `hours` later (both as wall-clock ms).
    upcoming(events, nowWall, hours) {
      return events.filter(e => e.t > nowWall && e.t <= nowWall + hours * 3600e3);
    }
  };
  if (typeof module === 'object' && module.exports) module.exports = TideMath;
  if (typeof window === 'undefined') return;

  const map = window.__galeMap, lab = window.__galeLab;
  if (!map || !lab) return;
  const API = 'https://api.tidesandcurrents.noaa.gov';
  const STATIONS_URL = 'data/ocean/tide_stations.json';
  const params = new URLSearchParams(location.search);
  // Test hook ?tidenow=2026-08-12T12:00Z: pretend it is that moment (acceptance checks only).
  const hookNow = Date.parse(params.get('tidenow') || '');
  const nowMs = () => (isFinite(hookNow) ? hookNow : Date.now());
  const DEADLINE = 10000;      // per request; a hung socket ends as "did not answer"
  const NEXT_TTL = 10 * 60e3;  // the next-days answer is reused for 10 min in memory
  const DOTS_FROM_ZOOM = 6;
  const NAMES_FROM_ZOOM = 9;
  const MIN_YEAR_HIGHS = 300;  // a once-a-day station has about 350 highs a year; fewer = partial
  const LS_PREFIX = 'gale.tide.y1.';
  const LS_KEEP = 30;          // station-years kept in localStorage (about 10 KB each)

  // ─── State ───
  let stations = null, byId = null, loadState = 'idle';
  let stopped = 0;             // HTTP status that stopped tide requests for this visit (429/403)
  let active = false, openId = null, marker = null;
  const mem = new Map();       // url -> { t, v } successful answers
  const inflight = new Map();  // url -> promise
  const sent = [];             // URLs actually requested (acceptance checks)

  // ─── UI ───
  const css = document.createElement('style');
  css.textContent = `
  .ocean-ctl { display: none; }
  body.lab-ocean .ocean-ctl { display: flex; }
  body:not(.lab-ocean) .ocean-legend { display: none !important; }   /* it borrows .mag-legend's look, not its display rule */
  body.lab-ocean .ocean-legend { display: block; }
  body.lab-ocean .maplibregl-ctrl-bottom-left { bottom: 132px; }
  .ocean-legend .key { display: flex; align-items: center; gap: 6px; margin-top: 3px; }
  .ocean-legend .dot { width: 9px; height: 9px; border-radius: 50%; flex: none; }
  .ocean-legend .dot.r { background: #38bdf8; border: 1.5px solid #fff; }
  .ocean-legend .dot.s { width: 7px; height: 7px; background: #e2e8f0; border: 1px solid #0b1220; }
  .ocean-legend .zoom { margin-top: 6px; padding: 4px 10px; min-height: 24px; border: 1px solid var(--border-active); border-radius: 6px; background: var(--accent-dim); color: var(--accent); font: 500 10px var(--font); cursor: pointer; }
  .tide-card .flag { margin: 2px 0 6px; padding: 4px 8px; border-radius: 6px; background: rgba(245,158,11,0.14); color: var(--warning); font-size: 11px; font-weight: 600; }
  .tide-card .tt { width: 100%; border-collapse: collapse; margin: 2px 0 4px; font-family: var(--mono); font-size: 10px; font-variant-numeric: tabular-nums; }
  .tide-card .tt th { padding: 0 0 2px; font: 500 9px var(--font); color: var(--text-muted); text-align: left; }
  .tide-card .tt th.v { text-align: right; }
  .tide-card .tt td { padding: 2px 0; border-top: 1px solid var(--border-subtle); color: var(--text-secondary); }
  .tide-card .tt td.v { text-align: right; color: var(--text-primary); }
  .tide-card .tt td.k { text-align: right; color: var(--warning); font-family: var(--font); font-size: 9px; padding-left: 6px; }
  .tide-card .tt tr.hi td:nth-child(2) { color: var(--text-primary); }
  .tide-card .retry { margin: 2px 0 6px; padding: 4px 10px; min-height: 28px; border: 1px solid var(--border-active); border-radius: 6px; background: var(--accent-dim); color: var(--accent); font: 500 11px var(--font); cursor: pointer; }
  @media (max-width: 640px) { body.lab-ocean .maplibregl-ctrl-bottom-left, body.lab-ocean .maplibregl-ctrl-bottom-right { bottom: 140px !important; } }`;
  document.head.appendChild(css);

  // Layer button under the mode switch (the panel's width comes from its buttons).
  let dotsOn = true;
  const dotsBtn = document.createElement('button');
  dotsBtn.className = 'layer-btn ocean-ctl active';
  dotsBtn.title = 'NOAA tide prediction stations';
  dotsBtn.setAttribute('aria-pressed', 'true');
  dotsBtn.innerHTML = '<span>Tide stations</span>';
  const modeSwitch = document.querySelector('.sidebar .lab-modes');
  if (modeSwitch) modeSwitch.after(dotsBtn);
  dotsBtn.addEventListener('click', () => {
    dotsOn = !dotsOn;
    dotsBtn.classList.toggle('active', dotsOn);
    dotsBtn.setAttribute('aria-pressed', String(dotsOn));
    setLayers(active && dotsOn);
    if (!dotsOn) closeCard();
  });

  const legend = document.createElement('div');
  legend.className = 'mag-legend ocean-legend';
  legend.id = 'oceanLegend';
  legend.setAttribute('aria-live', 'polite');
  document.body.appendChild(legend);

  const card = document.createElement('div');
  card.className = 'mag-card tide-card';
  card.id = 'tideCard';
  card.setAttribute('role', 'dialog');
  card.setAttribute('aria-label', 'Tides at this station');
  card.setAttribute('aria-live', 'polite');
  document.body.appendChild(card);

  const esc = s => String(s).replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
  const fmtInt = n => Math.round(n).toLocaleString('en-US');
  const ft = v => `${v < 0 ? '−' : ''}${Math.abs(v).toFixed(2)} ft`;
  const wall = (ms, withDay) => new Date(ms).toLocaleString('en-US', Object.assign(
    { hour: 'numeric', minute: '2-digit', timeZone: 'UTC' }, withDay ? { weekday: 'short', day: 'numeric', month: 'short' } : {}));
  const where = (lng, lat) => `${Math.abs(lat).toFixed(3)}° ${lat < 0 ? 'S' : 'N'}, ${Math.abs(lng).toFixed(3)}° ${lng < 0 ? 'W' : 'E'}`;

  function drawLegend() {
    if (!active) return;
    const n = stations ? fmtInt(stations.length) : '';
    const low = map.getZoom() < DOTS_FROM_ZOOM;
    legend.innerHTML = `<div class="t">Tide stations (NOAA)</div>` +
      (low ? `<div class="here">Zoom in to see the ${n} stations.</div><button class="zoom" type="button">Zoom in</button>`
           : `<div class="here">Tap a dot for the next 48 h of highs and lows.</div>`) +
      `<div class="key"><i class="dot r"></i><span>Reference station (its own tide record)</span></div>` +
      `<div class="key"><i class="dot s"></i><span>Subordinate (predicted from a nearby reference)</span></div>` +
      `<div class="src">NOAA CO-OPS tide predictions. Not for navigation.</div>`;
    const z = legend.querySelector('.zoom');
    if (z) z.addEventListener('click', () => map.easeTo({ zoom: DOTS_FROM_ZOOM + 0.5 }));
  }

  // ─── Load the station list (once) ───
  async function load() {
    if (loadState === 'ok') return true;
    if (loadState === 'loading') return false;
    loadState = 'loading';
    btn.textContent = 'Loading…';
    const ac = new AbortController(), timer = setTimeout(() => ac.abort(), 20000);
    try {
      const r = await fetch(STATIONS_URL, { cache: 'no-cache', signal: ac.signal });
      if (!r.ok) throw new Error('stations ' + r.status);
      const d = await r.json();
      const f = d.fields, ix = k => f.indexOf(k);
      if (!Array.isArray(d.stations) || d.stations.length < 1000 || ix('id') < 0) throw new Error('station list looks wrong');
      stations = d.stations.map(s => ({ id: s[ix('id')], name: s[ix('name')], lat: s[ix('lat')], lon: s[ix('lon')], type: s[ix('type')], tz: s[ix('tz')], ref: s[ix('ref')] }));
      byId = new Map(stations.map(s => [s.id, s]));
      addLayers();
      loadState = 'ok';
      btn.textContent = 'Ocean';
      btn.classList.remove('failed');
      return true;
    } catch (e) {
      console.warn('Ocean data did not load:', e && e.message);
      loadState = 'idle';   // a later click may try again
      btn.textContent = 'Ocean data did not load';
      btn.classList.add('failed');
      return false;
    } finally { clearTimeout(timer); }
  }

  function addLayers() {
    map.addSource('tide-stations', { type: 'geojson', data: { type: 'FeatureCollection', features: stations.map(s => ({
      type: 'Feature', properties: { id: s.id, name: s.name, r: s.type === 'R' }, geometry: { type: 'Point', coordinates: [s.lon, s.lat] } })) } });
    map.addLayer({ id: 'tide-dots', type: 'circle', source: 'tide-stations', minzoom: DOTS_FROM_ZOOM, layout: { visibility: 'none' },
      paint: { 'circle-radius': ['case', ['get', 'r'], 5, 3.5], 'circle-color': ['case', ['get', 'r'], '#38bdf8', '#e2e8f0'],
               'circle-stroke-color': ['case', ['get', 'r'], '#ffffff', '#0b1220'], 'circle-stroke-width': ['case', ['get', 'r'], 1.5, 1] } });
    map.addLayer({ id: 'tide-names', type: 'symbol', source: 'tide-stations', minzoom: NAMES_FROM_ZOOM, layout: { visibility: 'none',
      'text-field': ['get', 'name'], 'text-font': ['Noto Sans Regular'], 'text-size': 10, 'text-offset': [0, 0.9], 'text-anchor': 'top', 'text-optional': true },
      paint: { 'text-color': '#e2e8f0', 'text-halo-color': 'rgba(0,0,0,0.85)', 'text-halo-width': 1.2 } });
  }
  function setLayers(on) {
    ['tide-dots', 'tide-names'].forEach(id => { if (map.getLayer(id)) map.setLayoutProperty(id, 'visibility', on ? 'visible' : 'none'); });
  }

  // ─── NOAA requests ───
  function stopErr() { const e = new Error('stopped'); e.stopped = stopped; return e; }
  async function tideJson(url, opts) {
    if (stopped) throw stopErr();
    const hit = mem.get(url);
    if (hit && (!opts.ttl || nowMs() - hit.t < opts.ttl)) return hit.v;
    if (inflight.has(url)) return inflight.get(url);
    const p = (async () => {
      const ac = new AbortController(), timer = setTimeout(() => ac.abort(), DEADLINE);
      let r;
      try {
        sent.push(url);
        r = await fetch(url, { signal: ac.signal, cache: 'no-store', credentials: 'omit' });
      } catch (e) {
        const err = new Error('no answer'); err.noAnswer = true; throw err;
      } finally { clearTimeout(timer); }
      if (r.status === 429 || r.status === 403) {
        // NOAA said slow down or no: no further tide request this visit.
        stopped = r.status;
        throw stopErr();
      }
      if (r.status === 404 && opts.allow404) return null;
      if (!r.ok) throw new Error('HTTP ' + r.status);
      const d = await r.json();
      if (d && d.error) { const err = new Error(d.error.message || 'NOAA error'); err.api = true; throw err; }
      mem.set(url, { t: nowMs(), v: d });
      return d;
    })();
    inflight.set(url, p);
    try { return await p; } finally { inflight.delete(url); }
  }
  const ymd = ms => new Date(ms).toISOString().slice(0, 10).replace(/-/g, '');
  const predUrl = (id, extra) => `${API}/api/prod/datagetter?product=predictions&interval=hilo&datum=MLLW&units=english&format=json&application=galeweather&station=${encodeURIComponent(id)}&${extra}`;
  function toEvents(d) {
    const p = d && d.predictions;
    if (!Array.isArray(p)) throw new Error('no predictions list');
    return p.map(e => ({ t: TideMath.parseWall(e.t), v: parseFloat(e.v), m: Math.round(parseFloat(e.v) * 1000), hi: /^H/.test(e.type) }))
      .filter(e => isFinite(e.t) && isFinite(e.v));
  }
  // Next days in station local time. Starts a day back so "now" is always inside the window.
  async function nextDays(id) {
    const d = await tideJson(predUrl(id, `time_zone=lst_ldt&begin_date=${ymd(nowMs() - 24 * 3600e3)}&range=96`), { ttl: NEXT_TTL });
    return toEvents(d);
  }
  // A calendar year of highs in GMT, kept in localStorage: { y, t: [minutes since epoch], m: [millifeet] }.
  function lsGet(key) {
    try { const s = localStorage.getItem(key); return s ? JSON.parse(s) : null; } catch (e) { return null; }   // storage blocked or junk: fetch again
  }
  function lsPut(key, val) {
    try {
      const idx = (lsGet(LS_PREFIX + 'index') || []).filter(k => k !== key);
      idx.push(key);
      while (idx.length > LS_KEEP) localStorage.removeItem(idx.shift());
      localStorage.setItem(key, JSON.stringify(val));
      localStorage.setItem(LS_PREFIX + 'index', JSON.stringify(idx));
    } catch (e) { console.warn('tide year not kept in storage:', e && e.name); }   // the page works without it
  }
  async function yearHighs(id, y) {
    const key = `${LS_PREFIX}${id}.${y}`;
    const c = lsGet(key);
    if (c && c.y === y && Array.isArray(c.t) && c.t.length >= MIN_YEAR_HIGHS && c.t.length === c.m.length) {
      return c.t.map((t, i) => ({ t: t * 60e3, m: c.m[i], v: c.m[i] / 1000 }));
    }
    const d = await tideJson(predUrl(id, `time_zone=gmt&begin_date=${y}0101&end_date=${y}1231`), {});
    const highs = toEvents(d).filter(e => e.hi);
    if (highs.length < MIN_YEAR_HIGHS) throw new Error(`only ${highs.length} highs in ${y}`);
    lsPut(key, { y, t: highs.map(e => Math.round(e.t / 60e3)), m: highs.map(e => e.m) });
    return highs;
  }
  // NOAA minor flood level in feet above MLLW, or null when the station has none.
  // floodlevels.json carries no datum field; its values are on the station datum (STND):
  // Key West nos_minor 8.08 = MHHW 6.37 + 1.71, which is NOAA's derived minor threshold
  // 0.04 x GT + 0.50 m (Sweet et al. 2018) for GT 1.81 ft; San Francisco 13.69 = 11.82 + 1.87
  // the same way (both read 2026-12-01). So minor above MLLW = nos_minor - MLLW on STND.
  async function floodLevel(id) {
    const f = await tideJson(`${API}/mdapi/prod/webapi/stations/${encodeURIComponent(id)}/floodlevels.json`, { allow404: true });
    if (!f) return null;
    const which = typeof f.nos_minor === 'number' ? 'nos' : typeof f.nws_minor === 'number' ? 'nws' : null;
    if (!which) return null;
    const d = await tideJson(`${API}/mdapi/prod/webapi/stations/${encodeURIComponent(id)}/datums.json`, { allow404: true });
    const mllw = d && Array.isArray(d.datums) && d.datums.find(x => x.name === 'MLLW');
    const stnd = d && Array.isArray(d.datums) && d.datums.find(x => x.name === 'STND');
    if (!mllw || typeof mllw.value !== 'number' || !stnd || stnd.value !== 0) throw new Error('no MLLW datum on STND');
    return { minor: f[which + '_minor'] - mllw.value, by: which.toUpperCase() };
  }

  // ─── Card ───
  function closeCard() {
    card.classList.remove('open');
    openId = null;
    if (marker) { marker.remove(); marker = null; }
  }
  function head(s) {
    const ref = s.type === 'S' && byId.get(s.ref);
    const kind = s.type === 'R' ? `Reference station ${esc(s.id)}`
      : `Subordinate station ${esc(s.id)}, predicted from ${ref ? esc(ref.name) : 'station ' + esc(s.ref)}`;
    return `<button class="x" aria-label="Close">×</button><div class="h">${esc(s.name)}</div>` +
      `<div class="p">${kind} · ${where(s.lon, s.lat)}</div>`;
  }
  const SRC = 'NOAA CO-OPS tide predictions: the astronomical tide only (no wind, air pressure or river flow). Feet above mean lower low water (MLLW), station local time. Not for navigation.';
  function failHtml(err) {
    if (err && err.stopped) return `<div class="msg">NOAA tide service asked us to stop (HTTP ${err.stopped}).</div><div class="note">No more tide requests until the page is reloaded.</div>`;
    if (err && err.api) return `<div class="msg">NOAA has no predictions for this station.</div>`;
    return `<div class="msg">NOAA tide service did not answer</div><button class="retry" type="button">Try again</button>`;
  }
  function wireCard(id) {
    card.querySelector('.x').addEventListener('click', closeCard);
    const r = card.querySelector('.retry');
    if (r) r.addEventListener('click', () => openStation(id));
  }

  async function openStation(id) {
    const s = byId && byId.get(id);
    if (!s) return;
    openId = id;
    if (!marker) {
      const el = document.createElement('div');
      el.style.cssText = 'width:16px;height:16px;border-radius:50%;border:2px solid #fff;box-shadow:0 0 0 2px rgba(0,0,0,0.6)';
      marker = new maplibregl.Marker({ element: el }).setLngLat([s.lon, s.lat]).addTo(map);
    } else marker.setLngLat([s.lon, s.lat]);
    card.innerHTML = head(s) + `<div class="r"><span>Tides</span><b>loading from NOAA…</b></div><div class="src">${SRC}</div>`;
    card.classList.add('open');
    wireCard(id);

    const now = nowMs();
    const y = new Date(now).getUTCFullYear();
    // The 48 h window can reach into next year in the last days of December.
    const years = new Date(now + 3 * 86400e3).getUTCFullYear() !== y ? [y, y + 1] : [y];
    const [nx, ...rest] = await Promise.allSettled([nextDays(id), s.type === 'R' ? floodLevel(id) : Promise.resolve(null), ...years.map(yy => yearHighs(id, yy))]);
    if (openId !== id) return;   // another station was opened meanwhile
    const fl = rest[0], yrs = rest.slice(1);
    if (nx.status === 'rejected') {
      card.innerHTML = head(s) + failHtml(nx.reason) + `<div class="src">${SRC}</div>`;
      wireCard(id);
      return;
    }
    const ev = nx.value;
    const yearOk = yrs.every(r => r.status === 'fulfilled');
    const yearData = {};
    if (yearOk) years.forEach((yy, i) => { yearData[yy] = yrs[i].value; });
    // Station offset from UTC: matched from the data, else its standard-time offset.
    const allYear = yearOk ? [].concat(...years.map(yy => yearData[yy])) : [];
    let off = yearOk ? TideMath.matchOffset(ev.filter(e => e.hi), allYear, s.tz) : null;
    const offGuessed = off === null;
    if (offGuessed) off = s.tz * 60;
    const nowWall = now + off * 60e3;
    const list = TideMath.upcoming(ev, nowWall, 48);
    const rankOf = e => {
      if (!yearOk) return null;
      const yy = new Date(e.t - off * 60e3).getUTCFullYear();
      return yearData[yy] ? TideMath.rankHigh(e.v, yearData[yy].map(h => h.v)) : null;
    };
    const highs = list.filter(e => e.hi);
    const next = highs[0];
    const nextRank = next && rankOf(next);

    let h = head(s);
    if (nextRank && nextRank.king) h += `<div class="flag">King tide by our rule: the next high is among the highest 5% of ${new Date(next.t).getUTCFullYear()}'s predicted highs here</div>`;
    if (next) {
      h += `<div class="r"><span>Next high</span><b>${wall(next.t, true)}, ${ft(next.v)}</b></div>`;
      if (nextRank) h += `<div class="note">Ranks in the top ${Math.max(1, Math.round(nextRank.pct))}% of this year's ${fmtInt(nextRank.n)} predicted highs here.</div>`;
    } else h += `<div class="r"><span>Next high</span><b>none in the next 48 h</b></div>`;
    h += '<table class="tt"><thead><tr><th>When (station time)</th><th>Tide</th><th class="v">Height</th><th></th></tr></thead><tbody>' + list.map(e => {
      const r = e.hi && rankOf(e);
      return `<tr class="${e.hi ? 'hi' : 'lo'}"><td>${wall(e.t, true)}</td><td>${e.hi ? 'High' : 'Low'}</td><td class="v">${ft(e.v)}</td><td class="k">${r && r.king ? 'top 5%' : ''}</td></tr>`;
    }).join('') + '</tbody></table>';
    if (offGuessed) h += `<div class="note">Times are station local time; which tide is next may be off by an hour near a daylight-time change.</div>`;
    if (yearOk) {
      const r0 = TideMath.rankHigh(0, yearData[y].map(hh => hh.v));
      h += `<div class="r"><span>King tide here, ${y}</span><b>from ${ft(r0.cutoff)}</b></div>` +
        `<div class="note">Our rule: among the highest 5% of this year's predicted high tides here (${r0.k} of ${fmtInt(r0.n)}). “King tide” is “a popular, non-scientific term” (NOAA Ocean Service).</div>`;
    } else {
      const reason = yrs.find(r => r.status === 'rejected').reason;
      h += `<div class="r"><span>King tide rank</span><b class="na">unavailable</b></div>` +
        `<div class="note">${reason && reason.stopped ? 'NOAA asked us to stop.' : 'This year’s predictions did not load.'}</div>`;
    }
    if (fl.status === 'fulfilled' && fl.value) {
      const top = highs.reduce((a, e) => (!a || e.v > a.v ? e : a), null);
      h += `<div class="r"><span>NOAA minor flood level</span><b>${ft(fl.value.minor)}</b></div>`;
      if (top) {
        const gap = fl.value.minor - top.v;
        h += `<div class="note">Highest high in the next 48 h (${ft(top.v)}) sits ${ft(Math.abs(gap))} ${gap >= 0 ? 'below' : 'above'} it. ${fl.value.by} minor flood threshold.</div>`;
      }
    } else if (fl.status === 'rejected') {
      h += `<div class="r"><span>NOAA minor flood level</span><b class="na">unavailable</b></div>`;
    }
    card.innerHTML = h + `<div class="src">${SRC}</div>`;
    wireCard(id);
  }

  // ─── Map hooks ───
  map.on('click', (e) => {
    if (!active || !dotsOn || !map.getLayer('tide-dots') || map.getZoom() < DOTS_FROM_ZOOM) return;
    const p = e.point, pad = 12;   // a 24 px target around each dot
    const hits = map.queryRenderedFeatures([[p.x - pad, p.y - pad], [p.x + pad, p.y + pad]], { layers: ['tide-dots'] });
    if (!hits.length) return;
    let best = hits[0], bd = Infinity;
    for (const f of hits) {
      const q = map.project(f.geometry.coordinates), d = (q.x - p.x) ** 2 + (q.y - p.y) ** 2;
      if (d < bd) { bd = d; best = f; }
    }
    openStation(best.properties.id);
  });
  map.on('mouseenter', 'tide-dots', () => { if (active) map.getCanvas().style.cursor = 'pointer'; });
  map.on('mouseleave', 'tide-dots', () => { map.getCanvas().style.cursor = ''; });
  map.on('zoomend', drawLegend);

  const btn = lab.addMode('ocean', 'Ocean', {
    load,
    enter() { active = true; document.body.classList.add('lab-ocean'); setLayers(dotsOn); drawLegend(); },
    leave() { active = false; document.body.classList.remove('lab-ocean'); setLayers(false); closeCard(); },
    escape: closeCard
  }, 'magnetic');

  // Hooks for headless acceptance checks.
  window.__galeOcean = {
    TideMath, openStation, closeCard,
    station: id => (byId && byId.get(id)) || null,
    sent: () => sent.slice(),
    state: () => ({ active, loadState, stations: stations ? stations.length : 0, stopped, openId })
  };
})();
