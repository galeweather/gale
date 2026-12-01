// ScalarGrid: the one mechanic for every shaded value layer (magnetic now, ocean later).
//
// A layer is a grid of real numbers on Web Mercator rows over known corners. The colour
// stretches to the numbers in view (2nd to 98th percentile) so small differences show; the
// legend always prints the real numbers. Tiles are cut in the browser through a
// `galegrid://` protocol into ordinary 256 px raster tiles, the same path the HRRR images
// take through `galeimg://`, because MapLibre 4.7.1 draws `image` sources (and `canvas`
// sources, which extend ImageSource) wrong under terrain (project notes, measured 2026-11-27).
//
// Plain script, no build step. Exposes window.ScalarGrid.
(function () {
  'use strict';

  const D2R = Math.PI / 180;
  const mercY = lat => Math.log(Math.tan(Math.PI / 4 + lat * D2R / 2));
  const TILE = 256;

  // Colour ramps as stops (t, [r, g, b]). Sequential: dark blue to yellow (viridis-like,
  // perceptually ordered, readable for red-green colour blindness). Diverging: blue for
  // negative, light grey at zero, orange for positive.
  const RAMPS = {
    sequential: [[0, [68, 1, 84]], [0.25, [59, 82, 139]], [0.5, [33, 145, 140]], [0.75, [94, 201, 98]], [1, [253, 231, 37]]],
    diverging: [[0, [33, 102, 172]], [0.25, [103, 169, 207]], [0.5, [235, 235, 235]], [0.75, [244, 165, 130]], [1, [178, 24, 43]]]
  };
  function buildLut(name) {
    const stops = RAMPS[name], lut = new Uint8Array(256 * 3);
    for (let i = 0; i < 256; i++) {
      const t = i / 255;
      let k = 0;
      while (k < stops.length - 2 && t > stops[k + 1][0]) k++;
      const [t0, c0] = stops[k], [t1, c1] = stops[k + 1];
      const f = (t - t0) / (t1 - t0);
      for (let c = 0; c < 3; c++) lut[i * 3 + c] = Math.round(c0[c] + (c1[c] - c0[c]) * f);
    }
    return lut;
  }
  function cssGradient(name) {
    return 'linear-gradient(to right, ' + RAMPS[name].map(([t, c]) => `rgb(${c.join(',')}) ${Math.round(t * 100)}%`).join(', ') + ')';
  }

  // ─── Decode a value PNG into a Float32Array ───
  // meta.encoding 'd2zigzag' (scripts/magnetic_grid.py): zigzag second differences per row.
  // Readback must be exact: the PNG carries no colour chunk and is opaque.
  function loadPixels(url) {
    return new Promise((resolve, reject) => {
      const img = new Image();
      img.onload = () => {
        const c = document.createElement('canvas');
        c.width = img.naturalWidth; c.height = img.naturalHeight;
        const ctx = c.getContext('2d', { willReadFrequently: true });
        ctx.drawImage(img, 0, 0);
        resolve(ctx.getImageData(0, 0, c.width, c.height));
      };
      img.onerror = () => reject(new Error('did not load: ' + url));
      img.src = url;
    });
  }
  // meta.encoding 'd2grad' (scripts/emag2_grid.py): zigzag 2-D difference in R,G; running sum
  // along each row, then down each column. B = 255 marks no data (NaN here).
  async function decodeGradPng(url, meta) {
    const im = await loadPixels(url);
    const W = im.width, H = im.height, px = im.data;
    if (W !== meta.width || H !== meta.height) throw new Error('grid size mismatch: ' + url);
    const q = new Float64Array(W * H);
    for (let j = 0; j < H; j++) {
      let run = 0;
      for (let i = 0; i < W; i++) {
        const p = (j * W + i) * 4, u = px[p] * 256 + px[p + 1];
        run += (u % 2 === 0) ? u / 2 : -(u + 1) / 2;
        q[j * W + i] = run + (j ? q[(j - 1) * W + i] : 0);
      }
    }
    const out = new Float32Array(W * H);
    for (let k = 0; k < W * H; k++) out[k] = px[k * 4 + 2] === 255 ? NaN : q[k] * meta.scale;
    return out;
  }

  async function decodeValuePng(url, meta) {
    if (meta.encoding && String(meta.encoding).startsWith('d2grad')) return decodeGradPng(url, meta);
    const im = await loadPixels(url);
    const W = im.width, H = im.height, px = im.data;
    if (W !== meta.width || H !== meta.height) throw new Error('grid size mismatch: ' + url);
    const out = new Float32Array(W * H);
    for (let j = 0; j < H; j++) {
      let d1 = 0, q = 0;
      for (let i = 0; i < W; i++) {
        const p = (j * W + i) * 4;
        const u = px[p] * 65536 + px[p + 1] * 256 + px[p + 2];
        const d2 = (u % 2 === 0) ? u / 2 : -(u + 1) / 2;
        d1 += d2; q += d1;
        out[j * W + i] = q * meta.scale;
      }
    }
    return out;
  }

  // ─── Protocol: one registration, instances looked up by id ───
  const registry = new Map();
  let protocolAdded = false;
  function addProtocol() {
    if (protocolAdded) return;
    protocolAdded = true;
    maplibregl.addProtocol('galegrid', async (params) => {
      const m = params.url.match(/^galegrid:\/\/([a-z0-9-]+)\/(\d+)\/(\d+)\/(\d+)/);
      if (!m) throw new Error('bad galegrid url');
      const g = registry.get(m[1]);
      const c = document.createElement('canvas');
      c.width = TILE; c.height = TILE;
      if (g) g.drawTile(c, +m[2], +m[3], +m[4]);
      return { data: await createImageBitmap(c) };
    });
  }

  class ScalarGrid {
    // opts: id, grid {width, height, lon_west, lon_east, lat_north, lat_south, rows}, values,
    //       ramp 'sequential'|'diverging', opacity, beforeId, fixedRange [lo, hi] for Whole range,
    //       onRange(info) called after each recolour,
    //       hi {grid, values, fromZoom}: an optional finer level used from that zoom on,
    //       hatch: draw no-data cells as grey stripes (otherwise they stay clear).
    // grid.rows: 'mercator' (default; rows evenly spaced in Web Mercator y) or 'latlon' (rows
    // evenly spaced in latitude, the source cells of a lat/lon grid).
    constructor(map, opts) {
      this.map = map;
      this.id = opts.id;
      this.g = opts.grid;
      this.values = opts.values;
      this.hiLevel = opts.hi || null;
      this.hatch = !!opts.hatch;
      this.rampName = opts.ramp || 'sequential';
      this.lut = buildLut(this.rampName);
      this.opacity = opts.opacity == null ? 0.7 : opts.opacity;
      this.beforeId = opts.beforeId;
      this.fixedRange = opts.fixedRange || null;
      this.onRange = opts.onRange || null;
      this.stretch = true;
      this.visible = false;
      this.gen = 0;
      this.lo = 0; this.hi = 1;
      this._timer = null;
      this._onMove = () => { clearTimeout(this._timer); this._timer = setTimeout(() => this.recolour(), 200); };
      registry.set(this.id, this);
      addProtocol();
    }

    static decodeValuePng(url, meta) { return decodeValuePng(url, meta); }
    static gradient(name) { return cssGradient(name); }

    // The level drawn at zoom z: the finer one from its zoom on, when it has loaded.
    level(z) {
      const h = this.hiLevel;
      return h && h.values && z >= h.fromZoom ? h : { grid: this.g, values: this.values };
    }

    // Bilinear value at a point (null outside the grid, NaN on a no-data cell). With no array
    // given, reads the level the map is drawing at its current zoom.
    valueAt(lng, lat, arr) {
      let a = arr, g = this.g;
      if (!a) { const L = this.level(this.map.getZoom()); a = L.values; g = L.grid; }
      return gridValue(g, a, lng, lat);
    }

    setValues(values) { this.values = values; this.recolour(true); }
    setHi(hi) { this.hiLevel = hi; this.recolour(true); }
    setStretch(on) { this.stretch = !!on; this.recolour(true); }

    show() {
      if (this.visible) return;
      this.visible = true;
      const map = this.map, src = 'galegrid-' + this.id;
      if (!map.getSource(src)) {
        map.addSource(src, { type: 'raster', tiles: this._tiles(), tileSize: TILE, maxzoom: 12 });
        map.addLayer({ id: src + '-layer', type: 'raster', source: src,
          paint: { 'raster-opacity': this.opacity, 'raster-fade-duration': 0 } },
          this.beforeId && map.getLayer(this.beforeId) ? this.beforeId : undefined);
      } else {
        map.setLayoutProperty(src + '-layer', 'visibility', 'visible');
      }
      map.on('moveend', this._onMove);
      this.recolour(true);
    }

    hide() {
      if (!this.visible) return;
      this.visible = false;
      this.map.off('moveend', this._onMove);
      clearTimeout(this._timer);
      const L = 'galegrid-' + this.id + '-layer';
      if (this.map.getLayer(L)) this.map.setLayoutProperty(L, 'visibility', 'none');
    }

    _tiles() { return [`galegrid://${this.id}/{z}/{x}/{y}?g=${this.gen}`]; }

    // Numbers in view: sample a 64 x 64 lattice over the visible bounds.
    viewSamples() {
      const b = this.map.getBounds();
      const w = b.getWest(), e = b.getEast(), s = Math.max(b.getSouth(), this.g.lat_south), n = Math.min(b.getNorth(), this.g.lat_north);
      const out = [];
      if (!(n > s)) return out;
      const N = 64, yn = mercY(n), ys = mercY(s);
      for (let j = 0; j < N; j++) {
        const lat = Math.atan(Math.sinh(yn + (ys - yn) * (j + 0.5) / N)) / D2R;
        for (let i = 0; i < N; i++) {
          const v = this.valueAt(w + (e - w) * (i + 0.5) / N, lat);
          if (v !== null && isFinite(v)) out.push(v);
        }
      }
      return out;
    }

    recolour(force) {
      if (!this.visible || !this.values) return;
      const vs = this.viewSamples().sort((a, b) => a - b);
      if (!vs.length) return;
      const pct = p => vs[Math.min(vs.length - 1, Math.max(0, Math.round(p * (vs.length - 1))))];
      const viewLo = pct(0.02), viewHi = pct(0.98);
      let lo, hi;
      if (this.stretch) { lo = viewLo; hi = viewHi; }
      else { [lo, hi] = this.fixedRange || [vs[0], vs[vs.length - 1]]; }
      if (this.rampName === 'diverging') {
        // Zero stays the middle colour, so the sign is never misread; stretch only sets contrast.
        const M = Math.max(Math.abs(lo), Math.abs(hi)) || 1;
        lo = -M; hi = M;
      }
      if (hi - lo < 1e-9) hi = lo + 1e-9;
      const changed = force || Math.abs(lo - this.lo) > 1e-6 * Math.max(1, Math.abs(lo)) || Math.abs(hi - this.hi) > 1e-6 * Math.max(1, Math.abs(hi));
      this.lo = lo; this.hi = hi;
      if (changed) {
        // One setTiles per frame: two in the same tick abort the first load and log an
        // AbortError (seen 2026-12-01 when show() and a legend redraw both recoloured).
        this.gen++;
        if (!this._raf) {
          this._raf = requestAnimationFrame(() => {
            this._raf = 0;
            const src = this.map.getSource('galegrid-' + this.id);
            if (src && src.setTiles && this.visible) src.setTiles(this._tiles());
          });
        }
      }
      if (this.onRange) {
        try { this.onRange({ lo, hi, viewLo, viewHi, stretch: this.stretch, ramp: this.rampName }); }
        catch (e) { console.warn('ScalarGrid legend', e); }
      }
    }

    // Draw one 256 px tile: per pixel bilinear value, then the colour table.
    drawTile(canvas, z, x, y) {
      const L = this.level(z);
      if (!L.values) return;
      const g = L.grid, a = L.values, n = 2 ** z, W = g.width, H = g.height;
      const latlon = g.rows === 'latlon', yN = mercY(g.lat_north), yS = mercY(g.lat_south);
      const ctx = canvas.getContext('2d');
      const im = ctx.createImageData(TILE, TILE), px = im.data;
      const fxs = new Float32Array(TILE);
      for (let i = 0; i < TILE; i++) {
        const lng = ((x + (i + 0.5) / TILE) / n) * 360 - 180;
        fxs[i] = (lng - g.lon_west) / (g.lon_east - g.lon_west) * (W - 1);
      }
      const k = 255 / (this.hi - this.lo), lo = this.lo, lut = this.lut;
      const alpha = 255;
      for (let j = 0; j < TILE; j++) {
        const my = Math.PI * (1 - 2 * (y + (j + 0.5) / TILE) / n);   // mercator y of this row
        if (my > yN || my < yS) continue;
        const fy = latlon
          ? (g.lat_north - Math.atan(Math.sinh(my)) / D2R) / (g.lat_north - g.lat_south) * (H - 1)
          : (yN - my) / (yN - yS) * (H - 1);
        const gy = y * TILE + j;
        for (let i = 0; i < TILE; i++) {
          const v = bilinear(a, W, H, fxs[i], fy);
          if (v === null) continue;
          if (v !== v) {
            // no data: grey diagonal stripes on a world-fixed lattice, so they join across tiles
            if (this.hatch && ((x * TILE + i + gy) & 7) < 2) {
              const p = (j * TILE + i) * 4;
              px[p] = 150; px[p + 1] = 150; px[p + 2] = 150; px[p + 3] = 200;
            }
            continue;
          }
          let c = Math.round((v - lo) * k);
          c = c < 0 ? 0 : c > 255 ? 255 : c;
          const p = (j * TILE + i) * 4;
          px[p] = lut[c * 3]; px[p + 1] = lut[c * 3 + 1]; px[p + 2] = lut[c * 3 + 2]; px[p + 3] = alpha;
        }
      }
      ctx.putImageData(im, 0, 0);
    }
  }

  function gridValue(g, a, lng, lat) {
    if (!(lat <= g.lat_north && lat >= g.lat_south)) return null;
    lng = ((lng + 540) % 360) - 180;
    const fx = (lng - g.lon_west) / (g.lon_east - g.lon_west) * (g.width - 1);
    const fy = g.rows === 'latlon'
      ? (g.lat_north - lat) / (g.lat_north - g.lat_south) * (g.height - 1)
      : (mercY(g.lat_north) - mercY(lat)) / (mercY(g.lat_north) - mercY(g.lat_south)) * (g.height - 1);
    return bilinear(a, g.width, g.height, fx, fy);
  }

  // NaN on any corner gives NaN (a no-data cell is never smeared into its neighbours).
  function bilinear(a, W, H, fx, fy) {
    if (!(fx >= 0 && fx <= W - 1 && fy >= 0 && fy <= H - 1)) return null;
    const i = Math.min(Math.floor(fx), W - 2), j = Math.min(Math.floor(fy), H - 2);
    const tx = fx - i, ty = fy - j, r = j * W + i;
    return a[r] * (1 - tx) * (1 - ty) + a[r + 1] * tx * (1 - ty) + a[r + W] * (1 - tx) * ty + a[r + W + 1] * tx * ty;
  }

  ScalarGrid.bilinear = bilinear;
  ScalarGrid.gridValue = gridValue;
  ScalarGrid.mercY = mercY;
  window.ScalarGrid = ScalarGrid;
})();
