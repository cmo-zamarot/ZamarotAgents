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
  async function loadMedia(tl) {
    const media = { videos: new Map(), images: new Map() };
    const jobs = [];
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

  function srcTime(c, t) { return (c.in || 0) + (t - c.start); }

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

  function drawClip(ctx, c, t, media, W, H) {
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
  function drawPip(ctx, c, t, media, W, H, B, hide) {
    const v = c.type === 'image' ? media.images.get(c.src) : media.videos.get(c.id);
    const nw = c.type === 'image' ? v && v.naturalWidth : v && v.readyState >= 2 && v.videoWidth;
    const nh = c.type === 'image' ? v && v.naturalHeight : v && v.videoHeight;
    if (!nw || !nh) return;
    const inA = ease(clamp((t - c.start) / 0.35, 0, 1)), outA = ease(clamp((c.end - t) / 0.3, 0, 1));
    const a = Math.min(inA, outA) * (1 - hide);
    if (a <= 0.01) return;
    const w = W * 0.36, h = w * 1.22, x = W * 0.06, y = H * 0.16, r = W * 0.03;
    const sc = 0.92 + 0.08 * a;
    ctx.save(); ctx.globalAlpha = a;
    ctx.translate(x + w / 2, y + h / 2); ctx.scale(sc, sc); ctx.translate(-(x + w / 2), -(y + h / 2));
    ctx.shadowColor = 'rgba(0,0,0,0.35)'; ctx.shadowBlur = W * 0.03; ctx.shadowOffsetY = W * 0.008;
    ctx.fillStyle = '#ffffff'; roundRect(ctx, x - W * 0.006, y - W * 0.006, w + W * 0.012, h + W * 0.012, r + W * 0.006); ctx.fill();
    ctx.shadowColor = 'transparent';
    ctx.save(); roundRect(ctx, x, y, w, h, r); ctx.clip();
    const s = Math.max(w / nw, h / nh) * 1.6;           // crop in: head and shoulders
    const dw = nw * s, dh = nh * s;
    ctx.drawImage(v, x + (w - dw) / 2, y - dh * 0.15, dw, dh);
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
        ctx.fillStyle = '#ffffff'; ctx.font = font(440, W * 0.07, B.font);
        wrapLines(ctx, g.props.headline, W * 0.82).slice(0, 3).forEach((l, i) => ctx.fillText(l, W / 2, H * 0.4 + i * W * 0.085));
      }
      const label = g.props.button || '';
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
    tag(ctx, g, p, W, H, B) {
      const a = ease(p.inT / 0.4) * (1 - ease(p.outT / 0.3));
      ctx.globalAlpha = a;
      ctx.font = font(440, W * 0.038, B.font); ctx.direction = 'rtl'; ctx.textAlign = 'center';
      const label = g.props.text || ''; const tw = ctx.measureText(label).width;
      const bw = tw + W * 0.08, bh = W * 0.075, x = W - W * 0.07 - bw, y = H * 0.1;
      ctx.fillStyle = B.navy; roundRect(ctx, x, y, bw, bh, bh / 2); ctx.fill();
      ctx.fillStyle = '#ffffff'; ctx.fillText(label, x + bw / 2, y + bh * 0.66);
      ctx.globalAlpha = 1;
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
    const boxH = lines.length * lh + padY * 2, y = H * 0.7 - boxH;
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
    for (const c of clips.filter((c) => c.track === 'main' || !c.track)) drawClip(ctx, c, t, media, W, H);
    for (const c of clips.filter((c) => c.track === 'broll')) {
      const fadeIn = clamp((t - c.start) / 0.15, 0, 1), fadeOut = clamp((c.end - t) / 0.15, 0, 1);
      ctx.globalAlpha = Math.min(fadeIn, fadeOut); drawClip(ctx, c, t, media, W, H); ctx.globalAlpha = 1;
    }
    const big = activeAt(tl.graphics, t).filter((g) => g.template === 'stat' || g.template === 'cta')
      .reduce((m, g) => Math.max(m, clamp((t - g.start) / 0.3, 0, 1) * clamp((g.end - t) / 0.3, 0, 1)), 0);
    for (const c of clips.filter((c) => c.track === 'pip')) drawPip(ctx, c, t, media, W, H, B, big);
    for (const g of activeAt(tl.graphics, t)) {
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
      this.stop(); this.tl = tl;
      this.canvas.width = tl.width; this.canvas.height = tl.height;
      if (document.fonts) { try { await document.fonts.load(`440 40px "${(tl.brand && tl.brand.font) || 'Fb Monopoly'}"`); await document.fonts.load(`200 40px "${(tl.brand && tl.brand.font) || 'Fb Monopoly'}"`); } catch (e) { /* fallback font */ } }
      this.media = await loadMedia(tl);
      this.buffers = null;
      await this.seek(Math.min(this.t, tl.duration));
    }
    async seek(t) {
      this.t = clamp(t, 0, this.tl ? this.tl.duration : 0);
      if (!this.tl) return;
      const was = this.playing; if (was) this.pause();
      await seekAll(this.tl, this.media, this.t);
      drawFrame(this.ctx, this.tl, this.t, this.media);
      this.onTime && this.onTime(this.t);
      if (was) this.play();
    }
    async play() {
      if (!this.tl || this.playing) return;
      if (this.t >= this.tl.duration - 0.05) await this.seek(0);
      this.ac = this.ac || new AudioContext();
      if (this.ac.state === 'suspended') await this.ac.resume();
      if (!this.buffers) this.buffers = await decodeAll(this.tl, this.ac);
      this.playing = true;
      this.startedAt = performance.now(); this.from = this.t;
      this.nodes = scheduleMix(this.ac, this.tl, this.buffers, this.from, this.ac.destination);
      const tick = () => {
        if (!this.playing) return;
        this.t = this.from + (performance.now() - this.startedAt) / 1000;
        if (this.t >= this.tl.duration) { this.t = this.tl.duration; this.pause(); drawFrame(this.ctx, this.tl, this.t, this.media); this.onTime && this.onTime(this.t); return; }
        for (const c of this.tl.clips) {
          if (c.type !== 'video') continue;
          const v = this.media.videos.get(c.id); if (!v) continue;
          const active = this.t >= c.start && this.t < c.end;
          if (active) {
            const want = srcTime(c, this.t);
            if (v.paused) { v.currentTime = want; v.play().catch(() => {}); }
            else if (Math.abs(v.currentTime - want) > 0.2) v.currentTime = want;
          } else if (!v.paused) v.pause();
        }
        drawFrame(this.ctx, this.tl, this.t, this.media);
        this.onTime && this.onTime(this.t);
        this.raf = requestAnimationFrame(tick);
      };
      this.raf = requestAnimationFrame(tick);
    }
    pause() {
      this.playing = false; cancelAnimationFrame(this.raf);
      for (const n of this.nodes) { try { n.stop(); } catch (e) { /* already stopped */ } }
      this.nodes = [];
      if (this.media) for (const v of this.media.videos.values()) v.pause();
    }
    stop() { this.pause(); }
  }

  // ---------- final render (WebCodecs + mp4-muxer) ----------
  async function pickVideoCodec(w, h, fps) {
    const opts = [
      { codec: 'avc1.640033', mux: 'avc' }, { codec: 'avc1.4d0033', mux: 'avc' }, { codec: 'avc1.42003e', mux: 'avc' },
      { codec: 'vp09.00.50.08', mux: 'vp9' },
    ];
    for (const o of opts) {
      const cfg = { codec: o.codec, width: w, height: h, bitrate: 9_000_000, framerate: fps };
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

  async function render(tl, { onProgress, signal } = {}) {
    if (typeof VideoEncoder === 'undefined') throw new Error('הדפדפן הזה לא תומך ברינדור. צריך את אפליקציית Claude למחשב או כרום.');
    if (typeof Mp4Muxer === 'undefined') throw new Error('ספריית הקידוד לא נטענה');
    const W = tl.width, H = tl.height, fps = tl.fps || 30;
    const vc = await pickVideoCodec(W, H, fps);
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
      const frame = new VideoFrame(canvas, { timestamp: Math.round(f * 1e6 / fps), duration: Math.round(1e6 / fps) });
      venc.encode(frame, { keyFrame: f % (fps * 2) === 0 });
      frame.close();
      while (venc.encodeQueueSize > 8) await new Promise((r) => setTimeout(r, 5));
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
