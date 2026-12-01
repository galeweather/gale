// Magnetic mode (lab): Earth's main magnetic field from the NOAA World Magnetic Model.
// Loaded only with ?lab=1 (see the loader at the end of index.html). Without the flag this
// file is never requested and the page is unchanged.
//
// Data: docs/data/mag/*.png + meta.json, baked offline by scripts/magnetic_grid.py from
// NOAA WMM2025 (public domain); crust_*.png + crust_meta.json from EMAG2v3 (Meyer, Saltus,
// Chulliat 2017, doi 10.7289/V5H70CVX) by scripts/emag2_grid.py; crust_grade.json from
// scripts/mag_grade.py (the six USGS observatories). Beyond those static files the only run-time
// calls are the card's live rows (Kp from NOAA SWPC, 24 h of F from the nearest USGS observatory),
// sent when a card opens and kept in memory; see "Today's wiggle" below.
//
// What it draws: field strength (stretch-to-view shading), change per year (shading), the
// measured crust and the local field estimate (main + crust, lower 48 box), and declination
// lines; a map click opens a card with the numbers for that point.
// Magnetic values here are physics only and are not for navigation.
(function () {
  'use strict';

  const map = window.__galeMap;
  if (!map || !window.ScalarGrid) return;
  const SG = window.ScalarGrid;
  const BASE = 'data/mag/';
  const params = new URLSearchParams(location.search);
  const D2R = Math.PI / 180;

  // ─── Date: decimal year (test hook ?magdate=2030.2 for the expired state) ───
  function decimalYear(d) {
    const y = d.getUTCFullYear(), a = Date.UTC(y, 0, 1), b = Date.UTC(y + 1, 0, 1);
    return y + (d.getTime() - a) / (b - a);
  }
  const hook = parseFloat(params.get('magdate'));
  const T = isFinite(hook) ? hook : decimalYear(new Date());
  function dateLabel(t) {
    const y = Math.floor(t), a = Date.UTC(y, 0, 1), b = Date.UTC(y + 1, 0, 1);
    return new Date(a + (t - y) * (b - a)).toLocaleDateString('en-US', { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'UTC' });
  }

  // ─── State ───
  let meta = null, G = null;          // meta.json and decoded component grids
  let F = null, FDOT = null;          // derived grids for date T
  let gridF = null, gridChange = null;
  let loadState = 'idle';             // idle | loading | ok | failed
  let mode = 'weather';
  let shade = 'strength';             // strength | change | crust | local
  // Crust (EMAG2v3): lo loads on entering Magnetic mode, hi from meta.hi_from_zoom on.
  const crust = { state: 'idle', hiState: 'idle', meta: null, grade: null, lo: null, hi: null, grid: null, local: null };
  let linesOn = true;
  let savedWeather = null;
  let marker = null, cardLngLat = null;
  window.__galeLabMode = 'weather';

  // ─── UI: mode switch at the top of the layer panel ───
  const sidebar = document.querySelector('.sidebar');
  const css = document.createElement('style');
  css.textContent = `
  .lab-modes { box-sizing: border-box; display: flex; gap: 2px; padding: 2px; margin-bottom: 4px; background: rgba(255,255,255,0.04); border-radius: var(--radius-sm); }
  .lab-modes button { flex: 1 1 auto; min-width: 0; padding: 6px 6px; border: none; border-radius: 6px; background: transparent; color: var(--text-secondary); font: 500 11px var(--font); cursor: pointer; white-space: nowrap; }
  .lab-modes button[aria-checked="true"] { background: var(--accent-dim); color: var(--accent); }
  .lab-modes button.failed { color: var(--warning); white-space: normal; }
  .mag-ctl { display: none; }
  body.lab-mag .mag-ctl { display: flex; }
  body.lab-alt .sidebar > .layer-btn:not(.mag-ctl):not(.ocean-ctl), body.lab-alt #legend, body.lab-alt .freshness,
  body.lab-alt .timeline-bar, body.lab-alt .forecast-drawer { display: none !important; }
  .mag-legend { position: fixed; left: 16px; bottom: 24px; z-index: 100; display: none; width: 260px; padding: 8px 12px;
    background: var(--bg-panel); backdrop-filter: blur(16px); border: 1px solid var(--border-subtle); border-radius: var(--radius-sm);
    font: 10px var(--font); color: var(--text-secondary); }
  body.lab-mag .mag-legend { display: block; }
  .mag-legend .t { font-size: 11px; font-weight: 600; color: var(--text-primary); margin-bottom: 4px; }
  .mag-legend .here { font-size: 11px; color: var(--text-secondary); margin: 0 0 5px; }
  .mag-legend .here b { color: var(--text-primary); font-weight: 600; font-variant-numeric: tabular-nums; }
  .mag-legend .g { height: 8px; border-radius: 2px; }
  body.lab-mag .maplibregl-ctrl-bottom-left { bottom: 200px; }
  .mag-legend .ends { display: flex; justify-content: space-between; font-family: var(--mono); font-size: 10px; color: var(--text-primary); margin-top: 2px; font-variant-numeric: tabular-nums; }
  .mag-legend .span { margin-top: 3px; font-family: var(--mono); font-size: 10px; }
  .mag-legend .sw { display: flex; gap: 2px; margin-top: 6px; }
  .mag-legend .sw button { flex: 1; padding: 4px 6px; border: 1px solid var(--border-subtle); border-radius: 6px; background: transparent; color: var(--text-secondary); font: 500 10px var(--font); cursor: pointer; min-height: 24px; }
  .mag-legend .sw button[aria-pressed="true"] { background: var(--accent-dim); color: var(--accent); border-color: var(--border-active); }
  .mag-legend .src { margin-top: 6px; font-size: 9px; color: var(--text-muted); line-height: 1.35; }
  .mag-legend .msg { color: var(--warning); font-size: 11px; }
  .mag-legend .nd { display: flex; align-items: center; gap: 6px; margin-top: 4px; }
  .mag-legend .nd i { width: 16px; height: 8px; border-radius: 2px; background: repeating-linear-gradient(135deg, rgba(150,150,150,0.8) 0 2px, transparent 2px 6px); border: 1px solid var(--border-subtle); }
  .mag-legend .tag { font-weight: 500; color: var(--warning); margin-left: 4px; }
  .mag-card { position: fixed; top: 80px; left: 16px; z-index: 120; width: 280px; padding: 12px 14px; display: none;
    background: var(--bg-panel); backdrop-filter: blur(20px); border: 1px solid var(--border-subtle); border-radius: var(--radius);
    box-shadow: var(--shadow-md); font: 11px var(--font); color: var(--text-secondary); }
  .mag-card.open { display: block; }
  .mag-card .x { position: absolute; top: 6px; right: 6px; width: 28px; height: 28px; border: none; background: transparent; color: var(--text-secondary); font-size: 18px; cursor: pointer; }
  .mag-card .h { font-size: 15px; font-weight: 600; color: var(--text-primary); padding-right: 24px; }
  .mag-card .p { font-family: var(--mono); font-size: 10px; color: var(--text-muted); margin: 2px 0 8px; }
  .mag-card .r { display: flex; justify-content: space-between; gap: 8px; padding: 3px 0; border-top: 1px solid var(--border-subtle); }
  .mag-card .r b { font-weight: 500; color: var(--text-primary); font-family: var(--mono); font-size: 11px; text-align: right; font-variant-numeric: tabular-nums; }
  .mag-card .note { font-size: 10px; color: var(--text-muted); margin: -1px 0 3px; }
  .mag-card .src { margin-top: 8px; font-size: 9px; color: var(--text-muted); line-height: 1.35; }
  .mag-card .msg { color: var(--warning); font-size: 12px; margin: 6px 0; }
  .mag-card .r b.na { color: var(--warning); }
  .mag-card .wig { color: var(--accent); margin: 2px 0 1px; }
  .mag-card .wig .spark { display: block; }
  .mag-card .wig .ax { display: flex; justify-content: space-between; gap: 6px; font-family: var(--mono); font-size: 9px; color: var(--text-muted); font-variant-numeric: tabular-nums; }
  @media (max-width: 640px) {
    .mag-legend { left: 10px; right: 10px; width: auto; bottom: 16px; }
    .mag-card { top: auto; bottom: 16px; left: 10px; right: 10px; width: auto; z-index: 130; }
    body.lab-mag .maplibregl-ctrl-bottom-left { bottom: 215px; }
    body.lab-mag .maplibregl-ctrl-bottom-right { bottom: 215px !important; }
  }`;
  document.head.appendChild(css);

  const modes = document.createElement('div');
  modes.className = 'lab-modes';
  modes.setAttribute('role', 'radiogroup');
  modes.setAttribute('aria-label', 'Map mode');
  modes.innerHTML = '<button role="radio" aria-checked="true" data-mode="weather">Weather</button>' +
    '<button role="radio" aria-checked="false" data-mode="magnetic" id="magModeBtn">Magnetic</button>';
  sidebar.insertBefore(modes, sidebar.firstChild);
  const magBtn = modes.querySelector('#magModeBtn');

  function ctlButton(key, label, title) {
    const b = document.createElement('button');
    b.className = 'layer-btn mag-ctl';
    b.dataset.mag = key;
    b.title = title;
    b.setAttribute('aria-pressed', 'false');
    b.innerHTML = `<span>${label}</span>`;
    return b;
  }
  const btnStrength = ctlButton('strength', 'Field strength', 'Total field strength (model)');
  const btnChange = ctlButton('change', 'Change per year', 'How fast the field is changing (model)');
  const btnCrust = ctlButton('crust', 'Crust (measured)', 'Magnetic anomaly of the rocks, measured (EMAG2v3)');
  const btnLocal = ctlButton('local', 'Local field (estimate)', 'Main field model plus the measured crust');
  const btnLines = ctlButton('lines', 'Declination lines', 'Compass declination lines (model)');
  // right under the mode switch, in order
  modes.after(btnStrength); btnStrength.after(btnChange); btnChange.after(btnCrust); btnCrust.after(btnLocal); btnLocal.after(btnLines);

  const legend = document.createElement('div');
  legend.className = 'mag-legend';
  legend.id = 'magLegend';
  legend.setAttribute('aria-live', 'polite');
  document.body.appendChild(legend);

  const card = document.createElement('div');
  card.className = 'mag-card';
  card.id = 'magCard';
  card.setAttribute('role', 'dialog');
  card.setAttribute('aria-label', 'Magnetic field at this point');
  card.setAttribute('aria-live', 'polite');
  document.body.appendChild(card);

  // One line in the help panel (plan decision 8).
  const helpCard = document.querySelector('#helpOverlay .help-card');
  if (helpCard) {
    const sec = document.createElement('div');
    sec.className = 'help-section';
    sec.innerHTML = '<div class="help-section-title">Ocean and Magnetic modes (test)</div>' +
      '<div class="help-row"><span class="help-desc">Tide values are NOAA predictions. Magnetic values come from the NOAA World Magnetic Model and the EMAG2v3 crustal grid.</span></div>' +
      '<div class="help-row"><span class="help-desc">Tide, wave and magnetic values are not for navigation.</span></div>';
    helpCard.appendChild(sec);
  }

  // ─── Load and derive ───
  async function load() {
    if (loadState === 'ok') return true;
    if (loadState === 'loading') return false;
    loadState = 'loading';
    magBtn.textContent = 'Loading…';
    // One deadline for the whole load (about 1 MB): a hung socket ends in the failure state,
    // never a button stuck on "Loading".
    const ctl = new AbortController();
    let timer = null;
    const deadline = new Promise((_, no) => { timer = setTimeout(() => { ctl.abort(); no(new Error('timed out')); }, 20000); });
    try {
      const work = (async () => {
        const r = await fetch(BASE + 'meta.json', { cache: 'no-cache', signal: ctl.signal });
        if (!r.ok) throw new Error('meta ' + r.status);
        const m = await r.json();
        const names = ['x2025', 'y2025', 'z2025', 'x2030', 'y2030', 'z2030', 'f2015'];
        return [m, names, await Promise.all(names.map(n => SG.decodeValuePng(BASE + m.files[n], m)))];
      })();
      const [m, names, arrs] = await Promise.race([work, deadline]);
      clearTimeout(timer);
      meta = m;
      G = {};
      names.forEach((n, i) => { G[n] = arrs[i]; });
      derive();
      loadState = 'ok';
      magBtn.textContent = 'Magnetic';
      magBtn.classList.remove('failed');
      return true;
    } catch (e) {
      clearTimeout(timer);
      meta = null;
      console.warn('Magnetic data did not load:', e && e.message);
      loadState = 'failed';
      magBtn.textContent = 'Magnetic data did not load';
      magBtn.classList.add('failed');
      return false;
    }
  }

  function expired() { return !meta || T >= meta.valid_until || T < meta.valid_from; }

  function derive() {
    const n = G.x2025.length, f = (T - 2025) / 5;
    F = new Float32Array(n); FDOT = new Float32Array(n);
    for (let k = 0; k < n; k++) {
      const xd = (G.x2030[k] - G.x2025[k]) / 5, yd = (G.y2030[k] - G.y2025[k]) / 5, zd = (G.z2030[k] - G.z2025[k]) / 5;
      const x = G.x2025[k] + xd * 5 * f, y = G.y2025[k] + yd * 5 * f, z = G.z2025[k] + zd * 5 * f;
      const ff = Math.sqrt(x * x + y * y + z * z);
      F[k] = ff; FDOT[k] = (x * xd + y * yd + z * zd) / ff;
    }
    const grid = { width: meta.width, height: meta.height, lon_west: meta.lon_west, lon_east: meta.lon_east, lat_north: meta.lat_north, lat_south: meta.lat_south };
    const range = a => { let lo = Infinity, hi = -Infinity; for (const v of a) { if (v < lo) lo = v; if (v > hi) hi = v; } return [lo, hi]; };
    gridF = new SG(map, { id: 'magf', grid, values: F, ramp: 'sequential', opacity: 0.72, beforeId: 'state-borders', fixedRange: range(F), onRange: drawLegend });
    gridChange = new SG(map, { id: 'magdf', grid, values: FDOT, ramp: 'diverging', opacity: 0.72, beforeId: 'state-borders', fixedRange: range(FDOT), onRange: drawLegend });
  }

  // ─── Crust (EMAG2v3) ───
  const finiteRange = a => { let lo = Infinity, hi = -Infinity; for (const v of a) { if (v === v) { if (v < lo) lo = v; if (v > hi) hi = v; } } return [lo, hi]; };
  // A hung socket ends in the failure state, never a card stuck on "loading".
  const withDeadline = (p, ms) => Promise.race([p, new Promise((_, no) => setTimeout(() => no(new Error('timed out')), ms))]);
  async function getJson(url) {
    const r = await fetch(url, { cache: 'no-cache' });
    if (!r.ok) throw new Error(url + ' ' + r.status);
    return r.json();
  }
  // Main field (date T) + crust at every crust node. The main grid is bilinear in Mercator rows,
  // so fx is per column and fy per row.
  function localValues(level, vals) {
    const g = level, out = new Float32Array(vals.length);
    const fxs = new Float64Array(g.width);
    for (let i = 0; i < g.width; i++) fxs[i] = (g.lon_west + i * (g.lon_east - g.lon_west) / (g.width - 1) - meta.lon_west) / (meta.lon_east - meta.lon_west) * (meta.width - 1);
    const yN = SG.mercY(meta.lat_north), yS = SG.mercY(meta.lat_south);
    for (let j = 0; j < g.height; j++) {
      const lat = g.lat_north - j * (g.lat_north - g.lat_south) / (g.height - 1);
      const fy = (yN - SG.mercY(lat)) / (yN - yS) * (meta.height - 1);
      for (let i = 0; i < g.width; i++) {
        const k = j * g.width + i, c = vals[k];
        out[k] = c === c ? SG.bilinear(F, meta.width, meta.height, fxs[i], fy) + c : NaN;
      }
    }
    return out;
  }
  function levelGrid(L) {
    return { width: L.width, height: L.height, lon_west: L.lon_west, lon_east: L.lon_east, lat_north: L.lat_north, lat_south: L.lat_south, rows: L.rows };
  }
  async function loadCrust() {
    if (crust.state !== 'idle') return;
    crust.state = 'loading';
    try {
      const [m, gr, vals] = await withDeadline((async () => {
        const [m_, gr_] = await Promise.all([getJson(BASE + 'crust_meta.json'), getJson(BASE + 'crust_grade.json')]);
        const L_ = m_.levels.lo;
        return [m_, gr_, await SG.decodeValuePng(BASE + L_.file, Object.assign({}, m_, L_))];
      })(), 20000);
      const L = m.levels.lo;
      crust.meta = m; crust.grade = gr;
      crust.lo = { grid: levelGrid(L), values: vals };
      crust.grid = new SG(map, { id: 'magcrust', grid: crust.lo.grid, values: vals, ramp: 'diverging', opacity: 0.75, beforeId: 'state-borders', hatch: true, fixedRange: finiteRange(vals), onRange: drawLegend });
      const lv = localValues(crust.lo.grid, vals);
      crust.local = new SG(map, { id: 'maglocal', grid: crust.lo.grid, values: lv, ramp: 'sequential', opacity: 0.75, beforeId: 'state-borders', hatch: true, fixedRange: finiteRange(lv), onRange: drawLegend });
      [crust.grid, crust.local].forEach(g => { g.stretch = gridF.stretch; });
      crust.state = 'ok';
      if (!gr.ship_sum) btnLocal.remove();   // ladder rung 2: the sum did not beat the main field
      maybeLoadHi();
    } catch (e) {
      console.warn('Crust data did not load:', e && e.message);
      crust.state = 'failed';
      btnCrust.querySelector('span').textContent = 'Crust data did not load';
      [btnCrust, btnLocal].forEach(b => { b.disabled = true; b.classList.add('failed'); });
      if (shade === 'crust' || shade === 'local') shade = 'strength';
    }
    applyShade();
    refreshCard();
  }
  async function maybeLoadHi() {
    if (crust.state !== 'ok' || crust.hiState !== 'idle' || mode !== 'magnetic') return;
    if (map.getZoom() < crust.meta.hi_from_zoom) return;
    crust.hiState = 'loading';
    try {
      const L = crust.meta.levels.hi;
      const vals = await withDeadline(SG.decodeValuePng(BASE + L.file, Object.assign({}, crust.meta, L)), 30000);
      const grid = levelGrid(L), from = crust.meta.hi_from_zoom;
      crust.hi = { grid, values: vals };
      crust.grid.setHi({ grid, values: vals, fromZoom: from });
      crust.local.setHi({ grid, values: localValues(grid, vals), fromZoom: from });
      crust.hiState = 'ok';
    } catch (e) {
      // Fall back to the coarse level; the legend says so.
      console.warn('Fine crust grid did not load, showing the coarse one:', e && e.message);
      crust.hiState = 'failed';
      drawLegend();
    }
    refreshCard();
  }
  map.on('moveend', () => { maybeLoadHi(); });
  // Crust at a point: the fine level when it has loaded, else the coarse one.
  // undefined = not loaded, null = outside the grid, NaN = no survey.
  function crustAt(lng, lat) {
    if (crust.state !== 'ok') return undefined;
    const L = crust.hi || crust.lo;
    return SG.gridValue(L.grid, L.values, lng, lat);
  }

  // Numbers for one point, straight from the component grids (exact in time, bilinear in space).
  function pointValues(lng, lat) {
    if (!G) return null;
    const v = {};
    for (const k in G) { v[k] = gridF.valueAt(lng, lat, G[k]); if (v[k] === null) return null; }
    const f = (T - 2025) / 5;
    const xd = (v.x2030 - v.x2025) / 5, yd = (v.y2030 - v.y2025) / 5, zd = (v.z2030 - v.z2025) / 5;
    const x = v.x2025 + xd * 5 * f, y = v.y2025 + yd * 5 * f, z = v.z2025 + zd * 5 * f;
    const h = Math.hypot(x, y), F_ = Math.hypot(x, y, z);
    const fdot = (x * xd + y * yd + z * zd) / F_;
    const u = meta.uncertainty;
    return {
      date: T, x, y, z, h, f: F_,
      d: Math.atan2(y, x) / D2R,
      i: Math.atan2(z, h) / D2R,
      fdot, fdotPct: fdot / F_ * 100,
      f2015: v.f2015, since2015: F_ - v.f2015, since2015Pct: (F_ - v.f2015) / v.f2015 * 100,
      uncF: u.f_nT, uncD: Math.sqrt(u.d_base_deg ** 2 + (u.d_h_nT / h) ** 2),
      crust: crustAt(lng, lat)
    };
  }

  // ─── Formatting ───
  const fmtInt = n => Math.round(n).toLocaleString('en-US').replace('-', '−');
  const sign = n => (n < 0 ? '−' : '+');
  function uT(nT, span) {
    const s = Math.abs(span) / 1000;
    const dp = s >= 5 ? 1 : s >= 0.5 ? 2 : 3;
    return (nT / 1000).toFixed(dp);
  }
  const decl = d => `${Math.abs(d).toFixed(1)}° ${d < 0 ? 'W' : 'E'}`;
  const where = (lng, lat) => `${Math.abs(lat).toFixed(3)}° ${lat < 0 ? 'S' : 'N'}, ${Math.abs(lng).toFixed(3)}° ${lng < 0 ? 'W' : 'E'}`;
  const SRC = () => `NOAA World Magnetic Model ${meta ? meta.model : 'WMM2025'} (model), at sea level, for ${dateLabel(T)}. Main field only. Not for navigation.`;
  const CITE = 'EMAG2v3 (Meyer, Saltus, Chulliat 2017, doi 10.7289/V5H70CVX)';
  const gradeLine = () => {
    const m = crust.grade && crust.grade.median_abs_error_nT;
    return m ? `Against ${crust.grade.stations.length} USGS observatories: median error ${Math.round(m.main_plus_crust)} nT (main field alone ${Math.round(m.main)} nT).` : '';
  };
  const SRC_CRUST = () => `Measured crust: ${CITE}, as it would read 4 km up; ground readings are sharper. Hatched: no survey. Lower 48 box only. Not for navigation.`;
  const SRC_LOCAL = () => `Estimate: ${meta ? meta.model : 'WMM2025'} main field (model, sea level, ${dateLabel(T)}) plus measured crust from ${CITE}, 4 km up. ${gradeLine()} Not for navigation.`;
  const coarse = () => crust.state === 'ok' && crust.hiState === 'failed' && map.getZoom() >= crust.meta.hi_from_zoom;
  const nT = v => `${v < 0 ? '−' : '+'}${Math.round(Math.abs(v)).toLocaleString('en-US')} nT`;

  // ─── Legend ───
  function curGrid() {
    return shade === 'strength' ? gridF : shade === 'change' ? gridChange : shade === 'crust' ? crust.grid : crust.local;
  }
  function drawLegend(info) {
    if (mode !== 'magnetic') return;
    if ((shade === 'crust' || shade === 'local') && crust.state === 'ok' && !(shade === 'local' && expired())) {
      const g = curGrid();
      if (!info || info.ramp !== g.rampName) { g.recolour(false); return; }
      return drawCrustLegend(info);
    }
    if (expired()) {
      legend.innerHTML = `<div class="t">Magnetic field (model)</div><div class="msg">Model expired ${meta ? meta.valid_until : 2030}, values not shown</div><div class="src">${SRC()}</div>`;
      return;
    }
    const g = shade === 'strength' ? gridF : gridChange;
    if (!info || info.ramp !== g.rampName) { g.recolour(false); return; }
    const isF = shade === 'strength';
    const title = isF ? 'Field strength (model)' : 'Change per year (model)';
    let ends, span;
    if (isF) {
      const s = info.viewHi - info.viewLo;
      ends = [`${uT(info.lo, info.hi - info.lo)} µT`, `${uT(info.hi, info.hi - info.lo)} µT`];
      span = `In view: ${uT(info.viewLo, s)} to ${uT(info.viewHi, s)} µT, span ${uT(s, s)} µT, ${(s / ((info.viewLo + info.viewHi) / 2) * 100).toFixed(2)}%`;
    } else {
      const dp = Math.abs(info.viewHi - info.viewLo) < 5 ? 1 : 0;
      const nt = v => (v < 0 ? '−' : '') + Math.abs(v).toFixed(dp);
      ends = [`${nt(info.lo)} nT`, `${nt(info.hi)} nT`];
      span = `In view: ${nt(info.viewLo)} to ${nt(info.viewHi)} nT a year (blue falling, red rising)`;
    }
    // The first thing a reader wants: the number at the middle of the screen, and its direction.
    const c = map.getCenter(), pc = pointValues(c.lng, c.lat);
    const here = pc ? `<div class="here">Map centre: <b>${(pc.f / 1000).toFixed(2)} µT</b>, ${pc.fdot < 0 ? 'falling' : 'rising'} <b>${fmtInt(Math.abs(pc.fdot))} nT a year</b></div>` : '';
    legend.innerHTML =
      `<div class="t">${title}</div>` + here +
      `<div class="g" style="background:${SG.gradient(info.ramp)}"></div>` +
      `<div class="ends"><span>${ends[0]}</span><span>${ends[1]}</span></div>` +
      `<div class="span">${span}</div>` +
      `<div class="sw" role="group" aria-label="Colour range"><button data-s="1" aria-pressed="${info.stretch}">Stretch to view</button><button data-s="0" aria-pressed="${!info.stretch}">Whole range</button></div>` +
      `<div class="src">${SRC()}</div>`;
    wireStretch();
  }
  function allGrids() { return [gridF, gridChange, crust.grid, crust.local].filter(Boolean); }
  function setStretchAll(on) { allGrids().forEach(g => { g.stretch = on; }); curGrid().recolour(true); }
  function wireStretch() {
    legend.querySelectorAll('.sw button').forEach(b => b.addEventListener('click', () => setStretchAll(b.dataset.s === '1')));
  }
  function drawCrustLegend(info) {
    const isC = shade === 'crust';
    const c = map.getCenter(), cv = crustAt(c.lng, c.lat);
    let here = '';
    if (cv === null) here = '<div class="here">Map centre: outside the crust grid</div>';
    else if (cv !== cv) here = '<div class="here">Map centre: no survey</div>';
    else if (isC) here = `<div class="here">Map centre: <b>${nT(cv)}</b> from the rocks</div>`;
    else {
      const pc = pointValues(c.lng, c.lat);
      if (pc) here = `<div class="here">Map centre: <b>${((pc.f + cv) / 1000).toFixed(2)} µT</b> (main ${(pc.f / 1000).toFixed(2)}, crust ${nT(cv)})</div>`;
    }
    let ends, span;
    if (isC) {
      ends = [nT(info.lo), nT(info.hi)];
      span = `In view: ${nT(info.viewLo)} to ${nT(info.viewHi)} (blue below the main field, red above)`;
    } else {
      const s = info.viewHi - info.viewLo;
      ends = [`${uT(info.lo, info.hi - info.lo)} µT`, `${uT(info.hi, info.hi - info.lo)} µT`];
      span = `In view: ${uT(info.viewLo, s)} to ${uT(info.viewHi, s)} µT, span ${uT(s, s)} µT, ${(s / ((info.viewLo + info.viewHi) / 2) * 100).toFixed(2)}%`;
    }
    const tag = coarse() ? '<span class="tag">coarse</span>' : '';
    legend.innerHTML =
      `<div class="t">${isC ? 'Crust (measured)' : 'Local field (estimate)'}${tag}</div>` + here +
      `<div class="g" style="background:${SG.gradient(info.ramp)}"></div>` +
      `<div class="ends"><span>${ends[0]}</span><span>${ends[1]}</span></div>` +
      `<div class="span">${span}</div>` +
      `<div class="nd"><i></i><span>no survey</span></div>` +
      `<div class="sw" role="group" aria-label="Colour range"><button data-s="1" aria-pressed="${info.stretch}">Stretch to view</button><button data-s="0" aria-pressed="${!info.stretch}">Whole range</button></div>` +
      `<div class="src">${isC ? SRC_CRUST() : SRC_LOCAL()}</div>`;
    wireStretch();
  }

  // ─── Declination lines: marching squares over the view ───
  const LINE_SRC = 'mag-decl';
  function ensureLineLayers() {
    if (map.getSource(LINE_SRC)) return;
    map.addSource(LINE_SRC, { type: 'geojson', data: { type: 'FeatureCollection', features: [] } });
    const before = map.getLayer('place-state') ? 'place-state' : undefined;
    map.addLayer({ id: 'mag-decl-line', type: 'line', source: LINE_SRC, filter: ['==', ['geometry-type'], 'LineString'],
      paint: { 'line-color': ['case', ['get', 'zero'], 'rgba(255,255,255,0.95)', 'rgba(255,255,255,0.6)'],
               'line-width': ['case', ['get', 'zero'], 2.4, 1] } }, before);
    map.addLayer({ id: 'mag-decl-label', type: 'symbol', source: LINE_SRC, filter: ['==', ['geometry-type'], 'Point'],
      layout: { 'text-field': ['get', 'label'], 'text-font': ['Noto Sans Regular'], 'text-size': 11, 'text-allow-overlap': false },
      paint: { 'text-color': '#ffffff', 'text-halo-color': 'rgba(0,0,0,0.85)', 'text-halo-width': 1.5 } }, before);
  }
  function setLinesVisible(on) {
    ['mag-decl-line', 'mag-decl-label'].forEach(id => { if (map.getLayer(id)) map.setLayoutProperty(id, 'visibility', on ? 'visible' : 'none'); });
  }
  function drawLines() {
    if (mode !== 'magnetic' || !linesOn || expired() || loadState !== 'ok') { setLinesVisible(false); return; }
    ensureLineLayers();
    const b = map.getBounds();
    const w = b.getWest(), e = b.getEast(), s = Math.max(b.getSouth(), meta.lat_south), n = Math.min(b.getNorth(), meta.lat_north);
    const NX = 96, NY = 72, yn = SG.mercY(n), ys = SG.mercY(s);
    const lng = [], lat = [], D = new Float32Array((NX + 1) * (NY + 1));
    for (let i = 0; i <= NX; i++) lng.push(w + (e - w) * i / NX);
    for (let j = 0; j <= NY; j++) lat.push(Math.atan(Math.sinh(yn + (ys - yn) * j / NY)) / D2R);
    let dmin = Infinity, dmax = -Infinity;
    for (let j = 0; j <= NY; j++) for (let i = 0; i <= NX; i++) {
      const p = pointValues(lng[i], lat[j]);
      const v = p ? p.d : NaN;
      D[j * (NX + 1) + i] = v;
      if (p) { if (v < dmin) dmin = v; if (v > dmax) dmax = v; }
    }
    const minStep = map.getZoom() >= 6 ? 0.5 : 1;
    const ladder = [0.5, 1, 2, 5, 10, 20].filter(st => st >= minStep);
    const step = ladder.find(st => (dmax - dmin) / st <= 24) || 20;
    const feats = [];
    const labelRow = 0.3;   // labels sit on a row 30% down the view, like a scale
    for (let L = Math.ceil(dmin / step) * step; L <= dmax; L += step) {
      if (Math.abs(L) > 179) continue;
      let best = null, bestDist = Infinity;
      for (let j = 0; j < NY; j++) for (let i = 0; i < NX; i++) {
        const k = j * (NX + 1) + i;
        const c = [D[k], D[k + 1], D[k + NX + 2], D[k + NX + 1]];   // tl, tr, br, bl
        if (c.some(v => !isFinite(v))) continue;
        if (Math.max(...c) - Math.min(...c) > 90) continue;           // across the +-180 seam
        const pts = [];
        const edge = (a, bb, p0, p1) => {
          if ((c[a] < L) !== (c[bb] < L)) {
            const t = (L - c[a]) / (c[bb] - c[a]);
            pts.push([p0[0] + (p1[0] - p0[0]) * t, p0[1] + (p1[1] - p0[1]) * t]);
          }
        };
        const TL = [lng[i], lat[j]], TR = [lng[i + 1], lat[j]], BR = [lng[i + 1], lat[j + 1]], BL = [lng[i], lat[j + 1]];
        edge(0, 1, TL, TR); edge(1, 2, TR, BR); edge(2, 3, BR, BL); edge(3, 0, BL, TL);
        for (let q = 0; q + 1 < pts.length; q += 2) {
          feats.push({ type: 'Feature', properties: { zero: L === 0 }, geometry: { type: 'LineString', coordinates: [pts[q], pts[q + 1]] } });
          const dist = Math.abs(j / NY - labelRow);
          if (dist < bestDist) { bestDist = dist; best = [(pts[q][0] + pts[q + 1][0]) / 2, (pts[q][1] + pts[q + 1][1]) / 2]; }
        }
      }
      if (best) {
        const lab = L === 0 ? '0°' : `${Math.abs(L)}° ${L < 0 ? 'W' : 'E'}`;
        feats.push({ type: 'Feature', properties: { label: lab }, geometry: { type: 'Point', coordinates: best } });
      }
    }
    map.getSource(LINE_SRC).setData({ type: 'FeatureCollection', features: feats });
    setLinesVisible(true);
  }
  let lineTimer = null;
  map.on('moveend', () => { clearTimeout(lineTimer); lineTimer = setTimeout(() => { try { drawLines(); } catch (e) { console.warn('declination lines', e); } }, 200); });

  // ─── Shading ───
  function applyShade() {
    if (!gridF) return;
    if ((shade === 'crust' || shade === 'local') && crust.state !== 'ok') shade = crust.state === 'failed' ? 'strength' : shade;
    const crustOk = crust.state === 'ok';
    // The crust is measured and does not expire; the main-field layers and the sum do.
    const want = mode !== 'magnetic' ? null
      : shade === 'crust' ? (crustOk ? crust.grid : null)
      : expired() ? null
      : shade === 'strength' ? gridF : shade === 'change' ? gridChange : (crustOk ? crust.local : null);
    allGrids().forEach(g => { if (g !== want) g.hide(); });
    if (want) want.show();
    btnCrust.classList.toggle('active', shade === 'crust');
    btnCrust.setAttribute('aria-pressed', String(shade === 'crust'));
    btnLocal.classList.toggle('active', shade === 'local');
    btnLocal.setAttribute('aria-pressed', String(shade === 'local'));
    btnStrength.classList.toggle('active', shade === 'strength');
    btnStrength.setAttribute('aria-pressed', String(shade === 'strength'));
    btnChange.classList.toggle('active', shade === 'change');
    btnChange.setAttribute('aria-pressed', String(shade === 'change'));
    btnLines.classList.toggle('active', linesOn);
    btnLines.setAttribute('aria-pressed', String(linesOn));
    if (mode === 'magnetic' && (expired() || !want)) drawLegend();
  }
  btnStrength.addEventListener('click', () => { shade = 'strength'; applyShade(); });
  btnChange.addEventListener('click', () => { shade = 'change'; applyShade(); });
  btnCrust.addEventListener('click', () => { if (crust.state === 'failed') return; shade = 'crust'; applyShade(); });
  btnLocal.addEventListener('click', () => { if (crust.state === 'failed') return; shade = 'local'; applyShade(); });
  btnLines.addEventListener('click', () => { linesOn = !linesOn; applyShade(); drawLines(); });

  // ─── Mode switch: each mode keeps its own layer state ───
  // Weather and Magnetic live here; other lab modes (ocean-lab.js) register through
  // window.__galeLab.addMode with load() -> bool, enter(), leave(), escape(). One switch, one
  // place that turns weather shading off and back on.
  const extModes = {};
  async function setMode(next) {
    if (next === mode) return;
    const ext = extModes[next];
    if (next === 'magnetic') { if (!(await load())) return; }
    else if (ext) { if (!(await ext.load())) return; }
    else if (next !== 'weather') return;
    // Leave the current mode.
    if (mode === 'magnetic') { document.body.classList.remove('lab-mag'); closeCard(); }
    else if (extModes[mode]) extModes[mode].leave();
    if (mode === 'weather') {
      // Turn weather shading off through its own buttons, remember what was on.
      savedWeather = [...document.querySelectorAll('.sidebar .layer-btn.active:not(.mag-ctl):not(.ocean-ctl)')];
      savedWeather.forEach(b => b.click());
      const dr = document.getElementById('forecastDrawer');
      if (dr) { dr.classList.remove('open'); dr.setAttribute('aria-hidden', 'true'); }
    }
    mode = next;
    window.__galeLabMode = mode;
    document.body.classList.toggle('lab-alt', mode !== 'weather');
    if (mode === 'weather') {
      if (savedWeather) savedWeather.forEach(b => { if (!b.classList.contains('active')) b.click(); });
      savedWeather = null;
    } else if (mode === 'magnetic') {
      document.body.classList.add('lab-mag');
      loadCrust();
    } else ext.enter();
    modes.querySelectorAll('button').forEach(b => b.setAttribute('aria-checked', String(b.dataset.mode === mode)));
    applyShade();
    drawLines();
    if (mode === 'magnetic' && !expired()) drawLegend();
  }
  modes.addEventListener('click', (e) => { const b = e.target.closest('button[data-mode]'); if (b) setMode(b.dataset.mode); });
  window.__galeLab = {
    // label: button text; before: id of the mode button it sits in front of. Returns the button.
    addMode(id, label, handlers, before) {
      const b = document.createElement('button');
      b.setAttribute('role', 'radio'); b.setAttribute('aria-checked', 'false');
      b.dataset.mode = id; b.textContent = label;
      modes.insertBefore(b, before ? modes.querySelector(`[data-mode="${before}"]`) : null);
      extModes[id] = handlers;
      return b;
    },
    setMode, mode: () => mode
  };

  // Weather layer shortcuts (R, T, W, P, S, E, J, A) would repaint weather under a lab mode's
  // layers; outside Weather they are held back. Escape still closes the open card.
  window.addEventListener('keydown', (e) => {
    if (mode === 'weather' || e.target.tagName === 'INPUT') return;
    if (e.key === 'Escape') { if (mode === 'magnetic') closeCard(); else if (extModes[mode]) extModes[mode].escape(); return; }
    if (/^[rtwpseja]$/i.test(e.key)) e.stopPropagation();
  }, true);

  // ─── Today's wiggle: live Kp and the nearest USGS observatory (card open only) ───
  // Two requests at most per card open, none on pan or zoom, none before a card opens, and
  // answers kept in memory for LIVE_TTL so a nearby reopen or a card redraw sends nothing.
  // Kp: NOAA SWPC planetary K-index, services.swpc.noaa.gov (no robots.txt, 404, read
  //   2026-12-01). SWPC's footer points to the NWS disclaimer, https://www.weather.gov/disclaimer
  //   (read 2026-12-01): NWS pages are public domain unless noted; no endorsement may be implied.
  //   Words: SWPC glossary, https://www.swpc.noaa.gov/content/space-weather-glossary, "geomagnetic
  //   activity" by a index: quiet 0-7, unsettled 8-15, active 16-29, storm 30 and up (applied to
  //   the 3-hour a_running value in the same feed). Storm level: NOAA G scale, Kp 5 = G1, 6 = G2,
  //   7 = G3, 8 and 9- = G4, 9o = G5, https://www.swpc.noaa.gov/products/planetary-k-index.
  // F: USGS Geomagnetism Program web service, geomag.usgs.gov/ws/data (robots.txt is a 301 to
  //   an HTML page, no rules, read 2026-12-01). Observatory coordinates from
  //   https://geomag.usgs.gov/ws/observatories/ (read 2026-12-01). USGS reuse terms: the
  //   copyrights-and-credits page on usgs.gov answered 403 to a plain request on 2026-12-01 and
  //   was not retried; US Government work is Assumed public domain, OPEN until read.
  // Data are the observatory's provisional ("adjusted") 1-minute total field, not final values.
  const KP_URL = 'https://services.swpc.noaa.gov/products/noaa-planetary-k-index.json';
  const OBS = [   // id, name, lon, lat (USGS listing; lon given there as 0-360 east)
    ['BOU', 'Boulder', -105.237, 40.137], ['BSL', 'Stennis Space Center', -89.635, 30.350],
    ['FRD', 'Fredericksburg', -77.373, 38.205], ['FRN', 'Fresno', -119.718, 37.091],
    ['NEW', 'Newport', -117.122, 48.265], ['TUC', 'Tucson', -110.733, 32.174]];
  // ASSUMPTION: a reading more than 2,000 km away says little about the clicked place.
  // KPI: a reader in the lower 48 always gets a station; Alaska, Hawaii and abroad get none.
  // CHECK: revisit if observatories outside the lower 48 are added to OBS.
  const LIVE_MAX_KM = 2000;
  const LIVE_RUNGS = 3;           // nearest stations tried in order before "unavailable"
  const LIVE_TTL = 10 * 60e3;     // answers reused for 10 min (Kp is 3-hourly, F 1-minute)
  const LIVE_FAIL_TTL = 2 * 60e3; // a failure is not retried for 2 min, so a redraw cannot loop
  const LIVE_DEADLINE = 8000;     // per request; a hung socket ends as "unavailable"
  const MIN_READINGS = 720;       // half of the 1,441 minutes, else the station counts as empty
  const liveCache = new Map();    // key -> { t, p (promise), v (value), err }

  function kmBetween(lng1, lat1, lng2, lat2) {
    const a = Math.sin((lat2 - lat1) * D2R / 2) ** 2 +
      Math.cos(lat1 * D2R) * Math.cos(lat2 * D2R) * Math.sin((lng2 - lng1) * D2R / 2) ** 2;
    return 2 * 6371 * Math.asin(Math.sqrt(a));
  }
  async function liveJson(url) {
    const ac = new AbortController(), timer = setTimeout(() => ac.abort(), LIVE_DEADLINE);
    let r;
    try {
      r = await fetch(url, { signal: ac.signal, cache: 'no-store', credentials: 'omit' });
    } catch (e) {
      // No answer at all (blocked, offline, or past the deadline): the host is down for this
      // card, so the ladder stops here instead of asking the same host again.
      const err = new Error('no answer'); err.hostDown = true; clearTimeout(timer); throw err;
    }
    try {
      if (!r.ok) throw new Error('HTTP ' + r.status);
      return await r.json();
    } finally { clearTimeout(timer); }
  }
  // One cache door for both hosts: a live entry is reused, an in-flight one is shared.
  function cached(key, make) {
    const e = liveCache.get(key), now = Date.now();
    if (e && (e.v === undefined && !e.err || now - e.t < (e.err ? LIVE_FAIL_TTL : LIVE_TTL))) return e;
    const n = { t: now, v: undefined, err: null, p: null };
    n.p = make().then(v => { n.v = v; n.t = Date.now(); }, err => { n.err = err || new Error('failed'); n.t = Date.now(); });
    liveCache.set(key, n);
    return n;
  }
  async function fetchKp() {
    const d = await liveJson(KP_URL);
    if (!Array.isArray(d)) throw new Error('Kp: not a list');
    // Rows are {time_tag, Kp, a_running}; older feeds were arrays with a header row.
    const rows = d.map(r => Array.isArray(r) ? { time_tag: r[0], Kp: parseFloat(r[1]), a_running: parseFloat(r[2]) } : r)
      .filter(r => r && typeof r.time_tag === 'string' && isFinite(parseFloat(r.Kp)));
    if (!rows.length) throw new Error('Kp: no rows');
    const last = rows[rows.length - 1];
    const start = Date.parse(last.time_tag.replace(' ', 'T') + (/Z$/.test(last.time_tag) ? '' : 'Z'));
    if (!isFinite(start)) throw new Error('Kp: bad time');
    return { kp: parseFloat(last.Kp), a: parseFloat(last.a_running), start };
  }
  async function fetchF(id) {
    const end = new Date(Math.floor(Date.now() / 60e3) * 60e3), start = new Date(end.getTime() - 24 * 3600e3);
    const iso = d => d.toISOString().replace('.000Z', 'Z');
    const d = await liveJson(`https://geomag.usgs.gov/ws/data/?id=${id}&elements=F&sampling_period=60&format=json&starttime=${iso(start)}&endtime=${iso(end)}`);
    const times = d && d.times, series = d && d.values && d.values[0] && d.values[0].values;
    if (!Array.isArray(times) || !Array.isArray(series) || times.length !== series.length) throw new Error('F: bad shape');
    const pts = [];
    for (let k = 0; k < series.length; k++) {
      const v = series[k], t = Date.parse(times[k]);
      if (typeof v === 'number' && isFinite(v) && isFinite(t)) pts.push([t, v]);
    }
    return { start: start.getTime(), end: end.getTime(), pts, empty: pts.length < MIN_READINGS };
  }
  // The ladder: nearest observatory first; an empty or failed one hands over to the next
  // nearest within LIVE_MAX_KM, at most LIVE_RUNGS tries; then "live reading unavailable".
  function stationsNear(lng, lat) {
    return OBS.map(o => ({ id: o[0], name: o[1], km: kmBetween(lng, lat, o[2], o[3]) }))
      .filter(o => o.km <= LIVE_MAX_KM).sort((a, b) => a.km - b.km).slice(0, LIVE_RUNGS);
  }
  // Walks the ladder using only what is already settled; returns what the row can show now
  // plus the next station to ask, if any.
  function liveStep(near) {
    const skipped = [];
    for (const s of near) {
      const e = liveCache.get('F:' + s.id);
      if (!e || (e.v === undefined && !e.err) || Date.now() - e.t >= (e.err ? LIVE_FAIL_TTL : LIVE_TTL)) {
        return { pending: s, skipped };
      }
      if (e.err && e.err.hostDown) return { none: true, hostDown: true, skipped };
      if (e.err || e.v.empty) { skipped.push(s); continue; }
      return { station: s, data: e.v, skipped };
    }
    return { none: true, skipped };
  }

  function kpWords(kp, a) {
    let w = !isFinite(a) ? null : a < 8 ? 'quiet' : a < 16 ? 'unsettled' : a < 30 ? 'active' : 'storm';
    if (kp >= 4.67) {   // Kp "5-" and up is G1 on the NOAA scale
      const g = kp >= 9 ? 5 : Math.min(4, Math.round(kp) - 4);
      return `storm (G${g})`;
    }
    if (!w) w = kp < 2.67 ? 'quiet' : kp < 3.67 ? 'unsettled' : 'active';
    return w;
  }
  const clock = ms => new Date(ms).toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit', timeZoneName: 'short' });
  function sparkSvg(d) {
    const W = 252, H = 34, pad = 1;
    let lo = Infinity, hi = -Infinity;
    for (const [, v] of d.pts) { if (v < lo) lo = v; if (v > hi) hi = v; }
    const span = Math.max(hi - lo, 1);
    let path = '', prev = -Infinity;
    for (const [t, v] of d.pts) {
      const x = ((t - d.start) / (d.end - d.start)) * (W - 2 * pad) + pad;
      const y = pad + (hi - v) / span * (H - 2 * pad);
      path += (t - prev > 5 * 60e3 ? 'M' : 'L') + x.toFixed(1) + ' ' + y.toFixed(1);   // gaps over 5 min break the line
      prev = t;
    }
    return { lo, hi, svg: `<svg class="spark" viewBox="0 0 ${W} ${H}" width="100%" height="${H}" preserveAspectRatio="none" role="img" aria-label="Field strength over the last 24 hours, ${fmtInt(lo)} to ${fmtInt(hi)} nT"><path d="${path}" fill="none" stroke="currentColor" stroke-width="1.2" vector-effect="non-scaling-stroke"/></svg>` };
  }
  const UNAVAILABLE = 'live reading unavailable';
  const RETRY = 'Reopen the card in a few minutes to try again.';
  // Card rows for today. Starts the fetches this card needs (never more than one per host)
  // and reports whether anything is still on its way.
  function liveRows(lng, lat, p) {
    const kpE = cached('kp', fetchKp);
    let kpHtml;
    if (kpE.v) {
      const k = kpE.v;
      kpHtml = `<div class="r"><span>Kp (planet-wide)</span><b>${k.kp.toFixed(2)}, ${kpWords(k.kp, k.a)}</b></div>` +
        `<div class="note">Scale 0 to 9, for the 3 hours from ${clock(k.start)}. NOAA Space Weather Prediction Center.</div>`;
    } else if (kpE.err) kpHtml = `<div class="r"><span>Kp (planet-wide)</span><b class="na">${UNAVAILABLE}</b></div>` +
      `<div class="note">NOAA did not answer. ${RETRY}</div>`;
    else kpHtml = `<div class="r"><span>Kp (planet-wide)</span><b>loading from NOAA…</b></div>`;
    const waiting = [kpE.v || kpE.err ? null : kpE.p];

    const near = stationsNear(lng, lat);
    let fHtml;
    if (!near.length) {
      fHtml = `<div class="r"><span>Today’s wiggle</span><b>no observatory near</b></div>` +
        `<div class="note">USGS lower 48 observatories only, within ${fmtInt(LIVE_MAX_KM)} km.</div>`;
    } else {
      const st = liveStep(near);
      if (st.pending) waiting.push(cached('F:' + st.pending.id, () => fetchF(st.pending.id)).p);
      const skippedNote = st.skipped.length
        ? ` ${st.skipped.map(s => s.name).join(' and ')} (nearer) had no recent readings.` : '';
      if (st.station) {
        const s = st.station, sp = sparkSvg(st.data), moved = sp.hi - sp.lo;
        fHtml = `<div class="r"><span>Today moved</span><b>${fmtInt(moved)} nT</b></div>` +
          `<div class="wig">${sp.svg}<div class="ax"><span>24 h ago</span><span>${fmtInt(sp.lo)} to ${fmtInt(sp.hi)} nT</span><span>${clock(st.data.pts[st.data.pts.length - 1][0])}</span></div></div>` +
          `<div class="note">At the USGS ${s.name} observatory, ${fmtInt(s.km)} km away; a year here moves ${fmtInt(Math.abs(p.fdot))} nT.${skippedNote} Provisional 1-minute readings.</div>`;
      } else if (st.pending) {
        fHtml = `<div class="r"><span>Today’s wiggle</span><b>loading…</b></div>` +
          `<div class="note">USGS ${st.pending.name} observatory, ${fmtInt(st.pending.km)} km away.</div>`;
      } else {
        fHtml = `<div class="r"><span>Today’s wiggle</span><b class="na">${UNAVAILABLE}</b></div>` +
          `<div class="note">${st.hostDown ? 'USGS did not answer.' : `No recent readings from ${near.map(s => s.name).join(', ')}.`} ${RETRY}</div>`;
      }
    }
    return { html: fHtml + kpHtml, waiting: waiting.filter(Boolean) };
  }

  // ─── Card ───
  function refreshCard() { if (cardLngLat && card.classList.contains('open')) openCard(cardLngLat[0], cardLngLat[1]); }
  function crustRows(p) {
    if (crust.state === 'failed') return `<div class="r"><span>Crust</span><b>crust data did not load</b></div>`;
    if (crust.state !== 'ok') return `<div class="r"><span>Crust</span><b>loading…</b></div>`;
    const c = p.crust;
    if (c === null || c === undefined) return `<div class="r"><span>Crust</span><b>not covered here</b></div><div class="note">The crust grid covers the lower 48 box only.</div>`;
    if (c !== c) return `<div class="r"><span>Crust</span><b>no survey</b></div>`;
    let h = `<div class="r"><span>Crust (measured)</span><b>${nT(c)}</b></div>` +
      `<div class="note">As it would read 4 km up; ground readings are sharper.${coarse() ? ' Coarse grid.' : ''}</div>`;
    if (crust.grade && crust.grade.ship_sum && !expired()) {
      h += `<div class="r"><span>Local field (estimate)</span><b>${((p.f + c) / 1000).toFixed(2)} µT</b></div>` +
        `<div class="note">${gradeLine()}</div>`;
    }
    return h;
  }
  function closeCard() {
    card.classList.remove('open');
    cardLngLat = null;
    if (marker) { marker.remove(); marker = null; }
  }
  function openCard(lng, lat) {
    cardLngLat = [lng, lat];
    if (!marker) {
      const el = document.createElement('div');
      el.style.cssText = 'width:14px;height:14px;border-radius:50%;border:2px solid #fff;box-shadow:0 0 0 2px rgba(0,0,0,0.6)';
      marker = new maplibregl.Marker({ element: el }).setLngLat([lng, lat]).addTo(map);
    } else marker.setLngLat([lng, lat]);
    let live = null;
    if (expired()) {
      card.innerHTML = `<button class="x" aria-label="Close">×</button><div class="h">Magnetic field</div><div class="p">${where(lng, lat)}</div>` +
        `<div class="msg">Model expired ${meta ? meta.valid_until : 2030}, values not shown</div><div class="src">${SRC()}</div>`;
    } else {
      const p = pointValues(lng, lat);
      if (!p) {
        card.innerHTML = `<button class="x" aria-label="Close">×</button><div class="h">No value here</div><div class="p">${where(lng, lat)}</div><div class="src">The grid covers 80° S to 84° N.</div>`;
      } else {
        const trend = p.fdot < 0 ? 'falling' : 'rising';
        const useLocal = crust.state === 'ok' && crust.grade && crust.grade.ship_sum && typeof p.crust === 'number' && p.crust === p.crust;
        const headF = useLocal ? p.f + p.crust : p.f;
        live = liveRows(lng, lat, p);
        card.innerHTML =
          `<button class="x" aria-label="Close">×</button>` +
          `<div class="h">${(headF / 1000).toFixed(2)} µT${useLocal ? ' here (estimate)' : ''}, ${trend} ${fmtInt(Math.abs(p.fdot))} nT a year</div>` +
          `<div class="p">${where(lng, lat)}</div>` +
          `<div class="r"><span>${useLocal ? 'Main field (model)' : 'Field strength'}</span><b>${(p.f / 1000).toFixed(2)} µT ± ${(p.uncF / 1000).toFixed(2)}</b></div>` +
          `<div class="r"><span>Change per year</span><b>${sign(p.fdot)}${fmtInt(Math.abs(p.fdot))} nT (${sign(p.fdotPct)}${Math.abs(p.fdotPct).toFixed(2)}%)</b></div>` +
          live.html +
          `<div class="r"><span>Since 2015</span><b>${sign(p.since2015)}${fmtInt(Math.abs(p.since2015))} nT (${sign(p.since2015Pct)}${Math.abs(p.since2015Pct).toFixed(2)}%)</b></div>` +
          `<div class="r"><span>Declination</span><b>${decl(p.d)} ± ${p.uncD.toFixed(1)}°</b></div>` +
          `<div class="note">A compass here points ${Math.abs(p.d).toFixed(1)}° ${p.d < 0 ? 'west' : 'east'} of true north.</div>` +
          crustRows(p) +
          `<div class="src">Main field: NOAA World Magnetic Model ${meta.model} (model), at sea level, for ${dateLabel(T)}; ± is the model's stated uncertainty; 2015 value from WMM2015. Crust: ${CITE}. Not for navigation.</div>`;
      }
    }
    card.querySelector('.x').addEventListener('click', closeCard);
    card.classList.add('open');
    // Each live answer redraws this card once when it lands, if the card still shows this point.
    if (live) live.waiting.forEach(pr => pr.then(() => {
      if (cardLngLat && cardLngLat[0] === lng && cardLngLat[1] === lat) refreshCard();
    }));
  }
  map.on('click', (e) => {
    if (mode !== 'magnetic') return;
    openCard(e.lngLat.lng, e.lngLat.lat);
  });

  // Hooks for headless acceptance checks.
  window.__galeMag = {
    setMode, openCard, closeCard, pointValues,
    liveCacheKeys: () => [...liveCache.keys()],
    setShade: s => { shade = s; applyShade(); },
    setStretch: on => { if (!gridF) return false; setStretchAll(on); return true; },
    crustAt,
    state: () => { const g = gridF && curGrid(); return { mode, shade, linesOn, loadState, date: T, expired: expired(), lo: g && g.lo, hi: g && g.hi,
      crust: crust.state, crustHi: crust.hiState, grade: crust.grade && crust.grade.median_abs_error_nT }; }
  };
})();
