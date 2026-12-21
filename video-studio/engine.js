/* Zamarot Studio engine: one compositor for the preview player and the final render.
   The same drawFrame() paints both, so what is approved in the player is what gets rendered.
   Timeline shape:
   { fps, width, height, duration,
     clips:    [{id, track:'main'|'broll'|'pip', start, end, src, type:'video'|'image', in, zoom:{from,to}, segment_id, label}],
               'pip' = the presenter in a small video-call window over the picture (top-start corner); hidden while a 'stat' or 'cta' graphic is up.
     graphics: [{id, template:'title'|'stat'|'bullets'|'cta'|'tag'|'wordmark', start, end, props:{...}}],
     captions: [{start, end, text}],
     audio:    [{src, start, volume}],
     music:    {src, volume, duck} | null,
     brand:    {navy, bone, accent, font} } */
(function () {
  'use strict';

  const DEFAULT_BRAND = { navy: '#222944', bone: '#F0EEDF', charcoal: '#1C1C1A', accent: '#E3A33B', font: 'Fb Monopoly' };
  const ease = (x) => 1 - Math.pow(1 - Math.min(1, Math.max(0, x)), 3);
  const clamp = (v, a, b) => Math.min(b, Math.max(a, v));

  // ---------- media loading ----------
  const graphicImages = new Map();   // images that graphics draw (e.g. the logo), by src
  async function loadMedia(tl) {
    const media = { videos: new Map(), images: new Map() };
    const jobs = [];
    for (const g of tl.graphics || []) {
      for (const src of [g.props && g.props.src, g.props && g.props.src2, g.props && g.props.thumb]) {   // src2: a second image (e.g. a later part of the same page); thumb: a picture placed inside it
        if (!src || graphicImages.has(src)) continue;
        const img = new Image(); img.crossOrigin = 'anonymous'; graphicImages.set(src, img);
        jobs.push(new Promise((res) => { img.onload = res; img.onerror = res; img.src = src; }));
      }
    }
    for (const c of tl.clips || []) {
      if (!c.src) continue;
      if (c.type === 'image' && !media.images.has(c.src)) {
        const img = new Image();
        img.crossOrigin = 'anonymous';
        media.images.set(c.src, img);
        jobs.push(new Promise((res) => { img.onload = res; img.onerror = res; img.src = c.src; }));
      }
      if (c.type === 'video' && !media.videos.has(c.id)) {
        const v = document.createElement('video');
        v.crossOrigin = 'anonymous';
        v.muted = true; v.playsInline = true; v.preload = 'auto';
        media.videos.set(c.id, v);
        jobs.push(new Promise((res) => {
          const done = () => res();
          v.addEventListener('loadeddata', done, { once: true });
          v.addEventListener('error', done, { once: true });
          v.src = c.src;
          setTimeout(done, 15000);
        }));
      }
    }
    await Promise.all(jobs);
    return media;
  }

  function activeAt(list, t) { return (list || []).filter((x) => t >= x.start && t < x.end); }

  function srcTime(c, t) { return (c.in || 0) + (t - c.start) * (c.speed || 1); }

  function seekVideo(v, time) {
    return new Promise((res) => {
      if (!v || !v.duration || isNaN(v.duration)) return res();
      const target = clamp(time, 0, Math.max(0, v.duration - 0.04));
      if (Math.abs(v.currentTime - target) < 0.004) return res();
      const t = setTimeout(res, 3000);
      v.addEventListener('seeked', () => { clearTimeout(t); res(); }, { once: true });
      v.currentTime = target;
    });
  }

  async function seekAll(tl, media, t) {
    const jobs = [];
    for (const c of activeAt(tl.clips, t)) {
      if (c.type === 'video') jobs.push(seekVideo(media.videos.get(c.id), srcTime(c, t)));
    }
    await Promise.all(jobs);
  }

  // ---------- drawing ----------
  function drawCover(ctx, el, W, H, zoom, natW, natH) {
    if (!natW || !natH) return;
    const s = Math.max(W / natW, H / natH) * zoom;
    const dw = natW * s, dh = natH * s;
    ctx.drawImage(el, (W - dw) / 2, (H - dh) / 2, dw, dh);
  }

  function clipZoom(c, t) {
    const z = c.zoom || { from: 1, to: 1 };
    const p = (t - c.start) / Math.max(0.001, c.end - c.start);
    return z.from + (z.to - z.from) * clamp(p, 0, 1);
  }

  // Draw cover-fit, scaled by z around a focus point (fx, fy in 0..1 of the source), kept inside the frame.
  function drawCoverFocus(ctx, el, W, H, z, fx, fy, natW, natH) {
    if (!natW || !natH) return;
    const s = Math.max(W / natW, H / natH) * z, dw = natW * s, dh = natH * s;
    const x = clamp(W / 2 - fx * dw, W - dw, 0), y = clamp(H * 0.42 - fy * dh, H - dh, 0);
    ctx.drawImage(el, x, y, dw, dh);
  }
  // punch: [{at, z, fx, fy}] shots relative to the clip start; each shot drifts in slowly (+4%) until the next cut.
  function punchAt(c, t) {
    const rel = t - c.start, list = c.punch;
    let i = 0; while (i + 1 < list.length && list[i + 1].at <= rel) i++;
    const cur = list[i], nextAt = i + 1 < list.length ? list[i + 1].at : c.end - c.start;
    const k = clamp((rel - cur.at) / Math.max(0.3, nextAt - cur.at), 0, 1);
    const fx0 = cur.fx == null ? 0.5 : cur.fx, fy0 = cur.fy == null ? 0.33 : cur.fy;
    if (cur.to) {   // a camera move inside the shot: push in / pull out and pan, eased over the whole shot
      const e = k * k * (3 - 2 * k), to = cur.to;
      return { z: cur.z + ((to.z == null ? cur.z : to.z) - cur.z) * e, fx: fx0 + ((to.fx == null ? fx0 : to.fx) - fx0) * e, fy: fy0 + ((to.fy == null ? fy0 : to.fy) - fy0) * e };
    }
    return { z: cur.z * (1 + 0.04 * k), fx: fx0, fy: fy0 };
  }

  function drawClip(ctx, c, t, media, W, H) {
    if (c.punch && c.punch.length) {
      const q = punchAt(c, t);
      const el = c.type === 'image' ? media.images.get(c.src) : media.videos.get(c.id);
      if (!el) return;
      const nw = c.type === 'image' ? el.naturalWidth : (el.readyState >= 2 && el.videoWidth), nh = c.type === 'image' ? el.naturalHeight : el.videoHeight;
      return drawCoverFocus(ctx, el, W, H, q.z, q.fx, q.fy, nw, nh);
    }
    const zoom = clipZoom(c, t);
    if (c.type === 'image') {
      const img = media.images.get(c.src);
      if (img && img.naturalWidth) drawCover(ctx, img, W, H, zoom, img.naturalWidth, img.naturalHeight);
    } else {
      const v = media.videos.get(c.id);
      if (v && v.readyState >= 2) drawCover(ctx, v, W, H, zoom, v.videoWidth, v.videoHeight);
    }
  }

  // Presenter in a small rounded "video call" window. Face sits in the upper part of the source frame.
  // the presenter animates from full screen into a frame (e.g. the top third), so the rest of the screen can carry the message
  function drawFramed(ctx, c, t, media, W, H) {
    const el = c.type === 'image' ? media.images.get(c.src) : media.videos.get(c.id); if (!el) return;
    const nw = c.type === 'image' ? el.naturalWidth : (el.readyState >= 2 && el.videoWidth), nh = c.type === 'image' ? el.naturalHeight : el.videoHeight;
    if (!nw || !nh) return;
    const f = c.frame, k = ease((t - c.start - f.at) / (f.dur || 0.7)), R = f.rect || [0, 0, 1, 0.34];
    const x = W * R[0] * k, y = H * R[1] * k, w = W * (1 + (R[2] - 1) * k), h = H * (1 + (R[3] - 1) * k);
    const q = c.punch && c.punch.length ? punchAt(c, t) : { z: 1, fx: 0.5, fy: 0.33 };
    const z = q.z + ((f.z || 1) - q.z) * k, fy = q.fy + ((f.fy == null ? 0.3 : f.fy) - q.fy) * k;   // f.z: zoom inside the frame (head and shoulders)
    ctx.save(); roundRect(ctx, x, y, w, h, W * 0.03 * k); ctx.clip(); ctx.translate(x, y);
    drawCoverFocus(ctx, el, w, h, z, q.fx, fy, nw, nh); ctx.restore();
    if (k > 0.02) { ctx.save(); ctx.strokeStyle = `rgba(227,163,59,${k})`; ctx.lineWidth = W * 0.006; roundRect(ctx, x, y, w, h, W * 0.03 * k); ctx.stroke(); ctx.restore(); }
  }
  function drawPip(ctx, c, t, media, W, H, B, hide) {
    const v = c.type === 'image' ? media.images.get(c.src) : media.videos.get(c.id);
    const nw = c.type === 'image' ? v && v.naturalWidth : v && v.readyState >= 2 && v.videoWidth;
    const nh = c.type === 'image' ? v && v.naturalHeight : v && v.videoHeight;
    if (!nw || !nh) return;
    if (c.style === 'kit') return drawPipKit(ctx, c, t, media, W, H, B, v, nw, nh);
    const inA = c.start <= 0 ? 1 : ease(clamp((t - c.start) / 0.35, 0, 1)), outA = ease(clamp((c.end - t) / 0.3, 0, 1));
    const a = Math.min(inA, outA) * (1 - hide);
    if (a <= 0.01) return;
    // c.shape 'square' | default portrait; c.size (fraction of W); c.pos [x, y] (fractions); c.zoom {from, to} crop over the clip (zoom out = from > to); c.fy face height in the source
    const sq = c.shape === 'square', w = W * (c.size || 0.36), h = sq ? w : w * 1.22;
    const x = W * (c.pos ? c.pos[0] : 0.06), y = H * (c.pos ? c.pos[1] : 0.16), r = W * 0.03;
    const sc = 0.92 + 0.08 * a;
    ctx.save(); ctx.globalAlpha = a;
    ctx.translate(x + w / 2, y + h / 2); ctx.scale(sc, sc); ctx.translate(-(x + w / 2), -(y + h / 2));
    ctx.shadowColor = 'rgba(0,0,0,0.35)'; ctx.shadowBlur = W * 0.03; ctx.shadowOffsetY = W * 0.008;
    ctx.fillStyle = '#ffffff'; roundRect(ctx, x - W * 0.006, y - W * 0.006, w + W * 0.012, h + W * 0.012, r + W * 0.006); ctx.fill();
    ctx.shadowColor = 'transparent';
    ctx.save(); roundRect(ctx, x, y, w, h, r); ctx.clip();
    if (c.zoom) {   // a slow camera move inside the window: the face stays at ~40% of the window height
      const k = ease(clamp((t - c.start) / Math.max(0.5, c.end - c.start), 0, 1));
      const s = Math.max(w / nw, h / nh) * (c.zoom.from + (c.zoom.to - c.zoom.from) * k);
      const dw = nw * s, dh = nh * s;
      const dy = clamp(y + h * 0.4 - dh * (c.fy || 0.31), y + h - dh, y);
      ctx.drawImage(v, x + (w - dw) / 2, dy, dw, dh);
    } else {
      const s = Math.max(w / nw, h / nh) * 1.6;           // crop in: head and shoulders
      const dw = nw * s, dh = nh * s;
      ctx.drawImage(v, x + (w - dw) / 2, y - dh * 0.15, dw, dh);
    }
    ctx.restore();
    if (c.label) {
      ctx.font = font(500, W * 0.028, B.font); ctx.direction = 'rtl'; ctx.textAlign = 'right';
      const tw = ctx.measureText(c.label).width, ph = W * 0.05, pw = tw + W * 0.045;
      const lx = x + w - W * 0.02 - pw, ly = y + h - W * 0.02 - ph;
      ctx.fillStyle = 'rgba(20,24,40,0.72)'; roundRect(ctx, lx, ly, pw, ph, ph / 2); ctx.fill();
      ctx.fillStyle = '#ffffff'; ctx.fillText(c.label, lx + pw - W * 0.022, ly + ph * 0.68);
    }
    ctx.restore();
  }

  // Scene titles live in the top-end half, so the presenter window (top-start) never covers them.
  function sceneTitle(ctx, text, W, H, B, wide) {   // wide: the full width (scenes with no presenter window)
    if (!text) return;
    ctx.fillStyle = '#ffffff'; ctx.textAlign = 'right'; ctx.direction = 'rtl'; ctx.font = font(440, W * 0.068, B.font);
    wrapLines(ctx, text, W * (wide ? 0.84 : 0.5)).slice(0, 3).forEach((l, i) => ctx.fillText(l, W - W * 0.08, H * 0.185 + i * W * 0.08));
  }

  function font(weight, px, fam) { return `${weight} ${Math.round(px)}px "${fam}", "Heebo", "Arial Hebrew", Arial, sans-serif`; }

  function roundRect(ctx, x, y, w, h, r) {
    ctx.beginPath();
    ctx.moveTo(x + r, y); ctx.lineTo(x + w - r, y); ctx.quadraticCurveTo(x + w, y, x + w, y + r);
    ctx.lineTo(x + w, y + h - r); ctx.quadraticCurveTo(x + w, y + h, x + w - r, y + h);
    ctx.lineTo(x + r, y + h); ctx.quadraticCurveTo(x, y + h, x, y + h - r);
    ctx.lineTo(x, y + r); ctx.quadraticCurveTo(x, y, x + r, y); ctx.closePath();
  }

  function wrapLines(ctx, text, maxW) {
    const words = String(text || '').split(/\s+/).filter(Boolean);
    const lines = []; let line = '';
    for (const w of words) {
      const test = line ? line + ' ' + w : w;
      if (ctx.measureText(test).width > maxW && line) { lines.push(line); line = w; } else line = test;
    }
    if (line) lines.push(line);
    return lines;
  }

  function shade(ctx, W, H, from, strength) {
    const g = ctx.createLinearGradient(0, H * from, 0, H);
    g.addColorStop(0, 'rgba(28,28,26,0)');
    g.addColorStop(1, `rgba(28,28,26,${strength})`);
    ctx.fillStyle = g; ctx.fillRect(0, H * from, W, H * (1 - from));
  }

  // ---- helpers for scenes: text always on a solid pill, fitted inside the frame ----
  function fitStr(ctx, s, maxW) {   // shrink the current font until s fits maxW
    const m = /(\d+)px/.exec(ctx.font); if (!m) return s; let px = +m[1];
    while (px > 10 && ctx.measureText(s).width > maxW) { px -= 2; ctx.font = ctx.font.replace(/\d+px/, px + 'px'); }
    return s;
  }
  function pill(ctx, W, B, txt, x, y, size, o) {
    o = o || {}; if (!txt) return;
    ctx.save(); if (o.alpha != null) ctx.globalAlpha = Math.max(0, Math.min(1, o.alpha));
    ctx.font = font(440, size, B.font); ctx.direction = 'rtl';
    fitStr(ctx, txt, o.maxW || W * 0.84);
    const px = +/(\d+)px/.exec(ctx.font)[1], tw = ctx.measureText(txt).width, padX = px * 0.55, bh = px * 1.5, bw = tw + padX * 2;
    let bx = o.align === 'right' ? x - bw : o.align === 'left' ? x : x - bw / 2;
    bx = Math.max(W * 0.03, Math.min(W * 0.97 - bw, bx));
    const by = y - bh / 2;
    ctx.shadowColor = 'rgba(0,0,0,0.25)'; ctx.shadowBlur = px * 0.4; ctx.shadowOffsetY = px * 0.06;
    ctx.fillStyle = o.accent ? B.accent : o.red ? '#c0392b' : 'rgba(28,32,52,0.94)'; roundRect(ctx, bx, by, bw, bh, bh / 2); ctx.fill();
    ctx.shadowColor = 'transparent';
    ctx.fillStyle = o.accent ? B.charcoal : '#ffffff'; ctx.textAlign = 'center'; ctx.fillText(txt, bx + bw / 2, by + bh * 0.68);
    ctx.restore();
  }
  // a handwritten signature path: a tall first letter, joined letters, an underline or a rising tail (seeded, every one differs)
  function sigPath(seed, L, h) {
    const bz = (p0, p1, p2, p3, out) => { for (let q = 1; q <= 14; q++) { const u = q / 14, m = 1 - u; out.push([m * m * m * p0[0] + 3 * m * m * u * p1[0] + 3 * m * u * u * p2[0] + u * u * u * p3[0], m * m * m * p0[1] + 3 * m * m * u * p1[1] + 3 * m * u * u * p2[1] + u * u * u * p3[1]]); } };
    const r = (k) => Math.abs(Math.sin(seed * 12.9898 + k * 78.233) * 43758.5) % 1, pts = [[0, 0]], sl = 0.35 + r(9) * 0.25;
    const H1 = h * (1.6 + r(1) * 0.9); bz([0, 0], [L * (0.0 + r(5) * 0.05), -H1], [L * (0.14 + r(2) * 0.08), -H1 * 0.9], [L * (0.06 + r(6) * 0.05), h * (0.1 + r(7) * 0.3)], pts);
    let x = pts[pts.length - 1][0]; const n = 2 + (r(3) * 3 | 0); for (let j = 0; j < n; j++) { const tall = r(30 + j) > 0.7, hj = h * (tall ? 1.1 : 0.35 + r(10 + j) * 0.4), dx = L * (0.08 + r(20 + j) * 0.07), dn = r(40 + j) > 0.75 ? h * 0.9 : h * 0.1;
      bz([x, h * 0.1], [x + dx * 0.1, -hj], [x + dx * 0.6, -hj], [x + dx, dn], pts); x += dx; }
    if (r(4) > 0.5) bz([x, h * 0.2], [x + L * 0.12, h * 0.8], [L * 0.3, h * (1 + r(8) * 0.4)], [-L * 0.04, h * 0.55], pts);
    else bz([x, h * 0.2], [x + L * 0.1, h * 0.6], [x + L * 0.22, h * 0.2], [x + L * (0.3 + r(8) * 0.15), -h * 0.9], pts);
    return pts.map(([px, py]) => [px - py * sl, py]);
  }
  function drawSignature(ctx, x0, y0, L, h, k, seed, lw, col) { const pts = sigPath(seed, L, h), m = Math.floor(pts.length * k); if (m < 2) return;
    ctx.save(); ctx.strokeStyle = col || '#1d2a5c'; ctx.lineWidth = lw; ctx.lineCap = 'round'; ctx.lineJoin = 'round'; ctx.beginPath(); for (let q = 0; q < m; q++) q ? ctx.lineTo(x0 + pts[q][0], y0 + pts[q][1]) : ctx.moveTo(x0 + pts[q][0], y0 + pts[q][1]); ctx.stroke(); ctx.restore(); }
  function pillChips(ctx, W, H, B, chips, t, a, y) {   // one chip at a time: the latest that has started
    if (!chips || !chips.length) return;
    let cur = null; for (const c of chips) if (t >= c.at) cur = c; if (!cur) return;
    pill(ctx, W, B, cur.text, W / 2, y, W * (cur.size || 0.055), { accent: cur.accent, red: cur.red, alpha: a * (cur.at <= 0 ? 1 : ease((t - cur.at) / 0.35)) });
  }
  // an isometric box (iso(u, v, z) -> [x, y]); windows on the two visible faces, lit = 0..1 warm light
  function isoBox(ctx, iso, u, v, du, dv, h, top, left, right, W, windows, lit) {
    if (h <= 0.01) return;
    const face = (pts, fill) => { ctx.beginPath(); pts.forEach(([x, y], i) => i ? ctx.lineTo(x, y) : ctx.moveTo(x, y)); ctx.closePath(); ctx.fillStyle = fill; ctx.fill(); };
    face([iso(u + du, v, 0), iso(u + du, v + dv, 0), iso(u + du, v + dv, h), iso(u + du, v, h)], right);
    face([iso(u, v + dv, 0), iso(u + du, v + dv, 0), iso(u + du, v + dv, h), iso(u, v + dv, h)], left);
    face([iso(u, v, h), iso(u + du, v, h), iso(u + du, v + dv, h), iso(u, v + dv, h)], top);
    if (!windows) return;
    const col = lit > 0 ? `rgba(255,${200 + 20 * lit | 0},120,${0.4 + 0.6 * lit})` : 'rgba(80,100,130,0.45)';
    for (let z = 0.35; z < h - 0.2; z += 0.55) for (let f = 0.2; f < 0.9; f += 0.3) {
      const pts1 = [iso(u + du, v + dv * f, z), iso(u + du, v + dv * (f + 0.14), z), iso(u + du, v + dv * (f + 0.14), z + 0.25), iso(u + du, v + dv * f, z + 0.25)];
      const pts2 = [iso(u + du * f, v + dv, z), iso(u + du * (f + 0.14), v + dv, z), iso(u + du * (f + 0.14), v + dv, z + 0.25), iso(u + du * f, v + dv, z + 0.25)];
      face(pts1, col); face(pts2, col);
    }
  }

  // ---- helpers for the Rehovot scenes (2026-12-14): a small perspective camera over a ground plane ----
  // rhCam({cx, cy, k (px per unit), tilt (0 = from above), yaw, D}) -> P(x, y, z) = [sx, sy, scale, depth]; larger depth = farther
  function rhCam(W, c) {
    const sT = Math.sin(c.tilt), cT = Math.cos(c.tilt), ct = Math.cos(c.yaw || 0), st = Math.sin(c.yaw || 0), D = c.D || W * 1.6, k = c.k;
    return (x, y, z) => { const ur = (x - (c.ox || 0)) * ct - (y - (c.oy || 0)) * st, vr = (x - (c.ox || 0)) * st + (y - (c.oy || 0)) * ct, s = D / Math.max(D * 0.1, D + vr * k * sT);
      return [c.cx + ur * k * s, c.cy - vr * k * cT * s - (z || 0) * k * s * sT, s, vr]; };
  }
  function rhPoly(ctx, pts, fill, stroke, lw) {
    ctx.beginPath(); pts.forEach((q, i) => i ? ctx.lineTo(q[0], q[1]) : ctx.moveTo(q[0], q[1])); ctx.closePath();
    if (fill) { ctx.fillStyle = fill; ctx.fill(); } if (stroke) { ctx.strokeStyle = stroke; if (lw) ctx.lineWidth = lw; ctx.stroke(); }
  }
  function rhQuad(ctx, P, x0, y0, x1, y1, z, fill, stroke, lw) { rhPoly(ctx, [P(x0, y0, z), P(x1, y0, z), P(x1, y1, z), P(x0, y1, z)], fill, stroke, lw); }
  // a box from (x0,y0) to (x1,y1), height h; faces drawn far to near; o {top, side, front, win (rgba), fh (floor height), glow}
  function rhBox(ctx, P, x0, y0, x1, y1, h, o) {
    if (h <= 0.005) return;
    const faces = [[[x0, y0], [x1, y0], o.side], [[x1, y0], [x1, y1], o.front], [[x1, y1], [x0, y1], o.side], [[x0, y1], [x0, y0], o.front]]
      .map((f) => ({ f, d: P((f[0][0] + f[1][0]) / 2, (f[0][1] + f[1][1]) / 2, 0)[3] })).sort((m, n) => n.d - m.d);
    for (const { f: [[ax, ay], [bx, by], col] } of faces) {
      rhPoly(ctx, [P(ax, ay, 0), P(bx, by, 0), P(bx, by, h), P(ax, ay, h)], col);
      if (o.win) { const fh = o.fh || 0.3, nf = Math.floor(h / fh + 1e-6), L = (u, z) => P(ax + (bx - ax) * u, ay + (by - ay) * u, z), len = Math.hypot(bx - ax, by - ay), nc = Math.max(1, Math.round(len / 0.28));
        for (let f = 0; f < nf; f++) for (let c = 0; c < nc; c++) { const u0 = (c + 0.25) / nc, u1 = (c + 0.7) / nc, z0 = f * fh + fh * 0.3, z1 = z0 + fh * 0.42;
          const lit = typeof o.win === 'function' ? o.win(f, c) : o.win; if (lit) rhPoly(ctx, [L(u0, z0), L(u1, z0), L(u1, z1), L(u0, z1)], lit); } }
    }
    rhPoly(ctx, [P(x0, y0, h), P(x1, y0, h), P(x1, y1, h), P(x0, y1, h)], o.top);
  }
  function rhTree(ctx, P, k, x, y, h, col, fruit, sway) {   // a round tree; fruit: orange dots (citrus orchard)
    const [bx, by, s] = P(x, y, 0), [tx, ty] = P(x, y, h * 0.55), r = Math.max(1.5, h * 0.42 * s * k);
    ctx.strokeStyle = '#7a5a3a'; ctx.lineWidth = Math.max(1, r * 0.22); ctx.beginPath(); ctx.moveTo(bx, by); ctx.lineTo(tx, ty); ctx.stroke();
    const sw = (sway || 0) * r * 0.08; ctx.fillStyle = col; ctx.beginPath(); ctx.arc(tx + sw, ty - r * 0.5, r, 0, Math.PI * 2); ctx.fill();
    if (fruit) { ctx.fillStyle = '#f39c12'; for (let i = 0; i < 4; i++) { const an = i * 1.7 + x * 3.1 + y; ctx.beginPath(); ctx.arc(tx + sw + Math.cos(an) * r * 0.55, ty - r * 0.5 + Math.sin(an) * r * 0.5, r * 0.16, 0, Math.PI * 2); ctx.fill(); } }
  }
  function rhPerson(ctx, x, y, h, col, t, walking, skin) {   // a simple standing / walking figure, feet at (x, y)
    const bob = walking ? Math.abs(Math.sin(t * 9)) * h * 0.03 : 0, sw = walking ? Math.sin(t * 9) * h * 0.09 : 0;
    ctx.strokeStyle = col; ctx.lineWidth = h * 0.09; ctx.lineCap = 'round';
    ctx.beginPath(); ctx.moveTo(x - h * 0.06, y - h * 0.32 - bob); ctx.lineTo(x - h * 0.06 + sw, y); ctx.moveTo(x + h * 0.06, y - h * 0.32 - bob); ctx.lineTo(x + h * 0.06 - sw, y); ctx.stroke();
    ctx.fillStyle = col; roundRect(ctx, x - h * 0.15, y - h * 0.78 - bob, h * 0.3, h * 0.5, h * 0.1); ctx.fill();
    const hx = x, hy = y - h * 0.9 - bob, hr = h * 0.12;   // the head: outlined skin with dark hair, so it reads on lit windows and pale ground too
    ctx.fillStyle = skin || '#e2a878'; ctx.beginPath(); ctx.arc(hx, hy, hr, 0, Math.PI * 2); ctx.fill();
    ctx.fillStyle = '#3a2c25'; ctx.beginPath(); ctx.arc(hx, hy, hr, Math.PI * 1.02, Math.PI * 1.98); ctx.closePath(); ctx.fill();
    ctx.strokeStyle = '#2b2b3a'; ctx.lineWidth = Math.max(1, h * 0.025); ctx.beginPath(); ctx.arc(hx, hy, hr, 0, Math.PI * 2); ctx.stroke();
  }
  function rhCheck(ctx, x, y, r, k, col) {   // a green round check mark that pops in (k 0..1)
    if (k <= 0) return; ctx.save(); ctx.translate(x, y); ctx.scale(0.6 + 0.4 * k, 0.6 + 0.4 * k); ctx.globalAlpha *= k;
    ctx.fillStyle = col || '#2e7d4f'; ctx.beginPath(); ctx.arc(0, 0, r, 0, Math.PI * 2); ctx.fill();
    ctx.strokeStyle = '#fff'; ctx.lineWidth = r * 0.24; ctx.lineCap = 'round'; ctx.lineJoin = 'round'; ctx.beginPath(); ctx.moveTo(-r * 0.45, 0); ctx.lineTo(-r * 0.1, r * 0.35); ctx.lineTo(r * 0.5, -r * 0.35); ctx.stroke(); ctx.restore();
  }
  function rhCross(ctx, x, y, r, k) { if (k <= 0) return; ctx.save(); ctx.globalAlpha *= k; ctx.strokeStyle = '#c0392b'; ctx.lineWidth = r * 0.3; ctx.lineCap = 'round';
    ctx.beginPath(); ctx.moveTo(x - r, y - r); ctx.lineTo(x + r, y + r); ctx.moveTo(x + r, y - r); ctx.lineTo(x - r, y + r); ctx.stroke(); ctx.restore(); }
  function rhCard(ctx, x, y, w, h, r, fill, shadow) { ctx.save(); ctx.shadowColor = shadow || 'rgba(34,41,68,0.2)'; ctx.shadowBlur = w * 0.06; ctx.shadowOffsetY = w * 0.015; ctx.fillStyle = fill || '#fff'; roundRect(ctx, x, y, w, h, r); ctx.fill(); ctx.restore(); }
  function rhLast(list, t) { let cur = null; for (const c of list || []) if (t >= c.at) cur = c; return cur; }
  function rhRand(i) { return Math.abs(Math.sin(i * 12.9898 + 4.1) * 43758.5453) % 1; }

  // ---- helpers for the Rova HaYam VSL (2026-12-17, 16:9): a free 3D camera, cards and boxes in perspective, the page's confetti ----
  const VSL_CONF = ['#E3A33B', '#F28C28', '#2BB3A3', '#ffffff', '#9AA3B5'];
  // camera at pos looking at target; world y grows downward. P(x, y, z) -> [sx, sy, scale, depth]
  function vLook(W, H, c) {
    const dx = c.tx - c.x, dy = c.ty - c.y, dz = c.tz - c.z, yaw = Math.atan2(dx, dz), pitch = Math.atan2(dy, Math.hypot(dx, dz));
    const f = c.f || H * 1.25, cy = Math.cos(yaw), sy = Math.sin(yaw), cp = Math.cos(pitch), sp = Math.sin(pitch), roll = c.roll || 0, cr = Math.cos(roll), sr = Math.sin(roll);
    return (x, y, z) => { const ax = x - c.x, ay = y - c.y, az = z - c.z;
      const X = ax * cy - az * sy, Z1 = ax * sy + az * cy, Y = ay * cp - Z1 * sp, Z = ay * sp + Z1 * cp, s = f / Math.max(1, Z);
      const X2 = X * cr - Y * sr, Y2 = X * sr + Y * cr;
      return [W / 2 + X2 * s, H / 2 + Y2 * s, s, Z]; };
  }
  function vKey(keys, t) {   // smooth keyframes: [[time, {a, b, ...}], ...]
    if (t <= keys[0][0]) return Object.assign({}, keys[0][1]);
    for (let i = 0; i < keys.length - 1; i++) { const [t0, a] = keys[i], [t1, b] = keys[i + 1];
      if (t <= t1) { let u = (t - t0) / Math.max(1e-6, t1 - t0); u = u * u * (3 - 2 * u); const o = {}; for (const k in a) o[k] = a[k] + ((b[k] == null ? a[k] : b[k]) - a[k]) * u; return o; } }
    return Object.assign({}, keys[keys.length - 1][1]);
  }
  function vRot(x, y, z, rx, ry, rz) {
    let c = Math.cos(rz || 0), s = Math.sin(rz || 0); [x, y] = [x * c - y * s, x * s + y * c];
    c = Math.cos(rx || 0); s = Math.sin(rx || 0); [y, z] = [y * c - z * s, y * s + z * c];
    c = Math.cos(ry || 0); s = Math.sin(ry || 0); [x, z] = [x * c + z * s, -x * s + z * c];
    return [x, y, z];
  }
  // a flat card in 3D: centre (cx, cy, cz), w×h world units, rotations; draw(ctx, w, h, back) paints it in local units (0,0 = top-left).
  // n vertical strips keep the perspective true across the width.
  function vCard(ctx, P, cx, cy, cz, w, h, rx, ry, rz, draw, n, sh) {
    // sh {color, blur, dy} (card units): a soft shadow/glow drawn on the screen behind the card. Shadows painted inside the card itself were cut at the
    // card's rectangle and showed in its corners (and the semi-transparent pixels doubled on the grid seams), so card contents draw no shadow of their own.
    const pt = (x, y) => { const r = vRot(x - w / 2, y - h / 2, 0, rx, ry, rz); return P(cx + r[0], cy + r[1], cz + r[2]); };
    const c0 = pt(0, 0), c1 = pt(w, 0), c2 = pt(0, h), c3 = pt(w, h); if (c0[3] < 20 || c1[3] < 20 || c2[3] < 20 || c3[3] < 20) return;
    const back = ((c1[0] - c0[0]) * (c2[1] - c0[1]) - (c1[1] - c0[1]) * (c2[0] - c0[0])) < 0;
    if (sh) { const sc = Math.hypot(c1[0] - c0[0], c1[1] - c0[1]) / w, oy = (sh.dy || 0) * sc, r = Math.min(w, h) * (sh.r ?? 0.3), q = [];
      for (const [x, y] of [[r, 0], [w - r, 0], [w, r], [w, h - r], [w - r, h], [r, h], [0, h - r], [0, r]]) { const v = pt(x, y); q.push([v[0], v[1] + oy]); }
      ctx.save(); ctx.filter = `blur(${Math.max(1, sh.blur * sc).toFixed(1)}px)`; rhPoly(ctx, q, sh.color || 'rgba(0,0,0,0.35)'); ctx.restore(); }
    if (!n || n <= 1) { ctx.save(); ctx.transform((c1[0] - c0[0]) / w, (c1[1] - c0[1]) / w, (c2[0] - c0[0]) / h, (c2[1] - c0[1]) / h, c0[0], c0[1]); draw(ctx, w, h, back); ctx.restore(); return; }
    // true perspective: paint the card flat into a buffer, then map it through a grid of small affine cells
    const q = vCard.q || 1.5, bw = Math.ceil(w * q), bh = Math.ceil(h * q);   // vCard.q: a lower buffer scale for very large cards
    let buf = vCard.bufs[bw + 'x' + bh]; if (!buf) { buf = document.createElement('canvas'); buf.width = bw; buf.height = bh; vCard.bufs[bw + 'x' + bh] = buf; }
    const bc = buf.getContext('2d'); bc.setTransform(1, 0, 0, 1, 0, 0); bc.clearRect(0, 0, bw, bh); bc.globalAlpha = 1; bc.setTransform(q, 0, 0, q, 0, 0); draw(bc, w, h, back);
    const nx = Math.max(2, n), ny = Math.max(2, Math.round(n * h / w) + 1), cw = w / nx, ch = h / ny;
    const G = []; for (let j = 0; j <= ny; j++) { const row = []; for (let i = 0; i <= nx; i++) row.push(pt(i * cw, j * ch)); G.push(row); }
    for (let j = 0; j < ny; j++) for (let i = 0; i < nx; i++) {
      const a = G[j][i], b = G[j][i + 1], d = G[j + 1][i], e = G[j + 1][i + 1];
      for (const tri of [[a, b, d, 0, 0, 1, 0, 0, 1], [e, d, b, 1, 1, 0, 1, 1, 0]]) {   // two triangles per cell, each mapped exactly
        const [A, Bv, C, u0, v0, u1, v1, u2, v2] = tri, x0 = (i + u0) * cw, y0 = (j + v0) * ch, x1 = (i + u1) * cw, y1 = (j + v1) * ch, x2 = (i + u2) * cw, y2 = (j + v2) * ch;
        const den = (x1 - x0) * (y2 - y0) - (x2 - x0) * (y1 - y0); if (!den) continue;
        const ma = ((Bv[0] - A[0]) * (y2 - y0) - (C[0] - A[0]) * (y1 - y0)) / den, mc = ((C[0] - A[0]) * (x1 - x0) - (Bv[0] - A[0]) * (x2 - x0)) / den;
        const mb = ((Bv[1] - A[1]) * (y2 - y0) - (C[1] - A[1]) * (y1 - y0)) / den, md = ((C[1] - A[1]) * (x1 - x0) - (Bv[1] - A[1]) * (x2 - x0)) / den;
        const cxm = (A[0] + Bv[0] + C[0]) / 3, cym = (A[1] + Bv[1] + C[1]) / 3, grow = (p) => [p[0] + (p[0] - cxm) * 0.03 + Math.sign(p[0] - cxm) * 0.6, p[1] + (p[1] - cym) * 0.03 + Math.sign(p[1] - cym) * 0.6];
        ctx.save(); const g0 = grow(A), g1 = grow(Bv), g2 = grow(C); ctx.beginPath(); ctx.moveTo(g0[0], g0[1]); ctx.lineTo(g1[0], g1[1]); ctx.lineTo(g2[0], g2[1]); ctx.closePath(); ctx.clip();
        ctx.transform(ma, mb, mc, md, A[0] - ma * x0 - mc * y0, A[1] - mb * x0 - md * y0); const lx = Math.max(0, i * cw - 3), ly = Math.max(0, j * ch - 3), lw = Math.min(w - lx, cw + 6), lh = Math.min(h - ly, ch + 6); ctx.drawImage(buf, lx * q, ly * q, lw * q, lh * q, lx, ly, lw, lh); ctx.restore();
      }
    }
  }
  vCard.bufs = {};
  // a box between two corners, faces painted far to near
  function vBox(ctx, P, x0, y0, z0, x1, y1, z1, col) {
    const F = [[[x0, y0, z0], [x1, y0, z0], [x1, y1, z0], [x0, y1, z0], col.front], [[x0, y0, z1], [x1, y0, z1], [x1, y1, z1], [x0, y1, z1], col.back || col.side],
      [[x0, y0, z0], [x0, y0, z1], [x0, y1, z1], [x0, y1, z0], col.side], [[x1, y0, z0], [x1, y0, z1], [x1, y1, z1], [x1, y1, z0], col.side],
      [[x0, y0, z0], [x1, y0, z0], [x1, y0, z1], [x0, y0, z1], col.top], [[x0, y1, z0], [x1, y1, z0], [x1, y1, z1], [x0, y1, z1], col.bottom || col.side]];
    F.map((f) => ({ f, d: P((f[0][0] + f[2][0]) / 2, (f[0][1] + f[2][1]) / 2, (f[0][2] + f[2][2]) / 2)[3] })).sort((a, b) => b.d - a.d)
      .forEach(({ f }) => rhPoly(ctx, f.slice(0, 4).map((q) => P(q[0], q[1], q[2])), f[4]));
  }
  function vGold(ctx, x0, y0, x1, y1) { const g = ctx.createLinearGradient(x0, y0, x1, y1); g.addColorStop(0, '#fbe3a4'); g.addColorStop(0.45, '#E3A33B'); g.addColorStop(1, '#b8731a'); return g; }
  function vslBg(ctx, W, H, t) {
    const g = ctx.createRadialGradient(W * 0.5, H * 0.38, H * 0.05, W * 0.5, H * 0.55, W * 0.72); g.addColorStop(0, '#323c68'); g.addColorStop(0.55, '#222944'); g.addColorStop(1, '#121729');
    ctx.fillStyle = g; ctx.fillRect(0, 0, W, H);
  }
  // one confetti piece (square, round or strip), size s, colour i
  function vConfPiece(ctx, x, y, s, col, kind, rot, flip, alpha) {
    ctx.save(); ctx.translate(x, y); ctx.rotate(rot); ctx.scale(1, 0.2 + 0.8 * Math.abs(flip)); ctx.globalAlpha *= alpha; ctx.fillStyle = col;
    if (kind === 0) ctx.fillRect(-s / 2, -s / 2, s, s); else if (kind === 1) { ctx.beginPath(); ctx.arc(0, 0, s * 0.55, 0, Math.PI * 2); ctx.fill(); } else ctx.fillRect(-s * 1.2, -s * 0.22, s * 2.4, s * 0.44);
    ctx.restore();
  }
  // falling confetti with depth (near pieces bigger, faster: parallax). o {alpha, near (only the near layer), far, drift}
  function vConfetti(ctx, W, H, t, n, seed, o) {
    o = o || {};
    for (let i = 0; i < n; i++) {
      const r = (k) => rhRand(seed + i * 7.31 + k * 1.7), z = o.near ? 0.35 + r(1) * 0.35 : o.far ? 0.9 + r(1) * 1.4 : 0.35 + r(1) * 1.6;
      const s = H * 0.013 / z * (0.7 + r(4) * 0.7), sp = H * (0.04 + r(7) * 0.06) / z, x = ((r(8) * W * 1.2 + Math.sin(t * (0.5 + r(9)) + i) * H * 0.025 / z + (o.drift || 0) * t * H * 0.08 / z) % (W * 1.2) + W * 1.2) % (W * 1.2) - W * 0.1;
      const y = ((r(10) * H * 1.3 + t * sp) % (H * 1.3)) - H * 0.15;
      vConfPiece(ctx, x, y, s, VSL_CONF[(r(2) * 5) | 0], (r(3) * 3) | 0, t * (1 + r(11) * 3) + i, Math.cos(t * (2 + r(12) * 3) + i), (o.alpha == null ? 1 : o.alpha) * (z > 1 ? 0.55 : 0.9));
    }
  }
  // a burst of confetti from (cx, cy) at time bt (seconds since the burst), thrown along dir ± spread/2; gravity pulls it down
  function vBurst(ctx, W, H, bt, n, seed, cx, cy, dir, spread, power) {
    if (bt < 0 || bt > 4.5) return;
    for (let i = 0; i < n; i++) {
      const r = (k) => rhRand(seed + i * 5.17 + k * 2.3), z = 0.4 + r(1) * 1.2, ang = dir + (r(5) - 0.5) * spread, v = H * (power || 1.3) * (0.5 + r(6) * 0.8) / Math.sqrt(z);
      const dr = 1 - Math.exp(-bt * 2.2), x = cx + Math.cos(ang) * v * dr / 2.2, y = cy + Math.sin(ang) * v * dr / 2.2 + H * 0.22 * bt * bt / z;
      vConfPiece(ctx, x, y, H * 0.016 / z * (0.7 + r(4) * 0.6), VSL_CONF[(r(2) * 5) | 0], (r(3) * 3) | 0, bt * (3 + r(11) * 6) + i, Math.cos(bt * (4 + r(12) * 5) + i), clamp((4.5 - bt) / 1.2, 0, 1));
    }
  }
  // gold sparkle star (4 points), k 0..1
  function vSpark(ctx, x, y, r, k, rot) {
    if (k <= 0) return; ctx.save(); ctx.translate(x, y); ctx.rotate(rot || 0); ctx.globalAlpha *= k; ctx.fillStyle = '#fff3c8';
    ctx.beginPath(); for (let q = 0; q < 8; q++) { const a = q * Math.PI / 4, rr = q % 2 ? r * 0.22 : r; ctx.lineTo(Math.cos(a) * rr * k, Math.sin(a) * rr * k); } ctx.closePath(); ctx.fill(); ctx.restore();
  }
  // a solid text plate in local (card) units: navy fill, gold border, text centred
  function vPlate(c, B, w, h, txt, o) {
    o = o || {}; c.save();   // its shadow is drawn by vCard (sh), outside the card
    c.fillStyle = o.fill || '#1c2240'; roundRect(c, 0, 0, w, h, h * (o.r || 0.28)); c.fill();
    c.lineWidth = Math.max(2, h * 0.04); c.strokeStyle = vGold(c, 0, 0, w, h); c.stroke();
    c.font = font(o.weight || 700, h * (o.size || 0.5), B.font); c.direction = 'rtl'; c.textAlign = 'center'; fitStr(c, txt, w * 0.88);
    c.fillStyle = o.gold === false ? (o.color || '#ffffff') : vGold(c, 0, h * 0.15, 0, h * 0.85); c.fillText(txt, w / 2, h * (o.base || 0.66)); c.restore();
  }
  // ---- helpers for the Final Sale scenes (fl*) ----
  function flBg(ctx, W, H, t, warm) {
    vslBg(ctx, W, H, t);
    if (warm) { const g = ctx.createLinearGradient(0, 0, 0, H); g.addColorStop(0, `rgba(242,140,40,${0.0})`); g.addColorStop(1, `rgba(242,140,40,${0.16 * warm})`); ctx.fillStyle = g; ctx.fillRect(0, 0, W, H); }
  }
  // a dark glossy floor at world y, grid lines fading with distance
  function flFloor(ctx, P, t, y, alpha) {
    const a = alpha == null ? 1 : alpha; if (a <= 0) return; ctx.save(); ctx.globalAlpha = a;
    rhPoly(ctx, [P(-3000, y, 900), P(3000, y, 900), P(3000, y, 4200), P(-3000, y, 4200)], 'rgba(12,16,32,0.55)');
    ctx.strokeStyle = 'rgba(227,163,59,0.16)'; ctx.lineWidth = 2;
    for (let x = -3000; x <= 3000; x += 250) { const p0 = P(x, y, 900), p1 = P(x, y, 4200); ctx.beginPath(); ctx.moveTo(p0[0], p0[1]); ctx.lineTo(p1[0], p1[1]); ctx.stroke(); }
    for (let z = 1000; z <= 4200; z += 250) { const p0 = P(-3000, y, z), p1 = P(3000, y, z); ctx.beginPath(); ctx.moveTo(p0[0], p0[1]); ctx.lineTo(p1[0], p1[1]); ctx.stroke(); }
    ctx.restore();
  }
  // the stock chart on glass (card units); prog 0..1 how much of the line is drawn, jk 0..1 the final jump
  function flChart(c, w, h, t, prog, jk) {
    c.fillStyle = 'rgba(20,26,50,0.92)'; roundRect(c, 0, 0, w, h, 30); c.fill(); c.lineWidth = 5; c.strokeStyle = 'rgba(227,163,59,0.7)'; c.stroke();
    c.strokeStyle = 'rgba(255,255,255,0.08)'; c.lineWidth = 2;
    for (let q = 1; q < 6; q++) { c.beginPath(); c.moveTo(40, h * q / 6); c.lineTo(w - 40, h * q / 6); c.stroke(); }
    for (let q = 1; q < 8; q++) { c.beginPath(); c.moveTo(w * q / 8, 40); c.lineTo(w * q / 8, h - 40); c.stroke(); }
    const N = 40, pts = []; for (let i = 0; i <= N; i++) { const u = i / N; let v = 0.25 + 0.14 * u + 0.05 * Math.sin(i * 0.55) + 0.035 * (rhRand(i + 3) - 0.5); if (i === N) v += 0.48 * jk; pts.push([60 + u * (w - 120), h - 60 - v * (h - 120)]); }
    const m = Math.max(1, Math.floor(prog * N)), fr = prog * N - m, last = m < N ? [pts[m][0] + (pts[Math.min(N, m + 1)][0] - pts[m][0]) * fr, pts[m][1] + (pts[Math.min(N, m + 1)][1] - pts[m][1]) * fr] : pts[N];
    const path = pts.slice(0, m + 1).concat([last]);
    const gf = c.createLinearGradient(0, 0, 0, h); gf.addColorStop(0, 'rgba(43,179,163,0.45)'); gf.addColorStop(1, 'rgba(43,179,163,0)');
    c.beginPath(); c.moveTo(path[0][0], h - 50); path.forEach(([x, y]) => c.lineTo(x, y)); c.lineTo(last[0], h - 50); c.closePath(); c.fillStyle = gf; c.fill();
    c.beginPath(); path.forEach(([x, y], i) => (i ? c.lineTo(x, y) : c.moveTo(x, y))); c.lineWidth = 10; c.lineJoin = 'round'; c.strokeStyle = jk > 0 ? '#E3A33B' : '#2BB3A3'; c.stroke();
    c.fillStyle = '#ffffff'; c.beginPath(); c.arc(last[0], last[1], 16 + 6 * Math.sin(t * 6), 0, Math.PI * 2); c.fill();
  }
  // the coast tile (card units, landscape): sea on the left, beach, streets and blocks, the gold zone around (0.62, 0.46)
  function flCoastTile(c, w, h, t, o) {
    o = o || {};
    const sea = c.createLinearGradient(0, 0, w * 0.3, 0); sea.addColorStop(0, '#0f4a6e'); sea.addColorStop(1, '#2a8fa8'); c.fillStyle = sea; c.fillRect(0, 0, w * 0.31, h);
    c.strokeStyle = 'rgba(255,255,255,0.35)'; c.lineWidth = 4;
    for (let q = 0; q < 7; q++) { const x = w * (0.04 + q * 0.04) + 8 * Math.sin(t * 1.2 + q); c.beginPath(); for (let y = 0; y <= h; y += 20) c.lineTo(x + 6 * Math.sin(y * 0.03 + t * 2 + q), y); c.stroke(); }
    c.fillStyle = '#e6d3a3'; c.fillRect(w * 0.3, 0, w * 0.06, h);
    c.fillStyle = '#d9d6c8'; c.fillRect(w * 0.36, 0, w * 0.64, h);
    c.fillStyle = '#c4c0b0'; for (let q = 0; q < 6; q++) c.fillRect(w * 0.36, h * (0.08 + q * 0.17), w * 0.64, 14);
    for (let q = 0; q < 5; q++) c.fillRect(w * (0.42 + q * 0.12), 0, 14, h);
    const zx = 0.53, zy = 0.36, zw = 0.18, zh = 0.2;
    for (let i = 0; i < 70; i++) { const x = 0.38 + rhRand(i) * 0.6, y = rhRand(i + 90) * 0.96; if (x > zx - 0.02 && x < zx + zw + 0.02 && y > zy - 0.03 && y < zy + zh + 0.03) continue;
      c.fillStyle = i % 4 ? '#f3efe2' : '#9aa3b5'; c.fillRect(w * x, h * y, w * 0.03, h * 0.04); }
    c.fillStyle = '#7fae6b'; c.fillRect(w * 0.8, h * 0.7, w * 0.12, h * 0.16);
    const gl = o.glow == null ? 1 : o.glow;
    if (gl > 0) { c.save(); c.globalAlpha = gl; c.fillStyle = `rgba(227,163,59,${0.22 + 0.1 * Math.sin(t * 3)})`; c.fillRect(w * zx, h * zy, w * zw, h * zh);
      c.setLineDash([24, 16]); c.lineDashOffset = -t * 40; c.lineWidth = 10; c.strokeStyle = '#E3A33B'; c.strokeRect(w * zx, h * zy, w * zw, h * zh); c.restore();
      if (!o.nobuild) { c.fillStyle = '#ffffff'; for (let i = 0; i < 6; i++) c.fillRect(w * (zx + 0.02 + (i % 3) * 0.055), h * (zy + 0.03 + Math.floor(i / 3) * 0.09), w * 0.035, h * 0.06); } }
    if (o.dusk) { c.fillStyle = `rgba(20,24,52,${0.45 * o.dusk})`; c.fillRect(0, 0, w, h); }
  }
  // the zone's buildings in 3D on the tile (floor at world y), gk 0..1 floors added
  function flZone(ctx, P, y, zc, t, gk) {
    const zx0 = 0.53 * 1700 - 850, zz0 = zc + 0.36 * 1200 - 600, list = [];
    for (let i = 0; i < 6; i++) { const col = i % 3, row = Math.floor(i / 3), x = zx0 + 34 + col * 94, z = zz0 + 36 + row * 108, n = 5 + Math.floor(rhRand(i + 21) * 5);
      const fl = 2 + Math.min(n - 2, Math.floor(clamp(gk * 1.3 - i * 0.05, 0, 1) * (n - 2) + 1e-6)); list.push({ x, z, fl }); }
    list.sort((a, b) => b.z - a.z).forEach(({ x, z, fl }) => { const hh = fl * 30;
      vBox(ctx, P, x, y - hh, z, x + 60, y, z + 64, { front: '#f3efe2', side: '#c9c2b2', top: '#ffffff' });
      for (let f = 0; f < fl; f++) { const p0 = P(x + 6, y - f * 30 - 12, z - 1), p1 = P(x + 54, y - f * 30 - 12, z - 1); ctx.strokeStyle = 'rgba(34,41,68,0.45)'; ctx.lineWidth = Math.max(1, 6 * p0[2]); ctx.beginPath(); ctx.moveTo(p0[0], p0[1]); ctx.lineTo(p1[0], p1[1]); ctx.stroke(); } });
  }
  // a map pin standing at (x, y, z)
  function flPin(ctx, P, x, y, z, s) {
    const [px, py, ps] = P(x, y, z), r = 60 * ps * (s || 1);
    ctx.save(); ctx.fillStyle = 'rgba(0,0,0,0.3)'; ctx.beginPath(); ctx.ellipse(px, py, r * 0.7, r * 0.25, 0, 0, Math.PI * 2); ctx.fill();
    ctx.fillStyle = vGold(ctx, px - r, py - r * 3, px + r, py - r); ctx.beginPath(); ctx.moveTo(px, py); ctx.bezierCurveTo(px - r * 1.1, py - r * 1.4, px - r * 1.1, py - r * 3, px, py - r * 3);
    ctx.bezierCurveTo(px + r * 1.1, py - r * 3, px + r * 1.1, py - r * 1.4, px, py); ctx.fill(); ctx.fillStyle = '#ffffff'; ctx.beginPath(); ctx.arc(px, py - r * 2.1, r * 0.38, 0, Math.PI * 2); ctx.fill(); ctx.restore();
  }
  // a ribbon banner unrolling from its centre (card units)
  function flRibbon(c, B, w, h, txt, k, t) {
    c.save(); c.beginPath(); c.rect(w / 2 - w * k / 2, 0, w * k, h); c.clip();
    c.fillStyle = '#b8731a'; c.beginPath(); c.moveTo(0, h * 0.2); c.lineTo(w * 0.1, h * 0.2); c.lineTo(w * 0.1, h); c.lineTo(0, h); c.lineTo(w * 0.04, h * 0.6); c.closePath(); c.fill();
    c.beginPath(); c.moveTo(w, h * 0.2); c.lineTo(w * 0.9, h * 0.2); c.lineTo(w * 0.9, h); c.lineTo(w, h); c.lineTo(w * 0.96, h * 0.6); c.closePath(); c.fill();
    c.fillStyle = vGold(c, 0, 0, 0, h); roundRect(c, w * 0.07, 0, w * 0.86, h * 0.84, 18); c.fill();
    c.fillStyle = 'rgba(255,255,255,0.25)'; c.fillRect(w * 0.07 + ((t * 600) % (w * 1.2)) - w * 0.1, 0, w * 0.05, h * 0.84);
    c.font = font(800, h * 0.46, B.font); c.direction = 'rtl'; c.textAlign = 'center'; fitStr(c, txt, w * 0.76); c.fillStyle = '#1C1C1A'; c.fillText(txt, w / 2, h * 0.58); c.restore();
  }
  // a blueprint sheet unrolled to uk (from the right), with a stamp at sk
  function flBlueprint(c, B, w, h, uk, t, sk, flat) {
    const vw = w * uk; c.save(); c.beginPath(); c.rect(w - vw, 0, vw, h); c.clip();
    c.fillStyle = '#1d4f8f'; c.fillRect(0, 0, w, h); c.strokeStyle = 'rgba(255,255,255,0.12)'; c.lineWidth = 2;
    for (let x = 0; x < w; x += 40) { c.beginPath(); c.moveTo(x, 0); c.lineTo(x, h); c.stroke(); } for (let y = 0; y < h; y += 40) { c.beginPath(); c.moveTo(0, y); c.lineTo(w, y); c.stroke(); }
    c.strokeStyle = 'rgba(255,255,255,0.85)'; c.lineWidth = 5; c.strokeRect(w * 0.08, h * 0.12, w * 0.84, h * 0.76);
    for (let i = 0; i < 6; i++) { const x = w * (0.14 + (i % 3) * 0.26), y = h * (0.2 + Math.floor(i / 3) * 0.34); c.strokeRect(x, y, w * 0.2, h * 0.26); c.beginPath(); c.moveTo(x, y); c.lineTo(x + w * 0.2, y + h * 0.26); c.stroke(); }
    c.setLineDash([16, 10]); c.strokeStyle = '#E3A33B'; c.lineWidth = 6; c.strokeRect(w * 0.11, h * 0.16, w * 0.78, h * 0.68); c.setLineDash([]);
    if (sk > 0) { const s = 1 + (1 - sk) * 1.5; c.save(); c.translate(w * 0.72, h * 0.72); c.rotate(-0.25); c.scale(s, flat ? -s : s); c.globalAlpha = sk;
      c.strokeStyle = '#E3A33B'; c.lineWidth = 10; c.beginPath(); c.arc(0, 0, h * 0.17, 0, Math.PI * 2); c.stroke(); c.beginPath(); c.arc(0, 0, h * 0.13, 0, Math.PI * 2); c.stroke();
      c.font = font(800, h * 0.08, B.font); c.direction = 'rtl'; c.textAlign = 'center'; c.fillStyle = '#E3A33B'; c.fillText('הופקדה', 0, h * 0.03); c.restore(); }
    c.restore();
    if (uk < 0.999) { const x = w - vw; const g = c.createLinearGradient(x - 40, 0, x + 40, 0); g.addColorStop(0, '#0f2f5a'); g.addColorStop(0.5, '#6fa0d8'); g.addColorStop(1, '#0f2f5a'); c.fillStyle = g; c.fillRect(x - 40, 0, 80, h); }
  }
  // a thick down-pointing arrow centred at the origin, size s, shifted by off (for the extruded side)
  function flArrow(ctx, s, off) {
    ctx.beginPath(); ctx.moveTo(-s * 0.28 + off, -s * 0.9 + off); ctx.lineTo(s * 0.28 + off, -s * 0.9 + off); ctx.lineTo(s * 0.28 + off, -s * 0.1 + off); ctx.lineTo(s * 0.62 + off, -s * 0.1 + off);
    ctx.lineTo(off, s * 0.6 + off); ctx.lineTo(-s * 0.62 + off, -s * 0.1 + off); ctx.lineTo(-s * 0.28 + off, -s * 0.1 + off); ctx.closePath(); ctx.fill();
  }
  // a card with thickness d (world units) behind its face: back and rim in `side`, then the face (vCard). inset keeps the rim inside rounded corners.
  function vSlab(ctx, P, cx, cy, cz, w, h, rx, ry, rz, d, side, draw, n, sh, inset) {
    const k = inset || 0, pt = (x, y, z) => { const r = vRot(x - w / 2, y - h / 2, z, rx, ry, rz); return P(cx + r[0], cy + r[1], cz + r[2]); };
    const C = [[k, k], [w - k, k], [w - k, h - k], [k, h - k]], F = C.map(([x, y]) => pt(x, y, 0)), Bk = C.map(([x, y]) => pt(x, y, d));
    if (F.some((q) => q[3] < 20) || Bk.some((q) => q[3] < 20)) return;
    rhPoly(ctx, Bk, side);
    [0, 1, 2, 3].map((i) => { const j = (i + 1) % 4, q = [F[i], F[j], Bk[j], Bk[i]]; return { q, z: (q[0][3] + q[1][3] + q[2][3] + q[3][3]) / 4 }; })
      .sort((a, b) => b.z - a.z).forEach(({ q }) => rhPoly(ctx, q, side));
    vCard(ctx, P, cx, cy, cz, w, h, rx, ry, rz, draw, n, sh);
  }
  // the coast as a large map on the ground (world y), laid out in world units: sea west of a curved shoreline, beach, a street grid with blocks and parks,
  // the gold Rova HaYam zone (x 51..357, z 1832..2072) and ground labels. 3×3 tiles of 1700×1200 around (0, 2000); static paint is cached per tile.
  const FL_ZONE = [51, 1832, 306, 240];
  function flShore(z) { return -330 + 46 * Math.sin(z * 0.0016) + 20 * Math.sin(z * 0.004 + 1); }
  function flMapPaint(c, w, h, x0, z0, B) {
    c.fillStyle = '#dcd8c9'; c.fillRect(0, 0, w, h);
    const X = (x) => x - x0, Z = (z) => z - z0;
    c.fillStyle = '#c9c4b2'; for (let gx = Math.floor((x0 + 238) / 200) * 200 - 238; gx < x0 + w; gx += 200) c.fillRect(X(gx), 0, 18, h);
    for (let gz = Math.floor(z0 / 240) * 240; gz < z0 + h; gz += 240) c.fillRect(0, Z(gz), w, 18);
    for (let gx = Math.floor((x0 + 238) / 200) * 200 - 238; gx < x0 + w; gx += 200) for (let gz = Math.floor(z0 / 240) * 240; gz < z0 + h; gz += 240) {
      const id = Math.round(gx * 0.37 + gz * 1.91), r = rhRand(id);
      if (gx + 30 < flShore(gz) + 110) continue;
      if (gx + 200 > FL_ZONE[0] - 10 && gx < FL_ZONE[0] + FL_ZONE[2] + 10 && gz + 240 > FL_ZONE[1] - 10 && gz < FL_ZONE[1] + FL_ZONE[3] + 10) continue;
      if (r > 0.9) { c.fillStyle = '#8fbf78'; c.fillRect(X(gx + 28), Z(gz + 28), 162, 200); continue; }
      for (let q = 0; q < 4; q++) { const rr = rhRand(id + q * 3.3); c.fillStyle = rr > 0.75 ? '#a9b0c0' : rr > 0.35 ? '#f4f0e4' : '#e9e2cf';
        c.fillRect(X(gx + 34 + (q % 2) * 84), Z(gz + 34 + Math.floor(q / 2) * 100), 70, 84); } }
    // sea and beach along the shoreline
    const sea = c.createLinearGradient(X(-1600), 0, X(-330), 0); sea.addColorStop(0, '#0e5a85'); sea.addColorStop(1, '#2fa3bd');
    c.beginPath(); c.moveTo(X(-4000), 0); for (let z = z0; z <= z0 + h + 40; z += 40) c.lineTo(X(flShore(z)), Z(z)); c.lineTo(X(-4000), h); c.closePath(); c.fillStyle = sea; c.fill();
    c.beginPath(); for (let z = z0; z <= z0 + h + 40; z += 40) c.lineTo(X(flShore(z)), Z(z)); for (let z = z0 + h + 40; z >= z0; z -= 40) c.lineTo(X(flShore(z) + 100), Z(z)); c.closePath(); c.fillStyle = '#ecd9a6'; c.fill();
    // ground labels (drawn mirrored on y so they read from the camera)
    const label = (txt, x, z, px, col) => { c.save(); c.translate(X(x), Z(z)); c.scale(1, -1); c.font = font(800, px, B.font); c.direction = 'rtl'; c.textAlign = 'center'; c.fillStyle = col; c.fillText(txt, 0, 0); c.restore(); };
    label('הים התיכון', -1500, 2250, 120, 'rgba(255,255,255,0.55)'); label('חדרה', 1350, 2700, 150, 'rgba(34,41,68,0.35)'); label('רחוב הנשיא', 900, 1580, 56, 'rgba(34,41,68,0.35)'); label('צמרות רובע הים', FL_ZONE[0] + FL_ZONE[2] / 2, FL_ZONE[1] - 40, 46, '#9b6416');
  }
  function flMapCanvas(x0, z0, B) {
    const C = flMapCanvas.cache || (flMapCanvas.cache = {}), key = x0 + ':' + z0; let cv = C[key];
    if (!cv) { cv = document.createElement('canvas'); cv.width = 1700; cv.height = 1200; flMapPaint(cv.getContext('2d'), 1700, 1200, x0, z0, B); C[key] = cv; }
    return cv;
  }
  function flMap(ctx, P, y, t, B, o) {
    o = o || {}; const a = o.alpha == null ? 1 : o.alpha; if (a <= 0) return; ctx.save(); ctx.globalAlpha *= a;
    vCard.q = 1;
    for (let j = 2; j >= 0; j--) for (let i = 0; i < 3; i++) {
      const x0 = -2550 + i * 1700, z0 = 200 + j * 1200; if (o.skipCenter && i === 1 && j === 1) continue;
      const cv = flMapCanvas(x0, z0, B);
      vCard(ctx, P, x0 + 850, y, z0 + 600, 1700, 1200, Math.PI / 2, 0, 0, (c, w, h) => {
        c.drawImage(cv, 0, 0, w, h);
        c.strokeStyle = 'rgba(255,255,255,0.35)'; c.lineWidth = 4; const X = (x) => x - x0, Z = (z) => z - z0;
        for (let q = 0; q < 6; q++) { c.beginPath(); for (let z = z0; z <= z0 + h; z += 30) c.lineTo(X(flShore(z) - 60 - q * 90 + 10 * Math.sin(t * 1.4 + q)), Z(z) + 8 * Math.sin(z * 0.02 + t * 2 + q)); c.stroke(); }
        const gl = o.glow == null ? 1 : o.glow;
        if (gl > 0) { c.save(); c.globalAlpha = gl; c.fillStyle = `rgba(227,163,59,${0.25 + 0.1 * Math.sin(t * 3)})`; c.fillRect(X(FL_ZONE[0]), Z(FL_ZONE[1]), FL_ZONE[2], FL_ZONE[3]);
          c.setLineDash([24, 16]); c.lineDashOffset = -t * 40; c.lineWidth = 10; c.strokeStyle = '#E3A33B'; c.strokeRect(X(FL_ZONE[0]), Z(FL_ZONE[1]), FL_ZONE[2], FL_ZONE[3]); c.restore();
          if (!o.nobuild) { c.fillStyle = '#ffffff'; for (let q = 0; q < 6; q++) c.fillRect(X(FL_ZONE[0] + 34 + (q % 3) * 94), Z(FL_ZONE[1] + 36 + Math.floor(q / 3) * 108), 60, 64); } }
        if (o.dusk) { c.fillStyle = `rgba(20,24,52,${0.4 * o.dusk})`; c.fillRect(0, 0, w, h); }
      }, i === 1 && j === 1 ? 8 : 5);
    }
    vCard.q = 0; ctx.restore();
  }
  // a rolled sheet's roll: a cylinder of radius r along world z at (x, y), z0..z1
  function flRoll(ctx, P, x, y, z0, z1, r, col) {
    const N = 10, F = []; for (let q = 0; q < N; q++) { const a0 = q / N * Math.PI * 2, a1 = (q + 1) / N * Math.PI * 2;
      const p = (a, z) => P(x + Math.cos(a) * r, y + Math.sin(a) * r, z); const quad = [p(a0, z0), p(a1, z0), p(a1, z1), p(a0, z1)]; F.push({ quad, d: P(x + Math.cos((a0 + a1) / 2) * r, y + Math.sin((a0 + a1) / 2) * r, (z0 + z1) / 2)[3], l: 0.6 + 0.4 * Math.cos((a0 + a1) / 2 + 2.2) }); }
    F.sort((a, b) => b.d - a.d).forEach((f) => rhPoly(ctx, f.quad, `rgb(${Math.round(col[0] * f.l)},${Math.round(col[1] * f.l)},${Math.round(col[2] * f.l)})`));
  }
  // ---------- STYLE KIT (docs/STYLE_KIT.md): one isometric world, word-timed, deterministic ----------
  const KP = { bg: '#E9E3CC', f1: '#DFDDB9', f2: '#E3D9B5', wet: '#F0DFB4', dry: '#FBF7E8', sea: ['#8FB0C9', '#6A92B5', '#4F78A0', '#3F658E'], road: '#CFC8B2', lot: '#DCD2B0', lotg: '#D3DAB4',
    bld: ['#FBF8EC', '#E4DDC6', '#C9C2AE'], win: ['#5B6788', '#3D4868'], amb: ['#F6C876', '#E8A33D', '#C9852A'], nav: ['#4A5684', '#2F3A62', '#222944'], tree: '#8FA07A', treeHi: '#A5B48E',
    shadow: 'rgba(34,41,68,.13)', text: '#222944', hl: '#B8741C', capBg: '#1B2036', capOn: '#F2B24F', card: '#FBFAF3' };
  const kOUT = (u) => 1 - Math.pow(1 - clamp(u, 0, 1), 3);
  const kIO = (u) => { u = clamp(u, 0, 1); return u < 0.5 ? 4 * u * u * u : 1 - Math.pow(-2 * u + 2, 3) / 2; };
  const kBACK = (u) => { if (!(u > 0)) return 0; u = Math.min(1, u); const c = 1.3; return 1 + (c + 1) * Math.pow(u - 1, 3) + c * Math.pow(u - 1, 2); };
  const kWin = (t, a, b) => clamp((t - a) / 0.25, 0, 1) * (1 - clamp((t - b) / 0.2, 0, 1));
  const kLerp = (a, b, u) => a + (b - a) * u;
  // camera keys [at, dur, wx, wy, sx, sy, scale] (sx, sy, scale in 1080-wide units)
  function kCam(cams, t) {
    let cur = cams[0].slice(2);
    for (let i = 1; i < cams.length; i++) { const k = cams[i]; if (t <= k[0]) break; const u = kIO((t - k[0]) / k[1]); cur = cur.map((v, j) => kLerp(v, k[j + 2], u)); }
    return cur;
  }
  function kProj(C, s0) {
    const [wx, wy, sx, sy, sc] = C, k = sc * s0;
    return (x, y, z = 0) => [sx * s0 + ((x - wx) - (y - wy)) * 0.866 * k, sy * s0 + ((x - wx) + (y - wy)) * 0.5 * k - z * k];
  }
  function kPoly(ctx, P, pts, fill) {
    ctx.beginPath(); pts.forEach((p, i) => { const q = P(p[0], p[1], p[2] || 0); i ? ctx.lineTo(q[0], q[1]) : ctx.moveTo(q[0], q[1]); }); ctx.closePath();
    ctx.fillStyle = fill; ctx.fill();
  }
  function kShadow(ctx, P, x, y, w, d, h) {
    const ox = h * 0.5, oy = -h * 0.28;
    kPoly(ctx, P, [[x, y], [x + w, y], [x + w + ox, y + oy], [x + w + ox, y + d + oy], [x + ox, y + d + oy], [x, y + d]], KP.shadow);
  }
  // a box with three shaded faces; cols [top, left, right]; win: draw windows (floor height fh)
  function kBlock(ctx, P, x, y, w, d, z0, z1, cols, win, fh) {
    kPoly(ctx, P, [[x, y + d, z0], [x + w, y + d, z0], [x + w, y + d, z1], [x, y + d, z1]], cols[1]);
    kPoly(ctx, P, [[x + w, y, z0], [x + w, y + d, z0], [x + w, y + d, z1], [x + w, y, z1]], cols[2]);
    kPoly(ctx, P, [[x, y, z1], [x + w, y, z1], [x + w, y + d, z1], [x, y + d, z1]], cols[0]);
    if (!win) return;
    fh = fh || 0.56;
    for (let z = z0; z < z1 - fh * 0.5; z += fh) {
      const a = z + fh * 0.28, b = z + fh * 0.78;
      for (let i = 0; i < 3; i++) {
        const u0 = (i + 0.25) / 3, u1 = (i + 0.75) / 3;
        kPoly(ctx, P, [[x + w * u0, y + d, a], [x + w * u1, y + d, a], [x + w * u1, y + d, b], [x + w * u0, y + d, b]], KP.win[0]);
        kPoly(ctx, P, [[x + w, y + d * u0, a], [x + w, y + d * u1, a], [x + w, y + d * u1, b], [x + w, y + d * u0, b]], KP.win[1]);
      }
    }
  }
  // a hotel-brochure page for the leads desk (drawn in code, cached): a sea picture and the project name
  function kBrochure(i, fam) {
    const C = kBrochure.cache || (kBrochure.cache = {}), key = i + '|' + fam; if (C[key]) return C[key];
    const cv = document.createElement('canvas'); cv.width = 800; cv.height = 580; const c = cv.getContext('2d');
    c.fillStyle = '#FFFFFF'; c.fillRect(0, 0, 800, 580);
    // picture (left half): sky, sun, sea bands, sand, an umbrella or towers
    const px = 36, py = 36, pw = 380, ph = 508; c.save(); c.beginPath(); c.roundRect(px, py, pw, ph, 22); c.clip();
    const sky = c.createLinearGradient(0, py, 0, py + ph * 0.5); sky.addColorStop(0, i === 2 ? '#F6C876' : '#BFD6E6'); sky.addColorStop(1, i === 2 ? '#FBE3B4' : '#EAF2F6');
    c.fillStyle = sky; c.fillRect(px, py, pw, ph);
    c.fillStyle = i === 2 ? '#E8A33D' : '#F6C876'; c.beginPath(); c.arc(px + pw * (i === 2 ? 0.5 : 0.72), py + ph * (i === 2 ? 0.46 : 0.2), i === 2 ? 58 : 40, 0, Math.PI * 2); c.fill();
    const sea = ['#8FB0C9', '#6A92B5', '#4F78A0', '#3F658E'], hz = py + ph * 0.46;
    sea.forEach((col, k) => { c.fillStyle = col; c.fillRect(px, hz + k * 38, pw, 40); });
    c.fillStyle = '#FBF7E8'; c.beginPath(); c.moveTo(px, py + ph * 0.84); c.quadraticCurveTo(px + pw * 0.5, py + ph * 0.7, px + pw, py + ph * 0.76); c.lineTo(px + pw, py + ph); c.lineTo(px, py + ph); c.fill();
    if (i === 1) { [[0.18, 150], [0.42, 210], [0.66, 170]].forEach(([u, h]) => { c.fillStyle = '#FBF8EC'; c.fillRect(px + pw * u, py + ph * 0.84 - h, 70, h); c.fillStyle = '#5B6788'; for (let r = 0; r < h / 30 - 1; r++) for (let q = 0; q < 3; q++) c.fillRect(px + pw * u + 10 + q * 20, py + ph * 0.84 - h + 14 + r * 30, 10, 14); c.fillStyle = '#F6C876'; c.fillRect(px + pw * u, py + ph * 0.84 - h, 70, 22); }); }
    else { const ux = px + pw * (i === 2 ? 0.25 : 0.3), uy = py + ph * 0.8; c.strokeStyle = '#222944'; c.lineWidth = 6; c.beginPath(); c.moveTo(ux, uy); c.lineTo(ux + 10, uy - 130); c.stroke();
      c.fillStyle = '#E8A33D'; c.beginPath(); c.moveTo(ux - 80, uy - 110); c.quadraticCurveTo(ux + 10, uy - 200, ux + 100, uy - 130); c.closePath(); c.fill();
      c.fillStyle = '#FFFFFF'; c.beginPath(); c.moveTo(ux - 30, uy - 120); c.quadraticCurveTo(ux + 10, uy - 190, ux + 40, uy - 125); c.closePath(); c.fill(); }
    c.restore();
    // text (right half, RTL)
    const T = [['רובע הים', 'חדרה · מול הים'], ['צמרות רובע הים', 'התוכנית החדשה'], ['רובע הים', 'כל המידע במקום אחד']][i];
    const fit = (txt, w, px, max) => { c.font = font(w, px, fam); const m = c.measureText(txt).width; if (m > max) c.font = font(w, Math.floor(px * max / m), fam); };
    c.direction = 'rtl'; c.textAlign = 'right'; c.fillStyle = '#222944'; fit(T[0], 800, 72, 300); c.fillText(T[0], 760, 130);
    c.fillStyle = '#B8741C'; fit(T[1], 700, 38, 300); c.fillText(T[1], 760, 190);
    c.fillStyle = '#E4DDC6'; [250, 296, 342, 388].forEach((y, k) => c.fillRect(448 + (k % 2) * 40, y, 320 - (k % 2) * 40, 18));
    c.fillStyle = '#E8A33D'; c.beginPath(); c.roundRect(560, 450, 208, 64, 32); c.fill(); c.fillStyle = '#FFFFFF'; c.font = font(700, 30, fam); c.textAlign = 'center'; c.fillText('צמרות', 664, 494);
    return (C[key] = cv);
  }
  function kTree(ctx, P, x, y, r, s0, sc) {
    const q = P(x, y, 0), R = r * sc * s0;
    ctx.fillStyle = KP.shadow; ctx.beginPath(); ctx.ellipse(q[0] + R * 0.5, q[1] - R * 0.05, R * 1.0, R * 0.45, 0, 0, Math.PI * 2); ctx.fill();
    ctx.fillStyle = KP.tree; ctx.beginPath(); ctx.arc(q[0], q[1] - R * 0.9, R, 0, Math.PI * 2); ctx.fill();
    ctx.fillStyle = KP.treeHi; ctx.beginPath(); ctx.arc(q[0] - R * 0.3, q[1] - R * 1.2, R * 0.45, 0, Math.PI * 2); ctx.fill();
  }
  // a stack of coins at world (x, y): n visible coins (k = 0..1 grows the stack coin by coin)
  function kCoins(ctx, P, x, y, n, sc, s0) {
    const q = P(x, y, 0), rx = 0.42 * sc * s0, ry = rx * 0.5, th = 0.13 * sc * s0;
    ctx.fillStyle = KP.shadow; ctx.beginPath(); ctx.ellipse(q[0] + rx * 0.4, q[1], rx * 1.15, ry * 1.1, 0, 0, Math.PI * 2); ctx.fill();
    for (let i = 0; i < n; i++) {
      const cy = q[1] - i * th;
      const g = ctx.createLinearGradient(q[0] - rx, 0, q[0] + rx, 0); g.addColorStop(0, KP.amb[2]); g.addColorStop(0.45, KP.amb[0]); g.addColorStop(1, KP.amb[1]);
      ctx.fillStyle = g; ctx.beginPath(); ctx.ellipse(q[0], cy, rx, ry, 0, 0, Math.PI); ctx.lineTo(q[0] - rx, cy - th); ctx.ellipse(q[0], cy - th, rx, ry, 0, Math.PI, 0, true); ctx.closePath(); ctx.fill();
      ctx.fillStyle = KP.amb[0]; ctx.beginPath(); ctx.ellipse(q[0], cy - th, rx, ry, 0, 0, Math.PI * 2); ctx.fill();
      ctx.strokeStyle = KP.amb[2]; ctx.lineWidth = Math.max(1, rx * 0.06); ctx.beginPath(); ctx.ellipse(q[0], cy - th, rx * 0.72, ry * 0.72, 0, 0, Math.PI * 2); ctx.stroke();
      if (i === n - 1) { ctx.fillStyle = KP.amb[2]; ctx.font = `600 ${Math.round(ry * 1.1)}px Arial`; ctx.textAlign = 'center'; ctx.fillText('₪', q[0], cy - th + ry * 0.4); }
    }
  }
  // pin: pill with a tail pointing down at (x, y) screen; amber = ours, navy = the other side
  function kPin(ctx, s0, fam, x, y, text, amber, a) {
    if (a <= 0.01) return;
    const sc = 0.8 + 0.2 * kOUT(a);
    ctx.save(); ctx.globalAlpha = clamp(a, 0, 1); ctx.translate(x, y); ctx.scale(sc, sc);
    ctx.font = font(440, 36 * s0, fam); ctx.direction = 'rtl'; ctx.textAlign = 'center';
    const tw = ctx.measureText(text).width, ph = 66 * s0, pw = tw + 52 * s0, tl = 16 * s0;
    ctx.shadowColor = 'rgba(16,21,42,.2)'; ctx.shadowBlur = 24 * s0; ctx.shadowOffsetY = 10 * s0;
    ctx.fillStyle = amber ? KP.amb[1] : KP.nav[2];
    roundRect(ctx, -pw / 2, -ph - tl, pw, ph, ph / 2); ctx.fill();
    ctx.beginPath(); ctx.moveTo(-tl, -tl - 1); ctx.lineTo(tl, -tl - 1); ctx.lineTo(0, 0); ctx.closePath(); ctx.fill();
    ctx.shadowColor = 'transparent';
    ctx.fillStyle = amber ? KP.nav[2] : '#FBF8EC'; ctx.fillText(text, 0, -tl - ph * 0.3);
    ctx.restore();
  }
  // a UI card (screen space): bg #FBFAF3, radius 36, deep soft shadow
  function kCard(ctx, s0, x, y, w, h, a) {
    ctx.save(); ctx.globalAlpha = a; ctx.shadowColor = 'rgba(16,21,42,.22)'; ctx.shadowBlur = 70 * s0; ctx.shadowOffsetY = 30 * s0;
    ctx.fillStyle = KP.card; roundRect(ctx, x, y, w, h, 36 * s0); ctx.fill(); ctx.restore();
  }
  function kCheck(ctx, s0, cx, cy, r, a, ring) {
    if (a <= 0.01) return;
    const sc = 1.5 - 0.5 * kOUT(a);
    ctx.save(); ctx.globalAlpha = clamp(a, 0, 1); ctx.translate(cx, cy); ctx.scale(sc, sc);
    if (ring) { ctx.fillStyle = 'rgba(232,163,61,.3)'; ctx.beginPath(); ctx.arc(0, 0, r * 1.25, 0, Math.PI * 2); ctx.fill(); }
    ctx.fillStyle = KP.amb[1]; ctx.beginPath(); ctx.arc(0, 0, r, 0, Math.PI * 2); ctx.fill();
    ctx.strokeStyle = KP.nav[2]; ctx.lineWidth = r * 0.2; ctx.lineCap = 'round'; ctx.lineJoin = 'round';
    ctx.beginPath(); ctx.moveTo(-r * 0.42, r * 0.02); ctx.lineTo(-r * 0.1, r * 0.34); ctx.lineTo(r * 0.45, -r * 0.3); ctx.stroke();
    ctx.restore();
  }
  // headline: 2 lines (first navy, last amber), mask slide-up in, fade out
  function kHead(ctx, s0, fam, h, t) {
    if (t < h.at || t > h.end + 0.25) return;
    const out = 1 - clamp((t - h.end) / 0.22, 0, 1);
    const lines = [h.l1, h.l2].filter(Boolean), fs = 88 * s0, lh = fs * 1.1, right = (1080 - 64) * s0, top = 262 * s0;
    ctx.save(); ctx.globalAlpha = out; ctx.font = font(440, fs, fam); ctx.direction = 'rtl'; ctx.textAlign = 'right';
    lines.forEach((l, i) => {
      const st = i === 1 && h.at2 != null ? h.at2 : h.at + i * 0.1; if (t < st) return; const u = kOUT((t - st) / 0.5), y0 = top + i * lh;
      ctx.save(); ctx.beginPath(); ctx.rect(0, y0 - lh * 0.08, 1080 * s0, lh * 1.06); ctx.clip();
      ctx.fillStyle = i === lines.length - 1 ? KP.hl : KP.text;
      ctx.fillText(l, right, y0 + fs * 0.92 + (1 - u) * lh * 1.3); ctx.restore();
    });
    ctx.restore();
  }
  // karaoke captions: a navy pill, the spoken word amber with a small bounce
  function kCaps(ctx, s0, fam, caps, t) {
    const c = caps.find((c) => t >= c.a && t < c.b);   // c.a / c.b: shown from 0.1 s before the first word to the next group
    if (!c) return;
    const pop = kBACK((t - c.a) / 0.3), sc = 0.6 + 0.4 * pop;
    const fs = 54 * s0; ctx.save(); ctx.font = font(400, fs, fam); ctx.direction = 'rtl'; ctx.textAlign = 'right';
    const sp = ctx.measureText(' ').width + 14 * s0, ws = c.words.map((w) => ctx.measureText(w.w).width);
    const tw = ws.reduce((a, b) => a + b, 0) + sp * (ws.length - 1), pw = tw + 68 * s0, ph = fs + 32 * s0;
    const cx = 540 * s0, top = 1494 * s0;
    ctx.translate(cx, top + ph / 2); ctx.scale(sc, sc); ctx.translate(-cx, -(top + ph / 2));
    ctx.globalAlpha = clamp(pop * 1.4, 0, 1);
    ctx.fillStyle = KP.capBg; roundRect(ctx, cx - pw / 2, top, pw, ph, 20 * s0); ctx.fill();
    let x = cx + tw / 2;
    c.words.forEach((w, i) => {
      const on = t >= w.s - 0.05 && t < w.e + 0.05, k = on ? 1 + 0.14 * Math.sin(Math.PI * clamp((t - w.s) / 0.3, 0, 1)) : 1;
      ctx.save(); ctx.translate(x - ws[i] / 2, top + 12 * s0 + fs * 0.82); ctx.scale(k, k); ctx.textAlign = 'center';
      ctx.fillStyle = on || t >= w.e ? (on ? KP.capOn : '#ffffff') : 'rgba(255,255,255,.88)'; ctx.fillText(w.w, 0, 0); ctx.restore();
      x -= ws[i] + sp;
    });
    ctx.restore();
  }
  // the style kit's floating video card: white frame (radius ~44 at 900 px), inset photo, double shadow, gentle float,
  // name tag with four amber equalizer bars, optional "שידור חי" tag (c.live). c.size / c.pos as in drawPip; c.big (fullscreen_ok clips only) is wider.
  function drawPipKit(ctx, c, t, media, W, H, B, v, nw, nh) {
    const s0 = W / 1080, k = c.start <= 0 ? 1 : kBACK((t - c.start) / 0.5), out = clamp((c.end - t) / 0.25, 0, 1), a = Math.min(clamp((t - c.start) / 0.25, 0, 1) || (c.start <= 0 ? 1 : 0), out);
    if (a <= 0.01) return;
    const sq = c.shape === 'square', w = W * (c.size || 0.36), h = sq ? w : w * 1.22;
    const x = W * (c.pos ? c.pos[0] : 0.06) + Math.cos(t * 0.8) * 3 * s0, y = H * (c.pos ? c.pos[1] : 0.16) + Math.sin(t * 1.15) * 5 * s0;
    const r = w * 0.11, inset = Math.max(5, w * 0.017), sc = 0.85 + 0.15 * k;
    ctx.save(); ctx.globalAlpha = a; ctx.translate(x + w / 2, y + h / 2); ctx.scale(sc, sc); ctx.translate(-(x + w / 2), -(y + h / 2));
    ctx.shadowColor = 'rgba(16,21,42,.34)'; ctx.shadowBlur = 100 * s0 * (w / (900 * s0)) + 30 * s0; ctx.shadowOffsetY = 50 * s0 * (w / (900 * s0)) + 10 * s0;
    ctx.fillStyle = '#FFFFFF'; roundRect(ctx, x, y, w, h, r); ctx.fill();
    ctx.shadowColor = 'rgba(16,21,42,.2)'; ctx.shadowBlur = 30 * s0; ctx.shadowOffsetY = 14 * s0; roundRect(ctx, x, y, w, h, r); ctx.fill(); ctx.shadowColor = 'transparent';
    const ix = x + inset, iy = y + inset, iw = w - inset * 2, ih = h - inset * 2;
    ctx.save(); roundRect(ctx, ix, iy, iw, ih, r - inset); ctx.clip();
    ctx.filter = 'contrast(1.04) brightness(1.02)';
    const z = c.zoom ? c.zoom.from + (c.zoom.to - c.zoom.from) * kIO((t - c.start) / Math.max(0.5, c.end - c.start)) : 1.3;
    const s = Math.max(iw / nw, ih / nh) * z, dw = nw * s, dh = nh * s;
    const dy = clamp(iy + ih * 0.42 - dh * (c.fy || 0.31), iy + ih - dh, iy);
    ctx.drawImage(v, ix + (iw - dw) / 2, dy, dw, dh); ctx.filter = 'none';
    ctx.restore();
    const fam = B.font;
    if (c.label) {
      ctx.font = font(300, Math.max(22 * s0, w * 0.075), fam); ctx.direction = 'rtl'; ctx.textAlign = 'right';
      const tw = ctx.measureText(c.label).width, ph = Math.max(40 * s0, w * 0.13), eqw = ph * 0.6, pw = tw + eqw + ph * 0.9;
      const lx = x + w - inset - w * 0.04 - pw, ly = y + h - inset - w * 0.04 - ph;
      ctx.fillStyle = 'rgba(16,21,42,.78)'; roundRect(ctx, lx, ly, pw, ph, ph / 2); ctx.fill();
      ctx.fillStyle = '#FFFFFF'; ctx.fillText(c.label, lx + pw - ph * 0.4, ly + ph * 0.68);
      ctx.fillStyle = KP.amb[1];
      for (let i = 0; i < 4; i++) { const bh = (6 + 18 * Math.abs(Math.sin(t * (6 + i * 1.7) + i * 1.3))) * (ph / (66 * s0)) * s0 * 1.2, bw = eqw / 7; roundRect(ctx, lx + ph * 0.35 + i * bw * 1.8, ly + ph / 2 - bh / 2, bw, bh, bw / 2); ctx.fill(); }
    }
    if (c.live) {
      ctx.font = font(440, Math.max(22 * s0, w * 0.07), fam); ctx.direction = 'rtl'; ctx.textAlign = 'right';
      const txt = 'שידור חי', tw = ctx.measureText(txt).width, ph = Math.max(40 * s0, w * 0.12), pw = tw + ph * 1.3;
      const lx = x + w - inset - w * 0.04 - pw, ly = y + inset + w * 0.04;
      ctx.fillStyle = KP.amb[1]; roundRect(ctx, lx, ly, pw, ph, ph / 2); ctx.fill();
      ctx.fillStyle = KP.nav[2]; ctx.fillText(txt, lx + pw - ph * 0.4, ly + ph * 0.7);
      ctx.globalAlpha = a * (0.35 + 0.65 * (Math.sin(t * 6) > 0 ? 1 : 0)); ctx.beginPath(); ctx.arc(lx + ph * 0.45, ly + ph / 2, ph * 0.17, 0, Math.PI * 2); ctx.fill();
    }
    ctx.restore();
  }
  function vSlerp(a, b, u) { return a + (b - a) * u; }
  function vslDaysLeft(pr) {   // days left until props.end (ISO), or props.days when given
    if (pr.days != null) return pr.days; if (!pr.end) return null;
    const ms = Date.parse(pr.end) - Date.now(); return isFinite(ms) ? Math.max(0, Math.floor(ms / 86400000)) : null;
  }
  // the real landing page in a 3D browser window (shared by vslrealpage / vslrealpage2). Page px: the first screenshot (props.src) is 1440 wide,
  // its height is props.h1 (default 3300); props.src2 continues below it (a later section of the same page).
  function vslPage(ctx, g, p, W, H, B) {
    const pr = g.props || {}, t = p.inT, CW = 1600, CH = 1000, BAR = 70, sc = CW / 1440, h1 = pr.h1 || 3300, VH = (CH - BAR) / sc;
    const i1 = graphicImages.get(pr.src), i2 = pr.src2 ? graphicImages.get(pr.src2) : null;
    vslBg(ctx, W, H, t); vConfetti(ctx, W, H, t, 24, 51, { far: true, alpha: 0.5 });
    const sk = pr.scroll || [[0, { s: 0 }]], S = (tt) => vKey(sk, tt).s, s = S(t), speed = Math.abs(S(t + 0.03) - S(t - 0.03)) / 0.06;
    const cm = vKey(pr.cam || [[0, { d: 1600, yaw: -0.3, el: 0.12, lx: 800, ly: 500 }]], t), ry = pr.ry ?? 0.1, CZ = 1400;
    const tw = vRot(cm.lx - CW / 2, cm.ly - CH / 2, 0, 0, ry, 0), tx = tw[0], ty = tw[1], tz = CZ + tw[2];
    const P = vLook(W, H, { x: tx - Math.sin(cm.yaw) * Math.cos(cm.el) * cm.d, y: ty - Math.sin(cm.el) * cm.d, z: tz - Math.cos(cm.yaw) * Math.cos(cm.el) * cm.d, tx, ty, tz, roll: 0.015 * Math.sin(t * 0.7) });
    // soft shadow under the window
    { const q = [P(-CW * 0.48, CH * 0.56, CZ), P(CW * 0.48, CH * 0.56, CZ), P(CW * 0.48, CH * 0.62, CZ + 120), P(-CW * 0.48, CH * 0.62, CZ + 120)]; ctx.save(); ctx.filter = 'blur(18px)'; rhPoly(ctx, q, 'rgba(0,0,0,0.35)'); ctx.restore(); }
    const lp = (px, py) => [px * sc, BAR + (py - s) * sc];   // page px -> card local
    vCard(ctx, P, 0, 0, CZ, CW, CH, 0, ry, 0, (c, w, h) => {
      c.fillStyle = '#11152a'; roundRect(c, -6, -6, w + 12, h + 12, 26); c.fill();
      c.fillStyle = '#2a2f3d'; roundRect(c, 0, 0, w, BAR + 20, 20); c.fill();
      ['#ff5f57', '#febc2e', '#28c840'].forEach((col, q) => { c.fillStyle = col; c.beginPath(); c.arc(34 + q * 30, BAR / 2, 9, 0, Math.PI * 2); c.fill(); });
      c.fillStyle = '#3b4152'; roundRect(c, w * 0.22, 15, w * 0.56, BAR - 30, (BAR - 30) / 2); c.fill();
      c.fillStyle = '#d7dbe4'; c.font = font(500, 22, B.font); c.direction = 'ltr'; c.textAlign = 'center'; c.fillText((pr.url_text || 'zamarotnadlan.co.il/final-sale/hadera'), w / 2, BAR / 2 + 8);
      c.save(); c.beginPath(); c.rect(0, BAR, w, h - BAR); c.clip(); c.fillStyle = '#f4f5f8'; c.fillRect(0, BAR, w, h - BAR);
      const blit = (off, al) => { c.globalAlpha = al;
        if (i1 && i1.naturalWidth) { const y0 = clamp(s + off - 20, 0, h1), y1 = clamp(s + off + VH + 20, 0, h1); if (y1 > y0) c.drawImage(i1, 0, y0 * i1.naturalHeight / h1, i1.naturalWidth, (y1 - y0) * i1.naturalHeight / h1, 0, BAR + (y0 - s - off) * sc, w, (y1 - y0) * sc); }
        if (i2 && i2.naturalWidth) { const h2 = i2.naturalHeight * 1440 / i2.naturalWidth, y0 = clamp(s + off - 20 - h1, 0, h2), y1 = clamp(s + off + VH + 20 - h1, 0, h2); if (y1 > y0) c.drawImage(i2, 0, y0 * i2.naturalWidth / 1440, i2.naturalWidth, (y1 - y0) * i2.naturalWidth / 1440, 0, BAR + (h1 + y0 - s - off) * sc, w, (y1 - y0) * sc); } };
      blit(0, 1); if (speed > 900) { const o = Math.min(120, speed * 0.02); blit(o, 0.3); blit(-o, 0.3); } c.globalAlpha = 1;
      // props.thumb: the cover frame of this very video, inside the page's (still empty) video player; thumb_rect [x, y, w, h] in page px
      const it = pr.thumb ? graphicImages.get(pr.thumb) : null, tr = pr.thumb_rect || [288, 586, 860, 484];
      if (it && it.naturalWidth) { const [x0, y0] = lp(tr[0], tr[1]), tw2 = tr[2] * sc, th2 = tr[3] * sc; if (y0 < h && y0 + th2 > BAR) {
        c.save(); c.beginPath(); c.roundRect(x0, y0, tw2, th2, 24 * sc); c.clip(); c.drawImage(it, x0, y0, tw2, th2); c.restore(); } }
      for (const hl of pr.highlights || []) { const k = ease((t - hl.at) / 0.4) * (1 - ease((t - (hl.until ?? 99)) / 0.3)); if (k <= 0) continue;
        const [x0, y0] = lp(hl.rect[0], hl.rect[1]), pw = hl.rect[2] * sc, ph = hl.rect[3] * sc, gl = 0.5 + 0.5 * Math.sin(t * 5);
        c.save(); c.globalAlpha = k; c.fillStyle = `rgba(0,0,0,${0.28 * k})`; c.beginPath(); c.rect(0, BAR, w, h - BAR); c.roundRect(x0, y0, pw, ph, 24); c.fill('evenodd');
        c.shadowColor = 'rgba(255,200,90,0.95)'; c.shadowBlur = 30 + 20 * gl; c.strokeStyle = vGold(c, x0, y0, x0 + pw, y0 + ph); c.lineWidth = 10; roundRect(c, x0 - 8, y0 - 8, pw + 16, ph + 16, 28); c.stroke(); c.restore(); }
      const ar = pr.arrow; if (ar) { const k = ease((t - ar.at) / 0.35) * (1 - ease((t - (ar.until ?? 99)) / 0.3)); if (k > 0) { const [x, y] = lp(ar.x, ar.y), b = Math.abs(Math.sin(t * 6)) * 26;
        c.save(); c.globalAlpha = k; c.shadowColor = 'rgba(0,0,0,0.4)'; c.shadowBlur = 16; c.fillStyle = vGold(c, x - 50, y - 160, x + 50, y); c.beginPath();
        c.moveTo(x, y - b); c.lineTo(x + 56, y - 64 - b); c.lineTo(x + 22, y - 64 - b); c.lineTo(x + 22, y - 170 - b); c.lineTo(x - 22, y - 170 - b); c.lineTo(x - 22, y - 64 - b); c.lineTo(x - 56, y - 64 - b); c.closePath(); c.fill(); c.restore(); } }
      c.restore();
    }, 12);
    vConfetti(ctx, W, H, t, 9, 57, { near: true, alpha: 0.8 });
    const chip = rhLast(pr.chips, t); if (chip && chip.text) pill(ctx, W, B, chip.text, W / 2, H * 0.9, H * 0.054, { accent: chip.accent, alpha: ease((t - chip.at) / 0.3), maxW: W * 0.6 });
    const L = pr.list; if (L && t >= L.at) { const k = ease((t - L.at) / 0.4), n = L.items.length, rh = H * 0.075, pw = W * 0.34, ph = rh * n + H * 0.05, x = W * 0.97 - pw, y = H * 0.93 - ph + (1 - k) * H * 0.05;
      ctx.save(); ctx.globalAlpha = k; ctx.shadowColor = 'rgba(0,0,0,0.4)'; ctx.shadowBlur = 24; ctx.fillStyle = 'rgba(28,32,52,0.96)'; roundRect(ctx, x, y, pw, ph, H * 0.03); ctx.fill(); ctx.shadowColor = 'transparent';
      ctx.strokeStyle = vGold(ctx, x, y, x + pw, y + ph); ctx.lineWidth = 3; ctx.stroke();
      L.items.forEach((it, q) => { const ik = ease((t - it.at) / 0.35); if (ik <= 0) return; const cy = y + H * 0.025 + rh * (q + 0.5);
        ctx.globalAlpha = k * ik; ctx.fillStyle = '#ffffff'; ctx.font = font(600, H * 0.042, B.font); ctx.direction = 'rtl'; ctx.textAlign = 'right'; fitStr(ctx, it.text, pw - H * 0.14); ctx.fillText(it.text, x + pw - H * 0.1, cy + H * 0.015);
        ctx.globalAlpha = k; rhCheck(ctx, x + pw - H * 0.05, cy, H * 0.024, ik); });
      ctx.restore(); }
  }

  const TEMPLATES = {
    title(ctx, g, p, W, H, B) {
      const a = ease(p.inT / 0.6), out = ease(p.outT / 0.4);
      const alpha = a * (1 - out);
      shade(ctx, W, H, 0.45, 0.9 * alpha);
      ctx.globalAlpha = alpha;
      ctx.fillStyle = '#ffffff'; ctx.textAlign = 'right'; ctx.direction = 'rtl';
      const x = W - W * 0.08, base = H * 0.78 + (1 - a) * 16;
      const big = W * 0.085, small = W * 0.05;
      ctx.font = font(440, big, B.font);
      const lines = wrapLines(ctx, g.props.bold || '', W * 0.84).slice(0, 2);
      let y = base - (lines.length - 1) * big * 1.12;
      if (g.props.light) { ctx.font = font(200, small, B.font); ctx.fillText(g.props.light, x, y - big * 1.05); }
      ctx.font = font(440, big, B.font);
      for (const l of lines) { ctx.fillText(l, x, y); y += big * 1.12; }
      ctx.globalAlpha = 1;
    },
    stat(ctx, g, p, W, H, B) {
      const a = ease(p.inT / 0.5), out = ease(p.outT / 0.4);
      const alpha = a * (1 - out);
      ctx.globalAlpha = alpha;
      const boxW = W * 0.78, boxH = W * 0.46, x = (W - boxW) / 2, y = H * 0.32;
      ctx.fillStyle = B.navy; roundRect(ctx, x, y, boxW, boxH, W * 0.04); ctx.fill();
      const raw = String(g.props.value || '');
      const num = parseFloat(raw.replace(/[^\d.]/g, ''));
      const count = ease(p.inT / 1.2);
      let shown = raw;
      if (!isNaN(num)) {
        const cur = num * count;
        const digits = (raw.split('.')[1] || '').replace(/\D/g, '').length;
        const fmt = cur.toLocaleString('en-US', { minimumFractionDigits: digits, maximumFractionDigits: digits });
        shown = raw.replace(/[\d.,]+/, fmt);
      }
      ctx.fillStyle = '#ffffff'; ctx.textAlign = 'center'; ctx.direction = 'rtl';
      ctx.font = font(440, W * 0.15, B.font); ctx.fillText(shown, W / 2, y + boxH * 0.55);
      ctx.font = font(200, W * 0.045, B.font); ctx.fillStyle = '#c3c8d6';
      const lines = wrapLines(ctx, g.props.label || '', boxW * 0.86).slice(0, 2);
      lines.forEach((l, i) => ctx.fillText(l, W / 2, y + boxH * 0.78 + i * W * 0.055));
      ctx.globalAlpha = 1;
    },
    bullets(ctx, g, p, W, H, B) {
      const items = (g.props.items || []).slice(0, 4);
      const out = ease(p.outT / 0.4);
      shade(ctx, W, H, 0.35, 0.92 * (1 - out));
      ctx.textAlign = 'right'; ctx.direction = 'rtl';
      const x = W - W * 0.1, size = W * 0.058;
      items.forEach((it, i) => {
        const a = ease((p.inT - i * 0.45) / 0.5) * (1 - out);
        if (a <= 0) return;
        ctx.globalAlpha = a;
        const y = H * 0.6 + i * size * 1.7 + (1 - a) * 12;
        ctx.fillStyle = B.accent; ctx.fillRect(x - W * 0.012, y - size * 0.62, W * 0.012, size * 0.75);
        ctx.fillStyle = '#ffffff'; ctx.font = font(440, size, B.font);
        ctx.fillText(it, x - W * 0.035, y);
      });
      ctx.globalAlpha = 1;
    },
    cta(ctx, g, p, W, H, B) {
      const a = ease(p.inT / 0.5), out = ease(p.outT / 0.3);
      const alpha = a * (1 - out);
      ctx.globalAlpha = alpha;
      ctx.fillStyle = 'rgba(22,27,46,0.82)'; ctx.fillRect(0, 0, W, H);
      ctx.textAlign = 'center'; ctx.direction = 'rtl';
      if (g.props.headline) {
        const hs = g.props.button ? 0.07 : 0.115;   // a closing line without a button is the whole message: big
        ctx.fillStyle = '#ffffff'; ctx.font = font(440, W * hs, B.font);
        wrapLines(ctx, g.props.headline, W * 0.84).slice(0, 3).forEach((l, i) => ctx.fillText(l, W / 2, H * (g.props.button ? 0.4 : 0.46) + i * W * hs * 1.2));
      }
      const label = g.props.button || '';
      if (!label) { if (g.props.sub) { ctx.fillStyle = '#c3c8d6'; ctx.font = font(200, W * 0.045, B.font); ctx.fillText(g.props.sub, W / 2, H * 0.6); } ctx.globalAlpha = 1; return; }   // no button: headline (+ sub) only
      ctx.font = font(440, W * 0.05, B.font);
      const tw = ctx.measureText(label).width, bw = tw + W * 0.2, bh = W * 0.12;
      const bx = (W - bw) / 2, by = H * 0.58 + (1 - a) * 20;
      const pulse = 1 + 0.03 * Math.sin(p.inT * 4);
      ctx.save(); ctx.translate(W / 2, by + bh / 2); ctx.scale(pulse, pulse); ctx.translate(-W / 2, -(by + bh / 2));
      ctx.fillStyle = B.accent; roundRect(ctx, bx, by, bw, bh, bh / 2); ctx.fill();
      ctx.fillStyle = g.props.button_ink || B.charcoal; ctx.fillText(label + '  ←', W / 2, by + bh * 0.66);
      ctx.restore();
      if (g.props.sub) { ctx.fillStyle = '#c3c8d6'; ctx.font = font(200, W * 0.04, B.font); ctx.fillText(g.props.sub, W / 2, by + bh + W * 0.09); }
      ctx.globalAlpha = 1;
    },
    tag(ctx, g, p, W, H, B) {   // eyebrow: its text lines up with the scene title's right edge; dark pill so it reads on video
      const a = ease(p.inT / 0.4) * (1 - ease(p.outT / 0.3));
      ctx.save(); ctx.globalAlpha = a;
      ctx.font = font(440, W * 0.05, B.font); ctx.direction = 'rtl'; ctx.textAlign = 'right';
      const label = g.props.text || '', x = W - W * 0.08 - (1 - a) * W * 0.03, y = H * 0.185 - W * 0.11, tw = ctx.measureText(label).width, pad = W * 0.03, bh = W * 0.085;
      ctx.fillStyle = 'rgba(20,24,40,0.82)'; roundRect(ctx, x - tw - pad, y - bh * 0.7, tw + pad * 2, bh, bh / 2); ctx.fill();
      ctx.fillStyle = B.accent; ctx.fillText(label, x, y);
      ctx.restore();
    },
    // ---- full-screen explainer scenes (draw their own navy background) ----
    // dial: props {title, labels:[early, right, late], lock: seconds until the needle locks on the middle, sub}
    dial(ctx, g, p, W, H, B) {
      const a = ease(p.inT / 0.5), out = ease(p.outT / 0.4), alpha = a * (1 - out);
      ctx.globalAlpha = alpha; ctx.fillStyle = B.navy; ctx.fillRect(0, 0, W, H);
      const cx = W / 2, cy = H * 0.68, R = W * 0.3, lw = W * 0.065;
      const segs = [[Math.PI, Math.PI * 1.36, '#5a607a'], [Math.PI * 1.38, Math.PI * 1.62, B.accent], [Math.PI * 1.64, Math.PI * 2, '#5a607a']];
      const lock = g.props.lock == null ? 2.2 : +g.props.lock;
      const locked = ease((p.inT - lock) / 0.6);
      segs.forEach(([s0, s1, col], i) => {
        const grow = ease((p.inT - 0.2 - i * 0.15) / 0.5);
        ctx.strokeStyle = col; ctx.lineWidth = lw * (i === 1 ? 1 + 0.25 * locked : 1); ctx.lineCap = 'butt';
        ctx.beginPath(); ctx.arc(cx, cy, R, s0, s0 + (s1 - s0) * grow); ctx.stroke();
      });
      const labels = g.props.labels || ['מוקדם מדי', 'בדיוק בזמן', 'מאוחר מדי'];
      ctx.textAlign = 'center'; ctx.direction = 'rtl';
      // side labels sit under the two ends of the arc, the middle one above it
      [[cx + R, cy + W * 0.1, 0], [cx, cy - R - W * 0.1, 1], [cx - R, cy + W * 0.1, 2]].forEach(([lx, ly, i]) => {
        const la = ease((p.inT - 0.5 - i * 0.15) / 0.4);
        ctx.globalAlpha = alpha * la;
        ctx.fillStyle = i === 1 ? B.accent : '#c3c8d6'; ctx.font = font(i === 1 ? 440 : 200, W * (i === 1 ? 0.05 : 0.042), B.font);
        ctx.fillText(labels[i] || '', lx, ly);
      });
      ctx.globalAlpha = alpha;
      // needle: sweeps between the ends, then locks on the middle
      const wander = Math.PI * 1.5 + Math.sin(p.inT * 2.4) * Math.PI * 0.42 * (1 - locked);
      const ang = wander * (1 - locked) + Math.PI * 1.5 * locked;
      ctx.strokeStyle = '#ffffff'; ctx.lineWidth = W * 0.014; ctx.lineCap = 'round';
      ctx.beginPath(); ctx.moveTo(cx, cy); ctx.lineTo(cx + Math.cos(ang) * R * 0.86, cy + Math.sin(ang) * R * 0.86); ctx.stroke();
      ctx.fillStyle = '#ffffff'; ctx.beginPath(); ctx.arc(cx, cy, W * 0.03, 0, Math.PI * 2); ctx.fill();
      if (locked > 0) { ctx.globalAlpha = alpha * locked * (0.5 + 0.5 * Math.sin(p.inT * 5)); ctx.strokeStyle = B.accent; ctx.lineWidth = W * 0.006;
        ctx.beginPath(); ctx.arc(cx, cy, R + lw * 0.9, Math.PI * 1.38, Math.PI * 1.62); ctx.stroke(); ctx.globalAlpha = alpha; }
      sceneTitle(ctx, g.props.title, W, H, B);
      if (g.props.sub) { ctx.globalAlpha = alpha * locked; ctx.textAlign = 'center'; ctx.fillStyle = '#ffffff'; ctx.font = font(440, W * 0.05, B.font); ctx.fillText(g.props.sub, cx, cy + W * 0.22); }
      ctx.globalAlpha = 1;
    },
    // steps: props {title, items:[...], stop: index the marker stops on, stop_label, at:[seconds each step lights]}
    steps(ctx, g, p, W, H, B) {
      const a = ease(p.inT / 0.5), out = ease(p.outT / 0.4), alpha = a * (1 - out);
      ctx.globalAlpha = alpha; ctx.fillStyle = B.navy; ctx.fillRect(0, 0, W, H);
      const items = (g.props.items || []).slice(0, 6), n = items.length || 1;
      const top = H * 0.42, bottom = H * 0.84, gap = (bottom - top) / Math.max(1, n - 1);
      const x = W * 0.84, stop = g.props.stop == null ? n - 1 : +g.props.stop;
      const times = g.props.at || items.map((_, i) => 0.6 + i * 0.9);
      const markerT = times[stop] != null ? times[stop] : 0.6 + stop * 0.9;
      // marker climbs from the bottom step up to "stop" (first item is at the bottom)
      const prog = ease((p.inT - 0.4) / Math.max(0.5, markerT - 0.2));
      const yOf = (i) => bottom - i * gap;
      ctx.strokeStyle = '#3a4160'; ctx.lineWidth = W * 0.01; ctx.beginPath(); ctx.moveTo(x, yOf(0)); ctx.lineTo(x, yOf(n - 1)); ctx.stroke();
      const my = yOf(0) + (yOf(stop) - yOf(0)) * prog;
      ctx.strokeStyle = B.accent; ctx.beginPath(); ctx.moveTo(x, yOf(0)); ctx.lineTo(x, my); ctx.stroke();
      ctx.textAlign = 'right'; ctx.direction = 'rtl';
      items.forEach((it, i) => {
        const on = p.inT >= (times[i] != null ? times[i] : 0.6 + i * 0.9) && i <= stop;
        const ap = ease((p.inT - 0.2 - i * 0.12) / 0.4);
        ctx.globalAlpha = alpha * ap;
        ctx.fillStyle = on ? B.accent : '#3a4160'; ctx.beginPath(); ctx.arc(x, yOf(i), W * (on ? 0.032 : 0.024), 0, Math.PI * 2); ctx.fill();
        ctx.fillStyle = on ? '#ffffff' : '#8f95ad'; ctx.font = font(on ? 440 : 200, W * 0.05, B.font);
        ctx.fillText(it, x - W * 0.07, yOf(i) + W * 0.017);
      });
      ctx.globalAlpha = alpha;
      ctx.fillStyle = '#ffffff'; ctx.beginPath(); ctx.arc(x, my, W * 0.02, 0, Math.PI * 2); ctx.fill();
      if (g.props.stop_label) {
        const la = ease((p.inT - markerT) / 0.5); ctx.globalAlpha = alpha * la;
        ctx.font = font(440, W * 0.04, B.font); const tw = ctx.measureText(g.props.stop_label).width, bw = tw + W * 0.06, bh = W * 0.075;
        const bx = x - W * 0.07 - bw, by = yOf(stop) + W * 0.045;
        ctx.fillStyle = B.accent; roundRect(ctx, bx, by, bw, bh, bh / 2); ctx.fill();
        ctx.fillStyle = B.charcoal; ctx.textAlign = 'center'; ctx.fillText(g.props.stop_label, bx + bw / 2, by + bh * 0.66);
      }
      ctx.globalAlpha = alpha;
      sceneTitle(ctx, g.props.title, W, H, B);
      ctx.globalAlpha = 1;
    },
    // compare: props {title, a:{label, value}, b:{label, value}, gap_label}  (b is the bigger one; values are relative)
    compare(ctx, g, p, W, H, B) {
      const a0 = ease(p.inT / 0.5), out = ease(p.outT / 0.4), alpha = a0 * (1 - out);
      ctx.globalAlpha = alpha; ctx.fillStyle = B.navy; ctx.fillRect(0, 0, W, H);
      const A = g.props.a || { label: 'מחיר היום', value: 40 }, Bv = g.props.b || { label: 'שווי בסוף הדרך', value: 100 };
      const mx = Math.max(+A.value || 1, +Bv.value || 1), base = H * 0.8, maxH = H * 0.34, bw = W * 0.22;
      const cols = [[W * 0.66, A, '#F0EEDF', 0.4], [W * 0.34, Bv, B.accent, 1.0]];
      const tops = [];
      cols.forEach(([cx, d, col, delay]) => {
        const gr = ease((p.inT - delay) / 1.0), h = maxH * ((+d.value || 0) / mx) * gr;
        ctx.fillStyle = col; roundRect(ctx, cx - bw / 2, base - h, bw, h, W * 0.015); ctx.fill();
        tops.push(base - h);
        ctx.globalAlpha = alpha * ease((p.inT - delay - 0.3) / 0.4);
        ctx.fillStyle = '#ffffff'; ctx.textAlign = 'center'; ctx.direction = 'rtl'; ctx.font = font(440, W * 0.052, B.font);
        wrapLines(ctx, d.label || '', W * 0.27).slice(0, 2).forEach((l, i) => ctx.fillText(l, cx, base + W * 0.08 + i * W * 0.065));
        ctx.globalAlpha = alpha;
      });
      const ga = ease((p.inT - (g.props.gap_at == null ? 2.0 : +g.props.gap_at)) / 0.6);
      if (ga > 0) {
        ctx.globalAlpha = alpha * ga;
        const gx = W * 0.5, y1 = tops[1], y2 = tops[0];
        ctx.strokeStyle = B.accent; ctx.lineWidth = W * 0.008; ctx.setLineDash([W * 0.02, W * 0.015]);
        ctx.beginPath(); ctx.moveTo(W * 0.34 + bw / 2, y1); ctx.lineTo(W * 0.66 + bw / 2, y1); ctx.stroke(); ctx.setLineDash([]);
        ctx.fillStyle = 'rgba(227,163,59,0.18)'; ctx.fillRect(W * 0.66 - bw / 2, y1, bw, (y2 - y1) * ga);
        if (g.props.gap_label) { ctx.fillStyle = B.accent; ctx.font = font(440, W * 0.048, B.font); ctx.textAlign = 'center'; ctx.fillText(g.props.gap_label, W * 0.66, y1 + (y2 - y1) / 2 + W * 0.018); }
      }
      ctx.globalAlpha = alpha;
      if (p.inT >= (g.props.title_at || 0)) { ctx.globalAlpha = alpha * ease((p.inT - (g.props.title_at || 0)) / 0.4); sceneTitle(ctx, g.props.title, W, H, B); }   // title_at: the title appears when it is said
      ctx.globalAlpha = 1;
    },
    // checklist: props {title, items:[...], at:[seconds each item is ticked]}
    checklist(ctx, g, p, W, H, B) {
      const a = ease(p.inT / 0.5), out = ease(p.outT / 0.4), alpha = a * (1 - out);
      ctx.globalAlpha = alpha; ctx.fillStyle = B.navy; ctx.fillRect(0, 0, W, H);
      const items = (g.props.items || []).slice(0, 5), times = g.props.at || items.map((_, i) => 1 + i * 1.4);
      const cardX = W * 0.08, cardW = W * 0.84, rowH = W * 0.2, top = H * 0.46;
      ctx.textAlign = 'right'; ctx.direction = 'rtl';
      items.forEach((it, i) => {
        const ap = ease((p.inT - 0.3 - i * 0.2) / 0.5); if (ap <= 0) return;
        const y = top + i * (rowH + W * 0.03) + (1 - ap) * W * 0.03;
        ctx.globalAlpha = alpha * ap;
        const tick = ease((p.inT - times[i]) / 0.45);
        ctx.fillStyle = tick > 0 ? 'rgba(227,163,59,0.14)' : 'rgba(255,255,255,0.05)'; roundRect(ctx, cardX, y, cardW, rowH, W * 0.03); ctx.fill();
        const bx = cardX + cardW - W * 0.06 - W * 0.07, by = y + (rowH - W * 0.07) / 2, bs = W * 0.07;
        ctx.strokeStyle = tick > 0 ? B.accent : '#5a607a'; ctx.lineWidth = W * 0.007; roundRect(ctx, bx, by, bs, bs, W * 0.015); ctx.stroke();
        if (tick > 0) {
          ctx.strokeStyle = B.accent; ctx.lineWidth = W * 0.011; ctx.lineCap = 'round'; ctx.lineJoin = 'round';
          const p1 = [bx + bs * 0.2, by + bs * 0.52], p2 = [bx + bs * 0.42, by + bs * 0.74], p3 = [bx + bs * 0.82, by + bs * 0.28];
          ctx.beginPath(); ctx.moveTo(...p1);
          if (tick < 0.4) ctx.lineTo(p1[0] + (p2[0] - p1[0]) * tick / 0.4, p1[1] + (p2[1] - p1[1]) * tick / 0.4);
          else { ctx.lineTo(...p2); const k = (tick - 0.4) / 0.6; ctx.lineTo(p2[0] + (p3[0] - p2[0]) * k, p2[1] + (p3[1] - p2[1]) * k); }
          ctx.stroke();
        }
        ctx.fillStyle = tick > 0 ? '#ffffff' : '#c3c8d6'; ctx.font = font(tick > 0 ? 440 : 200, W * 0.05, B.font);
        ctx.fillText(it, bx - W * 0.04, y + rowH * 0.6);
      });
      ctx.globalAlpha = alpha;
      sceneTitle(ctx, g.props.title, W, H, B);
      ctx.globalAlpha = 1;
    },
    // trend: props {title, items:[{label, dir:'up'|'flat'|'down'}], at:[seconds each row appears]}
    trend(ctx, g, p, W, H, B) {
      const a = ease(p.inT / 0.5), out = ease(p.outT / 0.4), alpha = a * (1 - out);
      ctx.globalAlpha = alpha; ctx.fillStyle = B.navy; ctx.fillRect(0, 0, W, H);
      const items = (g.props.items || []).slice(0, 4), times = g.props.at || items.map((_, i) => 0.4 + i * 1.3);
      const n = items.length || 1, gap = W * 0.04, cardH = W * 0.32, total = n * cardH + (n - 1) * gap;
      const top = (H - total) / 2 + H * 0.03, cardX = W * 0.07, cardW = W * 0.86;
      ctx.direction = 'rtl';
      items.forEach((it, i) => {
        const ap = ease((p.inT - times[i]) / 0.45); if (ap <= 0) return;
        const y = top + i * (cardH + gap) + (1 - ap) * W * 0.04;
        ctx.globalAlpha = alpha * ap;
        const flat = it.dir === 'flat', down = it.dir === 'down', col = flat ? '#F0EEDF' : B.accent;
        ctx.fillStyle = 'rgba(255,255,255,0.05)'; roundRect(ctx, cardX, y, cardW, cardH, W * 0.04); ctx.fill();
        // label on the reading side
        ctx.fillStyle = '#ffffff'; ctx.textAlign = 'right'; ctx.font = font(440, W * 0.062, B.font);
        const lines = wrapLines(ctx, it.label || '', cardW * 0.54).slice(0, 2);
        lines.forEach((l, k) => ctx.fillText(l, cardX + cardW - W * 0.05, y + cardH / 2 + (k - (lines.length - 1) / 2) * W * 0.075 + W * 0.022));
        // smooth curve with a soft fill, drawn from the start side as the row appears
        const gx = cardX + W * 0.06, gw = cardW * 0.3, gy = y + cardH * 0.8, gh = cardH * 0.5;
        const k = ease((p.inT - times[i] - 0.1) / 1.0);
        const f = (u) => flat ? 0.42 : down ? 0.85 - 0.7 * u * u : 0.12 + 0.78 * (u * u * (3 - 2 * u)) * (0.55 + 0.45 * u);
        const N = 80, pts = [];
        for (let j = 0; j <= N; j++) { const u = (j / N) * k; pts.push([gx + u * gw, gy - f(u) * gh]); }
        const grad = ctx.createLinearGradient(0, gy - gh, 0, gy);
        grad.addColorStop(0, flat ? 'rgba(240,238,223,0.22)' : 'rgba(227,163,59,0.35)'); grad.addColorStop(1, 'rgba(0,0,0,0)');
        ctx.beginPath(); ctx.moveTo(pts[0][0], gy); pts.forEach(([px, py]) => ctx.lineTo(px, py)); ctx.lineTo(pts[pts.length - 1][0], gy); ctx.closePath();
        ctx.fillStyle = grad; ctx.fill();
        ctx.beginPath(); pts.forEach(([px, py], j) => (j ? ctx.lineTo(px, py) : ctx.moveTo(px, py)));
        ctx.strokeStyle = col; ctx.lineWidth = W * 0.014; ctx.lineCap = 'round'; ctx.lineJoin = 'round'; ctx.stroke();
        const [ex, ey] = pts[pts.length - 1];
        ctx.fillStyle = col; ctx.beginPath(); ctx.arc(ex, ey, W * 0.02, 0, Math.PI * 2); ctx.fill();
        if (k > 0.95) {   // small badge at the end of the line
          const bs = W * 0.06, bx = ex - bs / 2, by = ey - bs * 1.55;
          ctx.globalAlpha = alpha * ap * ease((k - 0.95) / 0.05);
          ctx.fillStyle = col; roundRect(ctx, bx, by, bs, bs, bs / 2); ctx.fill();
          ctx.strokeStyle = B.navy; ctx.lineWidth = W * 0.007; ctx.beginPath();
          if (flat) { ctx.moveTo(bx + bs * 0.28, by + bs / 2); ctx.lineTo(bx + bs * 0.72, by + bs / 2); }
          else { const up = !down; ctx.moveTo(bx + bs * 0.3, by + bs * (up ? 0.6 : 0.4)); ctx.lineTo(bx + bs / 2, by + bs * (up ? 0.36 : 0.64)); ctx.lineTo(bx + bs * 0.7, by + bs * (up ? 0.6 : 0.4)); }
          ctx.stroke();
        }
      });
      ctx.globalAlpha = alpha;
      sceneTitle(ctx, g.props.title, W, H, B);
      ctx.globalAlpha = 1;
    },
    // island: the story of "more people, more buildings, the same land".
    // props {labels:[people, buildings, land], at:[people_start, buildings_start, zoom_out_start]}
    island(ctx, g, p, W, H, B) {
      const a0 = ease(p.inT / 0.4), out = ease(p.outT / 0.4), alpha = a0 * (1 - out);
      const at = g.props.at || [0.2, 1.6, 3.2], labels = g.props.labels || ['האוכלוסייה גדלה', 'הביקוש לדיור גדל', 'הקרקע לא מתרבה'];
      const t = p.inT;
      ctx.save(); ctx.globalAlpha = alpha;
      // sea
      ctx.fillStyle = '#1b2a4a'; ctx.fillRect(0, 0, W, H);
      // camera: close on the land, then pull back to reveal the water all around
      const zo = ease((t - at[2]) / 1.4), scale = 1.9 - 1.25 * zo;
      const cx = W / 2, cy = H * 0.56;
      ctx.translate(cx, cy); ctx.scale(scale, scale); ctx.translate(-cx, -cy);
      // waves
      ctx.strokeStyle = 'rgba(255,255,255,0.07)'; ctx.lineWidth = W * 0.004;
      for (let r = 0; r < 9; r++) { const yy = cy - H * 0.6 + r * H * 0.15; ctx.beginPath();
        for (let xx = -W * 0.5; xx <= W * 1.5; xx += W * 0.02) { const v = yy + Math.sin(xx / (W * 0.06) + t * 1.6 + r) * W * 0.008; xx === -W * 0.5 ? ctx.moveTo(xx, v) : ctx.lineTo(xx, v); } ctx.stroke(); }
      // the island (fixed size the whole time)
      const rx = W * 0.3, ry = W * 0.2;
      const blob = (k) => { ctx.beginPath(); for (let i = 0; i <= 64; i++) { const th = (i / 64) * Math.PI * 2, wob = 1 + 0.06 * Math.sin(th * 3 + 1) + 0.04 * Math.sin(th * 5);
        const x = cx + Math.cos(th) * rx * wob * k, y = cy + Math.sin(th) * ry * wob * k; i ? ctx.lineTo(x, y) : ctx.moveTo(x, y); } ctx.closePath(); };
      ctx.fillStyle = '#E8DDBE'; blob(1.08); ctx.fill();                 // sand
      ctx.fillStyle = '#7FA36A'; blob(1.0); ctx.fill();                  // land
      if (zo > 0) { ctx.strokeStyle = `rgba(227,163,59,${0.9 * zo})`; ctx.lineWidth = W * 0.008 / scale; ctx.setLineDash([W * 0.02, W * 0.014]); blob(1.13); ctx.stroke(); ctx.setLineDash([]); }
      // deterministic spots on the land
      const rnd = (i) => { const x = Math.sin(i * 127.1 + 311.7) * 43758.5453; return x - Math.floor(x); };
      const spot = (i) => { const th = rnd(i) * Math.PI * 2, rr = Math.sqrt(rnd(i + 99)) * 0.82; return [cx + Math.cos(th) * rx * rr, cy + Math.sin(th) * ry * rr]; };
      // buildings rise (drawn back to front)
      const nb = 14, bStart = at[1];
      const bl = []; for (let i = 0; i < nb; i++) bl.push([i, ...spot(i + 500)]);
      bl.sort((u, v) => u[2] - v[2]).forEach(([i, x, y]) => {
        const k = ease((t - bStart - i * 0.09) / 0.5); if (k <= 0) return;
        const bw = W * (0.035 + rnd(i + 7) * 0.02), bh = W * (0.05 + rnd(i + 3) * 0.09) * k, d = bw * 0.45;
        ctx.fillStyle = '#F0EEDF'; ctx.fillRect(x - bw / 2, y - bh, bw, bh);                          // front
        ctx.fillStyle = '#cfc8ad'; ctx.beginPath(); ctx.moveTo(x + bw / 2, y); ctx.lineTo(x + bw / 2 + d, y - d * 0.6); ctx.lineTo(x + bw / 2 + d, y - bh - d * 0.6); ctx.lineTo(x + bw / 2, y - bh); ctx.fill();   // side
        ctx.fillStyle = '#ffffff'; ctx.beginPath(); ctx.moveTo(x - bw / 2, y - bh); ctx.lineTo(x + bw / 2, y - bh); ctx.lineTo(x + bw / 2 + d, y - bh - d * 0.6); ctx.lineTo(x - bw / 2 + d, y - bh - d * 0.6); ctx.fill();   // roof
        ctx.fillStyle = B.accent; for (let wy = y - bh + bw * 0.25; wy < y - bw * 0.2; wy += bw * 0.32) { ctx.fillRect(x - bw * 0.3, wy, bw * 0.16, bw * 0.14); ctx.fillRect(x + bw * 0.1, wy, bw * 0.16, bw * 0.14); }
      });
      // people: glowing dots that multiply, like a population map
      const np = 70;
      for (let i = 0; i < np; i++) {
        const k = ease((t - at[0] - i * 0.018) / 0.3); if (k <= 0) continue;
        const [x, y] = spot(i); const pulse = 0.85 + 0.15 * Math.sin(t * 4 + i);
        const r = W * 0.0075 * k * pulse;
        ctx.fillStyle = 'rgba(227,163,59,0.28)'; ctx.beginPath(); ctx.arc(x, y, r * 2.6, 0, Math.PI * 2); ctx.fill();
        ctx.fillStyle = i % 4 ? '#ffd38a' : '#ffffff'; ctx.beginPath(); ctx.arc(x, y, r, 0, Math.PI * 2); ctx.fill();
      }
      ctx.restore();
      // the line that matches the voice
      const phase = t >= at[2] ? 2 : t >= at[1] ? 1 : 0;
      const pa = ease((t - at[phase]) / 0.35);
      ctx.save(); ctx.globalAlpha = alpha * pa;
      ctx.direction = 'rtl'; ctx.textAlign = 'center'; ctx.font = font(440, W * 0.075, B.font);
      const txt = labels[phase] || '', tw = ctx.measureText(txt).width, bw2 = tw + W * 0.12, bh2 = W * 0.13, by2 = H * 0.17 + (1 - pa) * W * 0.03;
      ctx.fillStyle = phase === 2 ? B.accent : 'rgba(34,41,68,0.85)'; roundRect(ctx, (W - bw2) / 2, by2, bw2, bh2, bh2 / 2); ctx.fill();
      ctx.fillStyle = phase === 2 ? B.charcoal : '#ffffff'; ctx.fillText(txt, W / 2, by2 + bh2 * 0.68);
      ctx.restore();
    },
    // floaters: chips that drift in the empty space around the presenter. props {items:[{text, at, side:'start'|'end', y}]}
    floaters(ctx, g, p, W, H, B) {
      const out = ease(p.outT / 0.35);
      (g.props.items || []).forEach((it, i) => {
        const k = ease((p.inT - (it.at || i * 0.6)) / 0.45); if (k <= 0) return;
        const end = it.side === 'end';
        ctx.save(); ctx.globalAlpha = k * (1 - out);
        ctx.font = font(440, W * 0.05, B.font); ctx.direction = 'rtl'; ctx.textAlign = 'center';
        const tw = ctx.measureText(it.text).width, bw = tw + W * 0.08, bh = W * 0.1;
        const drift = Math.sin(p.inT * 1.4 + i * 1.7) * W * 0.012;
        const x = (end ? W * 0.94 - bw : W * 0.06) + (1 - k) * (end ? W * 0.06 : -W * 0.06), y = H * (it.y || 0.14 + i * 0.09) + drift;
        ctx.translate(x + bw / 2, y + bh / 2); ctx.rotate((end ? 1 : -1) * 0.03); ctx.translate(-(x + bw / 2), -(y + bh / 2));
        ctx.shadowColor = 'rgba(0,0,0,0.25)'; ctx.shadowBlur = W * 0.02;
        ctx.fillStyle = it.accent ? B.accent : 'rgba(34,41,68,0.92)'; roundRect(ctx, x, y, bw, bh, bh / 2); ctx.fill();
        ctx.shadowColor = 'transparent';
        ctx.fillStyle = it.accent ? B.charcoal : '#ffffff'; ctx.fillText(it.text, x + bw / 2, y + bh * 0.66);
        ctx.restore();
      });
    },
    // kinetic: the spoken words of a call to action, big, line by line. props {lines:[{text, at, accent}]}
    kinetic(ctx, g, p, W, H, B) {
      const out = ease(p.outT / 0.3), lines = g.props.lines || [];
      const shown = lines.filter((l) => p.inT >= (l.at || 0));
      if (!shown.length) return;
      shade(ctx, W, H, 0.38, 0.8 * (1 - out));
      ctx.save(); ctx.direction = 'rtl'; ctx.textAlign = 'center';
      const size = W * 0.09, gap = size * 1.3, top = H * 0.6;
      shown.forEach((l, i) => {
        const k = ease((p.inT - l.at) / 0.28), last = i === shown.length - 1;
        ctx.globalAlpha = (1 - out) * k * (last ? 1 : 0.75);
        const sc = 0.7 + 0.3 * k + (last ? 0.04 * Math.max(0, 1 - (p.inT - l.at) / 0.6) : 0);
        const y = top + i * gap;
        ctx.save(); ctx.translate(W / 2, y);
        ctx.font = font(440, size, B.font);
        const fit = Math.min(1, (W * 0.86) / Math.max(1, ctx.measureText(l.text).width));   // long lines shrink to fit
        ctx.scale(sc * fit, sc * fit);
        if (l.accent) { const tw = ctx.measureText(l.text).width; ctx.fillStyle = B.accent; roundRect(ctx, -tw / 2 - W * 0.04, -size * 0.95, tw + W * 0.08, size * 1.3, size * 0.3); ctx.fill(); ctx.fillStyle = B.charcoal; }
        else ctx.fillStyle = '#ffffff';
        ctx.shadowColor = l.accent ? 'transparent' : 'rgba(0,0,0,0.45)'; ctx.shadowBlur = W * 0.02;
        ctx.fillText(l.text, 0, 0); ctx.restore();
      });
      ctx.restore();
    },
    // field: one plot of farmland while the years go by. props {from, to, label, sub}
    field(ctx, g, p, W, H, B) {
      const a0 = ease(p.inT / 0.4), out = ease(p.outT / 0.4), alpha = a0 * (1 - out), t = p.inT;
      const dur = Math.max(1, (g.end - g.start) - 0.4), k = Math.min(1, t / dur);
      ctx.save(); ctx.globalAlpha = alpha;
      const cyc = (k * 3) % 1, sky = [[150, 196, 230], [236, 170, 110], [34, 41, 68], [150, 196, 230]];
      const i0 = Math.min(2, Math.floor(cyc * 3)), f = cyc * 3 - i0, c0 = sky[i0], c1 = sky[i0 + 1];
      ctx.fillStyle = `rgb(${c0.map((v, j) => Math.round(v + (c1[j] - v) * f)).join(',')})`; ctx.fillRect(0, 0, W, H);
      const ang = Math.PI * (1 - cyc), sx = W / 2 + Math.cos(ang) * W * 0.42, sy = H * 0.5 - Math.sin(ang) * H * 0.2;
      ctx.fillStyle = cyc > 0.55 && cyc < 0.85 ? '#F0EEDF' : '#ffd27a'; ctx.beginPath(); ctx.arc(sx, sy, W * 0.05, 0, Math.PI * 2); ctx.fill();
      const hy = H * 0.52;
      ctx.fillStyle = '#6f8f55'; ctx.fillRect(0, hy, W, H - hy);
      for (let r = 0; r < 18; r++) {
        const y = hy + Math.pow(r / 18, 1.6) * (H - hy);
        ctx.strokeStyle = r % 2 ? 'rgba(60,80,40,0.35)' : 'rgba(150,180,110,0.35)'; ctx.lineWidth = 2 + r * 0.9;
        ctx.beginPath(); ctx.moveTo(0, y); ctx.lineTo(W, y); ctx.stroke();
      }
      for (let i = 0; i < 46; i++) {
        const rr = ((i * 37) % 46) / 46, x = ((i * 61) % 100) / 100 * W, y = hy + Math.pow(rr, 1.6) * (H - hy) + 10;
        const sz = (14 + rr * 54) * (W / 1080), sway = Math.sin(t * 2.2 + i) * sz * 0.25;
        ctx.strokeStyle = '#9fc07a'; ctx.lineWidth = Math.max(2, sz * 0.18); ctx.beginPath(); ctx.moveTo(x, y); ctx.quadraticCurveTo(x + sway, y - sz, x + sway * 1.6, y - sz * 1.8); ctx.stroke();
      }
      ctx.fillStyle = '#8a6a44'; for (let i = 0; i < 9; i++) ctx.fillRect(W * (0.08 + i * 0.105), hy + H * 0.03, W * 0.012, H * 0.05);
      ctx.fillRect(W * 0.08, hy + H * 0.04, W * 0.86, W * 0.008);
      const from = g.props.from || 1995, to = g.props.to || 2025, yr = Math.round(from + (to - from) * ease(k * 1.05));
      ctx.direction = 'rtl'; ctx.textAlign = 'center';
      ctx.fillStyle = 'rgba(20,24,40,0.55)'; roundRect(ctx, W * 0.25, H * 0.12, W * 0.5, W * 0.24, W * 0.04); ctx.fill();
      ctx.fillStyle = '#ffffff'; ctx.font = font(440, W * 0.14, B.font); ctx.fillText(String(yr), W / 2, H * 0.12 + W * 0.155);
      ctx.font = font(200, W * 0.04, B.font); ctx.fillText(g.props.label || 'שנים עוברות', W / 2, H * 0.12 + W * 0.215);
      if (g.props.sub) { const sa = ease((k - 0.55) / 0.2); ctx.globalAlpha = alpha * sa;
        ctx.font = font(440, W * 0.065, B.font); const tw = ctx.measureText(g.props.sub).width;
        ctx.fillStyle = B.accent; roundRect(ctx, (W - tw) / 2 - W * 0.05, H * 0.8, tw + W * 0.1, W * 0.12, W * 0.06); ctx.fill();
        ctx.fillStyle = B.charcoal; ctx.fillText(g.props.sub, W / 2, H * 0.8 + W * 0.083); }
      ctx.restore();
    },
    // map: Israel with the demand areas lighting up and pins dropping on cities.
    // props {title, at:[show, demand, coast, periphery], pins:[{name, lon, lat, at, side, dim, red, star, sub}], periphery_label}
    // star: a featured city (bigger gold pin, pulsing rings, dashed lines to the red pins); sub: a second line under the name
    map(ctx, g, p, W, H, B) {
      const a0 = ease(p.inT / 0.4), out = ease(p.outT / 0.4), alpha = a0 * (1 - out), t = p.inT;
      const at = g.props.at || [0.2, 1.5, 3, 5];
      ctx.save(); ctx.globalAlpha = alpha; ctx.fillStyle = B.navy; ctx.fillRect(0, 0, W, H);
      const P = [[35.10,33.09],[35.0,32.85],[34.95,32.62],[34.87,32.3],[34.76,32.05],[34.65,31.81],[34.49,31.59],[34.27,31.22],[34.36,30.85],[34.55,30.4],[34.9,29.5],[34.98,29.55],[35.15,30.1],[35.33,30.9],[35.45,31.4],[35.5,31.75],[35.55,32.35],[35.57,32.7],[35.65,32.75],[35.62,33.0],[35.6,33.27],[35.5,33.1],[35.10,33.09]];
      const lon0 = 34.2, lon1 = 35.8, lat0 = 29.4, lat1 = 33.4;
      const mh = H * 0.62, mw = mh * (lon1 - lon0) / (lat1 - lat0) * 0.84, mx = (W - mw) / 2, my = H * 0.3;
      const X = (lon) => mx + (lon - lon0) / (lon1 - lon0) * mw, Y = (lat) => my + (1 - (lat - lat0) / (lat1 - lat0)) * mh;
      const zin = ease((t - at[1] + 0.3) / 1.2) * (1 - ease((t - at[3]) / 1.0));
      const zoom = 1 + 1.1 * zin;
      const fx = X(34.88), fy = Y(32.3), cxs = fx + (W / 2 - fx) * zin, cys = fy + (H * 0.62 - fy) * zin;
      ctx.translate(cxs, cys); ctx.scale(zoom, zoom); ctx.translate(-fx, -fy);
      const draw = () => { ctx.beginPath(); P.forEach(([lo, la], i) => (i ? ctx.lineTo(X(lo), Y(la)) : ctx.moveTo(X(lo), Y(la)))); ctx.closePath(); };
      const show = ease((t - at[0]) / 0.6);
      ctx.globalAlpha = alpha * show; draw(); ctx.fillStyle = '#3a4160'; ctx.fill(); ctx.strokeStyle = '#8b92a6'; ctx.lineWidth = W * 0.004 / zoom; ctx.stroke();
      const dz = ease((t - at[1]) / 0.8);
      if (dz > 0) { ctx.save(); draw(); ctx.clip();
        const gx = X(34.85), gy = Y(32.15), gr = W * 0.3 * dz;
        const gg = ctx.createRadialGradient(gx, gy, 0, gx, gy, gr); gg.addColorStop(0, 'rgba(227,163,59,0.95)'); gg.addColorStop(1, 'rgba(227,163,59,0)');
        ctx.fillStyle = gg; ctx.fillRect(0, 0, W, H);
        const cz = ease((t - at[2]) / 0.8);
        if (cz > 0) { ctx.fillStyle = `rgba(227,163,59,${0.55 * cz})`; ctx.beginPath(); ctx.moveTo(X(34.93), Y(32.95)); ctx.lineTo(X(35.08), Y(32.95)); ctx.lineTo(X(34.86), Y(31.7)); ctx.lineTo(X(34.6), Y(31.7)); ctx.closePath(); ctx.fill(); }
        ctx.restore(); }
      const pz = ease((t - at[3]) / 0.6);
      if (pz > 0) { ctx.save(); draw(); ctx.clip(); ctx.fillStyle = g.props.periphery_red ? `rgba(192,57,43,${(0.55 + 0.15 * Math.sin(t * 4)) * pz})` : `rgba(120,124,140,${0.75 * pz})`;
        ctx.fillRect(0, Y(31.35), W, H); ctx.fillRect(0, 0, W, Y(32.95)); ctx.restore(); }
      const starOn = Math.max(0, ...(g.props.pins || []).filter((q) => q.star).map((q) => ease((t - q.at) / 0.5)));
      (g.props.pins || []).slice().sort((a, b) => (a.star ? 1 : 0) - (b.star ? 1 : 0)).forEach((pin) => {
        const k = ease((t - pin.at) / 0.35); if (k <= 0) return;
        const big = pin.star ? 2 : 1;
        const fade = pin.star || pin.red ? 1 : 1 - 0.6 * starOn;   // the featured city takes the stage: other demand pins step back
        const r = W * 0.022 * big / zoom, x = X(pin.lon), y = Y(pin.lat) - (1 - k) * W * 0.06 / zoom;
        if (pin.star) {   // a featured city: pulsing gold rings and dashed lines out to the red periphery pins, to show the distance
          const reds = (g.props.pins || []).filter((q) => q.red && t >= q.at);
          ctx.save(); ctx.globalAlpha = alpha * k * 0.85; ctx.strokeStyle = 'rgba(243,238,227,0.75)'; ctx.lineWidth = W * 0.004 / zoom; ctx.setLineDash([W * 0.012 / zoom, W * 0.01 / zoom]);
          ctx.lineDashOffset = -t * W * 0.03 / zoom;
          reds.forEach((q) => { const e = ease((t - Math.max(q.at, pin.at)) / 0.8); ctx.beginPath(); ctx.moveTo(X(pin.lon), Y(pin.lat)); ctx.lineTo(X(pin.lon) + (X(q.lon) - X(pin.lon)) * e, Y(pin.lat) + (Y(q.lat) - Y(pin.lat)) * e); ctx.stroke(); });
          ctx.setLineDash([]);
          for (let i = 0; i < 2; i++) { const ph = ((t - pin.at) * 0.8 + i * 0.5) % 1; ctx.globalAlpha = alpha * k * (1 - ph) * 0.9;
            ctx.strokeStyle = B.accent; ctx.lineWidth = W * 0.006 / zoom; ctx.beginPath(); ctx.arc(X(pin.lon), Y(pin.lat), W * (0.02 + 0.07 * ph) / zoom, 0, Math.PI * 2); ctx.stroke(); }
          ctx.restore();
        }
        ctx.globalAlpha = alpha * Math.min(1, k * 1.5) * fade;
        ctx.fillStyle = pin.red ? '#e74c3c' : pin.dim ? '#8b92a6' : B.accent; ctx.beginPath(); ctx.arc(x, y - r * 1.6, r, Math.PI * 0.85, Math.PI * 2.15); ctx.lineTo(x, y); ctx.closePath(); ctx.fill();
        ctx.fillStyle = B.navy; ctx.beginPath(); ctx.arc(x, y - r * 1.6, r * 0.42, 0, Math.PI * 2); ctx.fill();
        const fs = W * 0.034 * (pin.star ? 1.9 : 1) / zoom; ctx.font = font(pin.star ? 560 : 440, fs, B.font); ctx.direction = 'rtl';
        const tw = ctx.measureText(pin.name).width, end = pin.side === 'end';
        const bx = end ? x + r * 1.3 : x - r * 1.3 - tw - fs * 0.5, by = y - r * 1.6 - fs * 0.75;
        ctx.fillStyle = pin.star ? B.accent : 'rgba(20,24,40,0.8)'; roundRect(ctx, bx, by, tw + fs * 0.5, fs * 1.45, fs * 0.35); ctx.fill();
        ctx.fillStyle = pin.star ? B.navy : '#ffffff'; ctx.textAlign = 'center'; ctx.fillText(pin.name, bx + (tw + fs * 0.5) / 2, by + fs * 1.05);
        if (pin.sub) { const ss = fs * 0.6; ctx.font = font(440, ss, B.font); const sw = ctx.measureText(pin.sub).width;
          const sx = end ? bx + tw + fs * 0.5 - sw - ss * 0.6 : bx, sy = by + fs * 1.6;   // under the name, aligned to its inner edge so it stays on screen
          ctx.fillStyle = 'rgba(20,24,40,0.85)'; roundRect(ctx, sx, sy, sw + ss * 0.6, ss * 1.5, ss * 0.35); ctx.fill();
          ctx.fillStyle = '#ffffff'; ctx.fillText(pin.sub, sx + (sw + ss * 0.6) / 2, sy + ss * 1.08); }
      });
      ctx.restore();
      ctx.save(); ctx.globalAlpha = alpha * ease((t - (g.props.title_at || 0)) / 0.35);
      sceneTitle(ctx, g.props.title, W, H, B, true); ctx.globalAlpha = alpha;
      if (g.props.periphery_label) { const pl = ease((t - at[3] - 0.3) / 0.5); ctx.globalAlpha = alpha * pl;
        ctx.direction = 'rtl'; ctx.textAlign = 'center'; ctx.font = font(440, W * 0.055, B.font);
        const tw = ctx.measureText(g.props.periphery_label).width;
        ctx.fillStyle = g.props.periphery_red ? '#c0392b' : 'rgba(20,24,40,0.85)'; roundRect(ctx, (W - tw) / 2 - W * 0.05, H * 0.86, tw + W * 0.1, W * 0.11, W * 0.055); ctx.fill();
        ctx.fillStyle = '#ffffff'; ctx.fillText(g.props.periphery_label, W / 2, H * 0.86 + W * 0.075); }
      ctx.restore();
    },
    // world: a living isometric "simulation" of one plot next to a city. Something always moves
    // (cars, clouds, camera); beats change the plot over time. Times are seconds from the scene start.
    // props {title, beats:{survey, region_plan, roads, plan, ghost, build, lights, split, stitch, reject},
    //        cam:[{at, z, u, v}], chips:[{at, text, accent, red, sub}], price:{at, from, to, dur, prefix, suffix, label},
    //        meter:{at:[a, b, gap], a, b, a_label, b_label, gap_label}, docs:[{at, text}], stamp:{at, text, red}}
    world(ctx, g, p, W, H, B) {
      const a0 = ease(p.inT / 0.35), out = ease(p.outT / 0.4), alpha = a0 * (1 - out), t = p.inT;
      const pr = g.props || {}, bt = pr.beats || {};
      const on = (k, d) => (bt[k] == null ? 0 : ease((t - bt[k]) / (d || 0.8)));
      const rnd = (i) => { const x = Math.sin(i * 127.1 + 311.7) * 43758.5453; return x - Math.floor(x); };
      const TW = W * 0.17, TH = TW * 0.5;
      const P = (u, v, z) => [(u - v) * TW / 2, (u + v) * TH / 2 - (z || 0)];
      // camera
      const keys = (pr.cam && pr.cam.length ? pr.cam : [{ at: 0, z: 1.1, u: 0, v: 0 }]).slice().sort((x, y) => x.at - y.at);
      let cam = keys[0];
      for (let i = 0; i < keys.length; i++) {
        const k0 = keys[i], k1 = keys[i + 1];
        if (!k1) { if (t >= k0.at) cam = k0; break; }
        if (t >= k0.at && t < k1.at) { const f = ease((t - k0.at) / Math.min(1.6, k1.at - k0.at)); cam = { z: k0.z + (k1.z - k0.z) * f, u: k0.u + (k1.u - k0.u) * f, v: k0.v + (k1.v - k0.v) * f }; break; }
      }
      const z = cam.z * (1 + 0.025 * Math.sin(t * 0.5)), fu = cam.u + 0.15 * Math.sin(t * 0.35), fv = cam.v + 0.15 * Math.cos(t * 0.3);
      const cy0 = H * (pr.docs ? 0.5 : 0.58);
      const [fx, fy] = P(fu, fv);
      const toScreen = (u, v, h) => { const [x, y] = P(u, v, h); return [W / 2 + (x - fx) * z, cy0 + (y - fy) * z]; };
      const dusk = on('lights', 1.4) * 0.55 + on('reject', 0.6) * 0.15;
      ctx.save(); ctx.globalAlpha = alpha;
      // sky / haze
      const sky = ctx.createLinearGradient(0, 0, 0, H);
      sky.addColorStop(0, dusk > 0 ? `rgb(${Math.round(243 - 190 * dusk)},${Math.round(238 - 180 * dusk)},${Math.round(227 - 130 * dusk)})` : '#F3EEE3');
      sky.addColorStop(1, dusk > 0 ? `rgb(${Math.round(226 - 170 * dusk)},${Math.round(219 - 160 * dusk)},${Math.round(200 - 110 * dusk)})` : '#E2DBC8');
      ctx.fillStyle = sky; ctx.fillRect(0, 0, W, H);
      ctx.translate(W / 2, cy0); ctx.scale(z, z); ctx.translate(-fx, -fy);
      const N = 10, inPlot = (u, v) => Math.abs(u) <= 1 && Math.abs(v) <= 1, isCity = (u, v) => u <= -3;
      const quad = (u, v, s, col) => { const pts = [P(u - s, v - s), P(u + s, v - s), P(u + s, v + s), P(u - s, v + s)];
        ctx.beginPath(); pts.forEach(([x, y], i) => (i ? ctx.lineTo(x, y) : ctx.moveTo(x, y))); ctx.closePath(); ctx.fillStyle = col; ctx.fill(); };
      const mix = (c1, c2, f) => { const h = (c) => [1, 3, 5].map((i) => parseInt(c.slice(i, i + 2), 16)); const A = h(c1), Bq = h(c2);
        return `rgb(${A.map((v, i) => Math.round(v + (Bq[i] - v) * f)).join(',')})`; };
      const darken = (c) => (dusk > 0 ? mix(c, '#1d2440', dusk * 0.6) : c);
      // ground tiles
      const region = on('region_plan', 1.6), split = on('split', 0.8), stitch = on('stitch', 1.0), plan = on('plan', 1.0), reject = on('reject', 0.4);
      for (let s = -2 * N; s <= 2 * N; s++) for (let u = -N; u <= N; u++) { const v = s - u; if (v < -N || v > N) continue;
        let col;
        if (isCity(u, v)) col = '#c9c3b2';
        else if (u === -2) col = '#9a9a96';                                   // the existing highway
        else { const f = rnd(u * 31 + v * 7); col = f < 0.33 ? '#8DB36A' : f < 0.66 ? '#7FA35E' : '#A3C27C'; }
        if (inPlot(u, v)) { if (plan > 0) col = mix(col, (u + v) % 2 === 0 ? '#F2D58E' : (u === 0 && v === 0 ? '#9cc9a0' : '#EBC774'), plan); if (reject > 0) col = mix(col, '#b9b5ab', reject * 0.7); }
        quad(u, v, 0.51, darken(col));
        if (!isCity(u, v) && u !== -2 && !(inPlot(u, v) && plan > 0.5)) {           // crop rows
          ctx.strokeStyle = 'rgba(60,90,40,0.25)'; ctx.lineWidth = W * 0.002;
          for (let r = -0.35; r <= 0.36; r += 0.175) { const [x1, y1] = P(u - 0.45, v + r), [x2, y2] = P(u + 0.45, v + r); ctx.beginPath(); ctx.moveTo(x1, y1); ctx.lineTo(x2, y2); ctx.stroke(); } }
        // region-wide plan: a zoning wash spreading from the city
        if (region > 0 && !isCity(u, v) && u > -2) { const d = Math.hypot(u + 2, v), reach = region * 9;
          if (d < reach) { const f = Math.min(1, (reach - d) / 1.5); ctx.globalAlpha = alpha * 0.5 * f;
            quad(u, v, 0.5, (Math.abs(u) + Math.abs(v)) % 3 === 0 ? '#7fb0d8' : '#f0c46a'); ctx.globalAlpha = alpha;
            ctx.strokeStyle = `rgba(52,110,170,${0.5 * f})`; ctx.lineWidth = W * 0.0025; ctx.setLineDash([W * 0.01, W * 0.008]);
            const pts = [P(u - 0.5, v - 0.5), P(u + 0.5, v - 0.5), P(u + 0.5, v + 0.5)]; ctx.beginPath(); pts.forEach(([x, y], i) => (i ? ctx.lineTo(x, y) : ctx.moveTo(x, y))); ctx.stroke(); ctx.setLineDash([]); } }
      }
      // highway cars (always moving)
      for (let i = 0; i < 7; i++) { const k = ((t * 0.18 + i / 7) % 1), vv = -N + k * 2 * N, lane = i % 2 ? 0.17 : -0.17;
        const [x, y] = P(-2 + lane, i % 2 ? vv : -vv); ctx.fillStyle = ['#E3A33B', '#ffffff', '#c0392b', '#222944'][i % 4];
        ctx.beginPath(); ctx.ellipse(x, y - TH * 0.06, TW * 0.06, TH * 0.07, 0, 0, Math.PI * 2); ctx.fill(); }
      // new roads into the plot
      const roads = on('roads', 1.4);
      if (roads > 0) { ctx.strokeStyle = darken('#8d8d88'); ctx.lineWidth = TH * 0.32; ctx.lineCap = 'round';
        const [x1, y1] = P(-2, 0), [x2, y2] = P(-1.5 + 0 * roads, 0); const [x3, y3] = P(-2 + (2 - 0.5) * roads, 0);
        ctx.beginPath(); ctx.moveTo(x1, y1); ctx.lineTo(x3, y3); ctx.stroke();
        const [r1x, r1y] = P(-1.5, -1.5), [r2x, r2y] = P(-1.5 + 3 * roads, -1.5);
        ctx.beginPath(); ctx.moveTo(r1x, r1y); ctx.lineTo(r2x, r2y); ctx.stroke(); ctx.lineCap = 'butt'; void x2; void y2; }
      // the plot boundary: surveyed with a gold dashed line and stakes
      const survey = on('survey', 1.2);
      if (survey > 0) { const c = [[-1.5, -1.5], [1.5, -1.5], [1.5, 1.5], [-1.5, 1.5], [-1.5, -1.5]], seg = survey * 4;
        ctx.strokeStyle = reject > 0 ? '#c0392b' : B.accent; ctx.lineWidth = W * 0.007; ctx.setLineDash([W * 0.02, W * 0.012]); ctx.lineDashOffset = -t * W * 0.03;
        ctx.beginPath(); for (let i = 0; i <= Math.min(4, Math.floor(seg)); i++) { const [x, y] = P(...c[i]); i ? ctx.lineTo(x, y) : ctx.moveTo(x, y); }
        if (seg < 4) { const i = Math.floor(seg), f = seg - i, [ax, ay] = P(...c[i]), [bx, by] = P(...c[i + 1]); ctx.lineTo(ax + (bx - ax) * f, ay + (by - ay) * f); }
        ctx.stroke(); ctx.setLineDash([]); ctx.lineDashOffset = 0;
        c.slice(0, 4).forEach(([u, v], i) => { const k = ease((t - bt.survey - i * 0.25) / 0.3); if (k <= 0) return; const [x, y] = P(u, v);
          ctx.fillStyle = '#8a6a44'; ctx.fillRect(x - W * 0.004, y - TH * 0.5 * k, W * 0.008, TH * 0.5 * k); ctx.fillStyle = '#c0392b'; ctx.fillRect(x - W * 0.004, y - TH * 0.5 * k, W * 0.022, TH * 0.12); }); }
      // split into many small owners, then stitched into one agreement
      if (split > 0) { for (let i = -1.5; i <= 1.5; i += 0.75) { const [x1, y1] = P(i, -1.5), [x2, y2] = P(i, -1.5 + 3 * split), [x3, y3] = P(-1.5, i), [x4, y4] = P(-1.5 + 3 * split, i);
          ctx.strokeStyle = stitch > 0 ? mix('#ffffff', '#E3A33B', stitch) : '#ffffff'; ctx.lineWidth = W * (0.003 + 0.004 * stitch);
          ctx.beginPath(); ctx.moveTo(x1, y1); ctx.lineTo(x2, y2); ctx.moveTo(x3, y3); ctx.lineTo(x4, y4); ctx.stroke(); }
        const owners = ['#c0392b', '#2e86de', '#8e44ad', '#16a085', '#d35400', '#222944'];
        for (let a = 0; a < 4; a++) for (let b = 0; b < 4; b++) { const k = ease((t - bt.split - 0.3 - (a * 4 + b) * 0.05) / 0.3); if (k <= 0) continue;
          const [x, y] = P(-1.125 + a * 0.75, -1.125 + b * 0.75); const bob = Math.sin(t * 3 + a + b) * TH * 0.04;
          ctx.fillStyle = stitch > 0.5 ? B.accent : owners[(a * 4 + b) % owners.length];
          ctx.beginPath(); ctx.arc(x, y - TH * 0.18 * k + bob, TW * 0.045 * k, 0, Math.PI * 2); ctx.fill();
          ctx.fillRect(x - TW * 0.018, y - TH * 0.18 * k + bob, TW * 0.036, TH * 0.18 * k); } }
      // objects back to front: trees, city blocks, cranes, ghost and real buildings
      const objs = [];
      for (let u = -N; u <= N; u++) for (let v = -N; v <= N; v++) {
        if (isCity(u, v)) objs.push({ d: u + v, kind: 'city', u, v });
        else if (u !== -2 && !inPlot(u, v) && rnd(u * 13 + v * 17) > 0.72) objs.push({ d: u + v, kind: 'tree', u, v });
      }
      const ghost = on('ghost', 0.8), build = bt.build == null ? -1 : t - bt.build;
      for (let u = -1; u <= 1; u++) for (let v = -1; v <= 1; v++) objs.push({ d: u + v + 0.01, kind: 'plot', u, v });
      objs.sort((x, y) => x.d - y.d);
      const box = (u, v, s, h, top, left, right) => { const A = P(u - s, v + s), Bp = P(u + s, v + s), C = P(u + s, v - s), Dd = P(u - s, v - s);
        ctx.fillStyle = left; ctx.beginPath(); ctx.moveTo(A[0], A[1]); ctx.lineTo(Bp[0], Bp[1]); ctx.lineTo(Bp[0], Bp[1] - h); ctx.lineTo(A[0], A[1] - h); ctx.fill();
        ctx.fillStyle = right; ctx.beginPath(); ctx.moveTo(Bp[0], Bp[1]); ctx.lineTo(C[0], C[1]); ctx.lineTo(C[0], C[1] - h); ctx.lineTo(Bp[0], Bp[1] - h); ctx.fill();
        ctx.fillStyle = top; ctx.beginPath(); ctx.moveTo(A[0], A[1] - h); ctx.lineTo(Bp[0], Bp[1] - h); ctx.lineTo(C[0], C[1] - h); ctx.lineTo(Dd[0], Dd[1] - h); ctx.fill(); };
      for (const o of objs) {
        if (o.kind === 'tree') { const [x, y] = P(o.u + (rnd(o.u) - 0.5) * 0.4, o.v); const sw = Math.sin(t * 1.8 + o.u + o.v) * TW * 0.012;
          ctx.fillStyle = darken('#6b5a3e'); ctx.fillRect(x - TW * 0.012, y - TH * 0.35, TW * 0.024, TH * 0.35);
          ctx.fillStyle = darken('#4f7d3f'); ctx.beginPath(); ctx.arc(x + sw, y - TH * 0.5, TW * 0.075, 0, Math.PI * 2); ctx.fill(); }
        if (o.kind === 'city') { const h = TH * (0.8 + rnd(o.u * 5 + o.v) * 2.6);
          box(o.u, o.v, 0.32, h, darken('#ffffff'), darken('#e4dfd0'), darken('#cfc8b4'));
          if (dusk > 0.1) { ctx.fillStyle = `rgba(255,210,120,${dusk})`; const [x, y] = P(o.u + 0.32, o.v); for (let wy = y - h + TH * 0.2; wy < y - TH * 0.1; wy += TH * 0.25) ctx.fillRect(x - TW * 0.12, wy, TW * 0.05, TH * 0.08); } }
        if (o.kind === 'plot') { const i = (o.u + 1) * 3 + (o.v + 1), hh = TH * (1.4 + rnd(i + 40) * 2.2);
          const k = build < 0 ? 0 : ease((build - i * 0.18) / 0.7);
          if (bt.build != null && build > -0.6 && build < 3.5 && i % 4 === 0) {      // cranes while building
            const [x, y] = P(o.u, o.v); const sw = Math.sin(t * 0.9 + i) * TW * 0.25, ch = TH * 4.2;
            ctx.strokeStyle = '#E3A33B'; ctx.lineWidth = W * 0.006; ctx.beginPath(); ctx.moveTo(x, y); ctx.lineTo(x, y - ch); ctx.lineTo(x + TW * 0.35 + sw * 0.3, y - ch); ctx.stroke();
            ctx.lineWidth = W * 0.002; ctx.beginPath(); ctx.moveTo(x + TW * 0.25 + sw * 0.2, y - ch); ctx.lineTo(x + TW * 0.25 + sw * 0.2, y - ch * 0.55); ctx.stroke(); }
          if (k > 0) { box(o.u, o.v, 0.34, hh * k, darken('#ffffff'), darken('#F0EEDF'), darken('#d9d2bd'));
            const [x, y] = P(o.u + 0.34, o.v); ctx.fillStyle = dusk > 0.1 ? `rgba(255,210,120,${0.4 + dusk})` : 'rgba(34,41,68,0.35)';
            for (let wy = y - hh * k + TH * 0.2; wy < y - TH * 0.15; wy += TH * 0.28) { ctx.fillRect(x - TW * 0.14, wy, TW * 0.05, TH * 0.09); ctx.fillRect(x - TW * 0.06, wy + TH * 0.04, TW * 0.05, TH * 0.09); } }
          else if (ghost > 0) { const A = P(o.u - 0.34, o.v + 0.34), Bp = P(o.u + 0.34, o.v + 0.34), C = P(o.u + 0.34, o.v - 0.34), gh = hh * ghost;
            ctx.strokeStyle = `rgba(255,255,255,${0.85 * ghost})`; ctx.lineWidth = W * 0.003; ctx.setLineDash([W * 0.008, W * 0.006]);
            ctx.beginPath(); ctx.moveTo(A[0], A[1]); ctx.lineTo(A[0], A[1] - gh); ctx.lineTo(Bp[0], Bp[1] - gh); ctx.lineTo(C[0], C[1] - gh); ctx.lineTo(C[0], C[1]);
            ctx.moveTo(Bp[0], Bp[1]); ctx.lineTo(Bp[0], Bp[1] - gh); ctx.stroke(); ctx.setLineDash([]); } }
      }
      // blueprint lines over the plot (the plan is moving)
      if (plan > 0) { ctx.strokeStyle = `rgba(52,110,170,${0.8 * plan})`; ctx.lineWidth = W * 0.003;
        for (let i = -1.5; i <= 1.51; i += 0.5) { const k = clamp(plan * 2 - (i + 1.5) / 3, 0, 1); const [x1, y1] = P(i, -1.5), [x2, y2] = P(i, -1.5 + 3 * k); ctx.beginPath(); ctx.moveTo(x1, y1); ctx.lineTo(x2, y2); ctx.stroke(); } }
      // drifting cloud shadows
      ctx.fillStyle = `rgba(30,35,60,${0.08 * (1 - dusk)})`;
      for (let i = 0; i < 3; i++) { const [x, y] = P(-N + ((t * 0.25 + i * 4) % (2 * N)), -3 + i * 3); ctx.beginPath(); ctx.ellipse(x, y, TW * 1.2, TH * 0.9, 0, 0, Math.PI * 2); ctx.fill(); }
      ctx.restore();
      // ---- screen-space overlays ----
      ctx.save(); ctx.globalAlpha = alpha; ctx.direction = 'rtl';
      const ink = dusk > 0.35 ? '#ffffff' : B.navy;
      if (pr.title) { ctx.fillStyle = ink; ctx.textAlign = 'right'; ctx.font = font(440, W * 0.068, B.font);
        wrapLines(ctx, pr.title, W * 0.8).slice(0, 2).forEach((l, i) => ctx.fillText(l, W - W * 0.08, H * 0.1 + i * W * 0.08)); }
      // chips: the line that matches the voice; each one holds until the next
      const chips = (pr.chips || []).filter((c) => t >= c.at);
      if (chips.length) { const c = chips[chips.length - 1], k = ease((t - c.at) / 0.35), pop = 1 + 0.08 * Math.max(0, 1 - (t - c.at) / 0.25);
        ctx.textAlign = 'center'; ctx.font = font(440, W * 0.064, B.font);
        const tw = Math.min(ctx.measureText(c.text).width, W * 0.8), bw = tw + W * 0.1, bh = W * 0.12, y = H * (pr.title ? 0.2 : 0.14);
        ctx.save(); ctx.translate(W / 2, y + bh / 2); ctx.scale(pop * (0.85 + 0.15 * k), pop * (0.85 + 0.15 * k)); ctx.globalAlpha = alpha * k;
        ctx.shadowColor = 'rgba(0,0,0,0.25)'; ctx.shadowBlur = W * 0.02;
        ctx.fillStyle = c.red ? '#c0392b' : c.accent ? B.accent : B.navy; roundRect(ctx, -bw / 2, -bh / 2, bw, bh, bh / 2); ctx.fill(); ctx.shadowColor = 'transparent';
        ctx.fillStyle = c.accent ? B.charcoal : '#ffffff'; ctx.fillText(c.text, 0, bh * 0.2, W * 0.8); ctx.restore();
        if (c.sub) { ctx.globalAlpha = alpha * ease((t - c.at - 0.3) / 0.4); ctx.fillStyle = ink; ctx.font = font(200, W * 0.045, B.font); ctx.fillText(c.sub, W / 2, y + bh + W * 0.07); ctx.globalAlpha = alpha; } }
      // price tag hovering over the plot
      if (pr.price && t >= pr.price.at) { const q = pr.price, k = ease((t - q.at) / 0.4), f = ease((t - q.at) / (q.dur || 1.5));
        const val = Math.round(q.from + (q.to - q.from) * f), [x, y] = toScreen(0, 0, TH * 3.2);
        const txt = (q.prefix || '') + val + (q.suffix || ''); ctx.font = font(440, W * 0.07, B.font); ctx.textAlign = 'center';
        const bw = ctx.measureText(txt).width + W * 0.08, bh = W * 0.11, by = y - bh - Math.sin(t * 2) * W * 0.008;
        ctx.globalAlpha = alpha * k; ctx.fillStyle = '#ffffff'; ctx.shadowColor = 'rgba(0,0,0,0.25)'; ctx.shadowBlur = W * 0.02; roundRect(ctx, x - bw / 2, by, bw, bh, W * 0.025); ctx.fill(); ctx.shadowColor = 'transparent';
        ctx.fillStyle = B.navy; ctx.fillText(txt, x, by + bh * 0.72);
        if (q.label) { ctx.font = font(200, W * 0.04, B.font); ctx.fillStyle = ink; ctx.fillText(q.label, x, by - W * 0.025); } }
      // meter: what you pay today vs. what it is worth at the end, rising with the buildings
      if (pr.meter && t >= pr.meter.at[0]) { const m = pr.meter, x = W * 0.1, bw = W * 0.09, base = H * 0.82, top = H * 0.36;
        const ka = ease((t - m.at[0]) / 0.9), kb = ease((t - m.at[1]) / 1.2), kg = ease((t - m.at[2]) / 0.5);
        const ya = base - (base - top) * (m.a / m.b) * ka, yb = base - (base - top) * ((m.a / m.b) + (1 - m.a / m.b) * kb);
        ctx.fillStyle = 'rgba(34,41,68,0.15)'; roundRect(ctx, x, top, bw, base - top, W * 0.02); ctx.fill();
        ctx.fillStyle = B.accent; if (kb > 0) { roundRect(ctx, x, yb, bw, base - yb, W * 0.02); ctx.fill(); }
        ctx.fillStyle = B.navy; roundRect(ctx, x, ya, bw, base - ya, W * 0.02); ctx.fill();
        ctx.textAlign = 'left'; ctx.direction = 'rtl'; ctx.font = font(440, W * 0.045, B.font);
        const lab = (txt, y, col, k) => { if (k <= 0) return; ctx.globalAlpha = alpha * k; ctx.save(); ctx.direction = 'rtl'; ctx.textAlign = 'center';
          ctx.font = font(440, W * 0.045, B.font); const tw = ctx.measureText(txt).width, lx = x + bw + W * 0.03, bh2 = W * 0.08;
          ctx.fillStyle = '#ffffff'; ctx.shadowColor = 'rgba(0,0,0,0.2)'; ctx.shadowBlur = W * 0.015; roundRect(ctx, lx, y - bh2 / 2, tw + W * 0.05, bh2, bh2 / 2); ctx.fill(); ctx.shadowColor = 'transparent';
          ctx.fillStyle = B.navy; ctx.fillText(txt, lx + (tw + W * 0.05) / 2, y + W * 0.016); ctx.restore(); ctx.globalAlpha = alpha; };
        lab(m.a_label, ya, ink, ka); lab(m.b_label, yb, ink, kb);
        if (kg > 0) { ctx.globalAlpha = alpha * kg; ctx.fillStyle = 'rgba(227,163,59,0.35)'; ctx.fillRect(x - W * 0.02, yb, W * 0.012, ya - yb);
          ctx.font = font(440, W * 0.05, B.font); ctx.fillStyle = B.charcoal; const tw = ctx.measureText(m.gap_label).width;
          ctx.fillStyle = B.accent; roundRect(ctx, x + bw + W * 0.03, (ya + yb) / 2 - W * 0.05, tw + W * 0.06, W * 0.09, W * 0.045); ctx.fill();
          ctx.fillStyle = B.charcoal; ctx.save(); ctx.direction = 'rtl'; ctx.textAlign = 'center'; ctx.fillText(m.gap_label, x + bw + W * 0.03 + (tw + W * 0.06) / 2, (ya + yb) / 2 + W * 0.012); ctx.restore(); ctx.globalAlpha = alpha; } }
      // document cards that fly in and get a check mark
      (pr.docs || []).forEach((d, i) => { const k = ease((t - d.at) / 0.45); if (k <= 0) return;
        const bh = W * 0.11, y = H * 0.7 + i * (bh + W * 0.025), x = W * 0.08, bw = W * 0.84, slide = (1 - k) * W * 0.6;
        ctx.globalAlpha = alpha * k; ctx.shadowColor = 'rgba(0,0,0,0.2)'; ctx.shadowBlur = W * 0.02; ctx.fillStyle = '#ffffff'; roundRect(ctx, x + slide, y, bw, bh, W * 0.025); ctx.fill(); ctx.shadowColor = 'transparent';
        const ck = ease((t - d.at - 0.5) / 0.35), cx = x + slide + bw - W * 0.07, cyy = y + bh / 2;
        ctx.fillStyle = ck > 0 ? B.accent : '#d8d2c2'; ctx.beginPath(); ctx.arc(cx, cyy, W * 0.035, 0, Math.PI * 2); ctx.fill();
        if (ck > 0) { ctx.strokeStyle = B.charcoal; ctx.lineWidth = W * 0.008; ctx.beginPath(); ctx.moveTo(cx - W * 0.016, cyy); ctx.lineTo(cx - W * 0.004, cyy + W * 0.013 * ck); ctx.lineTo(cx + W * 0.018 * ck, cyy - W * 0.014 * ck); ctx.stroke(); }
        ctx.fillStyle = B.navy; ctx.textAlign = 'right'; ctx.font = font(440, W * 0.05, B.font); ctx.fillText(d.text, cx - W * 0.06, cyy + W * 0.017); ctx.globalAlpha = alpha; });
      // stamp
      if (pr.stamp && t >= pr.stamp.at) { const s = pr.stamp, k = ease((t - s.at) / 0.25), sc = 1.6 - 0.6 * k;
        ctx.save(); ctx.translate(W / 2, H * 0.5); ctx.rotate(-0.18); ctx.scale(sc, sc); ctx.globalAlpha = alpha * k;
        ctx.font = font(440, W * 0.1, B.font); ctx.textAlign = 'center'; const tw = ctx.measureText(s.text).width;
        ctx.shadowColor = 'rgba(0,0,0,0.35)'; ctx.shadowBlur = W * 0.03;
        ctx.fillStyle = s.red ? '#c0392b' : B.accent; roundRect(ctx, -tw / 2 - W * 0.06, -W * 0.105, tw + W * 0.12, W * 0.16, W * 0.03); ctx.fill(); ctx.shadowColor = 'transparent';
        ctx.strokeStyle = '#ffffff'; ctx.lineWidth = W * 0.006; roundRect(ctx, -tw / 2 - W * 0.04, -W * 0.085, tw + W * 0.08, W * 0.12, W * 0.022); ctx.stroke();
        ctx.fillStyle = '#ffffff'; ctx.fillText(s.text, 0, W * 0.012); ctx.restore(); }
      ctx.restore();
    },
    // market: supply shrinks, demand grows, the price climbs. Works under the presenter window (top-start).
    // props {at:[supply, demand, price], supply_label, demand_label, price_label, sub, sub_at}
    market(ctx, g, p, W, H, B) {
      const a0 = ease(p.inT / 0.35), out = ease(p.outT / 0.4), alpha = a0 * (1 - out), t = p.inT, pr = g.props || {};
      const at = pr.at || [0.2, 1.2, 2.5];
      ctx.save(); ctx.globalAlpha = alpha;
      const bg = ctx.createLinearGradient(0, 0, 0, H); bg.addColorStop(0, '#F3EEE3'); bg.addColorStop(1, '#E2DBC8'); ctx.fillStyle = bg; ctx.fillRect(0, 0, W, H);
      ctx.direction = 'rtl'; ctx.textAlign = 'center';
      const label = (txt, x, y, arrowUp, col, k) => { if (!txt || k <= 0) return; ctx.save(); ctx.globalAlpha = alpha * k; ctx.font = font(440, W * 0.075, B.font);
        const tw = ctx.measureText(txt).width, aw = W * 0.06; ctx.fillStyle = B.navy; ctx.fillText(txt, x + aw * 0.6, y);
        const ax = x - tw / 2 - aw * 0.2, bob = Math.sin(t * 5) * W * 0.008 * (arrowUp ? -1 : 1);
        ctx.fillStyle = col; ctx.beginPath();
        if (arrowUp) { ctx.moveTo(ax, y - W * 0.075 + bob); ctx.lineTo(ax + aw * 0.5, y - W * 0.03 + bob); ctx.lineTo(ax - aw * 0.5, y - W * 0.03 + bob); }
        else { ctx.moveTo(ax, y + bob); ctx.lineTo(ax + aw * 0.5, y - W * 0.045 + bob); ctx.lineTo(ax - aw * 0.5, y - W * 0.045 + bob); }
        ctx.fill(); ctx.fillRect(ax - aw * 0.13, arrowUp ? y - W * 0.035 + bob : y - W * 0.075 + bob, aw * 0.26, W * 0.035); ctx.restore(); };
      // 1. supply: a block of plots, most of them vanish
      const sx = W * 0.5, sy = H * 0.15, cell = W * 0.1, gap = W * 0.012;
      const keep = new Set([0, 5, 10]);
      for (let i = 0; i < 12; i++) { const r = Math.floor(i / 4), c = i % 4;
        const kin = ease((t - at[0] - i * 0.03) / 0.3), kout = keep.has(i) ? 0 : ease((t - at[0] - 0.4 - ((i * 7) % 12) * 0.08) / 0.25);
        const k = kin * (1 - kout); if (k <= 0.01) continue;
        const x = sx + c * (cell + gap) + cell / 2, y = sy + r * (cell + gap) + cell / 2, s = cell * (0.4 + 0.6 * k);
        ctx.fillStyle = kout > 0 ? `rgba(192,57,43,${0.4 + 0.6 * (1 - kout)})` : (i % 3 ? '#8DB36A' : '#A3C27C');
        roundRect(ctx, x - s / 2, y - s / 2, s, s, W * 0.012); ctx.fill();
        ctx.strokeStyle = 'rgba(60,90,40,0.35)'; ctx.lineWidth = W * 0.003; for (let l = -0.3; l <= 0.31; l += 0.2) { ctx.beginPath(); ctx.moveTo(x - s * 0.4, y + s * l); ctx.lineTo(x + s * 0.4, y + s * l); ctx.stroke(); } }
      label(pr.supply_label || 'היצע', sx + (cell + gap) * 2, sy + 3 * (cell + gap) + W * 0.08, false, '#c0392b', ease((t - at[0] - 0.3) / 0.4));
      // 2. demand: people keep arriving
      const dk = ease((t - at[1] + 0.1) / 0.3);
      if (dk > 0) { const n = Math.floor(clamp((t - at[1]) / 1.4, 0, 1) * 30), py0 = H * 0.465;
        for (let i = 0; i < 30; i++) { const k = ease((t - at[1] - i * 0.045) / 0.25); if (k <= 0 || i > n + 2) continue;
          const col = i % 10, row = Math.floor(i / 10), x = W * 0.12 + col * W * 0.084, y = py0 + row * W * 0.13 + Math.sin(t * 4 + i) * W * 0.006, s = W * 0.032 * k;
          ctx.fillStyle = i % 4 === 0 ? B.accent : B.navy; ctx.beginPath(); ctx.arc(x, y - s * 1.6, s, 0, Math.PI * 2); ctx.fill();
          ctx.beginPath(); ctx.ellipse(x, y + s * 0.6, s * 1.3, s * 1.6, 0, Math.PI, 0); ctx.fill(); }
        label(pr.demand_label || 'ביקוש', W / 2, py0 + W * 0.41, true, '#27ae60', dk); }
      // 3. the price: a line that keeps climbing with a big tag riding on it
      const pk = ease((t - at[2]) / 0.35);
      if (pk > 0) { const x0 = W * 0.1, x1 = W * 0.9, yb = H * 0.94, yt = H * 0.82, prog = clamp((t - at[2]) / 2.6, 0, 1);
        ctx.strokeStyle = 'rgba(34,41,68,0.15)'; ctx.lineWidth = W * 0.003; for (let i = 0; i < 4; i++) { const y = yb - i * (yb - yt) / 3; ctx.beginPath(); ctx.moveTo(x0, y); ctx.lineTo(x1, y); ctx.stroke(); }
        const pt = (f) => [x0 + (x1 - x0) * f, yb - (yb - yt) * (Math.pow(f, 1.6) * 0.92 + 0.04 * Math.sin(f * 20) * f)];
        ctx.strokeStyle = B.accent; ctx.lineWidth = W * 0.014; ctx.lineJoin = 'round'; ctx.beginPath();
        for (let i = 0; i <= 60; i++) { const f = (i / 60) * prog; const [x, y] = pt(f); i ? ctx.lineTo(x, y) : ctx.moveTo(x, y); } ctx.stroke();
        const [tx, ty] = pt(prog), txt = pr.price_label || 'המחיר עולה', pop = 1 + 0.15 * Math.max(0, 1 - (t - at[2]) / 0.3);
        ctx.font = font(440, W * 0.085, B.font); const tw = ctx.measureText(txt).width, bw = tw + W * 0.1, bh = W * 0.15;
        const bx = clamp(tx - bw / 2, W * 0.04, W * 0.96 - bw), by = ty - bh - W * 0.04;
        ctx.save(); ctx.translate(bx + bw / 2, by + bh / 2); ctx.scale(pop * pk, pop * pk); ctx.translate(-(bx + bw / 2), -(by + bh / 2));
        ctx.shadowColor = 'rgba(0,0,0,0.3)'; ctx.shadowBlur = W * 0.03; ctx.fillStyle = B.accent; roundRect(ctx, bx, by, bw, bh, bh / 2); ctx.fill(); ctx.shadowColor = 'transparent';
        ctx.fillStyle = B.charcoal; ctx.fillText(txt, bx + bw / 2, by + bh * 0.68); ctx.restore();
        ctx.fillStyle = B.navy; ctx.beginPath(); ctx.arc(tx, ty, W * 0.018, 0, Math.PI * 2); ctx.fill(); }
      if (pr.sub && t >= (pr.sub_at || 99)) { const k = ease((t - pr.sub_at) / 0.4); ctx.globalAlpha = alpha * k; ctx.fillStyle = B.navy; ctx.font = font(200, W * 0.055, B.font); ctx.fillText(pr.sub, W / 2, H * 0.98); }
      ctx.restore();
    },
    // ambient: a living dark background (soft moving light, rising sparks) for text-led moments.
    ambient(ctx, g, p, W, H, B) {
      const a = ease(p.inT / 0.5) * (1 - ease(p.outT / 0.4)), t = p.inT + g.start;
      ctx.save(); ctx.globalAlpha = a; ctx.fillStyle = B.navy; ctx.fillRect(0, 0, W, H);
      [[0.25, 0.55, 'rgba(227,163,59,0.35)'], [0.75, 0.8, 'rgba(90,120,200,0.35)'], [0.5, 0.95, 'rgba(227,163,59,0.25)']].forEach(([fx, fy, c], i) => {
        const x = W * (fx + 0.15 * Math.sin(t * 0.5 + i * 2)), y = H * (fy + 0.06 * Math.cos(t * 0.4 + i)), r = W * (0.6 + 0.1 * Math.sin(t + i));
        const gr = ctx.createRadialGradient(x, y, 0, x, y, r); gr.addColorStop(0, c); gr.addColorStop(1, 'rgba(0,0,0,0)'); ctx.fillStyle = gr; ctx.fillRect(0, 0, W, H); });
      for (let i = 0; i < 40; i++) { const f = ((t * 0.08 + i * 0.137) % 1), x = W * ((i * 0.618) % 1), y = H * (1.02 - f * 0.75);
        ctx.fillStyle = `rgba(255,214,140,${0.5 * Math.sin(f * Math.PI)})`; ctx.beginPath(); ctx.arc(x + Math.sin(t + i) * W * 0.01, y, W * 0.004 * (1 + (i % 3)), 0, Math.PI * 2); ctx.fill(); }
      ctx.restore();
    },
    // money: banknotes and coins rain from the sky (overlay, drawn over the presenter). props {count}
    money(ctx, g, p, W, H, B) {
      const out = ease(p.outT / 0.4), t = p.inT, n = (g.props && g.props.count) || 28;
      const rnd = (i) => { const x = Math.sin(i * 91.7 + 13.3) * 43758.5453; return x - Math.floor(x); };
      ctx.save(); ctx.globalAlpha = 1 - out;
      for (let i = 0; i < n; i++) {
        const delay = rnd(i) * 1.2, life = t - delay; if (life <= 0) continue;
        const coin = i % 4 === 0, speed = H * (0.28 + rnd(i + 5) * 0.22) * (coin ? 1.5 : 1);
        const y = -H * 0.08 + life * speed, x = W * rnd(i + 9) + Math.sin(life * (2 + rnd(i + 2) * 2) + i) * W * 0.05;
        if (y > H * 1.1) continue;
        ctx.save(); ctx.translate(x, y);
        if (coin) { const sq = Math.abs(Math.cos(life * 6 + i)); ctx.scale(Math.max(0.15, sq), 1);
          ctx.fillStyle = '#E3A33B'; ctx.beginPath(); ctx.arc(0, 0, W * 0.032, 0, Math.PI * 2); ctx.fill();
          ctx.strokeStyle = '#b97d1e'; ctx.lineWidth = W * 0.005; ctx.beginPath(); ctx.arc(0, 0, W * 0.024, 0, Math.PI * 2); ctx.stroke(); }
        else { ctx.rotate(Math.sin(life * 2.2 + i) * 0.7 + rnd(i) * 3); ctx.scale(1, 0.55 + 0.45 * Math.abs(Math.cos(life * 3 + i)));
          const bw = W * 0.15, bh = W * 0.075;
          ctx.shadowColor = 'rgba(0,0,0,0.25)'; ctx.shadowBlur = W * 0.01;
          ctx.fillStyle = i % 3 ? '#86b56a' : '#6fa0c8'; roundRect(ctx, -bw / 2, -bh / 2, bw, bh, W * 0.006); ctx.fill(); ctx.shadowColor = 'transparent';
          ctx.strokeStyle = 'rgba(255,255,255,0.6)'; ctx.lineWidth = W * 0.003; roundRect(ctx, -bw / 2 + W * 0.008, -bh / 2 + W * 0.008, bw - W * 0.016, bh - W * 0.016, W * 0.004); ctx.stroke();
          ctx.fillStyle = 'rgba(255,255,255,0.85)'; ctx.font = font(440, bh * 0.6, B.font); ctx.textAlign = 'center'; ctx.fillText('₪', 0, bh * 0.2); }
        ctx.restore();
      }
      ctx.restore();
    },
    // cards: documents that fly in one by one, get a stamp, then stack at the top. props {title, items:[{at, text, icon:'deed'|'deal'|'shield'}]}
    cards(ctx, g, p, W, H, B) {
      const a0 = ease(p.inT / 0.35), out = ease(p.outT / 0.4), alpha = a0 * (1 - out), t = p.inT, pr = g.props || {};
      const items = pr.items || [];
      ctx.save(); ctx.globalAlpha = alpha;
      const bg = ctx.createLinearGradient(0, 0, 0, H); bg.addColorStop(0, '#F3EEE3'); bg.addColorStop(1, '#E2DBC8'); ctx.fillStyle = bg; ctx.fillRect(0, 0, W, H);
      ctx.strokeStyle = 'rgba(34,41,68,0.06)'; ctx.lineWidth = W * 0.004;
      for (let i = -20; i < 40; i++) { const x = (i * W * 0.08 + t * W * 0.03) % (W * 2.4) - W * 0.4; ctx.beginPath(); ctx.moveTo(x, 0); ctx.lineTo(x - H * 0.5, H); ctx.stroke(); }
      if (pr.title && p.inT >= (pr.title_at || 0)) { ctx.save(); ctx.globalAlpha *= ease((p.inT - (pr.title_at || 0)) / 0.4); ctx.fillStyle = B.navy; ctx.direction = 'rtl'; ctx.textAlign = 'right'; ctx.font = font(440, W * 0.068, B.font); ctx.fillText(pr.title, W - W * 0.08, H * 0.1); ctx.restore(); }   // title_at: appears when said
      const icon = (kind, cx, cy, s) => {
        ctx.save(); ctx.translate(cx, cy);
        if (kind === 'deed') { ctx.fillStyle = '#ffffff'; ctx.strokeStyle = B.navy; ctx.lineWidth = s * 0.04; roundRect(ctx, -s * 0.32, -s * 0.42, s * 0.64, s * 0.84, s * 0.05); ctx.fill(); ctx.stroke();
          ctx.fillStyle = 'rgba(34,41,68,0.35)'; for (let i = 0; i < 5; i++) ctx.fillRect(-s * 0.22, -s * 0.28 + i * s * 0.12, s * (i % 2 ? 0.3 : 0.44), s * 0.035);
          ctx.fillStyle = '#c0392b'; ctx.beginPath(); ctx.arc(s * 0.16, s * 0.28, s * 0.11, 0, Math.PI * 2); ctx.fill(); }
        else if (kind === 'deal') { ctx.fillStyle = B.navy; [-1, 1].forEach((d) => { ctx.beginPath(); ctx.arc(d * s * 0.26, -s * 0.2, s * 0.12, 0, Math.PI * 2); ctx.fill(); ctx.beginPath(); ctx.ellipse(d * s * 0.26, s * 0.16, s * 0.18, s * 0.22, 0, Math.PI, 0); ctx.fill(); });
          ctx.strokeStyle = B.accent; ctx.lineWidth = s * 0.06; ctx.beginPath(); ctx.moveTo(-s * 0.1, s * 0.05); ctx.lineTo(s * 0.1, s * 0.05); ctx.stroke(); }
        else { ctx.fillStyle = B.navy; ctx.beginPath(); ctx.moveTo(0, -s * 0.42); ctx.lineTo(s * 0.34, -s * 0.28); ctx.quadraticCurveTo(s * 0.32, s * 0.24, 0, s * 0.44); ctx.quadraticCurveTo(-s * 0.32, s * 0.24, -s * 0.34, -s * 0.28); ctx.closePath(); ctx.fill();
          ctx.strokeStyle = B.accent; ctx.lineWidth = s * 0.07; ctx.beginPath(); ctx.moveTo(-s * 0.14, 0); ctx.lineTo(-s * 0.02, s * 0.12); ctx.lineTo(s * 0.17, -s * 0.12); ctx.stroke(); }
        ctx.restore(); };
      items.forEach((it, i) => {
        const k = ease((t - it.at) / 0.45); if (k <= 0) return;
        const next = items[i + 1], kd = next ? ease((t - next.at + 0.1) / 0.5) : 0;
        // big card in the middle, then it docks as a small card at the top
        const bw = W * (0.76 - 0.5 * kd), bh = W * (0.62 - 0.42 * kd);
        const dockX = W - W * 0.08 - (i + 1) * W * 0.27 + W * 0.01, dockY = H * 0.15;
        const cx = (W / 2) * (1 - kd) + (dockX + W * 0.13) * kd, cy = (H * 0.52 + (1 - k) * H * 0.4) * (1 - kd) + (dockY + bh / 2) * kd;
        ctx.save(); ctx.translate(cx, cy); ctx.rotate((1 - k) * 0.25 + Math.sin(t * 1.2 + i) * 0.012 * (1 - kd));
        ctx.shadowColor = 'rgba(0,0,0,0.25)'; ctx.shadowBlur = W * 0.04; ctx.fillStyle = '#ffffff'; roundRect(ctx, -bw / 2, -bh / 2, bw, bh, W * 0.03); ctx.fill(); ctx.shadowColor = 'transparent';
        icon(it.icon || 'deed', 0, -bh * 0.12, bh * 0.55);
        if (kd < 0.6) { ctx.globalAlpha = alpha * (1 - kd / 0.6); ctx.fillStyle = B.navy; ctx.direction = 'rtl'; ctx.textAlign = 'center'; ctx.font = font(440, W * 0.058, B.font);
          wrapLines(ctx, it.text, bw * 0.86).slice(0, 2).forEach((l, j) => ctx.fillText(l, 0, bh * 0.3 + j * W * 0.07)); ctx.globalAlpha = alpha; }   // docked cards keep only the icon and the check
        const ks = ease((t - it.at - 0.7) / 0.25);   // the stamp
        if (ks > 0) { const sc = 1.8 - 0.8 * ks, r = bh * 0.16; ctx.save(); ctx.translate(bw * 0.32, -bh * 0.3); ctx.scale(sc, sc); ctx.globalAlpha = alpha * ks;
          ctx.fillStyle = B.accent; ctx.beginPath(); ctx.arc(0, 0, r, 0, Math.PI * 2); ctx.fill(); ctx.strokeStyle = B.charcoal; ctx.lineWidth = r * 0.22;
          ctx.beginPath(); ctx.moveTo(-r * 0.45, 0); ctx.lineTo(-r * 0.1, r * 0.35); ctx.lineTo(r * 0.5, -r * 0.35); ctx.stroke(); ctx.restore(); }
        ctx.restore();
      });
      ctx.restore();
    },
    // gap: the planning line runs ahead, the price line lags behind; the gap between them lights up. props {title, title_at, at:[plan, price, gap], plan_label, price_label, gap_label}
    gap(ctx, g, p, W, H, B) {
      const a0 = ease(p.inT / 0.3), out = ease(p.outT / 0.4), alpha = a0 * (1 - out), t = p.inT, pr = g.props || {}, at = pr.at || [0.1, 0.8, 1.8];
      ctx.save(); ctx.globalAlpha = alpha; ctx.fillStyle = B.navy; ctx.fillRect(0, 0, W, H);
      const gl = ctx.createRadialGradient(W * (0.5 + 0.2 * Math.sin(t * 0.6)), H * 0.55, 0, W * 0.5, H * 0.55, W * 0.9); gl.addColorStop(0, 'rgba(227,163,59,0.18)'); gl.addColorStop(1, 'rgba(0,0,0,0)'); ctx.fillStyle = gl; ctx.fillRect(0, 0, W, H);
      const x0 = W * 0.1, x1 = W * 0.9, yb = H * 0.78, yt = H * 0.34;
      ctx.strokeStyle = 'rgba(255,255,255,0.12)'; ctx.lineWidth = W * 0.003; for (let i = 0; i < 5; i++) { const y = yb - i * (yb - yt) / 4; ctx.beginPath(); ctx.moveTo(x0, y); ctx.lineTo(x1, y); ctx.stroke(); }
      const plan = (f) => yb - (yb - yt) * (1 - Math.pow(1 - f, 2.2)), price = (f) => yb - (yb - yt) * Math.pow(f, 2.4) * 0.95;
      const pp = clamp((t - at[0]) / 1.6, 0, 1), qp = clamp((t - at[1]) / 2.4, 0, 1), gp = ease((t - at[2]) / 0.6);
      if (gp > 0) { ctx.fillStyle = `rgba(227,163,59,${0.3 * gp})`; ctx.beginPath(); const n = 50, m = Math.min(pp, qp);
        for (let i = 0; i <= n; i++) { const f = (i / n) * m, x = x0 + (x1 - x0) * f; i ? ctx.lineTo(x, plan(f)) : ctx.moveTo(x, plan(f)); }
        for (let i = n; i >= 0; i--) { const f = (i / n) * m, x = x0 + (x1 - x0) * f; ctx.lineTo(x, price(f)); } ctx.closePath(); ctx.fill(); }
      const line = (fn, prog, col, w) => { ctx.strokeStyle = col; ctx.lineWidth = w; ctx.lineJoin = 'round'; ctx.beginPath(); for (let i = 0; i <= 60; i++) { const f = (i / 60) * prog, x = x0 + (x1 - x0) * f; i ? ctx.lineTo(x, fn(f)) : ctx.moveTo(x, fn(f)); } ctx.stroke();
        const xf = x0 + (x1 - x0) * prog; ctx.fillStyle = col; ctx.beginPath(); ctx.arc(xf, fn(prog), w * 1.3 * (1 + 0.15 * Math.sin(t * 6)), 0, Math.PI * 2); ctx.fill(); return [xf, fn(prog)]; };
      const pill = (txt, x, y, bgc, fg) => { ctx.font = font(440, W * 0.048, B.font); ctx.direction = 'rtl'; ctx.textAlign = 'center'; const tw = ctx.measureText(txt).width, bw = tw + W * 0.06, bh = W * 0.085;
        const bx = clamp(x - bw / 2, W * 0.04, W * 0.96 - bw); ctx.fillStyle = bgc; roundRect(ctx, bx, y - bh / 2, bw, bh, bh / 2); ctx.fill(); ctx.fillStyle = fg; ctx.fillText(txt, bx + bw / 2, y + bh * 0.2); };
      if (pp > 0) { const [x, y] = line(plan, pp, '#ffffff', W * 0.012); if (pr.plan_label) pill(pr.plan_label, x, y - W * 0.08, '#ffffff', B.navy); }
      if (qp > 0) { const [x, y] = line(price, qp, B.accent, W * 0.012); if (pr.price_label) pill(pr.price_label, x, y + W * 0.08, B.accent, B.charcoal); }
      if (gp > 0 && pr.gap_label) { const f = Math.min(pp, qp) * 0.6, x = x0 + (x1 - x0) * f; ctx.globalAlpha = alpha * gp; pill(pr.gap_label, x, (plan(f) + price(f)) / 2, 'rgba(20,24,40,0.85)', B.accent); ctx.globalAlpha = alpha; }
      if (pr.title) { ctx.globalAlpha = alpha * ease((t - (pr.title_at || 0)) / 0.35); sceneTitle(ctx, pr.title, W, H, B); }
      ctx.restore();
    },
    // queue: a "for sale" sign with an empty queue (rope barriers, nobody waiting), a tumbleweed rolls by. Overlay. props {at, sign, label}
    queue(ctx, g, p, W, H, B) {
      const k = ease((p.inT - (g.props.at || 0)) / 0.5), out = ease(p.outT / 0.4), t = p.inT; if (k <= 0) return;
      ctx.save(); ctx.globalAlpha = k * (1 - out);
      const base = H * 0.9, y = base + (1 - k) * H * 0.1;
      ctx.fillStyle = 'rgba(20,24,40,0.55)'; roundRect(ctx, W * 0.05, y - W * 0.42, W * 0.9, W * 0.46, W * 0.04); ctx.fill();
      // sign
      const sx = W * 0.8; ctx.fillStyle = '#8a6a44'; ctx.fillRect(sx - W * 0.008, y - W * 0.32, W * 0.016, W * 0.3);
      ctx.save(); ctx.translate(sx, y - W * 0.32); ctx.rotate(Math.sin(t * 2) * 0.04); ctx.fillStyle = '#c0392b'; roundRect(ctx, -W * 0.12, -W * 0.02, W * 0.24, W * 0.1, W * 0.012); ctx.fill();
      ctx.fillStyle = '#ffffff'; ctx.font = font(440, W * 0.045, B.font); ctx.direction = 'rtl'; ctx.textAlign = 'center'; ctx.fillText(g.props.sign || 'למכירה', 0, W * 0.05); ctx.restore();
      // empty queue: stanchions and a sagging rope
      const posts = [W * 0.64, W * 0.46, W * 0.28, W * 0.1].map((x) => x + W * 0.02);
      posts.forEach((x, i) => { ctx.fillStyle = '#d9b26a'; ctx.fillRect(x - W * 0.008, y - W * 0.14, W * 0.016, W * 0.13); ctx.beginPath(); ctx.ellipse(x, y - W * 0.005, W * 0.03, W * 0.01, 0, 0, Math.PI * 2); ctx.fill();
        if (i) { ctx.strokeStyle = '#c0392b'; ctx.lineWidth = W * 0.008; ctx.beginPath(); ctx.moveTo(posts[i - 1], y - W * 0.12); ctx.quadraticCurveTo((posts[i - 1] + x) / 2, y - W * 0.07 + Math.sin(t * 2 + i) * W * 0.004, x, y - W * 0.12); ctx.stroke(); } });
      // tumbleweed
      const tx = W * 1.1 - ((t * 0.22) % 1.4) * W, ty = y - W * 0.05 - Math.abs(Math.sin(t * 5)) * W * 0.03;
      ctx.save(); ctx.translate(tx, ty); ctx.rotate(-t * 5); ctx.strokeStyle = '#b8956a'; ctx.lineWidth = W * 0.004;
      for (let i = 0; i < 7; i++) { ctx.beginPath(); ctx.ellipse(0, 0, W * 0.035, W * 0.02, i * 0.45, 0, Math.PI * 2); ctx.stroke(); } ctx.restore();
      if (g.props.label) { const kl = ease((p.inT - (g.props.at || 0) - 0.6) / 0.4); ctx.globalAlpha = k * kl * (1 - out); ctx.fillStyle = '#ffffff'; ctx.font = font(440, W * 0.055, B.font); ctx.direction = 'rtl'; ctx.textAlign = 'center'; ctx.fillText(g.props.label, W * 0.42, y - W * 0.27); }
      ctx.restore();
    },
    // ===== scenes made for "רובע הים" (2026-12-13). Every text sits on a solid pill (contrast) and is fitted inside the frame. =====
    // shore: side view of a coast: sea, beach, open land with a plot, a town on the horizon. props {mode:'day'|'dusk', plot_at, chips:[{at, text, accent}], marks}
    shore(ctx, g, p, W, H, B) {
      const t = p.inT, a = ease(g.start <= 0 ? 1 : t / 0.4) * (1 - ease(p.outT / 0.4)), pr = g.props || {}, dusk = pr.mode === 'dusk';
      ctx.save(); ctx.globalAlpha = a;
      const hz = H * 0.5, pan = Math.sin(t * 0.25) * W * 0.03 - t * W * 0.004;
      const sky = ctx.createLinearGradient(0, 0, 0, hz);
      if (dusk) { sky.addColorStop(0, '#1d2340'); sky.addColorStop(0.6, '#5a4a6a'); sky.addColorStop(1, '#f0a35e'); }
      else { sky.addColorStop(0, '#9cc6e6'); sky.addColorStop(1, '#eaf2f4'); }
      ctx.fillStyle = sky; ctx.fillRect(0, 0, W, hz + 2);
      // sun
      const sx = W * 0.2 + pan * 0.3, sy = dusk ? hz - W * 0.06 : H * 0.14;
      const sg = ctx.createRadialGradient(sx, sy, 0, sx, sy, W * 0.3); sg.addColorStop(0, dusk ? 'rgba(255,190,110,0.9)' : 'rgba(255,250,220,0.9)'); sg.addColorStop(1, 'rgba(255,255,255,0)');
      ctx.fillStyle = sg; ctx.fillRect(0, 0, W, hz); ctx.fillStyle = dusk ? '#ffb46a' : '#fff6d8'; ctx.beginPath(); ctx.arc(sx, sy, W * 0.055, 0, Math.PI * 2); ctx.fill();
      // birds
      ctx.strokeStyle = dusk ? 'rgba(30,30,40,0.6)' : 'rgba(40,50,70,0.5)'; ctx.lineWidth = W * 0.004;
      for (let i = 0; i < 4; i++) { const bx = ((t * 0.05 + i * 0.23) % 1.2) * W - W * 0.1, by = H * (0.12 + i * 0.035) + Math.sin(t * 3 + i) * W * 0.006, s = W * 0.018;
        ctx.beginPath(); ctx.moveTo(bx - s, by); ctx.quadraticCurveTo(bx - s / 2, by - s * 0.6 * (1 + 0.4 * Math.sin(t * 8 + i)), bx, by); ctx.quadraticCurveTo(bx + s / 2, by - s * 0.6 * (1 + 0.4 * Math.sin(t * 8 + i)), bx + s, by); ctx.stroke(); }
      // sea (whole lower band), then the land wedge from the shoreline to the right
      const sea = ctx.createLinearGradient(0, hz, 0, H); sea.addColorStop(0, dusk ? '#4a5a7a' : '#5fa4c4'); sea.addColorStop(1, dusk ? '#1f2a48' : '#1f6f93');
      ctx.fillStyle = sea; ctx.fillRect(0, hz, W, H - hz);
      if (dusk) { ctx.fillStyle = 'rgba(255,180,100,0.35)'; for (let i = 0; i < 14; i++) { const y = hz + (i + 1) * W * 0.03, w = W * (0.06 + i * 0.012); ctx.fillRect(sx - w / 2 + Math.sin(t * 2 + i) * W * 0.01, y, w, W * 0.006); } }
      ctx.strokeStyle = 'rgba(255,255,255,0.35)'; ctx.lineWidth = W * 0.004;
      for (let i = 0; i < 16; i++) { const f = Math.pow(i / 16, 1.7), y = hz + f * (H - hz) + 4, ph = t * 1.4 + i;
        ctx.beginPath(); for (let x = -W * 0.1; x <= W * 0.6; x += W * 0.02) { const yy = y + Math.sin(x / (W * 0.05) + ph) * (2 + f * 8); x < -W * 0.09 ? ctx.moveTo(x, yy) : ctx.lineTo(x, yy); } ctx.stroke(); }
      const shoreAt = (y) => W * 0.36 + pan - (y - hz) / (H - hz) * W * 0.36;   // shoreline x for a height y
      // foam line
      ctx.fillStyle = 'rgba(255,255,255,0.7)'; ctx.beginPath(); ctx.moveTo(shoreAt(hz), hz);
      for (let y = hz; y <= H; y += 10) ctx.lineTo(shoreAt(y) - W * 0.012 - Math.sin(y / 30 + t * 3) * W * 0.008, y);
      ctx.lineTo(shoreAt(H), H); ctx.closePath(); ctx.fill();
      // sand + land
      ctx.fillStyle = dusk ? '#c9a77a' : '#ead7a8'; ctx.beginPath(); ctx.moveTo(shoreAt(hz), hz); ctx.lineTo(W + 10, hz); ctx.lineTo(W + 10, H); ctx.lineTo(shoreAt(H), H); ctx.closePath(); ctx.fill();
      const land = (y) => shoreAt(y) + W * 0.06 + (y - hz) / (H - hz) * W * 0.22;
      ctx.fillStyle = dusk ? '#7d8a5c' : '#a8be7c'; ctx.beginPath(); ctx.moveTo(land(hz), hz); ctx.lineTo(W + 10, hz); ctx.lineTo(W + 10, H); ctx.lineTo(land(H), H); ctx.closePath(); ctx.fill();
      // field rows in perspective
      ctx.strokeStyle = dusk ? 'rgba(40,50,30,0.25)' : 'rgba(80,110,50,0.25)'; ctx.lineWidth = W * 0.003;
      for (let i = 1; i < 14; i++) { const y = hz + Math.pow(i / 14, 1.6) * (H - hz); ctx.beginPath(); ctx.moveTo(land(y), y); ctx.lineTo(W, y); ctx.stroke(); }
      // town on the horizon (right)
      for (let i = 0; i < 16; i++) { const bw = W * (0.03 + (i * 37 % 5) * 0.006), bh = W * (0.04 + (i * 53 % 7) * 0.014), bx = W * 0.6 + i * W * 0.026 + pan * 0.5;
        ctx.fillStyle = dusk ? '#2a3150' : '#b9c2cc'; ctx.fillRect(bx, hz - bh, bw, bh);
        if (dusk) { ctx.fillStyle = 'rgba(255,210,130,0.85)'; for (let wy = hz - bh + W * 0.01; wy < hz - W * 0.008; wy += W * 0.014) for (let wx = bx + W * 0.006; wx < bx + bw - W * 0.006; wx += W * 0.01) if ((wx * 7 + wy * 3) % 5 < 2.6) ctx.fillRect(wx, wy, W * 0.004, W * 0.005); } }
      // the plot
      if (pr.plot_at != null && t >= pr.plot_at) {
        const k = ease((t - pr.plot_at) / 0.6), y0 = hz + (H - hz) * 0.18, y1 = hz + (H - hz) * 0.42, x0 = land(y0) + W * 0.04, x1 = land(y1) + W * 0.05;
        ctx.save(); ctx.globalAlpha = a * k; ctx.fillStyle = 'rgba(227,163,59,0.35)'; ctx.strokeStyle = B.accent; ctx.lineWidth = W * 0.008; ctx.setLineDash([W * 0.02, W * 0.012]); ctx.lineDashOffset = -t * 40;
        ctx.beginPath(); ctx.moveTo(x0, y0); ctx.lineTo(x0 + W * 0.3, y0); ctx.lineTo(x1 + W * 0.42, y1); ctx.lineTo(x1, y1); ctx.closePath(); ctx.fill(); ctx.stroke(); ctx.restore();
      }
      // scrim: a dark band so closing lines over the beach keep their contrast
      if (pr.scrim) { const [y0, y1] = pr.scrim, gr = ctx.createLinearGradient(0, H * y0 - H * 0.06, 0, H * y1 + H * 0.06); gr.addColorStop(0, 'rgba(20,24,40,0)'); gr.addColorStop(0.25, 'rgba(20,24,40,0.62)'); gr.addColorStop(0.75, 'rgba(20,24,40,0.62)'); gr.addColorStop(1, 'rgba(20,24,40,0)');
        ctx.fillStyle = gr; ctx.fillRect(0, H * y0 - H * 0.06, W, H * (y1 - y0) + H * 0.12); }
      pillChips(ctx, W, H, B, pr.chips, t, a, H * 0.83);
      ctx.restore();
    },
    // opener3d: the opening hook. Starts as the shore (thumbnail), the camera dives into 3D over the plot,
    // a new building rises, a family walks in, "your apartment" lights up, a price tag fills to half, then a
    // chart of two lines (capital market vs land), and a pull back.
    // props {shore_until, build_at, family_at, home_at, price_at, chart_at, chart_out, back_at, chips, home_text, price_text, half_text, red_text, gold_text}
    opener3d(ctx, g, p, W, H, B) {
      const t = p.inT, a = ease(g.start <= 0 ? 1 : t / 0.4) * (1 - ease(p.outT / 0.4)), pr = g.props || {};
      const su = pr.shore_until == null ? 2.1 : pr.shore_until, k3 = ease((t - su) / 0.9);
      ctx.save(); ctx.globalAlpha = a;
      if (k3 < 1) TEMPLATES.shore(ctx, { start: g.start, props: { mode: 'day', plot_at: pr.plot_at == null ? 1.2 : pr.plot_at } }, { inT: t, outT: 0 }, W, H, B);
      if (k3 > 0) {
        ctx.save(); ctx.globalAlpha = a * k3;
        const bk = pr.back_at == null ? 99 : pr.back_at, back = ease((t - bk) / 1.8);
        const T = 0.75 + 0.5 * k3 - 0.12 * back, sT = Math.sin(T), cT = Math.cos(T), Dd = W * 1.6;
        const th = -0.6 + 0.75 * ease((t - su) / 13) + 0.03 * Math.sin(t * 0.5), ct = Math.cos(th), st = Math.sin(th);
        const ppk = W * 0.15 * (0.75 + 0.25 * k3) * (1 - 0.38 * back), cx = W * 0.5, cy = H * 0.6 - H * 0.05 * back;
        const PJ = (x, y, h) => { const ur = x * ct - y * st, vr = x * st + y * ct, s = Dd / Math.max(Dd * 0.08, Dd + vr * ppk * sT);
          return [cx + ur * ppk * s, cy - vr * ppk * cT * s - (h || 0) * ppk * s * sT, s]; };
        const vrOf = (x, y) => x * st + y * ct;
        const camD = -Dd / Math.max(0.05, sT) / ppk, camX = camD * st, camY = camD * ct;
        const poly = (pts, fill, stroke) => { ctx.beginPath(); pts.forEach(([x, y], i) => i ? ctx.lineTo(x, y) : ctx.moveTo(x, y)); ctx.closePath(); if (fill) { ctx.fillStyle = fill; ctx.fill(); } if (stroke) { ctx.strokeStyle = stroke; ctx.stroke(); } };
        const quad = (x0, y0, x1, y1, h, fill) => poly([PJ(x0, y0, h), PJ(x1, y0, h), PJ(x1, y1, h), PJ(x0, y1, h)], fill);
        // sky + ground
        const hz = cy - Dd * cT / Math.max(0.01, sT);
        const sk = ctx.createLinearGradient(0, Math.min(hz, H * 0.3) - H * 0.3, 0, Math.max(0, hz)); sk.addColorStop(0, '#9cc6e6'); sk.addColorStop(1, '#eef3f2');
        ctx.fillStyle = sk; ctx.fillRect(0, 0, W, H); 
        quad(-2.6, -14, 14, 14, 0, '#a8be7c');
        quad(-3.1, -14, -2.6, 14, 0, '#ead7a8');
        quad(-16, -14, -3.1, 14, 0, '#3f93b8');
        ctx.strokeStyle = 'rgba(255,255,255,0.35)'; ctx.lineWidth = W * 0.003;
        for (let i = 0; i < 18; i++) { const x = -3.25 - ((i * 0.45 + t * 0.35) % 8); ctx.beginPath(); for (let y = -10; y <= 10; y += 0.5) { const [sx, sy] = PJ(x + Math.sin(y * 1.3 + i + t) * 0.05, y, 0); y === -10 ? ctx.moveTo(sx, sy) : ctx.lineTo(sx, sy); } ctx.stroke(); }
        ctx.strokeStyle = 'rgba(80,110,50,0.25)'; for (let y = -10; y <= 10; y += 0.8) { const [x0, y0] = PJ(-2.6, y, 0), [x1, y1] = PJ(14, y, 0); ctx.beginPath(); ctx.moveTo(x0, y0); ctx.lineTo(x1, y1); ctx.stroke(); }
        // road along the plot
        quad(2.2, -10, 2.7, 10, 0, '#c9ccc4');
        // the plot: gold, blinking until the building rises
        const ba = pr.build_at == null ? 99 : pr.build_at, bt = t - ba;
        const blink = 0.35 + 0.25 * Math.sin(t * 6) * (1 - ease(bt / 0.6));
        ctx.save(); ctx.lineWidth = W * 0.008; ctx.setLineDash([W * 0.02, W * 0.012]); ctx.lineDashOffset = -t * 40;
        poly([PJ(-1.2, -1.4, 0), PJ(1.6, -1.4, 0), PJ(1.6, 1.4, 0), PJ(-1.2, 1.4, 0)], `rgba(227,163,59,${blink})`, B.accent); ctx.restore();
        // buildings: the city east of the road, and the new building on the plot (floor by floor); far ones first
        const items = [];
        for (let i = 0; i < 5; i++) for (let j = -6; j <= 6; j++) { const r = Math.abs(Math.sin(i * 12.7 + j * 3.1) * 999) % 1, x = 3.2 + i * 1.1, y = j * 1.2;
          if (PJ(x + 0.4, y, 0)[2] < 1.15) items.push({ x0: x, y0: y - 0.4, x1: x + 0.8, y1: y + 0.4, h: 0.6 + r * 1.4, kind: 'city' }); }
        const FL = 9, fh = 0.34, X0 = -0.4, X1 = 0.8, Y0 = -0.7, Y1 = 0.7;
        const floors = bt <= 0 ? 0 : Math.min(FL, bt / 2.2 * FL);
        if (floors > 0) items.push({ x0: X0, y0: Y0, x1: X1, y1: Y1, h: fh * floors, kind: 'new' });
        items.sort((m, n) => vrOf((n.x0 + n.x1) / 2, (n.y0 + n.y1) / 2) - vrOf((m.x0 + m.x1) / 2, (m.y0 + m.y1) / 2));
        const faces = (b, top, side, front, win) => { const { x0, y0, x1, y1, h } = b, F = [];
          if (camY < y0) F.push([[x0, y0], [x1, y0], side]); if (camY > y1) F.push([[x1, y1], [x0, y1], side]);
          if (camX < x0) F.push([[x0, y1], [x0, y0], front]); if (camX > x1) F.push([[x1, y0], [x1, y1], front]);
          F.forEach(([[ax, ay], [bx, by], col]) => { poly([PJ(ax, ay, 0), PJ(bx, by, 0), PJ(bx, by, h), PJ(ax, ay, h)], col);
            if (win) { const nf = Math.floor(h / fh + 1e-6); for (let f = 0; f < nf; f++) for (let c = 0; c < 4; c++) { const u0 = 0.12 + c * 0.21, u1 = u0 + 0.12, z0 = f * fh + fh * 0.3, z1 = z0 + fh * 0.45;
              const L = (u, z) => PJ(ax + (bx - ax) * u, ay + (by - ay) * u, z); poly([L(u0, z0), L(u1, z0), L(u1, z1), L(u0, z1)], win); } } });
          poly([PJ(x0, y0, h), PJ(x1, y0, h), PJ(x1, y1, h), PJ(x0, y1, h)], top); return F; };
        let homeFace = null;
        items.forEach((b) => { if (b.kind === 'city') faces(b, '#d4d9e1', '#aab2c0', '#bcc3cf', null);
          else { const F = faces(b, '#ffffff', '#a9b4c6', '#d3dae6', 'rgba(70,95,130,0.55)'); homeFace = F[0];
            // the slab being poured: a gold edge on the top floor while it grows
            if (floors < FL) { ctx.save(); ctx.strokeStyle = B.accent; ctx.lineWidth = W * 0.006; poly([PJ(X0, Y0, b.h), PJ(X1, Y0, b.h), PJ(X1, Y1, b.h), PJ(X0, Y1, b.h)], null, B.accent); ctx.restore(); } } });
        // the family walks from the beach to the door
        const fa = pr.family_at == null ? 99 : pr.family_at, fk = ease((t - fa) / 2.6);
        if (t >= fa) { const door = [X0 + (X1 - X0) * 0.5, Y0 - 0.05];
          [[0, 0.30, '#2e5c8a'], [0.32, 0.28, '#c0392b'], [0.62, 0.19, '#16a085'], [0.86, 0.16, '#e3a33b']].forEach(([off, hh, col], i) => {
            const k = clamp(fk * 1.25 - off * 0.25, 0, 1), x = -2.4 + (door[0] + 2.4) * k + off * 0.28 * (1 - k), y = -2.6 + (door[1] + 2.6) * k - off * 0.18, [px, py, s] = PJ(x, y, 0);
            const ph = ppk * s * sT * hh * 2.0, bob = k < 1 ? Math.abs(Math.sin(t * 9 + i)) * ph * 0.05 : 0;
            ctx.save(); ctx.globalAlpha *= ease((t - fa) / 0.4); ctx.fillStyle = col; roundRect(ctx, px - ph * 0.18, py - ph * 0.78 - bob, ph * 0.36, ph * 0.5, ph * 0.12); ctx.fill();
            ctx.strokeStyle = col; ctx.lineWidth = ph * 0.1; ctx.lineCap = 'round'; const sw = k < 1 ? Math.sin(t * 9 + i) * ph * 0.1 : 0;
            ctx.beginPath(); ctx.moveTo(px - ph * 0.08, py - ph * 0.3 - bob); ctx.lineTo(px - ph * 0.08 + sw, py); ctx.moveTo(px + ph * 0.08, py - ph * 0.3 - bob); ctx.lineTo(px + ph * 0.08 - sw, py); ctx.stroke();
            ctx.fillStyle = '#f2c9a0'; ctx.beginPath(); ctx.arc(px, py - ph * 0.92 - bob, ph * 0.13, 0, Math.PI * 2); ctx.fill(); ctx.restore(); }); }
        // "your apartment": one window lights up with a pin
        const ha = pr.home_at == null ? 99 : pr.home_at, hk = ease((t - ha) / 0.5);
        if (hk > 0 && homeFace) { const [[ax, ay], [bx, by]] = homeFace, z0 = fh * 5 + fh * 0.3, z1 = z0 + fh * 0.45, L = (u, z) => PJ(ax + (bx - ax) * u, ay + (by - ay) * u, z);
          ctx.save(); ctx.globalAlpha *= hk; ctx.shadowColor = '#ffd27a'; ctx.shadowBlur = W * 0.04 * (0.7 + 0.3 * Math.sin(t * 5)); poly([L(0.33, z0), L(0.45, z0), L(0.45, z1), L(0.33, z1)], '#ffd27a'); ctx.restore();
          const [qx, qy] = L(0.39, z1 + fh * 0.2), drop = (1 - hk) * W * 0.08, pr2 = W * 0.03;
          ctx.save(); ctx.globalAlpha *= hk; ctx.fillStyle = B.accent; ctx.beginPath(); ctx.arc(qx, qy - pr2 * 2.2 - drop, pr2, Math.PI, 0); ctx.lineTo(qx, qy - drop); ctx.closePath(); ctx.fill();
          ctx.fillStyle = '#fff'; ctx.beginPath(); ctx.arc(qx, qy - pr2 * 2.2 - drop, pr2 * 0.4, 0, Math.PI * 2); ctx.fill(); ctx.restore();
          pill(ctx, W, B, pr.home_text || 'הדירה שלכם', qx, qy - pr2 * 4.3 - drop, W * 0.048, { alpha: a * k3 * hk * (1 - ease((t - (pr.chart_at || 99)) / 0.4)) }); }
        // price tag swinging next to the building, and a bar that fills only to its half
        const pa = pr.price_at == null ? 99 : pr.price_at, pk = ease((t - pa) / 0.5) * (1 - ease((t - (pr.chart_at || 99) - 0.2) / 0.4));
        if (pk > 0) { const tx = W * 0.25, ty = H * 0.47, ang = Math.sin(t * 2.2) * 0.12 * (1 + (1 - pk) * 2);
          ctx.save(); ctx.globalAlpha *= pk; ctx.translate(tx, ty); ctx.rotate(ang); const tw = W * 0.34, th2 = W * 0.13;
          ctx.strokeStyle = '#555'; ctx.lineWidth = W * 0.003; ctx.beginPath(); ctx.moveTo(0, -W * 0.06); ctx.lineTo(0, 0); ctx.stroke();
          ctx.shadowColor = 'rgba(0,0,0,0.25)'; ctx.shadowBlur = W * 0.02; ctx.fillStyle = '#fffaf0'; ctx.beginPath(); ctx.moveTo(0, 0); ctx.lineTo(tw / 2, th2 * 0.3); ctx.lineTo(tw / 2, th2); ctx.lineTo(-tw / 2, th2); ctx.lineTo(-tw / 2, th2 * 0.3); ctx.closePath(); ctx.fill(); ctx.shadowColor = 'transparent';
          ctx.fillStyle = '#ccc'; ctx.beginPath(); ctx.arc(0, th2 * 0.22, W * 0.01, 0, Math.PI * 2); ctx.fill();
          ctx.fillStyle = B.charcoal; ctx.font = font(440, W * 0.042, B.font); ctx.textAlign = 'center'; ctx.direction = 'rtl'; ctx.fillText(pr.price_text || 'דירה חדשה', 0, th2 * 0.78); ctx.restore();
          const bw = W * 0.76, bx = (W - bw) / 2, by = H * 0.7, bh = W * 0.06, fill = 0.5 * ease((t - pa - 0.5) / 1.0);
          ctx.save(); ctx.globalAlpha *= pk; ctx.fillStyle = 'rgba(28,32,52,0.85)'; roundRect(ctx, bx - W * 0.012, by - W * 0.012, bw + W * 0.024, bh + W * 0.024, bh * 0.6); ctx.fill();
          ctx.fillStyle = 'rgba(255,255,255,0.2)'; roundRect(ctx, bx, by, bw, bh, bh / 2); ctx.fill();
          ctx.fillStyle = B.accent; roundRect(ctx, bx + bw * (1 - fill), by, Math.max(bh, bw * fill), bh, bh / 2); ctx.fill();
          ctx.fillStyle = '#fff'; ctx.setLineDash([W * 0.01, W * 0.008]); ctx.strokeStyle = '#fff'; ctx.lineWidth = W * 0.003; ctx.beginPath(); ctx.moveTo(bx + bw / 2, by - W * 0.02); ctx.lineTo(bx + bw / 2, by + bh + W * 0.02); ctx.stroke(); ctx.restore();
          if (fill > 0.3) pill(ctx, W, B, pr.half_text || 'כמעט חצי', bx + bw * 0.75, by - W * 0.07, W * 0.045, { accent: true, alpha: a * k3 * pk * ease((fill - 0.3) / 0.2) }); }
        // chart: capital market (jumpy) vs land (steady), on a panel that slides in
        const ca = pr.chart_at == null ? 99 : pr.chart_at, ck = ease((t - ca) / 0.7) * (1 - ease((t - (pr.chart_out || 99)) / 0.6));
        if (ck > 0) { ctx.fillStyle = `rgba(20,24,40,${0.35 * ck})`; ctx.fillRect(0, 0, W, H);
          const px0 = W * 0.06 + (1 - ck) * W * 0.9, pw = W * 0.88, py0 = H * 0.27, ph = H * 0.44;
          ctx.save(); ctx.globalAlpha *= ck; ctx.shadowColor = 'rgba(0,0,0,0.3)'; ctx.shadowBlur = W * 0.03; ctx.fillStyle = '#fbf8ef'; roundRect(ctx, px0, py0, pw, ph, W * 0.04); ctx.fill(); ctx.shadowColor = 'transparent';
          const gx0 = px0 + pw * 0.08, gx1 = px0 + pw * 0.92, gy0 = py0 + ph * 0.18, gy1 = py0 + ph * 0.86;
          ctx.strokeStyle = 'rgba(28,32,52,0.25)'; ctx.lineWidth = W * 0.003; for (let i = 0; i <= 4; i++) { const y = gy0 + (gy1 - gy0) * i / 4; ctx.beginPath(); ctx.moveTo(gx0, y); ctx.lineTo(gx1, y); ctx.stroke(); }
          const lk = clamp((t - ca - 0.5) / 2.8, 0, 1), N = 60;
          const red = (i) => 0.36 + 0.06 * (i / N) + 0.17 * Math.sin(i * 0.5) * Math.cos(i * 0.19) + 0.04 * Math.sin(i * 1.6);
          const gold = (i) => 0.2 + 0.62 * Math.pow(i / N, 1.1) + 0.008 * Math.sin(i * 1.1);
          const line = (fn, col, lw) => { ctx.strokeStyle = col; ctx.lineWidth = lw; ctx.lineJoin = 'round'; ctx.beginPath(); const m = Math.floor(N * lk); let last = null;
            for (let i = 0; i <= m; i++) { const x = gx0 + (gx1 - gx0) * i / N, y = gy1 - (gy1 - gy0) * fn(i); i ? ctx.lineTo(x, y) : ctx.moveTo(x, y); last = [x, y]; } ctx.stroke(); return last; };
          const er = line(red, '#c0392b', W * 0.009), eg = line(gold, B.accent, W * 0.014); ctx.restore();
          if (lk > 0.15 && er) pill(ctx, W, B, pr.red_text || 'שוק ההון', er[0] - W * 0.08, er[1] + W * 0.075, W * 0.042, { red: true, alpha: a * k3 * ck });
          if (lk > 0.15 && eg) pill(ctx, W, B, pr.gold_text || 'קרקע', eg[0] - W * 0.05, eg[1] - W * 0.065, W * 0.046, { accent: true, alpha: a * k3 * ck }); }
        ctx.restore();
      }
      pillChips(ctx, W, H, B, pr.chips, t, a, H * 0.83);
      ctx.restore();
    },
    // scarcity: big investors put money into land; the land stays the same size while people and buildings fill it.
    // props {title, title_at, sub, sub_at, reasons_at, fixed_at, fixed_text, people_at, people_text, build_at, same_at, same_text, marks}
    scarcity(ctx, g, p, W, H, B) {
      const t = p.inT, a = ease(g.start <= 0 ? 1 : t / 0.4) * (1 - ease(p.outT / 0.4)), pr = g.props || {};
      ctx.save(); ctx.globalAlpha = a;
      const bg = ctx.createLinearGradient(0, 0, 0, H); bg.addColorStop(0, '#F3EEE3'); bg.addColorStop(1, '#E4DCC9'); ctx.fillStyle = bg; ctx.fillRect(0, 0, W, H);
      // camera: push in on the plot once the buildings rise
      const zo = ease((t - (pr.crowd_at == null ? 99 : pr.crowd_at)) / 1.6), zb = (1 + 0.22 * ease((t - (pr.build_at || 99)) / 1.6)) * (1 - 0.5 * zo), cx = W / 2, cy = H * 0.6;
      ctx.save(); ctx.translate(cx, cy); ctx.scale(zb, zb); ctx.translate(-cx, -cy);
      const s = W * 0.06, iso = (u, v, z) => [cx + (u - v) * s * 0.87, cy + (u + v) * s * 0.5 - z * s];
      const N = 6, o = -N / 2;
      // surrounding sand tiles fade, the plot itself is green
      const poly = (pts, fill, stroke, lw) => { ctx.beginPath(); pts.forEach(([x, y], i) => i ? ctx.lineTo(x, y) : ctx.moveTo(x, y)); ctx.closePath(); if (fill) { ctx.fillStyle = fill; ctx.fill(); } if (stroke) { ctx.strokeStyle = stroke; ctx.lineWidth = lw; ctx.stroke(); } };
      poly([iso(o - 3, o - 3, 0), iso(-o + 3, o - 3, 0), iso(-o + 3, -o + 3, 0), iso(o - 3, -o + 3, 0)], '#dccfae');
      if (zo > 0) poly([iso(o - 14, o - 14, 0), iso(-o + 14, o - 14, 0), iso(-o + 14, -o + 14, 0), iso(o - 14, -o + 14, 0)], `rgba(220,207,174,${zo})`);
      poly([iso(o, o, 0), iso(-o, o, 0), iso(-o, -o, 0), iso(o, -o, 0)], '#8DB36A');
      for (let i = 1; i < N; i++) { ctx.strokeStyle = 'rgba(60,90,40,0.25)'; ctx.lineWidth = W * 0.002; const [x0, y0] = iso(o + i, o, 0), [x1, y1] = iso(o + i, -o, 0); ctx.beginPath(); ctx.moveTo(x0, y0); ctx.lineTo(x1, y1); ctx.stroke(); }
      // fixed border (lock) and the red flash on "the land doesn't"
      const fk = ease((t - (pr.fixed_at || 99)) / 0.4), rk = t >= (pr.same_at || 99) ? 0.5 + 0.5 * Math.sin((t - pr.same_at) * 7) : 0;
      if (fk > 0) { ctx.save(); ctx.setLineDash([W * 0.025, W * 0.014]); ctx.lineDashOffset = -t * 30;
        poly([iso(o, o, 0), iso(-o, o, 0), iso(-o, -o, 0), iso(o, -o, 0)], null, rk > 0 ? `rgba(192,57,43,${0.6 + 0.4 * rk})` : B.accent, W * 0.012 * fk); ctx.restore(); }
      // coins dropping into the plot
      const c0 = pr.coins_at || 0.3, cend = pr.reasons_at || 4;
      for (let i = 0; i < 18; i++) { const st = c0 + i * 0.18, k = (t - st) / 0.7; if (k < 0 || t > cend + 0.8) continue;
        const u = o + 0.6 + (i * 37 % 47) / 47 * (N - 1.2), v = o + 0.6 + (i * 53 % 41) / 41 * (N - 1.2), [x, y] = iso(u, v, 0);
        const yy = k < 1 ? y - (1 - ease(k)) * H * 0.5 : y, fade = 1 - ease((t - cend) / 0.8);
        ctx.save(); ctx.globalAlpha = a * fade; ctx.fillStyle = '#E3A33B'; ctx.beginPath(); ctx.ellipse(x, yy, W * 0.022, W * 0.013, 0, 0, Math.PI * 2); ctx.fill();
        ctx.fillStyle = '#c8861f'; ctx.beginPath(); ctx.ellipse(x, yy - W * 0.004, W * 0.014, W * 0.007, 0, 0, Math.PI * 2); ctx.fill(); ctx.restore(); }
      // people arriving
      const pa = pr.people_at || 99;
      const crowd = pr.crowd_at == null ? 40 : 520;
      const people = []; for (let i = 0; i < crowd; i++) { const st = (i < 40 ? pa + i * 0.05 : pr.crowd_at - 0.6 + (i - 40) * 0.004), k = ease((t - st) / 0.7); if (k <= 0) continue;
        const ang = i * 2.39996, ring = i < 40 ? 3.4 + (i % 5) * 0.35 : 3.6 + Math.sqrt((i - 40) / 480) * 12.5, r0 = ring + 7, rr = r0 + (ring - r0) * k;
        let u = Math.cos(ang) * rr, v = Math.sin(ang) * rr; if (Math.abs(u) < 3.3 && Math.abs(v) < 3.3) { const m = 3.3 / Math.max(Math.abs(u), Math.abs(v)); u *= m; v *= m; }
        people.push([u, v, i]); }
      people.sort((A, Bp) => (A[0] + A[1]) - (Bp[0] + Bp[1]));
      for (const [u, v, i] of people) { const [x, y] = iso(u, v, 0), sz = W * 0.012;
        ctx.fillStyle = i % 4 ? B.navy : '#c0392b'; ctx.beginPath(); ctx.arc(x, y - sz * 2.6 + Math.sin(t * 6 + i) * 1.5, sz, 0, Math.PI * 2); ctx.fill(); ctx.beginPath(); ctx.ellipse(x, y - sz * 0.9, sz * 1.1, sz * 1.5, 0, Math.PI, 0); ctx.fill(); }
      // buildings rise, packed on the same plot (back to front)
      const ba = pr.build_at || 99, boxes = [];
      for (let i = 0; i < N; i++) for (let j = 0; j < N; j++) if ((i + j) % 2 === 0 || i % 3 === 1) boxes.push([o + i + 0.15, o + j + 0.15, 1 + ((i * 7 + j * 3) % 5) * 0.8, (i * 5 + j * 11) % 17 / 17]);
      boxes.sort((A, Bx) => (A[0] + A[1]) - (Bx[0] + Bx[1]));
      boxes.forEach(([u, v, hgt, d]) => { const k = ease((t - ba - d * 1.4) / 0.6); if (k <= 0) return; isoBox(ctx, iso, u, v, 0.7, 0.7, hgt * k, '#EDE6D6', '#cfc4ab', '#b3a688', W); });
      ctx.restore();
      // texts (top), all on pills
      if (t >= (pr.title_at || 0)) pill(ctx, W, B, pr.title || '', W / 2, H * 0.1, W * 0.062, { alpha: a * ease((t - (pr.title_at || 0)) / 0.4) });
      if (pr.sub && t >= pr.sub_at && t < (pr.fixed_at || 99)) pill(ctx, W, B, pr.sub, W / 2, H * 0.17, W * 0.05, { accent: true, alpha: a * ease((t - pr.sub_at) / 0.4) });
      const ra = pr.reasons_at || 99;
      if (t >= ra) { [1, 2, 3].forEach((n, i) => { const k = ease((t - ra - i * 0.18) / 0.35), dim = t >= (pr.fixed_at || 99) && n !== 1 ? 0.3 : 1;
        const x = W / 2 + (1 - i) * W * 0.16, y = H * 0.25, r = W * 0.055 * (0.6 + 0.4 * k);
        ctx.save(); ctx.globalAlpha = a * k * dim; ctx.fillStyle = n === 1 && t >= (pr.fixed_at || 99) ? B.accent : B.navy; ctx.beginPath(); ctx.arc(x, y, r, 0, Math.PI * 2); ctx.fill();
        ctx.fillStyle = n === 1 && t >= (pr.fixed_at || 99) ? B.charcoal : '#fff'; ctx.font = font(440, W * 0.06, B.font); ctx.textAlign = 'center'; ctx.fillText(String(n), x, y + W * 0.021); ctx.restore(); }); }
      if (t >= (pr.fixed_at || 99) && t < (pr.people_at || 99)) pill(ctx, W, B, pr.fixed_text || '', W / 2, H * 0.33, W * 0.05, { accent: true, alpha: a * ease((t - pr.fixed_at) / 0.4) });
      if (t >= (pr.people_at || 99)) pill(ctx, W, B, (pr.people_text || '') + '  ▲', W / 2, H * 0.33, W * 0.05, { alpha: a * ease((t - pr.people_at) / 0.4) });
      if (t >= (pr.same_at || 99)) pill(ctx, W, B, pr.same_text || '', W / 2, H * 0.86, W * 0.06, { red: true, alpha: a * ease((t - pr.same_at) / 0.4) });
      ctx.restore();
    },
    // rawmaterial: an apartment building lifts off its land; the price of the flat splits: about half is the land.
    // props {title, building_at, lift_at, land_label, area_at, area_text, split_at, full_label, land_part, build_part, marks}
    rawmaterial(ctx, g, p, W, H, B) {
      const t = p.inT, a = ease(g.start <= 0 ? 1 : t / 0.4) * (1 - ease(p.outT / 0.4)), pr = g.props || {};
      ctx.save(); ctx.globalAlpha = a;
      const bg = ctx.createLinearGradient(0, 0, 0, H); bg.addColorStop(0, '#F3EEE3'); bg.addColorStop(1, '#E4DCC9'); ctx.fillStyle = bg; ctx.fillRect(0, 0, W, H);
      const cx = W / 2, cy = H * 0.62, s = W * 0.085, iso = (u, v, z) => [cx + (u - v) * s * 0.87, cy + (u + v) * s * 0.5 - z * s];
      const lift = ease((t - (pr.lift_at || 99)) / 0.7) * (1 - ease((t - (pr.split_at || 99) + 0.2) / 0.6)) * 1.6;
      // land slab
      const poly = (pts, fill) => { ctx.beginPath(); pts.forEach(([x, y], i) => i ? ctx.lineTo(x, y) : ctx.moveTo(x, y)); ctx.closePath(); ctx.fillStyle = fill; ctx.fill(); };
      const glow = ease((t - (pr.lift_at || 99)) / 0.5);
      const blink = glow > 0 && t < (pr.split_at || 99) ? 0.5 + 0.5 * Math.cos((t - pr.lift_at) * 7) : 1;
      poly([iso(-2.4, -2.4, 0), iso(2.4, -2.4, 0), iso(2.4, 2.4, 0), iso(-2.4, 2.4, 0)], glow > 0 ? `rgba(227,163,59,${(0.35 + 0.55 * glow) * (0.45 + 0.55 * blink)})` : '#c9d9a8');
      if (glow > 0 && t < (pr.split_at || 99)) { ctx.save(); ctx.strokeStyle = `rgba(227,163,59,${0.9 * blink})`; ctx.lineWidth = W * 0.012; ctx.shadowColor = B.accent; ctx.shadowBlur = W * 0.04 * blink;
        ctx.beginPath(); [iso(-2.4, -2.4, 0), iso(2.4, -2.4, 0), iso(2.4, 2.4, 0), iso(-2.4, 2.4, 0)].forEach(([x, y], i) => i ? ctx.lineTo(x, y) : ctx.moveTo(x, y)); ctx.closePath(); ctx.stroke(); ctx.restore(); }
      poly([iso(2.4, -2.4, 0), iso(2.4, 2.4, 0), iso(2.4, 2.4, -0.5), iso(2.4, -2.4, -0.5)], '#9c8a62');
      poly([iso(-2.4, 2.4, 0), iso(2.4, 2.4, 0), iso(2.4, 2.4, -0.5), iso(-2.4, 2.4, -0.5)], '#b39f74');
      // the building grows floor by floor, then lifts
      const fl = Math.floor(clamp((t - (pr.building_at || 0)) / 0.14, 0, 7));
      ctx.save(); ctx.translate(0, -lift * s);
      ctx.shadowColor = 'rgba(0,0,0,0.18)'; ctx.shadowBlur = W * 0.03 * (lift > 0 ? 1 : 0);
      if (fl > 0) isoBox(ctx, iso, -1.6, -1.6, 3.2, 3.2, fl * 0.62, '#F7F3EA', '#d8cfbb', '#bfb39a', W, true);
      ctx.restore();
      // texts
      pill(ctx, W, B, pr.title || '', W / 2, H * 0.1, W * 0.056, {});
      if (glow > 0) { const [lx, ly] = iso(0, 2.4, 0); pill(ctx, W, B, pr.land_label || 'קרקע', lx, ly + W * 0.09, W * 0.05, { accent: true, alpha: a * glow }); }
      if (t >= (pr.area_at || 99)) pill(ctx, W, B, pr.area_text || '', W / 2, H * 0.18, W * 0.05, { alpha: a * ease((t - pr.area_at) / 0.4) });
      // price bar: the whole flat; the land fills about half of it
      const sk = ease((t - (pr.split_at || 99) + 1.0) / 0.5);
      if (sk > 0) {
        const bx = W * 0.08, bw = W * 0.84, by = H * 0.8, bh = W * 0.13;
        ctx.save(); ctx.globalAlpha = a * sk;
        ctx.fillStyle = B.navy; roundRect(ctx, bx, by, bw, bh, W * 0.03); ctx.fill();
        const fk = ease((t - (pr.split_at || 99)) / 0.6);
        ctx.fillStyle = B.accent; roundRect(ctx, bx + bw * (1 - 0.5 * fk), by, bw * 0.5 * fk, bh, W * 0.03); ctx.fill();
        ctx.font = font(440, W * 0.045, B.font); ctx.textAlign = 'center'; ctx.direction = 'rtl';
        if (fk > 0.6) { ctx.fillStyle = B.charcoal; ctx.fillText(pr.land_part || 'הקרקע: כחצי', bx + bw * 0.75, by + bh * 0.62); ctx.fillStyle = '#fff'; ctx.fillText(pr.build_part || 'הבנייה', bx + bw * 0.25, by + bh * 0.62); }
        else { ctx.fillStyle = '#fff'; ctx.fillText(pr.full_label || 'מחיר דירה בנויה', bx + bw / 2, by + bh * 0.62); }
        ctx.restore();
      }
      ctx.restore();
    },
    // nohassle: tenants, repairs, headaches drawn as small scenes, each struck out when it is said.
    // props {title, items:[{show, at, kind:'tenant'|'repair'|'headache', text, done}], marks}
    nohassle(ctx, g, p, W, H, B) {
      const t = p.inT, a = ease(g.start <= 0 ? 1 : t / 0.4) * (1 - ease(p.outT / 0.4)), pr = g.props || {};
      ctx.save(); ctx.globalAlpha = a;
      ctx.fillStyle = '#F3EEE3'; ctx.fillRect(0, 0, W, H);
      pill(ctx, W, B, pr.title || '', W / 2, H * 0.1, W * 0.056, {});
      (pr.items || []).forEach((it, i) => {
        const k = ease((t - (it.show || 0)) / 0.45); if (k <= 0) return;
        const x = W * 0.07, y = H * (0.19 + i * 0.25), w = W * 0.86, h = H * 0.21, off = (1 - k) * W * 0.3;
        ctx.save(); ctx.globalAlpha = a * k; ctx.translate(off, 0);
        ctx.shadowColor = 'rgba(0,0,0,0.12)'; ctx.shadowBlur = W * 0.03; ctx.fillStyle = '#fff'; roundRect(ctx, x, y, w, h, W * 0.04); ctx.fill(); ctx.shadowColor = 'transparent';
        const ix = x + w * 0.72, iy = y + h * 0.52, sc = h * 0.34, tt = t - it.show, done = ease((t - it.at) / 0.4);
        ctx.save(); ctx.globalAlpha = a * k * (1 - 0.55 * done);
        if (it.kind === 'tenant') {   // a phone that keeps ringing
          const sh = done > 0 ? 0 : Math.sin(tt * 40) * sc * 0.04;
          ctx.fillStyle = B.navy; roundRect(ctx, ix - sc * 0.32 + sh, iy - sc * 0.6, sc * 0.64, sc * 1.2, sc * 0.1); ctx.fill();
          ctx.fillStyle = '#9fb7d6'; roundRect(ctx, ix - sc * 0.26 + sh, iy - sc * 0.48, sc * 0.52, sc * 0.86, sc * 0.05); ctx.fill();
          ctx.strokeStyle = '#c0392b'; ctx.lineWidth = sc * 0.06; for (let r = 1; r <= 2; r++) { const ph = (tt * 2 + r * 0.3) % 1; ctx.globalAlpha = a * k * (1 - ph) * (1 - done);
            ctx.beginPath(); ctx.arc(ix, iy, sc * (0.75 + 0.35 * r + ph * 0.2), -0.5, 0.5); ctx.stroke(); ctx.beginPath(); ctx.arc(ix, iy, sc * (0.75 + 0.35 * r + ph * 0.2), Math.PI - 0.5, Math.PI + 0.5); ctx.stroke(); }
        } else if (it.kind === 'repair') {   // a dripping pipe and a wrench
          ctx.fillStyle = '#8a95a8'; ctx.fillRect(ix - sc * 0.9, iy - sc * 0.5, sc * 1.1, sc * 0.22); ctx.fillRect(ix + sc * 0.05, iy - sc * 0.5, sc * 0.22, sc * 0.55);
          for (let d = 0; d < 3; d++) { const ph = (tt * 1.2 + d / 3) % 1; ctx.fillStyle = '#3b8fd1'; ctx.beginPath(); ctx.ellipse(ix + sc * 0.16, iy + sc * 0.1 + ph * sc * 0.8, sc * 0.05, sc * 0.08, 0, 0, Math.PI * 2); ctx.fill(); }
          ctx.save(); ctx.translate(ix - sc * 0.5, iy + sc * 0.35); ctx.rotate(-0.6 + Math.sin(tt * 6) * 0.25 * (1 - done)); ctx.fillStyle = B.navy; ctx.fillRect(-sc * 0.06, -sc * 0.45, sc * 0.12, sc * 0.7);
          ctx.beginPath(); ctx.arc(0, -sc * 0.5, sc * 0.16, 0, Math.PI * 2); ctx.fill(); ctx.fillStyle = '#fff'; ctx.fillRect(-sc * 0.05, -sc * 0.7, sc * 0.1, sc * 0.2); ctx.restore();
        } else {   // a head with a storm cloud
          ctx.fillStyle = '#e9c39b'; ctx.beginPath(); ctx.arc(ix, iy + sc * 0.15, sc * 0.42, 0, Math.PI * 2); ctx.fill();
          ctx.fillStyle = B.navy; ctx.beginPath(); ctx.arc(ix - sc * 0.14, iy + sc * 0.1, sc * 0.04, 0, Math.PI * 2); ctx.arc(ix + sc * 0.14, iy + sc * 0.1, sc * 0.04, 0, Math.PI * 2); ctx.fill();
          ctx.strokeStyle = B.navy; ctx.lineWidth = sc * 0.04; ctx.beginPath(); ctx.arc(ix, iy + sc * 0.42, sc * 0.14, Math.PI * 1.15, Math.PI * 1.85); ctx.stroke();
          const cy2 = iy - sc * 0.5 + Math.sin(tt * 3) * sc * 0.03; ctx.fillStyle = '#6b7385'; [[-0.25, 0, 0.22], [0.05, -0.08, 0.28], [0.32, 0.02, 0.2]].forEach(([dx, dy, r]) => { ctx.beginPath(); ctx.arc(ix + dx * sc, cy2 + dy * sc, r * sc, 0, Math.PI * 2); ctx.fill(); });
          if (done <= 0 && Math.sin(tt * 9) > 0.2) { ctx.fillStyle = B.accent; ctx.beginPath(); ctx.moveTo(ix, cy2 + sc * 0.15); ctx.lineTo(ix - sc * 0.1, cy2 + sc * 0.38); ctx.lineTo(ix + sc * 0.02, cy2 + sc * 0.36); ctx.lineTo(ix - sc * 0.06, cy2 + sc * 0.58); ctx.lineTo(ix + sc * 0.14, cy2 + sc * 0.28); ctx.lineTo(ix + sc * 0.02, cy2 + sc * 0.3); ctx.closePath(); ctx.fill(); }
        }
        ctx.restore();
        if (done > 0) { ctx.strokeStyle = '#c0392b'; ctx.lineWidth = W * 0.014; ctx.lineCap = 'round'; ctx.beginPath(); ctx.moveTo(ix - sc * 0.9, iy + sc * 0.8); ctx.lineTo(ix - sc * 0.9 + sc * 1.8 * done, iy + sc * 0.8 - sc * 1.6 * done); ctx.stroke(); }
        // label: "דיירים" → "אין דיירים" with a check
        ctx.direction = 'rtl'; ctx.textAlign = 'right'; ctx.font = font(440, W * 0.06, B.font); ctx.fillStyle = done > 0.5 ? '#2e7d4f' : B.navy;
        const lbl = done > 0.5 ? (it.done || it.text) : it.text; ctx.fillText(fitStr(ctx, lbl, w * 0.34), x + w * 0.5, y + h * 0.56);
        if (done > 0.5) { ctx.fillStyle = '#2e7d4f'; ctx.beginPath(); ctx.arc(x + w * 0.08, y + h * 0.5, W * 0.035, 0, Math.PI * 2); ctx.fill(); ctx.strokeStyle = '#fff'; ctx.lineWidth = W * 0.008; ctx.beginPath(); ctx.moveTo(x + w * 0.065, y + h * 0.5); ctx.lineTo(x + w * 0.078, y + h * 0.52); ctx.lineTo(x + w * 0.1, y + h * 0.475); ctx.stroke(); }
        ctx.restore();
      });
      ctx.restore();
    },
    // checks3: a magnifier over plots (not every plot is good), then three checks drawn as small scenes, then an hourglass over a plot with no agreement.
    // props {intro_text, intro2_at, intro2_text, rows:[{at, kind:'city'|'hall'|'deal', text}], warn_at, warn_text, years_at, years_text, marks}
    checks3(ctx, g, p, W, H, B) {
      const t = p.inT, a = ease(g.start <= 0 ? 1 : t / 0.4) * (1 - ease(p.outT / 0.4)), pr = g.props || {};
      ctx.save(); ctx.globalAlpha = a;
      ctx.fillStyle = '#F3EEE3'; ctx.fillRect(0, 0, W, H);
      const rows = pr.rows || [], r0 = rows.length ? rows[0].at : 99, introOut = ease((t - r0 + 0.5) / 0.5);
      // intro: a land search on a map: the query types in, result pins drop on plots, most of them fail (red), one stays
      if (introOut < 1) {
        ctx.save(); ctx.globalAlpha = a * (1 - introOut);
        const mx0 = W * 0.06, my0 = H * 0.25, mw = W * 0.88, mh = H * 0.62, rad = W * 0.05;
        ctx.save(); ctx.shadowColor = 'rgba(34,41,68,0.18)'; ctx.shadowBlur = W * 0.05; ctx.shadowOffsetY = W * 0.01; ctx.fillStyle = '#eef0e6'; roundRect(ctx, mx0, my0, mw, mh, rad); ctx.fill(); ctx.restore();
        ctx.save(); roundRect(ctx, mx0, my0, mw, mh, rad); ctx.clip();
        const zm = 1 + 0.08 * ease(t / 4), cxm = mx0 + mw / 2, cym = my0 + mh / 2; ctx.translate(cxm, cym); ctx.scale(zm, zm); ctx.translate(-cxm, -cym);
        // sea on the left with a soft coast, a few towns, roads
        ctx.fillStyle = '#a9d3e6'; ctx.beginPath(); ctx.moveTo(mx0 - 10, my0 - 10); for (let q = 0; q <= 20; q++) { const yy = my0 + mh * q / 20; ctx.lineTo(mx0 + mw * (0.14 + 0.05 * Math.sin(q * 0.7)) + q * mw * 0.006, yy); } ctx.lineTo(mx0 - 10, my0 + mh + 10); ctx.closePath(); ctx.fill();
        ctx.strokeStyle = '#ffffff'; ctx.lineCap = 'round';
        [[0.2, 0.15, 0.95, 0.35], [0.25, 0.7, 0.98, 0.55], [0.55, 0.0, 0.62, 1.0]].forEach(([x0, y0, x1, y1]) => { ctx.lineWidth = W * 0.014; ctx.beginPath(); ctx.moveTo(mx0 + mw * x0, my0 + mh * y0); ctx.quadraticCurveTo(mx0 + mw * (x0 + x1) / 2, my0 + mh * ((y0 + y1) / 2 - 0.06), mx0 + mw * x1, my0 + mh * y1); ctx.stroke(); });
        [[0.36, 0.22, 0.13], [0.8, 0.72, 0.12], [0.42, 0.84, 0.1]].forEach(([x, y, r]) => { ctx.fillStyle = '#d6d9e2'; ctx.beginPath(); ctx.ellipse(mx0 + mw * x, my0 + mh * y, mw * r, mw * r * 0.75, 0.3, 0, Math.PI * 2); ctx.fill();
          ctx.fillStyle = '#c2c7d3'; for (let b = 0; b < 7; b++) ctx.fillRect(mx0 + mw * (x - r * 0.6) + (b % 4) * mw * r * 0.32, my0 + mh * y + ((b / 4) | 0) * mw * r * 0.36 - mw * r * 0.3, mw * r * 0.22, mw * r * 0.22); });
        // plots (soft parcels), the results light up and get pins
        const plots = [[0.3, 0.42, 0.12, 0.08], [0.48, 0.3, 0.1, 0.09], [0.72, 0.4, 0.13, 0.08], [0.68, 0.18, 0.1, 0.07], [0.35, 0.6, 0.11, 0.08], [0.58, 0.55, 0.12, 0.08], [0.8, 0.88, 0.1, 0.07], [0.26, 0.9, 0.1, 0.06]];
        const good = 5, ps = 0.7, pd = 0.12, xs = 1.8, xd = 0.12;
        plots.forEach(([x, y, w, h], i) => { const k = ease((t - ps - i * pd) / 0.3), bad = i !== good, xk = bad ? ease((t - xs - i * xd) / 0.25) : 0;
          ctx.fillStyle = k > 0 ? (xk > 0 ? `rgba(192,57,43,${0.18 + 0.12 * xk})` : `rgba(227,163,59,${0.25 + 0.35 * k})`) : 'rgba(141,179,106,0.55)'; roundRect(ctx, mx0 + mw * (x - w / 2), my0 + mh * (y - h / 2), mw * w, mh * h, W * 0.01); ctx.fill();
          if (i === good && t > xs + 1) { ctx.strokeStyle = `rgba(227,163,59,${0.6 + 0.4 * Math.sin(t * 6)})`; ctx.lineWidth = W * 0.008; roundRect(ctx, mx0 + mw * (x - w / 2), my0 + mh * (y - h / 2), mw * w, mh * h, W * 0.01); ctx.stroke(); } });
        // scan ring that sweeps the map while searching
        if (t < xs + 0.6) { const sr = ((t * 0.9) % 1), scx = mx0 + mw * 0.55, scy = my0 + mh * 0.5; ctx.strokeStyle = `rgba(34,41,68,${0.35 * (1 - sr)})`; ctx.lineWidth = W * 0.006; ctx.beginPath(); ctx.arc(scx, scy, mw * 0.7 * sr, 0, Math.PI * 2); ctx.stroke(); }
        // pins: drop in, then turn red with an X, the one good plot keeps a gold pin
        plots.forEach(([x, y], i) => { const k = ease((t - ps - i * pd) / 0.35); if (k <= 0) return; const bad = i !== good, xk = bad ? ease((t - xs - i * xd) / 0.25) : 0;
          const px = mx0 + mw * x, py = my0 + mh * y - (1 - k) * H * 0.08, r = W * (i === good && t > xs + 1 ? 0.034 : 0.028);
          ctx.save(); ctx.shadowColor = 'rgba(0,0,0,0.25)'; ctx.shadowBlur = W * 0.015; ctx.fillStyle = xk > 0.5 ? '#c0392b' : i === good ? B.accent : B.navy;
          ctx.beginPath(); ctx.arc(px, py - r * 1.6, r, Math.PI * 0.85, Math.PI * 2.15); ctx.lineTo(px, py); ctx.closePath(); ctx.fill(); ctx.restore();
          ctx.fillStyle = '#fff'; ctx.beginPath(); ctx.arc(px, py - r * 1.6, r * 0.42, 0, Math.PI * 2); ctx.fill();
          if (xk > 0) { ctx.strokeStyle = '#c0392b'; ctx.lineWidth = W * 0.006; ctx.lineCap = 'round'; const q = r * 0.3 * xk; ctx.beginPath(); ctx.moveTo(px - q, py - r * 1.6 - q); ctx.lineTo(px + q, py - r * 1.6 + q); ctx.moveTo(px + q, py - r * 1.6 - q); ctx.lineTo(px - q, py - r * 1.6 + q); ctx.stroke(); } });
        ctx.restore();
        // the search bar on top of the map: the query types in, a result count
        { const bx = mx0 + W * 0.04, bw = mw - W * 0.08, byb = my0 + W * 0.04, bhh = W * 0.11, q = 'קרקע להשקעה', n = Math.floor(clamp((t - 0.1) / 0.6, 0, 1) * q.length);
          ctx.save(); ctx.shadowColor = 'rgba(0,0,0,0.15)'; ctx.shadowBlur = W * 0.03; ctx.fillStyle = '#fff'; roundRect(ctx, bx, byb, bw, bhh, bhh / 2); ctx.fill(); ctx.restore();
          ctx.strokeStyle = '#8b92a6'; ctx.lineWidth = W * 0.006; ctx.beginPath(); ctx.arc(bx + W * 0.07, byb + bhh * 0.46, W * 0.02, 0, Math.PI * 2); ctx.stroke(); ctx.beginPath(); ctx.moveTo(bx + W * 0.084, byb + bhh * 0.6); ctx.lineTo(bx + W * 0.1, byb + bhh * 0.76); ctx.stroke();
          ctx.direction = 'rtl'; ctx.textAlign = 'right'; ctx.font = font(440, W * 0.045, B.font); ctx.fillStyle = B.navy; const shown = q.slice(0, n) + (n < q.length && Math.sin(t * 12) > 0 ? '|' : ''); ctx.fillText(shown, bx + bw - W * 0.05, byb + bhh * 0.64);
          if (t > ps + 0.3) { const cnt = Math.min(plots.length, Math.floor((t - ps) / pd) + 1), okc = t > xs + plots.length * xd ? 1 : cnt; ctx.textAlign = 'left'; ctx.font = font(440, W * 0.034, B.font); ctx.fillStyle = t > xs + plots.length * xd ? '#2e7d4f' : '#6b7385';
            ctx.direction = 'ltr'; ctx.fillText(t > xs + plots.length * xd ? '1 / ' + plots.length : String(okc), bx + W * 0.13, byb + bhh * 0.62); } }
        ctx.restore();
        if (t < (pr.intro2_at || 99)) pill(ctx, W, B, pr.intro_text || '', W / 2, H * 0.14, W * 0.058, { alpha: a * (1 - introOut) });
      }
      if (t >= (pr.intro2_at || 99)) pill(ctx, W, B, pr.intro2_text || '', W / 2, H * 0.075, W * 0.058, { alpha: a * ease((t - pr.intro2_at) / 0.4) });
      // the three checks
      rows.forEach((r, i) => {
        const k = ease((t - r.at + 0.1) / 0.45); if (k <= 0) return;
        const x = W * 0.06, y = H * (0.15 + i * 0.19), w = W * 0.88, h = H * 0.17;
        const hl = pr.warn_at != null && t >= pr.warn_at && i === rows.length - 1;
        ctx.save(); ctx.globalAlpha = a * k; ctx.translate(0, (1 - k) * W * 0.08);
        ctx.shadowColor = 'rgba(0,0,0,0.12)'; ctx.shadowBlur = W * 0.03; ctx.fillStyle = '#fff'; roundRect(ctx, x, y, w, h, W * 0.04); ctx.fill(); ctx.shadowColor = 'transparent';
        if (hl) { ctx.strokeStyle = B.accent; ctx.lineWidth = W * 0.008; roundRect(ctx, x, y, w, h, W * 0.04); ctx.stroke(); }
        const ix = x + w * 0.25, iy = y + h * 0.56, sc = h * 0.42, tt = t - r.at;
        if (r.kind === 'city') {   // town blocks with the plot right next to them
          for (let b = 0; b < 4; b++) { const bh = sc * (0.5 + (b % 3) * 0.25); ctx.fillStyle = '#9aa6bd'; ctx.fillRect(ix - sc * 1.1 + b * sc * 0.28, iy + sc * 0.4 - bh, sc * 0.22, bh); }
          const pk = ease(tt / 0.6); ctx.fillStyle = `rgba(227,163,59,${0.4 + 0.5 * pk})`; ctx.fillRect(ix + sc * 0.1, iy + sc * 0.05, sc * 0.9 * pk, sc * 0.35);
          ctx.fillStyle = '#6b7385'; ctx.fillRect(ix - sc * 1.15, iy + sc * 0.4, sc * 2.3, sc * 0.08);
        } else if (r.kind === 'hall') {   // city hall: columns and a flag, a plan sheet gets a stamp
          ctx.fillStyle = '#b8c0cf'; ctx.beginPath(); ctx.moveTo(ix - sc * 0.8, iy - sc * 0.15); ctx.lineTo(ix, iy - sc * 0.55); ctx.lineTo(ix + sc * 0.8, iy - sc * 0.15); ctx.closePath(); ctx.fill();
          for (let c = 0; c < 4; c++) ctx.fillRect(ix - sc * 0.65 + c * sc * 0.4, iy - sc * 0.1, sc * 0.14, sc * 0.55); ctx.fillRect(ix - sc * 0.85, iy + sc * 0.45, sc * 1.7, sc * 0.1);
          ctx.strokeStyle = B.navy; ctx.lineWidth = sc * 0.04; ctx.beginPath(); ctx.moveTo(ix, iy - sc * 0.55); ctx.lineTo(ix, iy - sc * 0.95); ctx.stroke();
          ctx.fillStyle = '#3b6fb6'; ctx.beginPath(); ctx.moveTo(ix, iy - sc * 0.95); ctx.lineTo(ix + sc * 0.3 + Math.sin(tt * 6) * sc * 0.03, iy - sc * 0.85); ctx.lineTo(ix, iy - sc * 0.75); ctx.fill();
          const sk = ease((tt - 0.5) / 0.25); if (sk > 0) { ctx.save(); ctx.translate(ix + sc * 0.75, iy + sc * 0.05); ctx.rotate(-0.25); ctx.scale(1.6 - 0.6 * sk, 1.6 - 0.6 * sk); ctx.globalAlpha *= sk;
            ctx.strokeStyle = '#c0392b'; ctx.lineWidth = sc * 0.05; ctx.strokeRect(-sc * 0.3, -sc * 0.16, sc * 0.6, sc * 0.32); ctx.fillStyle = '#c0392b'; ctx.font = font(440, sc * 0.18, B.font); ctx.textAlign = 'center'; ctx.fillText('מאושר', 0, sc * 0.06); ctx.restore(); }
        } else {   // agreement: a sheet with signatures being added
          ctx.fillStyle = '#fbfaf6'; ctx.strokeStyle = '#c9c1ae'; ctx.lineWidth = sc * 0.03; roundRect(ctx, ix - sc * 0.55, iy - sc * 0.75, sc * 1.1, sc * 1.35, sc * 0.06); ctx.fill(); ctx.stroke();
          for (let l = 0; l < 4; l++) { const ly = iy - sc * 0.32 + l * sc * 0.25; ctx.strokeStyle = '#c9c1ae'; ctx.lineWidth = sc * 0.02; ctx.beginPath(); ctx.moveTo(ix - sc * 0.42, ly); ctx.lineTo(ix + sc * 0.42, ly); ctx.stroke();
            const sk = clamp((tt - l * 0.35) / 0.45, 0, 1); if (sk > 0) drawSignature(ctx, ix - sc * 0.34 + (l % 2) * sc * 0.08, ly - sc * 0.03, sc * 0.6, sc * 0.05, sk, l * 11 + 5, sc * 0.03); }
        }
        // label + check
        ctx.direction = 'rtl'; ctx.textAlign = 'right'; ctx.font = font(440, W * 0.05, B.font); ctx.fillStyle = B.navy;
        const lines = wrapLines(ctx, r.text, w * 0.56).slice(0, 2); lines.forEach((l, j) => ctx.fillText(l, x + w - W * 0.05, y + h * (lines.length > 1 ? 0.45 : 0.58) + j * W * 0.065));
        const ck = ease((tt - 0.4) / 0.3); if (ck > 0) { ctx.fillStyle = '#2e7d4f'; ctx.beginPath(); ctx.arc(x + w * 0.42, y + h * 0.5, W * 0.035 * ck, 0, Math.PI * 2); ctx.fill();
          ctx.strokeStyle = '#fff'; ctx.lineWidth = W * 0.008; ctx.beginPath(); ctx.moveTo(x + w * 0.405, y + h * 0.5); ctx.lineTo(x + w * 0.418, y + h * 0.525); ctx.lineTo(x + w * 0.44, y + h * 0.475); ctx.stroke(); }
        ctx.restore();
      });
      // without an agreement: an hourglass and pages of a calendar over a plot (bottom band)
      const wk = ease((t - (pr.warn_at || 99)) / 0.45);
      if (wk > 0) {
        const by = H * 0.74, bh = H * 0.22;
        ctx.save(); ctx.globalAlpha = a * wk; ctx.fillStyle = B.navy; roundRect(ctx, W * 0.06, by, W * 0.88, bh, W * 0.04); ctx.fill();
        // one hourglass, standing still; the sand runs down slowly over the rest of the scene
        { const hx = W * 0.24, hy = by + bh * 0.5, hh = bh * 0.36, hw = bh * 0.24, run = clamp((t - pr.warn_at) / Math.max(2, (g.end - g.start) - pr.warn_at), 0, 1);
          const bulb = (dir) => { ctx.beginPath(); ctx.moveTo(hx - hw, hy - dir * hh); ctx.bezierCurveTo(hx - hw, hy - dir * hh * 0.35, hx - hw * 0.12, hy - dir * hh * 0.18, hx - hw * 0.1, hy); ctx.lineTo(hx + hw * 0.1, hy); ctx.bezierCurveTo(hx + hw * 0.12, hy - dir * hh * 0.18, hx + hw, hy - dir * hh * 0.35, hx + hw, hy - dir * hh); ctx.closePath(); };
          ctx.fillStyle = 'rgba(255,255,255,0.12)'; bulb(1); ctx.fill(); bulb(-1); ctx.fill();
          // sand: top heap shrinks from the top down, bottom heap grows as a mound
          ctx.save(); bulb(1); ctx.clip(); ctx.fillStyle = B.accent; const ts = hy - hh * 0.92 + hh * 0.9 * run; ctx.fillRect(hx - hw, ts, hw * 2, hy - ts); ctx.restore();
          ctx.save(); bulb(-1); ctx.clip(); ctx.fillStyle = B.accent; const mh = hh * 0.85 * run; ctx.beginPath(); ctx.moveTo(hx - hw, hy + hh); ctx.lineTo(hx - hw, hy + hh - mh * 0.35); ctx.quadraticCurveTo(hx, hy + hh - mh * 1.25, hx + hw, hy + hh - mh * 0.35); ctx.lineTo(hx + hw, hy + hh); ctx.closePath(); ctx.fill(); ctx.restore();
          if (run < 1) { ctx.strokeStyle = B.accent; ctx.lineWidth = W * 0.004; ctx.setLineDash([W * 0.006, W * 0.006]); ctx.lineDashOffset = -t * 20; ctx.beginPath(); ctx.moveTo(hx, hy); ctx.lineTo(hx, hy + hh - hh * 0.85 * run * 0.9); ctx.stroke(); ctx.setLineDash([]); }
          ctx.strokeStyle = 'rgba(255,255,255,0.75)'; ctx.lineWidth = W * 0.006; bulb(1); ctx.stroke(); bulb(-1); ctx.stroke();
          ctx.fillStyle = '#b07a3a'; roundRect(ctx, hx - hw * 1.3, hy - hh - W * 0.022, hw * 2.6, W * 0.022, W * 0.008); ctx.fill(); roundRect(ctx, hx - hw * 1.3, hy + hh, hw * 2.6, W * 0.022, W * 0.008); ctx.fill();
          ctx.fillStyle = '#8a5a2b'; ctx.fillRect(hx - hw * 1.15, hy - hh, W * 0.008, hh * 2); ctx.fillRect(hx + hw * 1.15 - W * 0.008, hy - hh, W * 0.008, hh * 2); }
        const yk = t >= (pr.years_at || 99);
        ctx.direction = 'rtl'; ctx.textAlign = 'right'; ctx.fillStyle = '#fff'; ctx.font = font(440, W * 0.052, B.font);
        wrapLines(ctx, pr.warn_text || '', W * 0.46).slice(0, 2).forEach((l, j) => ctx.fillText(l, W * 0.9, by + bh * 0.24 + j * W * 0.068));
        if (yk) { ctx.globalAlpha = a * wk * ease((t - pr.years_at) / 0.4); ctx.fillStyle = B.accent; wrapLines(ctx, pr.years_text || '', W * 0.46).slice(0, 2).forEach((l, j) => ctx.fillText(l, W * 0.9, by + bh * 0.62 + j * W * 0.068)); }
        ctx.restore();
      }
      ctx.restore();
    },
    // site3d: a model of a neighbourhood being built: (sea, beach,) plan lines, roads with roundabouts, buildings, lights.
    // props {sea, title, title_at, ticks:[{at, text}] (✓ badges), plan_at, roads_at, build_at, more_at, keys_at, stages:{items:[], at:[]},
    //        chips:[{at, text, accent}], counter:{at, dur, from, to, label, suffix}, quote:{at, head, text}, cam:[{at, z, u, v}], marks}
    site3d(ctx, g, p, W, H, B) {
      const t = p.inT, a = ease(g.start <= 0 ? 1 : t / 0.4) * (1 - ease(p.outT / 0.4)), pr = g.props || {};
      ctx.save(); ctx.globalAlpha = a;
      const bg = ctx.createLinearGradient(0, 0, 0, H); bg.addColorStop(0, '#dfe9ee'); bg.addColorStop(1, '#efe8d8'); ctx.fillStyle = bg; ctx.fillRect(0, 0, W, H);
      // camera
      const cam = pr.cam || [{ at: 0, z: 1, u: 0, v: 0 }]; let ci = 0; while (ci + 1 < cam.length && cam[ci + 1].at <= t) ci++;
      const c0 = cam[ci], c1 = cam[Math.min(cam.length - 1, ci + 1)], ck = c1 === c0 ? 0 : ease((t - c0.at) / Math.max(0.5, Math.min(1.6, c1.at - c0.at)));
      const cz = c0.z + (c1.z - c0.z) * ck, cu = c0.u + (c1.u - c0.u) * ck, cv = c0.v + (c1.v - c0.v) * ck;
      const s = W * 0.036 * cz, cx = W / 2, cy = H * 0.52, iso = (u, v, z) => [cx + ((u - cu) - (v - cv)) * s * 0.87, cy + ((u - cu) + (v - cv)) * s * 0.5 - (z || 0) * s];
      const quad = (u0, v0, u1, v1, fill) => { const P = [iso(u0, v0), iso(u1, v0), iso(u1, v1), iso(u0, v1)]; ctx.beginPath(); P.forEach(([x, y], i) => i ? ctx.lineTo(x, y) : ctx.moveTo(x, y)); ctx.closePath(); ctx.fillStyle = fill; ctx.fill(); };
      const G = 7;   // zone: u,v in [-G, G]
      // ground
      quad(-G - 8, -G - 8, G + 8, G + 8, '#d9d2b8');
      if (pr.sea) {   // sea on the far-left side (u < -G-1), beach strip
        quad(-G - 20, -G - 20, -G - 1.6, G + 20, '#4f9cc0');
        ctx.strokeStyle = 'rgba(255,255,255,0.45)'; ctx.lineWidth = W * 0.003;
        for (let i = 0; i < 9; i++) { const u = -G - 2.2 - i * 1.1 + Math.sin(t * 1.5 + i) * 0.2; const [x0, y0] = iso(u, -G - 8), [x1, y1] = iso(u, G + 8); ctx.beginPath(); ctx.moveTo(x0, y0); ctx.lineTo(x1, y1); ctx.stroke(); }
        quad(-G - 1.6, -G - 20, -G - 0.4, G + 20, '#f0dba6');
      }
      // existing neighbourhood (far side, v > G+1)
      for (let i = -G; i < G; i += 2) for (let j = 0; j < 3; j++) { const u = i + 0.3, v = G + 1.6 + j * 2; isoBox(ctx, iso, u, v, 1.3, 1.3, 0.9 + ((i * 3 + j * 5) & 3) * 0.4, '#c9cfd8', '#aab2bf', '#959eae', W); }
      // zone
      const zk = ease((t - (pr.plan_at || 0)) / 0.6);
      quad(-G, -G, G, G, `rgba(141,179,106,${0.9 - 0.3 * zk})`);
      if (zk > 0) { ctx.save(); ctx.setLineDash([W * 0.018, W * 0.012]); ctx.lineDashOffset = -t * 30; ctx.strokeStyle = B.accent; ctx.lineWidth = W * 0.007; const P = [iso(-G, -G), iso(G, -G), iso(G, G), iso(-G, G)];
        ctx.beginPath(); P.forEach(([x, y], i) => i ? ctx.lineTo(x, y) : ctx.moveTo(x, y)); ctx.closePath(); ctx.globalAlpha *= zk; ctx.stroke(); ctx.restore(); }
      // roads: a boulevard on each axis and a ring, roundabouts at the crossings
      const rk = ease((t - (pr.roads_at || 99)) / 1.0);
      if (rk > 0) {
        const road = (u0, v0, u1, v1) => { const um = u0 + (u1 - u0) * rk, vm = v0 + (v1 - v0) * rk, w = 0.35; if (u0 === u1) quad(u0 - w, v0, u0 + w, vm, '#5d6475'); else quad(u0, v0 - w, um, v0 + w, '#5d6475'); };
        [-3.5, 3.5].forEach((q) => { road(q, -G, q, G); road(-G, q, G, q); });
        road(0, -G, 0, G); road(-G, 0, G, 0);
        [[-3.5, -3.5], [3.5, -3.5], [-3.5, 3.5], [3.5, 3.5], [0, 0]].forEach(([u, v], i) => { const k = ease((t - pr.roads_at - 0.6 - i * 0.1) / 0.3); if (k <= 0) return;
          const [x, y] = iso(u, v); ctx.fillStyle = '#5d6475'; ctx.beginPath(); ctx.ellipse(x, y, s * 0.95 * k, s * 0.55 * k, 0, 0, Math.PI * 2); ctx.fill(); ctx.fillStyle = '#8DB36A'; ctx.beginPath(); ctx.ellipse(x, y, s * 0.5 * k, s * 0.29 * k, 0, 0, Math.PI * 2); ctx.fill(); });
      }
      // buildings in the blocks between the roads
      const ba = pr.build_at, ma = pr.more_at;
      if (ba != null) {
        const lots = [];
        for (let i = -G + 0.6; i < G - 0.6; i += 1.75) for (let j = -G + 0.6; j < G - 0.6; j += 1.75) {
          if ([-3.5, 0, 3.5].some((q) => Math.abs(i + 0.55 - q) < 0.75 || Math.abs(j + 0.55 - q) < 0.75)) continue;
          const d = ((i * 13 + j * 7) % 10 + 10) % 10 / 10, extra = ((i * 5 + j * 3) % 3 + 3) % 3 === 0;
          lots.push([i, j, 1.4 + ((i * 3 + j * 11) % 4 + 4) % 4 * 0.9, d, extra]); }
        lots.sort((A, Bx) => (A[0] + A[1]) - (Bx[0] + Bx[1]));
        const lit = ease((t - (pr.keys_at || 99)) / 0.8);
        lots.forEach(([u, v, h, d, extra]) => { const st = extra && ma != null ? ma + d * 1.6 : ba + d * 2.0, k = ease((t - st) / 0.7); if (k <= 0 || (extra && ma == null && false)) return;
          const gk = pr.grow_at != null ? ease((t - pr.grow_at - d * 0.5) / 0.9) : 0, gf = 1 + ((pr.grow || 1.6) - 1) * gk;
          isoBox(ctx, iso, u, v, 1.1, 1.1, h * k * gf, '#F7F3EA', '#d8cfbb', '#bfb39a', W, true, lit); });
      }
      ctx.restore();
      ctx.save(); ctx.globalAlpha = a;
      // ✓ badges stamped on the model
      (pr.ticks || []).forEach((tk, i) => { const k = ease((t - tk.at) / 0.3) * (1 - ease((t - (pr.ticks_out || 99)) / 0.4)); if (k <= 0) return; const x = W * (0.3 + i * 0.2), y = H * 0.3;
        ctx.save(); ctx.globalAlpha = a * k; ctx.translate(x, y); ctx.scale(1.5 - 0.5 * k, 1.5 - 0.5 * k); ctx.fillStyle = '#2e7d4f'; ctx.beginPath(); ctx.arc(0, 0, W * 0.06, 0, Math.PI * 2); ctx.fill();
        ctx.strokeStyle = '#fff'; ctx.lineWidth = W * 0.014; ctx.lineCap = 'round'; ctx.beginPath(); ctx.moveTo(-W * 0.025, 0); ctx.lineTo(-W * 0.005, W * 0.02); ctx.lineTo(W * 0.028, -W * 0.022); ctx.stroke();
        if (tk.text) { ctx.restore(); pill(ctx, W, B, tk.text, x, y + W * 0.12, W * 0.036, { alpha: a * k }); return; } ctx.restore(); });
      if (pr.title && t >= (pr.title_at || 0)) pill(ctx, W, B, pr.title, W / 2, H * 0.1, W * 0.058, { alpha: a * ease((t - (pr.title_at || 0)) / 0.4) });
      if (pr.counter && t >= pr.counter.at - 0.6) { const c = pr.counter, k = c.jump_at != null ? ease((t - c.jump_at) / (c.dur || 0.8)) : ease((t - c.at) / (c.dur || 2)), n = Math.round(c.from + (c.to - c.from) * k);
        pill(ctx, W, B, n.toLocaleString('en-US') + (c.suffix || ''), W / 2, H * 0.19, W * 0.075, { accent: true, alpha: a * ease((t - c.at + 0.6) / 0.4) });
        if (c.label) pill(ctx, W, B, c.label, W / 2, H * 0.255, W * 0.038, { alpha: a * ease((t - c.at + 0.6) / 0.4) }); }
      pillChips(ctx, W, H, B, pr.chips, t, a, H * 0.19);
      // stage bar (bottom)
      if (pr.stages) { const it = pr.stages.items || [], at = pr.stages.at || [], n = it.length, y = H * 0.88, x0 = W * 0.17, x1 = W * 0.83;
        const vis = ease((t - (at[0] || 0) + 0.3) / 0.4); if (vis > 0) {
          ctx.save(); ctx.globalAlpha = a * vis; ctx.fillStyle = 'rgba(34,41,68,0.9)'; roundRect(ctx, W * 0.04, y - W * 0.09, W * 0.92, W * 0.2, W * 0.04); ctx.fill();
          let cur = -1; at.forEach((x, i) => { if (t >= x) cur = i; });
          ctx.strokeStyle = 'rgba(255,255,255,0.3)'; ctx.lineWidth = W * 0.008; ctx.beginPath(); ctx.moveTo(x0, y); ctx.lineTo(x1, y); ctx.stroke();
          const px = (i) => x1 - (x1 - x0) * i / Math.max(1, n - 1);   // right to left (Hebrew)
          if (cur >= 0) { const prevX = px(Math.max(0, cur - 1)), k = ease((t - at[cur]) / 0.4), mx = cur === 0 ? px(0) : prevX + (px(cur) - prevX) * k;
            ctx.strokeStyle = B.accent; ctx.beginPath(); ctx.moveTo(x1, y); ctx.lineTo(mx, y); ctx.stroke(); }
          it.forEach((lbl, i) => { const on = i <= cur; ctx.fillStyle = on ? B.accent : '#5a607a'; ctx.beginPath(); ctx.arc(px(i), y, W * (i === cur ? 0.022 : 0.016), 0, Math.PI * 2); ctx.fill();
            ctx.font = font(440, W * 0.036, B.font); ctx.textAlign = 'center'; ctx.direction = 'rtl'; ctx.fillStyle = on ? '#fff' : '#9aa0b4'; ctx.fillText(lbl, px(i), y + W * 0.07); });
          ctx.restore(); } }
      // quote card (bottom)
      if (pr.quote && t >= pr.quote.at) { const q = pr.quote, k = ease((t - q.at) / 0.5), y = H * 0.7 + (1 - k) * H * 0.1, x = W * 0.06, w = W * 0.88;
        ctx.save(); ctx.globalAlpha = a * k; ctx.font = font(440, W * 0.05, B.font); ctx.direction = 'rtl'; ctx.textAlign = 'right';
        const lines = wrapLines(ctx, q.text, w - W * 0.12).slice(0, 4), h = W * 0.16 + lines.length * W * 0.068;
        ctx.shadowColor = 'rgba(0,0,0,0.2)'; ctx.shadowBlur = W * 0.04; ctx.fillStyle = '#fff'; roundRect(ctx, x, y, w, h, W * 0.04); ctx.fill(); ctx.shadowColor = 'transparent';
        ctx.fillStyle = B.accent; ctx.fillRect(x + w - W * 0.025, y + W * 0.04, W * 0.012, h - W * 0.08);
        ctx.fillStyle = '#6b7385'; ctx.font = font(440, W * 0.04, B.font); ctx.fillText(q.head || '', x + w - W * 0.06, y + W * 0.085);
        ctx.fillStyle = B.navy; ctx.font = font(440, W * 0.05, B.font); lines.forEach((l, i) => ctx.fillText(l, x + w - W * 0.06, y + W * 0.16 + i * W * 0.068));
        ctx.restore(); }
      ctx.restore();
    },
    // coastmap: the coast around Hadera: Haifa–Tel Aviv overview, zoom into Hadera, then (tilt) the camera swings out over the sea and looks at the land in 3D:
    // the Rova HaYam zone on the beach next to the neighbourhoods. 3D boxes for the neighbourhoods and the new towers (footprints inside the zone).
    // props {mode:'day'|'dusk', zoom_at, tilt_at (negative = already tilted), tilt_dur, title, title_at, zone_at, zone_label, coast_at, coast_label, hoods_at, hoods_label, build_at, chips:[{at,text,accent}], top, marks}
    coastmap(ctx, g, p, W, H, B) {
      const t = p.inT, a = ease(g.start <= 0 ? 1 : t / 0.4) * (1 - ease(p.outT / 0.4)), pr = g.props || {}, dusk = pr.mode === 'dusk';
      ctx.save(); ctx.globalAlpha = a;
      // km coordinates: x east, y north; Hadera zone at (0.5, 0). Coast x = 0.07*y (slight tilt)
      const coastX = (y) => 0.07 * y + 0.08 * Math.sin(y * 0.9) + (y > 30 ? -(y - 30) * 0.25 : 0);
      const zk = pr.zoom_at == null ? 1 : ease((t - pr.zoom_at) / 2.0);
      const tk = pr.tilt_at == null ? 0 : ease((t - pr.tilt_at) / (pr.tilt_dur || 2.4));
      const after = pr.tilt_at == null ? 0 : Math.max(0, t - pr.tilt_at - (pr.tilt_dur || 2.4));   // slow drift once in 3D
      const fly = pr.fly ? 0.6 + 0.4 * ease(t / pr.fly) : 1;
      const ppk = Math.exp(Math.log(H * 0.8 / 95) + (Math.log(W * 0.21) - Math.log(H * 0.8 / 95)) * zk) * (1 + 0.55 * tk + 0.012 * after) * fly;
      const fx = 0.25 * zk + 1.05 * tk, fy = 0 - 0.01 * after * tk;
      const sx0 = W * (0.55 - 0.05 * zk) + W * 0.02 * tk, sy0 = H * (0.5 + 0.07 * zk) + H * 0.05 * tk - H * (pr.lift || 0) * ease((t - (pr.lift_at || 0)) / 1.0) + Math.sin(t * 0.3) * W * 0.004;
      const th = tk * Math.PI / 2 + (pr.orbit ? pr.orbit * Math.sin(t * 0.35) + (pr.fly ? 0.35 * (1 - ease(t / pr.fly)) : 0) : 0), T = tk * 1.08, sT = Math.sin(T), cT = Math.cos(T), Dd = W * 1.5, ct = Math.cos(th), st = Math.sin(th);
      // ground (x, y) at height h (km) -> screen; rotated so east points up the screen, tilted so the far side recedes
      const PJ = (x, y, h) => { const u = (x - fx) * ppk, v = (y - fy) * ppk, ur = u * ct - v * st, vr = u * st + v * ct, s = Dd / Math.max(Dd * 0.06, Dd + vr * sT);
        return [sx0 + ur * s, sy0 - vr * cT * s - (h || 0) * ppk * s * sT, s]; };
      const P = (x, y) => PJ(x, y, 0);
      const vrOf = (x, y) => (x - fx) * st + (y - fy) * ct;
      const camD = -Dd / Math.max(0.05, sT) / ppk, camX = fx + camD * st, camY = fy + camD * ct;   // camera ground position, for visible faces
      const poly = (pts, fill) => { ctx.beginPath(); pts.forEach(([x, y], i) => i ? ctx.lineTo(x, y) : ctx.moveTo(x, y)); ctx.closePath(); if (fill) { ctx.fillStyle = fill; ctx.fill(); } };
      const box = (x0, y0, x1, y1, h, top, side, front) => { const g0 = [P(x0, y0), P(x1, y0), P(x1, y1), P(x0, y1)], r = [PJ(x0, y0, h), PJ(x1, y0, h), PJ(x1, y1, h), PJ(x0, y1, h)];
        if (camY < y0) poly([g0[0], g0[1], r[1], r[0]], side); if (camY > y1) poly([g0[3], g0[2], r[2], r[3]], side);
        if (camX < x0) poly([g0[0], g0[3], r[3], r[0]], front); if (camX > x1) poly([g0[1], g0[2], r[2], r[1]], front);
        poly(r, top); };
      // land, and sky above the horizon once tilted
      ctx.fillStyle = dusk ? '#3a3f55' : '#efe6cf'; ctx.fillRect(0, 0, W, H);
      const hz = sy0 - Dd * cT / Math.max(0.01, sT);
      if (tk > 0 && hz > -H) { const sk = ctx.createLinearGradient(0, hz - H * 0.25, 0, hz); sk.addColorStop(0, dusk ? '#262b45' : '#bfe0f0'); sk.addColorStop(1, dusk ? '#d28a5c' : '#f4efe2');
        ctx.fillStyle = sk; ctx.fillRect(0, 0, W, Math.max(0, hz)); ctx.fillStyle = dusk ? 'rgba(210,138,92,0.35)' : 'rgba(255,255,255,0.5)'; ctx.fillRect(0, hz - W * 0.004, W, W * 0.008); }
      // sea: west of the coast
      const span = tk > 0.05 ? 22 : Math.max(4, H / ppk), yTop = fy + span, yBot = fy - span, step = (yTop - yBot) / 260;
      const coastPts = []; for (let y = yTop; y >= yBot - 1e-6; y -= step) coastPts.push(P(coastX(y), y));
      const seaPoly = [...coastPts, P(-60, yBot), P(-60, yTop)];
      poly(seaPoly); const sg = ctx.createLinearGradient(0, H, 0, Math.max(0, hz)); sg.addColorStop(0, dusk ? '#1c2742' : '#2f7fa6'); sg.addColorStop(1, dusk ? '#3d5279' : '#6dbad6');
      if (tk < 0.5) { const sh = ctx.createLinearGradient(0, 0, W * 0.6, 0); sh.addColorStop(0, dusk ? '#1c2742' : '#2f7fa6'); sh.addColorStop(1, dusk ? '#33486e' : '#5fb0d0'); ctx.fillStyle = sh; } else ctx.fillStyle = sg; ctx.fill();
      // waves: lines along the coast, they roll toward the beach
      ctx.save(); poly(seaPoly); ctx.clip(); ctx.strokeStyle = dusk ? 'rgba(255,190,120,0.28)' : 'rgba(255,255,255,0.35)'; ctx.lineWidth = W * 0.003;
      for (let k = 0; k < 26; k++) { const off = ((k + (t * 0.25) % 1) * (tk > 0.5 ? 0.18 : 0.5)); ctx.beginPath(); let first = true;
        for (let y = fy + span * 0.6; y >= fy - span * 0.6; y -= step * 2) { const [x, yy] = P(coastX(y) - 0.08 - off + Math.sin(y * 2.2 + k + t) * 0.03, y); first ? ctx.moveTo(x, yy) : ctx.lineTo(x, yy); first = false; } ctx.stroke(); }
      ctx.restore();
      // beach strip
      { const bp = []; for (let y = yTop; y >= yBot - 1e-6; y -= step) bp.push(P(coastX(y), y)); for (let y = yBot; y <= yTop + 1e-6; y += step) bp.push(P(coastX(y) + Math.max(0.12, W * 0.006 / ppk), y)); poly(bp, dusk ? '#b99a6e' : '#f4d98f'); }
      // overview cities (fade out as we zoom in)
      const ov = (1 - ease((zk - 0.35) / 0.3)) * (1 - tk);
      if (ov > 0) [['חיפה', 45], ['חדרה', 0], ['נתניה', -16], ['תל אביב', -45]].forEach(([n, y]) => { const [x, yy] = P(coastX(y) + 2.5, y);
        ctx.fillStyle = n === 'חדרה' ? B.accent : (dusk ? '#c3c8d6' : B.navy); ctx.beginPath(); ctx.arc(x, yy, W * (n === 'חדרה' ? 0.016 : 0.01), 0, Math.PI * 2); ctx.fill();
        pill(ctx, W, B, n, x + W * 0.09, yy, W * 0.04, { accent: n === 'חדרה', alpha: a * ov, align: 'left' }); });
      // the zone on the ground: between the beach and the neighbourhoods
      const zz = ease((t - (pr.zone_at == null ? 99 : pr.zone_at)) / 0.6), ZX0 = 0.14, ZX1 = 1.45, ZY = 0.85;
      if (zz > 0) { const pts = []; for (let y = ZY; y >= -ZY; y -= 0.1) pts.push(P(coastX(y) + ZX0, y)); for (let y = -ZY; y <= ZY; y += 0.1) pts.push(P(coastX(y) + ZX1, y));
        ctx.save(); poly(pts); ctx.fillStyle = `rgba(227,163,59,${(0.35 + 0.15 * Math.sin(t * 3)) * zz})`; ctx.fill(); ctx.strokeStyle = B.accent; ctx.lineWidth = W * 0.007; ctx.globalAlpha *= zz; ctx.stroke(); ctx.restore(); }
      // 3D boxes: neighbourhood blocks east of the zone, and the new towers inside the zone; far ones first
      const hk = ease((zk - 0.5) / 0.4), boxes = [];
      if (hk > 0) { const rows = tk > 0.05 ? 22 : 9; for (let i = 0; i < rows; i++) { const jn = 9 + (tk > 0.05 ? i : 0); for (let j = -jn; j <= jn; j++) { const y = j * 0.3 + (i % 2) * 0.05, x = coastX(y) + 1.6 + i * 0.32, r = Math.abs(Math.sin(i * 12.7 + j * 3.1) * 999) % 1;
        const tall = i > 3 && r > 0.93 ? 0.2 + r * 0.15 : 0;   // a few taller buildings deeper in town
        boxes.push({ x0: x, y0: y - 0.1, x1: x + 0.22, y1: y + 0.1, h: (0.05 + r * 0.07 + tall) * hk, lit: dusk && (pr.lights ? r < Math.min(0.85, 0.15 + t / pr.lights * 0.7) : pr.build_at != null && (i + j) % 3 !== 0), kind: 'hood' }); } } }
      const gk = pr.grow_at == null ? 0 : ease((t - pr.grow_at) / 0.9), gm = 1 + ((pr.grow || 1.5) - 1) * gk;
      if (zz > 0 && pr.build_at != null) { const bk = t - pr.build_at; for (let i = 0; i < 4; i++) for (let j = -2; j <= 2; j++) { const k = ease((bk - (i + j + 2) * 0.12) / 0.6); if (k <= 0) continue;
        const y = j * 0.3, x = coastX(y) + 0.32 + i * 0.27; boxes.push({ x0: x, y0: y - 0.08, x1: x + 0.16, y1: y + 0.08, h: (0.22 + ((i * 3 + j + 5) % 4) * 0.06) * k * gm, kind: 'tower' }); }
        // the plan grows: more towers fill the gaps between the first ones (still inside the zone)
        if (pr.more_at != null) for (let i = 0; i < 3; i++) for (let j = -2; j < 2; j++) { const k = ease((t - pr.more_at - (i + j + 2) * 0.08) / 0.6); if (k <= 0) continue;
          const y = j * 0.3 + 0.15, x = coastX(y) + 0.46 + i * 0.27; boxes.push({ x0: x, y0: y - 0.05, x1: x + 0.11, y1: y + 0.05, h: (0.18 + ((i + j * 2 + 6) % 3) * 0.07) * k * gm, kind: 'tower' }); } }
      // foundations and cranes before the towers rise
      if (zz > 0 && pr.cranes_at != null && t >= pr.cranes_at) { const ck2 = ease((t - pr.cranes_at) / 0.8), fade = pr.build_at != null ? 1 - ease((t - pr.build_at - 1.6) / 0.8) : 1;
        for (let i = 0; i < 4; i++) for (let j = -2; j <= 2; j++) { const y = j * 0.3, x = coastX(y) + 0.32 + i * 0.27; boxes.push({ x0: x, y0: y - 0.08, x1: x + 0.16, y1: y + 0.08, h: 0.012 * ck2, kind: 'found' }); }
        boxes.push({ crane: true, x: coastX(0.35) + 0.6, y: 0.35, k: ck2 * fade }, { crane: true, x: coastX(-0.4) + 0.95, y: -0.4, k: ck2 * fade, ph: 1.7 }); }
      boxes.sort((m, n) => vrOf(n.crane ? n.x : n.x0, n.crane ? n.y : n.y0) - vrOf(m.crane ? m.x : m.x0, m.crane ? m.y : m.y0));
      ctx.save(); ctx.globalAlpha = a * Math.max(hk, 0);
      boxes.forEach((b) => { if (b.crane) { if (b.k <= 0) return; const [bx, by] = P(b.x, b.y), [tx, ty] = PJ(b.x, b.y, 0.5 * b.k), sw = Math.sin(t * 0.6 + (b.ph || 0)) * 0.12;
          const [jx, jy] = PJ(b.x - 0.3 + sw, b.y + 0.25, 0.5 * b.k), [cx2, cy2] = PJ(b.x + 0.1, b.y - 0.08, 0.5 * b.k);
          ctx.save(); ctx.globalAlpha *= b.k; ctx.strokeStyle = B.accent; ctx.lineWidth = W * 0.007; ctx.beginPath(); ctx.moveTo(bx, by); ctx.lineTo(tx, ty); ctx.moveTo(cx2, cy2); ctx.lineTo(jx, jy); ctx.stroke();
          ctx.lineWidth = W * 0.002; ctx.beginPath(); ctx.moveTo(jx, jy); ctx.lineTo(jx, jy + W * 0.05); ctx.stroke(); ctx.restore(); return; }
        if (b.kind === 'found') { box(b.x0, b.y0, b.x1, b.y1, b.h, dusk ? '#9a8a6a' : '#cbbf9f', '#8d7f61', '#a8987a'); return; }
        if (b.kind === 'tower') box(b.x0, b.y0, b.x1, b.y1, b.h, dusk ? '#ffe2a8' : '#ffffff', dusk ? '#e2a85a' : '#a9b4c6', dusk ? '#f3c372' : '#d3dae6');
        else box(b.x0, b.y0, b.x1, b.y1, b.h, dusk ? (b.lit ? '#6b7192' : '#565d78') : '#d4d9e1', dusk ? '#3f455e' : '#aab2c0', dusk ? (b.lit ? '#d9b26a' : '#4a5069') : '#bcc3cf'); });
      ctx.restore();
      if (zz > 0) { const [lx, ly] = PJ(coastX(0) + 0.8, 0, tk * (pr.build_at != null ? 0.75 : 0.55)); pill(ctx, W, B, pr.zone_label || 'רובע הים', lx, ly - W * 0.02, W * 0.05, { accent: true, alpha: a * zz }); }
      // the coastline glows
      const ck = ease((t - (pr.coast_at == null ? 99 : pr.coast_at)) / 0.5);
      if (ck > 0) { ctx.save(); ctx.strokeStyle = '#ffffff'; ctx.lineWidth = W * 0.012; ctx.shadowColor = '#fff'; ctx.shadowBlur = W * 0.03; ctx.globalAlpha = a * ck * (0.6 + 0.4 * Math.sin(t * 5));
        ctx.beginPath(); for (let y = 1.6; y >= -1.6; y -= 0.05) { const [x, yy] = P(coastX(y) + 0.06, y); y === 1.6 ? ctx.moveTo(x, yy) : ctx.lineTo(x, yy); } ctx.stroke(); ctx.restore();
        const [lx, ly] = tk > 0.5 ? [W * 0.5, Math.min(H * 0.8, P(coastX(0), 0)[1] + W * 0.14)] : P(coastX(-1.3) - 0.9, -1.3); pill(ctx, W, B, pr.coast_label || 'על קו החוף', lx, ly, W * 0.045, { alpha: a * ck }); }
      // arrows from the zone to the neighbourhoods
      const nk = ease((t - (pr.hoods_at == null ? 99 : pr.hoods_at)) / 0.5);
      if (nk > 0) { ctx.save(); ctx.strokeStyle = B.accent; ctx.lineWidth = W * 0.01; ctx.lineCap = 'round'; ctx.globalAlpha = a * nk;
        [-0.5, 0, 0.5].forEach((y) => { const [x0, y0] = PJ(coastX(y) + 1.25, y, 0.03), [x1, y1] = PJ(coastX(y) + 1.25 + 0.5 * nk, y, 0.03), an = Math.atan2(y1 - y0, x1 - x0), hl = W * 0.025;
          ctx.beginPath(); ctx.moveTo(x0, y0); ctx.lineTo(x1, y1); ctx.stroke();
          ctx.beginPath(); ctx.moveTo(x1, y1); ctx.lineTo(x1 - hl * Math.cos(an - 0.6), y1 - hl * Math.sin(an - 0.6)); ctx.moveTo(x1, y1); ctx.lineTo(x1 - hl * Math.cos(an + 0.6), y1 - hl * Math.sin(an + 0.6)); ctx.stroke(); }); ctx.restore();
        const [lx, ly] = tk > 0.5 ? PJ(coastX(0) + 2.4, 0, 0.3) : P(coastX(-1.1) + 2.4, -1.1); pill(ctx, W, B, pr.hoods_label || 'צמוד לשכונות הקיימות', tk > 0.5 ? W * 0.5 : Math.min(lx, W * 0.6), tk > 0.5 ? Math.max(H * 0.2, ly - W * 0.06) : ly, W * 0.045, { alpha: a * nk }); }
      if (pr.counter && t >= pr.counter.at - 0.6) { const c = pr.counter, k = c.jump_at != null ? ease((t - c.jump_at) / (c.dur || 0.8)) : ease((t - c.at) / (c.dur || 2)), n = Math.round(c.from + (c.to - c.from) * k);
        pill(ctx, W, B, n.toLocaleString('en-US') + (c.suffix || ''), W / 2, H * 0.17, W * 0.075, { accent: true, alpha: a * ease((t - c.at + 0.6) / 0.4) });
        if (c.label) pill(ctx, W, B, c.label, W / 2, H * 0.235, W * 0.038, { alpha: a * ease((t - c.at + 0.6) / 0.4) }); }
      if (pr.quote && t >= pr.quote.at) { const q = pr.quote, k = ease((t - q.at) / 0.5), y = H * 0.7 + (1 - k) * H * 0.1, x = W * 0.06, w = W * 0.88;
        ctx.save(); ctx.globalAlpha = a * k; ctx.font = font(440, W * 0.05, B.font); ctx.direction = 'rtl'; ctx.textAlign = 'right';
        const lines = wrapLines(ctx, q.text, w - W * 0.12).slice(0, 4), h = W * 0.16 + lines.length * W * 0.068;
        ctx.shadowColor = 'rgba(0,0,0,0.2)'; ctx.shadowBlur = W * 0.04; ctx.fillStyle = '#fff'; roundRect(ctx, x, y, w, h, W * 0.04); ctx.fill(); ctx.shadowColor = 'transparent';
        ctx.fillStyle = B.accent; ctx.fillRect(x + w - W * 0.025, y + W * 0.04, W * 0.012, h - W * 0.08);
        ctx.fillStyle = '#6b7385'; ctx.font = font(440, W * 0.04, B.font); ctx.fillText(q.head || '', x + w - W * 0.06, y + W * 0.085);
        ctx.fillStyle = B.navy; ctx.font = font(440, W * 0.05, B.font); lines.forEach((l, i) => ctx.fillText(l, x + w - W * 0.06, y + W * 0.16 + i * W * 0.068));
        ctx.restore(); }
      if (pr.title && t >= (pr.title_at || 0)) pill(ctx, W, B, pr.title, pr.title_x != null ? W * pr.title_x : W * 0.7, H * (pr.top || 0.07), W * 0.058, { alpha: a * ease((t - (pr.title_at || 0)) / 0.4) });
      pillChips(ctx, W, H, B, pr.chips, t, a, H * 0.86);
      ctx.restore();
    },
    // coastbuild: the same 3D Hadera coast, continued from coastmap: the towers rise inside Rova HaYam (own name so it counts as its own scene)
    coastbuild(ctx, g, p, W, H, B) { TEMPLATES.coastmap(ctx, g, p, W, H, B); },
    // deal: the agreement is signed by every owner, then a path of stages with the price jumping after the deposit.
    // props {title, sign_at[], stamp_at, path_at, nodes:[{text, done}], next, enter_at, enter_text, price_at, price_text, marks}
    deal(ctx, g, p, W, H, B) {
      const t = p.inT, a = ease(g.start <= 0 ? 1 : t / 0.4) * (1 - ease(p.outT / 0.4)), pr = g.props || {};
      ctx.save(); ctx.globalAlpha = a;
      ctx.fillStyle = '#F3EEE3'; ctx.fillRect(0, 0, W, H);
      const pk = ease((t - (pr.path_at || 99)) / 0.7);
      // a handwritten signature: a tall first letter, joined humps, and a sweep back underneath
      const bz = (p0, p1, p2, p3, out) => { for (let q = 1; q <= 14; q++) { const u = q / 14, m = 1 - u; out.push([m * m * m * p0[0] + 3 * m * m * u * p1[0] + 3 * m * u * u * p2[0] + u * u * u * p3[0], m * m * m * p0[1] + 3 * m * m * u * p1[1] + 3 * m * u * u * p2[1] + u * u * u * p3[1]]); } };
      const sigPts = (seed, L, h) => { const r = (k) => Math.abs(Math.sin(seed * 12.9898 + k * 78.233) * 43758.5) % 1, pts = [[0, 0]], sl = 0.35 + r(9) * 0.25;
        // first letter: a tall loop, its size and lean differ per person
        const H1 = h * (1.6 + r(1) * 0.9); bz([0, 0], [L * (0.0 + r(5) * 0.05), -H1], [L * (0.14 + r(2) * 0.08), -H1 * 0.9], [L * (0.06 + r(6) * 0.05), h * (0.1 + r(7) * 0.3)], pts);
        // the rest of the name: 2–4 joined letters of mixed height, sometimes one with a descender
        let x = pts[pts.length - 1][0], n = 2 + (r(3) * 3 | 0); for (let j = 0; j < n; j++) { const tall = r(30 + j) > 0.7, hj = h * (tall ? 1.1 : 0.35 + r(10 + j) * 0.4), dx = L * (0.08 + r(20 + j) * 0.07), dn = r(40 + j) > 0.75 ? h * 0.9 : h * 0.1;
          bz([x, h * 0.1], [x + dx * 0.1, -hj], [x + dx * 0.6, -hj], [x + dx, dn], pts); x += dx; }
        // the finish: a long underline, either back under the name or a rising tail
        if (r(4) > 0.5) bz([x, h * 0.2], [x + L * 0.12, h * 0.8], [L * 0.3, h * (1 + r(8) * 0.4)], [-L * 0.04, h * 0.55], pts);
        else bz([x, h * 0.2], [x + L * 0.1, h * 0.6], [x + L * 0.22, h * 0.2], [x + L * (0.3 + r(8) * 0.15), -h * 0.9], pts);
        return pts.map(([px, py]) => [px - py * sl, py]); };
      const drawSig = (x0, y0, L, h, k, seed, lw) => { const pts = sigPts(seed, L, h), m = Math.floor(pts.length * k); if (m < 2) return;
        ctx.strokeStyle = '#1d2a5c'; ctx.lineWidth = lw; ctx.lineCap = 'round'; ctx.lineJoin = 'round'; ctx.beginPath(); for (let q = 0; q < m; q++) q ? ctx.lineTo(x0 + pts[q][0], y0 + pts[q][1]) : ctx.moveTo(x0 + pts[q][0], y0 + pts[q][1]); ctx.stroke(); };
      // the contract: the owners sign one after the other, then it flies up and away
      { const sc = 1 - 0.6 * pk, cx = W / 2, cy = H * 0.5 - pk * H * 0.45, w = W * 0.7 * sc, h = W * 1.0 * sc;
        ctx.save(); ctx.globalAlpha = a * (1 - pk); ctx.shadowColor = 'rgba(0,0,0,0.15)'; ctx.shadowBlur = W * 0.04; ctx.fillStyle = '#fff'; roundRect(ctx, cx - w / 2, cy - h / 2, w, h, W * 0.03); ctx.fill(); ctx.shadowColor = 'transparent';
        ctx.fillStyle = B.navy; ctx.font = font(440, W * 0.055 * sc, B.font); ctx.textAlign = 'center'; ctx.direction = 'rtl'; ctx.fillText('הסכם שיתוף', cx, cy - h * 0.38);
        for (let l = 0; l < 4; l++) { ctx.fillStyle = '#d6d0c2'; ctx.fillRect(cx - w * 0.38, cy - h * 0.29 + l * h * 0.045, w * 0.76 - (l === 3 ? w * 0.3 : 0), h * 0.012); }
        const s0 = (pr.sign_at || [1.2])[0], s1 = (pr.path_at || s0 + 2.5) - 0.4, N = pr.signatures || 10, rows = Math.ceil(N / 2);
        for (let i = 0; i < N; i++) { const col = i % 2, row = (i / 2) | 0, lx = cx + (col ? -w * 0.43 : w * 0.05), ly = cy - h * 0.04 + row * h * (0.44 / rows) + h * 0.06, lw = w * 0.38;
          ctx.fillStyle = '#b9b19d'; ctx.fillRect(lx, ly, lw, h * 0.004);
          const st = s0 + (s1 - s0 - 0.5) * i / Math.max(1, N - 1), k = clamp((t - st) / 0.5, 0, 1); if (k > 0) drawSig(lx + lw * (0.12 + ((i * 37) % 10) * 0.012), ly - h * 0.012, lw * 0.95, h * 0.03, k, i * 7 + 3, W * 0.0048 * sc); }
        ctx.restore(); }
      if (pk < 1) pill(ctx, W, B, pr.title || '', W / 2, H * 0.1, W * 0.058, { alpha: a * (1 - pk) });
      // the path as a staircase: each stage is a step up; you step on before the deposit, the price climbs with the steps after it
      if (pk > 0) {
        const nodes = pr.nodes || [], n = nodes.length, nx = pr.next || 1, sw = W * 0.9 / n, d = W * 0.035, bot = H * 0.86;
        const xr = (i) => W * 0.95 - i * sw, top = (i) => H * (0.62 - i * 0.115);
        ctx.save(); ctx.globalAlpha = a * pk;
        pill(ctx, W, B, pr.path_title || '', W / 2, H * 0.11, W * 0.058, { alpha: a * pk });
        ctx.fillStyle = 'rgba(34,41,68,0.12)'; ctx.beginPath(); ctx.ellipse(W * 0.5, bot + W * 0.01, W * 0.5, W * 0.025, 0, 0, Math.PI * 2); ctx.fill();
        nodes.forEach((nd, i) => { const k = ease((t - pr.path_at - 0.2 - i * 0.18) / 0.5); if (k <= 0) return;
          const x1 = xr(i), x0 = x1 - sw, y = bot - (bot - top(i)) * k, col = nd.done ? '#3f8f63' : i === nx ? B.accent : '#39426a', topc = nd.done ? '#5fae82' : i === nx ? '#f0c06a' : '#56608a';
          const side = nd.done ? '#2f6e4b' : i === nx ? '#b97f22' : '#262d4d';
          ctx.fillStyle = side; ctx.beginPath(); ctx.moveTo(x0, y); ctx.lineTo(x0 - d, y - d * 0.7); ctx.lineTo(x0 - d, bot - d * 0.7); ctx.lineTo(x0, bot); ctx.closePath(); ctx.fill();
          ctx.fillStyle = col; ctx.fillRect(x0, y, sw - W * 0.006, bot - y);
          ctx.fillStyle = topc; ctx.beginPath(); ctx.moveTo(x0, y); ctx.lineTo(x1 - W * 0.006, y); ctx.lineTo(x1 - W * 0.006 - d, y - d * 0.7); ctx.lineTo(x0 - d, y - d * 0.7); ctx.closePath(); ctx.fill();
          if (i === nx) { ctx.save(); ctx.strokeStyle = `rgba(227,163,59,${0.35 + 0.35 * Math.sin(t * 5)})`; ctx.lineWidth = W * 0.012; ctx.strokeRect(x0 - W * 0.008, y - W * 0.008, sw + W * 0.004, bot - y + W * 0.016); ctx.restore(); }
          ctx.fillStyle = i === nx ? B.navy : '#fff'; ctx.font = font(440, W * 0.042, B.font); ctx.textAlign = 'center'; ctx.direction = 'rtl';
          const ll = wrapLines(ctx, nd.text, sw * 0.84).slice(0, 2); ll.forEach((l, j) => ctx.fillText(l, x0 + sw / 2, bot - W * 0.05 - (ll.length - 1 - j) * W * 0.055));
          if (nd.done) { const cx = x0 + sw / 2 - d / 2, cy = y - d * 0.35, r = W * 0.03; ctx.fillStyle = '#fff'; ctx.beginPath(); ctx.arc(cx, cy - r, r, 0, Math.PI * 2); ctx.fill();
            ctx.strokeStyle = '#2e7d4f'; ctx.lineWidth = W * 0.008; ctx.lineCap = 'round'; ctx.beginPath(); ctx.moveTo(cx - r * 0.45, cy - r); ctx.lineTo(cx - r * 0.1, cy - r * 0.65); ctx.lineTo(cx + r * 0.45, cy - r * 1.35); ctx.stroke(); } });
        // "you" climbs onto the first step, right before the deposit step
        const ek = ease((t - (pr.enter_at || 99)) / 0.7);
        if (ek > 0) { const tx = xr(nx) + W * 0.05 - d, ty = top(nx - 1) - d * 0.5, ex = tx + (1 - ek) * W * 0.4, bob = Math.abs(Math.sin(t * 7)) * W * 0.008 * (1 - ek), hs = W * 0.03;
          ctx.fillStyle = B.navy; ctx.beginPath(); ctx.arc(ex, ty - hs * 3.1 - bob, hs * 0.75, 0, Math.PI * 2); ctx.fill();
          roundRect(ctx, ex - hs * 0.8, ty - hs * 2.2 - bob, hs * 1.6, hs * 2.2, hs * 0.6); ctx.fill();
          pill(ctx, W, B, pr.enter_text || '', ex, ty - hs * 5, W * 0.046, { alpha: a * ek, maxW: W * 0.6 }); }
        // after the deposit the price climbs: tags grow on the later steps, a red arrow runs up them
        const pu = ease((t - (pr.price_at || 99)) / 0.6);
        if (pu > 0) { const pts = []; for (let i = nx; i < n; i++) pts.push([xr(i) - sw / 2 - d / 2, top(i) - d * 1.2]);
          { const [ax0, ay0] = pts[0], [ax1, ay1] = pts[pts.length - 1], bx = ax0 + (ax1 - ax0) * pu, by = ay0 + (ay1 - ay0) * pu - W * 0.12, sy = ay0 - W * 0.12, ang = Math.atan2(by - sy, bx - ax0);
            ctx.save(); ctx.strokeStyle = '#c0392b'; ctx.fillStyle = '#c0392b'; ctx.lineWidth = W * 0.016; ctx.lineCap = 'round'; ctx.beginPath(); ctx.moveTo(ax0, sy); ctx.lineTo(bx, by); ctx.stroke();
            ctx.translate(bx, by); ctx.rotate(ang); ctx.beginPath(); ctx.moveTo(W * 0.04, 0); ctx.lineTo(-W * 0.015, -W * 0.03); ctx.lineTo(-W * 0.015, W * 0.03); ctx.closePath(); ctx.fill(); ctx.restore(); }
          pts.forEach(([x, y], q) => { const k = ease((t - pr.price_at - q * 0.35) / 0.35); if (k <= 0) return; const sz = W * (0.034 + q * 0.012) * k;
            ctx.save(); ctx.translate(x, y - W * 0.03); ctx.rotate(Math.sin(t * 3 + q) * 0.08); ctx.fillStyle = B.accent; ctx.beginPath(); ctx.moveTo(-sz, -sz * 0.6); ctx.lineTo(sz * 0.6, -sz * 0.6); ctx.lineTo(sz * 1.1, 0); ctx.lineTo(sz * 0.6, sz * 0.6); ctx.lineTo(-sz, sz * 0.6); ctx.closePath(); ctx.fill();
            ctx.fillStyle = B.navy; ctx.font = font(500, sz * 0.8, B.font); ctx.textAlign = 'center'; ctx.fillText('₪', -sz * 0.1, sz * 0.28); ctx.restore(); });
          pill(ctx, W, B, pr.price_text || '', W * 0.7, H * 0.3, W * 0.055, { red: true, alpha: a * pu }); }
        ctx.restore();
      }
      ctx.restore();
    },
    // centermap: central Israel with the sea; zoom to Rehovot East and to Hod Hasharon; a value card with a line chart for each; buildings rise and light up.
    // props {title, years:{at, dur, from, to}, sites:[{name, x, y, at, chart:{at, from, to, from_label, to_label, title}, build_at, lights_at, lights_text}], marks}
    centermap(ctx, g, p, W, H, B) {
      const t = p.inT, a = ease(g.start <= 0 ? 1 : t / 0.4) * (1 - ease(p.outT / 0.4)), pr = g.props || {}, sites = pr.sites || [];
      ctx.save(); ctx.globalAlpha = a;
      const coastX = (y) => -0.18 * y + 0.4 * Math.sin(y * 0.15);   // km; Tel Aviv coast at (0, 0)
      // camera: overview → each site
      const views = [{ at: 0, x: 6, y: 3, ppk: H * 0.68 / 60 }].concat(sites.map((s) => ({ at: s.at, x: s.x, y: s.y, ppk: W * 0.2 })));
      let vi = 0; while (vi + 1 < views.length && views[vi + 1].at <= t) vi++;
      const prev = views[Math.max(0, vi - 1)], cur = views[vi], vk = vi === 0 ? 1 : vi >= 2 ? clamp((t - cur.at) / 2.6, 0, 1) : ease((t - cur.at) / 1.4);
      const lg = (u, v, f) => Math.exp(Math.log(u) + (Math.log(v) - Math.log(u)) * (f == null ? vk : f));
      // site to site: zoom out to the overview on the way and back in, so the viewer sees where we go
      const hop = vi >= 2 && vk < 1, mid = views[0].ppk * 1.6;
      const ppk = hop ? (vk < 0.35 ? lg(prev.ppk, mid, ease(vk / 0.35)) : vk < 0.65 ? mid : lg(mid, cur.ppk, ease((vk - 0.65) / 0.35))) : lg(prev.ppk, cur.ppk);
      const mv = hop ? ease(clamp((vk - 0.2) / 0.45, 0, 1)) : vk, cxk = prev.x + (cur.x - prev.x) * mv, cyk = prev.y + (cur.y - prev.y) * mv;
      const sx0 = W * 0.5, sy0 = H * (0.42 - 0.06 * (vi === 0 ? 0 : vk)), P = (x, y) => [sx0 + (x - cxk) * ppk, sy0 - (y - cyk) * ppk];
      ctx.fillStyle = '#efe6cf'; ctx.fillRect(0, 0, W, H);
      const yTop = cyk + sy0 / ppk + 2, yBot = cyk - (H - sy0) / ppk - 2, step = Math.max(0.05, (yTop - yBot) / 160);
      ctx.beginPath(); ctx.moveTo(-10, P(0, yTop)[1]); for (let y = yTop; y >= yBot; y -= step) { const [x, yy] = P(coastX(y), y); ctx.lineTo(x, yy); } ctx.lineTo(-10, P(0, yBot)[1]); ctx.closePath();
      const sg = ctx.createLinearGradient(0, 0, W * 0.6, 0); sg.addColorStop(0, '#2f7fa6'); sg.addColorStop(1, '#5fb0d0'); ctx.fillStyle = sg; ctx.fill();
      ctx.save(); ctx.clip(); ctx.strokeStyle = 'rgba(255,255,255,0.3)'; ctx.lineWidth = W * 0.003;
      for (let i = 0; i < 30; i++) { const yy = (i / 30) * H + ((t * 12) % (H / 30)); ctx.beginPath(); for (let x = 0; x < W; x += W * 0.03) { const y2 = yy + Math.sin(x / (W * 0.06) + t * 1.5 + i) * W * 0.006; x ? ctx.lineTo(x, y2) : ctx.moveTo(x, y2); } ctx.stroke(); } ctx.restore();
      // cities (soft blobs) and labels
      [['תל אביב', 3, 0, 3.2], ['רחובות', 9.5, -21, 2.2], ['הוד השרון', 12, 17, 1.8], ['נתניה', -2, 30, 2]].forEach(([n, x, y, r]) => { const [px, py] = P(x, y);
        ctx.fillStyle = 'rgba(150,160,180,0.45)'; ctx.beginPath(); ctx.ellipse(px, py, r * ppk, r * ppk * 0.8, 0.3, 0, Math.PI * 2); ctx.fill();
        if (ppk < W * 0.03 || !sites.some((s) => s.name.indexOf(n) >= 0)) pill(ctx, W, B, n, px, py - r * ppk * 0.9 - W * 0.03, W * 0.036, { alpha: a * 0.95 }); });
      // sites: a plot with a mini model
      sites.forEach((s, i) => { const [px, py] = P(s.x, s.y), k = ease((t - s.at - 0.6) / 0.5); if (t < s.at - 0.2) { ctx.fillStyle = B.accent; ctx.beginPath(); ctx.arc(px, py, W * 0.012, 0, Math.PI * 2); ctx.fill(); return; }
        const sz = ppk * 1.2, iso = (u, v, z) => [px + (u - v) * sz * 0.5, py + (u + v) * sz * 0.29 - (z || 0) * sz * 0.5];
        // the existing city around the site: grey blocks (seen when zoomed in)
        if (ppk > W * 0.05) { const ga = clamp((ppk - W * 0.05) / (W * 0.1), 0, 1); ctx.save(); ctx.globalAlpha *= ga;
          if (s.orchards) { // citrus orchards all around: green ground and rows of round trees
            ctx.fillStyle = 'rgba(122,168,92,0.55)'; ctx.beginPath(); [iso(-4.6, -4.6), iso(4.6, -4.6), iso(4.6, 4.6), iso(-4.6, 4.6)].forEach(([x, y], j) => j ? ctx.lineTo(x, y) : ctx.moveTo(x, y)); ctx.closePath(); ctx.fill();
            for (let u = -4.4; u <= 4.4; u += 0.42) for (let v = -4.4; v <= 4.4; v += 0.42) { if (Math.abs(u) < 1.4 && Math.abs(v) < 1.4) continue; if (Math.abs(u) < 0.12 || Math.abs(v - 2.6) < 0.12) continue;
              const [qx, qy] = iso(u, v); if (qy < H * 0.1 || qy > H * 0.97 || qx < -W * 0.05 || qx > W * 1.05) continue; const r = sz * 0.085, sway = Math.sin(t * 1.5 + u * 2 + v) * r * 0.08;
              ctx.fillStyle = '#3d6b35'; ctx.beginPath(); ctx.ellipse(qx + sway, qy - r * 0.7, r, r * 0.85, 0, 0, Math.PI * 2); ctx.fill();
              ctx.fillStyle = '#5e9a4a'; ctx.beginPath(); ctx.ellipse(qx + sway - r * 0.25, qy - r * 0.95, r * 0.55, r * 0.45, 0, 0, Math.PI * 2); ctx.fill();
              if (((u * 7 + v * 13) | 0) % 3 === 0) { ctx.fillStyle = '#f0a030'; ctx.beginPath(); ctx.arc(qx + sway + r * 0.35, qy - r * 0.55, r * 0.16, 0, Math.PI * 2); ctx.fill(); } } }
          else for (let u = -4.2; u <= 4.2; u += 0.75) for (let v = -4.2; v <= 4.2; v += 0.75) { if (Math.abs(u) < 1.5 && Math.abs(v) < 1.5) continue; const hsh = Math.abs(Math.sin(u * 12.9898 + v * 78.233 + i) * 43758.5) % 1; if (hsh < 0.55) continue;
            const [qx, qy] = iso(u, v); if (qy < H * 0.12 || qy > H * 0.95 || qx < -W * 0.1 || qx > W * 1.1) continue;
            isoBox(ctx, iso, u - 0.25, v - 0.25, 0.5, 0.5, 0.2 + (hsh - 0.55) * 1.4, '#c9cedb', '#a9b0c3', '#8e96ad', W, false, 0); }
          ctx.strokeStyle = 'rgba(120,128,150,0.55)'; ctx.lineWidth = W * 0.008; [[-1.5, -4.5, -1.5, 4.5], [1.5, -4.5, 1.5, 4.5], [-4.5, -1.5, 4.5, -1.5], [-4.5, 1.5, 4.5, 1.5]].forEach(([u0, v0, u1, v1]) => { const [x0, y0] = iso(u0, v0), [x1, y1] = iso(u1, v1); ctx.beginPath(); ctx.moveTo(x0, y0); ctx.lineTo(x1, y1); ctx.stroke(); });
          ctx.restore(); }
        ctx.beginPath(); [iso(-1, -1), iso(1, -1), iso(1, 1), iso(-1, 1)].forEach(([x, y], j) => j ? ctx.lineTo(x, y) : ctx.moveTo(x, y)); ctx.closePath();
        ctx.fillStyle = `rgba(227,163,59,${0.4 + 0.2 * Math.sin(t * 3)})`; ctx.fill(); ctx.strokeStyle = B.accent; ctx.lineWidth = W * 0.006; ctx.stroke();
        if (s.build_at != null) { const lit = ease((t - (s.lights_at || 99)) / 0.6); for (let u = -0.75; u <= 0.76; u += 0.5) for (let v = -0.75; v <= 0.76; v += 0.5) { const kk = ease((t - s.build_at - (u + v + 1.5) * 0.2) / 0.6); if (kk <= 0) continue;
          isoBox(ctx, iso, u - 0.17, v - 0.17, 0.34, 0.34, (1.2 + ((u * 10 + v * 7) % 3 + 3) % 3 * 0.5) * kk, '#F7F3EA', '#d8cfbb', '#bfb39a', W, true, lit); } }
        if (k > 0) pill(ctx, W, B, s.name, px, py - sz * 1.1, W * 0.05, { accent: true, alpha: a * k });
        // value card with a line chart
        const ch = s.chart; if (ch && t >= ch.at && (i === sites.length - 1 || t < sites[i + 1].at)) { const ck = ease((t - ch.at) / 0.5), x = W * 0.06, y = H * 0.66, w = W * 0.88, h = H * 0.27;
          ctx.save(); ctx.globalAlpha = a * ck; ctx.shadowColor = 'rgba(0,0,0,0.18)'; ctx.shadowBlur = W * 0.04; ctx.fillStyle = '#fff'; roundRect(ctx, x, y, w, h, W * 0.04); ctx.fill(); ctx.shadowColor = 'transparent';
          ctx.direction = 'rtl'; ctx.textAlign = 'right'; ctx.fillStyle = '#6b7385'; ctx.font = font(440, W * 0.038, B.font); ctx.textAlign = 'left'; ctx.fillText(ch.title || '', x + W * 0.05, y + W * 0.08);
          const gx0 = x + W * 0.1, gx1 = x + w - W * 0.1, gy0 = y + h - W * 0.1, gy1 = y + W * 0.2, lk = clamp((t - ch.at - 0.3) / 1.6, 0, 1);
          ctx.strokeStyle = '#e1dccf'; ctx.lineWidth = W * 0.003; for (let r = 0; r < 4; r++) { const yy = gy0 - (gy0 - gy1) * r / 3; ctx.beginPath(); ctx.moveTo(gx0, yy); ctx.lineTo(gx1, yy); ctx.stroke(); }
          const pt = (f) => [gx0 + (gx1 - gx0) * f, gy0 - (gy0 - gy1) * (ch.from / ch.to + (1 - ch.from / ch.to) * Math.pow(f, 1.5))];
          ctx.strokeStyle = B.accent; ctx.lineWidth = W * 0.012; ctx.lineJoin = 'round'; ctx.beginPath(); for (let q = 0; q <= 40; q++) { const [xx, yy] = pt(q / 40 * lk); q ? ctx.lineTo(xx, yy) : ctx.moveTo(xx, yy); } ctx.stroke();
          const [ax, ay] = pt(0); ctx.fillStyle = B.navy; ctx.beginPath(); ctx.arc(ax, ay, W * 0.014, 0, Math.PI * 2); ctx.fill();
          ctx.restore(); pill(ctx, W, B, ch.from_label, ax + W * 0.02, ay + W * 0.055, W * 0.04, { align: 'left', alpha: a * ck });
          if (t >= (ch.to_at || ch.at + 1.6)) { const [bx, by] = pt(1), kk = ease((t - (ch.to_at || ch.at + 1.6)) / 0.4); ctx.save(); ctx.globalAlpha = a * kk; ctx.fillStyle = B.accent; ctx.beginPath(); ctx.arc(bx, by, W * 0.018, 0, Math.PI * 2); ctx.fill(); ctx.restore();
            pill(ctx, W, B, ch.to_label, bx - W * 0.02, by - W * 0.06, W * 0.05, { accent: true, align: 'right', alpha: a * kk }); } }
        if (s.lights_at != null && t >= s.lights_text_at) pill(ctx, W, B, s.lights_text || '', W / 2, H * 0.58, W * 0.055, { accent: true, alpha: a * ease((t - s.lights_text_at) / 0.4) });
      });
      if (pr.title) pill(ctx, W, B, pr.title, W / 2, H * 0.07, W * 0.056, {});
      if (pr.years && t < (sites[0] ? sites[0].at + 0.3 : 99)) { const y = pr.years, k = ease((t - y.at) / (y.dur || 3)); pill(ctx, W, B, k >= 1 && y.to_label ? y.to_label : String(Math.round(y.from + (y.to - y.from) * k)), W * 0.66, H * 0.5, W * 0.1, { accent: true, alpha: a * ease((t - y.at + 0.3) / 0.3) }); }
      ctx.restore();
    },
    // ===== Rehovot ("למה רחובות", 2026-12-14). New scenes for this video only; do not reuse in other videos. =====
    // rhopener: first frame = thumbnail (citrus orchards, the city behind, a gold plot, the title). The camera descends to the plot,
    // a building rises floor by floor, a family walks in, a price card shows "almost half", then a chart: capital market (jumpy candles) vs land (a steady climb).
    // props {title:[l1,l2], title_until, build_at, family_at, half_at, chart_at, risk_at, back_at, chips:[{at,text,accent}], half_label, full_label, marks}
    rhopener(ctx, g, p, W, H, B) {
      const t = p.inT, a = ease(g.start <= 0 ? 1 : t / 0.4) * (1 - ease(p.outT / 0.4)), pr = g.props || {};
      const ca = pr.chart_at == null ? 99 : pr.chart_at, bk = pr.back_at == null ? 99 : pr.back_at;
      ctx.save(); ctx.globalAlpha = a;
      const desc = ease(t / 5), back = ease((t - bk) / 1.6);
      const k = W * (0.075 + 0.085 * desc - 0.05 * back), yaw = -0.5 + 0.045 * t;
      const P = rhCam(W, { cx: W * 0.5, cy: H * (0.62 - 0.03 * desc), k, tilt: 0.95 + 0.1 * desc - 0.06 * back, yaw });
      const sk = ctx.createLinearGradient(0, 0, 0, H * 0.45); sk.addColorStop(0, '#86bde6'); sk.addColorStop(1, '#f3efe3'); ctx.fillStyle = sk; ctx.fillRect(0, 0, W, H);
      rhQuad(ctx, P, -16, -16, 16, 16, 0, '#b5c784');
      // patchwork fields, citrus orchards in some of them
      const trees = [];
      for (let i = -5; i <= 4; i++) for (let j = -5; j <= 3; j++) {
        const x0 = i * 2.2 + 0.15, y0 = j * 1.6 + 0.1, x1 = x0 + 2.0, y1 = y0 + 1.4, r = rhRand(i * 31 + j * 7);
        if (x1 > -1.4 && x0 < 1.4 && y1 > -1.4 && y0 < 1.4) continue;   // the plot
        if (x0 < 2.6 && x1 > 2.2) continue;   // the road
        rhQuad(ctx, P, x0, y0, x1, y1, 0, r < 0.33 ? '#a3bb6f' : r < 0.66 ? '#c4cf8e' : '#d8cf9c');
        if (r < 0.5 && Math.abs(i) + Math.abs(j) < 7) for (let u = x0 + 0.25; u < x1; u += 0.45) for (let v = y0 + 0.25; v < y1; v += 0.45) trees.push([u, v]);
      }
      rhQuad(ctx, P, 2.15, -16, 2.65, 16, 0, '#c9c7bd'); rhQuad(ctx, P, -16, -1.75, 16, -1.45, 0, '#c9c7bd');
      // the plot: gold, dashed, breathing until the building rises
      const ba = pr.build_at == null ? 99 : pr.build_at, bt = t - ba;
      ctx.save(); ctx.setLineDash([W * 0.02, W * 0.012]); ctx.lineDashOffset = -t * 40;
      rhQuad(ctx, P, -1.25, -1.25, 1.25, 1.25, 0, `rgba(227,163,59,${0.35 + 0.2 * Math.sin(t * 5) * (1 - ease(bt / 0.6))})`, B.accent, W * 0.007); ctx.restore();
      // 3D things, far first: orchard trees, the city behind, the new building
      const items = trees.map(([x, y]) => ({ d: P(x, y, 0)[3], draw: () => rhTree(ctx, P, k, x, y, 0.34, '#3f7a3a', true, Math.sin(t * 2 + x)) }));
      for (let i = 0; i < 9; i++) for (let j = 0; j < 4; j++) {
        const r = rhRand(i * 13 + j * 5 + 3), x = -7.5 + i * 1.75 + r * 0.4, y = 5.2 + j * 1.5, h = 0.5 + r * 1.6 + (i === 4 && j === 1 ? 1.4 : 0);
        items.push({ d: P(x + 0.45, y + 0.45, 0)[3], draw: () => rhBox(ctx, P, x, y, x + 0.9, y + 0.9, h, { top: '#e4e6ea', side: '#b3bac8', front: '#c9cfd9' }) });
      }
      const FL = 10, fh = 0.3, floors = bt <= 0 ? 0 : Math.min(FL, bt / 2.2 * FL);
      if (floors > 0) items.push({ d: P(0, 0, 0)[3], draw: () => {
        rhBox(ctx, P, -0.65, -0.5, 0.65, 0.5, fh * floors, { top: '#ffffff', side: '#a9b4c6', front: '#d3dae6', fh, win: (f) => f === 5 && t > (pr.family_at || 99) + 1.6 ? '#ffd27a' : 'rgba(70,95,130,0.55)' });
        if (floors < FL) rhQuad(ctx, P, -0.65, -0.5, 0.65, 0.5, fh * floors, null, B.accent, W * 0.006); } });
      items.sort((m, n) => n.d - m.d).forEach((it) => it.draw());
      // the family walks from the road to the door
      const fa = pr.family_at == null ? 99 : pr.family_at, fk = ease((t - fa) / 2.4);
      if (t >= fa) [['#2e5c8a', 0.42], ['#c0392b', 0.4], ['#16a085', 0.27], ['#8e44ad', 0.23]].forEach(([col, hh], i) => {
        const kk = clamp(fk * 1.2 - i * 0.06, 0, 1), x = 2.4 + (-0.15 + i * 0.22 - 2.4) * kk, y = -2.6 + (-0.62 + 2.6) * kk - i * 0.05, [px, py, s] = P(x, y, 0);
        ctx.save(); ctx.globalAlpha *= ease((t - fa) / 0.4); rhPerson(ctx, px, py, hh * k * s * 2.6, col, t + i, kk < 1); ctx.restore(); });
      // the price card (top end side, clear of the presenter window): full price, and the part you pay "almost half"
      const ha = pr.half_at == null ? 99 : pr.half_at, hk = ease((t - ha) / 0.5) * (1 - ease((t - ca) / 0.4));
      if (hk > 0) {
        const x = W * 0.5, y = H * 0.07, w = W * 0.45, h = H * 0.2;
        ctx.save(); ctx.globalAlpha *= hk; ctx.translate(0, (1 - hk) * -W * 0.05); rhCard(ctx, x, y, w, h, W * 0.03);
        ctx.direction = 'rtl'; ctx.textAlign = 'right'; ctx.fillStyle = B.navy; ctx.font = font(440, W * 0.036, B.font);
        ctx.fillText(fitStr(ctx, pr.full_label || 'מחיר דירה חדשה', w * 0.86), x + w * 0.93, y + h * 0.22);
        ctx.fillStyle = '#d9dce4'; roundRect(ctx, x + w * 0.07, y + h * 0.3, w * 0.86, h * 0.14, h * 0.07); ctx.fill();
        ctx.fillStyle = B.navy; roundRect(ctx, x + w * 0.07, y + h * 0.3, w * 0.86, h * 0.14, h * 0.07); ctx.fill();
        ctx.fillStyle = B.navy; ctx.font = font(440, W * 0.036, B.font); ctx.fillText(fitStr(ctx, pr.half_label || 'בקרקע: כמעט חצי', w * 0.86), x + w * 0.93, y + h * 0.63);
        const fill = 0.48 * ease((t - ha - 0.4) / 0.9);
        ctx.fillStyle = '#d9dce4'; roundRect(ctx, x + w * 0.07, y + h * 0.71, w * 0.86, h * 0.14, h * 0.07); ctx.fill();
        ctx.fillStyle = B.accent; roundRect(ctx, x + w * 0.93 - w * 0.86 * fill, y + h * 0.71, Math.max(h * 0.14, w * 0.86 * fill), h * 0.14, h * 0.07); ctx.fill();
        ctx.restore();
      }
      // the chart: capital market (jumpy candles) above, land (a steady climbing line) below
      const ck = ease((t - ca) / 0.6) * (1 - ease((t - bk) / 0.6));
      if (ck > 0) {
        ctx.save(); ctx.globalAlpha *= ck; const x = W * 0.06, y = H * 0.32, w = W * 0.88, h = H * 0.44; ctx.translate(0, (1 - ck) * H * 0.05);
        rhCard(ctx, x, y, w, h, W * 0.04);
        const row = (ry, label) => { ctx.direction = 'rtl'; ctx.textAlign = 'right'; ctx.font = font(440, W * 0.045, B.font); ctx.fillStyle = B.navy; ctx.fillText(label, x + w * 0.94, ry); };
        row(y + h * 0.1, pr.market_label || 'שוק ההון'); row(y + h * 0.56, pr.land_label || 'קרקע');
        const n = 16, tt = clamp((t - ca) / 2.2, 0, 1), shake = ease((t - (pr.risk_at || 99)) / 0.4);
        let v = 0.5; for (let i = 0; i < n * tt; i++) {   // candles
          const r1 = rhRand(i * 3 + 1), r2 = rhRand(i * 7 + 2), up = r1 > 0.45, o = v, c = clamp(v + (up ? 1 : -1) * (0.12 + r2 * 0.28), 0.05, 0.95); v = c;
          const cx = x + w * (0.07 + 0.86 * i / n), top = y + h * 0.14, hh = h * 0.3, j = shake * Math.sin(t * 30 + i) * W * 0.004;
          ctx.strokeStyle = up ? '#2e7d4f' : '#c0392b'; ctx.lineWidth = W * 0.004; ctx.beginPath(); ctx.moveTo(cx + w * 0.02 + j, top + hh * (1 - Math.max(o, c) - 0.08)); ctx.lineTo(cx + w * 0.02 + j, top + hh * (1 - Math.min(o, c) + 0.08)); ctx.stroke();
          ctx.fillStyle = up ? '#2e7d4f' : '#c0392b'; ctx.fillRect(cx + w * 0.005 + j, top + hh * (1 - Math.max(o, c)), w * 0.03, Math.max(2, hh * Math.abs(c - o)));
        }
        const lt = clamp((t - ca - 0.4) / 2.6, 0, 1), top2 = y + h * 0.62, hh2 = h * 0.32;   // land: a smooth rise
        ctx.strokeStyle = B.accent; ctx.lineWidth = W * 0.012; ctx.lineCap = 'round'; ctx.beginPath();
        for (let q = 0; q <= 40 * lt; q++) { const u = q / 40, px = x + w * (0.08 + 0.84 * u), py = top2 + hh2 * (0.9 - 0.8 * (u * u * 0.4 + u * 0.6) + 0.02 * Math.sin(u * 9)); q ? ctx.lineTo(px, py) : ctx.moveTo(px, py); }
        ctx.stroke();
        if (lt > 0) { const u = lt, px = x + w * (0.08 + 0.84 * u), py = top2 + hh2 * (0.9 - 0.8 * (u * u * 0.4 + u * 0.6) + 0.02 * Math.sin(u * 9)); ctx.fillStyle = B.accent; ctx.beginPath(); ctx.arc(px, py, W * 0.018, 0, Math.PI * 2); ctx.fill(); }
        ctx.restore();
      }
      // texts: the two-line title on the first frame (thumbnail), then one chip at a time at the bottom
      const tu = pr.title_until == null ? 2 : pr.title_until, tk = 1 - ease((t - tu) / 0.35);
      if (tk > 0 && pr.title) { pill(ctx, W, B, pr.title[0], W / 2, H * 0.79, W * 0.075, { alpha: a * tk }); pill(ctx, W, B, pr.title[1], W / 2, H * 0.875, W * 0.062, { accent: true, alpha: a * tk }); }
      pillChips(ctx, W, H, B, (pr.chips || []).filter((c) => c.at >= tu), t, a, H * 0.87);
      ctx.restore();
    },
    // rhgrow: a turning globe with gold pins, coins fly from it into one plot ("the big investors put money in land"), three number tokens;
    // then reason 1: a fenced plot that stays the same size while a printer fails to print land and people keep arriving around it.
    // props {title, sub, sub_at, tokens_at, one_at, one_text, print_at, fail_at, crowd_at, crowd_text, lock_at, marks}
    rhgrow(ctx, g, p, W, H, B) {
      const t = p.inT, a = ease(g.start <= 0 ? 1 : t / 0.4) * (1 - ease(p.outT / 0.4)), pr = g.props || {};
      const one = pr.one_at == null ? 99 : pr.one_at, kB = ease((t - one) / 0.6);
      ctx.save(); ctx.globalAlpha = a;
      ctx.fillStyle = '#F3EEE3'; ctx.fillRect(0, 0, W, H);
      const crK = ease((t - (pr.crowd_at == null ? 99 : pr.crowd_at) + 0.3) / 0.7), plotC = [W * 0.5, H * (0.76 - 0.16 * kB + 0.0 * crK)], plotS = W * (0.2 + 0.06 * kB);
      const iso = (u, v, z) => [plotC[0] + (u - v) * plotS * 0.87, plotC[1] + (u + v) * plotS * 0.5 - (z || 0) * plotS];
      if (kB < 1) {   // the globe
        ctx.save(); ctx.globalAlpha *= 1 - kB; const gx = W * 0.5, gy = H * 0.4, R = W * 0.28, rot = t * 0.35;
        const og = ctx.createRadialGradient(gx - R * 0.3, gy - R * 0.3, R * 0.1, gx, gy, R); og.addColorStop(0, '#4f86c6'); og.addColorStop(1, '#1f3f73');
        ctx.fillStyle = og; ctx.beginPath(); ctx.arc(gx, gy, R, 0, Math.PI * 2); ctx.fill();
        ctx.save(); ctx.beginPath(); ctx.arc(gx, gy, R, 0, Math.PI * 2); ctx.clip();
        for (let la = -75; la <= 75; la += 7.5) for (let lo = 0; lo < 360; lo += 7.5) {   // land dots: a simple noise field
          const n = Math.sin(lo * 0.05 + 1.3) * Math.cos(la * 0.07) + Math.sin(lo * 0.11 + la * 0.05) * 0.6; if (n < 0.45) continue;
          const L = (lo * Math.PI / 180) + rot, c = Math.cos(la * Math.PI / 180), z = Math.cos(L) * c; if (z < 0) continue;
          ctx.fillStyle = `rgba(150,200,120,${0.5 + 0.5 * z})`; ctx.beginPath(); ctx.arc(gx + Math.sin(L) * c * R, gy - Math.sin(la * Math.PI / 180) * R, R * 0.035 * (0.6 + 0.4 * z), 0, Math.PI * 2); ctx.fill(); }
        ctx.restore();
        ctx.strokeStyle = 'rgba(255,255,255,0.25)'; ctx.lineWidth = W * 0.003; for (let m = 0; m < 6; m++) { const L = rot + m * Math.PI / 6; ctx.beginPath(); ctx.ellipse(gx, gy, Math.abs(Math.sin(L)) * R, R, 0, 0, Math.PI * 2); ctx.stroke(); }
        const pins = [[40, 20], [95, 35], [160, 50], [215, -15], [280, 30], [330, 10]].map(([lo, la], i) => { const L = lo * Math.PI / 180 + rot, c = Math.cos(la * Math.PI / 180); return { x: gx + Math.sin(L) * c * R, y: gy - Math.sin(la * Math.PI / 180) * R, z: Math.cos(L) * c, i }; });
        pins.forEach((q) => { if (q.z < 0.05) return; const k2 = ease((t - 0.2 - q.i * 0.15) / 0.4); ctx.fillStyle = B.accent; ctx.beginPath(); ctx.arc(q.x, q.y - W * 0.03 * k2, W * 0.018 * k2, Math.PI, 0); ctx.lineTo(q.x, q.y); ctx.closePath(); ctx.fill(); });
        ctx.restore();
      }
      // the plot (fenced, fixed size)
      const lockK = ease((t - (pr.lock_at || 99)) / 0.4);
      rhPoly(ctx, [iso(-1, -1), iso(1, -1), iso(1, 1), iso(-1, 1)], '#a8c07a');
      for (let i = -0.75; i <= 0.76; i += 0.5) for (let j = -0.75; j <= 0.76; j += 0.5) { const [x, y] = iso(i, j); ctx.fillStyle = '#7fa35b'; ctx.beginPath(); ctx.ellipse(x, y, plotS * 0.1, plotS * 0.05, 0, 0, Math.PI * 2); ctx.fill(); }
      const coins = clamp(Math.floor((t - (pr.sub_at == null ? 1.6 : pr.sub_at) - 0.9) / 0.14) + 1, 0, 18) * (1 - kB);
      for (let c = 0; c < coins; c++) { const [x, y] = iso(-0.3 + (c % 3) * 0.3, 0.2, 0); ctx.fillStyle = B.accent; ctx.strokeStyle = '#b07a1e'; ctx.lineWidth = W * 0.003; ctx.beginPath(); ctx.ellipse(x, y - Math.floor(c / 3) * plotS * 0.06, plotS * 0.1, plotS * 0.05, 0, 0, Math.PI * 2); ctx.fill(); ctx.stroke(); }
      if (kB < 1) {   // coins arc from the globe and land ON the stack (drawn after the plot, so they never pass under it)
        ctx.save(); ctx.globalAlpha *= 1 - kB; const gx = W * 0.5, gy = H * 0.4, R = W * 0.28, ca = pr.sub_at == null ? 1.6 : pr.sub_at;
        for (let c = 0; c < 18; c++) { const st0 = ca + c * 0.14, u = clamp((t - st0) / 0.9, 0, 1); if (u <= 0 || u >= 1) continue;
          const sx = gx + Math.cos(c * 2.1) * R * 0.8, sy = gy + Math.sin(c * 1.3) * R * 0.5, [ex, ey0] = iso(-0.3 + (c % 3) * 0.3, 0.2, 0), ey = ey0 - Math.floor(c / 3) * plotS * 0.06;
          const px = sx + (ex - sx) * u, py = sy + (ey - sy) * u - Math.sin(u * Math.PI) * H * 0.08, flat = u > 0.85 ? 1 : 0.4 + 0.6 * Math.abs(Math.cos(t * 8 + c)), rr = W * 0.022 + (plotS * 0.1 - W * 0.022) * u;
          ctx.fillStyle = B.accent; ctx.strokeStyle = '#b07a1e'; ctx.lineWidth = W * 0.003; ctx.beginPath(); ctx.ellipse(px, py, rr, rr * (u > 0.85 ? 0.5 : flat), 0, 0, Math.PI * 2); ctx.fill(); ctx.stroke(); }
        ctx.restore(); }
      ctx.strokeStyle = lockK > 0 ? B.accent : '#6b5a45'; ctx.lineWidth = W * (0.006 + 0.004 * lockK * (0.5 + 0.5 * Math.sin(t * 8)));
      for (let s2 = 0; s2 < 4; s2++) { const c4 = [[-1, -1], [1, -1], [1, 1], [-1, 1], [-1, -1]], [u0, v0] = c4[s2], [u1, v1] = c4[s2 + 1];
        const A0 = iso(u0, v0, 0), A1 = iso(u1, v1, 0), T0 = iso(u0, v0, 0.18), T1 = iso(u1, v1, 0.18);
        ctx.beginPath(); ctx.moveTo(T0[0], T0[1]); ctx.lineTo(T1[0], T1[1]); ctx.stroke(); for (let q = 0; q <= 6; q++) { const u = q / 6; ctx.beginPath(); ctx.moveTo(A0[0] + (A1[0] - A0[0]) * u, A0[1] + (A1[1] - A0[1]) * u); ctx.lineTo(T0[0] + (T1[0] - T0[0]) * u, T0[1] + (T1[1] - T0[1]) * u); ctx.stroke(); } }
      if (lockK > 0) { const [lx, ly] = iso(1, 1, 0.3); ctx.save(); ctx.globalAlpha *= lockK; ctx.fillStyle = B.accent; roundRect(ctx, lx - W * 0.04, ly - W * 0.02, W * 0.08, W * 0.065, W * 0.012); ctx.fill();
        ctx.strokeStyle = B.accent; ctx.lineWidth = W * 0.012; ctx.beginPath(); ctx.arc(lx, ly - W * 0.02, W * 0.025, Math.PI, 0); ctx.stroke(); ctx.restore(); }
      // tokens 1 2 3
      const tka = pr.tokens_at == null ? 99 : pr.tokens_at;
      for (let i = 0; i < 3; i++) { const k2 = ease((t - tka - i * 0.15) / 0.4); if (k2 <= 0) continue;
        const x = W * (0.65 - i * 0.15), y = H * 0.92 - (1 - k2) * H * 0.05, r = W * 0.05;
        ctx.save(); ctx.globalAlpha *= k2 * (1 - kB); ctx.fillStyle = i === 0 ? B.accent : B.navy; ctx.beginPath(); ctx.arc(x, y, r, 0, Math.PI * 2); ctx.fill();
        ctx.fillStyle = i === 0 ? B.charcoal : '#fff'; ctx.font = font(440, r * 1.1, B.font); ctx.textAlign = 'center'; ctx.fillText(String(i + 1), x, y + r * 0.38); ctx.restore(); }
      if (kB > 0) {   // the printer that cannot print land
        const pa = pr.print_at == null ? 99 : pr.print_at, la = pr.land_at == null ? pa + 1.1 : pr.land_at, fail = ease((t - (pr.fail_at || 99)) / 0.3), pk = ease((t - pa) / 0.4) * (1 - ease((t - (pr.fail_at || 99) - 0.5) / 0.4));
        if (pk > 0) {   // a desktop 3D printer: frame, spool and filament, gantry with nozzle, bed. It prints a small house layer by layer, then tries a plot of land: nothing comes out.
          ctx.save(); ctx.globalAlpha *= pk; const x0 = W * 0.17, w = W * 0.6, y0 = H * 0.15, h = H * 0.23, bedY = y0 + h * 0.86, cx = x0 + w / 2;
          rhCard(ctx, x0 - W * 0.02, y0 - W * 0.02, w + W * 0.04, h + W * 0.06, W * 0.02, 'rgba(255,255,255,0.85)');
          ctx.fillStyle = B.navy; ctx.fillRect(x0, y0, w * 0.05, h); ctx.fillRect(x0 + w * 0.95, y0, w * 0.05, h); ctx.fillRect(x0, y0, w, h * 0.11); ctx.fillRect(x0 - w * 0.03, y0 + h * 0.96, w * 1.06, h * 0.05);
          ctx.fillStyle = B.accent; ctx.font = font(700, h * 0.085, B.font); ctx.textAlign = 'center'; ctx.fillText('3D PRINTER', cx, y0 + h * 0.085);
          ctx.fillStyle = '#b9c0cc'; ctx.fillRect(x0 + w * 0.12, bedY, w * 0.76, h * 0.04); ctx.fillStyle = '#8a95a8'; ctx.fillRect(x0 + w * 0.12, bedY + h * 0.04, w * 0.76, h * 0.03);
          // the house: walls then roof, printed in N layers
          const N = 16, hw = w * 0.34, wallH = h * 0.3, roofH = h * 0.2, lh = (wallH + roofH) / N, hk = clamp((t - pa - 0.15) / 0.65, 0, 1), hFade = 1 - ease((t - la - 0.05) / 0.3);
          const widthAt = (z) => z < wallH ? hw : Math.max(0, (hw * 1.15) * (1 - (z - wallH) / roofH));
          const done = hk * N, nDone = Math.floor(done);
          let nx = cx, nzY = bedY - wallH - roofH - h * 0.03;
          if (hFade > 0) { ctx.save(); ctx.globalAlpha *= hFade;
            for (let i = 0; i < Math.min(N, Math.ceil(done)); i++) { const z = i * lh, ww = widthAt(z + lh * 0.5), part = i < nDone ? 1 : done - nDone, yy = bedY - z - lh;
              ctx.fillStyle = i % 2 ? '#d98f2b' : B.accent; ctx.fillRect(cx - ww / 2, yy, ww * part, lh * 0.92); }
            if (hk >= 1) { ctx.fillStyle = 'rgba(34,41,68,0.55)'; ctx.fillRect(cx - hw * 0.12, bedY - wallH * 0.55, hw * 0.24, wallH * 0.55); ctx.fillRect(cx + hw * 0.22, bedY - wallH * 0.85, hw * 0.16, wallH * 0.2); ctx.fillRect(cx - hw * 0.38, bedY - wallH * 0.85, hw * 0.16, wallH * 0.2);
              rhCheck(ctx, cx + hw * 0.62, bedY - wallH - roofH * 0.6, h * 0.07, ease((t - pa - 0.8) / 0.3)); }
            ctx.restore();
            if (hk < 1) { const z = Math.min(nDone, N - 1) * lh, ww = widthAt(z + lh * 0.5); nx = cx - ww / 2 + ww * (done - nDone); nzY = bedY - z - lh; } }
          // the land: a dashed plot outline on the bed; the nozzle sweeps over it and nothing comes out
          const lk = ease((t - la - 0.3) / 0.35);
          if (lk > 0) { ctx.save(); ctx.globalAlpha *= lk; ctx.setLineDash([w * 0.03, w * 0.02]); ctx.strokeStyle = '#4f7a35'; ctx.lineWidth = W * 0.006;
            rhPoly(ctx, [[cx, bedY - h * 0.2], [cx + w * 0.3, bedY - h * 0.1], [cx, bedY], [cx - w * 0.3, bedY - h * 0.1]], 'rgba(127,163,91,0.18)', '#4f7a35'); ctx.setLineDash([]);
            ctx.fillStyle = '#4f7a35'; ctx.font = font(700, h * 0.11, B.font); ctx.fillText('?', cx, bedY - h * 0.065); ctx.restore();
            nzY = bedY - h * 0.22; if (fail < 1) nx = cx + Math.sin((t - la) * 7) * w * 0.28; }
          // gantry + nozzle + filament from the spool
          const gy = Math.max(nzY - h * 0.14, y0 + h * 0.22);
          ctx.fillStyle = '#5b6478'; ctx.fillRect(x0 + w * 0.05, gy - h * 0.03, w * 0.9, h * 0.035);
          ctx.fillStyle = '#3d4558'; roundRect(ctx, nx - w * 0.06, gy - h * 0.06, w * 0.12, h * 0.1, w * 0.012); ctx.fill();
          ctx.fillStyle = '#c9ced8'; ctx.beginPath(); ctx.moveTo(nx - w * 0.025, gy + h * 0.04); ctx.lineTo(nx + w * 0.025, gy + h * 0.04); ctx.lineTo(nx, gy + h * 0.1); ctx.closePath(); ctx.fill();
          if (hk > 0 && hk < 1) { ctx.fillStyle = '#ffcf7a'; ctx.beginPath(); ctx.arc(nx, gy + h * 0.115, h * 0.012, 0, Math.PI * 2); ctx.fill(); }
          const spx = x0 + w * 1.02 + W * 0.05, spy = y0 + h * 0.22, spr = W * 0.06;
          ctx.fillStyle = '#2d3446'; ctx.beginPath(); ctx.arc(spx, spy, spr, 0, Math.PI * 2); ctx.fill(); ctx.fillStyle = B.accent; ctx.beginPath(); ctx.arc(spx, spy, spr * 0.78, 0, Math.PI * 2); ctx.fill();
          ctx.fillStyle = '#2d3446'; ctx.beginPath(); ctx.arc(spx, spy, spr * 0.25, 0, Math.PI * 2); ctx.fill();
          ctx.strokeStyle = '#2d3446'; ctx.lineWidth = W * 0.004; for (let s = 0; s < 3; s++) { const an = t * 3 + s * 2.1; ctx.beginPath(); ctx.moveTo(spx, spy); ctx.lineTo(spx + Math.cos(an) * spr * 0.7, spy + Math.sin(an) * spr * 0.7); ctx.stroke(); }
          ctx.strokeStyle = B.accent; ctx.lineWidth = W * 0.004; ctx.beginPath(); ctx.moveTo(spx - spr * 0.6, spy + spr * 0.5); ctx.bezierCurveTo(spx - spr, spy + h * 0.3, nx + w * 0.1, gy - h * 0.25, nx, gy - h * 0.06); ctx.stroke();
          rhCross(ctx, cx, bedY - h * 0.25, w * 0.13, fail); ctx.restore(); }
        // people arrive around the plot, more and more, closer and closer; above it two bars: population grows, land stays the same
        const cra = pr.crowd_at == null ? 99 : pr.crowd_at, cu = clamp((t - cra) / 2.2, 0, 1), n = Math.floor(cu * 56);
        const cols = ['#2e5c8a', '#c0392b', '#16a085', '#8e44ad', '#d35400', '#34495e'];
        const ppl = []; for (let i = 0; i < n; i++) { const an = i * 2.399, rr = 1.25 + (i % 5) * 0.2, [px, py] = iso(Math.cos(an) * rr, Math.sin(an) * rr, 0); ppl.push([py, px, i]); }
        ppl.sort((m, q) => m[0] - q[0]).forEach(([py, px, i]) => { ctx.save(); ctx.globalAlpha *= ease((t - cra - i * 0.04) / 0.25); rhPerson(ctx, px, py, W * 0.07, cols[i % 6], t + i, false); ctx.restore(); });
        const bk = ease((t - cra) / 0.4);
        if (bk > 0) { ctx.save(); ctx.globalAlpha *= bk; const cx0 = W * 0.18, cw = W * 0.64, cy0 = H * 0.14, ch = H * 0.24; rhCard(ctx, cx0, cy0, cw, ch, W * 0.03);
          const base = cy0 + ch * 0.74, bw = cw * 0.2, popH = ch * (0.12 + 0.5 * ease(cu)), landH = ch * 0.12, px1 = cx0 + cw * 0.68, px2 = cx0 + cw * 0.32;
          ctx.fillStyle = '#c0392b'; roundRect(ctx, px1 - bw / 2, base - popH, bw, popH, W * 0.012); ctx.fill();
          for (let q = 0; q < Math.floor(popH / (ch * 0.09)); q++) rhPerson(ctx, px1, base - q * ch * 0.09 - ch * 0.01, ch * 0.08, '#ffffff', 0, false, '#ffffff');
          ctx.fillStyle = '#a8c07a'; roundRect(ctx, px2 - bw / 2, base - landH, bw, landH, W * 0.012); ctx.fill();
          ctx.strokeStyle = '#c0392b'; ctx.lineWidth = W * 0.012; ctx.lineCap = 'round'; const ay = base - popH - ch * 0.05; ctx.beginPath(); ctx.moveTo(px1, ay); ctx.lineTo(px1, ay - ch * 0.08); ctx.moveTo(px1 - W * 0.025, ay - ch * 0.05); ctx.lineTo(px1, ay - ch * 0.09); ctx.lineTo(px1 + W * 0.025, ay - ch * 0.05); ctx.stroke();
          ctx.strokeStyle = '#4f7a35'; const ey = base - landH - ch * 0.07; ctx.beginPath(); ctx.moveTo(px2 - W * 0.03, ey - W * 0.008); ctx.lineTo(px2 + W * 0.03, ey - W * 0.008); ctx.moveTo(px2 - W * 0.03, ey + W * 0.012); ctx.lineTo(px2 + W * 0.03, ey + W * 0.012); ctx.stroke();
          ctx.restore();
          pill(ctx, W, B, pr.pop_label || 'אוכלוסייה', cx0 + cw * 0.68, cy0 + ch * 0.87, W * 0.042, { alpha: a * bk });
          pill(ctx, W, B, pr.land_label || 'שטח', cx0 + cw * 0.32, cy0 + ch * 0.87, W * 0.042, { alpha: a * bk }); }
      }
      // texts
      const tA = 1 - kB;
      if (tA > 0) { pill(ctx, W, B, pr.title || '', W / 2, H * 0.08, W * 0.062, { alpha: a * tA });
        pill(ctx, W, B, pr.sub || '', W / 2, H * 0.145, W * 0.052, { accent: true, alpha: a * tA * ease((t - (pr.sub_at || 0)) / 0.35) }); }
      if (kB > 0) pill(ctx, W, B, pr.one_text || '', W * 0.45, H * 0.1, W * 0.056, { alpha: a * kB });
      const crk = ease((t - (pr.crowd_at || 99)) / 0.35);
      if (crk > 0) pill(ctx, W, B, pr.crowd_text || '', W / 2, H * 0.86, W * 0.058, { accent: true, alpha: a * crk });
      ctx.restore();
    },
    // rhraw: reason 2: soil (land) flows on a belt into a building that rises; a ruler next to it: the full price of the built home, and its lower half (the land) turns gold.
    // props {title, soil_at, soil_label, belt_at, demand_at, demand_text, ruler_at, ruler_label, half_at, half_label, marks}
    rhraw(ctx, g, p, W, H, B) {
      const t = p.inT, a = ease(g.start <= 0 ? 1 : t / 0.4) * (1 - ease(p.outT / 0.4)), pr = g.props || {};
      ctx.save(); ctx.globalAlpha = a;
      const dmk = ease((t - (pr.demand_at || 99)) / 0.6);
      const bg = ctx.createLinearGradient(0, 0, 0, H); bg.addColorStop(0, '#f6f1e6'); bg.addColorStop(1, '#e9dfc9'); ctx.fillStyle = bg; ctx.fillRect(0, 0, W, H);
      const gy = H * 0.72;
      // skyline of a busy area behind, lights on when "demand" is said
      for (let i = 0; i < 12; i++) { const r = rhRand(i + 40), x = W * (0.02 + i * 0.083), h = H * (0.08 + r * 0.16) * (0.4 + 0.6 * dmk);
        ctx.fillStyle = `rgba(160,170,190,${0.35 + 0.35 * dmk})`; ctx.fillRect(x, gy - h, W * 0.07, h);
        if (dmk > 0) { ctx.fillStyle = `rgba(255,210,122,${0.8 * dmk})`; for (let z = gy - h + W * 0.02; z < gy - W * 0.02; z += W * 0.035) for (let c = 0; c < 2; c++) if (rhRand(i * 50 + z + c) > 0.45) ctx.fillRect(x + W * (0.012 + c * 0.03), z, W * 0.015, W * 0.018); } }
      ctx.fillStyle = '#cdbb94'; ctx.fillRect(0, gy, W, H - gy); ctx.fillStyle = '#b9a47a'; ctx.fillRect(0, gy, W, H * 0.008);
      // the soil mound
      const sa = pr.soil_at == null ? 0.2 : pr.soil_at, sk = ease((t - sa) / 0.5), halfK = ease((t - (pr.half_at || 99)) / 0.6);
      const mx = W * 0.2, mw = W * 0.3 * sk, mh = H * 0.09 * sk * (1 - 0.35 * clamp((t - (pr.belt_at || 99)) / 2.4, 0, 1));
      ctx.fillStyle = halfK > 0 ? `rgb(${139 + 88 * halfK | 0},${94 + 69 * halfK | 0},${52 + 7 * halfK | 0})` : '#8b5e34';
      ctx.beginPath(); ctx.moveTo(mx - mw / 2, gy); ctx.quadraticCurveTo(mx, gy - mh * 2, mx + mw / 2, gy); ctx.closePath(); ctx.fill();
      // the belt and soil grains moving to the building
      const ba = pr.belt_at == null ? 99 : pr.belt_at, bk = ease((t - ba) / 0.4), bx0 = W * 0.3, bx1 = W * 0.5, by0 = gy - H * 0.02, by1 = gy - H * 0.1;
      if (bk > 0) { ctx.save(); ctx.globalAlpha *= bk; ctx.strokeStyle = '#4a4f5c'; ctx.lineWidth = W * 0.016; ctx.lineCap = 'round'; ctx.beginPath(); ctx.moveTo(bx0, by0); ctx.lineTo(bx1, by1); ctx.stroke();
        if (t - ba < 2.6) for (let q = 0; q < 8; q++) { const u = ((t - ba) * 0.9 + q / 8) % 1; ctx.fillStyle = '#8b5e34'; ctx.beginPath(); ctx.arc(bx0 + (bx1 - bx0) * u, by0 + (by1 - by0) * u - W * 0.016, W * 0.012, 0, Math.PI * 2); ctx.fill(); }
        ctx.restore(); }
      // the building rises floor by floor
      const FL = 8, floors = clamp((t - ba - 0.3) / 2.2, 0, 1) * FL, x0 = W * 0.5, w = W * 0.28, fh = H * 0.055, top = gy - fh * FL;
      for (let f = 0; f < Math.ceil(floors); f++) { const k2 = clamp(floors - f, 0, 1), y = gy - fh * (f + 1);
        const land = f < FL / 2 ? halfK : 0;
        ctx.fillStyle = land > 0 ? `rgb(${255 - 28 * land | 0},${255 - 92 * land | 0},${255 - 196 * land | 0})` : '#ffffff'; ctx.globalAlpha = a * k2; ctx.fillRect(x0, y + fh * (1 - k2), w, fh * k2 - 2);
        ctx.fillStyle = 'rgba(70,95,130,0.5)'; for (let c = 0; c < 3; c++) ctx.fillRect(x0 + w * (0.12 + c * 0.3), y + fh * 0.3 + fh * (1 - k2), w * 0.16, fh * 0.42 * k2); }
      ctx.globalAlpha = a; ctx.strokeStyle = '#a9b4c6'; ctx.lineWidth = W * 0.004; if (floors > 0) ctx.strokeRect(x0, gy - fh * floors, w, fh * floors);
      // the ruler: full price, and the lower half (the land) in gold
      const rk = ease((t - (pr.ruler_at || 99)) / 0.5);
      if (rk > 0) { ctx.save(); ctx.globalAlpha *= rk; const rx = W * 0.83, rw = W * 0.06;
        ctx.fillStyle = '#d9dce4'; roundRect(ctx, rx, top, rw, gy - top, rw * 0.3); ctx.fill();
        ctx.fillStyle = B.navy; roundRect(ctx, rx, top + (gy - top) * (1 - rk), rw, (gy - top) * rk, rw * 0.3); ctx.fill();
        if (halfK > 0) { ctx.fillStyle = B.accent; roundRect(ctx, rx, gy - (gy - top) * 0.5 * halfK, rw, (gy - top) * 0.5 * halfK, rw * 0.3); ctx.fill();
          ctx.strokeStyle = B.accent; ctx.setLineDash([W * 0.012, W * 0.01]); ctx.lineWidth = W * 0.004; ctx.beginPath(); ctx.moveTo(x0, gy - (gy - top) * 0.5); ctx.lineTo(rx, gy - (gy - top) * 0.5); ctx.stroke(); ctx.setLineDash([]); }
        ctx.restore();
        pill(ctx, W, B, pr.ruler_label || '', W * 0.97, top - H * 0.04, W * 0.046, { align: 'right', alpha: a * rk }); }
      if (halfK > 0) { pill(ctx, W, B, pr.half_label || '', W * 0.5, gy + H * 0.08, W * 0.06, { accent: true, alpha: a * halfK }); }
      if (sk > 0) pill(ctx, W, B, pr.soil_label || '', mx, gy + H * 0.04, W * 0.055, { alpha: a * sk * (1 - halfK) });
      pill(ctx, W, B, pr.title || '', W / 2, H * 0.09, W * 0.056, {});
      if (dmk > 0) pill(ctx, W, B, pr.demand_text || '', W / 2, H * 0.16, W * 0.05, { accent: true, alpha: a * dmk });
      ctx.restore();
    },
    // rhpop: reason 3: three worry balloons float over a quiet plot; each pops when it is said and turns into "no ..." with a check; the sun comes out.
    // props {title, items:[{show, at, text, done}], marks}
    rhpop(ctx, g, p, W, H, B) {
      const t = p.inT, a = ease(g.start <= 0 ? 1 : t / 0.4) * (1 - ease(p.outT / 0.4)), pr = g.props || {}, its = pr.items || [];
      ctx.save(); ctx.globalAlpha = a;
      const allDone = its.length ? ease((t - its[its.length - 1].at) / 0.8) : 0;
      const sky = ctx.createLinearGradient(0, 0, 0, H * 0.75); sky.addColorStop(0, allDone > 0 ? '#7fc0ee' : '#a9bdd0'); sky.addColorStop(1, '#f3efe3'); ctx.fillStyle = sky; ctx.fillRect(0, 0, W, H);
      // sun
      const sx = W * 0.82, sy = H * 0.19, sr = W * (0.07 + 0.03 * allDone);
      ctx.save(); ctx.translate(sx, sy); ctx.rotate(t * 0.3); ctx.strokeStyle = `rgba(243,180,60,${0.4 + 0.5 * allDone})`; ctx.lineWidth = W * 0.01;
      for (let i = 0; i < 12; i++) { ctx.rotate(Math.PI / 6); ctx.beginPath(); ctx.moveTo(sr * 1.3, 0); ctx.lineTo(sr * (1.6 + 0.3 * allDone), 0); ctx.stroke(); } ctx.restore();
      ctx.fillStyle = '#f3b43c'; ctx.beginPath(); ctx.arc(sx, sy, sr, 0, Math.PI * 2); ctx.fill();
      // ground, the plot with a stake the strings are tied to
      const gy = H * 0.8; ctx.fillStyle = '#a8c07a'; ctx.fillRect(0, gy, W, H - gy);
      ctx.fillStyle = 'rgba(227,163,59,0.55)'; ctx.beginPath(); ctx.ellipse(W * 0.5, gy + H * 0.06, W * 0.36, H * 0.04, 0, 0, Math.PI * 2); ctx.fill();
      ctx.strokeStyle = B.accent; ctx.lineWidth = W * 0.005; ctx.setLineDash([W * 0.015, W * 0.01]); ctx.stroke(); ctx.setLineDash([]);
      ctx.fillStyle = '#7a5a3a'; ctx.fillRect(W * 0.495, gy - H * 0.02, W * 0.012, H * 0.08);
      const cols = ['#c0392b', '#2e5c8a', '#8e44ad'];
      its.forEach((it, i) => {
        const sh = ease((t - (it.show || 0)) / 0.6); if (sh <= 0) return;
        const pop = t - it.at, bx = W * (0.2 + i * 0.3), by = H * ([0.44, 0.6, 0.44][i % 3] + 0.025 * Math.sin(t * 1.6 + i * 2)) + (1 - sh) * H * 0.3, br = W * 0.11;
        if (pop < 0) {   // the balloon and its string
          ctx.strokeStyle = 'rgba(60,60,60,0.6)'; ctx.lineWidth = W * 0.003; ctx.beginPath(); ctx.moveTo(bx, by + br * 1.15); ctx.quadraticCurveTo(bx + W * 0.03 * Math.sin(t * 2 + i), (by + gy) / 2, W * 0.5, gy - H * 0.02); ctx.stroke();
          ctx.fillStyle = cols[i % 3]; ctx.beginPath(); ctx.ellipse(bx, by, br * 0.88, br * 1.05, 0, 0, Math.PI * 2); ctx.fill();
          ctx.fillStyle = 'rgba(255,255,255,0.35)'; ctx.beginPath(); ctx.ellipse(bx - br * 0.35, by - br * 0.4, br * 0.16, br * 0.28, -0.4, 0, Math.PI * 2); ctx.fill();
          ctx.fillStyle = cols[i % 3]; ctx.beginPath(); ctx.moveTo(bx - br * 0.1, by + br * 1.12); ctx.lineTo(bx + br * 0.1, by + br * 1.12); ctx.lineTo(bx, by + br * 1.02); ctx.closePath(); ctx.fill();
          pill(ctx, W, B, it.text, bx, by - br * 1.45, W * 0.048, { alpha: a * sh });
        } else {   // pop: shreds fly out, then the "no ..." label with a check
          const u = clamp(pop / 0.5, 0, 1);
          if (u < 1) for (let q = 0; q < 10; q++) { const an = q * 0.63; ctx.strokeStyle = cols[i % 3]; ctx.globalAlpha = a * (1 - u); ctx.lineWidth = W * 0.008; ctx.beginPath();
            ctx.moveTo(bx + Math.cos(an) * br * (0.6 + u), by + Math.sin(an) * br * (0.6 + u)); ctx.lineTo(bx + Math.cos(an) * br * (0.9 + 1.4 * u), by + Math.sin(an) * br * (0.9 + 1.4 * u)); ctx.stroke(); }
          ctx.globalAlpha = a; const dk = ease((pop - 0.15) / 0.4);
          rhCheck(ctx, bx, by, W * 0.06, dk);
          pill(ctx, W, B, it.done || it.text, bx, by - br * 1.45 + (1 - dk) * W * 0.02, W * 0.048, { accent: true, alpha: a * dk });
        }
      });
      // birds once the sky clears
      if (allDone > 0) { ctx.strokeStyle = `rgba(34,41,68,${0.6 * allDone})`; ctx.lineWidth = W * 0.005; for (let i = 0; i < 4; i++) { const x = W * (0.1 + ((t * 0.08 + i * 0.22) % 1) * 0.6), y = H * (0.26 + i * 0.03), f = Math.sin(t * 8 + i) * W * 0.01;
        ctx.beginPath(); ctx.moveTo(x - W * 0.025, y - f); ctx.quadraticCurveTo(x - W * 0.01, y - W * 0.015, x, y); ctx.quadraticCurveTo(x + W * 0.01, y - W * 0.015, x + W * 0.025, y - f); ctx.stroke(); } }
      pill(ctx, W, B, pr.title || '', W / 2, H * 0.09, W * 0.056, {});
      ctx.restore();
    },
    // rhchecks: a scanner over nine plots (most fail), then a clipboard with three checks; above it a stage that shows each check:
    // a plot touching a busy city, a developer's crane next to finished buildings that get medals, people lining up to buy around the plot.
    // props {intro_text, intro2_at, intro2_text, rows:[{at, ok, text, kind:'city'|'proof'|'buyers'}], buyers_label, buyers_label_at, marks}
    rhchecks(ctx, g, p, W, H, B) {
      const t = p.inT, a = ease(g.start <= 0 ? 1 : t / 0.4) * (1 - ease(p.outT / 0.4)), pr = g.props || {}, rows = pr.rows || [];
      ctx.save(); ctx.globalAlpha = a;
      ctx.fillStyle = '#F3EEE3'; ctx.fillRect(0, 0, W, H);
      const sx0 = W * 0.05, sy0 = H * 0.135, sw = W * 0.9, sh = H * 0.47;
      rhCard(ctx, sx0, sy0, sw, sh, W * 0.04, '#e6ecdf');
      ctx.save(); roundRect(ctx, sx0, sy0, sw, sh, W * 0.04); ctx.clip();
      const cx = W * 0.5, cy = sy0 + sh * 0.56, S = W * 0.13;
      const iso = (u, v, z) => [cx + (u - v) * S * 0.87, cy + (u + v) * S * 0.5 - (z || 0) * S];
      const tile = (u, v, du, dv, fill, stroke) => rhPoly(ctx, [iso(u, v), iso(u + du, v), iso(u + du, v + dv), iso(u, v + dv)], fill, stroke, W * 0.005);
      const box = (u, v, du, dv, h, top, l, r) => { const f = (pts, c) => rhPoly(ctx, pts.map((q) => iso(...q)), c);
        f([[u + du, v, 0], [u + du, v + dv, 0], [u + du, v + dv, h], [u + du, v, h]], r); f([[u, v + dv, 0], [u + du, v + dv, 0], [u + du, v + dv, h], [u, v + dv, h]], l); f([[u, v, h], [u + du, v, h], [u + du, v + dv, h], [u, v + dv, h]], top); };
      let mode = -1; rows.forEach((r, i) => { if (t >= r.at - 0.3) mode = i; });
      const mk = (i) => i === mode ? ease((t - rows[i].at + 0.3) / 0.5) : 0;
      if (mode < 0 || mk(mode) < 1) {   // the scan: nine plots, a lens moves over them, most get a red cross
        ctx.save(); ctx.globalAlpha *= mode < 0 ? 1 : 1 - mk(mode);
        for (let i = 0; i < 3; i++) for (let j = 0; j < 3; j++) { const u = -1.6 + i * 1.1, v = -1.6 + j * 1.1, n = i * 3 + j; tile(u, v, 0.95, 0.95, ['#a8c07a', '#c4cf8e', '#d8cf9c'][n % 3], '#ffffff');
          const bad = n !== 4 && n !== 6, ck = ease((t - 0.6 - [0, 3, 7, 1, 99, 5, 99, 2, 6][n] * 0.2) / 0.3); const [x, y] = iso(u + 0.47, v + 0.47);
          if (bad) rhCross(ctx, x, y, W * 0.03, ck); }
        const lt = clamp(t / 2.6, 0, 1), [lx, ly] = iso(-1.2 + 2.4 * lt, -1.2 + 2.4 * Math.abs(Math.sin(lt * 3)), 0.4);
        ctx.strokeStyle = B.navy; ctx.lineWidth = W * 0.012; ctx.fillStyle = 'rgba(255,255,255,0.35)'; ctx.beginPath(); ctx.arc(lx, ly, W * 0.07, 0, Math.PI * 2); ctx.fill(); ctx.stroke();
        ctx.beginPath(); ctx.moveTo(lx + W * 0.05, ly + W * 0.05); ctx.lineTo(lx + W * 0.11, ly + W * 0.11); ctx.stroke();
        ctx.restore();
      }
      if (mode === 0 || (mode === 1 && mk(1) < 1)) {   // 1: next to an existing city, in demand
        ctx.save(); ctx.globalAlpha *= mode === 0 ? mk(0) : 1 - mk(1);
        const glow = ctx.createRadialGradient(...iso(-1.2, -1.2), W * 0.02, ...iso(-1.2, -1.2), W * 0.5); glow.addColorStop(0, `rgba(255,190,90,${0.45 + 0.15 * Math.sin(t * 4)})`); glow.addColorStop(1, 'rgba(255,190,90,0)');
        tile(-3.5, -3.5, 7, 7, '#b5c784'); ctx.fillStyle = glow; ctx.fillRect(sx0, sy0, sw, sh);
        tile(0.1, -0.6, 1.4, 1.4, `rgba(227,163,59,${0.5 + 0.2 * Math.sin(t * 5)})`, B.accent);
        const bl = []; for (let i = 0; i < 4; i++) for (let j = 0; j < 4; j++) { const u = -2.9 + i * 0.75, v = -2.9 + j * 0.75; if (u > -0.2 && v > -1.0) continue; bl.push([u, v, 0.3 + rhRand(i * 4 + j) * 1.1]); }
        bl.sort((m, n) => (m[0] + m[1]) - (n[0] + n[1])).forEach(([u, v, h]) => { const gr = ease((t - rows[0].at - (u + v + 6) * 0.06) / 0.5); box(u, v, 0.55, 0.55, h * gr, '#e4e6ea', '#b3bac8', '#c9cfd9');
          if (gr > 0.9) { const [wx, wy] = iso(u + 0.55, v + 0.3, h * 0.5); ctx.fillStyle = '#ffd27a'; ctx.fillRect(wx - W * 0.006, wy - W * 0.008, W * 0.012, W * 0.016); } });
        tile(-3.5, 0.0, 3.6, 0.45, '#ddd6c2');   // a street from the city to the plot; people walk on it (in front of the buildings, never over them) and stop on the plot
        for (let q = 0; q < 9; q++) { const ph = (t * 0.2 + q / 9) % 1, u = -3.1 + ph * 3.6, v = 0.1 + (q % 3) * 0.12, fa2 = clamp(Math.min(ph / 0.08, (1 - ph) / 0.1), 0, 1), [px, py] = iso(u, v, 0);
          ctx.save(); ctx.globalAlpha *= fa2; rhPerson(ctx, px, py, W * 0.045, ['#2e5c8a', '#c0392b', '#16a085', '#8e44ad'][q % 4], t + q, true); ctx.restore(); }
        ctx.restore();
      }
      if (mode === 1 || (mode === 2 && mk(2) < 1)) {   // 2: a strong developer: a crane next to finished buildings, each gets a medal
        ctx.save(); ctx.globalAlpha *= mode === 1 ? mk(1) : 1 - mk(2);
        tile(-3.5, -3.5, 7, 7, '#c9cdb7');
        const ok = rows[1].ok || 99;
        [[-2.2, -0.6, 2.2], [-1.0, -1.8, 2.8], [0.3, -2.4, 2.0]].forEach(([u, v, h], i) => { box(u, v, 0.8, 0.8, h, '#ffffff', '#a9b4c6', '#d3dae6');
          for (let z = 0.3; z < h - 0.2; z += 0.4) for (let f = 0.15; f < 0.8; f += 0.3) { const [x, y] = iso(u + 0.8, v + f, z); ctx.fillStyle = 'rgba(70,95,130,0.5)'; ctx.fillRect(x, y - W * 0.012, W * 0.016, W * 0.018); }
          const [mx, my] = iso(u + 0.4, v + 0.4, h + 0.55), mk2 = ease((t - (ok - 1.3 + i * 0.5)) / 0.35);
          if (mk2 > 0) { ctx.save(); ctx.globalAlpha *= mk2; ctx.fillStyle = '#c0392b'; ctx.beginPath(); ctx.moveTo(mx - W * 0.02, my - W * 0.06); ctx.lineTo(mx, my - W * 0.02); ctx.lineTo(mx + W * 0.02, my - W * 0.06); ctx.closePath(); ctx.fill();
            ctx.fillStyle = B.accent; ctx.beginPath(); ctx.arc(mx, my, W * 0.03 * (0.7 + 0.3 * mk2), 0, Math.PI * 2); ctx.fill(); ctx.strokeStyle = '#fff'; ctx.lineWidth = W * 0.006; ctx.beginPath(); ctx.moveTo(mx - W * 0.012, my); ctx.lineTo(mx - W * 0.002, my + W * 0.01); ctx.lineTo(mx + W * 0.014, my - W * 0.01); ctx.stroke(); ctx.restore(); } });
        // the crane on the new plot
        tile(0.8, 0.2, 1.6, 1.6, 'rgba(227,163,59,0.55)', B.accent);
        const hb = clamp((t - rows[1].at) / 3, 0, 1) * 1.4; box(1.1, 0.5, 1.0, 1.0, hb, '#fff', '#c2c9d6', '#dfe4ec');
        const [c0x, c0y] = iso(2.25, 1.9, 0), [c1x, c1y] = iso(2.25, 1.9, 3.6); ctx.strokeStyle = B.accent; ctx.lineWidth = W * 0.012; ctx.beginPath(); ctx.moveTo(c0x, c0y); ctx.lineTo(c1x, c1y); ctx.stroke();
        const sw2 = Math.sin(t * 0.8) * 0.6, [jx, jy] = iso(2.25 - 2.2 * Math.cos(sw2), 1.9 - 2.2 * Math.sin(sw2), 3.6); ctx.lineWidth = W * 0.008; ctx.beginPath(); ctx.moveTo(c1x, c1y); ctx.lineTo(jx, jy); ctx.stroke();
        ctx.strokeStyle = '#555'; ctx.lineWidth = W * 0.002; ctx.beginPath(); ctx.moveTo(jx, jy); ctx.lineTo(jx, jy + W * 0.12); ctx.stroke(); ctx.fillStyle = '#8a95a8'; ctx.fillRect(jx - W * 0.02, jy + W * 0.12, W * 0.04, W * 0.02);
        ctx.restore();
      }
      if (mode === 2) {   // 3: people already want to buy here: a line of buyers walks to the plot, bubbles with a shekel sign
        ctx.save(); ctx.globalAlpha *= mk(2);
        tile(-3.5, -3.5, 7, 7, '#b5c784'); tile(-0.8, -0.8, 1.6, 1.6, `rgba(227,163,59,${0.55 + 0.2 * Math.sin(t * 5)})`, B.accent);
        const ra = rows[2].at, n = Math.floor(clamp((t - ra) / 2.6, 0, 1) * 14);
        for (let i = 0; i < n; i++) { const k2 = ease((t - ra - i * 0.18) / 0.9), lane = i % 3, slot = Math.floor(i / 3), u = 1.0 + slot * 0.45 + (1 - k2) * 2.5, v = -0.6 + lane * 0.6;
          const [px, py] = iso(u, v, 0); rhPerson(ctx, px, py, W * 0.06, ['#2e5c8a', '#c0392b', '#16a085', '#8e44ad', '#d35400'][i % 5], t + i, k2 < 1);
          if (k2 >= 1 && i % 2 === 0) { const bk = ease((t - ra - i * 0.18 - 0.9) / 0.3), bx = px, by = py - W * 0.095; ctx.save(); ctx.globalAlpha *= bk; ctx.fillStyle = '#fff'; ctx.beginPath(); ctx.arc(bx, by, W * 0.026, 0, Math.PI * 2); ctx.fill();
            ctx.fillStyle = '#2e7d4f'; ctx.font = font(440, W * 0.03, B.font); ctx.textAlign = 'center'; ctx.fillText('₪', bx, by + W * 0.011); ctx.restore(); } }
        if (pr.buyers_label) { const lk = ease((t - (pr.buyers_label_at == null ? ra + 0.6 : pr.buyers_label_at)) / 0.4); if (lk > 0) pill(ctx, W, B, pr.buyers_label, W / 2, sy0 + sh * 0.12, W * 0.05, { accent: true, alpha: a * lk }); }
        ctx.restore();
      }
      ctx.restore();
      // the clipboard with the three checks
      const ck = ease((t - (pr.intro2_at || 0)) / 0.5);
      if (ck > 0) { const x = W * 0.06, y = H * 0.63 + (1 - ck) * H * 0.3, w = W * 0.88, h = H * 0.33;
        rhCard(ctx, x, y, w, h, W * 0.035); ctx.fillStyle = '#8a95a8'; roundRect(ctx, x + w * 0.38, y - W * 0.02, w * 0.24, W * 0.05, W * 0.015); ctx.fill();
        rows.forEach((r, i) => { const ry = y + h * (0.22 + i * 0.29), rk = ease((t - r.at) / 0.4), ok = ease((t - (r.ok || 99)) / 0.35);
          ctx.strokeStyle = '#c4c9d4'; ctx.lineWidth = W * 0.005; roundRect(ctx, x + w * 0.86, ry - W * 0.035, W * 0.07, W * 0.07, W * 0.012); ctx.stroke();
          rhCheck(ctx, x + w * 0.86 + W * 0.035, ry, W * 0.038, ok);
          if (rk > 0) { ctx.save(); ctx.globalAlpha *= rk; ctx.direction = 'rtl'; ctx.textAlign = 'right'; ctx.font = font(440, W * 0.047, B.font); ctx.fillStyle = ok > 0.5 ? '#2e7d4f' : B.navy;
            ctx.fillText(fitStr(ctx, r.text, w * 0.76), x + w * 0.83 - (1 - rk) * W * 0.05, ry + W * 0.017); ctx.restore(); }
          if (i < 2) { ctx.fillStyle = '#eceef2'; ctx.fillRect(x + w * 0.05, ry + h * 0.145, w * 0.9, W * 0.003); } }); }
      const i2 = pr.intro2_at || 99, ik = 1 - ease((t - i2) / 0.3);
      pill(ctx, W, B, pr.intro_text || '', W / 2, H * 0.07, W * 0.056, { alpha: a * ik });
      if (t >= i2) pill(ctx, W, B, pr.intro2_text || '', W / 2, H * 0.07, W * 0.06, { accent: true, alpha: a * ease((t - i2) / 0.3) });
      ctx.restore();
    },
    // rhjourney: Zamarot's way. Three checks fly into one gold seal; an investor and a Zamarot guide walk a road together past stage flags to a key;
    // then the partnership agreement: a patchwork of owners' parcels stuck (an hourglass, grey), a gold thread stitches them into one plot and a signed agreement lands on it.
    // props {title, title2_at, title2, title3_at, title3, together_at, walk_at, stages:[{at,text}], deal_at, deal_title, stuck_at, stuck_text, stitch_at, manage_text, every_text, marks}
    rhjourney(ctx, g, p, W, H, B) {
      const t = p.inT, a = ease(g.start <= 0 ? 1 : t / 0.4) * (1 - ease(p.outT / 0.4)), pr = g.props || {};
      ctx.save(); ctx.globalAlpha = a;
      const da = pr.deal_at == null ? 99 : pr.deal_at, dk = ease((t - da) / 0.6);
      ctx.fillStyle = '#F3EEE3'; ctx.fillRect(0, 0, W, H);
      if (dk < 1) {
        ctx.save(); ctx.globalAlpha *= 1 - dk;
        // the seal (right of the presenter window)
        const sxc = W * 0.73, syc = H * 0.37, mg = ease((t - 1.6) / 1.2);
        for (let i = 0; i < 3; i++) { const an = -Math.PI / 2 + i * 2.094 + t * 0.6, rr = W * 0.16 * (1 - mg), k2 = ease((t - 0.2 - i * 0.3) / 0.35);
          rhCheck(ctx, sxc + Math.cos(an) * rr, syc + Math.sin(an) * rr, W * 0.045 * (1 - 0.5 * mg), k2 * (1 - ease((t - 2.6) / 0.3))); }
        const sk = ease((t - 2.6) / 0.4); if (sk > 0) { ctx.save(); ctx.translate(sxc, syc); ctx.scale(0.5 + 0.5 * sk, 0.5 + 0.5 * sk); ctx.rotate(Math.sin(t) * 0.05);
          ctx.fillStyle = B.accent; ctx.beginPath(); for (let q = 0; q < 24; q++) { const an = q * Math.PI / 12, r = W * (q % 2 ? 0.1 : 0.115); q ? ctx.lineTo(Math.cos(an) * r, Math.sin(an) * r) : ctx.moveTo(Math.cos(an) * r, Math.sin(an) * r); } ctx.closePath(); ctx.fill();
          ctx.strokeStyle = '#fff'; ctx.lineWidth = W * 0.006; ctx.beginPath(); ctx.arc(0, 0, W * 0.082, 0, Math.PI * 2); ctx.stroke(); ctx.restore(); rhCheck(ctx, sxc, syc, W * 0.05, sk); }
        // the road: from the bottom right up to the key on the left
        const wa = pr.walk_at == null ? 99 : pr.walk_at, rk = ease((t - 0.3) / 0.6);
        if (rk > 0) {
          const pts = [[0.88, 0.93], [0.7, 0.88], [0.6, 0.8], [0.72, 0.71], [0.55, 0.64], [0.4, 0.69], [0.28, 0.65], [0.19, 0.6]].map(([x, y]) => [x * W, y * H]);
          const at = (u) => { const L = pts.length - 1, f = clamp(u, 0, 1) * L, i = Math.min(L - 1, Math.floor(f)), q = f - i; return [pts[i][0] + (pts[i + 1][0] - pts[i][0]) * q, pts[i][1] + (pts[i + 1][1] - pts[i][1]) * q]; };
          ctx.save(); ctx.globalAlpha *= rk; ctx.lineCap = 'round'; ctx.lineJoin = 'round'; ctx.strokeStyle = '#d8cfb8'; ctx.lineWidth = W * 0.07; ctx.beginPath(); pts.forEach((q, i) => i ? ctx.lineTo(q[0], q[1]) : ctx.moveTo(q[0], q[1])); ctx.stroke();
          ctx.strokeStyle = '#fff'; ctx.lineWidth = W * 0.006; ctx.setLineDash([W * 0.025, W * 0.02]); ctx.stroke(); ctx.setLineDash([]); ctx.restore();
          const st = pr.stages || [], n = st.length;
          // walkers: progress follows the stage times
          let u = 0; if (t > wa) { u = 0.05; st.forEach((s2, i) => { const uu = 0.12 + 0.86 * i / Math.max(1, n - 1); if (t >= s2.at) u = uu; else if (i === 0 || t >= st[i - 1].at) { const prev = i === 0 ? wa : st[i - 1].at, pu = i === 0 ? 0.05 : 0.12 + 0.86 * (i - 1) / Math.max(1, n - 1); u = Math.max(u, pu + (uu - pu) * ease((t - prev) / Math.max(0.2, s2.at - prev))); } }); }
          st.forEach((s2, i) => { const uu = 0.12 + 0.86 * i / Math.max(1, n - 1), [fx, fy] = at(uu), fk = ease((t - wa - i * 0.12) / 0.4), done = t >= s2.at; if (fk <= 0) return;
            ctx.save(); ctx.globalAlpha *= rk * fk; ctx.strokeStyle = B.navy; ctx.lineWidth = W * 0.006; ctx.beginPath(); ctx.moveTo(fx, fy); ctx.lineTo(fx, fy - W * 0.1); ctx.stroke();
            ctx.fillStyle = done ? B.accent : '#b3bac8'; ctx.beginPath(); ctx.moveTo(fx, fy - W * 0.1); ctx.lineTo(fx + W * 0.06, fy - W * 0.08); ctx.lineTo(fx, fy - W * 0.06); ctx.closePath(); ctx.fill(); ctx.restore();
            if (i === n - 1) { const kk = ease((t - s2.at) / 0.4); if (kk > 0) { ctx.save(); ctx.globalAlpha *= kk; ctx.translate(fx - W * 0.06, fy - W * 0.17); ctx.rotate(-0.5 + Math.sin(t * 3) * 0.1); ctx.fillStyle = B.accent;
              ctx.beginPath(); ctx.arc(0, 0, W * 0.035, 0, Math.PI * 2); ctx.fill(); ctx.fillStyle = '#F3EEE3'; ctx.beginPath(); ctx.arc(0, 0, W * 0.014, 0, Math.PI * 2); ctx.fill(); ctx.fillStyle = B.accent; ctx.fillRect(W * 0.03, -W * 0.008, W * 0.08, W * 0.016); ctx.fillRect(W * 0.08, 0, W * 0.012, W * 0.03); ctx.fillRect(W * 0.1, 0, W * 0.012, W * 0.022); ctx.restore(); } }
            pill(ctx, W, B, s2.text, fx, fy + W * 0.06, W * 0.036, { accent: done, alpha: a * (1 - dk) * rk * fk }); });
          const [wx, wy] = at(u), walking = t > wa && st.some((s2) => t < s2.at);
          rhPerson(ctx, wx - W * 0.03, wy, W * 0.085, B.navy, t, walking); rhPerson(ctx, wx + W * 0.03, wy, W * 0.085, B.accent, t + 0.4, walking, '#e8bf98');
        }
        ctx.restore();
      }
      if (dk > 0) {   // the partnership agreement
        ctx.save(); ctx.globalAlpha *= dk;
        const cx = W * 0.5, cy = H * 0.5, S = W * 0.15, iso = (u, v, z) => [cx + (u - v) * S * 0.87, cy + (u + v) * S * 0.5 - (z || 0) * S];
        const stuck = ease((t - (pr.stuck_at || 99)) / 0.5), stitch = ease((t - (pr.stitch_at || 99)) / 1.4);
        const cols = ['#a8c07a', '#d8cf9c', '#c4cf8e', '#b9c98a', '#e0d4a6', '#a3bb6f', '#cfd6a0', '#bfcf8a', '#d6caa0'];
        for (let i = 0; i < 3; i++) for (let j = 0; j < 3; j++) { const n = i * 3 + j, gap = 0.12 * (1 - stitch), u = -1.5 + i * (1 + gap), v = -1.5 + j * (1 + gap);
          const c = stitch > 0 ? B.accent : cols[n]; ctx.save(); ctx.globalAlpha *= 1 - 0.5 * stuck * (1 - stitch);
          rhPoly(ctx, [iso(u, v), iso(u + 1, v), iso(u + 1, v + 1), iso(u, v + 1)], stitch > 0.5 ? 'rgba(227,163,59,0.85)' : c, '#ffffff', W * 0.004); ctx.restore();
          if (stitch < 0.6) { const [px, py] = iso(u + 0.5, v + 0.5); ctx.save(); ctx.globalAlpha *= 1 - stitch / 0.6; rhPerson(ctx, px, py, W * 0.055, ['#2e5c8a', '#c0392b', '#16a085', '#8e44ad', '#d35400', '#34495e', '#7f8c8d', '#2c3e50', '#a0522d'][n], t + n, false); ctx.restore(); } }
        if (stitch > 0) { ctx.save(); ctx.strokeStyle = B.accent; ctx.lineWidth = W * 0.01; ctx.setLineDash([W * 0.03, W * 0.015]); ctx.lineDashOffset = -t * 30;   // the thread around the whole plot
          const per = [iso(-1.5, -1.5), iso(1.5, -1.5), iso(1.5, 1.5), iso(-1.5, 1.5), iso(-1.5, -1.5)]; ctx.beginPath(); const L = 4 * stitch;
          for (let s2 = 0; s2 < Math.ceil(L); s2++) { const q = Math.min(1, L - s2), A = per[s2], Bq = per[s2 + 1]; if (s2 === 0) ctx.moveTo(A[0], A[1]); ctx.lineTo(A[0] + (Bq[0] - A[0]) * q, A[1] + (Bq[1] - A[1]) * q); } ctx.stroke(); ctx.restore(); }
        if (stuck > 0 && stitch < 1) {   // hourglass and years running
          const hx = W * 0.82, hy = H * 0.22, hs = W * 0.07; ctx.save(); ctx.globalAlpha *= stuck * (1 - stitch); ctx.translate(hx, hy); ctx.rotate(Math.floor((t - pr.stuck_at) / 1.2) * Math.PI + ease(((t - pr.stuck_at) % 1.2 - 0.9) / 0.3) * Math.PI);
          ctx.fillStyle = B.navy; ctx.fillRect(-hs, -hs * 1.3, hs * 2, hs * 0.18); ctx.fillRect(-hs, hs * 1.12, hs * 2, hs * 0.18);
          ctx.strokeStyle = B.navy; ctx.lineWidth = W * 0.006; ctx.beginPath(); ctx.moveTo(-hs * 0.8, -hs * 1.12); ctx.lineTo(hs * 0.8, -hs * 1.12); ctx.lineTo(0, 0); ctx.lineTo(hs * 0.8, hs * 1.12); ctx.lineTo(-hs * 0.8, hs * 1.12); ctx.lineTo(0, 0); ctx.closePath(); ctx.stroke();
          ctx.fillStyle = B.accent; const sand = ((t - pr.stuck_at) % 1.2) / 1.2; ctx.beginPath(); ctx.moveTo(-hs * 0.6 * (1 - sand), -hs * 0.9 * (1 - sand)); ctx.lineTo(hs * 0.6 * (1 - sand), -hs * 0.9 * (1 - sand)); ctx.lineTo(0, 0); ctx.closePath(); ctx.fill();
          ctx.beginPath(); ctx.moveTo(-hs * 0.75 * sand, hs * 1.12); ctx.lineTo(hs * 0.75 * sand, hs * 1.12); ctx.lineTo(0, hs * 1.12 * (1 - sand)); ctx.closePath(); ctx.fill(); ctx.restore(); }
        const sa = pr.stitch_at == null ? 99 : pr.stitch_at, doc = ease((t - sa - 0.9) / 0.6);
        if (doc > 0) { const w = W * 0.36, h = W * 0.44, x = W * 0.5 - w / 2, y = H * 0.27 - (1 - doc) * H * 0.15; ctx.save(); ctx.globalAlpha *= doc; ctx.translate(x + w / 2, y + h / 2); ctx.rotate(-0.06 * (1 - doc) + 0.02); ctx.translate(-(x + w / 2), -(y + h / 2));
          rhCard(ctx, x, y, w, h, W * 0.015); ctx.fillStyle = '#d9dce4'; for (let q = 0; q < 7; q++) ctx.fillRect(x + w * 0.12, y + h * (0.24 + q * 0.08), w * (q % 3 === 2 ? 0.5 : 0.76), h * 0.025);
          ctx.direction = 'rtl'; ctx.textAlign = 'center'; ctx.fillStyle = B.navy; ctx.font = font(440, W * 0.036, B.font); ctx.fillText(fitStr(ctx, pr.doc_title || 'הסכם שיתוף', w * 0.8), x + w / 2, y + h * 0.15);
          ctx.restore(); rhCheck(ctx, x + w * 0.82, y + h * 0.86, W * 0.06, ease((t - sa - 1.5) / 0.35), B.accent); }
        ctx.restore();
      }
      // texts: the header changes on the spoken lines; lower line for the "stuck" and "every project" parts
      const heads = [{ at: 0, text: pr.title }, { at: pr.title2_at, text: pr.title2 }, { at: pr.title3_at, text: pr.title3 }, { at: pr.deal_at, text: pr.deal_title }, { at: pr.stitch_at, text: pr.manage_text }].filter((h2) => h2.text && h2.at != null);
      const hd = rhLast(heads, t); if (hd) pill(ctx, W, B, hd.text, W / 2, H * 0.08, W * 0.056, { alpha: a * (hd.at <= 0 ? 1 : ease((t - hd.at) / 0.3)) });
      const lows = [{ at: pr.stuck_at, text: pr.stuck_text }, { at: pr.stitch_at, text: pr.every_text, accent: true }].filter((h2) => h2.text && h2.at != null), lo = rhLast(lows, t);
      if (lo) pill(ctx, W, B, lo.text, W / 2, H * 0.88, W * 0.05, { accent: lo.accent, alpha: a * ease((t - lo.at) / 0.3) });
      ctx.restore();
    },
    // rhcity: Rehovot as a schematic 3D map (not to scale): from above to an angle; the Tzamarot HaMada plot with a pin, the two growing neighbourhoods
    // (cranes, lights, names); then (props.t0 > 0, the next segment) the camera pans to the Weizmann Institute and the Science Park and back,
    // and a plan unrolls over the plot with the developer's card.
    // props {t0, title, title_at, pin_at, tilt_at, adj_at, adj_text, cranes_at, n1_at, n1, n2_at, n2, pan_at, near_text, wz_at, wz, sp_at, sp, back_at, dev_at, dev_text, marks}
    rhcity(ctx, g, p, W, H, B) {
      const pr = g.props || {}, t = p.inT + (pr.t0 || 0), lt = p.inT, a = ease(g.start <= 0 || pr.t0 ? 1 : lt / 0.4) * (pr.hold_out ? 1 : 1 - ease(p.outT / 0.4));
      ctx.save(); ctx.globalAlpha = a;
      const ti = ease((t - (pr.tilt_at || 99)) / 1.8), z1 = ease((t - 0.3) / 2.2), pan = ease((t - (pr.pan_at || 99)) / 1.3) * (1 - ease((t - (pr.back_at || 99)) / 1.3));
      const dz = ease((t - (pr.dev_at || 99)) / 1.2), k = W * (0.05 + 0.05 * z1 + 0.02 * ti - 0.012 * pan + 0.06 * dz), ox = -4.2 * pan, oy = 0.6 + 1.0 * pan - 0.3 * ti - 0.3 * dz;
      const P = rhCam(W, { cx: W * 0.5, cy: H * (0.5 + 0.06 * ti), k, tilt: 0.05 + 0.9 * ti, yaw: 0.25 * ti + 0.01 * Math.min(t, 9) - 0.25 * pan, ox, oy });
      const sk = ctx.createLinearGradient(0, 0, 0, H * 0.5); sk.addColorStop(0, '#9cc6e6'); sk.addColorStop(1, '#eef1ea'); ctx.fillStyle = sk; ctx.fillRect(0, 0, W, H);
      rhQuad(ctx, P, -14, -12, 12, 14, 0, '#dcdcd2');
      // zones
      const n1k = ease((t - (pr.n1_at || 99)) / 0.6), n2k = ease((t - (pr.n2_at || 99)) / 0.6), wzk = ease((t - (pr.wz_at || 99)) / 0.6), spk = ease((t - (pr.sp_at || 99)) / 0.6);
      rhQuad(ctx, P, -5.4, -1.8, -2.1, 1.8, 0, `rgb(${178 - 30 * wzk | 0},${200 - 10 * wzk | 0},${140 - 30 * wzk | 0})`);   // Weizmann campus (green)
      rhQuad(ctx, P, -5.4, 2.1, -2.1, 4.8, 0, `rgb(${200 - 20 * spk | 0},${206 - 6 * spk | 0},${214 + 20 * spk | 0})`);   // Science Park
      rhQuad(ctx, P, 0.9, -1.5, 3.6, 1.5, 0, `rgba(227,163,59,${0.12 + 0.3 * n1k})`);   // Achuzat HaNasi
      rhQuad(ctx, P, -1.5, 0.9, 1.5, 3.6, 0, `rgba(227,163,59,${0.12 + 0.3 * n2k})`);   // Rehovot HaMada
      const kdk = ease((t - (pr.kedem_at || 99)) / 0.6), inf = ease((t - (pr.infra_at || 99)) / 2.4), n1p = pr.dev2_at && t > pr.dev2_at ? 0.25 * (0.5 + 0.5 * Math.sin((t - pr.dev2_at) * 5)) : 0;
      if (pr.kedem) rhQuad(ctx, P, -1.6, -4.4, 1.6, -1.0, 0, `rgba(96,160,120,${0.14 + 0.36 * kdk})`, kdk > 0 ? '#3f8a5a' : null, Math.max(2, k * 0.05));   // Rova Kedem (schematic, beside the plot)
      if (n1p > 0) rhQuad(ctx, P, 0.9, -1.5, 3.6, 1.5, 0, `rgba(227,163,59,${n1p})`);
      // streets
      ctx.strokeStyle = '#ffffff'; ctx.lineWidth = Math.max(2, k * 0.08);
      for (let s2 = -12; s2 <= 12; s2 += 2.4) { const A = P(s2 + 0.3, -12, 0), Bq = P(s2 + 0.3, 14, 0), C = P(-14, s2 + 0.3, 0), D = P(12, s2 + 0.3, 0); ctx.beginPath(); ctx.moveTo(A[0], A[1]); ctx.lineTo(Bq[0], Bq[1]); ctx.moveTo(C[0], C[1]); ctx.lineTo(D[0], D[1]); ctx.stroke(); }
      // the plot
      const pk = ease((t - (pr.pin_at || 99)) / 0.5), adj = ease((t - (pr.adj_at || 99)) / 0.5);
      ctx.save(); ctx.setLineDash([k * 0.25, k * 0.15]); ctx.lineDashOffset = -t * 30; rhQuad(ctx, P, -0.7, -0.7, 0.7, 0.7, 0, `rgba(227,163,59,${0.55 + 0.2 * Math.sin(t * 5) * adj})`, B.accent, Math.max(2, k * 0.06)); ctx.restore();
      // buildings, far first
      const items = [], H3 = (n) => rhRand(n) * 0.5 + 0.3;
      for (let i = -5; i <= 4; i++) for (let j = -4; j <= 5; j++) { const x = i * 2.4 + 0.75, y = j * 2.4 + 0.75, cx = x + 0.6, cy = y + 0.6;
        if (cx > -5.6 && cx < -1.9 && cy > -2 && cy < 5) continue; if (cx > -1.6 && cx < 3.8 && cy > -1.7 && cy < 3.8) continue; if (pr.kedem && cx > -1.9 && cx < 1.9 && cy > -4.7 && cy < -0.8) continue;
        for (let q = 0; q < 2; q++) { const xx = x + q * 0.9, h = H3(i * 37 + j * 11 + q) * (0.6 + 0.4 * ti); items.push({ d: P(xx + 0.3, y + 0.5, 0)[3], f: () => rhBox(ctx, P, xx, y, xx + 0.65, y + 1.2, h, { top: '#eceae2', side: '#b9bcc4', front: '#cdd0d6' }) }); } }
      const cr = ease((t - (pr.cranes_at || 99)) / 1.4);
      const grow = (x0, y0, nk, seed) => { for (let q = 0; q < 4; q++) { const xx = x0 + (q % 2) * 1.2, yy = y0 + Math.floor(q / 2) * 1.2, h = (0.9 + rhRand(seed + q) * 1.1) * (0.25 + 0.75 * cr);
        items.push({ d: P(xx + 0.4, yy + 0.4, 0)[3], f: () => rhBox(ctx, P, xx, yy, xx + 0.8, yy + 0.8, h, { top: '#ffffff', side: '#a9b4c6', front: '#d3dae6', fh: 0.3, win: nk > 0 ? (f, c) => rhRand(seed * 9 + q * 31 + f * 7 + c) < nk * 0.85 ? '#ffd27a' : 'rgba(70,95,130,0.45)' : 'rgba(70,95,130,0.45)' }) }); }
        if (cr > 0) { const [bx, by] = P(x0 + 2.1, y0 + 0.2, 0), [tx, ty] = P(x0 + 2.1, y0 + 0.2, 3.2 * cr), sw = Math.sin(t * 0.7 + seed) * 0.8, [jx, jy] = P(x0 + 2.1 - 1.6 * Math.cos(sw), y0 + 0.2 - 1.6 * Math.sin(sw), 3.2 * cr);
          items.push({ d: P(x0 + 2.1, y0 + 0.2, 0)[3], f: () => { ctx.strokeStyle = B.accent; ctx.lineWidth = Math.max(2, k * 0.08); ctx.beginPath(); ctx.moveTo(bx, by); ctx.lineTo(tx, ty); ctx.lineTo(jx, jy); ctx.stroke(); } }); } };
      grow(1.1, -1.3, n1k, 3); grow(-1.3, 1.1, n2k, 8);
      if (pr.kedem && inf > 0) {   // Rova Kedem: roads are drawn in, then foundations and buildings rise, two cranes swing
        items.push({ d: P(0, -2.7, 0)[3] + 0.3, f: () => { ctx.save(); ctx.strokeStyle = '#4b5263'; ctx.lineWidth = Math.max(3, k * 0.12); ctx.lineCap = 'round';
          [[-1.4, -2.7, 1.4, -2.7], [0, -4.2, 0, -1.2], [-1.4, -3.8, 1.4, -3.8]].forEach((r, ri) => { const q = clamp(inf * 3 - ri, 0, 1); if (q <= 0) return; const A = P(r[0], r[1], 0.01), Bq = P(r[0] + (r[2] - r[0]) * q, r[1] + (r[3] - r[1]) * q, 0.01); ctx.beginPath(); ctx.moveTo(A[0], A[1]); ctx.lineTo(Bq[0], Bq[1]); ctx.stroke(); });
          ctx.restore(); } });
        [[-1.2, -2.4], [0.35, -2.4], [-1.2, -3.55], [0.35, -3.55]].forEach((c, q) => { const hk = ease((t - pr.infra_at - 1.2 - q * 0.5) / 1.6); if (hk <= 0) return;
          items.push({ d: P(c[0] + 0.4, c[1] + 0.4, 0)[3], f: () => rhBox(ctx, P, c[0], c[1], c[0] + 0.8, c[1] + 0.8, 0.2 + hk * (0.45 + rhRand(40 + q) * 0.5), { top: '#ffffff', side: '#9fb59f', front: '#cfe0cf', fh: 0.3, win: 'rgba(70,95,130,0.45)' }) }); });
        [[1.25, -3.2, 2], [-1.45, -1.6, 5]].forEach(([x0, y0, sd]) => { const ck = ease((t - pr.infra_at - 0.6) / 1.2); const [bx, by] = P(x0, y0, 0), [tx, ty] = P(x0, y0, 2.8 * ck), sw = Math.sin(t * 0.7 + sd) * 0.8, [jx, jy] = P(x0 - 1.3 * Math.cos(sw), y0 - 1.3 * Math.sin(sw), 2.8 * ck);
          items.push({ d: P(x0, y0, 0)[3], f: () => { ctx.strokeStyle = B.accent; ctx.lineWidth = Math.max(2, k * 0.08); ctx.beginPath(); ctx.moveTo(bx, by); ctx.lineTo(tx, ty); ctx.lineTo(jx, jy); ctx.stroke(); } }); });
      }
      for (let i = 0; i < 4; i++) for (let j = 0; j < 4; j++) { const x = -5.1 + i * 0.8, y = -1.5 + j * 0.85;   // the campus: low buildings among trees
        if ((i + j) % 2) items.push({ d: P(x + 0.3, y + 0.3, 0)[3], f: () => rhBox(ctx, P, x, y, x + 0.55, y + 0.4, 0.35, { top: wzk > 0 ? '#fff4dc' : '#efeee8', side: '#b9a98a', front: '#d6c8a8' }) });
        else items.push({ d: P(x + 0.3, y + 0.3, 0)[3], f: () => rhTree(ctx, P, k, x + 0.3, y + 0.25, 0.45, '#4f8a43', false, Math.sin(t + i)) }); }
      for (let i = 0; i < 3; i++) for (let j = 0; j < 2; j++) { const x = -5.0 + i * 1.0, y = 2.5 + j * 1.2, h = 1.4 + rhRand(i * 5 + j) * 1.4;   // the Science Park: glass towers
        items.push({ d: P(x + 0.35, y + 0.35, 0)[3], f: () => rhBox(ctx, P, x, y, x + 0.7, y + 0.7, h, { top: '#e8f1fb', side: spk > 0 ? '#6fa3d8' : '#9fb7cf', front: spk > 0 ? '#9cc4ec' : '#b8c9da' }) }); }
      const dv = ease((t - (pr.dev_at || 99)) / 0.8), da = pr.dev_at || 99;
      if (dv > 0) {   // the developer at work: the plan lies on the plot, two big cranes rise beside it and lower whole buildings onto it
        const planA = 1 - ease((t - da - 1.4) / 1.5);
        if (planA > 0) items.push({ d: P(0, 0, 0)[3] + 0.5, f: () => { ctx.save(); ctx.globalAlpha *= 0.92 * planA; rhPoly(ctx, [P(-0.7, -0.7, 0.02), P(-0.7 + 1.4 * dv, -0.7, 0.02), P(-0.7 + 1.4 * dv, 0.7, 0.02), P(-0.7, 0.7, 0.02)], '#2c5d8f', '#ffffff', 2);
          ctx.strokeStyle = 'rgba(255,255,255,0.7)'; ctx.lineWidth = 1.5; for (let q = 1; q < 4; q++) { const A = P(-0.7 + 0.35 * q * dv, -0.7, 0.02), Bq = P(-0.7 + 0.35 * q * dv, 0.7, 0.02); ctx.beginPath(); ctx.moveTo(A[0], A[1]); ctx.lineTo(Bq[0], Bq[1]); ctx.stroke(); } ctx.restore(); } });
        const crk = ease((t - da) / 0.7), CH = 4.6;
        const cranes = [{ x: 1.35, y: 1.35, ph: 0 }, { x: -1.25, y: -1.25, ph: 1 }];
        const blds = [{ x: -0.38, y: 0.38, c: 1, at: da + 0.6 }, { x: 0.38, y: -0.38, c: 0, at: da + 0.9 }, { x: 0.38, y: 0.38, c: 0, at: da + 1.5 }, { x: -0.38, y: -0.38, c: 1, at: da + 1.8 }];
        const hookOf = (ci) => { let cur = null; for (const b2 of blds) if (b2.c === ci && t >= b2.at - 0.6) cur = b2; return cur; };
        cranes.forEach((cn, ci) => {
          const hb = hookOf(ci), tx = hb ? hb.x : cn.x - Math.sign(cn.x) * 1.2, ty = hb ? hb.y : cn.y - Math.sign(cn.y) * 1.2, top = CH * crk;
          const lowK = hb ? ease((t - hb.at) / 0.7) : 0, hz = hb ? (t < hb.at ? top - 0.3 : top - 0.3 - (top - 0.3 - 1.25) * lowK) : top - 0.6, rel = hb && t > hb.at + 0.75;
          const hookZ = rel ? hz + ease((t - hb.at - 0.75) / 0.4) * (top - 0.6 - hz) : hz;
          items.push({ d: P(cn.x, cn.y, 0)[3], f: () => { if (crk <= 0) return;
            const B0 = P(cn.x, cn.y, 0), T0 = P(cn.x, cn.y, top), J = P(tx, ty, top), CW = P(cn.x + (cn.x - tx) * 0.35, cn.y + (cn.y - ty) * 0.35, top), Hk = P(tx, ty, hookZ);
            ctx.strokeStyle = B.accent; ctx.lineWidth = Math.max(5, k * 0.16); ctx.lineCap = 'round';
            ctx.beginPath(); ctx.moveTo(B0[0], B0[1]); ctx.lineTo(T0[0], T0[1]); ctx.moveTo(CW[0], CW[1]); ctx.lineTo(J[0], J[1]); ctx.stroke();
            ctx.lineWidth = Math.max(2, k * 0.05); for (let q = 0; q < 8; q++) { const z0 = top * q / 8, z1 = top * (q + 1) / 8, A = P(cn.x - 0.12, cn.y, z0), Bq = P(cn.x + 0.12, cn.y, z1); ctx.beginPath(); ctx.moveTo(A[0], A[1]); ctx.lineTo(Bq[0], Bq[1]); ctx.stroke(); }
            const Ap = P(cn.x, cn.y, top + 0.6 * crk); ctx.beginPath(); ctx.moveTo(CW[0], CW[1]); ctx.lineTo(Ap[0], Ap[1]); ctx.lineTo(J[0], J[1]); ctx.stroke();
            ctx.fillStyle = '#5b6478'; ctx.fillRect(CW[0] - k * 0.18, CW[1] - k * 0.05, k * 0.36, k * 0.3);
            ctx.strokeStyle = '#3d4558'; ctx.lineWidth = Math.max(1, k * 0.025); ctx.beginPath(); ctx.moveTo(J[0], J[1]); ctx.lineTo(Hk[0], Hk[1]); ctx.stroke(); } });
        });
        blds.forEach((b2) => { if (t < b2.at - 0.6 || crk <= 0) return; const lowK = ease((t - b2.at) / 0.7), top = CH * crk, z = t < b2.at ? top - 1.55 : (top - 1.55) * (1 - lowK), sw = (1 - lowK) * Math.sin(t * 3 + b2.x * 5) * 0.06;
          items.push({ d: P(b2.x, b2.y, 0)[3] - 0.3, f: () => { const Q = (x, y, zz) => P(x + sw, y, zz + z); ctx.save(); ctx.globalAlpha *= ease((t - b2.at + 0.6) / 0.3);
            if (z > 0.02) { const sh = P(b2.x, b2.y, 0); ctx.fillStyle = `rgba(0,0,0,${0.15 * (1 - z / CH)})`; ctx.beginPath(); ctx.ellipse(sh[0], sh[1], k * 0.32, k * 0.16, 0, 0, Math.PI * 2); ctx.fill(); }
            rhBox(ctx, Q, b2.x - 0.27, b2.y - 0.27, b2.x + 0.27, b2.y + 0.27, 1.25, { top: '#ffffff', side: '#c7a46a', front: '#f0e2c4', fh: 0.25, win: 'rgba(70,95,130,0.5)' });
            if (lowK >= 1) rhCheck(ctx, P(b2.x, b2.y, 1.6)[0], P(b2.x, b2.y, 1.6)[1], k * 0.2, ease((t - b2.at - 0.7) / 0.25)); ctx.restore(); } }); });
      }
      items.sort((m, n) => n.d - m.d).forEach((it) => it.f());
      // the pin over the plot
      if (pk > 0) { const [px, py] = P(0, 0, 0), r = W * 0.035, drop = (1 - pk) * H * 0.06, bob = Math.sin(t * 3) * W * 0.006; ctx.save(); ctx.globalAlpha *= pk;
        ctx.fillStyle = B.accent; ctx.beginPath(); ctx.arc(px, py - r * 2.6 - drop + bob, r, Math.PI, 0); ctx.lineTo(px, py - drop); ctx.closePath(); ctx.fill(); ctx.fillStyle = '#fff'; ctx.beginPath(); ctx.arc(px, py - r * 2.6 - drop + bob, r * 0.4, 0, Math.PI * 2); ctx.fill(); ctx.restore(); }
      // place names on the map
      const placed = [], bh = W * 0.044 * 1.6;   // names never overlap: a later name moves down until it is clear
      const tag = (txt, x, y, z, kk) => { if (!txt || kk <= 0) return; let [sx, sy] = P(x, y, z); ctx.font = font(440, W * 0.044, B.font); const bw = ctx.measureText(txt).width + W * 0.05;
        sx = clamp(sx, W * 0.03 + bw / 2, W * 0.97 - bw / 2); for (let q = 0; q < 6; q++) { const hit = placed.find((r) => Math.abs(r[0] - sx) < (r[2] + bw) / 2 && Math.abs(r[1] - sy) < bh); if (!hit) break; sy = hit[1] + bh * 1.05; }
        if (sy < H * 0.14 || sy > H * 0.8) return; placed.push([sx, sy, bw]); pill(ctx, W, B, txt, sx, sy, W * 0.044, { alpha: a * kk }); };
      tag(pr.n1, 2.3, 0, 2.6, n1k); tag(pr.n2, 0, 2.3, 2.6, n2k); tag(pr.wz, -3.7, 0, 1.4, wzk); tag(pr.sp, -3.7, 3.4, 3.4, spk); if (pr.kedem) tag(pr.kedem, 0, -3.3, 0.1, kdk * (1 - dz));
      // texts: the title at the top, one line at a time at the bottom
      const tk = ease((t - (pr.title_at || 0)) / 0.35); if (tk > 0) pill(ctx, W, B, pr.title || '', W / 2, H * 0.075, W * 0.058, { alpha: a * tk });
      const lows = [{ at: pr.adj_at, text: pr.adj_text }, { at: pr.pan_at, text: pr.near_text }, { at: pr.kedem_at, text: pr.kedem_text }, { at: pr.infra_at, text: pr.infra_text }, { at: pr.dev_at, text: pr.dev_text, accent: true }, { at: pr.dev2_at, text: pr.dev2_text, accent: true }].filter((h2) => h2.text && h2.at != null), lo = rhLast(lows, t);
      if (lo) pill(ctx, W, B, lo.text, W / 2, H * 0.88, W * 0.05, { accent: lo.accent, alpha: a * (pr.t0 && lo.at < pr.t0 ? 1 : ease((t - lo.at) / 0.3)) });
      ctx.restore();
    },
    // rhcity2: the same map, continued in the next segment (its own name so it counts as its own scene)
    rhcity2(ctx, g, p, W, H, B) { TEMPLATES.rhcity(ctx, g, p, W, H, B); },
    // rhresults: a tear-off calendar runs five years back; then two panels, one per project: a sapling in a pot with the amount put in grows into a tree
    // with the value today; in the second one homes rise around the tree and their lights come on ("people live there today").
    // props {title, years_at, years_text, sites:[{name, at, from_at, from_label, to_at, to_label}], lived_at, lived_text, marks}
    rhresults(ctx, g, p, W, H, B) {
      const t = p.inT, a = ease(g.start <= 0 ? 1 : t / 0.4) * (1 - ease(p.outT / 0.4)), pr = g.props || {}, sites = pr.sites || [];
      ctx.save(); ctx.globalAlpha = a;
      ctx.fillStyle = '#F3EEE3'; ctx.fillRect(0, 0, W, H);
      const s0 = sites.length ? sites[0].at : 99, calOut = ease((t - s0 + 0.4) / 0.5);
      if (calOut < 1) {   // the calendar: pages fly off, a counter of years back
        ctx.save(); ctx.globalAlpha *= 1 - calOut; const ya = pr.years_at == null ? 0.6 : pr.years_at, n = clamp((t - ya) / 2.4, 0, 1) * 5, cx = W * 0.5, cy = H * 0.46, w = W * 0.5, h = W * 0.56;
        rhCard(ctx, cx - w / 2, cy - h / 2, w, h, W * 0.03); ctx.fillStyle = '#c0392b'; roundRect(ctx, cx - w / 2, cy - h / 2, w, h * 0.22, W * 0.03); ctx.fill(); ctx.fillRect(cx - w / 2, cy - h / 2 + h * 0.12, w, h * 0.1);
        ctx.fillStyle = B.navy; ctx.font = font(440, W * 0.2, B.font); ctx.textAlign = 'center'; ctx.fillText(String(Math.max(0, Math.round(n)) || ''), cx, cy + h * 0.24);
        const fr = n % 1; if (n > 0 && n < 5) { ctx.save(); ctx.translate(cx, cy - h * 0.28); ctx.rotate(-fr * 1.2); ctx.globalAlpha *= 1 - fr; ctx.fillStyle = '#fff'; ctx.fillRect(-w / 2, 0, w, h * 0.75); ctx.restore(); }
        ctx.restore();
        if (t >= ya) pill(ctx, W, B, pr.years_text || '', W / 2, H * 0.68, W * 0.058, { accent: true, alpha: a * (1 - calOut) * ease((t - ya) / 0.3) });
      }
      sites.forEach((s2, i) => {
        const k = ease((t - s2.at) / 0.6); if (k <= 0) return;
        const x = W * 0.05, y = H * (0.15 + i * 0.4), w = W * 0.9, h = H * 0.37;
        ctx.save(); ctx.globalAlpha *= k; ctx.translate((1 - k) * W * 0.3 * (i ? -1 : 1), 0);
        rhCard(ctx, x, y, w, h, W * 0.04);
        const gr = clamp((t - (s2.from_at || 99) - 0.3) / Math.max(0.5, (s2.to_at || 99) - (s2.from_at || 99)), 0, 1), lived = i === sites.length - 1 ? ease((t - (pr.lived_at || 99)) / 1.2) : 0;
        // ground, homes rising around the tree (second panel), the tree
        const gx = x + w * 0.27, gy = y + h * 0.86;
        ctx.save(); roundRect(ctx, x, y, w, h, W * 0.04); ctx.clip();
        const sky = ctx.createLinearGradient(0, y, 0, gy); sky.addColorStop(0, lived > 0 ? `rgba(40,50,90,${0.9 * lived})` : '#ffffff'); sky.addColorStop(1, lived > 0 ? `rgba(240,170,110,${0.6 * lived})` : '#eef3ea');
        ctx.fillStyle = sky; ctx.fillRect(x, y, w, gy - y); ctx.fillStyle = '#b5c784'; ctx.fillRect(x, gy, w, y + h - gy);
        if (lived > 0) [[-0.26, 0.5], [-0.16, 0.75], [0.17, 0.62], [0.27, 0.42]].forEach(([dx, hh], q) => { const bw2 = w * 0.09, bx = gx + dx * w - bw2 / 2, bh2 = h * hh * 0.7 * lived;
          ctx.fillStyle = '#dfe4ec'; ctx.fillRect(bx, gy - bh2, bw2, bh2); for (let z = gy - bh2 + h * 0.04; z < gy - h * 0.04; z += h * 0.07) for (let c = 0; c < 2; c++) { ctx.fillStyle = rhRand(q * 40 + z + c) < lived ? '#ffd27a' : 'rgba(70,95,130,0.5)'; ctx.fillRect(bx + bw2 * (0.2 + c * 0.38), z, bw2 * 0.24, h * 0.035); } });
        ctx.restore();
        const th = h * (0.08 + 0.36 * ease(gr)), tr = h * (0.04 + 0.15 * ease(gr)), sw = Math.sin(t * 1.5 + i) * tr * 0.04;
        ctx.strokeStyle = '#7a5a3a'; ctx.lineWidth = tr * 0.35; ctx.lineCap = 'round'; ctx.beginPath(); ctx.moveTo(gx, gy); ctx.lineTo(gx + sw, gy - th); ctx.stroke();
        ctx.fillStyle = '#3f7a3a'; [[0, -1, 1], [-0.7, -0.4, 0.75], [0.7, -0.4, 0.75]].forEach(([dx, dy, r]) => { ctx.beginPath(); ctx.arc(gx + sw + dx * tr, gy - th + dy * tr * 0.6, tr * r, 0, Math.PI * 2); ctx.fill(); });
        ctx.fillStyle = B.accent; for (let q = 0; q < Math.floor(gr * 7); q++) { ctx.beginPath(); ctx.arc(gx + sw + Math.cos(q * 2.4) * tr * 0.8, gy - th - tr * 0.4 + Math.sin(q * 2.4) * tr * 0.5, tr * 0.13, 0, Math.PI * 2); ctx.fill(); }   // gold fruit
        // the name, and the two amounts with an arrow
        pill(ctx, W, B, s2.name, x + w * 0.96, y + h * 0.1, W * 0.048, { align: 'right' });
        const fk = ease((t - (s2.from_at || 99)) / 0.4), tk = ease((t - (s2.to_at || 99)) / 0.4), lx = x + w * 0.73;
        if (fk > 0) { ctx.save(); ctx.globalAlpha *= fk; ctx.direction = 'rtl'; ctx.textAlign = 'center'; ctx.fillStyle = '#6b7385'; ctx.font = font(440, W * 0.036, B.font); ctx.fillText(pr.from_head || 'נכנסו עם', lx, y + h * 0.3);
          ctx.fillStyle = B.navy; ctx.font = font(440, W * 0.062, B.font); ctx.fillText(fitStr(ctx, s2.from_label, w * 0.46), lx, y + h * 0.42); ctx.restore(); }
        if (tk > 0) { ctx.save(); ctx.globalAlpha *= tk; ctx.strokeStyle = B.accent; ctx.lineWidth = W * 0.01; ctx.beginPath(); ctx.moveTo(lx, y + h * 0.47); ctx.lineTo(lx, y + h * 0.55); ctx.stroke();
          ctx.fillStyle = B.accent; ctx.beginPath(); ctx.moveTo(lx - W * 0.02, y + h * 0.54); ctx.lineTo(lx + W * 0.02, y + h * 0.54); ctx.lineTo(lx, y + h * 0.58); ctx.closePath(); ctx.fill();
          ctx.direction = 'rtl'; ctx.textAlign = 'center'; ctx.fillStyle = '#6b7385'; ctx.font = font(440, W * 0.036, B.font); ctx.fillText(pr.to_head || 'שווי היום', lx, y + h * 0.66);
          ctx.restore(); pill(ctx, W, B, s2.to_label, lx, y + h * 0.77, W * 0.066, { accent: true, alpha: a * k * tk, maxW: w * 0.5 }); }
        ctx.restore();
      });
      const lk = ease((t - (pr.lived_at || 99)) / 0.4);
      pill(ctx, W, B, lk > 0 ? pr.lived_text : pr.title, W / 2, H * 0.075, W * 0.056, { accent: lk > 0, alpha: a * (lk > 0 ? lk : 1) });
      ctx.restore();
    },
    // rhfuture: a street at dusk; windows light up one by one, families come out to the balconies, one says "the best decision we made";
    // then the sky turns to morning and a calendar runs forward ("in a few years: you too").
    // props {chips:[{at,text,accent}], families_at, quote_at, quote, forward_at, marks}
    rhfuture(ctx, g, p, W, H, B) {
      const t = p.inT, a = ease(g.start <= 0 ? 1 : t / 0.4) * (1 - ease(p.outT / 0.4)), pr = g.props || {};
      ctx.save(); ctx.globalAlpha = a;
      const fw = ease((t - (pr.forward_at || 99)) / 1.4);
      const sky = ctx.createLinearGradient(0, 0, 0, H * 0.7);
      sky.addColorStop(0, fw > 0 ? `rgb(${42 + 90 * fw | 0},${52 + 140 * fw | 0},${96 + 140 * fw | 0})` : '#2a3460'); sky.addColorStop(1, fw > 0 ? `rgb(${240 - 10 * fw | 0},${170 + 60 * fw | 0},${110 + 110 * fw | 0})` : '#f0aa6e');
      ctx.fillStyle = sky; ctx.fillRect(0, 0, W, H);
      ctx.fillStyle = `rgba(255,236,190,${0.9 * (1 - fw)})`; ctx.beginPath(); ctx.arc(W * 0.78, H * 0.2, W * 0.05, 0, Math.PI * 2); ctx.fill();   // the moon
      if (fw > 0) { ctx.fillStyle = `rgba(255,210,110,${fw})`; ctx.beginPath(); ctx.arc(W * 0.2, H * (0.36 - 0.1 * fw), W * 0.08, 0, Math.PI * 2); ctx.fill(); }   // the sun rises
      // back row of buildings (silhouettes with lights), front row with balconies
      for (let i = 0; i < 8; i++) { const r = rhRand(i + 90), x = W * (-0.02 + i * 0.13), h = H * (0.18 + r * 0.14); ctx.fillStyle = '#3b4470'; ctx.fillRect(x, H * 0.58 - h, W * 0.11, h);
        for (let z = H * 0.58 - h + W * 0.025; z < H * 0.58 - W * 0.02; z += W * 0.04) for (let c = 0; c < 2; c++) if (rhRand(i * 77 + z * 0.1 + c) < clamp(t / 4, 0, 1) * 0.8) { ctx.fillStyle = '#ffd27a'; ctx.fillRect(x + W * (0.02 + c * 0.045), z, W * 0.02, W * 0.022); } }
      const fronts = [[0.04, 0.34], [0.37, 0.3], [0.7, 0.34]], fa = pr.families_at == null ? 99 : pr.families_at;
      fronts.forEach(([fx, fwid], i) => { const x = W * fx, w = W * fwid * 0.8, top = H * (0.42 + i % 2 * 0.04), bot = H * 0.86;
        ctx.fillStyle = '#e9e1d2'; ctx.fillRect(x, top, w, bot - top); ctx.fillStyle = '#d6ccb8'; ctx.fillRect(x + w, top + W * 0.02, W * 0.04, bot - top - W * 0.02);
        for (let f = 0; f < 4; f++) { const fy = top + (bot - top) * (0.12 + f * 0.22);
          for (let c = 0; c < 2; c++) { const wx = x + w * (0.12 + c * 0.46), lit = rhRand(i * 13 + f * 5 + c) * 3.6 < t; ctx.fillStyle = lit ? '#ffd27a' : '#55607f'; ctx.fillRect(wx, fy, w * 0.3, (bot - top) * 0.13);
            const pk = ease((t - fa - (i * 0.3 + f * 0.15 + c * 0.2)) / 0.4); if (pk > 0 && (f + c + i) % 2 === 0) { ctx.save(); ctx.globalAlpha *= pk; rhPerson(ctx, wx + w * 0.1, fy + (bot - top) * 0.13, (bot - top) * 0.11, ['#2e5c8a', '#c0392b', '#16a085', '#8e44ad'][(f + c + i) % 4], t, false); rhPerson(ctx, wx + w * 0.2, fy + (bot - top) * 0.13, (bot - top) * 0.075, '#e3a33b', t, false); ctx.restore(); }
            ctx.fillStyle = '#ffffff'; ctx.fillRect(wx - w * 0.02, fy + (bot - top) * 0.125, w * 0.34, (bot - top) * 0.012); } } });
      ctx.fillStyle = '#7d8a66'; ctx.fillRect(0, H * 0.86, W, H * 0.14);
      // the quote, said from a balcony
      const qa = pr.quote_at == null ? 99 : pr.quote_at, qk = ease((t - qa) / 0.4) * (1 - ease((t - (pr.forward_at || 99)) / 0.4));
      if (qk > 0) { const bw = W * 0.78, bh = H * 0.09, bx = W * 0.11, by = H * 0.27 + (1 - qk) * W * 0.04; ctx.save(); ctx.globalAlpha *= qk; rhCard(ctx, bx, by, bw, bh, W * 0.04);
        ctx.fillStyle = '#fff'; ctx.beginPath(); ctx.moveTo(bx + bw * 0.62, by + bh - 2); ctx.lineTo(bx + bw * 0.7, by + bh + W * 0.06); ctx.lineTo(bx + bw * 0.74, by + bh - 2); ctx.closePath(); ctx.fill();
        ctx.direction = 'rtl'; ctx.textAlign = 'center'; ctx.fillStyle = B.navy; ctx.font = font(440, W * 0.056, B.font); ctx.fillText(fitStr(ctx, pr.quote || '', bw * 0.9), bx + bw / 2, by + bh * 0.62); ctx.restore(); }
      // morning: a new building rises in front, outlined in gold; its top balcony lights up and a family steps out and waves (that is you)
      if (fw > 0) { const nk = ease((t - pr.forward_at - 0.2) / 1.3), bx = W * 0.27, bw = W * 0.46, bot = H * 0.86, top = H * 0.3, hh = (bot - top) * nk, y0 = bot - hh;
        ctx.save(); ctx.fillStyle = 'rgba(0,0,0,0.18)'; ctx.fillRect(bx + W * 0.02, y0 + W * 0.02, bw, hh);
        ctx.fillStyle = '#fbf7ee'; ctx.fillRect(bx, y0, bw, hh); ctx.fillStyle = '#e6dcc6'; ctx.fillRect(bx + bw, y0 + W * 0.02, W * 0.035, Math.max(0, hh - W * 0.02));
        const nf = 5, fh = (bot - top) / nf;
        for (let f = 0; f < nf; f++) { const fy = bot - (f + 1) * fh; if (fy < y0 - 1) continue; const topF = f === nf - 1, lit = topF ? ease((t - pr.forward_at - 1.5) / 0.4) : 0.6;
          for (let cc = 0; cc < 2; cc++) { const wx = bx + bw * (0.1 + cc * 0.46), ww = bw * 0.34; ctx.fillStyle = topF ? `rgb(${85 + 170 * lit | 0},${96 + 114 * lit | 0},${127 - 5 * lit | 0})` : '#9fb3cc'; ctx.fillRect(wx, fy + fh * 0.18, ww, fh * 0.55);
            ctx.fillStyle = B.accent; ctx.fillRect(wx - ww * 0.06, fy + fh * 0.73, ww * 1.12, fh * 0.05); } }
        ctx.strokeStyle = B.accent; ctx.lineWidth = W * 0.008; ctx.strokeRect(bx, y0, bw, hh);
        const fk = ease((t - pr.forward_at - 1.8) / 0.5);
        if (fk > 0) { const fy = top + fh * 0.73, wv = Math.sin(t * 6) * 0.5; ctx.save(); ctx.globalAlpha *= fk;
          rhPerson(ctx, bx + bw * 0.22, fy, fh * 0.62, '#2e5c8a', t, false); rhPerson(ctx, bx + bw * 0.34, fy, fh * 0.58, '#c0392b', t, false); rhPerson(ctx, bx + bw * 0.28, fy, fh * 0.36, B.accent, t, false);
          ctx.strokeStyle = '#c0392b'; ctx.lineWidth = fh * 0.05; ctx.lineCap = 'round'; ctx.beginPath(); ctx.moveTo(bx + bw * 0.34 + fh * 0.08, fy - fh * 0.4); ctx.lineTo(bx + bw * 0.34 + fh * (0.18 + 0.08 * wv), fy - fh * 0.62); ctx.stroke();
          for (let q = 0; q < 8; q++) { const an = q * 0.785 + t, rr = fh * (0.7 + 0.15 * Math.sin(t * 4 + q)); ctx.fillStyle = `rgba(255,210,110,${0.8 * fk})`; ctx.beginPath(); ctx.arc(bx + bw * 0.5 + Math.cos(an) * bw * 0.55, top + fh * 0.4 + Math.sin(an) * rr, W * 0.008, 0, Math.PI * 2); ctx.fill(); } ctx.restore(); }
        ctx.restore(); }
      pillChips(ctx, W, H, B, pr.chips, t, a, H * 0.93);
      ctx.restore();
    },
    // rhchat: the closing. A phone with a chat: our message "want to hear more?", the viewer types and answers, and our reply; the call line above it.
    // Room at the top left for the presenter window, then the logo (a separate 'logo' overlay). The last screen holds with the music.
    // props {bubbles:[{at, side:'in'|'out', text}], typing_at, call_at, call_text, marks}
    rhchat(ctx, g, p, W, H, B) {
      const t = p.inT, a = ease(g.start <= 0 ? 1 : t / 0.4) * (1 - ease(p.outT / 0.4)), pr = g.props || {};
      ctx.save(); ctx.globalAlpha = a;
      const bg = ctx.createLinearGradient(0, 0, 0, H); bg.addColorStop(0, '#1f2747'); bg.addColorStop(1, '#2f3a66'); ctx.fillStyle = bg; ctx.fillRect(0, 0, W, H);
      for (let i = 0; i < 26; i++) { const x = rhRand(i) * W, y = ((rhRand(i + 50) * H - t * W * 0.02 * (0.5 + rhRand(i + 9))) % H + H) % H; ctx.fillStyle = `rgba(227,163,59,${0.15 + 0.25 * rhRand(i + 3)})`; ctx.beginPath(); ctx.arc(x, y, W * (0.004 + 0.006 * rhRand(i + 7)), 0, Math.PI * 2); ctx.fill(); }
      const px = W * 0.12, py = H * 0.37 + Math.sin(t * 1.2) * W * 0.006, pw = W * 0.76, ph = H * 0.47, r = W * 0.07;
      ctx.save(); ctx.shadowColor = 'rgba(0,0,0,0.4)'; ctx.shadowBlur = W * 0.06; ctx.fillStyle = '#10131f'; roundRect(ctx, px, py, pw, ph, r); ctx.fill(); ctx.restore();
      const sx = px + W * 0.025, sy = py + W * 0.025, sw = pw - W * 0.05, sh = ph - W * 0.05;
      ctx.save(); roundRect(ctx, sx, sy, sw, sh, r * 0.8); ctx.clip(); ctx.fillStyle = '#efe7dc'; ctx.fillRect(sx, sy, sw, sh);
      ctx.fillStyle = B.navy; ctx.fillRect(sx, sy, sw, sh * 0.1); ctx.fillStyle = B.accent; ctx.beginPath(); ctx.arc(sx + sw * 0.86, sy + sh * 0.05, sh * 0.03, 0, Math.PI * 2); ctx.fill();
      ctx.fillStyle = 'rgba(255,255,255,0.7)'; ctx.fillRect(sx + sw * 0.35, sy + sh * 0.04, sw * 0.4, sh * 0.02);
      let y = sy + sh * 0.16; const fs0 = W * 0.058, fs = fs0;
      (pr.bubbles || []).forEach((b) => { const k = ease((t - b.at) / 0.35); if (k <= 0) return; ctx.direction = 'rtl'; let lines = [], fs = fs0;
        for (let tries = 0; tries < 3; tries++) { ctx.font = font(440, fs, B.font); lines = []; for (const part of String(b.text).split(/(?<=[!?.])\s+(?=\S)/)) { let cur = ''; for (const wd of part.split(' ')) { const tr = cur ? cur + ' ' + wd : wd; if (cur && ctx.measureText(tr).width > sw * 0.78) { lines.push(cur); cur = wd; } else cur = tr; } if (cur) lines.push(cur); } if (lines.length <= Math.max(1, String(b.text).split(/(?<=[!?.])\s+(?=\S)/).length)) break; fs *= 0.88; }
        const tw = Math.min(Math.max(...lines.map((l) => ctx.measureText(l).width)), sw * 0.78), bw = tw + fs * (b.side === 'in' ? 2.0 : 1.2), bh = fs * (0.7 + 1.2 * lines.length);
        const bx = b.side === 'out' ? sx + sw * 0.05 : sx + sw * 0.95 - bw; ctx.save(); ctx.globalAlpha *= k; ctx.translate(0, (1 - k) * fs);
        ctx.fillStyle = b.side === 'out' ? '#d9f7c6' : '#ffffff'; roundRect(ctx, bx, y, bw, bh, fs * 0.5); ctx.fill();
        ctx.fillStyle = '#1c1c1a'; ctx.textAlign = 'center'; lines.forEach((l, li) => { ctx.font = font(440, fs, B.font); ctx.fillText(fitStr(ctx, l, sw * 0.78), bx + bw / 2 + (b.side === 'in' ? fs * 0.4 : 0), y + fs * (1.25 + 1.2 * li)); });
        if (b.side === 'in') { ctx.strokeStyle = '#4fa3e0'; ctx.lineWidth = fs * 0.08; ctx.beginPath(); ctx.moveTo(bx + fs * 0.3, y + bh - fs * 0.45); ctx.lineTo(bx + fs * 0.42, y + bh - fs * 0.27); ctx.lineTo(bx + fs * 0.62, y + bh - fs * 0.68); ctx.stroke(); }
        ctx.restore(); y += bh + fs * 0.6; });
      const ta = pr.typing_at == null ? 99 : pr.typing_at, nxt = (pr.bubbles || []).find((b) => b.side === 'out'), typing = t >= ta && (!nxt || t < nxt.at);
      if (typing) { const bx = sx + sw * 0.05; ctx.fillStyle = '#d9f7c6'; roundRect(ctx, bx, y, fs * 3, fs * 1.6, fs * 0.5); ctx.fill(); for (let q = 0; q < 3; q++) { ctx.fillStyle = `rgba(60,60,60,${0.3 + 0.5 * (Math.sin(t * 8 - q) > 0)})`; ctx.beginPath(); ctx.arc(bx + fs * (0.8 + q * 0.7), y + fs * 0.8, fs * 0.18, 0, Math.PI * 2); ctx.fill(); } }
      // the input field with a cursor
      ctx.fillStyle = '#ffffff'; roundRect(ctx, sx + sw * 0.04, sy + sh * 0.9, sw * 0.74, sh * 0.07, sh * 0.035); ctx.fill(); ctx.fillStyle = '#2e7d4f'; ctx.beginPath(); ctx.arc(sx + sw * 0.88, sy + sh * 0.935, sh * 0.035, 0, Math.PI * 2); ctx.fill();
      ctx.restore();
      const ck = ease((t - (pr.call_at || 99)) / 0.35); if (ck > 0) pill(ctx, W, B, pr.call_text || '', W / 2, H * 0.318, W * 0.066, { accent: true, alpha: a * ck });
      ctx.restore();
    },
    // rhvalue: the results on a real-shaped map of central Israel (km units, coast and cities). First a year counter flips 2026 back to 2021;
    // then the camera flies in over the map to the first project (value card: entry -> today), zooms out, moves north to the second one (green orchards),
    // and at lived_at buildings rise on that plot and their lights come on.
    // props {title, years_at, years_text, back_text, sites:[{name, lon, lat, at, from_at, from_label, to_at, to_label, green}], cities:[{name, lon, lat}], from_head, to_head, lived_at, lived_text, marks}
    rhvalue(ctx, g, p, W, H, B) {
      const t = p.inT, a = ease(g.start <= 0 ? 1 : t / 0.4) * (1 - ease(p.outT / 0.4)), pr = g.props || {}, sites = pr.sites || [];
      const X = (lon) => (lon - 34.81) * 94.6, Y = (lat) => (lat - 31.9) * 111;
      ctx.save(); ctx.globalAlpha = a;
      ctx.fillStyle = '#F3EEE3'; ctx.fillRect(0, 0, W, H);
      const s0 = sites.length ? sites[0].at : 99, mapK = ease((t - s0 + 1.0) / 0.6), lived = ease((t - (pr.lived_at || 99)) / 1.4);
      if (mapK > 0 && sites.length) {
        // the camera: overview -> site 1 -> overview (half way) -> site 2
        const S = sites.map((s2) => ({ x: X(s2.lon), y: Y(s2.lat) })), ov = { x: (S[0].x + S[S.length - 1].x) / 2 - 1, y: (S[0].y + S[S.length - 1].y) / 2, k: 0.021, tl: 0.45 };
        const keys = [{ t: 0, ...ov }, { t: s0 - 0.1, ...ov }, { t: s0 + 1.2, x: S[0].x, y: S[0].y, k: 0.16, tl: 0.8 }];
        if (S[1]) { const a1 = sites[1].at; keys.push({ t: a1 - 0.7, x: S[0].x, y: S[0].y, k: 0.175, tl: 0.8 }, { t: a1 + 0.1, x: (S[0].x + S[1].x) / 2, y: (S[0].y + S[1].y) / 2, k: 0.035, tl: 0.55 }, { t: a1 + 1.1, x: S[1].x, y: S[1].y, k: 0.16, tl: 0.8 }); }
        { const last = keys[keys.length - 1], la = pr.lived_at || 99; keys.push({ ...last, t: Math.max(last.t + 0.1, la - 0.2) }, { ...last, t: Math.max(last.t + 0.2, la + 1.4), k: 0.42, tl: 0.92 }); }
        let c = keys[0]; for (let i = 0; i < keys.length - 1; i++) { const A = keys[i], Bk = keys[i + 1]; if (t >= A.t && t <= Bk.t) { const u = ease((t - A.t) / Math.max(0.01, Bk.t - A.t));
          c = { x: A.x + (Bk.x - A.x) * u, y: A.y + (Bk.y - A.y) * u, k: Math.exp(Math.log(A.k) + (Math.log(Bk.k) - Math.log(A.k)) * u), tl: A.tl + (Bk.tl - A.tl) * u }; break; } if (t > Bk.t) c = Bk; }
        const k = W * c.k, P = rhCam(W, { cx: W * 0.5, cy: H * 0.42, k, tilt: c.tl, yaw: 0, ox: c.x, oy: c.y });
        ctx.save(); ctx.globalAlpha *= mapK;
        const poly = (pts, fill, stroke, lw) => rhPoly(ctx, pts.map(([x, y]) => P(x, y, 0)), fill, stroke, lw);
        const circ = (x, y, r, n) => Array.from({ length: n || 24 }, (_, i) => [x + Math.cos(i / (n || 24) * Math.PI * 2) * r, y + Math.sin(i / (n || 24) * Math.PI * 2) * r * 0.85]);
        poly([[-80, -60], [60, -60], [60, 110], [-80, 110]], '#ebe5d4');   // land
        const coast = [[34.95, 32.7], [34.88, 32.44], [34.84, 32.33], [34.8, 32.22], [34.78, 32.17], [34.76, 32.08], [34.74, 32.01], [34.72, 31.97], [34.63, 31.8], [34.54, 31.66], [34.45, 31.5]].map(([lo, la]) => [X(lo), Y(la)]);
        poly([[-80, 110], [coast[0][0], 110], ...coast, [coast[coast.length - 1][0], -60], [-80, -60]], '#8ec3e6');   // the sea, west of the coast
        ctx.strokeStyle = '#f4e7c6'; ctx.lineWidth = Math.max(2, k * 0.15); ctx.beginPath(); coast.forEach(([x, y], i) => { const q = P(x, y, 0); i ? ctx.lineTo(q[0], q[1]) : ctx.moveTo(q[0], q[1]); }); ctx.stroke();
        // green: orchards around the sites (the northern one much greener), fields elsewhere
        sites.forEach((s2, i) => { const x = X(s2.lon), y = Y(s2.lat); poly(circ(x, y, s2.green ? 4.2 : 3.2, 28), s2.green ? '#7fb35e' : '#c9d39a'); if (s2.green) poly(circ(x + 1.2, y - 0.8, 2.6, 24), '#5f9e48'); });
        // cities (grey areas) and two highways
        const cities = pr.cities || [];
        cities.forEach((cy) => poly(circ(X(cy.lon), Y(cy.lat), cy.r || 2.4, 20), '#d3d0c8'));
        ctx.strokeStyle = '#ffffff'; ctx.lineWidth = Math.max(2, k * 0.12);
        [[[34.68, 31.78], [34.77, 31.93], [34.8, 32.05], [34.83, 32.2], [34.87, 32.38]], [[34.86, 31.85], [34.92, 32.0], [34.94, 32.15], [34.96, 32.35]]].forEach((rd) => { ctx.beginPath(); rd.forEach(([lo, la], i) => { const q = P(X(lo), Y(la), 0); i ? ctx.lineTo(q[0], q[1]) : ctx.moveTo(q[0], q[1]); }); ctx.stroke(); });
        // the route between the sites
        if (S[1]) { const rk = ease((t - sites[1].at + 0.6) / 1.4); if (rk > 0) { ctx.save(); ctx.setLineDash([k * 0.4, k * 0.3]); ctx.strokeStyle = B.accent; ctx.lineWidth = Math.max(3, k * 0.1); ctx.beginPath();
          for (let q = 0; q <= 30 * rk; q++) { const u = q / 30, x = S[0].x + (S[1].x - S[0].x) * u, y = S[0].y + (S[1].y - S[0].y) * u, pp = P(x, y, Math.sin(u * Math.PI) * 3); q ? ctx.lineTo(pp[0], pp[1]) : ctx.moveTo(pp[0], pp[1]); } ctx.stroke(); ctx.restore(); } }
        // near detail: orchard trees, the plots, buildings (far to near)
        const items = [], zoomK = clamp((c.k - 0.06) / 0.06, 0, 1);
        sites.forEach((s2, i) => { const x0 = X(s2.lon), y0 = Y(s2.lat), tk = ease((t - (s2.to_at || 99)) / 0.6);
          items.push({ d: y0 + 0.5, f: () => { poly([[x0 - 0.45, y0 - 0.45], [x0 + 0.45, y0 - 0.45], [x0 + 0.45, y0 + 0.45], [x0 - 0.45, y0 + 0.45]], `rgba(227,163,59,${0.35 + 0.4 * tk})`, B.accent, Math.max(2, k * 0.03)); } });
          if (zoomK > 0) { const sp = s2.green ? 0.26 : 0.42, R = 2.4;
            for (let u = -R; u <= R; u += sp) for (let v = -R; v <= R; v += sp) { if (Math.abs(u) < 0.6 && Math.abs(v) < 0.6) continue; if (u * u + v * v > R * R) continue; const jx = (rhRand(u * 31 + v * 7 + i) - 0.5) * sp * 0.4, x = x0 + u + jx, y = y0 + v;
              items.push({ d: y, f: () => { ctx.save(); ctx.globalAlpha *= zoomK; rhTree(ctx, P, k, x, y, s2.green ? 0.2 : 0.14, s2.green ? '#2f7a32' : '#6f9a4a', s2.green && rhRand(u + v * 3) < 0.4, 0); ctx.restore(); } }); } }
          if (i === sites.length - 1 && lived > 0) for (let q = 0; q < 9; q++) { const bx = x0 - 0.38 + (q % 3) * 0.28, by = y0 - 0.38 + Math.floor(q / 3) * 0.28, hh = (0.25 + rhRand(q + 5) * 0.25) * ease((lived * 1.4 - q * 0.04) / 0.8);
            items.push({ d: by + 0.1, f: () => rhBox(ctx, P, bx, by, bx + 0.18, by + 0.18, hh, { top: '#ffffff', side: '#b9c0cc', front: '#e2e6ee', fh: 0.06, win: (f, cc) => rhRand(q * 19 + f * 3 + cc) < lived ? '#ffd27a' : 'rgba(70,95,130,0.5)' }) }); }
        });
        if (lived > 0) { ctx.fillStyle = `rgba(30,38,80,${0.3 * lived})`; ctx.fillRect(0, 0, W, H); }
        items.sort((m, n) => n.d - m.d).forEach((it) => it.f());
        // pins over the sites
        sites.forEach((s2, i) => { const pk = ease((t - s2.at + 0.3) / 0.5); if (pk <= 0) return; const [px, py] = P(X(s2.lon), Y(s2.lat), 0), r = W * 0.03, bob = Math.sin(t * 3 + i) * W * 0.005;
          ctx.save(); ctx.globalAlpha *= pk; ctx.fillStyle = B.accent; ctx.beginPath(); ctx.arc(px, py - r * 2.6 + bob - (1 - pk) * H * 0.05, r, Math.PI, 0); ctx.lineTo(px, py); ctx.closePath(); ctx.fill();
          ctx.fillStyle = '#fff'; ctx.beginPath(); ctx.arc(px, py - r * 2.6 + bob - (1 - pk) * H * 0.05, r * 0.4, 0, Math.PI * 2); ctx.fill(); ctx.restore(); });
        // city names while the view is wide (never overlapping)
        const cityA = clamp((0.06 - c.k) / 0.025, 0, 1);
        if (cityA > 0) { const placed = [], bh = W * 0.034 * 1.7;
          cities.forEach((cy) => { let [sx, sy] = P(X(cy.lon), Y(cy.lat), 0); if (sy < H * 0.13 || sy > H * 0.6 || sx < W * 0.08 || sx > W * 0.92) return;
            if (placed.some((r) => Math.abs(r[0] - sx) < W * 0.26 && Math.abs(r[1] - sy) < bh)) return; placed.push([sx, sy]); pill(ctx, W, B, cy.name, sx, sy, W * 0.034, { alpha: a * mapK * cityA }); }); }
        ctx.restore();
        // the value card of the site in view
        const cur = rhLast(sites, t + 0.0);
        if (cur) { const i = sites.indexOf(cur), nx = sites[i + 1], ck = ease((t - cur.at) / 0.5) * (nx ? 1 - ease((t - nx.at + 0.5) / 0.4) : 1);
          if (ck > 0) { const x = W * 0.05, w = W * 0.9, y = H * 0.66 + (1 - ck) * H * 0.04, h = H * 0.2; ctx.save(); ctx.globalAlpha *= ck; rhCard(ctx, x, y, w, h, W * 0.04);
            pill(ctx, W, B, cur.name, x + w * 0.96, y + h * 0.16, W * 0.05, { align: 'right', alpha: a * ck });
            const fk = ease((t - (cur.from_at || 99)) / 0.4), tk = ease((t - (cur.to_at || 99)) / 0.4), fx = x + w * 0.78, tx = x + w * 0.24;
            ctx.direction = 'rtl'; ctx.textAlign = 'center';
            const rowY = y + h * 0.68; ctx.font = font(440, W * 0.06, B.font); const fw = Math.min(ctx.measureText(cur.from_label || '').width, w * 0.4);
            ctx.font = font(440, W * 0.062, B.font); const pw = Math.min(ctx.measureText(cur.to_label || '').width, w * 0.42) + W * 0.062 * 1.1;
            if (fk > 0) { ctx.save(); ctx.globalAlpha *= fk; ctx.fillStyle = '#6b7385'; ctx.font = font(440, W * 0.036, B.font); ctx.fillText(pr.from_head || 'נכנסו עם', fx, y + h * 0.45);
              ctx.fillStyle = B.navy; ctx.font = font(440, W * 0.06, B.font); ctx.fillText(fitStr(ctx, cur.from_label, w * 0.4), fx, rowY + W * 0.021); ctx.restore(); }
            if (tk > 0) { ctx.save(); ctx.globalAlpha *= tk; ctx.strokeStyle = B.accent; ctx.lineWidth = W * 0.01; ctx.lineCap = 'round'; ctx.lineJoin = 'round';
              const ax0 = fx - fw / 2 - W * 0.03, ax1 = tx + pw / 2 + W * 0.03, axe = ax0 + (ax1 - ax0) * tk;
              ctx.beginPath(); ctx.moveTo(ax0, rowY); ctx.lineTo(axe, rowY); ctx.moveTo(axe + W * 0.025, rowY - W * 0.025); ctx.lineTo(axe, rowY); ctx.lineTo(axe + W * 0.025, rowY + W * 0.025); ctx.stroke();
              ctx.fillStyle = '#6b7385'; ctx.font = font(440, W * 0.036, B.font); ctx.fillText(pr.to_head || 'שווי היום', tx, y + h * 0.45); ctx.restore();
              pill(ctx, W, B, cur.to_label, tx, rowY, W * 0.062, { accent: true, alpha: a * ck * tk, maxW: w * 0.42 }); }
            ctx.restore(); } }
      }
      if (mapK < 1) {   // the year counter: 2026 flips back to 2021
        ctx.save(); ctx.globalAlpha *= 1 - mapK; const ya = pr.years_at == null ? 0.8 : pr.years_at, y1 = pr.year_now || 2026, steps = 5, n = clamp((t - ya) / 1.8, 0, 1) * steps, idx = Math.floor(n + 1e-6), fr = n - idx;
          const cx = W * 0.5, cy = H * 0.42, w = W * 0.66, h = W * 0.42;
          for (let q = 0; q < 6; q++) { const yr = y1 - q, xx = W * (0.14 + q * 0.144), on = q <= idx; ctx.fillStyle = on ? B.accent : '#d8d2c4'; ctx.beginPath(); ctx.arc(xx, cy + h * 0.78, W * 0.014, 0, Math.PI * 2); ctx.fill(); }
          ctx.strokeStyle = '#d8d2c4'; ctx.lineWidth = W * 0.004; ctx.beginPath(); ctx.moveTo(W * 0.14, cy + h * 0.78); ctx.lineTo(W * 0.86, cy + h * 0.78); ctx.stroke();
          rhCard(ctx, cx - w / 2, cy - h / 2, w, h, W * 0.03, '#1f2747');
          ctx.fillStyle = '#ffffff'; ctx.font = font(700, h * 0.62, B.font); ctx.textAlign = 'center'; ctx.fillText(String(y1 - Math.min(idx, steps)), cx, cy + h * 0.22);
          if (idx < steps && fr > 0 && t >= ya) { ctx.save(); ctx.beginPath(); ctx.rect(cx - w / 2, cy - h / 2, w, h / 2); ctx.clip(); ctx.translate(cx, cy); ctx.scale(1, 1 - fr); ctx.fillStyle = '#2b3560'; ctx.fillRect(-w / 2, -h / 2, w, h / 2);
            ctx.fillStyle = '#ffffff'; ctx.font = font(700, h * 0.62, B.font); ctx.fillText(String(y1 - idx), 0, h * 0.22); ctx.restore(); }
          ctx.fillStyle = 'rgba(0,0,0,0.35)'; ctx.fillRect(cx - w / 2, cy - W * 0.002, w, W * 0.004);
        ctx.restore();
        const bk = ease((t - ya - 1.8) / 0.35) * (1 - mapK); if (bk > 0) pill(ctx, W, B, pr.back_text || 'חמש שנים אחורה', W / 2, H * 0.655, W * 0.06, { alpha: a * bk });
        if (t >= ya) pill(ctx, W, B, pr.years_text || '', W / 2, H * 0.735, W * 0.058, { accent: true, alpha: a * (1 - mapK) * ease((t - ya) / 0.3) });
      }
      const lk = ease((t - (pr.lived_at || 99)) / 0.4);
      pill(ctx, W, B, lk > 0 ? pr.lived_text : pr.title, W / 2, H * 0.075, W * 0.056, { accent: lk > 0, alpha: a * (lk > 0 ? lk : 1) });
      ctx.restore();
    },
    // ===== Rova HaYam VSL (2026-12-17, 16:9; do not reuse in other videos). 3D camera in every scene. =====
    // vslcliche: tired grey ad cards float in 3D, the camera dollies through them; a 'קלישאה?' stamp lands; on 'אבל' they tumble away and one clean card flies in.
    // props {cards[], stamp_at, stamp_text, fall_at, clean_at, clean_text}
    vslcliche(ctx, g, p, W, H, B) {
      const pr = g.props || {}, t = p.inT, sa = pr.stamp_at ?? 1.5, fa = pr.fall_at ?? 2.75, ca = pr.clean_at ?? 3.1;
      vslBg(ctx, W, H, t); vConfetti(ctx, W, H, t, 26, 11, { far: true, alpha: 0.5 });
      const push = ease((t - fa) / 1.8), cam = vKey([[0, { x: -260, y: -60, z: -200 }], [fa, { x: 60, y: -20, z: 120 }], [fa + 2.2, { x: 0, y: 0, z: 420 }], [9, { x: 20, y: 0, z: 520 }]], t);
      const P = vLook(W, H, { x: cam.x, y: cam.y, z: cam.z, tx: 0 + 120 * (1 - push), ty: 0, tz: 1600, roll: 0.03 * Math.sin(t * 0.8) });
      const words = pr.cards || ['הזדמנות!', 'מחיר מיוחד!', 'רק עכשיו!', 'אל תפספסו!', 'הזדמנות של פעם בחיים!', 'מחיר מיוחד!', 'רק השבוע!', 'הזדמנות!'];
      const pos = [[0, 20, 1400], [-560, -230, 1750], [560, -170, 1900], [-620, 260, 2100], [640, 300, 2300], [-120, -420, 2500], [180, 430, 2700], [-900, 20, 2900]];
      const cards = pos.map(([x, y, z], i) => {
        const dt = t - fa - i * 0.06, fall = dt > 0 ? dt : 0, wob = Math.sin(t * 1.3 + i * 1.7) * 0.12;
        return { i, x: x + fall * (i % 2 ? 120 : -120), y: y + 900 * fall * fall, z, rx: wob * 0.5 + fall * 2.2, ry: wob + (i % 2 ? 1 : -1) * fall * 1.4, rz: Math.sin(t * 0.9 + i) * 0.05 + fall * (i % 2 ? 0.9 : -0.9), d: P(x, y, z)[3] };
      }).sort((a, b) => b.d - a.d);
      for (const c of cards) {
        if (c.y > 2600) continue;
        const fl = 0.55 + 0.45 * (Math.sin(t * 11 + c.i * 2.3) > 0.75 ? 0.25 : 1), stamp = c.i === 0 ? ease((t - sa) / 0.35) : 0;
        vCard(ctx, P, c.x, c.y, c.z, 640, 220, c.rx, c.ry, c.rz, (cx, w, h, back) => {
          cx.fillStyle = back ? '#3a4052' : '#4b5266'; roundRect(cx, 0, 0, w, h, h * 0.14); cx.fill(); cx.strokeStyle = 'rgba(255,255,255,0.22)'; cx.lineWidth = 5; cx.stroke(); if (back) return;
          cx.globalAlpha *= fl; cx.fillStyle = '#d5d9e2'; cx.font = font(700, h * 0.36, B.font); cx.direction = 'rtl'; cx.textAlign = 'center'; fitStr(cx, words[c.i % words.length], w * 0.86); cx.fillText(words[c.i % words.length], w / 2, h * 0.63); cx.globalAlpha /= fl;
          if (stamp > 0) { cx.save(); cx.translate(w * 0.62, h * 0.5); cx.rotate(-0.16); const sc = 1 + 1.6 * (1 - stamp); cx.scale(sc, sc); cx.globalAlpha *= stamp;
            const sw = w * 0.62, sh = h * 0.62; cx.fillStyle = '#fff4f1'; roundRect(cx, -sw / 2, -sh / 2, sw, sh, sh * 0.18); cx.fill(); cx.strokeStyle = '#d0392b'; cx.lineWidth = h * 0.05; cx.stroke();
            cx.fillStyle = '#d0392b'; cx.font = font(800, sh * 0.5, B.font); cx.direction = 'rtl'; cx.textAlign = 'center'; fitStr(cx, pr.stamp_text || 'קלישאה?', sw * 0.86); cx.fillText(pr.stamp_text || 'קלישאה?', 0, sh * 0.18); cx.restore(); }
        }, 4);
      }
      // the clean card: flies in from deep space and settles in front of the camera
      const ck = ease((t - ca) / 0.9);
      if (ck > 0) {
        const d = vSlerp(5200, 1250, ck), wob = (1 - ck) * 0.6 + Math.sin(t * 1.2) * 0.04;
        const Pc = vLook(W, H, { x: 0, y: 0, z: 0, tx: 0, ty: 0, tz: 1000 });
        ctx.save(); ctx.globalAlpha = ease((t - ca) / 0.3);
        vCard(ctx, Pc, 0, -10 + 30 * (1 - ck), d, 1300, 250, 0.08 * (1 - ck), wob, -0.04 * (1 - ck), (cx, w, h) => vPlate(cx, B, w, h, pr.clean_text || 'אנחנו אומרים את זה רק כי זה נכון', { size: 0.4, base: 0.63 }), 6, { blur: 62, dy: 15, r: 0.28 });
        ctx.restore();
        vSpark(ctx, W * 0.5 + 640 * 1250 / d * 1.0, H * 0.5 - 120, H * 0.03, ease((t - ca - 0.7) / 0.3) * (0.6 + 0.4 * Math.sin(t * 7)), t);
      }
      vConfetti(ctx, W, H, t, 10, 77, { near: true, alpha: 0.85 });
    },

    // vslfinale (s02 v2, 'ובפרט ברובע הים בחדרה... פיינל סייל... במחירי 2026, רגע לפני קפיצת המחירים'): one continuous 3D camera travels across five stations:
    // A a pin drops on a coast tile ('רובע הים · חדרה'), B a lit FINAL SALE marquee swings in, C flip tiles 2026 with the last one starting to turn to 7,
    // D two doors open on gold light and a plate flies out, E a low step with a 'מחירי 2026' tag, then a tall 2027 step springs up with a jump arrow.
    // props {place, sale, sale_sub, year_text, deal_text, tag_text, jump_text, at {b, c, d, deal, e, jump}, marks}
    vslfinale(ctx, g, p, W, H, B) {
      const pr = g.props || {}, t = p.inT, A = Object.assign({ b: 2.5, c: 5.2, d: 7.4, deal: 8.6, e: 11.1, jump: 13.5 }, pr.at || {});
      const SX = [0, 2300, 4600, 6900, 9200], st = (i) => SX[i];
      vslBg(ctx, W, H, t); vConfetti(ctx, W, H, t, 30, 31, { far: true, alpha: 0.5 });
      const ck = (i, tt, dx, dy, dz) => [tt, { x: st(i) + dx, y: dy, z: dz, tx: st(i), ty: 20 }];
      const cm = vKey([ck(0, 0, -420, -620, -700), ck(0, A.b - 0.15, -120, -420, -260), ck(1, A.b + 0.75, 240, -160, -420), ck(1, A.c - 0.15, 120, -100, -260),
        ck(2, A.c + 0.7, -240, -200, -460), ck(2, A.d - 0.15, -100, -140, -300), ck(3, A.d + 0.7, 220, -120, -380), ck(3, A.e - 0.15, 60, -80, -160),
        ck(4, A.e + 0.7, -260, -200, -420), ck(4, A.jump, -140, -160, -340), ck(4, A.jump + 1.4, 120, -260, -460), ck(4, 16, 180, -280, -500)], t);
      const P = vLook(W, H, { x: cm.x, y: cm.y, z: cm.z, tx: cm.tx, ty: cm.ty, tz: 1400, roll: 0.02 * Math.sin(t * 0.7) });
      const vis = (a, b) => ease((t - a) / 0.45) * (1 - ease((t - b) / 0.35));   // a station's text: in at a, out at b
      const shd = { blur: 46, dy: 12, r: 0.28 };
      // A: the coast tile lies flat, sea on the left; a gold pin drops and bounces; the place plate rises
      { const x0 = st(0), gy = 240, z0 = 1400;
        vCard(ctx, P, x0, gy, z0, 1500, 1000, Math.PI / 2, 0, 0, (c, w, h) => {
          const sea = c.createLinearGradient(0, 0, w * 0.42, 0); sea.addColorStop(0, '#163e68'); sea.addColorStop(1, '#2f9aa8'); c.fillStyle = sea; c.fillRect(0, 0, w * 0.42, h);
          c.fillStyle = '#e8d6a6'; c.fillRect(w * 0.42, 0, w * 0.08, h); c.fillStyle = '#cfcab6'; c.fillRect(w * 0.5, 0, w * 0.5, h);
          c.strokeStyle = 'rgba(255,255,255,0.55)'; c.lineWidth = 5; for (let q = 0; q < 6; q++) { const x = w * (0.08 + q * 0.06) + ((t * 18) % (w * 0.06)); c.beginPath(); for (let y = 0; y <= h; y += 20) c.lineTo(x + 10 * Math.sin(y * 0.02 + q + t), y); c.stroke(); }
          c.fillStyle = '#9fa3b4'; for (let q = 0; q < 14; q++) { const bx = w * (0.56 + (q % 4) * 0.1), by = h * (0.08 + Math.floor(q / 4) * 0.24); c.fillRect(bx, by, w * 0.07, h * 0.15); }
          c.fillStyle = 'rgba(227,163,59,0.35)'; roundRect(c, w * 0.5, h * 0.3, w * 0.2, h * 0.4, 18); c.fill(); c.strokeStyle = '#E3A33B'; c.lineWidth = 8; c.setLineDash([24, 14]); c.stroke(); c.setLineDash([]);
        }, 8);
        const dk = ease(t / 0.9), bounce = Math.abs(Math.sin(clamp((t - 0.9) * 6, 0, Math.PI))) * 30 * (1 - clamp(t - 0.9, 0, 1)), py = gy - 30 - 700 * (1 - dk) - bounce, pz = z0, px = x0 + 150;
        const [bx, by, sc] = P(px, py, pz), r = 70 * sc;
        if (t < A.c) { ctx.save(); ctx.globalAlpha = 1 - ease((t - A.b - 0.6) / 0.5); ctx.fillStyle = vGold(ctx, bx - r, by - 3 * r, bx + r, by); ctx.beginPath(); ctx.arc(bx, by - 2.1 * r, r, Math.PI * 0.82, Math.PI * 0.18); ctx.lineTo(bx, by); ctx.closePath(); ctx.fill();
          ctx.fillStyle = '#222944'; ctx.beginPath(); ctx.arc(bx, by - 2.1 * r, r * 0.42, 0, Math.PI * 2); ctx.fill(); ctx.restore();
          const ring = clamp((t - 0.9) / 1.2, 0, 1); if (ring > 0 && ring < 1) { const [rx2, ry2, s2] = P(px, gy, pz); ctx.strokeStyle = `rgba(227,163,59,${(1 - ring).toFixed(3)})`; ctx.lineWidth = 6 * s2; ctx.beginPath(); ctx.ellipse(rx2, ry2, 300 * ring * s2, 90 * ring * s2, 0, 0, Math.PI * 2); ctx.stroke(); } }
        const a = vis(0.25, A.b - 0.15); if (a > 0) { ctx.save(); ctx.globalAlpha = a; vCard(ctx, P, x0 + 80, -330 + 60 * (1 - a), z0 + 100, 1000, 190, 0.04 * Math.sin(t), 0.12 * Math.sin(t * 0.6) - 0.15, 0, (c, w, h) => vPlate(c, B, w, h, pr.place || 'רובע הים · חדרה', { size: 0.5 }), 6, shd); ctx.restore(); } }
      // B: FINAL SALE marquee with running bulbs
      { const k = ease((t - A.b + 0.2) / 0.9), a = vis(A.b, A.c - 0.15);
        if (a > 0) { ctx.save(); ctx.globalAlpha = a; vCard(ctx, P, st(1) + 120, -20, 1400, 1400, 520, 0.05 * Math.sin(t * 0.9), (1 - k) * 1.3 + 0.07 * Math.sin(t * 0.7), 0, (c, w, h) => {
            c.fillStyle = '#1c2240'; roundRect(c, 0, 0, w, h, 60); c.fill(); c.lineWidth = 14; c.strokeStyle = vGold(c, 0, 0, w, h); c.stroke();
            const n = 34; for (let q = 0; q < n; q++) { const u = q / n, per = 2 * (w + h) - 160, d = u * per; let bx, by; if (d < w - 80) { bx = 40 + d; by = 34; } else if (d < w - 80 + h - 80) { bx = w - 34; by = 40 + d - (w - 80); } else if (d < 2 * (w - 80) + h - 80) { bx = w - 40 - (d - (w - 80) - (h - 80)); by = h - 34; } else { bx = 34; by = h - 40 - (d - 2 * (w - 80) - (h - 80)); }
              const on = ((q + Math.floor(t * 8)) % 3) === 0; c.fillStyle = on ? '#fff3c8' : '#8a6a2e'; c.beginPath(); c.arc(bx, by, 12, 0, Math.PI * 2); c.fill(); }
            c.font = font(800, h * 0.34, B.font); c.textAlign = 'center'; c.direction = 'ltr'; c.fillStyle = vGold(c, 0, h * 0.3, 0, h * 0.75); c.fillText(pr.sale || 'FINAL SALE', w / 2, h * 0.6);
            c.font = font(600, h * 0.12, B.font); c.direction = 'rtl'; c.fillStyle = '#ffffff'; c.fillText(pr.sale_sub || 'ברוכים הבאים', w / 2, h * 0.82);
          }, 8, { blur: 60, dy: 14, r: 0.12, color: 'rgba(255,200,100,0.22)' }); ctx.restore();
          for (let q = 0; q < 4; q++) { const [sx, sy, ss] = P(st(1) + (q - 1.5) * 480, -330 + (q % 2) * 580, 1350); vSpark(ctx, sx, sy, 60 * ss, a * (0.5 + 0.5 * Math.sin(t * 5 + q * 1.7)), t + q); } }
        if (t > A.b && t < A.b + 4.6) { vBurst(ctx, W, H, t - A.b - 0.5, 50, 41, -W * 0.02, H * 0.7, -Math.PI / 4, 0.9, 1.6); vBurst(ctx, W, H, t - A.b - 0.5, 50, 43, W * 1.02, H * 0.7, -Math.PI * 3 / 4, 0.9, 1.6); } }
      // C: flip tiles 2 0 2 6, the last one starting to turn to 7; plate under them
      { const a = vis(A.c, A.d - 0.1);
        if (a > 0) { ctx.save(); ctx.globalAlpha = a; const yr = String(pr.year_text || '2026'), x0 = st(2), z0 = 1400, tw = 260, th = 360;
          for (let q = 0; q < 4; q++) { const x = x0 + 120 + (q - 1.5) * (tw + 40), drop = ease((t - A.c - q * 0.12) / 0.6), y = -120 - 500 * (1 - drop);
            vBox(ctx, P, x - tw / 2, y - th / 2, z0, x + tw / 2, y + th / 2, z0 + 120, { front: '#1c2240', side: '#12172b', top: '#2a3158' });
            const flip = q === 3 ? clamp((t - A.c - 0.9) / 1.4, 0, 1) * 0.55 + 0.04 * Math.sin(t * 6) * (t > A.c + 0.9 ? 1 : 0) : 0;
            const digit = (c, w, h, d) => { c.fillStyle = '#1c2240'; roundRect(c, 0, 0, w, h, 24); c.fill(); c.lineWidth = 6; c.strokeStyle = vGold(c, 0, 0, w, h); c.stroke(); c.font = font(800, h * 0.7, B.font); c.textAlign = 'center'; c.direction = 'ltr'; c.fillStyle = vGold(c, 0, h * 0.2, 0, h * 0.9); c.fillText(d, w / 2, h * 0.75); };
            vCard(ctx, P, x, y, z0 - 2, tw, th, 0, 0, 0, (c, w, h) => digit(c, w, h, q === 3 ? '7' : yr[q]), 2);
            if (q === 3) vCard(ctx, P, x, y - th / 2 * (1 - Math.cos(flip * Math.PI)) * 0 , z0 - 4, tw, th, -flip * Math.PI / 2 * 0.9, 0, 0, (c, w, h) => digit(c, w, h, yr[3]), 4);
            else vCard(ctx, P, x, y, z0 - 4, tw, th, 0, 0, 0, (c, w, h) => digit(c, w, h, yr[q]), 2); }
          vCard(ctx, P, x0 + 120, 280, z0 - 60, 1250, 180, 0.03 * Math.sin(t), 0.1 * Math.sin(t * 0.6), 0, (c, w, h) => vPlate(c, B, w, h, pr.year_label || 'רגע לפני שהשנה נגמרת', { size: 0.48 }), 6, shd);
          ctx.restore(); } }
      // D: two doors swing open on gold light; the deal plate flies out through them
      { const a = vis(A.d, A.e - 0.1);
        if (a > 0) { ctx.save(); ctx.globalAlpha = a; const x0 = st(3), z0 = 1500, dw = 380, dh = 760, op = ease((t - A.d - 0.4) / 1.1);
          const [gx, gy, gs] = P(x0, -60, z0 + 40), gl = ctx.createRadialGradient(gx, gy, 0, gx, gy, 700 * gs); gl.addColorStop(0, `rgba(255,226,150,${(0.95 * op).toFixed(3)})`); gl.addColorStop(1, 'rgba(255,200,100,0)');
          ctx.fillStyle = gl; ctx.fillRect(0, 0, W, H);
          vBox(ctx, P, x0 - dw - 60, -60 - dh / 2 - 60, z0, x0 + dw + 60, -60 - dh / 2, z0 + 60, { front: '#E3A33B', side: '#b8731a', top: '#fbe3a4' });
          vBox(ctx, P, x0 - dw - 60, -60 - dh / 2, z0, x0 - dw, -60 + dh / 2, z0 + 60, { front: '#E3A33B', side: '#b8731a', top: '#fbe3a4' });
          vBox(ctx, P, x0 + dw, -60 - dh / 2, z0, x0 + dw + 60, -60 + dh / 2, z0 + 60, { front: '#E3A33B', side: '#b8731a', top: '#fbe3a4' });
          const door = (c, w, h) => { c.fillStyle = '#1c2240'; c.fillRect(0, 0, w, h); c.strokeStyle = '#3b4470'; c.lineWidth = 10; c.strokeRect(30, 30, w - 60, h * 0.42); c.strokeRect(30, h * 0.5, w - 60, h * 0.45); };
          for (const sgn of [-1, 1]) { const ang = sgn * op * 1.25, hx = x0 + sgn * dw, cxp = hx - sgn * Math.cos(ang) * dw / 2, czp = z0 + Math.sin(Math.abs(ang)) * dw / 2 * -1;
            vCard(ctx, P, cxp, -60, czp, dw, dh, 0, ang, 0, door, 4); }
          const fk = ease((t - A.deal) / 0.9); if (fk > 0) vCard(ctx, P, x0 + 60, 40 + 40 * (1 - fk), z0 + 300 - 520 * fk, 1250, 190, 0.05 * Math.sin(t), 0.08 * Math.sin(t * 0.8), 0, (c, w, h) => vPlate(c, B, w, h, pr.deal_text || 'אחת העסקאות הטובות של השנה', { size: 0.44 }), 6, shd);
          ctx.restore(); } }
      // E: a low step with the 2026 tag; then a tall 2027 step springs up and a gold arrow jumps between them
      { const a = vis(A.e, 99);
        if (a > 0) { ctx.save(); ctx.globalAlpha = a; const x0 = st(4), z0 = 1500, base = 300, gk = ease((t - A.jump) / 0.7), hLow = 220, hHigh = 220 + 400 * gk;
          vBox(ctx, P, x0 - 640, base - hLow, z0, x0 - 140, base, z0 + 400, { front: '#2a3158', side: '#1c2240', top: '#3b4470' });
          if (gk > 0) { vBox(ctx, P, x0 + 140, base - hHigh, z0, x0 + 640, base, z0 + 400, { front: '#E3A33B', side: '#b8731a', top: '#fbe3a4' });
            vCard(ctx, P, x0 + 390, base - hHigh / 2, z0 - 2, 460, 200, 0, 0, 0, (c, w, h) => { c.font = font(800, h * 0.6, B.font); c.textAlign = 'center'; c.direction = 'ltr'; c.fillStyle = '#222944'; c.fillText('2027', w / 2, h * 0.72); }, 2); }
          const tk = ease((t - A.e - 0.2) / 0.6), sw = 0.18 * Math.sin(t * 2.2) * Math.exp(-(t - A.e) * 0.4);
          vCard(ctx, P, x0 - 390, base - hLow - 200 - 300 * (1 - tk), z0 - 40, 600, 190, 0, 0.1 * Math.sin(t * 0.7), sw, (c, w, h) => { c.fillStyle = vGold(c, 0, 0, w, h); roundRect(c, 0, 0, w, h, h * 0.3); c.fill(); c.fillStyle = '#222944'; c.beginPath(); c.arc(h * 0.35, h / 2, h * 0.1, 0, Math.PI * 2); c.fill();
            c.font = font(800, h * 0.42, B.font); c.direction = 'rtl'; c.textAlign = 'center'; fitStr(c, pr.tag_text || 'מחירי 2026', w * 0.7); c.fillText(pr.tag_text || 'מחירי 2026', w * 0.56, h * 0.64); }, 4, { blur: 40, dy: 12, r: 0.3 });
          if (gk > 0) { const ak = ease((t - A.jump - 0.2) / 0.8), pts = []; for (let q = 0; q <= 30 * ak; q++) { const u = q / 30, ax = x0 - 200, ay = base - hLow - 330, ex = x0 + 330, ey = base - hHigh - 70, mx = x0 + 40, my = Math.min(ay, ey) - 420;
              const X = (1 - u) * (1 - u) * ax + 2 * u * (1 - u) * mx + u * u * ex, Y = (1 - u) * (1 - u) * ay + 2 * u * (1 - u) * my + u * u * ey; pts.push(P(X, Y, z0 - 80)); }
            if (pts.length > 1) { ctx.strokeStyle = vGold(ctx, pts[0][0], pts[0][1], pts[pts.length - 1][0], pts[pts.length - 1][1]); ctx.lineWidth = 22 * pts[0][2]; ctx.lineCap = 'round'; ctx.beginPath(); pts.forEach((q, i) => i ? ctx.lineTo(q[0], q[1]) : ctx.moveTo(q[0], q[1])); ctx.stroke();
              const e = pts[pts.length - 1], d = pts[pts.length - 2], an = Math.atan2(e[1] - d[1], e[0] - d[0]), L = 60 * e[2]; ctx.fillStyle = '#fbe3a4'; ctx.beginPath(); ctx.moveTo(e[0] + Math.cos(an) * L, e[1] + Math.sin(an) * L); ctx.lineTo(e[0] + Math.cos(an + 2.4) * L, e[1] + Math.sin(an + 2.4) * L); ctx.lineTo(e[0] + Math.cos(an - 2.4) * L, e[1] + Math.sin(an - 2.4) * L); ctx.closePath(); ctx.fill(); }
            const jk = ease((t - A.jump - 0.3) / 0.5); if (jk > 0) { ctx.save(); ctx.globalAlpha *= jk; vCard(ctx, P, x0, 500 + 50 * (1 - jk), z0 - 100, 1100, 180, 0.04 * Math.sin(t), -0.08, 0, (c, w, h) => vPlate(c, B, w, h, pr.jump_text || 'רגע לפני קפיצת המחירים', { size: 0.46, gold: false, fill: '#E3A33B', color: '#222944' }), 6, shd); ctx.restore(); } }
          ctx.restore(); } }
      vConfetti(ctx, W, H, t, 10, 33, { near: true, alpha: 0.85 });
    },

    // ---- Final Sale · Rova HaYam, lead-page video (2026-12-20, production fs-leads, 9:16; do not reuse in other videos) ----
    // flstock (s01 'דמיינו שיש לכם מידע קונקרטי על מניה שהולכת לקפוץ בסוף שנה. הייתם קונים? כנראה שכן.'): a glass trading screen stands on a dark
    // floor; a stock line draws itself, a '31.12' card flips in at 'בסוף שנה', the line jumps at 'לקפוץ'; a green 'קנייה' button rises at 'הייתם קונים'
    // and is pressed at 'כנראה שכן' (check + sparks). The video title sits on a pill from frame 0.
    // props {title, buy_text, date_text, at {jump, date, buy, yes}}
    flstock(ctx, g, p, W, H, B) {
      const pr = g.props || {}, t = p.inT, A = Object.assign({ jump: 3.08, date: 3.6, buy: 4.56, yes: 5.76 }, pr.at || {});
      flBg(ctx, W, H, t);
      const cm = vKey([[0, { x: -420, y: -260, z: -700 }], [A.jump, { x: -160, y: -200, z: -420 }], [A.buy, { x: 120, y: -120, z: -360 }], [8, { x: 260, y: -60, z: -300 }]], t);
      const P = vLook(W, H, { x: cm.x, y: cm.y, z: cm.z, tx: 0, ty: 180, tz: 2000, roll: 0.012 * Math.sin(t * 0.6) });
      flFloor(ctx, P, t, 620);
      // the trading screen
      const prog = clamp(t / (A.jump - 0.05), 0, 1) * 0.7 + ease((t - A.jump) / 0.6) * 0.3, jk = ease((t - A.jump) / 0.6);
      vSlab(ctx, P, 0, 60, 2000, 1000, 680, 0, -0.16, 0, 40, '#141a30', (c, w, h) => flChart(c, w, h, t, prog, jk), 6, { blur: 60, dy: 20, r: 0.08, color: 'rgba(43,179,163,0.25)' }, 20);
      vBox(ctx, P, -40, 400, 2010, 40, 620, 2060, { front: '#2a3158', side: '#1c2240', top: '#3b4470' });
      // the '31.12' card flips in next to the end of the line
      const dk = ease((t - A.date) / 0.5); if (dk > 0) vSlab(ctx, P, 300, 230, 1900, 280, 180, 0, (1 - dk) * 1.5 - 0.2, 0, 26, '#8a5512', (c, w, h) => vPlate(c, B, w, h, pr.date_text || '31.12', { size: 0.56 }), 3, { blur: 30, dy: 10, r: 0.28 }, 40);
      // the buy button rises; pressed at 'כנראה שכן'
      const bk = ease((t - A.buy) / 0.6), pk = ease((t - A.yes) / 0.25), bh = 150 - 70 * pk;
      if (bk > 0) { ctx.save(); ctx.globalAlpha = bk; const y1 = 600 + 260 * (1 - bk);
        vBox(ctx, P, -300, y1 - bh, 1700, 300, y1, 1900, { front: pk > 0.5 ? '#1f8f83' : '#2BB3A3', side: '#17796e', top: '#5fd6c8' });
        vCard(ctx, P, 0, y1 - bh / 2, 1699, 600, bh, 0, 0, 0, (c, w, h) => { c.font = font(800, Math.min(h * 0.62, 96), B.font); c.direction = 'rtl'; c.textAlign = 'center'; c.fillStyle = '#ffffff'; c.fillText(pr.buy_text || 'קנייה', w / 2, h * 0.5 + Math.min(h * 0.62, 96) * 0.36); }, 2);
        ctx.restore();
        if (pk > 0) { const [cx, cy, s] = P(0, y1 - bh - 170, 1800), r = 80 * s * ease((t - A.yes) / 0.4);
          ctx.fillStyle = '#ffffff'; ctx.beginPath(); ctx.arc(cx, cy, r, 0, Math.PI * 2); ctx.fill(); ctx.strokeStyle = '#2BB3A3'; ctx.lineWidth = r * 0.22; ctx.lineCap = 'round';
          ctx.beginPath(); ctx.moveTo(cx - r * 0.45, cy); ctx.lineTo(cx - r * 0.1, cy + r * 0.35); ctx.lineTo(cx + r * 0.5, cy - r * 0.35); ctx.stroke();
          vBurst(ctx, W, H, t - A.yes, 46, 61, cx, cy, -Math.PI / 2, 2.4, 0.9); } }
      pill(ctx, W, B, pr.title || 'פיינל סייל · צמרות רובע הים', W * 0.5, H * 0.27, W * 0.062, { accent: true, alpha: 1 - ease(p.outT / 0.3) });
    },

    // flswap (s02 'אז זה בדיוק מה שקורה בפיינל סייל של פרוייקט צמרות רובע הים.'): the same screen tips over and becomes the Hadera coast map (3D ground,
    // sea, beach, streets, labels); a pin drops on Rova HaYam, a thick 'פיינל סייל' ribbon unrolls over it at 'בפיינל סייל', the place pill at 'של פרוייקט'.
    // props {sale, place, at {pin, sale, place}}
    flswap(ctx, g, p, W, H, B) {
      const pr = g.props || {}, t = p.inT, A = Object.assign({ pin: 1.0, sale: 1.68, place: 2.4 }, pr.at || {});
      flBg(ctx, W, H, t);
      const tip = ease(t / 0.75), cm = vKey([[0, { x: 260, y: -60, z: -300, ty: 180 }], [1.1, { x: 0, y: -1500, z: 200, ty: 420 }], [5, { x: -260, y: -1700, z: 420, ty: 420 }]], t);
      const P = vLook(W, H, { x: cm.x, y: cm.y, z: cm.z, tx: 60, ty: cm.ty, tz: 2000, roll: 0.01 * Math.sin(t * 0.7) });
      flFloor(ctx, P, t, 620, 1 - tip);
      const glow = ease((t - A.pin) / 0.6);
      if (tip < 0.98) {
        flMap(ctx, P, 420, t, B, { skipCenter: true, alpha: clamp((tip - 0.965) / 0.03, 0, 1), glow });
        const cy = 60 + 360 * tip, w = 1000 + 700 * tip, h = 680 + 520 * tip, cv = flMapCanvas(-850, 1400, B);
        vCard(ctx, P, 0, cy, 2000, w, h, tip * Math.PI / 2, -0.16 * (1 - tip), 0, (c, cw, ch) => {
          c.save(); c.globalAlpha = 1 - tip; flChart(c, cw, ch, 9, 1, 1); c.restore();
          if (tip > 0) { c.save(); c.globalAlpha = tip; c.drawImage(cv, 0, 0, cw, ch); c.restore(); }
        }, 8);
      } else flMap(ctx, P, 420, t, B, { glow });
      const zx = FL_ZONE[0] + FL_ZONE[2] / 2, zz = FL_ZONE[1] + FL_ZONE[3] / 2;
      const dk = ease((t - A.pin) / 0.5), bounce = Math.abs(Math.sin(clamp((t - A.pin - 0.5) * 6, 0, Math.PI))) * 30 * (1 - clamp(t - A.pin - 0.5, 0, 1));
      if (t > A.pin) flPin(ctx, P, zx, 420 - 10 - 900 * (1 - dk) - bounce, zz, 1);
      // the ribbon: a thick 3D band unrolling from its centre
      const rk = ease((t - A.sale) / 0.8); if (rk > 0) { const RW = 1250, vw = Math.max(20, RW * rk);
        vSlab(ctx, P, 60, -120, 1700, vw, 260, 0.04 * Math.sin(t), 0.06 * Math.sin(t * 0.7), -0.04, 34, '#8a5512', (c, cw, ch) => { c.translate(-(RW - cw) / 2, 0); flRibbon(c, B, RW, ch, pr.sale || 'פיינל סייל', 1, t); }, 8, { blur: 50, dy: 18, r: 0.1, color: 'rgba(0,0,0,0.4)' }, 40); }
      const ak = ease((t - A.place) / 0.5); if (ak > 0) pill(ctx, W, B, pr.place || 'צמרות רובע הים · חדרה', W * 0.5, H * 0.8 + (1 - ak) * W * 0.04, W * 0.066, { alpha: ak * (1 - ease(p.outT / 0.3)) });
      vConfetti(ctx, W, H, t - A.sale, rk > 0 ? 12 : 0, 71, { near: true, alpha: 0.8 * rk });
      if (pr.burst) { const bt = t - A.sale - 0.2; [[0, H * 0.45, -0.35], [W, H * 0.45, Math.PI + 0.35], [0, H, -Math.PI / 3], [W, H, -Math.PI * 2 / 3], [W * 0.5, H * 1.02, -Math.PI / 2]].forEach(([x, y, d], q) => vBurst(ctx, W, H, bt - q * 0.08, 26, 41 + q * 13, x, y, d, 0.9, 1.25)); }
    },

    // flplan (s03 'יש מידע קונקרטי על הפקדת התוכנית לאישור, ועל הגדלת הזכויות המשמעותית בתכנית החדשה,'): closer over the coast map; a blueprint roll
    // unrolls flat on the map over the zone, a 3D stamp presses 'הופקדה' onto it at 'הפקדת התוכנית'; at 'ועל' it rolls back up and lifts away, and the
    // zone's buildings grow floor by floor at 'הגדלת הזכויות'. props {plan, rights, at {plan, stamp, away, grow}}
    flplan(ctx, g, p, W, H, B) {
      const pr = g.props || {}, t = p.inT, A = Object.assign({ plan: 1.0, stamp: 1.6, away: 3.0, grow: 3.24 }, pr.at || {});
      flBg(ctx, W, H, t);
      const cm = vKey([[0, { x: -260, y: -1700, z: 420, tx: 60, ty: 420 }], [A.plan + 0.4, { x: -200, y: -1250, z: 760, tx: 200, ty: 400 }], [A.grow + 1.2, { x: 420, y: -900, z: 900, tx: 220, ty: 300 }], [7, { x: 560, y: -880, z: 980, tx: 220, ty: 300 }]], t);
      const P = vLook(W, H, { x: cm.x, y: cm.y, z: cm.z, tx: cm.tx, ty: cm.ty, tz: 2000, roll: 0.01 * Math.sin(t * 0.7) });
      const built = t > A.away + 0.2;
      flMap(ctx, P, 420, t + 4.5, B, { glow: 1, nobuild: built });
      if (built) flZone(ctx, P, 420, 2000, t, clamp((t - A.grow) / 1.6, 0, 1));
      // the blueprint: unrolls from the east edge toward the sea, lying on the map; rolls back up and lifts at 'away'
      const SW = 760, SH = 560, cx = FL_ZONE[0] + FL_ZONE[2] / 2, cz = FL_ZONE[1] + FL_ZONE[3] / 2;
      const uk = ease((t - A.plan) / 0.7) * (1 - ease((t - A.away) / 0.45)), lift = ease((t - A.away - 0.35) / 0.6), sk = ease((t - A.stamp) / 0.25);
      if (t > A.plan && lift < 1) {
        const vw = Math.max(1, SW * uk), x1 = cx + SW / 2, ly = 412 - 900 * lift;
        ctx.save(); ctx.globalAlpha = 1 - lift;
        if (uk > 0.01) vCard(ctx, P, x1 - vw / 2, ly, cz, vw, SH, Math.PI / 2, 0, 0, (c, cw, ch) => { c.translate(-(SW - cw), 0); flBlueprint(c, B, SW, ch, 1, t, sk, true); }, 6);
        flRoll(ctx, P, x1 - vw, ly - 26, cz - SH / 2, cz + SH / 2, 26, [62, 120, 190]);
        ctx.restore(); }
      // the stamp: a handle that comes down onto the sheet and goes back up
      const st = t - A.stamp + 0.35; if (st > 0 && st < 1.3 && lift <= 0) { const dn = st < 0.35 ? ease(st / 0.35) : 1 - ease((st - 0.55) / 0.6), sx = cx + SW * 0.22, sz = cz + SH * 0.22, by = 405 - 520 * (1 - dn);
        vBox(ctx, P, sx - 70, by - 40, sz - 70, sx + 70, by, sz + 70, { front: '#b8731a', side: '#8a5512', top: '#E3A33B' });
        vBox(ctx, P, sx - 18, by - 200, sz - 18, sx + 18, by - 40, sz + 18, { front: '#3b2a1a', side: '#2a1e12', top: '#4a3522' });
        vBox(ctx, P, sx - 45, by - 250, sz - 45, sx + 45, by - 200, sz + 45, { front: '#3b2a1a', side: '#2a1e12', top: '#5a4230' }); }
      const pk = ease((t - A.plan - 0.3) / 0.4) * (1 - ease((t - A.grow - 0.45) / 0.3)); if (pk > 0) { ctx.save(); ctx.globalAlpha = pk; pill(ctx, W, B, pr.plan || 'הפקדת התוכנית לאישור', W * 0.5, H * 0.72, W * 0.062); ctx.restore(); }
      const rk = ease((t - A.grow) / 0.4); if (rk > 0) { ctx.save(); ctx.globalAlpha = rk * (1 - ease(p.outT / 0.3)); pill(ctx, W, B, pr.rights || 'הגדלת הזכויות', W * 0.5, H * 0.82, W * 0.07, { accent: true }); ctx.restore(); }
    },

    // fljump (s04 'ובסוף השנה הזאת המחירים הולכים לקפוץ בעשרות אלפי שקלים.'): the camera pulls back over the map with the grown zone at dusk; a thick
    // price tag swings in at 'המחירים', jumps up at 'לקפוץ' leaving a gold trail, and the amount pill lands at 'בעשרות אלפי שקלים'.
    // props {tag, amount, at {tag, jump, amount}}
    fljump(ctx, g, p, W, H, B) {
      const pr = g.props || {}, t = p.inT, A = Object.assign({ tag: 1.36, jump: 2.2, amount: 2.6 }, pr.at || {});
      flBg(ctx, W, H, t, 0.5 + 0.5 * ease(t / 3));
      const cm = vKey([[0, { x: 560, y: -880, z: 980, ty: 300 }], [2.0, { x: 300, y: -1500, z: 300, ty: 250 }], [6, { x: 120, y: -1650, z: 160, ty: 220 }]], t);
      const P = vLook(W, H, { x: cm.x, y: cm.y, z: cm.z, tx: 220, ty: cm.ty, tz: 2000, roll: 0.01 * Math.sin(t * 0.7) });
      flMap(ctx, P, 420, t + 11, B, { glow: 1, nobuild: true, dusk: 0.5 });
      flZone(ctx, P, 420, 2000, t + 11, 1);
      const tk = ease((t - A.tag) / 0.6), jk = ease((t - A.jump) / 0.5), sw = 0.25 * Math.sin(t * 3) * Math.exp(-Math.max(0, t - A.tag) * 0.8);
      const ty = -150 - 380 * jk - 500 * (1 - tk);
      if (tk > 0) {
        if (jk > 0) { const [ax, ay, as] = P(220, -150, 1900), [bx, by] = P(220, ty + 120, 1900); ctx.strokeStyle = vGold(ctx, ax, ay, bx, by); ctx.globalAlpha = 0.85; ctx.lineWidth = 34 * as; ctx.lineCap = 'round';
          ctx.beginPath(); ctx.moveTo(ax, ay + 60 * as); ctx.lineTo(bx, by); ctx.stroke(); ctx.globalAlpha = 1;
          for (let q = 0; q < 5; q++) vSpark(ctx, ax + (q - 2) * 40 * as, ay + (40 + q * 30) * as, 40 * as, (1 - jk * 0.6) * (0.5 + 0.5 * Math.sin(t * 6 + q)), t + q); }
        vSlab(ctx, P, 220, ty, 1900, 560, 260, 0, 0.12 * Math.sin(t * 0.8), sw, 36, '#8a5512', (c, cw, ch) => { c.fillStyle = vGold(c, 0, 0, cw, ch); roundRect(c, 0, 0, cw, ch, ch * 0.24); c.fill();
          c.fillStyle = '#222944'; c.beginPath(); c.arc(ch * 0.3, ch / 2, ch * 0.1, 0, Math.PI * 2); c.fill();
          c.font = font(800, ch * 0.34, B.font); c.direction = 'rtl'; c.textAlign = 'center'; const s = pr.tag || 'המחירים'; fitStr(c, s, cw * 0.7); c.fillText(s, cw * 0.56, ch * 0.44);
          c.font = font(800, ch * 0.3, B.font); c.fillText(jk > 0.5 ? '▲' : '', cw * 0.56, ch * 0.82); }, 4, { blur: 40, dy: 14, r: 0.24 }, 50); }
      const ak = ease((t - A.amount) / 0.45); if (ak > 0) { ctx.save(); ctx.globalAlpha = ak * (1 - ease(p.outT / 0.3)); pill(ctx, W, B, pr.amount || 'בעשרות אלפי ₪', W * 0.5, H * 0.8 + (1 - ak) * W * 0.04, W * 0.075, { accent: true }); ctx.restore(); }
    },

    // flfolder (s05 'ריכזנו לכם את כל המידע שאתם צריכים, כדי שתוכלו לבחון אם ההשקעה מתאימה לכם.'): an open dossier lies on a desk; four cards fly in
    // one by one ('התוכנית', 'הזכויות', 'המחירים', 'לוח הזמנים'), the cover closes with the project name, and the question plate lands at 'לבחון'.
    // props {cards [4], cover, ask, at {cards: [..], close, ask}}
    flfolder(ctx, g, p, W, H, B) {
      const pr = g.props || {}, t = p.inT, A = Object.assign({ cards: [0.3, 0.75, 1.2, 1.65], close: 2.5, ask: 3.2 }, pr.at || {}), cards = pr.cards || ['התוכנית', 'הזכויות', 'המחירים', 'לוח הזמנים'];
      const bg = ctx.createLinearGradient(0, 0, 0, H); bg.addColorStop(0, '#2b2320'); bg.addColorStop(1, '#4a3a2e'); ctx.fillStyle = bg; ctx.fillRect(0, 0, W, H);
      const cm = vKey([[0, { x: -300, y: -1500, z: 500 }], [A.close, { x: -80, y: -1550, z: 700 }], [6, { x: 200, y: -1450, z: 820 }]], t);
      const P = vLook(W, H, { x: cm.x, y: cm.y, z: cm.z, tx: 0, ty: 300, tz: 2050, roll: 0.01 * Math.sin(t * 0.6) });
      vCard(ctx, P, 0, 330, 2050, 2600, 1900, Math.PI / 2, 0, 0, (c, cw, ch) => { c.fillStyle = '#6b513c'; c.fillRect(0, 0, cw, ch); c.strokeStyle = 'rgba(40,26,16,0.25)'; c.lineWidth = 4;
        for (let q = 0; q < 26; q++) { c.beginPath(); for (let x = 0; x <= cw; x += 40) c.lineTo(x, q * ch / 26 + 10 * Math.sin(x * 0.004 + q * 1.3)); c.stroke(); } }, 6);
      // the folder: back cover flat, pages, front cover rotates over at 'close'
      const fx = 0, fz = 2050, fw = 820, fh = 1080, ck = ease((t - A.close) / 0.8);
      vCard(ctx, P, fx, 322, fz, fw, fh, Math.PI / 2, 0, 0, (c, cw, ch) => { c.fillStyle = '#1c2240'; roundRect(c, 0, 0, cw, ch, 26); c.fill(); }, 2, { blur: 40, dy: 0, r: 0.05 });
      cards.map((txt, i) => [txt, i]).reverse().forEach(([txt, i]) => { const k = ease((t - A.cards[i]) / 0.55); if (k <= 0) return; const sx = i % 2 ? 1 : -1;
        vSlab(ctx, P, fx + sx * 1100 * (1 - k) + (i - 1.5) * 8, 318 - i * 4 - 500 * (1 - k) * (1 - k), fz - 330 + i * 220 + 200 * (1 - k), 700, 230, Math.PI / 2 - (1 - k) * 0.9, 0, (1 - k) * sx * 0.6 + (i - 1.5) * 0.02, -14, '#c9c2b2',
          (c, cw, ch) => { c.translate(0, ch); c.scale(1, -1); c.fillStyle = '#f3eee3'; roundRect(c, 0, 0, cw, ch, 20); c.fill(); c.fillStyle = '#E3A33B'; c.fillRect(cw - 26, 0, 26, ch);
            c.font = font(800, ch * 0.36, B.font); c.direction = 'rtl'; c.textAlign = 'right'; c.fillStyle = '#222944'; c.fillText(txt, cw - 60, ch * 0.62);
            c.fillStyle = '#c9c2b2'; for (let q = 0; q < 2; q++) c.fillRect(40, ch * (0.3 + q * 0.3), cw * 0.3, 12); }, 3); });
      {   // the front cover hinges on the far edge: open it lies flat beyond the folder (inside up), closing it swings over the cards
        const rx = -Math.PI / 2 + 0.06 + (Math.PI - 0.06) * ck, hy = 316, hz = fz + fh / 2, ccy = hy - fh / 2 * Math.cos(rx), ccz = hz - fh / 2 * Math.sin(rx);
        vCard(ctx, P, fx, ccy, ccz, fw, fh, rx, 0, 0, (c, cw, ch, back) => {
          if (!back) { c.fillStyle = '#e9e3d4'; roundRect(c, 0, 0, cw, ch, 26); c.fill(); return; } c.translate(0, ch); c.scale(1, -1);
          c.fillStyle = '#26305a'; roundRect(c, 0, 0, cw, ch, 26); c.fill(); c.lineWidth = 10; c.strokeStyle = vGold(c, 0, 0, cw, ch); c.stroke();
          const s = pr.cover || 'צמרות רובע הים'; c.font = font(800, cw * 0.1, B.font); c.direction = 'rtl'; c.textAlign = 'center'; fitStr(c, s, cw * 0.8); c.fillStyle = vGold(c, 0, ch * 0.4, 0, ch * 0.6); c.fillText(s, cw / 2, ch * 0.5);
          c.font = font(500, cw * 0.05, B.font); c.fillStyle = '#ffffff'; c.fillText(pr.cover_sub || 'כל המידע', cw / 2, ch * 0.6); }, 4); }
      const ak = ease((t - A.ask) / 0.45); if (ak > 0) { ctx.save(); ctx.globalAlpha = ak * (1 - ease(p.outT / 0.3)); pill(ctx, W, B, pr.ask || 'האם ההשקעה מתאימה לכם?', W * 0.5, H * 0.84 + (1 - ak) * W * 0.04, W * 0.066, { accent: true }); ctx.restore(); }
    },

    // flcta (s06 'לחצו כאן למטה כדי לנצל את ההזדמנות.'): the spoken words rise word by word on two lines; a big gold arrow bounces down toward the
    // ad's button below the video, on soft light rays. props {lines [2], at [line1, line2]}
    flcta(ctx, g, p, W, H, B) {
      const pr = g.props || {}, t = p.inT, lines = pr.lines || ['לחצו כאן למטה', 'כדי לנצל את ההזדמנות'], at = pr.at || [0, 1.28];
      flBg(ctx, W, H, t);
      ctx.save(); ctx.translate(W / 2, H * 0.36); for (let q = 0; q < 14; q++) { ctx.rotate(Math.PI / 7); ctx.fillStyle = `rgba(227,163,59,${0.05 + 0.03 * Math.sin(t * 2 + q)})`; ctx.beginPath(); ctx.moveTo(0, 0); ctx.lineTo(-W * 0.12, -H); ctx.lineTo(W * 0.12, -H); ctx.closePath(); ctx.fill(); } ctx.restore();
      vConfetti(ctx, W, H, t, 18, 91, { far: true, alpha: 0.5 });
      lines.forEach((ln, li) => { const words = ln.split(' '), y = H * (0.3 + li * 0.11), size = W * (li ? 0.07 : 0.095);
        ctx.save(); ctx.font = font(800, size, B.font); ctx.direction = 'rtl'; fitStr(ctx, ln, W * 0.86); const px = +/(\d+)px/.exec(ctx.font)[1], tw = ctx.measureText(ln).width, padX = px * 0.6, bh = px * 1.55;
        const lk = ease((t - at[li]) / 0.3); if (lk <= 0) { ctx.restore(); return; }
        ctx.globalAlpha = lk; ctx.fillStyle = li ? 'rgba(28,32,52,0.94)' : B.accent; roundRect(ctx, W / 2 - tw / 2 - padX, y - bh / 2, tw + padX * 2, bh, bh / 2); ctx.fill();
        let x = W / 2 + tw / 2; const sp = ctx.measureText(' ').width; ctx.textAlign = 'right';
        words.forEach((wd, wi) => { const wk = ease((t - at[li] - wi * 0.16) / 0.25), ww = ctx.measureText(wd).width; ctx.globalAlpha = lk * wk; ctx.fillStyle = li ? '#ffffff' : B.charcoal; ctx.fillText(wd, x, y + px * 0.36 + (1 - wk) * px * 0.4); x -= ww + sp; });
        ctx.restore(); });
      // the arrow: a thick 3D-looking gold chevron that bounces down
      const ak = ease((t - 0.3) / 0.4), by = H * 0.66 + Math.abs(Math.sin(t * 4.2)) * H * 0.05, s = W * 0.2;
      if (ak > 0) { ctx.save(); ctx.globalAlpha = ak; ctx.translate(W / 2, by);
        ctx.fillStyle = '#9b6416'; flArrow(ctx, s, s * 0.06); ctx.fillStyle = vGold(ctx, -s, -s, s, s); flArrow(ctx, s, 0); ctx.restore(); }
    },

    // flend (s07 'המחירים עולים משמעותית בראשון לראשון 27', then ~5 s with the logo): a split-flap board over the Hadera coast at sunset (sea, gold beach,
    // the new neighbourhood with lit towers on the shoreline) reads 31.12.26; at 'בראשון לראשון' the day and month flap to 01.01 (real split-flap leaves:
    // the old top half falls, the new bottom half lands), at '27' the year flaps with fireworks; a price bar climbs. props.cta [2 lines] adds a call to act
    // at cta_at (webinar). props {line, from [d, m, y], to [d, m, y], at {day, year}, cta, cta_at}
    flend(ctx, g, p, W, H, B) {
      const pr = g.props || {}, t = p.inT, A = Object.assign({ day: 1.92, year: 3.12 }, pr.at || {}), fr = pr.from || ['31', '12', '26'], to = pr.to || ['01', '01', '27'];
      const sk = ctx.createLinearGradient(0, 0, 0, H * 0.62); sk.addColorStop(0, '#16204a'); sk.addColorStop(0.55, '#4a3f78'); sk.addColorStop(0.85, '#c8735a'); sk.addColorStop(1, '#f0a85a'); ctx.fillStyle = sk; ctx.fillRect(0, 0, W, H);
      for (let q = 0; q < 40; q++) { const x = rhRand(q * 3.1) * W, y = rhRand(q * 7.7) * H * 0.3; ctx.fillStyle = `rgba(255,255,255,${0.2 + 0.3 * Math.sin(t * 2 + q)})`; ctx.fillRect(x, y, 3, 3); }
      const cm = vKey([[0, { x: -200, y: -520, z: -1000 }], [A.year + 0.6, { x: 0, y: -460, z: -760 }], [12, { x: 80, y: -420, z: -640 }]], t);
      const P = vLook(W, H, { x: cm.x, y: cm.y, z: cm.z, tx: 0, ty: 60, tz: 2000, roll: 0.008 * Math.sin(t * 0.6) });
      // the coast: sea to the west, a curving gold beach, the neighbourhood (zone glowing) on the shore
      vCard.q = 0.3; vCard(ctx, P, 0, 700, 2900, 5200, 4800, Math.PI / 2, 0, 0, (c, cw, ch) => {
        const sh = (y) => cw * 0.36 + 60 * Math.sin(y * 0.003) + 30 * Math.sin(y * 0.009 + 1);
        c.fillStyle = '#3a3f5c'; c.fillRect(0, 0, cw, ch);
        c.fillStyle = 'rgba(80,88,120,1)'; for (let gx = 0; gx < cw; gx += 260) c.fillRect(gx, 0, 16, ch); for (let gy = 0; gy < ch; gy += 300) c.fillRect(0, gy, cw, 16);
        c.fillStyle = 'rgba(255,214,140,0.85)'; for (let q = 0; q < 220; q++) { const x = cw * (0.45 + rhRand(q) * 0.55), y = ch * rhRand(q + 40); c.fillRect(x, y, 12, 12); }
        const sea = c.createLinearGradient(0, 0, cw * 0.4, 0); sea.addColorStop(0, '#1b5c86'); sea.addColorStop(1, '#3fa8bf');
        c.beginPath(); c.moveTo(0, 0); for (let y = 0; y <= ch; y += 40) c.lineTo(sh(y), y); c.lineTo(0, ch); c.closePath(); c.fillStyle = sea; c.fill();
        c.strokeStyle = 'rgba(255,220,170,0.5)'; c.lineWidth = 8; for (let q = 0; q < 5; q++) { c.beginPath(); for (let y = 0; y <= ch; y += 40) c.lineTo(sh(y) - 50 - q * 120 + 14 * Math.sin(t * 1.4 + q + y * 0.01), y); c.stroke(); }
        c.beginPath(); for (let y = 0; y <= ch; y += 40) c.lineTo(sh(y), y); for (let y = ch; y >= 0; y -= 40) c.lineTo(sh(y) + 170, y); c.closePath(); c.fillStyle = '#efcf86'; c.fill();
        c.fillStyle = `rgba(227,163,59,${0.35 + 0.15 * Math.sin(t * 3)})`; c.fillRect(cw * 0.52, ch * 0.4, cw * 0.17, ch * 0.16); c.setLineDash([30, 20]); c.lineWidth = 12; c.strokeStyle = '#E3A33B'; c.strokeRect(cw * 0.52, ch * 0.4, cw * 0.17, ch * 0.16); c.setLineDash([]);
      }, 8); vCard.q = 0;
      // the zone's towers on the shore, warm windows
      const tw = []; for (let q = 0; q < 6; q++) tw.push({ x: 120 + (q % 3) * 230, z: 2400 + Math.floor(q / 3) * 300, hh: 360 + rhRand(q + 3) * 300 });
      tw.sort((a, b) => b.z - a.z).forEach(({ x, z, hh }) => { vBox(ctx, P, x, 700 - hh, z, x + 150, 700, z + 150, { front: '#eae4d4', side: '#b9b2a0', top: '#ffffff' });
        for (let r = 0; r < Math.floor(hh / 60); r++) { const a = P(x + 20, 700 - 40 - r * 60, z - 1), b = P(x + 130, 700 - 40 - r * 60, z - 1); ctx.strokeStyle = 'rgba(240,168,90,0.9)'; ctx.lineWidth = Math.max(1, 18 * a[2]); ctx.beginPath(); ctx.moveTo(a[0], a[1]); ctx.lineTo(b[0], b[1]); ctx.stroke(); } });
      // fireworks over the sea at the year flip
      for (let f = 0; f < 6; f++) { const ft = t - A.year - [0, 0.45, 0.9, 3.5, 3.95, 4.4][f]; if (ft < 0 || ft > 2.6) continue; const [fx, fy] = P(-700 + (f % 3) * 420 + (f > 2 ? 200 : 0), -900 + (f % 2) * 160, 2900), R = H * 0.13 * ease(ft / 1.2), al = clamp((2.6 - ft) / 1.2, 0, 1);
        for (let q = 0; q < 28; q++) { const an = q / 28 * Math.PI * 2, x = fx + Math.cos(an) * R, y = fy + Math.sin(an) * R + ft * ft * H * 0.02; ctx.fillStyle = VSL_CONF[(q + f) % 5]; ctx.globalAlpha = al; ctx.beginPath(); ctx.arc(x, y, W * 0.007, 0, Math.PI * 2); ctx.fill(); } ctx.globalAlpha = 1; }
      // the split-flap board: each pair is a top half and a bottom half; a flip drops the old top over the new top, then lands the new bottom
      const FW = 300, FH = 330, half = (c, cw, ch, s, top) => { c.save(); c.beginPath(); c.rect(0, 0, cw, ch); c.clip(); c.fillStyle = '#141a30'; roundRect(c, 0, top ? 0 : -ch, cw, ch * 2, 18); c.fill(); c.font = font(800, ch * 2 * 0.66, B.font); c.direction = 'ltr'; c.textAlign = 'center'; c.fillStyle = '#ffffff';
        c.fillText(s, cw / 2, (top ? 0 : -ch) + ch * 2 * 0.73); c.restore(); c.fillStyle = 'rgba(0,0,0,0.55)'; c.fillRect(0, top ? ch - 3 : 0, cw, 3); };
      vBox(ctx, P, -560, -330, 2060, 560, 170, 2140, { front: '#222944', side: '#161b31', top: '#2f3866' });
      const groups = [[-380, 0, A.day], [0, 1, A.day + 0.15], [380, 2, A.year]], hy = -80;
      groups.forEach(([gx, i, at]) => { const k = clamp((t - at) / 0.5, 0, 1), done = k >= 1, a = fr[i], b = to[i];
        vCard(ctx, P, gx, hy - FH / 4, 2058, FW, FH / 2, 0, 0, 0, (c, cw, ch) => half(c, cw, ch, k > 0 ? b : a, true), 1);
        vCard(ctx, P, gx, hy + FH / 4, 2058, FW, FH / 2, 0, 0, 0, (c, cw, ch) => half(c, cw, ch, done ? b : a, false), 1);
        if (k > 0 && !done) { const u = k * k * (3 - 2 * k);
          if (u < 0.5) { const an = u * 2 * (Math.PI / 2); vCard(ctx, P, gx, hy - FH / 4 * Math.cos(an), 2056 - FH / 4 * Math.sin(an), FW, FH / 2, an, 0, 0, (c, cw, ch) => { half(c, cw, ch, a, true); c.fillStyle = `rgba(255,255,255,${0.15 * u})`; c.fillRect(0, 0, cw, ch); }, 1); }
          else { const an = -(1 - (u - 0.5) * 2) * (Math.PI / 2); vCard(ctx, P, gx, hy + FH / 4 * Math.cos(an), 2056 + FH / 4 * Math.sin(an), FW, FH / 2, an, 0, 0, (c, cw, ch) => { half(c, cw, ch, b, false); c.fillStyle = `rgba(0,0,0,${0.3 * (1 - u)})`; c.fillRect(0, 0, cw, ch); }, 1); } }
        if (i < 2) { const [dx, dy, ds] = P(gx + 190, 40, 2056); ctx.fillStyle = '#E3A33B'; ctx.beginPath(); ctx.arc(dx, dy, 14 * ds, 0, Math.PI * 2); ctx.fill(); } });
      const yk = ease((t - A.year) / 0.5); for (let q = 0; q < 4; q++) { const [sx, sy, ss] = P(-520 + q * 346, -330, 2050); vSpark(ctx, sx, sy, 50 * ss, yk * (0.5 + 0.5 * Math.sin(t * 5 + q)), t + q); }
      const pk = ease((t - A.year - 0.2) / 1.0); if (pk > 0) { const hgt = 120 + 360 * pk; vBox(ctx, P, 640, 170 - hgt, 2080, 780, 170, 2160, { front: '#E3A33B', side: '#b8731a', top: '#fbe3a4' });
        const [ax, ay, as] = P(710, 170 - hgt - 90, 2080); ctx.fillStyle = '#fbe3a4'; ctx.beginPath(); ctx.moveTo(ax, ay - 70 * as); ctx.lineTo(ax + 70 * as, ay + 20 * as); ctx.lineTo(ax - 70 * as, ay + 20 * as); ctx.closePath(); ctx.fill(); }
      pill(ctx, W, B, pr.line || 'המחירים עולים משמעותית', W * 0.5, H * 0.24, W * 0.07, { accent: true, alpha: ease(t / 0.4) });
      if (pr.cta) { const ck = ease((t - (pr.cta_at == null ? 4.4 : pr.cta_at)) / 0.45); if (ck > 0) {
        pill(ctx, W, B, pr.cta[0], W * 0.5, H * 0.66 + (1 - ck) * W * 0.05, W * 0.08, { accent: true, alpha: ck });
        if (pr.cta[1]) pill(ctx, W, B, pr.cta[1], W * 0.5, H * 0.735 + (1 - ck) * W * 0.05, W * 0.056, { alpha: ck });
        const by = H * 0.79 + Math.abs(Math.sin(t * 4.2)) * H * 0.02, s = W * 0.06; ctx.save(); ctx.globalAlpha = ck; ctx.translate(W * 0.5, by); ctx.fillStyle = '#9b6416'; flArrow(ctx, s, s * 0.06); ctx.fillStyle = vGold(ctx, -s, -s, s, s); flArrow(ctx, s, 0); ctx.restore(); } }
    },

    // ---- Final Sale webinar invite (2026-12-20, production fs-webinar, 9:16; do not reuse in other videos) ----
    // fwlive (s05 'אנחנו עולים לשידור פיינל סייל מיוחד כדי לתת לכם את כל המידע...'): a 3D broadcast studio: the red 'שידור חי' light switches on at
    // 'עולים', the studio screen shows the 'שידור פיינל סייל מיוחד' strip at 'פיינל סייל', four cards fly out of the screen at 'כל המידע' and settle
    // below it, the question pill lands at 'לבחון'. props {live, title, cards [4], ask, at {live, title, cards [..], ask}}
    fwlive(ctx, g, p, W, H, B) {
      const pr = g.props || {}, t = p.inT, A = Object.assign({ live: 0.4, title: 1.12, cards: [3.6, 3.95, 4.3, 4.65], ask: 5.84 }, pr.at || {}), cards = pr.cards || ['התוכנית', 'הזכויות', 'המחירים', 'לוח הזמנים'];
      flBg(ctx, W, H, t);
      const cm = vKey([[0, { x: -900, y: -300, z: -1100 }], [A.title + 0.6, { x: -360, y: -220, z: -800 }], [A.cards[0], { x: -160, y: -160, z: -760 }], [9, { x: 200, y: -120, z: -620 }]], t);
      const P = vLook(W, H, { x: cm.x, y: cm.y, z: cm.z, tx: 0, ty: 160, tz: 2000, roll: 0.008 * Math.sin(t * 0.6) });
      flFloor(ctx, P, t, 700);
      // light cones from the ceiling
      for (let q = 0; q < 3; q++) { const [lx, ly] = P(-700 + q * 700, -900, 2300), [bx, by, bs] = P(-700 + q * 700, 700, 2100); ctx.fillStyle = `rgba(255,230,180,${0.05 + 0.02 * Math.sin(t * 2 + q)})`;
        ctx.beginPath(); ctx.moveTo(lx - 20, ly); ctx.lineTo(lx + 20, ly); ctx.lineTo(bx + 380 * bs, by); ctx.lineTo(bx - 380 * bs, by); ctx.closePath(); ctx.fill(); }
      // the studio screen on a stand
      vBox(ctx, P, -40, 260, 2040, 40, 700, 2090, { front: '#2a3158', side: '#1c2240', top: '#3b4470' });
      const tk = ease((t - A.title) / 0.5);
      vSlab(ctx, P, 0, -40, 2020, 1100, 620, 0, 0, 0, 50, '#141a30', (c, w, h) => {
        const gg = c.createLinearGradient(0, 0, w, h); gg.addColorStop(0, '#1d2a55'); gg.addColorStop(1, '#0f1530'); c.fillStyle = gg; roundRect(c, 0, 0, w, h, 24); c.fill();
        c.lineWidth = 8; c.strokeStyle = 'rgba(227,163,59,0.8)'; c.stroke();
        c.strokeStyle = 'rgba(43,179,163,0.35)'; c.lineWidth = 4; for (let q = 0; q < 5; q++) { c.beginPath(); for (let x = 0; x <= w; x += 20) c.lineTo(x, h * (0.25 + q * 0.12) + 18 * Math.sin(x * 0.012 + t * 2 + q)); c.stroke(); }
        if (tk > 0) { const bw = w * 0.9 * tk; c.fillStyle = vGold(c, 0, h * 0.4, 0, h * 0.6); roundRect(c, (w - bw) / 2, h * 0.38, bw, h * 0.24, 20); c.fill();
          c.save(); c.globalAlpha = clamp((tk - 0.5) * 2, 0, 1); c.font = font(800, h * 0.16, B.font); c.direction = 'ltr'; c.textAlign = 'center'; const s = pr.title || 'FINAL SALE'; fitStr(c, s, w * 0.82); c.fillStyle = '#1C1C1A'; c.fillText(s, w / 2, h * 0.565);
          c.font = font(700, h * 0.075, B.font); c.direction = 'rtl'; c.fillStyle = '#ffffff'; c.fillText(pr.sub || 'שידור מיוחד', w / 2, h * 0.75); c.restore(); }
      }, 6, { blur: 70, dy: 0, r: 0.06, color: 'rgba(43,179,163,0.22)' }, 0);

      // the on-air light above the screen's left corner
      const lk = ease((t - A.live) / 0.25), blink = lk * (0.75 + 0.25 * Math.sin(t * 7));
      vCard(ctx, P, -330, -480, 2010, 420, 140, 0, 0, 0, (c, w, h) => { c.fillStyle = '#2a1416'; roundRect(c, 0, 0, w, h, h / 2); c.fill();
        c.fillStyle = `rgba(230,40,40,${0.25 + 0.75 * blink})`; roundRect(c, 6, 6, w - 12, h - 12, h / 2 - 6); c.fill();
        c.fillStyle = '#ffffff'; c.beginPath(); c.arc(w - h * 0.5, h / 2, h * 0.16, 0, Math.PI * 2); c.fill();
        c.font = font(800, h * 0.5, B.font); c.direction = 'rtl'; c.textAlign = 'center'; c.fillStyle = lk > 0.3 ? '#ffffff' : 'rgba(255,255,255,0.3)'; c.fillText(pr.live || 'שידור חי', w * 0.44, h * 0.68); }, 2,
        lk > 0 ? { blur: 50, dy: 0, r: 0.5, color: `rgba(255,40,40,${0.6 * blink})` } : null);
      // a studio camera in the foreground, its tally light goes red with the on-air light
      vBox(ctx, P, 560, 420, 1300, 600, 700, 1340, { front: '#3b4470', side: '#2a3158', top: '#4a5585' });
      vBox(ctx, P, 470, 280, 1240, 690, 420, 1480, { front: '#222944', side: '#1a2038', top: '#3b4470' });
      vBox(ctx, P, 520, 300, 1480, 640, 400, 1560, { front: '#141a30', side: '#1a2038', top: '#2f3866' });
      { const [tx, ty, ts] = P(580, 270, 1300); ctx.fillStyle = `rgba(255,40,40,${0.3 + 0.7 * blink})`; ctx.beginPath(); ctx.arc(tx, ty, 16 * ts, 0, Math.PI * 2); ctx.fill(); }
      // the cards fly out of the screen and settle in a 2×2 grid below it
      cards.forEach((txt, i) => { const k = ease((t - A.cards[i]) / 0.6); if (k <= 0) return; const gx = (i % 2 ? -1 : 1) * 260, gy = 400 + Math.floor(i / 2) * 170;
        vSlab(ctx, P, gx * k, -40 + (gy + 40) * k - Math.sin(k * Math.PI) * 120, 2010 - 260 * k, 480, 140, 0, (1 - k) * 0.8, (1 - k) * 0.4 * (i % 2 ? 1 : -1), 16, '#c9c2b2', (c, w, h) => {
          c.fillStyle = '#f3eee3'; roundRect(c, 0, 0, w, h, 18); c.fill(); c.fillStyle = '#E3A33B'; c.fillRect(w - 22, 0, 22, h);
          c.font = font(800, h * 0.4, B.font); c.direction = 'rtl'; c.textAlign = 'center'; fitStr(c, txt, w * 0.8); c.fillStyle = '#222944'; c.fillText(txt, w / 2 - 10, h * 0.64); }, 3, { blur: 30, dy: 10, r: 0.2 }, 12); });
      // confetti from every side when FINAL SALE lands
      { const bt = t - A.title - 0.25; [[0, H * 0.45, -0.35], [W, H * 0.45, Math.PI + 0.35], [0, H, -Math.PI / 3], [W, H, -Math.PI * 2 / 3], [W * 0.5, H * 1.02, -Math.PI / 2]].forEach(([x, y, d], q) => vBurst(ctx, W, H, bt - q * 0.08, 26, 31 + q * 17, x, y, d, 0.9, 1.25)); if (bt > 0) vConfetti(ctx, W, H, bt, 22, 57, { alpha: clamp(bt / 0.5, 0, 1) * 0.8 }); }
      const ak = ease((t - A.ask) / 0.45); if (ak > 0) { ctx.save(); ctx.globalAlpha = ak * (1 - ease(p.outT / 0.3)); pill(ctx, W, B, pr.ask || 'האם ההשקעה מתאימה לכם?', W * 0.5, H * 0.86 + (1 - ak) * W * 0.04, W * 0.066, { accent: true }); ctx.restore(); }
    },

    // fwcta (s06 'לחצו כאן למטה כדי להירשם לשידור עכשיו.'): the flcta words and bouncing arrow, plus a blinking red live dot above the words.
    // props {lines [2], at [line1, line2]}
    fwcta(ctx, g, p, W, H, B) {
      const pr = g.props || {};
      TEMPLATES.flcta(ctx, { props: { lines: pr.lines || ['לחצו כאן למטה', 'כדי להירשם לשידור עכשיו'], at: pr.at || [0, 1.2] } }, p, W, H, B);
      const t = p.inT, k = ease(t / 0.3) * (1 - ease(p.outT / 0.3)), bl = 0.55 + 0.45 * Math.sin(t * 7);
      ctx.save(); ctx.globalAlpha = k; ctx.font = font(800, W * 0.05, B.font); ctx.direction = 'rtl'; const s = pr.live || 'שידור חי', tw = ctx.measureText(s).width, bw = tw + W * 0.14, bh = W * 0.09, bx = W / 2 - bw / 2, by = H * 0.19;
      ctx.fillStyle = 'rgba(28,32,52,0.94)'; roundRect(ctx, bx, by, bw, bh, bh / 2); ctx.fill(); ctx.fillStyle = `rgba(235,45,45,${bl})`; ctx.beginPath(); ctx.arc(bx + bw - bh * 0.55, by + bh / 2, bh * 0.2, 0, Math.PI * 2); ctx.fill();
      ctx.fillStyle = '#ffffff'; ctx.textAlign = 'center'; ctx.fillText(s, bx + (bw - bh * 0.6) / 2, by + bh * 0.68); ctx.restore();
    },

    // kitfs: Final Sale, Rova HaYam, built to the style kit (docs/STYLE_KIT.md). One isometric world for the whole video:
    // a stock board (s01) → the Hadera coast and the plot (s02–s04) → info desk / broadcast studio (s05) → wide coast, CTA, date, end card.
    // props {cams[[at,dur,wx,wy,sx,sy,scale]], heads[{at,end,l1,l2}], caps[{a,b,words[{w,s,e}]}], ev{...seconds}, variant 'leads'|'webinar', cta, end_sub, date, marks[]}
    kitfs(ctx, g, p, W, H, B) {
      const pr = g.props || {}, ev = pr.ev || {}, t = g.start + p.inT, s0 = W / 1080, fam = B.font;
      const since = (k) => (ev[k] == null ? -1e9 : t - ev[k]);
      const C = kCam(pr.cams, t); C[4] *= 1 + 0.012 * Math.sin(t * 0.33); C[2] += Math.sin(t * 0.5) * 4;
      const sc = C[4], P = kProj(C, s0);
      ctx.save();
      ctx.fillStyle = KP.bg; ctx.fillRect(0, 0, W, H);
      // ---- ground: fields east of the city, roads, lots ----
      for (let x = 16; x < 46; x += 3) for (let y = -26; y < 58; y += 3) kPoly(ctx, P, [[x, y], [x + 2.7, y], [x + 2.7, y + 2.7], [x, y + 2.7]], ((x + y) / 3) % 2 ? KP.f1 : KP.f2);
      kPoly(ctx, P, [[4, -30], [5, -30], [5, 62], [4, 62]], KP.road);
      kPoly(ctx, P, [[14, -30], [15, -30], [15, 62], [14, 62]], KP.road);
      for (const y of [12, 23]) kPoly(ctx, P, [[4, y], [46, y], [46, y + 1], [4, y + 1]], KP.road);
      kPoly(ctx, P, [[5.4, 1], [13.6, 1], [13.6, 11.6], [5.4, 11.6]], KP.lot);
      kPoly(ctx, P, [[5.4, 24.4], [13.6, 24.4], [13.6, 36], [5.4, 36]], KP.lot);
      const plotOn = kOUT(since('plot') / 0.42);
      kPoly(ctx, P, [[6, 14], [13, 14], [13, 21.4], [6, 21.4]], plotOn > 0 ? KP.lotg : KP.lot);
      // ---- sea: four bands parallel to a curved coast, the two nearest breathe ----
      const coast = (y) => Math.sin(y * 0.21) * 0.8 + Math.sin(y * 0.53 + 1) * 0.3;
      const band = (x0, x1, fill) => { const pts = []; for (let y = -32; y <= 64; y += 1) pts.push([x0(y), y]); for (let y = 64; y >= -32; y -= 1) pts.push([x1(y), y]); kPoly(ctx, P, pts, fill); };
      band((y) => coast(y) + 3.2, (y) => coast(y) + 0.9, KP.dry);
      band((y) => coast(y) + 0.9, (y) => coast(y) + 0.1 * Math.sin(t * 1.1 + y * 0.3), KP.wet);
      band((y) => coast(y) + 0.1 * Math.sin(t * 1.1 + y * 0.3), (y) => coast(y) - 1.2 + 0.18 * Math.sin(t * 1.1 + y * 0.2 + 1), KP.sea[0]);
      band((y) => coast(y) - 1.2 + 0.18 * Math.sin(t * 1.1 + y * 0.2 + 1), (y) => coast(y) - 3.2, KP.sea[1]);
      band((y) => coast(y) - 3.2, (y) => coast(y) - 6.5, KP.sea[2]);
      band((y) => coast(y) - 6.5, () => -60, KP.sea[3]);
      ctx.strokeStyle = 'rgba(255,255,255,.75)'; ctx.lineWidth = 2.2 * s0; ctx.lineCap = 'round';
      for (let i = 0; i < 150; i++) {
        const y = -30 + ((i * 7.31 + t * 0.35) % 92), x = coast(y) - 0.25 - ((i * 3.7) % 5) * 0.55, a = 0.5 + 0.5 * Math.sin(t * 1.3 + i);
        if (a < 0.15) continue; const q1 = P(x, y), q2 = P(x, y + 0.55); ctx.globalAlpha = a * 0.8; ctx.beginPath(); ctx.moveTo(q1[0], q1[1]); ctx.lineTo(q2[0], q2[1]); ctx.stroke();
      }
      ctx.globalAlpha = 1;
      // ---- objects (painter's order by x + y) ----
      const objs = [];
      const add = (k, fn, sh) => objs.push({ k, fn, sh });
      // the Hadera power station and its two chimneys, north of the plot
      add(4 + 3, () => kBlock(ctx, P, 5.6, 2, 4, 3, 0, 1.6, KP.bld, false), () => kShadow(ctx, P, 5.6, 2, 4, 3, 1.6));
      [[6.2, 6.1], [8.2, 6.1]].forEach(([x, y]) => add(x + y + 0.4, () => {
        for (let i = 0; i < 8; i++) kBlock(ctx, P, x, y, 0.7, 0.7, i * 1.6, (i + 1) * 1.6, i % 2 ? KP.nav : KP.bld, false);
      }, () => kShadow(ctx, P, x, y, 0.7, 0.7, 12.8)));
      // the existing city around (static, white)
      const city = [[6, 25.6, 2, 2, 2], [9, 25.6, 2.4, 2, 2], [12, 25.8, 1.4, 2, 1], [6, 28.5, 2, 2.4, 5], [9.4, 28.6, 2, 2, 3], [12, 28.4, 1.4, 2.2, 4], [6, 32.4, 2.2, 2, 2], [9.4, 32.2, 2, 2.4, 3], [11.6, 7.6, 1.8, 2, 3], [11.8, 3, 1.6, 2.4, 2], [16.2, 25, 2, 2, 2], [16.6, 28.8, 2.4, 2, 3], [16.4, 2, 2, 2.4, 2]];
      city.forEach(([x, y, w, d, n]) => add(x + y + (w + d) / 2, () => kBlock(ctx, P, x, y, w, d, 0, n * 0.56, KP.bld, true), () => kShadow(ctx, P, x, y, w, d, n * 0.56)));
      for (let y = -24; y < 58; y += 2.2) add(5.6 + y, () => kTree(ctx, P, 5.6, y, 0.34, s0, sc));
      // s01: a stock board (bars on a slab) in the fields; the last bar jumps
      const bx = 22, by = 4;
      add(bx + by + 3, () => {
        kBlock(ctx, P, bx, by, 6, 4.4, 0, 0.18, ['#F3EEE3', '#E4DDC6', '#C9C2AE'], false);
        const hs = [1.0, 1.5, 1.3, 2.0, 2.4];
        hs.forEach((h, i) => { const u = kOUT((since('bars') - i * 0.18) / 0.42); if (u > 0) kBlock(ctx, P, bx + 0.5 + i * 1.0, by + 1.6, 0.7, 0.7, 0.18, 0.18 + h * u, KP.nav, false); });
        const j = kBACK(since('jump') / 0.42); if (j > 0) kBlock(ctx, P, bx + 5.3 - 0.3, by + 1.6, 0.7, 0.7, 0.18, 0.18 + 5.2 * j, KP.amb, false);
        if (since('coins') > 0) [[bx + 1.2, by + 3.6, 4], [bx + 2.6, by + 3.7, 7], [bx + 4.0, by + 3.8, 11]].forEach(([x, y, n], k) => {
          const m = Math.floor(clamp((since('coins') - k * 0.25) / 0.06, 0, n)); if (m > 0) kCoins(ctx, P, x, y, m, sc, s0);
        });
      }, () => kShadow(ctx, P, bx, by, 6, 4.4, 1.2));
      // s02–s04: the plot, its towers (build floor by floor) and the extra rights (amber floors drop in)
      const towers = [[7, 15], [10, 15], [7, 18.5], [10, 18.5]];
      const litWin = (x, y, i) => { if (ev.s07 == null || t < ev.s07) return; const T = t - ev.s07;
        for (let f = 0; f < 9; f++) for (let w = 0; w < 6; w++) {
          const h = ((i * 97 + f * 31 + w * 17) % 53) / 53, on = T - h * 4.5; if (on <= 0) continue; const fh = 0.56, z0 = f * fh, a = z0 + fh * 0.28, bz = z0 + fh * 0.78, q = w % 3, u0 = (q + 0.25) / 3, u1 = (q + 0.75) / 3;
          ctx.globalAlpha = Math.min(1, on / 0.25) * (0.75 + 0.25 * Math.sin(t * 3 + h * 9));
          if (w < 3) kPoly(ctx, P, [[x + 2 * u0, y + 2, a], [x + 2 * u1, y + 2, a], [x + 2 * u1, y + 2, bz], [x + 2 * u0, y + 2, bz]], '#FFD58A');
          else kPoly(ctx, P, [[x + 2, y + 2 * u0, a], [x + 2, y + 2 * u1, a], [x + 2, y + 2 * u1, bz], [x + 2, y + 2 * u0, bz]], '#F6C876');
        }
        ctx.globalAlpha = 1; };
      towers.forEach(([x, y], i) => add(x + y + 1, () => {
        const t0 = (ev.towers || 1e9) + (i % 2 + Math.floor(i / 2)) * 0.12 + i * 0.02, n = 6, fh = 0.56;
        for (let f = 0; f < n; f++) { const u = kOUT((t - t0 - f * 0.11) / 0.28); if (u <= 0) break; ctx.globalAlpha = u; const z = f * fh + (1 - u) * 0.5; kBlock(ctx, P, x, y, 2, 2, z, z + fh, KP.bld, true, fh); }
        ctx.globalAlpha = 1;
        const rt = Math.max(ev.rights || 1e9, t0 + n * 0.11 + 0.2);
        for (let f = 0; f < 3; f++) { const u = kBACK((t - rt - i * 0.08 - f * 0.09) / 0.36); if (u <= 0) break; const z = (n + f) * fh + (1 - u) * 3.2; kBlock(ctx, P, x, y, 2, 2, z, z + fh, KP.amb, true, fh); }
        litWin(x, y, i);
      }, () => { const u = clamp((t - (ev.towers || 1e9)) / 1.5, 0, 1) + clamp((t - (ev.rights || 1e9)) / 0.6, 0, 1) * 0.5; if (u > 0) kShadow(ctx, P, x, y, 2, 2, 3.4 * u); }));
      // s04: value steps next to the plot; the third fills amber to the next step ("הרווח")
      const vs = [[15.6, 14.2, 1.2], [15.6, 16.6, 2.2], [15.6, 19, 3.6]];
      vs.forEach(([x, y, h], i) => add(x + y + 1, () => {
        const u = kOUT((since('cols') - i * 0.18) / 0.42); if (u <= 0) return;
        if (i < 2) kBlock(ctx, P, x, y, 1.4, 1.4, 0, h * u, KP.nav, false);
        else { kBlock(ctx, P, x, y, 1.4, 1.4, 0, 2.2 * u, KP.nav, false); const v = kOUT(since('jump2') / 0.42); if (v > 0) kBlock(ctx, P, x, y, 1.4, 1.4, 2.2, 2.2 + (h - 2.2 + 1.2) * v, KP.amb, false); }
      }, () => { if (since('cols') > 0) kShadow(ctx, P, x, y, 1.4, 1.4, h * kOUT(since('cols') / 0.42)); }));
      // s05 leads: three documents drop onto the desk next to the plot, each gets a check
      if (ev.docs) {
        const dx = 17.4, dy = 17;
        add(dx + dy + 2, () => {
          kBlock(ctx, P, dx, dy, 5.2, 4.0, 0, 0.5, ['#F3EEE3', '#E4DDC6', '#C9C2AE'], false);
          (ev.docs || []).forEach((td, i) => { const u = kBACK((t - td) / 0.34); if (u <= 0) return; const z = 0.5 + i * 0.16 + (1 - u) * 3.2, x = dx + 0.35 + i * 0.3, y = dy + 0.35 + i * 0.3, w = 4.0, d = 2.9;
            kBlock(ctx, P, x, y, w, d, z, z + 0.12, ['#FFFFFF', '#E9E3CC', '#D8D0B8'], false);
            const o = P(x, y, z + 0.12), ex = P(x + w, y, z + 0.12), ey = P(x, y + d, z + 0.12), cv = kBrochure(i, fam);
            ctx.save(); ctx.transform((ex[0] - o[0]) / cv.width, (ex[1] - o[1]) / cv.width, (ey[0] - o[0]) / cv.height, (ey[1] - o[1]) / cv.height, o[0], o[1]); ctx.drawImage(cv, 0, 0); ctx.restore(); });
        }, () => kShadow(ctx, P, dx, dy, 5.2, 4.0, 0.7));
      }
      if (ev.studio != null) {
        // s05 webinar: a studio building with a mast; amber rings spread from it ("שידור")
        const [dx, dy] = pr.studio_at || [17.4, 17.2];
        add(dx + dy + 2, () => {
          const u = kBACK(since('studio') / 0.42); if (u <= 0) return;
          kBlock(ctx, P, dx, dy, 3, 2.6, 0, 1.7 * u, KP.nav, true, 0.56);
          kBlock(ctx, P, dx + 1.2, dy + 1, 0.3, 0.3, 1.7 * u, 1.7 * u + 3.2 * kOUT(since('mast') / 0.42), KP.bld, false);
          const top = P(dx + 1.35, dy + 1.15, 1.7 + 3.2);
          if (since('mast') > 0.4) for (let r = 0; r < 3; r++) {
            const q = ((t - ev.mast) * 0.6 + r / 3) % 1; ctx.strokeStyle = `rgba(232,163,61,${(1 - q) * 0.9})`; ctx.lineWidth = 6 * s0 * (1 - q * 0.5);
            ctx.beginPath(); ctx.ellipse(top[0], top[1], (30 + q * 260) * s0, (15 + q * 130) * s0, 0, 0, Math.PI * 2); ctx.stroke();
          }
          ctx.fillStyle = KP.amb[1]; ctx.beginPath(); ctx.arc(top[0], top[1], 11 * s0 * (0.8 + 0.2 * Math.sin(t * 6)), 0, Math.PI * 2); ctx.fill();
          // "שידור חי" tag on the mast (user, webinar v5: the antenna must say it is a broadcast)
          const lu = kBACK((since('mast') - 0.25) / 0.4); if (lu > 0) {
            const q = P(dx + 1.35, dy + 1.15, 1.7 + 1.9), lw = 210 * s0, lh = 66 * s0;
            ctx.save(); ctx.translate(q[0] - 26 * s0 - lw / 2, q[1]); ctx.scale(lu, lu);
            ctx.shadowColor = 'rgba(16,21,42,.28)'; ctx.shadowBlur = 18 * s0; ctx.shadowOffsetY = 6 * s0;
            ctx.fillStyle = KP.nav[2]; roundRect(ctx, -lw / 2, -lh / 2, lw, lh, lh / 2); ctx.fill(); ctx.shadowColor = 'transparent';
            ctx.fillStyle = KP.amb[1]; ctx.globalAlpha = 0.55 + 0.45 * Math.abs(Math.sin(t * 3)); ctx.beginPath(); ctx.arc(lw / 2 - 34 * s0, 0, 11 * s0, 0, Math.PI * 2); ctx.fill(); ctx.globalAlpha = 1;
            ctx.direction = 'rtl'; ctx.textAlign = 'center'; ctx.textBaseline = 'middle'; ctx.fillStyle = '#FFFFFF'; ctx.font = font(800, 36 * s0, fam);
            ctx.fillText(pr.studio_label || 'שידור חי', -14 * s0, 2 * s0); ctx.restore();
          }
        }, () => { if (since('studio') > 0) kShadow(ctx, P, dx, dy, 3, 2.6, 1.7); });
      }
      // s06 leads: everyone wants in — cars jam the two roads by the plot, people walk to the gate; a few get in, most queue outside
      if (ev.crowd != null && t >= ev.crowd - 1.6) {
        const T = t - ev.crowd;
        const car = (x, y, along, col, stopped) => add(x + y + 0.5, () => {
          const w = along === 'y' ? 0.5 : 0.95, d = along === 'y' ? 0.95 : 0.5;
          kBlock(ctx, P, x - w / 2, y - d / 2, w, d, 0.04, 0.3, col, false);
          kBlock(ctx, P, x - w * 0.36, y - d * 0.3, w * 0.72, d * 0.55, 0.3, 0.52, ['#DCE6EE', '#B9C6D2', '#9FAEBD'], false);
          if (stopped) { const q = P(along === 'y' ? x : x + d * 0.5, along === 'y' ? y - d * 0.5 : y, 0.2); ctx.fillStyle = `rgba(232,163,61,${0.6 + 0.4 * Math.sin(t * 8)})`; ctx.beginPath(); ctx.arc(q[0], q[1], 3.2 * s0 * sc / 36, 0, Math.PI * 2); ctx.fill(); }
        }, () => kShadow(ctx, P, x - 0.3, y - 0.3, 0.6, 0.6, 0.4));
        const cc = [KP.bld, KP.nav, KP.bld, ['#F3EEE3', '#E4DDC6', '#C9C2AE'], KP.nav];
        // every road around the plot jams (cars only drive on land roads: x 4.5 / 14.5, y 12.5 / 23.5)
        const lane = (n, fixed, axis, from, stop0, dir, v, ci) => { for (let j = 0; j < n; j++) {
          const stop = stop0 - dir * j * 1.15, p0 = from - dir * j * 2.6, pos = dir > 0 ? Math.min(stop, p0 + v * (T + 1.6)) : Math.max(stop, p0 - v * (T + 1.6));
          const done = Math.abs(pos - stop) < 0.01; if (axis === 'y') car(fixed, pos, 'y', cc[(j + ci) % 5], done); else car(pos, fixed, 'x', cc[(j + ci) % 5], done);
        } };
        lane(8, 23.25, 'x', 34, 11.2, -1, 7, 0);      // south road, from the east
        lane(6, 23.75, 'x', 38, 15.6, -1, 6, 3);      // south road, second lane
        lane(6, 12.5, 'x', 36, 15.7, -1, 7, 2);       // north road, from the east
        lane(7, 14.35, 'y', -16, 11.3, 1, 7, 1);      // east road, from the north
        lane(6, 14.65, 'y', 48, 24.4, -1, 7, 4);      // east road, from the south
        lane(7, 4.5, 'y', -18, 22.2, 1, 7, 0);        // west road (between the beach and the plot), from the north
        const person = (x, y, z, col) => add(x + y + 0.3, () => {
          const q = P(x, y, z), h = 0.85 * sc * s0, r = 0.16 * sc * s0;
          ctx.fillStyle = col; roundRect(ctx, q[0] - r, q[1] - h * 0.78, r * 2, h * 0.78, r); ctx.fill();
          ctx.fillStyle = '#E9C9A3'; ctx.beginPath(); ctx.arc(q[0], q[1] - h * 0.95, r * 0.95, 0, Math.PI * 2); ctx.fill();
        }, () => { const q = P(x, y, 0); ctx.fillStyle = KP.shadow; ctx.beginPath(); ctx.ellipse(q[0] + 3 * s0, q[1], 0.16 * sc * s0, 0.07 * sc * s0, 0, 0, Math.PI * 2); ctx.fill(); });
        // four gates, a queue on every side; people walk in along the land roads (never from the sea)
        const G = [
          { g: [9.5, 21.75], q: (n, sd) => [9.5 + sd * (0.55 + n * 0.42), 21.98], src: (r, sd) => [sd > 0 ? 16 + r * 8 : 4.8, 22.55] },
          { g: [13.25, 17.7], q: (n, sd) => [13.55, 17.7 + sd * (0.55 + n * 0.42)], src: (r, sd) => [14.0, sd > 0 ? 28 + r * 6 : 2 + r * 5] },
          { g: [9.5, 13.75], q: (n, sd) => [9.5 + sd * (0.55 + n * 0.42), 13.5], src: (r, sd) => [sd > 0 ? 16 + r * 8 : 4.8, 13.1] },
          { g: [5.75, 17.7], q: (n, sd) => [5.45, 17.7 + sd * (0.55 + n * 0.42)], src: (r, sd) => [4.85, sd > 0 ? 26 + r * 5 : 2 + r * 5] }];
        const N = 44, cen = [9.5, 17.7];
        for (let j = 0; j < N; j++) {
          const st = T - j * 0.06; if (st <= 0) continue;
          const side = G[j % 4], k = Math.floor(j / 4), sd = k % 2 ? 1 : -1, n = Math.floor(k / 2), r = ((j * 37) % 100) / 100;
          const col = j % 3 ? KP.nav[1] : (j % 2 ? KP.amb[2] : KP.nav[0]), inside = k < 2;
          const [sx, sy] = side.src(r, sd), [tx, ty] = inside ? side.g : side.q(n - 1, sd);
          const dist = Math.hypot(tx - sx, ty - sy), u = Math.min(1, st * 3.4 / dist);
          let x = kLerp(sx, tx, u), y = kLerp(sy, ty, u), z = u < 1 ? Math.abs(Math.sin(st * 9 + j)) * 0.06 : 0, al = 1;
          if (inside && u >= 1) { const v = clamp((st - dist / 3.4) / 0.8, 0, 1); x = kLerp(side.g[0], cen[0], v * 0.6); y = kLerp(side.g[1], cen[1], v * 0.6); al = 1 - clamp((v - 0.5) / 0.5, 0, 1); }
          if (al <= 0) continue;
          if (al < 1) { const xx = x, yy = y; add(xx + yy + 0.3, () => { ctx.globalAlpha = al; }, null); person(xx, yy, z, col); add(xx + yy + 0.31, () => { ctx.globalAlpha = 1; }, null); }
          else person(x, y, z, col);
        }
      }
      objs.forEach((o) => o.sh && o.sh());
      // ---- plot boundary (on the ground, under the buildings): dashed before, drawn solid edge by edge on the key word ----
      {
        const pts = [[6, 14], [13, 14], [13, 21.4], [6, 21.4]].map(([x, y]) => P(x, y, 0.02)), per = [7, 7.4, 7, 7.4], tot = 28.8;
        const k = clamp(since('plot') / 1.2, 0, 1), draw = kIO(k) * tot;
        if (k <= 0) { ctx.setLineDash([9 * s0, 7 * s0]); ctx.strokeStyle = KP.amb[1]; ctx.lineWidth = 2 * s0; ctx.beginPath(); pts.forEach((q, i) => (i ? ctx.lineTo(q[0], q[1]) : ctx.moveTo(q[0], q[1]))); ctx.closePath(); ctx.stroke(); ctx.setLineDash([]); }
        else {
          ctx.strokeStyle = KP.amb[1]; ctx.lineWidth = 7 * s0; ctx.lineJoin = 'round'; ctx.beginPath(); ctx.moveTo(pts[0][0], pts[0][1]); let left = draw;
          for (let i = 0; i < 4 && left > 0; i++) { const a = pts[i], b = pts[(i + 1) % 4], u = Math.min(1, left / per[i]); ctx.lineTo(kLerp(a[0], b[0], u), kLerp(a[1], b[1], u)); left -= per[i]; }
          ctx.stroke();
        }
      }
      objs.sort((a, b) => a.k - b.k).forEach((o) => o.fn());
      // s07 + end: prices rise — amber up-arrow tags float up from the towers, windows light up one by one
      if (ev.s07 != null && t >= ev.s07) {
        const T = t - ev.s07;
        ctx.globalAlpha = 1;
        const base = P(9.5, 17.7, 5.2);
        // a sign that stays up to the end: tags live only between the towers and the sign's bottom edge
        const sh = (ev.sign != null && pr.sign && ev.sign_end == null) ? kBACK((t - ev.sign) / 0.5) : 0;
        const sBot = sh > 0.01 ? Math.max(P(9.5, 17.7, 5.0 + 3.6 * sh)[1], 560 * s0 + 190 * s0) : -1e9;
        for (let j = 0; j < 7; j++) {
          const ph = (T * 0.5 + j / 7) % 1, st = T - j * 0.15 - (ev.sign_end != null ? Math.max(0, ev.sign_end + 0.4 - ev.s07) : 0); if (st <= 0) continue;
          const xx = base[0] + Math.sin(j * 2.1 + ph * 3) * 120 * s0 + (j - 3) * 60 * s0, yy = base[1] - ph * 300 * s0;
          const a = Math.min(1, st / 0.3) * Math.sin(Math.PI * ph) * clamp((yy - 640 * s0) / (80 * s0), 0, 1) * clamp((yy - sBot - 30 * s0) / (50 * s0), 0, 1) * (ev.end != null ? clamp((ev.end - t) / 0.4, 0, 1) : 1);
          if (a <= 0) continue; ctx.save(); ctx.globalAlpha = a; ctx.translate(xx, yy); const sz = (1 + 0.2 * (j % 3)) * s0, tw = 92 * sz, th = 64 * sz;
          ctx.shadowColor = 'rgba(16,21,42,.25)'; ctx.shadowBlur = 16 * sz; ctx.shadowOffsetY = 6 * sz;
          ctx.fillStyle = KP.amb[1]; roundRect(ctx, -tw / 2, -th / 2, tw, th, th / 2); ctx.fill(); ctx.shadowColor = 'transparent';
          ctx.fillStyle = KP.nav[2]; ctx.beginPath(); ctx.moveTo(0, -22 * sz); ctx.lineTo(20 * sz, 0); ctx.lineTo(8 * sz, 0); ctx.lineTo(8 * sz, 22 * sz); ctx.lineTo(-8 * sz, 22 * sz); ctx.lineTo(-8 * sz, 0); ctx.lineTo(-20 * sz, 0); ctx.closePath(); ctx.fill();
          ctx.restore();
        }
      }
      // glow beam over the towers when the prices jump
      { const u = kWin(t, ev.beam || 1e9, (ev.beam || 1e9) + 2.6); if (u > 0) { ctx.save(); ctx.globalAlpha = 0.32 * u; kBlock(ctx, P, 6.4, 14.4, 6.2, 6.6, 0, 9 * kOUT((t - ev.beam) / 0.8), ['rgba(246,200,118,.55)', 'rgba(246,200,118,.35)', 'rgba(232,163,61,.35)'], false); ctx.restore(); } }
      // seagulls over the coast
      for (let i = 0; i < 3; i++) {
        const q = ((t * 0.045 + i * 0.31) % 1), x = W * (1.1 - q * 1.3), y = H * (0.36 + i * 0.05 + q * 0.12), f = Math.sin(t * 7 + i * 2) * 7 * s0, s = (14 + i * 3) * s0;
        ctx.strokeStyle = '#FFFFFF'; ctx.lineWidth = 3 * s0; ctx.lineCap = 'round'; ctx.beginPath(); ctx.moveTo(x - s, y - f); ctx.quadraticCurveTo(x - s * 0.4, y - s * 0.4, x, y); ctx.quadraticCurveTo(x + s * 0.4, y - s * 0.4, x + s, y - f); ctx.stroke();
      }
      // ---- pins anchored to the world ----
      const pinAt = (k, xyz, text, amber, dur) => { if (ev[k] == null) return; const a = kWin(t, ev[k] + 0.25, ev[k] + (dur || 3)); if (a <= 0) return; const q = P(...xyz); kPin(ctx, s0, fam, q[0], q[1], text, amber, kOUT((t - ev[k] - 0.25) / 0.25) * a); };
      pinAt('jumpPin', [bx + 5.35, by + 1.95, 5.6], pr.pin_jump || '', true, ev.coins - ev.jumpPin);
      pinAt('yes', [bx + 4.0, by + 3.8, 2.4], 'כנראה שכן', true, (ev.s02 || ev.yes + 3) - ev.yes);
      pinAt('fsale', [9.5, 17.7, 0.4], pr.pin_plot || 'צמרות רובע הים', true, ev.s03 - ev.fsale);
      pinAt('cols2', [16.3, 19.7, 5.2], 'עשרות אלפי ₪', true, ev.s05 - ev.cols2);
      pinAt('docsPin', ev.docs ? [18.6, 17.6, 1.2] : [19.5, 18.7, 1.4], pr.pin_docs || 'כל המידע', true, ev.s06 - ev.docsPin);
      pinAt('livePin', [18.9, 18.4, 5.4], 'שידור מיוחד', true, ev.s06 - ev.livePin);
      // ---- screen layer: haze, headlines, cards, CTA, captions ----
      const hz = ctx.createLinearGradient(0, 0, 0, 640 * s0); hz.addColorStop(0, KP.bg); hz.addColorStop(0.6, KP.bg); hz.addColorStop(0.74, 'rgba(233,227,204,.82)'); hz.addColorStop(1, 'rgba(233,227,204,0)');
      ctx.fillStyle = hz; ctx.fillRect(0, 0, W, 640 * s0);
      // s06 leads: a sign rises out of the middle of the towers into the air
      if (ev.sign != null && pr.sign) {
        const u = kBACK((t - ev.sign) / 0.5), dn = ev.sign_end != null ? kIO((t - ev.sign_end) / 0.45) : 0, h = u * (1 - dn);
        if (h > 0.01) {
          // a sign that stays to the end shrinks onto the towers under the end card (user, webinar v5)
          const e = (ev.sign_end == null && ev.end != null) ? kIO((t - ev.end) / 0.8) : 0, sc = 1 - 0.3 * e;
          const q0 = P(9.5, 17.7, 5.0), q1 = P(9.5, 17.7, 5.0 + (3.6 - 2.4 * e) * h), bw = 640 * s0, bh = 190 * s0;
          let cy = Math.max(q1[1] - bh * sc / 2, 560 * s0 + bh / 2);
          ctx.save(); ctx.globalAlpha = clamp(h * 1.5, 0, 1);
          ctx.strokeStyle = KP.nav[2]; ctx.lineWidth = 8 * s0; ctx.beginPath(); ctx.moveTo(q0[0], q0[1]); ctx.lineTo(q1[0], cy + bh * sc / 2); ctx.stroke();
          ctx.translate(q1[0], cy); ctx.rotate(Math.sin(t * 2.2) * 0.02); ctx.scale(sc, sc);
          ctx.shadowColor = 'rgba(16,21,42,.3)'; ctx.shadowBlur = 40 * s0; ctx.shadowOffsetY = 16 * s0;
          ctx.fillStyle = KP.amb[1]; roundRect(ctx, -bw / 2, -bh / 2, bw, bh, 28 * s0); ctx.fill(); ctx.shadowColor = 'transparent';
          ctx.strokeStyle = KP.nav[2]; ctx.lineWidth = 5 * s0; roundRect(ctx, -bw / 2 + 12 * s0, -bh / 2 + 12 * s0, bw - 24 * s0, bh - 24 * s0, 20 * s0); ctx.stroke();
          ctx.direction = 'rtl'; ctx.textAlign = 'center'; ctx.fillStyle = KP.nav[2];
          ctx.font = font(800, 66 * s0, fam); ctx.fillText(pr.sign[0], 0, -6 * s0);
          ctx.font = font(700, 44 * s0, fam); ctx.fillText(pr.sign[1], 0, 58 * s0);
          ctx.restore();
        }
      }
      (pr.heads || []).forEach((h) => kHead(ctx, s0, fam, h, t));
      // s03: checklist card (plan deposit / more rights)
      if (ev.chk1 != null) {
        const a = kWin(t, ev.chk1 - 0.2, ev.s04 - 0.2); if (a > 0) {
          const u = kOUT((t - ev.chk1 + 0.2) / 0.5), x = 520 * s0 + (1 - u) * 120 * s0, y = 1120 * s0, w = 500 * s0, h = 300 * s0;
          kCard(ctx, s0, x, y, w, h, a);
          ctx.save(); ctx.globalAlpha = a; ctx.font = font(440, 40 * s0, fam); ctx.direction = 'rtl'; ctx.textAlign = 'right'; ctx.fillStyle = KP.text;
          [['הפקדת התוכנית', ev.chk1], ['הגדלת זכויות', ev.chk2]].forEach(([s, tt], i) => {
            const ry = y + 90 * s0 + i * 120 * s0; ctx.fillStyle = t >= tt ? KP.text : 'rgba(34,41,68,.35)'; ctx.fillText(s, x + w - 40 * s0, ry + 14 * s0);
            ctx.strokeStyle = 'rgba(34,41,68,.25)'; ctx.lineWidth = 4 * s0; ctx.beginPath(); ctx.arc(x + 70 * s0, ry, 34 * s0, 0, Math.PI * 2); ctx.stroke();
            kCheck(ctx, s0, x + 70 * s0, ry, 34 * s0, clamp((t - tt) / 0.25, 0, 1), false);
          });
          ctx.restore();
        }
      }
      // s07: the window is closing — a bar under the headline shrinks to 14 %, the date chip
      if (ev.bar) {
        const a = kWin(t, ev.bar[0], ev.end - 0.2); if (a > 0) {
          const u = clamp((t - ev.bar[0]) / (ev.bar[1] - ev.bar[0]), 0, 1), x = 64 * s0, y = 500 * s0, w = 952 * s0, h = 20 * s0;
          ctx.save(); ctx.globalAlpha = a; ctx.fillStyle = 'rgba(34,41,68,.14)'; roundRect(ctx, x, y, w, h, h / 2); ctx.fill();
          const fw = w * (1 - 0.86 * kIO(u)); ctx.fillStyle = KP.amb[1]; roundRect(ctx, x + w - fw, y, fw, h, h / 2); ctx.fill(); ctx.restore();
        }
      }
      if (ev.date != null) {
        const a = kWin(t, ev.date, ev.end - 0.2); if (a > 0) {
          ctx.save(); ctx.globalAlpha = a; const sc2 = 0.8 + 0.2 * kBACK((t - ev.date) / 0.42); ctx.translate(540 * s0, 640 * s0); ctx.scale(sc2, sc2);
          ctx.font = font(440, 38 * s0, fam); ctx.direction = 'rtl'; ctx.textAlign = 'center'; const tx = pr.date_chip || '1.1.27', tw = ctx.measureText(tx).width + 60 * s0;
          ctx.fillStyle = KP.nav[2]; roundRect(ctx, -tw / 2, -36 * s0, tw, 72 * s0, 36 * s0); ctx.fill(); ctx.fillStyle = '#F3EBD8'; ctx.fillText(tx, 0, 13 * s0); ctx.restore();
        }
      }
      // s06 + end: CTA pill (amber, navy text, arrow down, gentle bob); end card holds the logo (drawn by the logo overlay)
      const ctaPill = (text, sub, cy, a, k) => {
        if (a <= 0) return; ctx.save(); ctx.globalAlpha = a; const bob = Math.sin(t * 4) * 7 * s0, sc2 = 0.6 + 0.4 * kBACK(k);
        ctx.translate(540 * s0, cy + bob); ctx.scale(sc2, sc2);
        ctx.font = font(440, 74 * s0, fam); ctx.direction = 'rtl'; ctx.textAlign = 'center'; const tw = ctx.measureText(text).width + 120 * s0, ph = 140 * s0;
        ctx.shadowColor = 'rgba(16,21,42,.3)'; ctx.shadowBlur = 50 * s0; ctx.shadowOffsetY = 22 * s0; ctx.fillStyle = KP.amb[1]; roundRect(ctx, -tw / 2, -ph / 2, tw, ph, ph / 2); ctx.fill(); ctx.shadowColor = 'transparent';
        ctx.fillStyle = KP.nav[2]; ctx.fillText(text, 0, 26 * s0);
        ctx.beginPath(); const ay = ph / 2 + 40 * s0; ctx.moveTo(-22 * s0, ay); ctx.lineTo(22 * s0, ay); ctx.lineTo(0, ay + 26 * s0); ctx.closePath(); ctx.fill();
        if (sub) { ctx.font = font(440, 44 * s0, fam); ctx.fillStyle = KP.text; ctx.fillText(sub, 0, ph / 2 + 130 * s0); }
        ctx.restore();
      };
      if (ev.cta != null) ctaPill(pr.cta_mid || 'לחצו כאן למטה', null, (pr.cta_y || 1180) * s0, kWin(t, ev.cta, ev.s07 - 0.1), (t - ev.cta) / 0.42);
      if (ev.end != null && t >= ev.end) {
        const a = clamp((t - ev.end) / 0.3, 0, 1), u = kOUT((t - ev.end) / 0.42);
        kCard(ctx, s0, 210 * s0, (640 + (1 - u) * 60) * s0, 660 * s0, 400 * s0, a);
        ctaPill(pr.cta || 'השאירו פרטים עכשיו', pr.end_sub, 1240 * s0, clamp((t - ev.end - 0.4) / 0.3, 0, 1), (t - ev.end - 0.4) / 0.42);
      }
      kCaps(ctx, s0, fam, pr.caps || [], t);
      ctx.restore();
    },
    // vslcoast: a 3D model of the Hadera coast (sea, beach, the power-station chimneys to the north, neighbourhoods); the camera flies in from the sea
    // and orbits; Rova HaYam marked; chips 1/2; towers rise and a counter runs 10,000 -> 15,000; a plan folder with a 'לקראת הפקדה' stamp drops in.
    // props {label_text, two_at, two_text, grow_at, count_from_at, count_at, count_end, count_from, count_to, count_label, dep_at, dep_text, marks}
    vslcoast(ctx, g, p, W, H, B) {
      const pr = g.props || {}, t = p.inT, two = pr.two_at ?? 2.6, gr = pr.grow_at ?? 4.4, dep = pr.dep_at ?? 8.7, cAt = pr.count_at ?? 6.5, cEnd = pr.count_end ?? 7.9;
      const cm = vKey([[0, { k: 0.018, tilt: 0.5, yaw: -0.95, ox: -7.5, oy: -5 }], [2.4, { k: 0.032, tilt: 0.86, yaw: -0.45, ox: -1.6, oy: 1.0 }], [gr, { k: 0.036, tilt: 0.9, yaw: -0.22, ox: -0.8, oy: 1.4 }],
        [cEnd, { k: 0.058, tilt: 0.98, yaw: 0.08, ox: -0.5, oy: 1.6 }], [dep + 0.2, { k: 0.05, tilt: 0.9, yaw: 0.2, ox: 0.2, oy: 1.4 }], [dep + 3, { k: 0.044, tilt: 0.82, yaw: 0.32, ox: 0.3, oy: 1.3 }]], t);
      const k = W * cm.k, P = rhCam(W, { cx: W * 0.5, cy: H * 0.56, k, tilt: cm.tilt, yaw: cm.yaw + 0.01 * t, ox: cm.ox, oy: cm.oy, D: W * 1.3 });
      const sk = ctx.createLinearGradient(0, 0, 0, H * 0.6); sk.addColorStop(0, '#222944'); sk.addColorStop(0.6, '#4a4f76'); sk.addColorStop(1, '#e7b46a'); ctx.fillStyle = sk; ctx.fillRect(0, 0, W, H);
      // the sea: depth bands (deep blue far out -> turquoise in the shallows), swell lines rolling in with whitecaps, glints of the low sun
      const SH = -3.6, seaCol = (u) => { const A = [22, 62, 104], Bc = [32, 104, 146], C = [52, 160, 172]; const m = u < 0.6 ? [A, Bc, u / 0.6] : [Bc, C, (u - 0.6) / 0.4];
        return `rgb(${m[0].map((v, i) => Math.round(v + (m[1][i] - v) * m[2])).join(',')})`; };
      for (let q = 0; q < 14; q++) { const u0 = q / 14, u1 = (q + 1) / 14, x0 = -40 + (SH + 0.05 + 40) * Math.pow(u0, 0.55), x1 = -40 + (SH + 0.05 + 40) * Math.pow(u1, 0.55); rhQuad(ctx, P, x0, -45, x1, 55, 0, seaCol(u1)); }
      rhQuad(ctx, P, SH, -45, -2.7, 55, 0, '#ecdcb0'); rhQuad(ctx, P, -2.7, -45, 30, 55, 0, '#d7d4c4');
      const wx = (y, ph, q) => 0.28 * Math.sin(y * 0.55 + q * 1.7 + t * 0.8) + 0.12 * Math.sin(y * 1.7 + q * 0.9 - t * 1.3);
      ctx.lineCap = 'round';
      for (let q = 0; q < 16; q++) { const ph = ((q / 16) + t * 0.07) % 1, xb = SH - 0.25 - 22 * Math.pow(1 - ph, 1.6), fade = clamp(ph * 4, 0, 1) * clamp((1 - ph) * 12, 0, 1);
        if (fade <= 0.02) continue;
        for (let j = -20; j < 30; j += 0.8) { const y2 = j + 0.8, a0 = P(xb + wx(j, ph, q), j, 0), a1 = P(xb + wx(y2, ph, q), y2, 0), cap = 0.5 + 0.5 * Math.sin(j * 0.9 + q * 2.3 + t * 1.1);
          ctx.strokeStyle = `rgba(8,34,62,${0.22 * fade})`; ctx.lineWidth = Math.max(1, k * 0.07 * a0[2]); const b0 = P(xb - 0.3 + wx(j, ph, q), j, 0), b1 = P(xb - 0.3 + wx(y2, ph, q), y2, 0);   // the trough in front of each swell
          ctx.beginPath(); ctx.moveTo(b0[0], b0[1]); ctx.lineTo(b1[0], b1[1]); ctx.stroke();
          ctx.strokeStyle = `rgba(255,255,255,${(0.25 + 0.6 * cap * cap * ph) * fade})`; ctx.lineWidth = Math.max(1.2, k * (0.04 + 0.08 * cap * ph) * a0[2]);   // crest, whiter where it breaks
          ctx.beginPath(); ctx.moveTo(a0[0], a0[1]); ctx.lineTo(a1[0], a1[1]); ctx.stroke(); } }
      // the shoreline: water washing up the sand and back, with a foam edge and a second foam line just behind it
      const wash = 0.22 + 0.22 * Math.sin(t * 1.1), edge = (y, o) => SH + wash + o + 0.1 * Math.sin(y * 1.3 + t * 2) + 0.05 * Math.sin(y * 3.1 - t);
      { const pts = []; for (let j = -20; j <= 30; j += 0.5) pts.push(P(edge(j, 0), j, 0)); for (let j = 30; j >= -20; j -= 0.5) pts.push(P(SH - 0.6, j, 0)); rhPoly(ctx, pts, 'rgba(120,200,205,0.75)'); }
      [[0, 0.95, 0.11], [-0.55 - 0.2 * Math.sin(t * 1.1 + 1), 0.6, 0.07]].forEach(([o, al, lw]) => { ctx.strokeStyle = `rgba(255,255,255,${al})`; ctx.lineWidth = Math.max(1.5, k * lw); ctx.beginPath();
        for (let j = -20; j <= 30; j += 0.5) { const q2 = P(edge(j, o), j, 0); j === -20 ? ctx.moveTo(q2[0], q2[1]) : ctx.lineTo(q2[0], q2[1]); } ctx.stroke(); });
      for (let q = 0; q < 60; q++) { const gx = -4.5 - rhRand(q * 3 + 1) * 24, gy = -20 + rhRand(q * 3 + 2) * 50, fl = Math.pow(Math.max(0, Math.sin(t * (2 + rhRand(q) * 2) + q * 7.1)), 6); if (fl < 0.05) continue;
        const [sx, sy, ss] = P(gx, gy, 0), r = k * 0.16 * ss * fl; ctx.fillStyle = `rgba(255,240,205,${0.9 * fl})`; ctx.beginPath(); ctx.moveTo(sx - r * 2, sy); ctx.lineTo(sx, sy - r * 0.5); ctx.lineTo(sx + r * 2, sy); ctx.lineTo(sx, sy + r * 0.5); ctx.closePath(); ctx.fill(); }
      ctx.strokeStyle = '#ffffff'; ctx.lineWidth = Math.max(2, k * 0.09);   // roads
      [[2.2, -20, 2.2, 30], [6.4, -20, 6.4, 30], [-2.4, 5.6, 14, 5.6], [-2.4, -2.2, 14, -2.2], [-2.4, 12, 14, 12]].forEach(([a, b2, c, d]) => { const A = P(a, b2, 0), Bq = P(c, d, 0); ctx.beginPath(); ctx.moveTo(A[0], A[1]); ctx.lineTo(Bq[0], Bq[1]); ctx.stroke(); });
      // the zone
      const zx0 = -2.4, zx1 = 1.6, zy0 = -1.6, zy1 = 4.6, zk = ease((t - 0.4) / 0.8);
      ctx.save(); ctx.setLineDash([k * 0.3, k * 0.18]); ctx.lineDashOffset = -t * 40;
      rhQuad(ctx, P, zx0, zy0, zx1, zy1, 0.01, `rgba(227,163,59,${(0.16 + 0.12 * Math.sin(t * 3)) * zk})`, zk > 0 ? B.accent : null, Math.max(3, k * 0.08)); ctx.restore();
      const items = [];
      for (let i = 0; i < 8; i++) for (let j = -4; j < 9; j++) {   // existing neighbourhoods (low, grey)
        const x = 2.6 + i * 1.45 + (j % 2) * 0.3, y = j * 1.9 - 0.4; if (x > 5.8 && x < 6.9) continue;
        const h = 0.3 + rhRand(i * 13 + j * 7) * 0.9; items.push({ d: P(x + 0.4, y + 0.4, 0)[3], f: () => rhBox(ctx, P, x, y, x + 0.85, y + 1.1, h, { top: '#efede6', side: '#b4b8c2', front: '#cbced6' }) });
      }
      for (let j = 0; j < 3; j++) for (let i = 0; i < 2; i++) { const x = -2.2 + i * 1.6, y = 6.4 + j * 1.6, h = 0.4 + rhRand(50 + i + j * 3) * 0.6;   // houses north of the station
        items.push({ d: P(x + 0.4, y + 0.4, 0)[3], f: () => rhBox(ctx, P, x, y, x + 1.1, y + 1.0, h, { top: '#efede6', side: '#b4b8c2', front: '#cbced6' }) }); }
      for (let q = 0; q < 4; q++) { const x = -1.2 + q * 0.75, y = 13.2;   // the power-station chimneys (Hadera's landmark), striped red and white
        items.push({ d: P(x, y, 0)[3], f: () => { const seg = 7; for (let s = 0; s < seg; s++) rhBox(ctx, P, x - 0.16, y - 0.16, x + 0.16, y + 0.16, 0.001 + 5.6 * (s + 1) / seg, { top: s % 2 ? '#c94a3b' : '#f1f1ef', side: s % 2 ? '#a83a2e' : '#d9d9d4', front: s % 2 ? '#b8443a' : '#e6e6e1' }); } }); }
      items.push({ d: P(0, 14.6, 0)[3], f: () => rhBox(ctx, P, -1.8, 14.2, 2.0, 15.4, 0.9, { top: '#d8dbe0', side: '#9aa1ad', front: '#b5bbc6' }) });
      // towers in the zone: 10 rise on 'גדלה', 5 more while the counter runs (+50%)
      const cells = []; for (let j = 0; j < 5; j++) for (let i = 0; i < 3; i++) cells.push([zx0 + 0.35 + i * 1.3, zy0 + 0.3 + j * 1.2]);
      cells.forEach(([x, y], q) => { const at = q < 10 ? gr + q * 0.12 : cAt + (q - 10) * 0.22, hk = ease((t - at) / 0.7); if (hk <= 0) return; const h = (1.2 + rhRand(q + 3) * 1.4) * hk, extra = q >= 10;
        items.push({ d: P(x + 0.4, y + 0.4, 0)[3], f: () => rhBox(ctx, P, x, y, x + 0.8, y + 0.8, h, { top: '#ffffff', side: extra ? '#d9a650' : '#a9b4c6', front: extra ? '#f2d49a' : '#d3dae6', fh: 0.28, win: extra ? 'rgba(120,80,20,0.35)' : 'rgba(70,95,130,0.45)' }) }); });
      items.sort((a, b) => b.d - a.d).forEach((it) => it.f());
      // pin and numbered chips above the zone
      const pinK = ease((t - 0.5) / 0.5), [px, py] = P((zx0 + zx1) / 2, (zy0 + zy1) / 2, 3.4 + 0.15 * Math.sin(t * 2.2));
      if (pinK > 0) { ctx.save(); ctx.globalAlpha = pinK; const r = H * 0.03; ctx.fillStyle = vGold(ctx, px - r, py - r, px + r, py + r); ctx.beginPath(); ctx.arc(px, py - r, r, Math.PI, 0); ctx.lineTo(px, py + r * 0.9); ctx.closePath(); ctx.fill();
        ctx.fillStyle = '#222944'; ctx.beginPath(); ctx.arc(px, py - r, r * 0.42, 0, Math.PI * 2); ctx.fill(); ctx.restore(); }
      [[two, 1, gr, cEnd + 0.6], [two + 0.35, 2, dep, dep + 9]].forEach(([at, n, hiA, hiB], q) => { const kk = ease((t - at) / 0.45); if (kk <= 0) return;
        const hi = t >= hiA && t < hiB ? 1 : 0, [cx, cy] = P(q ? zx1 + 1.0 : zx0 - 0.3, zy0 - 0.4, 2.6 + 0.12 * Math.sin(t * 2 + q)), r = H * (0.042 + 0.012 * hi) * (0.4 + 0.6 * kk);
        ctx.save(); ctx.globalAlpha = kk; ctx.shadowColor = hi ? 'rgba(255,214,120,0.9)' : 'rgba(0,0,0,0.3)'; ctx.shadowBlur = r * (hi ? 1.2 : 0.4);
        ctx.fillStyle = hi ? vGold(ctx, cx - r, cy - r, cx + r, cy + r) : '#1c2240'; ctx.beginPath(); ctx.arc(cx, cy, r, 0, Math.PI * 2); ctx.fill(); ctx.shadowColor = 'transparent';
        ctx.lineWidth = r * 0.12; ctx.strokeStyle = B.accent; ctx.stroke(); ctx.fillStyle = hi ? '#222944' : '#ffffff'; ctx.font = font(800, r * 1.15, B.font); ctx.textAlign = 'center'; ctx.fillText(String(n), cx, cy + r * 0.4); ctx.restore(); });
      // the plan folder with the stamp
      const fk = ease((t - dep) / 0.55);
      if (fk > 0) { const [fx, fy, fs] = P(zx1 + 2.4, zy0 + 1.2, 0.3), drop = (1 - fk) * H * 0.5, sc = clamp(fs * k / (W * 0.05), 0.75, 1.3), fw = H * 0.42 * sc, fh = H * 0.3 * sc;
        ctx.save(); ctx.translate(Math.min(fx, W * 0.97 - fw / 2), Math.min(fy - fh * 0.55 - drop, H * 0.86 - fh / 2)); ctx.transform(1, -0.05, 0.18 * (1 - fk) + 0.06, 1, 0, 0); ctx.rotate(-0.04 + 0.1 * (1 - fk));
        ctx.shadowColor = 'rgba(0,0,0,0.35)'; ctx.shadowBlur = fw * 0.06; ctx.shadowOffsetY = fw * 0.03;
        ctx.fillStyle = '#e1b860'; roundRect(ctx, -fw / 2, -fh / 2 - fh * 0.08, fw * 0.4, fh * 0.2, fh * 0.05); ctx.fill(); roundRect(ctx, -fw / 2, -fh / 2, fw, fh, fh * 0.06); ctx.fill(); ctx.shadowColor = 'transparent';
        ctx.fillStyle = '#f6efe0'; ctx.fillRect(-fw * 0.42, -fh * 0.38, fw * 0.84, fh * 0.5); ctx.strokeStyle = '#7aa0c8'; ctx.lineWidth = 2;
        for (let q = 0; q < 5; q++) { ctx.beginPath(); ctx.moveTo(-fw * 0.38, -fh * 0.3 + q * fh * 0.085); ctx.lineTo(fw * (0.1 + 0.25 * rhRand(q + 9)), -fh * 0.3 + q * fh * 0.085); ctx.stroke(); }
        const sk2 = ease((t - dep - 0.4) / 0.3); if (sk2 > 0) { ctx.save(); ctx.translate(0, fh * 0.2); ctx.rotate(-0.12); const ss = 1 + 1.4 * (1 - sk2); ctx.scale(ss, ss); ctx.globalAlpha *= sk2;
          const sw = fw * 0.86, sh = fh * 0.32; ctx.fillStyle = '#fff6f2'; roundRect(ctx, -sw / 2, -sh / 2, sw, sh, sh * 0.2); ctx.fill(); ctx.strokeStyle = '#c0392b'; ctx.lineWidth = sh * 0.08; ctx.stroke();
          ctx.fillStyle = '#c0392b'; ctx.font = font(800, sh * 0.52, B.font); ctx.textAlign = 'center'; ctx.direction = 'rtl'; fitStr(ctx, pr.dep_text || 'לקראת הפקדה', sw * 0.88); ctx.fillText(pr.dep_text || 'לקראת הפקדה', 0, sh * 0.19); ctx.restore(); }
        ctx.restore(); }
      // one headline at a time, top centre
      const cnt = t >= (pr.count_from_at ?? 5.3);
      if (cnt) { const u = ease((t - cAt) / Math.max(0.3, cEnd - cAt)), n = Math.round(((pr.count_from || 10000) + ((pr.count_to || 15000) - (pr.count_from || 10000)) * u) / 50) * 50;
        pill(ctx, W, B, `${n.toLocaleString('en-US')} ${pr.count_label || 'דירות'}`, W / 2, H * 0.1, H * 0.068, { accent: u >= 1, alpha: ease((t - (pr.count_from_at ?? 5.3)) / 0.3), maxW: W * 0.5 }); }
      else if (t >= two) pill(ctx, W, B, pr.two_text || 'שני דברים משמעותיים', W / 2, H * 0.1, H * 0.056, { alpha: ease((t - two) / 0.3), maxW: W * 0.56 });
      else pill(ctx, W, B, pr.label_text || 'רובע הים · חדרה', W / 2, H * 0.1, H * 0.056, { alpha: ease((t - 0.2) / 0.3), maxW: W * 0.56 });
    },

    // vslgap: a 3D chart standing in space; the camera tracks along it. The land's value climbs as a gold wall, the price stays a low ribbon;
    // the gap lights up, a padlock locks the price, then the camera pans to a desk calendar whose pages tear off to 31.12 with gold sparks.
    // props {title_text, title_at, gap_at, gap_text, lock_at, lock_text, cal_at, cal_text, value_label, price_label, end (ISO date), marks}
    vslgap(ctx, g, p, W, H, B) {
      const pr = g.props || {}, t = p.inT, ga = pr.gap_at ?? 3.3, la = pr.lock_at ?? 5.6, ca = pr.cal_at ?? 7.5;
      vslBg(ctx, W, H, t); vConfetti(ctx, W, H, t, 18, 31, { far: true, alpha: 0.4 });
      const cm = vKey([[0, { x: -1500, y: -520, z: -300, tx: -300, ty: 60, tz: 700 }], [ga, { x: -200, y: -360, z: -900, tx: 250, ty: 20, tz: 450 }], [la, { x: 500, y: -240, z: -350, tx: 760, ty: 80, tz: 500 }],
        [ca - 1.3, { x: 700, y: -250, z: -420, tx: 980, ty: 80, tz: 480 }], [ca - 0.3, { x: 1500, y: -200, z: -360, tx: 1760, ty: -40, tz: 520 }], [ca + 3, { x: 1620, y: -170, z: -280, tx: 1760, ty: -50, tz: 520 }]], t);
      const P = vLook(W, H, Object.assign(cm, { roll: -0.02 }));
      const X0 = -900, X1 = 900, FL = 340, Z0 = 500, Z1 = 600, prog = ease(t / 2.6), xe = X0 + (X1 - X0) * prog;
      const val = (x) => FL - 70 - 520 * Math.pow((x - X0) / (X1 - X0), 1.6), PR = FL - 90;
      rhPoly(ctx, [P(X0 - 200, FL, Z0 - 300), P(X1 + 1300, FL, Z0 - 300), P(X1 + 1300, FL, Z1 + 500), P(X0 - 200, FL, Z1 + 500)], 'rgba(255,255,255,0.04)');
      ctx.strokeStyle = 'rgba(255,255,255,0.1)'; ctx.lineWidth = 1.5;
      for (let x = X0 - 200; x <= X1 + 1300; x += 150) { const A = P(x, FL, Z0 - 300), Bq = P(x, FL, Z1 + 500); ctx.beginPath(); ctx.moveTo(A[0], A[1]); ctx.lineTo(Bq[0], Bq[1]); ctx.stroke(); }
      for (let y = FL - 600; y < FL; y += 120) { const A = P(X0, y, Z1), Bq = P(X1, y, Z1); ctx.beginPath(); ctx.moveTo(A[0], A[1]); ctx.lineTo(Bq[0], Bq[1]); ctx.stroke(); }
      // value: a gold wall (area under the curve) with a thick top ribbon
      const N = 40; for (let i = 0; i < N; i++) { const xa = X0 + (X1 - X0) * i / N, xb = X0 + (X1 - X0) * (i + 1) / N; if (xa >= xe) break; const xb2 = Math.min(xb, xe);
        rhPoly(ctx, [P(xa, val(xa), Z1), P(xb2, val(xb2), Z1), P(xb2, FL, Z1), P(xa, FL, Z1)], 'rgba(227,163,59,0.22)');
        rhPoly(ctx, [P(xa, val(xa), Z0 + 40), P(xb2, val(xb2), Z0 + 40), P(xb2, val(xb2), Z1), P(xa, val(xa), Z1)], vGold(ctx, 0, 0, W, 0)); }
      const gk = ease((t - ga) / 0.6);
      if (gk > 0) { const xg = X1; rhPoly(ctx, [P(xg - 120, val(xg - 120), Z0 + 30), P(xg, val(xg), Z0 + 30), P(xg, PR, Z0 + 30), P(xg - 120, PR, Z0 + 30)], `rgba(255,214,120,${0.35 * gk + 0.15 * gk * Math.sin(t * 6)})`);
        const A = P(xg + 30, val(xg) + 20, Z0 + 30), Bq = P(xg + 30, PR - 20, Z0 + 30); ctx.strokeStyle = '#fff3c8'; ctx.lineWidth = H * 0.006; ctx.globalAlpha = gk; ctx.beginPath(); ctx.moveTo(A[0], A[1]); ctx.lineTo(Bq[0], Bq[1]); ctx.stroke();
        [[A, 1], [Bq, -1]].forEach(([q, s]) => { ctx.beginPath(); ctx.moveTo(q[0] - H * 0.015, q[1] + s * H * 0.02); ctx.lineTo(q[0], q[1]); ctx.lineTo(q[0] + H * 0.015, q[1] + s * H * 0.02); ctx.stroke(); }); ctx.globalAlpha = 1; }
      // price: a low teal ribbon that barely moves
      const xp = Math.min(xe, X1); rhPoly(ctx, [P(X0, PR, Z0 - 40), P(xp, PR, Z0 - 40), P(xp, PR, Z0 + 40), P(X0, PR, Z0 + 40)], '#2BB3A3');
      rhPoly(ctx, [P(X0, PR, Z0 - 40), P(xp, PR, Z0 - 40), P(xp, PR + 22, Z0 - 40), P(X0, PR + 22, Z0 - 40)], '#1d8478');
      // milestones on the value line (gold beacons)
      [0.35, 0.62, 0.86].forEach((f, q) => { const x = X0 + (X1 - X0) * f; if (x > xe) return; const [bx, by] = P(x, val(x) - 40, Z0 + 40); vSpark(ctx, bx, by, H * 0.022, 0.7 + 0.3 * Math.sin(t * 5 + q), t * 0.7 + q); });
      // labels at the line ends (small pills, attached to the 3D points)
      if (prog > 0.4) { const [qx, qy] = P(xp, PR + 80, Z0 - 40), xa = X0 + (X1 - X0) * 0.55, va = ease((prog - 0.55) / 0.3) * (1 - ease((t - ca + 1.3) / 0.3));
        // the value tag stands beside the wall (above its lower, left part) with a short leader line to the ribbon, so the peak stays clean
        if (va > 0 && xe > xa) { const [ax, ay] = P(xa, val(xa) - 10, Z0 + 40), [vx, vy] = P(xa - 330, val(xa) - 210, Z0 + 40);
          if (vx < W * 0.95 && vx > W * 0.05) { ctx.save(); ctx.globalAlpha = va; ctx.strokeStyle = '#fff3c8'; ctx.lineWidth = H * 0.003; ctx.beginPath(); ctx.moveTo(vx, vy); ctx.lineTo(ax, ay); ctx.stroke();
            ctx.fillStyle = '#fff3c8'; ctx.beginPath(); ctx.arc(ax, ay, H * 0.007, 0, Math.PI * 2); ctx.fill(); ctx.restore();
            pill(ctx, W, B, pr.value_label || 'שווי הקרקע', vx, vy, H * 0.036, { accent: true, alpha: va }); } }
        if (qx < W * 0.97 && qx > W * 0.03 && t < ca - 1) pill(ctx, W, B, pr.price_label || 'המחיר שלנו', qx, qy, H * 0.036, { alpha: ease((prog - 0.4) / 0.3) * (1 - ease((t - ca + 1.3) / 0.3)) }); }
      // padlock on the price end
      const lk = ease((t - la) / 0.45);
      if (lk > 0) { const [lx, ly, ls] = P(X1 + 90, PR - 70, Z0), s = H * 0.11 * clamp(ls, 0.6, 1.6), drop = (1 - lk) * H * 0.3, sh = ease((t - la - 0.45) / 0.25);
        ctx.save(); ctx.translate(lx, ly - drop); ctx.rotate(Math.sin(t * 3) * 0.04 * (1 - sh)); ctx.lineWidth = s * 0.16; ctx.strokeStyle = '#cfd5df';
        ctx.beginPath(); ctx.arc(0, -s * 0.38 - (1 - sh) * s * 0.22, s * 0.3, Math.PI, 0); ctx.lineTo(s * 0.3, -s * 0.2 - (1 - sh) * s * 0.22); ctx.stroke();
        ctx.fillStyle = vGold(ctx, -s / 2, -s / 2, s / 2, s / 2); roundRect(ctx, -s * 0.48, -s * 0.28, s * 0.96, s * 0.72, s * 0.1); ctx.fill();
        ctx.fillStyle = '#222944'; ctx.beginPath(); ctx.arc(0, s * 0.02, s * 0.09, 0, Math.PI * 2); ctx.fill(); ctx.fillRect(-s * 0.035, s * 0.02, s * 0.07, s * 0.2); ctx.restore();
        if (sh > 0 && sh < 1) vSpark(ctx, lx + s * 0.5, ly - s * 0.5, s * 0.4, Math.sin(sh * Math.PI), t); }
      // the desk calendar: pages tear off from today to 31
      const CX = 1760, CY = 40, CZ = 520, cal = ease((t - ca + 1.6) / 0.6);
      if (cal > 0) {
        vBox(ctx, P, CX - 260, CY + 220, CZ - 10, CX + 260, CY + 300, CZ + 260, { front: '#1b2038', side: '#141a30', top: '#2a3150' });
        // few pages and slow: today -> a week later -> 31, each readable; the page lifts and flies off over 1.1 s, then 31 holds to the end
        const today = pr.today_day || 17, endDay = 31, days = [today, Math.min(endDay - 1, today + 7), endDay].filter((v, q, a) => a.indexOf(v) === q), tears = days.slice(1).map((_, q) => ca - 0.1 + q * 0.85);
        const turned = tears.filter((x) => t >= x).length, cur = days[turned];
        const page = (day) => (cx, w, h, back) => { cx.fillStyle = back ? '#d9dce3' : '#fbfaf6'; roundRect(cx, 0, 0, w, h, w * 0.05); cx.fill(); if (back) return;
          cx.fillStyle = '#c0392b'; roundRect(cx, 0, 0, w, h * 0.24, w * 0.05); cx.fill(); cx.fillRect(0, h * 0.12, w, h * 0.12);
          cx.fillStyle = '#ffffff'; cx.font = font(700, h * 0.13, B.font); cx.textAlign = 'center'; cx.direction = 'rtl'; cx.fillText('דצמבר 2026', w / 2, h * 0.17);
          cx.fillStyle = day === endDay ? '#b8731a' : '#222944'; cx.font = font(800, h * 0.6, B.font); cx.direction = 'ltr'; cx.fillText(String(day), w / 2, h * 0.86); };
        vCard(ctx, P, CX, CY - 30, CZ - 12, 460, 480, 0.06, 0, 0, page(cur), 3);
        tears.forEach((at, q) => { const pt = (t - at) / 1.1; if (pt < 0 || pt > 1) return;   // the page that was just torn, in flight
          const fly = ease(pt), sd = q % 2 ? -1 : 1; vCard(ctx, P, CX + 260 * fly * sd, CY - 30 - 420 * fly, CZ - 12 - 380 * fly, 460, 480, 0.06 - 1.6 * fly, 0.6 * fly * sd, 0.35 * fly * sd, page(days[q]), 3); });
        if (turned === days.length - 1) { const bt = t - tears[tears.length - 1], [sx, sy] = P(CX, CY - 260, CZ); vBurst(ctx, W, H, bt - 0.15, 50, 5, sx, sy, -Math.PI / 2, 2.6, 1.1); for (let q = 0; q < 6; q++) vSpark(ctx, sx + Math.cos(q * 1.05 + t) * H * 0.24, sy + H * 0.2 + Math.sin(q * 1.05 + t) * H * 0.2, H * 0.025, (0.5 + 0.5 * Math.sin(t * 6 + q)) * ease(bt / 0.3), t + q); }
      }
      vConfetti(ctx, W, H, t, 8, 41, { near: true, alpha: 0.8 });
      const d = vslDaysLeft(pr), heads = [[pr.title_at ?? 0.6, pr.title_text || 'הזדמנות נדירה'], [ga, pr.gap_text || 'המחיר עוד לא משקף את ההתפתחויות'], [la, pr.lock_text || 'מחיר שלא יחזור'], [ca, (pr.cal_text || 'תקף רק עד 31.12') + (d != null ? ` · נשארו ${d} ימים` : '')]];
      const cur = rhLast(heads.map(([at, text]) => ({ at, text })), t); if (cur) pill(ctx, W, B, cur.text, W / 2, H * 0.1, H * 0.056, { accent: cur.at === ca, alpha: ease((t - cur.at) / 0.3), maxW: W * 0.6 });
    },

    // vslrealpage + vslrealpage2: the REAL landing page (screenshots in props.src / props.src2) inside a browser window standing in 3D.
    // The camera dollies and orbits around it while the page scrolls; zooms only on what is said (the webinar, then the meeting booking).
    // props {src (page top), src2 (meeting section), url_text, shots (camera keys), scroll (keys), highlights[{at, until, rect:[x,y,w,h] in page px, label}], arrow{at, until, x, y}, chips[{at, text}], list{at, items[{at, text}]}, thumb (cover image drawn in the page's video player), thumb_rect [x,y,w,h] page px}
    vslrealpage(ctx, g, p, W, H, B) { vslPage(ctx, g, p, W, H, B); },
    vslrealpage2(ctx, g, p, W, H, B) { vslPage(ctx, g, p, W, H, B); },

    // vslprice: a 3D desk calendar; the camera orbits; on 'בראשון בינואר' the page flips 31.12 -> 1.1 with fireworks and confetti;
    // the 'במחיר של 2026' tag rolls to 2027 and the land price bar jumps up with an arrow.
    // props {title_text, flip_at, rise_at, rise_text, tag_before, tag_after}
    vslprice(ctx, g, p, W, H, B) {
      const pr = g.props || {}, t = p.inT, fa = pr.flip_at ?? 1.7, ra = pr.rise_at ?? 2.8;
      vslBg(ctx, W, H, t); vConfetti(ctx, W, H, t, 20, 91, { far: true, alpha: 0.45 });
      const cm = vKey([[0, { x: -700, y: -380, z: -200, tx: 40, ty: 40, tz: 1300 }], [fa, { x: -260, y: -260, z: 160, tx: 0, ty: 20, tz: 1300 }], [fa + 1.4, { x: 120, y: -220, z: 260, tx: 60, ty: 10, tz: 1300 }], [6, { x: 360, y: -200, z: 300, tx: 80, ty: 10, tz: 1300 }]], t);
      const P = vLook(W, H, cm), CX = -260, CY = 60, CZ = 1300, fk = clamp((t - fa) / 0.7, 0, 1), fe = fk * fk * (3 - 2 * fk);
      vBox(ctx, P, CX - 280, CY + 250, CZ, CX + 280, CY + 330, CZ + 300, { front: '#1b2038', side: '#141a30', top: '#2c3354' });
      const page = (day, mon, year, gold) => (cx, w, h, back) => { cx.fillStyle = back ? '#d4d8e0' : '#fbfaf6'; roundRect(cx, 0, 0, w, h, w * 0.05); cx.fill(); if (back) return;
        cx.fillStyle = gold ? '#E3A33B' : '#c0392b'; roundRect(cx, 0, 0, w, h * 0.24, w * 0.05); cx.fill(); cx.fillRect(0, h * 0.12, w, h * 0.12);
        cx.fillStyle = gold ? '#222944' : '#ffffff'; cx.font = font(700, h * 0.13, B.font); cx.textAlign = 'center'; cx.direction = 'rtl'; cx.fillText(`${mon} ${year}`, w / 2, h * 0.17);
        cx.fillStyle = '#222944'; cx.font = font(800, h * 0.56, B.font); cx.direction = 'ltr'; cx.fillText(String(day), w / 2, h * 0.84); };
      const PW = 500, PH = 520, top = CY + 250 - PH;
      vCard(ctx, P, CX, top + PH / 2, CZ - 4, PW, PH, 0, 0, 0, page(1, 'ינואר', 2027, true), 3);
      const rx = -Math.PI * fe, off = vRot(0, PH / 2, 0, rx, 0, 0);
      if (fk < 1) vCard(ctx, P, CX + off[0], top + off[1], CZ - 6 + off[2], PW, PH, rx, 0, 0, page(31, 'דצמבר', 2026, false), 3);
      // the price tag (hanging) and the land price bar
      const rk = ease((t - ra) / 0.6), roll = ease((t - fa - 0.2) / 0.5), sw = Math.sin(t * 2.1) * 0.06 + (t > fa ? Math.sin((t - fa) * 9) * 0.12 * Math.exp(-(t - fa) * 2) : 0);
      const TX = 300, TY = -20 - 130 * rk, TZ = 1250;
      { const [ax, ay] = P(TX, TY - 200, TZ), [bx, by] = P(TX, TY - 60, TZ); ctx.strokeStyle = '#c9ced8'; ctx.lineWidth = 3; ctx.beginPath(); ctx.moveTo(ax, ay); ctx.lineTo(bx, by); ctx.stroke(); }
      vCard(ctx, P, TX, TY, TZ, 520, 150, 0, sw * 2, sw, (cx, w, h) => { cx.fillStyle = vGold(cx, 0, 0, 0, h); roundRect(cx, 0, 0, w, h, h * 0.3); cx.fill();
        cx.fillStyle = '#222944'; cx.beginPath(); cx.arc(w * 0.08, h / 2, h * 0.1, 0, Math.PI * 2); cx.fill();
        const tb = pr.tag_before || 'במחיר של 2026', ta = pr.tag_after || 'במחיר של 2027'; cx.save(); cx.beginPath(); cx.rect(w * 0.15, 0, w * 0.83, h); cx.clip(); cx.font = font(800, h * 0.42, B.font); cx.direction = 'rtl'; cx.textAlign = 'center'; cx.fillStyle = '#222944';
        fitStr(cx, cx.measureText(tb).width > cx.measureText(ta).width ? tb : ta, w * 0.74);   // both lines in one size that fits inside the tag (the text was cut at the edge)
        cx.fillText(tb, w * 0.565, h * 0.64 - roll * h); cx.fillText(ta, w * 0.565, h * 1.64 - roll * h); cx.restore(); }, 4, { blur: 18, dy: 6, r: 0.3 });
      if (rk > 0) { const [ax, ay, as] = P(TX + 330, TY + 10, TZ); const s = H * 0.075 * clamp(as, 0.7, 1.4), bob = Math.sin(t * 6) * H * 0.01; ctx.save(); ctx.globalAlpha = rk; ctx.fillStyle = '#2BB3A3';
        ctx.shadowColor = 'rgba(0,0,0,0.35)'; ctx.shadowBlur = s * 0.3; ctx.beginPath(); ctx.moveTo(ax, ay - s + bob); ctx.lineTo(ax + s * 0.7, ay + bob); ctx.lineTo(ax + s * 0.25, ay + bob); ctx.lineTo(ax + s * 0.25, ay + s * 0.8 + bob); ctx.lineTo(ax - s * 0.25, ay + s * 0.8 + bob); ctx.lineTo(ax - s * 0.25, ay + bob); ctx.lineTo(ax - s * 0.7, ay + bob); ctx.closePath(); ctx.fill(); ctx.restore();
        for (let q = 0; q < 3; q++) vSpark(ctx, ax - s * (1.2 + q * 0.8), ay - s * (0.2 + (q % 2) * 0.6), s * 0.3, (0.5 + 0.5 * Math.sin(t * 6 + q)) * rk, t + q); }
      // midnight: fireworks + confetti burst
      const bt = t - fa - 0.35;
      if (bt > 0) { [[0.25, 0.3, 0], [0.72, 0.24, 0.25], [0.5, 0.18, 0.5]].forEach(([fx, fy, d], q) => { const ft = bt - d; if (ft < 0 || ft > 1.6) return; const R = H * 0.16 * ease(ft / 0.8), a = clamp((1.6 - ft) / 0.8, 0, 1);
          for (let s = 0; s < 18; s++) { const an = s / 18 * Math.PI * 2 + q, col = VSL_CONF[(s + q) % 4]; ctx.strokeStyle = col; ctx.globalAlpha = a; ctx.lineWidth = H * 0.004; ctx.beginPath();
            ctx.moveTo(W * fx + Math.cos(an) * R * 0.55, H * fy + Math.sin(an) * R * 0.55 + ft * ft * H * 0.05); ctx.lineTo(W * fx + Math.cos(an) * R, H * fy + Math.sin(an) * R + ft * ft * H * 0.05); ctx.stroke(); } ctx.globalAlpha = 1; });
        vBurst(ctx, W, H, bt, 70, 3, W * 0.02, H * 0.9, -Math.PI / 3, 0.9, 1.6); vBurst(ctx, W, H, bt, 70, 9, W * 0.98, H * 0.9, -Math.PI * 2 / 3, 0.9, 1.6); }
      vConfetti(ctx, W, H, t, 8, 61, { near: true, alpha: 0.8 });
      pill(ctx, W, B, pr.title_text || 'זה הזמן לפעול', W / 2, H * 0.1, H * 0.06, { alpha: ease((t - 0.05) / 0.3), maxW: W * 0.56 });
      if (t >= ra - 0.05) pill(ctx, W, B, pr.rise_text || 'ב־1.1 מחיר הקרקע עולה', W / 2, H * 0.89, H * 0.052, { accent: true, alpha: ease((t - ra) / 0.3), maxW: W * 0.7 });
    },

    // vslend: closing screen in the page's style: gold gradient lines on navy plates floating in 3D, 3D chevrons pulsing down, confetti bursting
    // from the sides, a sparkling 'עד 31.12' badge beside the arrow. Holds ~5 s after the last word (the logo is a separate 'logo' overlay).
    // props {line1, line2, line2_at, badge_text, burst2_at, marks, side_until, side_dx, side_scale}
    vslend(ctx, g, p, W, H, B) {
      const pr = g.props || {}, t = p.inT, l2 = pr.line2_at ?? 3.8;
      vslBg(ctx, W, H, t); vConfetti(ctx, W, H, t, 40, 13, { far: true, alpha: 0.55 });
      // side_until (s): while the presenter square floats top-right, the plates sit smaller on the left, then glide back to the centre
      const sk = pr.side_until != null ? 1 - ease((t - pr.side_until) / 0.9) : 0;
      ctx.save(); if (sk > 0) { ctx.translate(W / 2 - W * (pr.side_dx ?? 0.14) * sk, H / 2); ctx.scale(1 - (pr.side_scale ?? 0.2) * sk, 1 - (pr.side_scale ?? 0.2) * sk); ctx.translate(-W / 2, -H / 2); }
      const cm = vKey([[0, { x: 220, y: -160, z: -500 }], [3, { x: 60, y: -60, z: -150 }], [12, { x: -140, y: -20, z: 60 }]], t);
      const P = vLook(W, H, { x: cm.x, y: cm.y, z: cm.z, tx: 0, ty: 40, tz: 1300 });
      const k1 = ease((t + 0.3) / 0.7);
      if (k1 > 0) vCard(ctx, P, 0, -250, 1300 + 900 * (1 - k1), 1350, 210, 0.05 * Math.sin(t * 0.9), 0.08 * Math.sin(t * 0.6) + 0.5 * (1 - k1), 0, (cx, w, h) => vPlate(cx, B, w, h, pr.line1 || 'כל המידע נמצא כאן למטה', { size: 0.5 }), 6, { blur: 52, dy: 13, r: 0.28 });
      // chevrons: three gold Vs travelling down and toward the camera, looping
      for (let q = 0; q < 3; q++) { const ph = ((t * 0.9 + q / 3) % 1), y = -40 + ph * 240, z = 1300 - ph * 250, a = Math.sin(ph * Math.PI) * ease((t - 0.5) / 0.4), [ax, ay, s] = P(0, y, z), hw = 110 * s, hh = 55 * s;
        ctx.save(); ctx.globalAlpha = a; ctx.strokeStyle = vGold(ctx, ax - hw, ay - hh, ax + hw, ay + hh); ctx.lineWidth = 26 * s; ctx.lineCap = 'round'; ctx.lineJoin = 'round';
        ctx.beginPath(); ctx.moveTo(ax - hw, ay - hh); ctx.lineTo(ax, ay + hh); ctx.lineTo(ax + hw, ay - hh); ctx.stroke(); ctx.restore(); }
      // the badge beside the arrow
      const bk = ease((t - 0.8) / 0.5);
      if (bk > 0) { const [bx, by, s] = P(-420, 90, 1300); vCard(ctx, P, -430, 90, 1300, 330, 120, 0, 0.12 * Math.sin(t * 1.3), -0.08 + 0.04 * Math.sin(t * 2), (cx, w, h) => {
          cx.save(); cx.globalAlpha *= bk; cx.fillStyle = vGold(cx, 0, 0, w, h); roundRect(cx, 0, 0, w, h, h * 0.3); cx.fill();
          cx.fillStyle = '#222944'; cx.font = font(800, h * 0.5, B.font); cx.direction = 'rtl'; cx.textAlign = 'center'; cx.fillText(pr.badge_text || 'עד 31.12', w / 2, h * 0.67); cx.restore(); }, 3, { color: `rgba(255,214,120,${(0.55 * bk).toFixed(3)})`, blur: 40, r: 0.3 });
        for (let q = 0; q < 3; q++) vSpark(ctx, bx + (q - 1) * 150 * s, by - 80 * s + (q % 2) * 140 * s, H * 0.02, (0.5 + 0.5 * Math.sin(t * 5 + q * 2)) * bk, t + q); }
      const k2 = ease((t - l2) / 0.7);
      if (k2 > 0) vCard(ctx, P, 0, 400, 1300 + 700 * (1 - k2), 1200, 170, 0.04 * Math.sin(t * 0.8), -0.06 * Math.sin(t * 0.7) - 0.4 * (1 - k2), 0, (cx, w, h) => vPlate(cx, B, w, h, pr.line2 || 'אמיר מחכה לכם לפגישה', { size: 0.46, gold: false, fill: '#E3A33B', color: '#222944' }), 6, { blur: 42, dy: 10, r: 0.28 });
      ctx.restore();
      vBurst(ctx, W, H, t - 0.2, 60, 21, -W * 0.02, H * 0.75, -Math.PI / 4, 0.9, 1.7); vBurst(ctx, W, H, t - 0.2, 60, 23, W * 1.02, H * 0.75, -Math.PI * 3 / 4, 0.9, 1.7);
      const b2 = pr.burst2_at ?? l2; vBurst(ctx, W, H, t - b2, 50, 25, -W * 0.02, H * 0.6, -Math.PI / 5, 0.9, 1.5); vBurst(ctx, W, H, t - b2, 50, 27, W * 1.02, H * 0.6, -Math.PI * 4 / 5, 0.9, 1.5);
      vConfetti(ctx, W, H, t, 12, 17, { near: true, alpha: 0.85 });
    },

    // vslbadge (overlay, whole video): a gold 'עד 31.12' tag with a sparkle and a line under it: props.sub (e.g. 'נשארו יחידות אחרונות') or the days left. props {text, sub, end (ISO), days, hide[[a,b]] (seconds from start), x, y}
    vslbadge(ctx, g, p, W, H, B) {
      const pr = g.props || {}, t = p.inT, T = g.start + t; let a = ease(t / 0.5) * (1 - ease(p.outT / 0.3));
      for (const [h0, h1] of pr.hide || []) a *= 1 - Math.min(ease((T - h0) / 0.3), 1 - ease((T - h1) / 0.3));
      if (a <= 0.01) return;
      const d = vslDaysLeft(pr), px = H * 0.042, x = W * (pr.x ?? 0.03), y = H * (pr.y ?? 0.045);
      ctx.save(); ctx.globalAlpha = a; ctx.font = font(800, px, B.font); ctx.direction = 'rtl';
      const txt = pr.text || 'עד 31.12', tw = ctx.measureText(txt).width, bw = tw + px * 1.6, bh = px * 1.55, gl = 0.5 + 0.5 * Math.sin(t * 2.4);
      ctx.shadowColor = `rgba(255,210,110,${0.35 + 0.35 * gl})`; ctx.shadowBlur = px * (0.6 + 0.6 * gl); ctx.fillStyle = vGold(ctx, x, y, x + bw, y + bh); roundRect(ctx, x, y, bw, bh, bh / 2); ctx.fill(); ctx.shadowColor = 'transparent';
      ctx.save(); ctx.beginPath(); roundRect(ctx, x, y, bw, bh, bh / 2); ctx.clip(); const sx = x - bw + ((t * 0.45) % 1.6) * bw * 2; const sh = ctx.createLinearGradient(sx, 0, sx + bw * 0.35, 0);
      sh.addColorStop(0, 'rgba(255,255,255,0)'); sh.addColorStop(0.5, 'rgba(255,255,255,0.55)'); sh.addColorStop(1, 'rgba(255,255,255,0)'); ctx.fillStyle = sh; ctx.fillRect(x, y, bw, bh); ctx.restore();
      ctx.fillStyle = '#222944'; ctx.textAlign = 'center'; ctx.fillText(txt, x + bw / 2, y + bh * 0.68);
      vSpark(ctx, x + bw - px * 0.1, y + px * 0.1, px * 0.55, 0.6 + 0.4 * Math.sin(t * 5), t);
      const s2t = pr.sub || (d != null ? `נשארו ${d} ימים` : null);
      if (s2t) { const s2 = s2t, p2 = px * 0.72; ctx.font = font(600, p2, B.font); const w2 = ctx.measureText(s2).width + p2 * 1.2, h2 = p2 * 1.5;
        ctx.fillStyle = 'rgba(28,32,52,0.94)'; const sx2 = Math.max(x, x + (bw - w2) / 2); roundRect(ctx, sx2, y + bh + px * 0.25, w2, h2, h2 / 2); ctx.fill(); ctx.fillStyle = '#ffffff'; ctx.fillText(s2, sx2 + w2 / 2, y + bh + px * 0.25 + h2 * 0.68); }
      ctx.restore();
    },
    // vslchip (overlay): a small pill; '{n}' in the text is replaced by props.units_left (e.g. '{n} יחידות אחרונות' — update units_left to 10 later)
    // props {text, units_left, x, y (fractions), align (right|left|center), size (fraction of H), accent}
    vslchip(ctx, g, p, W, H, B) {
      const pr = g.props || {}, a = ease(p.inT / 0.4) * (1 - ease(p.outT / 0.3)); if (a <= 0) return;
      const txt = String(pr.text || '{n} יחידות אחרונות').replace('{n}', pr.units_left != null ? pr.units_left : 12);
      pill(ctx, W, B, txt, W * (pr.x ?? 0.03), H * (pr.y ?? 0.2), H * (pr.size || 0.034), { align: pr.align || 'left', accent: pr.accent, alpha: a, maxW: W * 0.4 });
    },
    // logo: the official file (never redrawn). props {src, h (fraction of the height, ≥ 120 px), x, y (fractions, top-left corner)}
    logo(ctx, g, p, W, H, B) {
      const img = graphicImages.get(g.props.src); if (!img || !img.naturalWidth) return;
      const a = ease(p.inT / 0.5) * (1 - ease(p.outT / 0.3));
      const h = Math.max(120, H * (g.props.h || 0.12)), w = h * img.naturalWidth / img.naturalHeight;
      const x = W * (g.props.x == null ? 0.07 : g.props.x), y = H * (g.props.y == null ? 0.05 : g.props.y) + (1 - a) * W * 0.02;
      ctx.save(); ctx.globalAlpha = a; ctx.drawImage(img, x, y, w, h); ctx.restore();
    },
    wordmark(ctx, g, p, W, H, B) {
      const a = ease(p.inT / 0.4) * (1 - ease(p.outT / 0.3));
      ctx.globalAlpha = a * 0.95;
      const s = W * 0.16; const x = W * 0.06, y = H * 0.06;
      ctx.fillStyle = B.navy; roundRect(ctx, x, y, s, s * 0.5, s * 0.08); ctx.fill();
      ctx.fillStyle = '#ffffff'; ctx.font = font(440, s * 0.2, B.font); ctx.textAlign = 'center'; ctx.direction = 'rtl';
      ctx.fillText(g.props.text || 'צמרות', x + s / 2, y + s * 0.32);
      ctx.globalAlpha = 1;
    },
  };

  function drawCaption(ctx, cap, W, H, B) {
    ctx.font = font(440, W * 0.052, B.font); ctx.textAlign = 'center'; ctx.direction = 'rtl';
    const lines = wrapLines(ctx, cap.text, W * 0.8).slice(0, 2);
    const lh = W * 0.066, padX = W * 0.035, padY = W * 0.018;
    const maxW = Math.max(...lines.map((l) => ctx.measureText(l).width));
    const boxH = lines.length * lh + padY * 2, y = H * 0.8 - boxH;
    ctx.fillStyle = 'rgba(28,28,26,0.72)';
    roundRect(ctx, (W - maxW) / 2 - padX, y, maxW + padX * 2, boxH, W * 0.02); ctx.fill();
    ctx.fillStyle = '#ffffff';
    lines.forEach((l, i) => ctx.fillText(l, W / 2, y + padY + lh * (i + 0.78)));
  }

  function drawFrame(ctx, tl, t, media, opts) {
    const W = tl.width, H = tl.height, B = Object.assign({}, DEFAULT_BRAND, tl.brand || {});
    ctx.save();
    ctx.fillStyle = B.navy; ctx.fillRect(0, 0, W, H);
    const clips = activeAt(tl.clips, t);
    for (const c of clips.filter((c) => (c.track === 'main' || !c.track) && !(c.frame && t - c.start >= c.frame.at))) drawClip(ctx, c, t, media, W, H);
    for (const c of clips.filter((c) => c.track === 'broll')) {
      const fadeIn = clamp((t - c.start) / 0.15, 0, 1), fadeOut = clamp((c.end - t) / 0.15, 0, 1);
      ctx.globalAlpha = Math.min(fadeIn, fadeOut); drawClip(ctx, c, t, media, W, H); ctx.globalAlpha = 1;
    }
    const big = activeAt(tl.graphics, t).filter((g) => g.template === 'stat' || g.template === 'cta')
      .reduce((m, g) => Math.max(m, clamp((t - g.start) / 0.3, 0, 1) * clamp((g.end - t) / 0.3, 0, 1)), 0);
    const SCENES = { dial: 1, steps: 1, compare: 1, checklist: 1, trend: 1, island: 1, field: 1, map: 1, world: 1, market: 1, ambient: 1, cards: 1, gap: 1, shore: 1, scarcity: 1, rawmaterial: 1, nohassle: 1, checks3: 1, site3d: 1, coastmap: 1, coastbuild: 1, deal: 1, centermap: 1, opener3d: 1, rhopener: 1, rhgrow: 1, rhraw: 1, rhpop: 1, rhchecks: 1, rhjourney: 1, rhcity: 1, rhcity2: 1, rhresults: 1, rhfuture: 1, rhchat: 1, rhvalue: 1, vslcliche: 1, vslcoast: 1, vslgap: 1, vslrealpage: 1, vslrealpage2: 1, vslprice: 1, vslend: 1, vslfinale: 1, flstock: 1, flswap: 1, flplan: 1, fljump: 1, flfolder: 1, flcta: 1, flend: 1, fwlive: 1, fwcta: 1, kitfs: 1 };
    const gfx = activeAt(tl.graphics, t);
    const draw = (g) => { const fn = TEMPLATES[g.template]; if (fn) fn(ctx, g, { inT: t - g.start, outT: Math.max(0, t - (g.end - 0.4)) }, W, H, B); };
    gfx.filter((g) => SCENES[g.template]).forEach(draw);          // full-screen scenes sit under the presenter window
    for (const c of clips.filter((c) => c.track === 'pip')) drawPip(ctx, c, t, media, W, H, B, big);
    for (const c of clips.filter((c) => c.frame && t - c.start >= c.frame.at)) drawFramed(ctx, c, t, media, W, H);
    for (const g of gfx.filter((g) => !SCENES[g.template])) {
      const fn = TEMPLATES[g.template];
      if (fn) fn(ctx, g, { inT: t - g.start, outT: Math.max(0, t - (g.end - 0.4)) }, W, H, B);
    }
    if (!opts || opts.captions !== false) {
      const cap = activeAt(tl.captions, t)[0];
      if (cap) drawCaption(ctx, cap, W, H, B);
    }
    ctx.restore();
  }

  // ---------- audio ----------
  async function decodeAll(tl, ac) {
    const out = new Map();
    const srcs = [...(tl.audio || []).map((a) => a.src), tl.music && tl.music.src].filter(Boolean);
    for (const s of new Set(srcs)) {
      try { const buf = await (await fetch(s)).arrayBuffer(); out.set(s, await ac.decodeAudioData(buf)); } catch (e) { /* missing file: silent */ }
    }
    return out;
  }

  function scheduleMix(ac, tl, buffers, from, dest) {
    const nodes = [];
    const now = ac.currentTime;
    const speech = [];
    for (const a of tl.audio || []) {
      const b = buffers.get(a.src); if (!b) continue;
      const end = a.start + b.duration; if (end <= from) continue;
      speech.push([a.start, end]);
      const src = ac.createBufferSource(); src.buffer = b;
      const gain = ac.createGain(); gain.gain.value = a.volume == null ? 1 : a.volume;
      src.connect(gain).connect(dest);
      const offset = Math.max(0, from - a.start);
      src.start(now + Math.max(0, a.start - from), offset);
      nodes.push(src);
    }
    if (tl.music && buffers.get(tl.music.src)) {
      const b = buffers.get(tl.music.src);
      const src = ac.createBufferSource(); src.buffer = b; src.loop = true;
      const gain = ac.createGain(); const base = tl.music.volume == null ? 0.18 : tl.music.volume;
      const duck = tl.music.duck == null ? 0.45 : tl.music.duck;
      gain.gain.setValueAtTime(base, now);
      for (const [s, e] of speech) {
        if (e <= from) continue;
        const ts = now + Math.max(0, s - from), te = now + Math.max(0, e - from);
        gain.gain.setTargetAtTime(base * duck, ts, 0.08); gain.gain.setTargetAtTime(base, te, 0.25);
      }
      const total = tl.duration - from;
      gain.gain.setTargetAtTime(0, now + Math.max(0, total - 1.2), 0.4);
      src.connect(gain).connect(dest);
      src.start(now, from % b.duration);
      nodes.push(src);
    }
    return nodes;
  }

  // ---------- preview player ----------
  class Player {
    constructor(canvas, onTime) { this.canvas = canvas; this.ctx = canvas.getContext('2d'); this.onTime = onTime; this.t = 0; this.playing = false; this.tl = null; this.media = null; this.ac = null; this.buffers = null; this.nodes = []; }
    async load(tl) {
      if (this.dead) return;
      this.stop(); this.tl = tl;
      this.canvas.width = tl.width; this.canvas.height = tl.height;
      if (document.fonts) { try { await document.fonts.load(`440 40px "${(tl.brand && tl.brand.font) || 'Fb Monopoly'}"`); await document.fonts.load(`200 40px "${(tl.brand && tl.brand.font) || 'Fb Monopoly'}"`); } catch (e) { /* fallback font */ } }
      const media = await loadMedia(tl);
      if (this.dead || this.tl !== tl) return;          // a newer load or a destroy won the race
      this.media = media;
      this.buffers = null;
      await this.seek(Math.min(this.t, tl.duration));
    }
    async seek(t) {
      if (this.dead) return;
      this.t = clamp(t, 0, this.tl ? this.tl.duration : 0);
      if (!this.tl || !this.media) return;
      const was = this.playing; if (was) this.pause();
      await seekAll(this.tl, this.media, this.t);
      drawFrame(this.ctx, this.tl, this.t, this.media);
      this.onTime && this.onTime(this.t);
      if (was) this.play();
    }
    // play() waits for audio before it starts. Every pause()/destroy() bumps the token, so a play
    // that is still waiting gives up instead of starting sound nobody can stop.
    async play() {
      if (this.dead || !this.tl || !this.media || this.playing || this.starting) return;
      const tok = this.tok = (this.tok || 0) + 1; this.starting = true;
      try {
        if (this.t >= this.tl.duration - 0.05) { this.t = 0; await seekAll(this.tl, this.media, 0); }
        this.ac = this.ac || new AudioContext();
        if (this.ac.state === 'suspended') await this.ac.resume();
        if (!this.buffers) { const tl = this.tl, b = await decodeAll(tl, this.ac); if (this.tl === tl) this.buffers = b; }
      } finally { this.starting = false; }
      if (this.dead || this.tok !== tok || this.playing || !this.buffers) return;
      this.playing = true;
      this.startedAt = performance.now(); this.from = this.t;
      if (!this.master) { this.master = this.ac.createGain(); this.master.connect(this.ac.destination); }
      this.master.gain.value = this.muted ? 0 : 1;
      this.nodes = scheduleMix(this.ac, this.tl, this.buffers, this.from, this.master);
      const tick = () => {
        if (!this.playing) return;
        if (!this.canvas.isConnected) { this.pause(); return; }     // the page went away: never keep playing unseen
        this.t = this.from + (performance.now() - this.startedAt) / 1000;
        if (this.t >= this.tl.duration) { this.t = this.tl.duration; this.pause(); drawFrame(this.ctx, this.tl, this.t, this.media); this.onTime && this.onTime(this.t); return; }
        let ready = true;
        for (const c of this.tl.clips) {
          if (c.type !== 'video') continue;
          const v = this.media.videos.get(c.id); if (!v) continue;
          const active = this.t >= c.start && this.t < c.end;
          if (active) {
            const rate = c.speed || 1; if (Math.abs(v.playbackRate - rate) > 0.001) v.playbackRate = rate;   // slowed clips really play slower (no drift → no snap-back jumps)
            const want = srcTime(c, this.t), endAt = (v.duration || 1e9) - 0.06;
            if (want >= endAt) { if (!v.paused) v.pause(); if (Math.abs(v.currentTime - endAt) > 0.1) v.currentTime = endAt; }   // hold the last frame
            else if (v.paused) { if (Math.abs(v.currentTime - want) > 0.15) v.currentTime = want; v.play().catch(() => {}); }
            else if (Math.abs(v.currentTime - want) > 0.25) v.currentTime = want;
            if (v.readyState < 2 || v.seeking) ready = false;
          } else {
            if (!v.paused) v.pause();
            // pre-roll: park the next clip on its first frame so it is ready when it starts
            const lead = c.start - this.t;
            if (lead > 0 && lead < 1.2 && Math.abs(v.currentTime - (c.in || 0)) > 0.1 && !v.seeking) v.currentTime = c.in || 0;
          }
        }
        if (ready) drawFrame(this.ctx, this.tl, this.t, this.media);   // otherwise keep the last good frame instead of flashing the background
        this.onTime && this.onTime(this.t);
        this.raf = requestAnimationFrame(tick);
      };
      this.raf = requestAnimationFrame(tick);
    }
    pause() {
      this.tok = (this.tok || 0) + 1;
      this.playing = false; cancelAnimationFrame(this.raf);
      for (const n of this.nodes) { try { n.stop(); } catch (e) { /* already stopped */ } }
      this.nodes = [];
      if (this.media) for (const v of this.media.videos.values()) v.pause();
    }
    stop() { this.pause(); }
    destroy() {
      this.pause(); this.dead = true;
      if (this.media) for (const v of this.media.videos.values()) { try { v.removeAttribute('src'); v.load(); } catch (e) { /* ignore */ } }
      if (this.ac) { try { this.ac.close(); } catch (e) { /* ignore */ } }
    }
    setMuted(m) { this.muted = !!m; if (this.master) this.master.gain.value = this.muted ? 0 : 1; }
  }

  // ---------- final render (WebCodecs + mp4-muxer) ----------
  async function pickVideoCodec(w, h, fps, bitrate) {
    const opts = [
      { codec: 'avc1.640033', mux: 'avc' }, { codec: 'avc1.4d0033', mux: 'avc' }, { codec: 'avc1.42003e', mux: 'avc' },
      { codec: 'vp09.00.50.08', mux: 'vp9' },
    ];
    for (const o of opts) {
      const cfg = { codec: o.codec, width: w, height: h, bitrate: bitrate || 9_000_000, framerate: fps };
      if (o.mux === 'avc') cfg.avc = { format: 'avc' };
      try { const s = await VideoEncoder.isConfigSupported(cfg); if (s.supported) return { cfg, mux: o.mux }; } catch (e) { /* try next */ }
    }
    return null;
  }
  async function pickAudioCodec() {
    for (const o of [{ codec: 'mp4a.40.2', mux: 'aac' }, { codec: 'opus', mux: 'opus' }]) {
      const cfg = { codec: o.codec, sampleRate: 48000, numberOfChannels: 2, bitrate: 160000 };
      try { const s = await AudioEncoder.isConfigSupported(cfg); if (s.supported) return { cfg, mux: o.mux }; } catch (e) { /* try next */ }
    }
    return null;
  }

  // opts.bitrate: video bits/s (default 9 Mb/s); opts.watermark: a small label burned into every frame (review copies)
  // a macrotask yield that background throttling does not delay (unlike setTimeout)
  function yieldNow() {
    return new Promise((r) => { const ch = new MessageChannel(); ch.port1.onmessage = () => { ch.port1.close(); r(); }; ch.port2.postMessage(0); });
  }
  // resolve once the encoder queue is at or below `low`, driven by its dequeue event
  async function drainEncoder(venc, low) {
    if ('ondequeue' in venc) {
      await new Promise((r) => {
        const on = () => { if (venc.encodeQueueSize <= low) { venc.removeEventListener('dequeue', on); r(); } };
        venc.addEventListener('dequeue', on); on();
      });
    } else {
      while (venc.encodeQueueSize > low) await yieldNow();
    }
  }

  async function render(tl, { onProgress, signal, bitrate, watermark } = {}) {
    if (typeof VideoEncoder === 'undefined') throw new Error('הדפדפן הזה לא תומך ברינדור. צריך את אפליקציית Claude למחשב או כרום.');
    if (typeof Mp4Muxer === 'undefined') throw new Error('ספריית הקידוד לא נטענה');
    const W = tl.width, H = tl.height, fps = tl.fps || 30;
    const vc = await pickVideoCodec(W, H, fps, bitrate);
    if (!vc) throw new Error('אין מקודד וידאו זמין במחשב הזה');
    const acod = await pickAudioCodec();
    const canvas = document.createElement('canvas'); canvas.width = W; canvas.height = H;
    const ctx = canvas.getContext('2d', { willReadFrequently: false });
    if (document.fonts) { try { await document.fonts.load(`440 40px "Fb Monopoly"`); await document.fonts.load(`200 40px "Fb Monopoly"`); } catch (e) { /* fallback */ } }
    const media = await loadMedia(tl);
    const target = new Mp4Muxer.ArrayBufferTarget();
    const muxCfg = { target, video: { codec: vc.mux, width: W, height: H, frameRate: fps }, fastStart: 'in-memory', firstTimestampBehavior: 'offset' };
    if (acod) muxCfg.audio = { codec: acod.mux, sampleRate: 48000, numberOfChannels: 2 };
    const muxer = new Mp4Muxer.Muxer(muxCfg);
    let encErr = null;
    const venc = new VideoEncoder({ output: (chunk, meta) => muxer.addVideoChunk(chunk, meta), error: (e) => { encErr = e; } });
    venc.configure(vc.cfg);
    const total = Math.ceil(tl.duration * fps);
    for (let f = 0; f < total; f++) {
      if (signal && signal.aborted) throw new Error('הרינדור בוטל');
      if (encErr) throw encErr;
      const t = f / fps;
      await seekAll(tl, media, t);
      drawFrame(ctx, tl, t, media);
      if (watermark) {
        ctx.save(); ctx.font = font(440, W * 0.03, 'Fb Monopoly'); ctx.direction = 'rtl'; ctx.textAlign = 'center';
        const tw = ctx.measureText(watermark).width, bw = tw + W * 0.05, bh = W * 0.055, x = W - W * 0.04 - bw, y = H - W * 0.04 - bh;
        ctx.globalAlpha = 0.85; ctx.fillStyle = 'rgba(20,24,40,0.75)'; roundRect(ctx, x, y, bw, bh, bh / 2); ctx.fill();
        ctx.fillStyle = '#ffffff'; ctx.fillText(watermark, x + bw / 2, y + bh * 0.68); ctx.restore();
      }
      const frame = new VideoFrame(canvas, { timestamp: Math.round(f * 1e6 / fps), duration: Math.round(1e6 / fps) });
      venc.encode(frame, { keyFrame: f % (fps * 2) === 0 });
      frame.close();
      // wait for the encoder without timers: a hidden or minimized window throttles setTimeout
      // to about once a minute, which made background renders crawl at a frame every few seconds
      if (venc.encodeQueueSize > 8) await drainEncoder(venc, 4);
      else if (f % 15 === 0) await yieldNow();
      if (onProgress && f % 5 === 0) onProgress(0.9 * f / total, `פריים ${f + 1} מתוך ${total}`);
    }
    await venc.flush(); venc.close();
    if (acod) {
      onProgress && onProgress(0.92, 'מערבב קול');
      const sr = 48000, len = Math.ceil(tl.duration * sr);
      const oac = new OfflineAudioContext(2, len, sr);
      const buffers = await decodeAll(tl, oac);
      scheduleMix(oac, tl, buffers, 0, oac.destination);
      const mixed = await oac.startRendering();
      const aenc = new AudioEncoder({ output: (chunk, meta) => muxer.addAudioChunk(chunk, meta), error: (e) => { encErr = e; } });
      aenc.configure(acod.cfg);
      const L = mixed.getChannelData(0), R = mixed.getChannelData(1), step = 1024;
      for (let i = 0; i < len; i += step) {
        const n = Math.min(step, len - i);
        const data = new Float32Array(n * 2); data.set(L.subarray(i, i + n), 0); data.set(R.subarray(i, i + n), n);
        const ad = new AudioData({ format: 'f32-planar', sampleRate: sr, numberOfFrames: n, numberOfChannels: 2, timestamp: Math.round(i * 1e6 / sr), data });
        aenc.encode(ad); ad.close();
      }
      await aenc.flush(); aenc.close();
      if (encErr) throw encErr;
    }
    muxer.finalize();
    onProgress && onProgress(1, 'הסתיים');
    return { bytes: new Uint8Array(target.buffer), codec: vc.cfg.codec, audio: acod ? acod.cfg.codec : null };
  }

  window.ZStudioEngine = { drawFrame, loadMedia, seekAll, Player, render, TEMPLATES, DEFAULT_BRAND };
})();
