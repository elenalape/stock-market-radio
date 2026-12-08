(() => {
  'use strict';
  // ------------------------------------------------------------------ helpers
  const $ = s => document.querySelector(s);
  const clamp = (v, a, b) => Math.max(a, Math.min(b, v));
  const sleep = ms => new Promise(r => setTimeout(r, ms));
  const hash = str => { let h = 2166136261; for (const c of str) { h ^= c.charCodeAt(0); h = Math.imul(h, 16777619); } return h >>> 0; };
  const money = p => p >= 10000 ? p.toLocaleString('en-US', { maximumFractionDigits: 0 }) : p >= 1 ? p.toFixed(2) : p.toPrecision(4);
  const mmss = s => Math.floor(s / 60) + ':' + String(Math.floor(s % 60)).padStart(2, '0');
  const rgba = (hex, a) => { const n = parseInt(hex.slice(1), 16); return `rgba(${n >> 16},${n >> 8 & 255},${n & 255},${a})`; };
  const C = { text: '#f0e7d8', muted: '#a3978a', dim: '#6d6358', line: '#2f2922', amber: '#ffb23e', up: '#5fcf9a', down: '#ff6b5e' };
  const MONO = '"SF Mono", ui-monospace, Menlo, Consolas, monospace';
  const SERIF = '"Iowan Old Style", Palatino, Georgia, serif';
  const COLORS = { breakout: '#ffb23e', climb: '#7ed9a4', drift: '#93a5b8', chop: '#b693ff', bleed: '#6aa6e8', selloff: '#ff5a4d' };

  const utcDay = (off = 0) => new Date(Date.now() + off * 864e5).toISOString().slice(0, 10);
  const addDays = (d, n) => { const x = new Date(d + 'T12:00:00Z'); x.setUTCDate(x.getUTCDate() + n); return x.toISOString().slice(0, 10); };
  const weekday = d => new Date(d + 'T12:00:00Z').getUTCDay();
  const isWeekend = d => weekday(d) === 0 || weekday(d) === 6;
  const niceDay = d => new Date(d + 'T12:00:00Z').toLocaleDateString('en-GB', { weekday: 'short', day: 'numeric', month: 'short', year: 'numeric', timeZone: 'UTC' });
  const lastWeekday = d => { while (isWeekend(d)) d = addDays(d, -1); return d; };

  // Where the broadcast comes from. Empty: the local server renders on demand (development).
  // Set: plain files written by the transmitter (server/broadcast.py) and served by a CDN, the same for every listener.
  const qMedia = new URLSearchParams(location.search).get('media') || '';
  const MEDIA = ((/^\/[^\/]/.test(qMedia) ? qMedia : '') || window.RADIO_MEDIA || '').replace(/\/$/, '');
  const LV = { clips: new Map(), at: 0, beat: 0 };  // live manifest, broadcast mode
  const FEATURED = ['BTC|2022-11-08', 'NVDA|2026-11-20', 'ETH|2022-09-15'];     // storied sessions shown as chips, in this order
  const LIBPATH = 'lib/v1', LIB_WINDOW = 5;
  const ASOF = Number(new URLSearchParams(location.search).get('asof')) || 0;      // testing: run live stock radio as if it were this moment (ms)
  const SF = { sym: '', d: null, at: 0, p: null };       // stock market data, from our own /api/market   // the clip library live radio plays from (server/broadcast.py `library`)
  const LB = { sym: '', idx: null, moods: new Map(), segs: new Map(), reading: null };
  let API = false;                                   // a transmitter is reachable at /api and writes what doesn't exist yet
  const sesQ = () => `symbol=${S.sym}&date=${S.date}&speed=${S.speed}`;
  const apiJson = async url => {
    const r = await fetch(url, { cache: 'no-store' });
    const d = await r.json().catch(() => ({}));
    if (!r.ok) { const e = new Error(d.detail || 'The transmitter is not answering.'); e.status = r.status; throw e; }
    return d;
  };

  // ------------------------------------------------------------------ state
  let CFG = null;
  const S = {
    sym: 'BTC', date: utcDay(-1), mode: 'replay', speed: 30, spoilers: false, playing: false,
    k: [], N: 0, stats: null, clips: [], audio: [], base: '', per: 1, tracks: [], liveTracks: [], t: 0,
    error: null, loading: true, offset: 0, extra: 0, rw: 0, ylo: 0, yhi: 1, snap: true, lastKey: '', tok: 0,
  };
  const st = () => CFG.stations[S.sym] || { name: S.sym, kind: 'stock', freq: (88 + (hash(S.sym) % 200) / 10).toFixed(1), bpm: 118, flavor: 'Electronic', genre: 'Genre: Electronic', custom: true };
  const wallNow = () => (Date.now() + S.offset) / 1000;
  const liveL = () => S.liveL || CFG.liveClipSeconds || CFG.clipSeconds;      // live clips can be longer than replay clips
  const lagSeconds = () => liveL() + CFG.liveDelay + S.extra + S.rw;      // S.rw: seconds rewound behind live
  const archived = (sym, date) => CFG.sessions.find(x => x.t === sym && (!date || x.date === date) && (!MEDIA || x.speeds));

  let fmt = new Intl.DateTimeFormat('en-GB', { hour: '2-digit', minute: '2-digit', hourCycle: 'h23', timeZone: 'UTC' });
  const hhmm = m => S.k.length ? fmt.format(S.k[0].t + Math.floor(m) * 60000) : '--:--';

  // ------------------------------------------------------------------ player
  // One clip = pre-roll (the tail of the previous clip, re-rendered) + main + post-roll.
  // Consecutive clips overlap on the pre-roll and are crossfaded linearly there, because both
  // sides are the same audio. If nothing follows, a clip rides its post-roll out instead of stopping dead.
  const P = {
    ac: null, master: null, analyser: null, gen: 0, origin: 0, stalled: true, hold: 0, next: 0,
    ids: new Map(), bufs: new Map(), sched: [], last: null, lastMeta: null, bkey: '', busy: false,

    init() {
      if (this.ac) return;
      const AC = window.AudioContext || window.webkitAudioContext;
      this.ac = new AC({ sampleRate: 44100 });
      this.master = this.ac.createGain(); this.master.gain.value = +$('#vol').value;
      this.analyser = this.ac.createAnalyser(); this.analyser.fftSize = 256; this.analyser.smoothingTimeConstant = .82;
      this.master.connect(this.analyser); this.analyser.connect(this.ac.destination);
    },
    stopAll(fade = .08) {
      if (!this.ac) return;
      const now = this.ac.currentTime;
      for (const s of this.sched) {
        try { s.gain.gain.cancelScheduledValues(now); s.gain.gain.setValueAtTime(s.gain.gain.value, now); s.gain.gain.linearRampToValueAtTime(0, now + fade); s.src.stop(now + fade + .02); } catch (e) { /* already stopped */ }
      }
      this.sched = []; this.last = null;
    },
    reset() { this.gen++; this.stopAll(); this.stalled = true; this.busy = false; },
    pos() { return this.stalled ? this.hold : this.ac.currentTime - this.origin; },
    current() { const now = this.ac ? this.ac.currentTime : 0; let hit = null; for (const s of this.sched) if (s.startAC <= now + .01 && now < s.endAC + .5) hit = s; return hit; },
    ahead() { const now = this.ac ? this.ac.currentTime : 0; return this.sched.filter(s => s.startAC > now).length; },

    start() {
      this.init(); this.ac.resume();
      const key = S.mode === 'live' ? `live|${S.sym}` : `${S.sym}|${S.date}|${S.speed}`;
      if (key !== this.bkey) { this.bkey = key; this.ids.clear(); this.bufs.clear(); this.lastMeta = null; }
      this.reset(); const gen = this.gen;
      if (S.mode === 'live') (LB.idx && LB.sym === S.sym ? this.pumpLib(gen) : this.pumpLive(gen));
      else { this.hold = S.t * 60 / S.speed; this.next = Math.floor(this.hold / CFG.clipSeconds); (S.lib ? this.pumpRep(gen) : this.pump(gen)); }
    },

    async get(i) {
      if (this.bufs.has(i)) return this.bufs.get(i);
      const prev = this.ids.get(i - 1) || '';
      let entry = MEDIA ? (S.mode === 'live' ? LV.clips.get(i) : S.audio[i]) : null;
      if (MEDIA && !entry && API && S.mode !== 'live') {
        const key = this.bkey, d = await apiJson(`/api/clip?${sesQ()}&i=${i}`);
        if (key === this.bkey && d.audio.length > S.audio.length) S.audio = d.audio;
        entry = key === this.bkey ? S.audio[i] : null;
      }
      if (MEDIA && !entry) { const e = new Error('clip not published'); e.status = 425; throw e; }
      const url = MEDIA ? `${MEDIA}/${S.mode === 'live' ? 'live/' + S.sym : S.base}/${entry.file}`
        : S.mode === 'live' ? `/api/live/clip?symbol=${S.sym}&k=${i}&prev=${prev}` : `/api/clip?symbol=${S.sym}&date=${S.date}&speed=${S.speed}&i=${i}&prev=${prev}`;
      this.busy = true;
      try {
        const r = await fetch(url);
        if (!r.ok) { const e = new Error('clip ' + r.status); e.status = r.status; throw e; }
        const meta = MEDIA ? { ...entry, cached: true } : JSON.parse(r.headers.get('X-Clip'));
        const buffer = await this.ac.decodeAudioData(await r.arrayBuffer());
        // MP3 decoders that ignore the gapless header leave ~1105 samples of padding in front; the crossfade needs sample-accurate starts
        const extra = buffer.length - Math.round((meta.pre + meta.main + meta.post) * buffer.sampleRate);
        const c = { buffer, meta, skip: MEDIA && extra > 600 ? 1105 / buffer.sampleRate : 0 };
        this.bufs.set(i, c); this.ids.set(i, meta.id); this.lastMeta = meta;
        return c;
      } finally { this.busy = false; }
    },
    trim(i) { for (const k of this.bufs.keys()) if (k < i - 2 || k > i + 3) this.bufs.delete(k); },

    schedule(c, startAC) {
      const ac = this.ac, now = ac.currentTime, { pre, main, post } = c.meta, endAC = startAC + main;
      const lead = c.meta.join === false ? 0 : pre;                               // a library segment from another mood has no shared pre-roll: start on its main
      let when = startAC - lead, offset = 0;
      if (when < now + .03) { offset = now + .05 - when; when = now + .05; }      // joining mid-clip (seek, tune-in, late render)
      if (offset >= lead + main - .2) return;
      const src = ac.createBufferSource(), g = ac.createGain();
      src.buffer = c.buffer; src.connect(g); g.connect(this.master);
      const joins = this.last && Math.abs(this.last.endAC - startAC) < .03 && offset === 0 && lead > 0;
      g.gain.setValueAtTime(0, when);
      if (joins) {
        g.gain.linearRampToValueAtTime(1, startAC);
        const pg = this.last.gain.gain;
        pg.cancelScheduledValues(when); pg.setValueAtTime(1, when); pg.linearRampToValueAtTime(0, startAC);
        try { this.last.src.stop(startAC + .05); } catch (e) { /* fine */ }
      } else {
        g.gain.linearRampToValueAtTime(1, when + (this.last && this.last.endAC > now && offset === 0 ? Math.min(post, 2) : .06));
      }
      g.gain.setValueAtTime(1, Math.max(endAC, when + .1)); g.gain.linearRampToValueAtTime(0, endAC + post);
      src.start(when, offset + pre - lead + (c.skip || 0)); src.stop(endAC + post + .05);
      const rec = { src, gain: g, startAC, endAC, meta: c.meta, skip: c.skip || 0 };
      src.onended = () => { const j = this.sched.indexOf(rec); if (j >= 0) this.sched.splice(j, 1); };
      this.sched.push(rec); this.last = rec;
    },

    async pump(gen) {                                   // replay: keep ~2 clips rendered ahead of the playhead
      const L = CFG.clipSeconds;
      while (gen === this.gen) {
        const i = this.next;
        if (i >= S.clips.length) return;
        if (!this.stalled && i * L - this.pos() > 2.2 * L) { await sleep(300); continue; }
        let c;
        try { c = await this.get(i); } catch (e) { if (gen !== this.gen) return; if (e.status === 429 || e.status === 400) { S.error = e.message; S.playing = false; this.reset(); renderStatic(); return; } await sleep(e.status === 425 ? 300 : 1500); continue; }
        if (gen !== this.gen) return;
        if (this.stalled) { this.origin = this.ac.currentTime + .08 - this.hold; this.stalled = false; }
        this.schedule(c, this.origin + i * L);
        this.next = i + 1; this.trim(i);
      }
    },

    // Replay from the library: a day that was never rendered as its own piece plays from the station's mood pieces.
    // A clip is two library segments; the first clip of a new mood is the bridge into it, where the library has one,
    // and otherwise the new mood fades in over the old one's ride-out.
    async pumpRep(gen) {
      const X = LB.idx, h = X.seconds, L = CFG.clipSeconds, sym = S.sym, num = x => String(x).padStart(3, '0');
      const dir = m => X.moods[m].dir || m;
      let s = 2 * Math.floor(this.hold / L), tail = '';
      while (gen === this.gen) {
        const i = s >> 1;
        if (i >= S.clips.length) return;
        if (!this.stalled && s * h - this.pos() > 2.2 * L) { await sleep(300); continue; }
        const mood = S.clips[i], from = i ? S.clips[i - 1] : mood, n = X.moods[mood].count, j = s % n;
        let c = null, slots = 1;
        try {
          if (s % 2 === 0 && j % 2 === 0 && from !== mood && X.bridges) {
            const b = await libSeg(sym, `${sym}/bridge/${dir(from)}-${dir(mood)}/${num(j)}`, mood, X.bridges).catch(() => null);
            if (b) { c = { ...b, meta: { ...b.meta, join: tail === `${from}@${j || n}`, mode: 'bridge' } }; slots = 2; }
          }
          if (!c) {
            const seg = await libSeg(sym, `${sym}/${dir(mood)}/${num(j)}`, mood), join = j !== 0 && tail === `${mood}@${j}`;
            c = { ...seg, meta: { ...seg.meta, join, mode: join ? 'continue' : 'cut' } };
          }
        } catch (e) { if (gen !== this.gen) return; await sleep(800); continue; }
        if (gen !== this.gen) return;
        if (this.stalled) { this.origin = this.ac.currentTime + .08 - this.hold; this.stalled = false; }
        this.lastMeta = c.meta;
        this.schedule(c, this.origin + s * h);
        s += slots; tail = `${mood}@${j + slots}`; this.next = s / 2;
        const m2 = S.clips[s >> 1];
        if (m2) libSeg(sym, `${sym}/${dir(m2)}/${num(s % X.moods[m2].count)}`, m2).catch(() => {});      // have the likely next one ready
      }
    },

    async pumpLive(gen) {                               // live: interval k can only be scored once it has happened
      const L = liveL(), D = CFG.liveDelay, tok = S.tok;
      const onAir = () => Math.floor((wallNow() - D - S.extra - S.rw) / L) - 1;   // the interval whose music is playing right now
      let k = onAir();
      while (gen === this.gen) {
        const wait = (k + 1) * L + (MEDIA ? 1.5 : .3) - wallNow();
        if (wait > 0) { await sleep(Math.min(wait * 1000, 500)); continue; }
        if (MEDIA && !LV.clips.has(k)) {                               // not in the manifest yet: ask again, or move on if it never came
          if (Math.max(-1, ...LV.clips.keys()) > k || wallNow() > (k + 4) * L + D + S.extra + S.rw) { k = Math.max(k + 1, onAir()); continue; }
          if (Date.now() - LV.at > 1200) await pollLive(tok).catch(() => {});
          if (gen !== this.gen) return;
          if (!LV.clips.has(k)) await sleep(600);
          continue;
        }
        let c;
        try { c = await this.get(k); } catch (e) {
          if (gen !== this.gen) return;
          if (e.status === 410 || wallNow() > (k + 4) * L + D + S.extra + S.rw) { k = onAir(); this.ids.clear(); } else await sleep(700);
          continue;
        }
        if (gen !== this.gen) return;
        this.air(k, c, L, D);
        k++; this.trim(k);
      }
    },
    air(k, c, L, D, slots = 1, mid = false) {           // put interval k's music on air at its wall-clock slot
      let startAC = this.ac.currentTime + ((k + 1) * L + D + S.extra + S.rw - wallNow());
      if (this.last && this.lastK === k - 1 && Math.abs(this.last.endAC - startAC) < .75) startAC = this.last.endAC;   // butt consecutive clips exactly: the two clocks disagree by a few ms
      else if (!mid && this.last && startAC < this.ac.currentTime + .15 && S.extra < 150) {     // the clip came late: don't cut into it, let the broadcast run that much further behind
        const add = this.ac.currentTime + .4 - startAC; S.extra += add; startAC += add; renderStatic();
      }
      this.schedule(c, startAC); this.lastK = k + slots - 1;
      const a = k * L * 1000, b = (k + slots) * L * 1000, lt = S.liveTracks[S.liveTracks.length - 1];
      if (lt && lt.mood === c.meta.mood && Math.abs(lt.e - a) < 50) lt.e = b; else S.liveTracks.push({ s: a, e: b, mood: c.meta.mood });
    },

    // Live from the library: nothing is generated. Every listener reads the same market data, works out the same
    // mood for each interval, and plays the same pre-rendered segment. While the mood holds, segment n+1 continues
    // segment n seamlessly; when it changes, the new mood's music fades in over the old one's ride-out.
    async pumpLib(gen) {
      const X = LB.idx, L = X.seconds, D = CFG.liveDelay, sym = S.sym;
      const onAir = () => Math.floor((wallNow() - D - S.extra - S.rw) / L) - 1;
      let k = onAir();
      while (gen === this.gen) {
        const wait = (k + 1) * L + (st().pair ? 1.2 : 3.5) - wallNow();   // the last second of the interval has to be in the feed
        if (wait > 0) { await sleep(Math.min(wait * 1000, 400)); continue; }
        if (wallNow() > (k + 3) * L + D + S.extra + S.rw) { k = onAir(); continue; }
        if ((k + 1) * L + D + S.extra + S.rw - wallNow() > 3 * L) { await sleep(400); continue; }      // rewound, everything already happened: stay a few segments ahead, no more
        let c;
        try {
          const it = await libProgram(k), n = X.moods[it.mood].count, num = x => String(x).padStart(3, '0');
          const dir = m => X.moods[m].dir || m;                        // a re-rendered mood lives under a new name: library files are cached for good
          let j = it.j, bridge = null;
          if (it.bridge) {
            const id = `${sym}/bridge/${dir(it.from)}-${dir(it.mood)}/${num(j)}`;
            if (this.lastId === id && this.lastK === it.k + 1) { k = it.k + 2; continue; }      // already on air
            bridge = await libSeg(sym, id, it.mood, X.bridges).catch(() => null);          // a missing bridge: cut to the new mood instead
            if (!bridge) j = ((k % n) + n) % n;
          }
          if (bridge) {                                             // two intervals of music composed to lead from one mood into the other
            const seg = bridge, id = seg.meta.id, k0 = it.k;
            const join = k === k0 && this.lastK === k0 - 1 && !!this.last && this.tail === `${it.from}@${j || n}`;
            c = { ...seg, meta: { ...seg.meta, join, mode: 'bridge' } };
            libSeg(sym, `${sym}/${dir(it.mood)}/${num((j + 2) % n)}`, it.mood).catch(() => {});
            if (gen !== this.gen) return;
            this.lastMeta = c.meta;
            this.air(k0, c, L, D, 2, k !== k0);
            this.tail = `${it.mood}@${j + 2}`; this.lastId = id; k = k0 + 2;
            continue;
          }
          const seg = await libSeg(sym, `${sym}/${dir(it.mood)}/${num(j)}`, it.mood);
          const join = this.lastK === k - 1 && !!this.last && j !== 0 && this.tail === `${it.mood}@${j}`;
          c = { ...seg, meta: { ...seg.meta, join, mode: join ? 'continue' : 'cut' } };
          libSeg(sym, `${sym}/${dir(it.mood)}/${num((j + 1) % n)}`, it.mood).catch(() => {});      // have the likely next one ready
          if (gen !== this.gen) return;
          this.lastMeta = c.meta;
          this.air(k, c, L, D);
          this.tail = `${it.mood}@${j + 1}`; this.lastId = seg.meta.id;
        } catch (e) { if (gen !== this.gen) return; await sleep(800); continue; }
        k++;
      }
    },
  };

  // ------------------------------------------------------------------ data
  const toK = c => ({ t: c[0], o: c[1], h: c[2], l: c[3], c: c[4], v: c[5] });

  // What the station was playing before you tuned in. Minute i's mood is read from the five minutes ending at
  // its close, with the same rule as live: a quiet mood has to read twice running, breakouts and sell-offs cut in at once.
  const HM = { key: '', moods: [] };
  function histMoods() {
    const key = S.sym + '|' + S.N + '|' + (S.k[0] ? S.k[0].t : 0);
    if (HM.key === key) return HM.moods;
    const ref = refOf(S.k.slice(0, S.N - 1)), out = []; let mood = null, raw = null;
    for (let i = 0; i < S.N; i++) {
      if (i >= LIB_WINDOW - 1) {
        const m = windowOf(S.k.slice(i - LIB_WINDOW + 1, i + 1), ref).mood;
        if (mood === null || m === 'breakout' || m === 'selloff' || m === raw) mood = m; raw = m;
      }
      out.push(mood);
    }
    HM.key = key; HM.moods = out;
    return out;
  }
  function tracksNow() {
    if (S.mode !== 'live') return S.tracks;
    if (!S.k.length) return [];
    const t0 = S.k[0].t;
    const live = S.liveTracks.map(x => ({ s: (x.s - t0) / 60000, e: (x.e - t0) / 60000, mood: x.mood })).filter(x => x.e > 0);
    if (!LB.idx || LB.sym !== S.sym) return live;
    const hm = histMoods(), out = [];
    const add = (a, b, mood) => {                        // history fills whatever the tracks you actually heard don't cover
      for (const x of live) { if (x.e <= a || x.s >= b) continue; if (x.s > a) add(a, x.s, mood); a = Math.max(a, x.e); if (a >= b) return; }
      const last = out[out.length - 1];
      if (last && last.hist && last.mood === mood && Math.abs(last.e - a) < 1e-6) last.e = b; else out.push({ s: a, e: b, mood, hist: true });
    };
    for (let i = 0; i < hm.length; i++) if (hm[i]) add(i, i + 1, hm[i]);
    return [...out, ...live].sort((a, b) => a.s - b.s);
  }

  // ---- the mood engine (server/mood.py), for live radio from the library
  const sdOf = xs => { const m = xs.reduce((a, b) => a + b, 0) / xs.length; return Math.sqrt(Math.max(1e-12, xs.reduce((a, x) => a + (x - m) ** 2, 0) / xs.length)); };
  const median = xs => { const v = [...xs].sort((a, b) => a - b), n = v.length; return n % 2 ? v[(n - 1) / 2] : (v[n / 2 - 1] + v[n / 2]) / 2; };
  const classify = (rn, z) => rn > .75 ? (z > 1.35 ? 'breakout' : 'climb') : rn < -.75 ? (z > 1.35 ? 'selloff' : 'bleed') : z > 1.35 ? 'chop' : 'drift';
  const fromBinance = k => ({ t: k[0], o: +k[1], h: +k[2], l: +k[3], c: +k[4], v: +k[5] });
  function refOf(k, win = 10) {                         // the instrument's own typical minute: what "big" and "busy" are measured against
    const r = k.map(c => c.o ? (c.c / c.o - 1) * 100 : 0), sds = r.map((_, i) => sdOf(r.slice(Math.max(0, i - win + 1), i + 1)));
    const vols = k.map(c => c.v).filter(v => v > 0);
    return { sd: Math.max(sds.length ? median(sds) : 0, 1e-6), vol: vols.length ? Math.max(median(vols), 1e-9) : 1 };
  }
  function windowOf(bars, ref) {
    const n = bars.length, r = bars.map(b => b.o ? (b.c / b.o - 1) * 100 : 0);
    const ret = (bars[n - 1].c / bars[0].o - 1) * 100, z = n > 1 ? sdOf(r) / ref.sd : Math.abs(r[0]) / ref.sd;
    const rn = ret / (ref.sd * Math.sqrt(n)), rv = bars.reduce((a, b) => a + b.v, 0) / n / ref.vol;
    return { ret, z, rn, rv, valence: 2 / (1 + Math.exp(-rn * .9)) - 1, tension: clamp((z - .4) / 2.2, 0, 1), energy: clamp(rv / 2.2, 0, 1), mood: classify(rn, z) };
  }
  function statsOf(k) {
    const ref = refOf(k), out = { ret: [], z: [], rv: [], valence: [], tension: [], energy: [] };
    k.forEach((_, i) => { const w = windowOf(k.slice(Math.max(0, i - CFG.window + 1), i + 1), ref); for (const x in out) out[x].push(w[x]); });
    return out;
  }
  // Mood of the LIB_WINDOW minutes ending at T, from one-second candles regrouped into minutes that end exactly at T.
  function readingAt(sec, T, ref) {
    const bars = []; let lastC = null;
    for (let j = LIB_WINDOW - 1; j >= 0; j--) {
      const a = T - 60000 * (j + 1), b = T - 60000 * j, xs = sec.filter(c => c.t >= a && c.t < b);
      if (xs.length) { bars.push({ o: xs[0].o, c: xs[xs.length - 1].c, v: xs.reduce((s, c) => s + c.v, 0) }); lastC = xs[xs.length - 1].c; }
      else if (lastC !== null) bars.push({ o: lastC, c: lastC, v: 0 });
    }
    return bars.length ? windowOf(bars, ref) : null;
  }
  // The mood for interval k depends only on trades before the interval ended, so every listener gets the same answer.
  // What is on air for interval k: a segment of a mood's piece, or (where the library has them) a bridge into a new mood.
  // Bridges exist at every other segment boundary. A change that falls between them cuts over at once if the
  // new mood is a breakout or a sell-off, and otherwise waits one interval for the bridge.
  async function libProgram(k) {
    if (LB.moods.has(k)) return LB.moods.get(k);
    const L = LB.idx.seconds, T = (k + 1) * L * 1000, sym = S.sym;
    if (S.rw > (st().pair ? 480 : 60) && S.k.length) {      // rewound past what the one-second feed still holds: the minute candles say what was on
      const hm = histMoods(), at = i => hm[clamp(Math.floor(((i + 1) * L * 1000 - S.k[0].t) / 60000) - 1, 0, hm.length - 1)];
      const ms = []; for (let i = k - 10; i <= k; i++) ms.push(at(i));
      const loud = m => m === 'breakout' || m === 'selloff', mood = ms[ms.length - 1] || ms.find(Boolean);
      if (!mood) throw new Error('no trades');
      const n = LB.idx.moods[mood].count, bridges = !!LB.idx.bridges;
      let cur = ms.find(Boolean), br = null, item = null;
      ms.forEach((want, x) => {
        const i = k - (ms.length - 1) + x, j = ((i % n) + n) % n;
        want = want || cur;
        if (br && br.k === i - 1) { item = br; cur = br.mood; br = null; return; }
        if (x && want !== cur) {
          if (bridges && j % 2 === 0) { br = item = { bridge: true, from: cur, mood: want, j, k: i }; return; }
          if (!bridges || loud(want)) cur = want;
        }
        item = { mood: cur, j, k: i };
      });
      LB.moods.set(k, item);
      return item;
    }
    let sec, mins = S.k, quiet = null;
    if (st().pair) {
      const r = await fetch(`https://data-api.binance.vision/api/v3/klines?symbol=${st().pair}&interval=1s&limit=1000`, { cache: 'no-store' });
      if (!r.ok) throw new Error('market feed ' + r.status);
      sec = (await r.json()).map(fromBinance);
      if (sym !== S.sym || !sec.length || sec[sec.length - 1].t < T - 5000) throw new Error('market feed is behind');
    } else {
      const d = await stockFeed();
      if (sym !== S.sym || d.now < T + 1500) throw new Error('market feed is behind');
      sec = d.seconds.map(fromBinance); mins = d.minutes.map(fromBinance); quiet = 'drift';      // a ticker can go minutes without a trade
    }
    const ref = refOf(mins.filter(c => c.t + 60000 <= T).slice(-300));
    const loud = m => m === 'breakout' || m === 'selloff';
    let mood = quiet, raw = null, w = null;
    const ms = [];
    for (let i = k - 14; i <= k; i++) {                 // quiet moods have to read twice in a row; breakouts and sell-offs cut in at once
      const x = readingAt(sec, (i + 1) * L * 1000, ref);
      if (x) { if (mood === null || loud(x.mood) || x.mood === raw) mood = x.mood; raw = x.mood; w = x; }
      if (i >= k - 10) ms.push(LB.script ? LB.script(i) : mood);      // LB.script: a made-up mood sequence, for testing transitions from the console
    }
    if (!mood) throw new Error('no trades');
    const n = LB.idx.moods[mood].count, bridges = !!LB.idx.bridges;
    let cur = ms.find(Boolean), br = null, item = null;
    ms.forEach((want, x) => {                           // replay the last two minutes of programming, so a listener tuning in lands mid-bridge correctly
      const i = k - (ms.length - 1) + x, j = ((i % n) + n) % n;
      want = want || cur;
      if (br && br.k === i - 1) { item = br; cur = br.mood; br = null; return; }
      if (x && want !== cur) {
        if (bridges && j % 2 === 0) { br = item = { bridge: true, from: cur, mood: want, j, k: i }; return; }
        if (!bridges || loud(want)) cur = want;
      }
      item = { mood: cur, j, k: i };
    });
    LB.moods.set(k, item); LB.reading = w;
    for (const j of LB.moods.keys()) if (j < k - 50) LB.moods.delete(j);
    return item;
  }
  function libSeg(sym, key, mood, shape) {
    const X = LB.idx, main = shape ? shape.seconds : X.seconds;
    if (!LB.segs.has(key)) {
      const p = (async () => {
        const r = await fetch(`${MEDIA}/${LIBPATH}/${key}.mp3`);
        if (!r.ok) throw new Error('segment ' + r.status);
        const buffer = await P.ac.decodeAudioData(await r.arrayBuffer());
        const extra = buffer.length - Math.round((X.pre + main + X.post) * buffer.sampleRate);
        return { buffer, skip: extra > 600 ? 1105 / buffer.sampleRate : 0, meta: { id: key, mood, pre: X.pre, main, post: X.post, cached: true, ...X.moods[mood] } };
      })();
      p.catch(() => LB.segs.delete(key));
      LB.segs.set(key, p);
      for (const old of LB.segs.keys()) { if (LB.segs.size <= 8) break; LB.segs.delete(old); }
    }
    return LB.segs.get(key);
  }
  async function stockFeed() {
    const sym = S.sym;
    if (SF.sym === sym && SF.d && Date.now() - SF.at < 2500) return SF.d;
    if (SF.p && SF.psym === sym) return SF.p;
    SF.psym = sym;
    SF.p = apiJson(`/api/market?symbol=${sym}${ASOF ? '&asof=' + Math.round(wallNow() * 1000) : ''}`)
      .then(d => { SF.sym = sym; SF.d = d; SF.at = Date.now(); return d; }).finally(() => { SF.p = null; });
    return SF.p;
  }
  // Today's session as a gap-free run of minute candles; the minute still forming is built from the trades.
  function stockCandles(d) {
    const out = [];
    const add = c => {
      let last = out[out.length - 1];
      if (last && c.t === last.t) { last.h = Math.max(last.h, c.h); last.l = Math.min(last.l, c.l); last.c = c.c; last.v += c.v; return; }
      while (last && c.t > last.t + 60000) { last = { t: last.t + 60000, o: last.c, h: last.c, l: last.c, c: last.c, v: 0 }; out.push(last); }
      out.push(c);
    };
    for (const b of d.minutes) if (b[0] >= d.sessionStart) add(fromBinance(b));
    const from = out.length ? out[out.length - 1].t + 60000 : d.sessionStart;
    for (const x of d.seconds) if (x[0] >= from) add({ ...fromBinance(x), t: Math.floor(x[0] / 60000) * 60000 });
    return out;
  }
  function useStockFeed(d) {
    if (!d.open) {
      const when = d.nextOpen ? new Intl.DateTimeFormat('en-GB', { weekday: 'long', hour: '2-digit', minute: '2-digit', timeZone: 'America/New_York' }).format(d.nextOpen) : '09:30';
      const e = new Error(`${S.sym} is off air: the market is closed. It opens ${when} New York time. Replay a day, or tune to a crypto station: they never close.`);
      e.closed = true; throw e;
    }
    const k = stockCandles(d);
    if (!k.length) throw new Error(`${S.sym} hasn't traded yet today. Try again in a minute.`);
    S.k = k; S.N = k.length; S.stats = statsOf(k);
  }
  async function libIndex() {
    const sym = S.sym;
    if (LB.sym !== sym) {
      const idx = await fetch(`${MEDIA}/${LIBPATH}/${sym}/index.json`).then(r => r.ok ? r.json() : null).catch(() => null);
      if (sym !== S.sym) return null;
      LB.sym = sym; LB.idx = idx; LB.moods.clear(); LB.segs.clear();
    }
    return LB.idx;
  }

  async function pollLive(tok) {
    if (MEDIA && (st().pair || API) && await libIndex()) {       // library radio: the only thing fetched while live is market data
      if (tok !== S.tok) return;
      S.liveL = LB.idx.seconds; CFG.liveDelay = st().pair ? 5 : 8; LV.at = Date.now();
      if (!st().pair) {
        const d = await stockFeed();
        if (tok === S.tok) useStockFeed(d);
        return;
      }
      if (!S.N) {
        const r = await fetch(`https://data-api.binance.vision/api/v3/klines?symbol=${st().pair}&interval=1m&limit=360`);
        if (!r.ok) throw new Error('The market feed is not answering. Try again in a moment.');
        const k = (await r.json()).map(fromBinance);
        if (tok !== S.tok) return;
        S.k = k; S.N = k.length;
      }
      S.stats = statsOf(S.k);
      return;
    }
    if (tok !== S.tok) return;
    if (MEDIA) {
      const offAir = `${S.sym} radio is off air right now: the live transmitter isn't running. The storied sessions are always on.`;
      LV.at = Date.now();
      if (API && S.playing && Date.now() - LV.beat > 40000) {          // tell the transmitter someone is listening (a paused tab keeps nothing on air)
        LV.beat = Date.now();
        const b = await apiJson(`/api/live?symbol=${S.sym}`).catch(e => { LV.beat = 0; if (e.status === 429 || e.status === 400) throw e; return null; });
        if (b) { CFG.liveDelay = b.liveDelay; S.liveL = b.clipSeconds; }
        if (tok !== S.tok) return;
      }
      const r = await fetch(`${MEDIA}/live/${S.sym}/now.json`, API ? { cache: 'no-store' } : {});
      const d = r.ok ? await r.json() : null;
      if (tok !== S.tok) return;
      if (d) S.liveL = d.clipSeconds;
      if (!d || wallNow() * 1000 - d.now > 3 * liveL() * 1000 + 30000) {
        if (!API) throw new Error(offAir);
        if (!S.N && st().pair) {                                       // nobody is listening yet: show the tape anyway, straight from the exchange
          const kr = await fetch(`https://data-api.binance.vision/api/v3/klines?symbol=${st().pair}&interval=1m&limit=360`).catch(() => null);
          if (kr && kr.ok && tok === S.tok) {
            S.k = (await kr.json()).map(k => ({ t: k[0], o: +k[1], h: +k[2], l: +k[3], c: +k[4], v: +k[5] })); S.N = S.k.length;
            S.stats = { ret: [0], z: [1], rv: [1], valence: [0], tension: [0], energy: [0] };
          }
        }
        return;                                                        // the station is starting up: keep asking
      }
      CFG.liveDelay = d.liveDelay;
      for (const c of d.clips) LV.clips.set(c.k, c);
      for (const k of LV.clips.keys()) if (k < d.clips[0].k) LV.clips.delete(k);
      S.k = d.candles.map(toK); mergeFresh(); S.N = S.k.length; S.stats = d.stats;
      return;
    }
    const r = await fetch(`/api/live?symbol=${S.sym}`);
    if (!r.ok) throw new Error((await r.json()).detail || 'Live feed unavailable');
    const d = await r.json();
    if (tok !== S.tok) return;
    S.offset = d.now - Date.now(); S.liveL = d.clipSeconds;
    S.k = d.candles.map(toK); S.N = S.k.length; S.stats = d.stats;
  }
  // The manifest's candles are as old as the last clip. The newest minutes come straight from the exchange,
  // so the chart shows what is trading now while the music is still catching up.
  function mergeFresh() {
    if (!S.k.length) return;
    for (const c of LV.fresh || []) {
      const last = S.k[S.k.length - 1];
      if (c.t === last.t) S.k[S.k.length - 1] = c; else if (c.t > last.t) S.k.push(c);
      else { const i = S.k.length - 1 - Math.round((last.t - c.t) / 60000); if (i >= 0 && S.k[i].t === c.t) S.k[i] = c; }
    }
    S.N = S.k.length;
  }
  async function pollFresh(tok) {
    const pair = st().pair;
    if (!pair) {
      if (LB.idx && LB.sym === S.sym && API) { const d = await stockFeed(); if (tok === S.tok && d.open) useStockFeed(d); }
      return;
    }
    const r = await fetch(`https://data-api.binance.vision/api/v3/klines?symbol=${pair}&interval=1m&limit=12`);
    if (!r.ok || tok !== S.tok) return;
    LV.fresh = (await r.json()).map(k => ({ t: k[0], o: +k[1], h: +k[2], l: +k[3], c: +k[4], v: +k[5] }));
    mergeFresh();
  }
  let liveTimer = null, freshAt = 0;
  function liveLoop(tok) {
    clearInterval(liveTimer);
    liveTimer = setInterval(async () => {
      if (tok !== S.tok || S.mode !== 'live') return clearInterval(liveTimer);
      if (MEDIA && S.N && Date.now() - freshAt > 3500) { freshAt = Date.now(); pollFresh(tok).catch(() => {}); }
      if (MEDIA && S.N && Date.now() - LV.at < 7500) return;
      const had = S.N;
      try { await pollLive(tok); } catch (e) { if (tok === S.tok && (!had || e.closed)) { S.error = e.message; S.playing = false; P.reset(); renderStatic(); } return; }
      if (tok === S.tok && !had && S.N) { S.snap = true; S.lastKey = ''; renderStatic(); if (S.playing) P.start(); }   // the station just came on air
    }, MEDIA ? 2000 : 4000);
  }

  // ---- the address bar names what is tuned in:  /  (live BTC)  ·  /live/eth  ·  /replay/btc/2022-11-08[?speed=10]
  // Whether the US market is open decides the dial's order and the front door. Read once at start-up from the
  // market feed's clock; if that doesn't answer, from the time in New York (which doesn't know about holidays).
  // ?market=open|closed overrides it, for looking at either state.
  const qMarket = new URLSearchParams(location.search).get('market');
  let MARKET = null;
  const clockOpen = () => {
    const p = new Intl.DateTimeFormat('en-US', { timeZone: 'America/New_York', weekday: 'short', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).formatToParts(new Date());
    const g = t => p.find(x => x.type === t).value, m = +g('hour') * 60 + +g('minute');
    return !['Sat', 'Sun'].includes(g('weekday')) && m >= 570 && m < 960;
  };
  const marketOpen = () => qMarket ? qMarket === 'open' : !!MARKET;
  const home = () => marketOpen() ? 'QQQ' : 'BTC';      // the front door: the index while it trades, Bitcoin otherwise
  // Market open: the two indices, Bitcoin, the other stocks, Ethereum. Closed: coins first, since only they are on air.
  // Solana is on the dial only while the market is closed (or when the address asks for it).
  function dialOrder() {
    const all = Object.keys(CFG.stations), coin = t => CFG.stations[t].kind === 'crypto', named = (readRoute() || {}).sym;
    const stocks = ['QQQ', 'SPY', ...all.filter(t => !coin(t) && t !== 'QQQ' && t !== 'SPY')].filter(t => all.includes(t));
    if (!marketOpen()) return [...all.filter(coin), ...stocks];
    return [...stocks.slice(0, 2), 'BTC', ...stocks.slice(2), ...all.filter(t => coin(t) && t !== 'BTC' && (t !== 'SOL' || named === 'SOL'))];
  }
  let navMode = 'replace';                             // the first load and back/forward replace the entry; tuning adds one
  const pathOf = () => S.mode === 'live' ? (S.sym === home() ? '/' : `/live/${S.sym.toLowerCase()}`) : `/replay/${S.sym.toLowerCase()}/${S.date}`;
  // The tab title follows the tuning too. Same wording as the link previews the Worker writes (worker/previews.js).
  const DAY3 = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'], MONTH = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
  function pageTitle() {
    if (pathOf() === '/') return 'Stonks FM · hear the market';
    if (S.mode === 'live') return `${S.sym} · Live · Stonks FM`;
    const d = new Date(S.date + 'T12:00:00Z'), ses = CFG.sessions.find(x => x.t === S.sym && x.date === S.date);
    if (isNaN(d)) return `${S.sym} replay · Stonks FM`;
    return `${S.sym}${ses ? ' · ' + ses.label : ' replay'} · ${DAY3[d.getUTCDay()]} ${d.getUTCDate()} ${MONTH[d.getUTCMonth()]} ${d.getUTCFullYear()} · Stonks FM`;
  }
  function syncUrl() {
    document.title = pageTitle();
    const u = new URL(location.href);
    u.pathname = pathOf();
    if (S.mode === 'replay' && S.speed !== 30) u.searchParams.set('speed', S.speed); else u.searchParams.delete('speed');
    if (S.mode === 'replay' && S.spoilers) u.searchParams.set('future', '1'); else u.searchParams.delete('future');
    const next = u.pathname + u.search;
    if (next !== location.pathname + location.search) history[navMode === 'push' ? 'pushState' : 'replaceState'](null, '', next);
    navMode = 'push';
  }
  function readRoute() {
    const [kind, sym, date] = location.pathname.split('/').filter(Boolean), t = (sym || '').toUpperCase();
    if (!/^[A-Z.\-]{1,6}$/.test(t)) return null;
    if (kind === 'live') return { mode: 'live', sym: t };
    if (kind === 'replay') return { mode: 'replay', sym: t, date: /^\d{4}-\d{2}-\d{2}$/.test(date || '') && !isNaN(Date.parse(date)) && date <= utcDay() ? date : null };
    return null;
  }
  function applyRoute() {                              // anything that is not a station address is the front door: live Bitcoin
    const r = readRoute() || { mode: 'live', sym: home() };
    const sp = +new URLSearchParams(location.search).get('speed') || 30;
    if (CFG.speeds.includes(sp) && sp !== S.speed) { S.speed = sp; segOn('#speedSeg', sp); }
    setModeUI(r.mode); navMode = 'replace';
    if (r.mode === 'replay') { S.spoilers = new URLSearchParams(location.search).get('future') === '1'; $('#spoil').checked = S.spoilers; S.snap = true; }   // a shared replay opens the way it was being watched
    tune({ sym: r.sym, date: r.date });
  }
  addEventListener('popstate', () => { if (CFG) applyRoute(); });

  async function load(keepT) {
    if (keepT !== undefined) navMode = 'replace';      // a speed change keeps the place: same history entry
    syncUrl();
    const tok = ++S.tok;
    P.reset(); clearInterval(liveTimer);
    S.error = null; S.retry = false; S.loading = true; S.k = []; S.N = 0; S.liveTracks = []; S.lastKey = ''; S.extra = 0; S.rw = 0; LV.clips.clear(); LV.beat = 0; LV.fresh = null;
    fmt = new Intl.DateTimeFormat('en-GB', { hour: '2-digit', minute: '2-digit', hourCycle: 'h23', timeZone: st().kind === 'crypto' ? 'UTC' : 'America/New_York' });
    renderStatic();
    try {
      if (S.mode === 'live') { await pollLive(tok); liveLoop(tok); }
      else {
        if (st().kind !== 'crypto' && isWeekend(S.date)) throw new Error(`${S.sym} doesn't trade at the weekend. Step back a day, or tune to a crypto station: they never close.`);
        let r;
        if (MEDIA) {
          const ses = archived(S.sym, S.date);
          if (!ses && !API) throw new Error(`${S.sym} on ${S.date} isn't in the archive. Pick one of the storied sessions above${CFG.live.length ? ', or switch to Live' : ''}.`);
          if (ses && !API && !ses.speeds.includes(S.speed)) { S.speed = ses.speeds[0]; segOn('#speedSeg', S.speed); }
          S.base = `replay/${S.sym}_${S.date}_${S.speed}x`;
          const stored = ses && ses.speeds.includes(S.speed);
          const lost = () => { const e = new Error(`Couldn't load ${S.sym} on ${niceDay(S.date)}: the day's prices didn't arrive. Try again, or pick another day.`); e.retry = true; return e; };
          r = await fetch(stored ? `${MEDIA}/${S.base}/session.json` : `/api/session?${sesQ()}`, { signal: AbortSignal.timeout(12000), ...(stored ? {} : { cache: 'no-store' }) }).catch(() => { throw lost(); });
          if (!r.ok) { const why = stored ? '' : (await r.json().catch(() => ({}))).detail; if (why) throw new Error(why); throw lost(); }      // the server's own reason (a day still trading, a holiday) beats ours
        } else {
          r = await fetch(`/api/session?symbol=${S.sym}&date=${S.date}&speed=${S.speed}`);
          if (!r.ok) throw new Error((await r.json()).detail || 'No data for that session');
        }
        const d = await r.json();
        if (tok !== S.tok) return;
        S.audio = d.audio || [];
        // A day without a piece of its own plays from the station's library: nothing is written for it
        S.lib = !!MEDIA && !d.complete && !!(await libIndex());
        if (tok !== S.tok) return;
        S.k = d.candles.map(toK); S.N = S.k.length; S.stats = d.stats; S.clips = d.clips; S.per = d.clipMinutes;
        S.tracks = [];
        d.clips.forEach((m, i) => { const last = S.tracks[S.tracks.length - 1], e = Math.min((i + 1) * S.per, S.N); if (last && last.mood === m) last.e = e; else S.tracks.push({ s: i * S.per, e, mood: m }); });
        S.t = clamp(keepT || 0, 0, S.N - .01);
      }
    } catch (e) { if (tok !== S.tok) return; S.error = e.message; S.retry = !!e.retry; S.playing = false; }
    if (tok !== S.tok) return;
    S.loading = false; S.snap = true; S.lastKey = '';
    renderStatic();
    if (S.playing && !S.error) P.start();
  }

  // candle as it looks at fractional time t (the one under the playhead is drawn mid-formation)
  function candleAt(i) {
    const k = S.k[i], cur = Math.floor(S.t);
    if (i !== cur) return k;
    const f = S.t - cur, up = k.c >= k.o, a = up ? k.l : k.h, b = up ? k.h : k.l;
    let p, h = k.o, l = k.o;
    if (f < 1 / 3) p = k.o + (a - k.o) * 3 * f;
    else if (f < 2 / 3) p = a + (b - a) * (3 * f - 1);
    else p = b + (k.c - b) * (3 * f - 2);
    if (up) { l = f < 1 / 3 ? p : k.l; h = f < 1 / 3 ? k.o : f < 2 / 3 ? Math.max(k.o, p) : k.h; }
    else { h = f < 1 / 3 ? p : k.h; l = f < 1 / 3 ? k.o : f < 2 / 3 ? Math.min(k.o, p) : k.l; }
    return { o: k.o, h, l, c: p, v: k.v * (.15 + .85 * f) };
  }

  // ------------------------------------------------------------------ canvases
  const dpr = () => window.devicePixelRatio || 1;
  function prep(c) {
    const w = c.clientWidth, h = c.clientHeight, r = dpr();
    if (c.width !== Math.round(w * r) || c.height !== Math.round(h * r)) { c.width = Math.round(w * r); c.height = Math.round(h * r); }
    const ctx = c.getContext('2d'); ctx.setTransform(r, 0, 0, r, 0, 0); ctx.clearRect(0, 0, w, h);
    return [ctx, w, h];
  }
  const tape = $('#tape'), day = $('#day'), viz = $('#viz');
  let view = { vs: 0, W: 90 };
  const firstTick = (from, step) => { const base = S.k.length ? Math.round(S.k[0].t / 60000) % step : 0; return Math.ceil((from + base) / step) * step - base; };

  function drawTape() {
    const [ctx, w, h] = prep(tape);
    if (!S.N) return;
    const N = S.N, padR = 66, padT = 26, padB = 22, plotW = w - padR, plotH = h - padT - padB;
    const volH = plotH * .15, priceH = plotH - volH - 10;
    const W = Math.min(N, w < 620 ? 45 : 90), cw = plotW / W;
    const vs = clamp(S.t - .78 * W, 0, Math.max(0, N - W)); view = { vs, W };
    const x = m => (m - vs) * cw;
    const cur = Math.min(N - 1, Math.floor(S.t)), reveal = S.spoilers || S.mode === 'live' ? N - 1 : cur;      // live: what has traded but not yet been played is real, so show it
    const i0 = Math.max(0, Math.floor(vs)), i1 = Math.min(N - 1, Math.ceil(vs + W));

    let lo = Infinity, hi = -Infinity, vmax = 1e-9;
    for (let i = i0; i <= Math.min(i1, reveal); i++) { const k = candleAt(i); lo = Math.min(lo, k.l); hi = Math.max(hi, k.h); vmax = Math.max(vmax, S.k[i].v); }
    const pad = (hi - lo) * .1 || hi * .001; lo -= pad; hi += pad;
    if (S.snap) { S.ylo = lo; S.yhi = hi; S.snap = false; } else { S.ylo += (lo - S.ylo) * .1; S.yhi += (hi - S.yhi) * .1; }
    const y = p => padT + (S.yhi - p) / (S.yhi - S.ylo) * priceH;

    ctx.save(); ctx.beginPath(); ctx.rect(0, 0, plotW, h); ctx.clip();

    // mood bands: which track was on air over which candles
    ctx.font = `600 10px ${MONO}`; ctx.textBaseline = 'middle'; ctx.textAlign = 'left';
    for (const tr of tracksNow()) {
      if (tr.e < vs || tr.s > vs + W) continue;
      const played = Math.min(tr.e, S.t), col = COLORS[tr.mood];
      const a = Math.max(0, x(tr.s)), bPlayed = Math.min(plotW, x(played)), bAll = Math.min(plotW, x(tr.e));
      if (tr.s <= S.t) {
        ctx.fillStyle = rgba(col, .07); ctx.fillRect(a, padT, bPlayed - a, plotH);
        ctx.fillStyle = col; ctx.fillRect(a, padT - 12, Math.max(0, bPlayed - a - 2), 3);
        if (bPlayed - a > 78) { ctx.fillStyle = rgba(col, .95); ctx.fillText(CFG.moods[tr.mood].name.toUpperCase(), Math.max(a, 4) + 2, padT + 9); }
      }
      if ((S.spoilers || S.mode === 'live') && tr.e > S.t) {      // live shows what is still ahead of a rewound playhead
        const fa = Math.max(a, x(S.t));
        ctx.fillStyle = rgba(col, .03); ctx.fillRect(fa, padT, bAll - fa, plotH);
        ctx.fillStyle = rgba(col, S.mode === 'live' ? .55 : .3); ctx.fillRect(fa, padT - 12, Math.max(0, bAll - fa - 2), 3);
      }
    }

    // time grid
    ctx.strokeStyle = 'rgba(240,231,216,.055)'; ctx.lineWidth = 1; ctx.fillStyle = C.dim; ctx.font = `10.5px ${MONO}`;
    for (let m = firstTick(vs, 15); m <= vs + W; m += 15) {
      const gx = Math.round(x(m)) + .5; ctx.beginPath(); ctx.moveTo(gx, padT); ctx.lineTo(gx, padT + plotH); ctx.stroke();
      ctx.textAlign = 'center'; ctx.fillText(hhmm(m), gx, h - 9);
    }

    // volume + candles
    const bw = Math.max(1.5, cw * .62);
    for (let i = i0; i <= i1; i++) {
      if (i > reveal) break;
      const k = candleAt(i), up = k.c >= k.o, col = up ? C.up : C.down, cx = x(i) + cw / 2;
      ctx.globalAlpha = i > cur ? (S.mode === 'live' ? .5 : .22) : 1;
      ctx.fillStyle = rgba(col, .3); const vh = k.v / vmax * volH; ctx.fillRect(cx - bw / 2, padT + plotH - vh, bw, vh);
      ctx.strokeStyle = col; ctx.fillStyle = col; ctx.lineWidth = 1;
      ctx.beginPath(); ctx.moveTo(Math.round(cx) + .5, y(k.h)); ctx.lineTo(Math.round(cx) + .5, y(k.l)); ctx.stroke();
      const yt = y(Math.max(k.o, k.c)), yb = y(Math.min(k.o, k.c));
      ctx.fillRect(cx - bw / 2, yt, bw, Math.max(1, yb - yt));
    }
    ctx.globalAlpha = 1;

    // the part of the day that hasn't been broadcast yet
    const px = x(S.t);
    if (reveal === cur && px < plotW - 2) {
      ctx.save(); ctx.beginPath(); ctx.rect(px, padT, plotW - px, plotH); ctx.clip();
      ctx.strokeStyle = 'rgba(240,231,216,.035)'; ctx.lineWidth = 1;
      for (let d = -plotH; d < plotW - px; d += 9) { ctx.beginPath(); ctx.moveTo(px + d, padT + plotH); ctx.lineTo(px + d + plotH, padT); ctx.stroke(); }
      ctx.restore();
      if (plotW - px > 150) {
        ctx.fillStyle = C.dim; ctx.font = `italic 13px ${SERIF}`; ctx.textAlign = 'center';
        // ctx.fillText(S.mode === 'live' ? 'not yet traded' : 'not yet on air', px + (plotW - px) / 2, padT + priceH / 2);
      }
    }
    ctx.restore();

    // price axis
    ctx.font = `10.5px ${MONO}`; ctx.textAlign = 'left'; ctx.textBaseline = 'middle';
    for (let g = 0; g <= 4; g++) {
      const p = S.ylo + (S.yhi - S.ylo) * (g + .5) / 5, gy = Math.round(y(p)) + .5;
      ctx.strokeStyle = 'rgba(240,231,216,.055)'; ctx.beginPath(); ctx.moveTo(0, gy); ctx.lineTo(plotW, gy); ctx.stroke();
      ctx.fillStyle = C.dim; ctx.fillText(money(p), plotW + 8, gy);
    }

    // playhead
    const now = candleAt(cur), hx = Math.round(clamp(px, 0, plotW)) + .5;
    ctx.save(); ctx.shadowColor = C.amber; ctx.shadowBlur = 12; ctx.strokeStyle = C.amber; ctx.lineWidth = 1.5;
    ctx.beginPath(); ctx.moveTo(hx, padT - 4); ctx.lineTo(hx, padT + plotH); ctx.stroke(); ctx.restore();
    const lab = hhmm(S.t); ctx.font = `600 10.5px ${MONO}`;
    const lw = ctx.measureText(lab).width + 12, lx = clamp(hx - lw / 2, 0, plotW - lw);
    ctx.fillStyle = C.amber; ctx.beginPath(); ctx.roundRect(lx, h - 19, lw, 17, 4); ctx.fill();
    ctx.fillStyle = '#1a1206'; ctx.textAlign = 'center'; ctx.fillText(lab, lx + lw / 2, h - 10);
    const py = clamp(y(now.c), padT, padT + priceH);
    ctx.setLineDash([2, 3]); ctx.strokeStyle = rgba(C.amber, .5); ctx.lineWidth = 1;
    ctx.beginPath(); ctx.moveTo(0, Math.round(py) + .5); ctx.lineTo(plotW, Math.round(py) + .5); ctx.stroke(); ctx.setLineDash([]);
    ctx.fillStyle = C.amber; ctx.beginPath(); ctx.roundRect(plotW + 3, py - 9, padR - 6, 18, 4); ctx.fill();
    ctx.fillStyle = '#1a1206'; ctx.fillText(money(now.c), plotW + padR / 2, py);
  }

  function drawDay() {
    const [ctx, w, h] = prep(day);
    if (!S.N) return;
    const N = S.N, top = 16, strip = 7, bottom = h - strip - 5, x = m => m / N * w;
    const cur = Math.min(N - 1, Math.floor(S.t)), showAll = S.mode !== 'live' || S.rw > 0;      // the overview always shows the whole day, so you can jump to the drama
    let lo = Infinity, hi = -Infinity;
    for (let i = 0; i <= (showAll ? N - 1 : cur); i++) { lo = Math.min(lo, S.k[i].l); hi = Math.max(hi, S.k[i].h); }
    if (hi - lo < hi * .002) { const mid = (hi + lo) / 2; lo = mid * .999; hi = mid * 1.001; }
    const y = p => top + (hi - p) / (hi - lo) * (bottom - top - 4);

    ctx.font = `10px ${MONO}`; ctx.fillStyle = C.dim; ctx.textBaseline = 'middle'; ctx.textAlign = 'left';
    const step = N > 800 ? 180 : 60;
    for (let m = firstTick(1, step); m < N; m += step) {
      ctx.strokeStyle = 'rgba(240,231,216,.05)'; ctx.beginPath(); ctx.moveTo(Math.round(x(m)) + .5, 0); ctx.lineTo(Math.round(x(m)) + .5, bottom); ctx.stroke();
      if (x(m) < w - 34) ctx.fillText(hhmm(m), x(m) + 5, 8);
    }
    const line = (a, b) => { ctx.beginPath(); for (let i = a; i <= b; i++) { const p = i === cur ? candleAt(i).c : S.k[i].c; i === a ? ctx.moveTo(x(i + .5), y(p)) : ctx.lineTo(x(i + .5), y(p)); } };
    if (showAll && cur < N - 1) { line(cur, N - 1); ctx.strokeStyle = rgba(C.text, .45); ctx.lineWidth = 1; ctx.stroke(); }
    line(0, cur); ctx.strokeStyle = C.text; ctx.lineWidth = 1.3; ctx.stroke();
    ctx.lineTo(x(cur + .5), bottom); ctx.lineTo(x(.5), bottom); ctx.closePath();
    const g = ctx.createLinearGradient(0, top, 0, bottom); g.addColorStop(0, rgba(C.text, .12)); g.addColorStop(1, rgba(C.text, 0)); ctx.fillStyle = g; ctx.fill();

    // mood strip = the session's tracklist
    ctx.fillStyle = C.line; ctx.fillRect(0, h - strip - 2, w, strip);
    for (const tr of tracksNow()) {
      const col = COLORS[tr.mood], a = Math.max(0, x(tr.s)), b = Math.max(a, x(tr.e) - 1), p = clamp(x(S.t), a, b);
      if (showAll) { ctx.fillStyle = rgba(col, .45); ctx.fillRect(a, h - strip - 2, b - a, strip); }
      if (S.t > tr.s) { ctx.fillStyle = col; ctx.fillRect(a, h - strip - 2, p - a, strip); }
    }
    ctx.fillStyle = 'rgba(255,178,62,.06)'; ctx.strokeStyle = 'rgba(255,178,62,.35)'; ctx.lineWidth = 1;
    ctx.beginPath(); ctx.roundRect(x(view.vs) + .5, 1.5, Math.max(4, x(view.W) - 1), bottom - 1, 4); ctx.fill(); ctx.stroke();
    ctx.strokeStyle = C.amber; ctx.lineWidth = 1.5; ctx.beginPath(); ctx.moveTo(x(S.t), 0); ctx.lineTo(x(S.t), h); ctx.stroke();
  }

  const spectrum = new Uint8Array(128);
  function drawViz() {
    const [ctx, w, h] = prep(viz);
    const col = COLORS[nowMood()] || C.dim, n = Math.floor(w / 7);
    const live = P.analyser && S.playing && P.sched.length;
    if (live) P.analyser.getByteFrequencyData(spectrum);
    for (let i = 0; i < n; i++) {
      let v = .04;
      if (live) { const bin = Math.floor(Math.pow(i / n, 1.6) * 92) + 1; v = clamp(Math.pow(spectrum[bin] / 255, 1.4) * 1.15, .04, 1); }
      const bh = v * (h - 4);
      ctx.fillStyle = rgba(col, .35 + v * .65); ctx.beginPath(); ctx.roundRect(i * 7, (h - bh) / 2, 4, bh, 2); ctx.fill();
    }
  }

  // ------------------------------------------------------------------ DOM
  const el = { app: $('#app'), dial: $('#dial'), needle: $('#needle'), chips: $('#chips'), date: $('#date'), play: $('#play'), scrub: $('#scrub'), log: $('#log'), prompt: $('#prompt') };
  const ICON = {
    play: '<svg viewBox="0 0 18 18" fill="currentColor"><path d="M5 2.6v12.8a.6.6 0 0 0 .92.5l10-6.4a.6.6 0 0 0 0-1l-10-6.4A.6.6 0 0 0 5 2.6Z"/></svg>',
    pause: '<svg viewBox="0 0 18 18" fill="currentColor"><rect x="3.5" y="2.5" width="4" height="13" rx="1"/><rect x="10.5" y="2.5" width="4" height="13" rx="1"/></svg>',
  };

  function buildDial() {
    const keys = dialOrder(), slots = keys.length + 1;      // the last slot asks for a station that isn't there yet
    el.dial.style.minWidth = slots * 112 + 'px';
    keys.forEach((t, i) => {
      const s = CFG.stations[t]; s.pos = (i + .5) / slots * 100;
      s.freq = (88.1 + Math.round(i * 19.8 / (keys.length - 1) / .2) * .2).toFixed(1);      // frequencies are decoration: they follow the dial's order
      const b = document.createElement('button'); b.className = 'st'; b.style.left = s.pos + '%'; b.dataset.t = t;
      b.innerHTML = `<span class="f">${s.freq}</span><span class="t">${t}</span><span class="n">${s.name}${s.kind === 'crypto' ? '<i>24/7</i>' : ''}</span>`;
      b.onclick = () => tune({ sym: t, live: true }); el.dial.appendChild(b);      // the dial is the live radio: a station click leaves any replay
    });
    const rq = document.createElement('a'); rq.className = 'st ask'; rq.style.left = (slots - .5) / slots * 100 + '%';
    rq.href = 'https://github.com/elenalape/stock-market-radio/issues/new?title=' + encodeURIComponent('Station request: '); rq.target = '_blank'; rq.rel = 'noopener';
    rq.innerHTML = '<span class="f">+</span><span class="t">Another?</span><span class="n">Request on GitHub</span>';
    el.dial.appendChild(rq);
    const sc = $('#dialScroll'), edge = () => {
      $('#dialL').hidden = sc.scrollLeft < 4; $('#dialR').hidden = sc.scrollLeft > sc.scrollWidth - sc.clientWidth - 4;
    };
    $('#dialL').onclick = () => sc.scrollTo({ left: 0, behavior: 'smooth' });
    $('#dialR').onclick = () => sc.scrollTo({ left: sc.scrollWidth, behavior: 'smooth' });
    sc.addEventListener('scroll', edge, { passive: true }); addEventListener('resize', edge); edge();
    const c = document.createElement('button'); c.className = 'st'; c.id = 'customSt'; c.hidden = true; el.dial.appendChild(c);
    for (const id of FEATURED) {                       // the other storied sessions still exist; they are just not on the front page
      const ses = CFG.sessions.find(x => x.t + '|' + x.date === id);
      if (!ses || (MEDIA && !ses.speeds)) continue;
      const b = document.createElement('button'); b.className = 'chip'; b.dataset.id = ses.t + ses.date;
      const d = new Date(ses.date + 'T12:00:00Z').toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'UTC' });
      b.innerHTML = `<b>${ses.t}</b>${d} · ${ses.label}`;
      b.onclick = () => tune({ sym: ses.t, date: ses.date, replay: true }); el.chips.appendChild(b);
    }
  }

  function tune({ sym, date, replay, live }) {
    if (replay && S.mode === 'live') setModeUI('replay');
    if (sym) S.sym = sym;
    if (date) S.date = date;
    if (live && S.mode !== 'live') { setModeUI('live'); S.date = utcDay(-1); }      // if this station has no live radio, the lines below fall back to its latest day, not the replay's date
    if (S.mode === 'live' && st().kind !== 'crypto' && !(API && CFG.stations[S.sym])) setModeUI('replay');
    if (MEDIA && !API && S.mode === 'replay' && !date && !archived(S.sym, S.date) && archived(S.sym)) S.date = archived(S.sym).date;
    else if (S.mode === 'replay' && st().kind !== 'crypto' && !date) S.date = lastWeekday(S.date >= utcDay() ? utcDay(-1) : S.date);
    load();
  }

  function setBuf(cls, a, b) { const e = $('#bufA'); e.className = cls; e.textContent = a; $('#bufB').innerHTML = b || '&nbsp;'; }

  function renderStatic() {
    const s = st(), live = S.mode === 'live', crypto = s.kind === 'crypto';
    document.querySelectorAll('.st').forEach(b => b.classList.toggle('on', b.dataset.t === S.sym));
    const cs = $('#customSt');
    if (s.custom) { s.pos = 15 + hash(S.sym) % 70; cs.hidden = false; cs.style.left = s.pos + '%'; cs.dataset.t = S.sym; cs.classList.add('on'); cs.innerHTML = `<span class="f">${s.freq}</span><span class="t">${S.sym}</span><span class="n">your station</span>`; }
    else cs.hidden = true;
    el.needle.style.left = s.pos + '%';
    const sc = $('#dialScroll'), x = s.pos / 100 * el.dial.offsetWidth;        // keep the tuned station in view
    if (x < sc.scrollLeft + 70 || x > sc.scrollLeft + sc.clientWidth - 70) sc.scrollTo({ left: x - sc.clientWidth / 2, behavior: 'smooth' });
    document.querySelectorAll('.chip').forEach(b => b.classList.toggle('on', !live && b.dataset.id === S.sym + S.date));
    if (el.date) { el.date.value = live ? utcDay() : S.date; el.date.max = utcDay(); }
    $('#goLive').classList.toggle('on', live); $('#dateBtn').classList.toggle('on', !live);
    $('#goLiveTxt').textContent = live ? 'Live' : 'Switch to live';
    $('#dateTxt').textContent = live ? 'Replay a day' : niceDay(S.date);
    $('#sym').textContent = S.sym; $('#symName').textContent = s.name;
    $('#stationLine').textContent = `${S.sym} ${s.freq} · ${s.flavor}`;
    $('#tz').textContent = crypto ? 'UTC' : 'ET';
    const waiting = S.loading && !S.error && !live;      // a replay being fetched: say so instead of showing an empty chart
    $('#closed').hidden = !S.error && !waiting; $('#closed').classList.toggle('wait', waiting);
    $('#closedTitle').textContent = waiting ? 'Tuning in…' : 'Dead air.'; $('#retryBtn').hidden = !(S.error && S.retry);
    if (waiting) $('#closedMsg').textContent = `Fetching ${S.sym} on ${niceDay(S.date)}.`;
    if (S.error) { $('#closedMsg').textContent = S.error; $('#moodName').textContent = 'Off air'; $('#moodSince').textContent = 'Nothing to play for this session.'; $('#px').textContent = '—'; $('#chg').textContent = ''; $('#ohlc').innerHTML = ''; }
    else if (S.loading) { $('#moodName').textContent = 'Tuning…'; $('#moodSince').textContent = 'Fetching the tape.'; }
    else if (live && !S.N) { $('#moodName').textContent = 'Warming up…'; $('#moodSince').textContent = 'The transmitter is starting. Music follows in under a minute.'; }
    $('#closedBtn').hidden = live || !S.error || (MEDIA && !API);
    const ses = MEDIA && archived(S.sym, S.date);
    [...$('#speedSeg').children].forEach(b => b.disabled = live || (MEDIA && !API && !(ses && ses.speeds.includes(+b.dataset.v))));
    el.scrub.max = Math.max(1, S.N); el.scrub.disabled = (live && !(LB.idx && LB.sym === S.sym)) || !S.N;
    $('#scrubA').textContent = S.N ? hhmm(0) : '--:--';
    $('#scrubB').textContent = live ? 'now' : S.N ? (crypto && S.N === 1440 ? '24:00' : hhmm(S.N)) : '--:--';
    $('#speedNote').textContent = live ? '' /* the pill above the chart already says how far behind the music runs */ : S.speed === 1 ? 'real time' : `1 candle = ${60 / S.speed} s · ${Math.round((S.N || (crypto ? 1440 : 390)) / S.speed)} min in all`;
    $('#livePillTxt').textContent = S.rw ? `${S.rw >= 3600 ? Math.floor(S.rw / 3600) + ' h ' : ''}${Math.floor(S.rw % 3600 / 60)} min behind live · back to live` : `music runs ~${Math.round(lagSeconds())} s behind the tape`;
    $('#livePill').classList.toggle('rw', !!S.rw); $('#scrubB').classList.toggle('golive', live && !!S.rw);
    // $('#modelBadge').textContent = CFG.label + (MEDIA ? ' · one broadcast for every listener' : '');
    renderPlay();
  }

  function renderPlay() {
    const on = S.playing && !S.error;
    el.play.innerHTML = on ? ICON.pause : ICON.play; el.play.setAttribute('aria-label', on ? 'Pause' : 'Play');
    el.app.classList.toggle('paused', !on);
    $('#onairTxt').textContent = S.error ? 'Off air' : on ? (S.mode === 'live' ? 'Live' : 'Replay') : 'Paused';
  }

  function nowMood() {
    if (!S.N || S.error) return null;
    if (S.mode === 'live') { const c = P.current(); return c ? c.meta.mood : null; }
    return S.clips[Math.min(S.clips.length - 1, Math.floor(S.t / S.per))];
  }

  function renderNow() {
    const m = Math.min(S.N - 1, Math.floor(S.t)), q = S.stats, mood = nowMood(), s = st(), live = S.mode === 'live';
    const key = `${m}|${mood}|${S.speed}|${S.playing}|${tracksNow().length}`;
    if (key === S.lastKey) return; S.lastKey = key;
    const qm = Math.min(m, q.valence.length - 1);            // fresher candles can run ahead of the readings
    const val = q.valence[qm], ten = q.tension[qm], ene = q.energy[qm], M = mood ? CFG.moods[mood] : null, bpm = M ? s.bpm + M.off : null;
    const set = (id, left, width) => { const e = $(id); e.style.left = left + '%'; e.style.width = width + '%'; };
    set('#mVal', val >= 0 ? 50 : 50 + val * 50, Math.abs(val) * 50); set('#mTen', 0, ten * 100); set('#mEne', 0, ene * 100); set('#mBpm', 0, bpm ? clamp((bpm - 60) / 130, 0, 1) * 100 : 0);
    $('#vVal').textContent = (val >= 0 ? '+' : '−') + Math.abs(val).toFixed(2);
    $('#vTen').textContent = ten.toFixed(2); $('#vEne').textContent = ene.toFixed(2); $('#vBpm').textContent = bpm ? bpm + ' BPM' : '—';
    $('#wVal').textContent = `${CFG.window}-min return ${q.ret[qm] >= 0 ? '+' : '−'}${Math.abs(q.ret[qm]).toFixed(2)}%`;
    $('#wTen').textContent = `volatility ${q.z[qm].toFixed(1)}× its usual`;
    $('#wEne').textContent = `volume ${q.rv[qm].toFixed(1)}× its usual`;
    $('#wBpm').textContent = M ? `station ${s.bpm} ${M.off >= 0 ? '+' : '−'} ${Math.abs(M.off)} for mood` : '';
    // $('#lkV').textContent = val.toFixed(2); $('#lkT').textContent = ten.toFixed(2); $('#lkE').textContent = ene.toFixed(2);
    const k = S.k[m]; $('#ohlc').innerHTML = ['O', 'H', 'L', 'C'].map((n, i) => `<span><b>${n}</b>${money([k.o, k.h, k.l, k.c][i])}</span>`).join('');

    document.documentElement.style.setProperty('--mood', mood ? COLORS[mood] : C.dim);
    const tracks = tracksNow();
    let ti = tracks.findIndex(tr => S.t >= tr.s && S.t < tr.e); if (ti < 0 && live) ti = tracks.length - 1;
    const tr = tracks[ti];
    if (!M) {
      $('#moodName').textContent = S.playing ? 'Tuning in…' : live ? 'Live tape' : '—';
      $('#moodSince').textContent = S.playing ? 'The first clip is being written.' : 'Press play to start the broadcast.';
      el.prompt.innerHTML = '<span class="fx">The prompt appears once the station is on air.</span>';
    } else {
      $('#moodName').textContent = M.name;
      $('#moodSince').textContent = live ? `Live · ${tr ? 'on air since ' + hhmm(tr.s) : 'just tuned in'}`
        : `Track ${ti + 1} of ${tracks.length} · from ${hhmm(tr.s)} · ${S.speed === 1 ? Math.round(tr.e - tr.s) + ' min' : mmss((tr.e - tr.s) * 60 / S.speed)} long`;
      el.prompt.innerHTML = `<span class="fx">TrackType: Music, VocalType: Instrumental, ${s.genre}.</span> <span class="mk">${M.desc}, ${bpm} BPM</span>`;
    }
    const prev = tracks.slice(Math.max(0, ti - 3), Math.max(0, ti)).reverse();
    el.log.innerHTML = prev.length ? prev.map(p => `<li><i style="background:${COLORS[p.mood]}"></i>${CFG.moods[p.mood].name}<span>${hhmm(p.s)}–${hhmm(p.e)}</span></li>`).join('')
      : `<li class="empty">${live ? 'Tracks appear here as they air.' : 'Nothing played yet.'}</li>`;
  }

  function renderFrame() {
    const m = Math.min(S.N - 1, Math.floor(S.t)), now = candleAt(m), open = S.k[0].o, ch = (now.c / open - 1) * 100;
    $('#px').textContent = money(now.c);
    const chg = $('#chg'); chg.className = 'chg ' + (ch >= 0 ? 'up' : 'down');
    chg.innerHTML = `${ch >= 0 ? '+' : '−'}${Math.abs(ch).toFixed(2)}%<small>${S.mode === 'live' && st().kind === 'crypto' ? 'last 6 h' : st().kind === 'crypto' ? 'since 00:00' : 'since open'}</small>`;
    $('#clock').textContent = hhmm(S.t);
    if (!dragging) el.scrub.value = S.t;
    const p = S.t / S.N * 100, buf = S.mode === 'replay' && P.ac && !P.stalled ? Math.min(100, P.next * S.per / S.N * 100) : p;
    el.scrub.style.setProperty('--p', p + '%'); el.scrub.style.setProperty('--b', Math.max(p, buf) + '%');
    renderNow();
  }

  let bufTick = 0;
  function renderBuf(t) {
    if (t - bufTick < 250) return; bufTick = t;
    $('#dl').disabled = !(S.playing && !S.error && P.current());
    if (S.error || !S.playing) return setBuf('off', S.error ? 'off air' : 'paused');
    const meta = P.lastMeta, how = meta ? (MEDIA ? 'from the broadcast' : meta.cached ? 'last clip from cache' : `last clip written in ${(meta.ms / 1000).toFixed(1)} s`) : '';
    if (S.mode !== 'live' && MEDIA && P.stalled) return setBuf('wait', !S.lib && S.audio.length < S.clips.length && P.next >= S.audio.length ? 'writing the next clip…' : 'tuning in…', how);
    if (S.mode === 'live') return P.current() ? setBuf('', 'live', how) : setBuf('wait', 'tuning in…', 'waiting for the next interval');
    if (P.stalled) return setBuf('wait', 'writing the next clip…', how);
    const n = P.ahead(); setBuf('', `${n} clip${n === 1 ? '' : 's'} queued`, how);
  }

  // ------------------------------------------------------------------ controls
  const segOn = (id, v) => [...$(id).children].forEach(c => c.classList.toggle('on', c.dataset.v === String(v)));
  const seg = (id, fn) => $(id).addEventListener('click', e => { const b = e.target.closest('button'); if (!b || b.disabled) return; segOn(id, b.dataset.v); fn(b.dataset.v); });

  function setModeUI(mode) {
    S.mode = mode; const live = mode === 'live';
    $('#livePill').hidden = !live; $('#dateField')?.classList.toggle('is-live', live);
    $('#spoil').disabled = live; if (live) { S.spoilers = false; $('#spoil').checked = false; }
    [...$('#speedSeg').children].forEach(b => b.disabled = live);
    $('#speedBox').hidden = live; $('#spoilSwitch').hidden = live;      // live has one speed and no future to show
  }
  $('#goLive').onclick = () => {
    if (S.mode === 'live') return;
    if ((st().kind !== 'crypto' && !(API && CFG.stations[S.sym])) || (MEDIA && !API && CFG.live.length && !CFG.live.includes(S.sym))) S.sym = (MEDIA && !API && CFG.live[0]) || 'BTC';
    setModeUI('live'); load();
  };
  // seg('#srcSeg', v => { $('#srcAi').hidden = v !== 'ai'; $('#srcArtists').hidden = v !== 'artists'; });
  // Save the clip on air as a WAV: just its main part, so it is exactly as long as its bars and drops into a project.
  function clipWav(buffer, from, seconds) {
    const sr = buffer.sampleRate, a = Math.round(from * sr), n = Math.min(Math.round(seconds * sr), buffer.length - a), ch = buffer.numberOfChannels;
    const out = new DataView(new ArrayBuffer(44 + n * ch * 2)), str = (o, t) => [...t].forEach((c, i) => out.setUint8(o + i, c.charCodeAt(0)));
    str(0, 'RIFF'); out.setUint32(4, 36 + n * ch * 2, true); str(8, 'WAVEfmt '); out.setUint32(16, 16, true); out.setUint16(20, 1, true);
    out.setUint16(22, ch, true); out.setUint32(24, sr, true); out.setUint32(28, sr * ch * 2, true); out.setUint16(32, ch * 2, true); out.setUint16(34, 16, true);
    str(36, 'data'); out.setUint32(40, n * ch * 2, true);
    const data = Array.from({ length: ch }, (_, c) => buffer.getChannelData(c));
    for (let i = 0, o = 44; i < n; i++) for (let c = 0; c < ch; c++, o += 2) out.setInt16(o, Math.round(clamp(data[c][a + i], -1, 1) * 32767), true);
    return new Blob([out], { type: 'audio/wav' });
  }
  // Sharing: always the station's own address (never the bare front door), so the link's preview names it.
  const shareUrl = () => 'https://stonksfm.com' + (S.mode === 'live' ? `/live/${S.sym.toLowerCase()}` : `/replay/${S.sym.toLowerCase()}/${S.date}`);
  const shareText = () => {
    const m = nowMood(), name = st().name;
    if (S.mode === 'live') return `Listening to ${name} on Stonks FM${m && S.playing ? `. It's a ${CFG.moods[m].name.toLowerCase()} right now` : ''} 🔊`;
    const d = new Date(S.date + 'T12:00:00Z').toLocaleDateString('en-GB', { day: 'numeric', month: 'long', year: 'numeric', timeZone: 'UTC' });
    return `${name} on ${d}, as music 🔊`;
  };
  $('#shareX').onclick = e => { e.currentTarget.href = `https://twitter.com/intent/tweet?text=${encodeURIComponent(shareText())}&url=${encodeURIComponent(shareUrl())}`; };
  $('#shareCopy').onclick = async e => {
    const b = e.currentTarget;
    try { await navigator.clipboard.writeText(shareUrl()); } catch (err) { return; }
    b.classList.add('done'); $('#shareCopyTxt').textContent = 'Copied'; setTimeout(() => { b.classList.remove('done'); $('#shareCopyTxt').textContent = 'Copy link'; }, 1600);
  };
  $('#dl').onclick = () => {
    const cur = P.current(); if (!cur) return;
    const m = cur.meta, part = /\/bridge\//.test(m.id || '') ? `${m.id.split('/')[2]}-bridge` : m.mood;
    const stamp = S.mode === 'live' ? 'live' : `${S.date}_${hhmm(S.t).replace(':', '')}`;
    const a = document.createElement('a');
    a.href = URL.createObjectURL(clipWav(cur.src.buffer, m.pre + cur.skip, m.main));
    a.download = `stonksfm_${S.sym}_${part}_${m.bpm}bpm_${stamp}.wav`;
    a.click(); setTimeout(() => URL.revokeObjectURL(a.href), 5000);
    $('#dl').classList.add('done'); $('#dlTxt').textContent = 'Saved';
    setTimeout(() => { $('#dl').classList.remove('done'); $('#dlTxt').textContent = 'Download this clip'; }, 1500);
  };
  seg('#speedSeg', v => { if (+v === S.speed) return; S.speed = +v; load(S.t); });

  $('#spoil').onchange = e => { S.spoilers = e.target.checked; S.snap = true; navMode = 'replace'; syncUrl(); };
  $('#vol').oninput = e => { if (P.master) P.master.gain.value = +e.target.value; };
  el.play.onclick = () => {
    if (S.error) return;
    P.init(); P.ac.resume();                                  // must happen inside the click, or browsers keep audio muted
    if (S.loading || !S.N) { S.playing = !S.playing; renderPlay(); return; }   // still fetching the tape: load() starts playback when it lands
    if (S.mode === 'replay' && S.t >= S.N - .05) S.t = 0;
    S.playing = !S.playing;
    if (S.playing) P.start(); else P.reset();
    S.lastKey = ''; renderPlay();
  };
  addEventListener('keydown', e => { if (e.code === 'Space' && !/INPUT|BUTTON/.test(document.activeElement.tagName)) { e.preventDefault(); el.play.click(); } });

  let dragging = false, seekTimer = null;
  function seek(t) {
    if (!S.N) return;
    if (S.mode === 'live') {                             // rewind. Live keeps moving, so the position is "this far behind live"
      if (!LB.idx || LB.sym !== S.sym) return;
      const liveT = (wallNow() * 1000 - (lagSeconds() - S.rw) * 1000 - S.k[0].t) / 60000;
      let rw = clamp((liveT - t) * 60, 0, Math.max(0, (liveT - LIB_WINDOW - 1) * 60));
      if (rw < 20) rw = 0;
      S.rw = rw; S.liveTracks = []; LB.moods.clear(); S.snap = true; S.lastKey = ''; renderStatic();
      if (S.playing) { P.reset(); clearTimeout(seekTimer); seekTimer = setTimeout(() => S.playing && P.start(), 180); }
      return;
    }
    S.t = clamp(t, 0, S.N - .01); S.snap = true; S.lastKey = '';
    if (S.playing) { P.reset(); P.hold = S.t * 60 / S.speed; clearTimeout(seekTimer); seekTimer = setTimeout(() => S.playing && P.start(), 180); }
  }
  $('#livePill').onclick = $('#scrubB').onclick = () => { if (S.mode === 'live' && S.rw) seek(1e9); };      // back to live
  el.scrub.addEventListener('pointerdown', () => dragging = true);
  addEventListener('pointerup', () => dragging = false);
  el.scrub.oninput = () => seek(+el.scrub.value);
  const daySeek = e => { const r = day.getBoundingClientRect(); seek((e.clientX - r.left) / r.width * S.N); };
  day.addEventListener('pointerdown', e => { day.setPointerCapture(e.pointerId); daySeek(e); day.onpointermove = daySeek; });
  day.addEventListener('pointerup', () => day.onpointermove = null);

  // el.date.onchange = () => { if (el.date.value) tune({ date: el.date.value }); };
  // The calendar. Days that have not finished (and weekends, on a stock station) cannot be picked; storied days carry a dot.
  const cal = $('#cal'); let calMonth = '';
  const CHEV = d => `<svg viewBox="0 0 8 12" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"><path d="${d}"/></svg>`;
  function drawCal() {
    const last = utcDay(-1), [y, m] = calMonth.split('-').map(Number), first = new Date(Date.UTC(y, m - 1, 1)), days = new Date(Date.UTC(y, m, 0)).getUTCDate();
    const stock = st().kind !== 'crypto', sel = S.mode === 'live' ? '' : S.date, pad = n => String(n).padStart(2, '0'), story = d => CFG.sessions.some(x => x.t === S.sym && x.date === d && (!MEDIA || x.speeds));
    let h = `<div class="cal-head"><button data-m="-1" aria-label="Previous month">${CHEV('M6 1 1.5 6 6 11')}</button><b>${first.toLocaleDateString('en-GB', { month: 'long', year: 'numeric', timeZone: 'UTC' })}</b><button data-m="1" aria-label="Next month" ${calMonth >= last.slice(0, 7) ? 'disabled' : ''}>${CHEV('M2 1 6.5 6 2 11')}</button></div><div class="cal-grid">`;
    h += ['M', 'T', 'W', 'T', 'F', 'S', 'S'].map(d => `<span>${d}</span>`).join('') + '<i></i>'.repeat((first.getUTCDay() + 6) % 7);
    let dots = 0;
    for (let d = 1; d <= days; d++) {
      const iso = `${y}-${pad(m)}-${pad(d)}`, off = iso > last || (stock && isWeekend(iso)), dot = story(iso); dots += dot;
      h += `<button data-d="${iso}" class="${iso === sel ? 'sel' : ''}${dot ? ' story' : ''}" ${off ? 'disabled' : ''}>${d}</button>`;
    }
    cal.innerHTML = h + `</div>${dots ? '<div class="cal-foot"><i></i>a storied day</div>' : ''}`;
  }
  const closeCal = () => { cal.hidden = true; $('#dateBtn').setAttribute('aria-expanded', 'false'); };
  $('#dateBtn').onclick = e => {
    e.stopPropagation();
    if (!cal.hidden) return closeCal();
    calMonth = (S.mode === 'live' ? utcDay(-1) : S.date).slice(0, 7); drawCal(); cal.hidden = false; $('#dateBtn').setAttribute('aria-expanded', 'true');
  };
  cal.onclick = e => {
    e.stopPropagation();
    const b = e.target.closest('button'); if (!b || b.disabled) return;
    if (b.dataset.m) { const [y, m] = calMonth.split('-').map(Number); calMonth = new Date(Date.UTC(y, m - 1 + +b.dataset.m, 1)).toISOString().slice(0, 7); return drawCal(); }
    closeCal(); tune({ date: b.dataset.d, replay: true });
  };
  addEventListener('click', closeCal); addEventListener('keydown', e => { if (e.key === 'Escape') closeCal(); });
  $('#retryBtn').onclick = () => load();
  const step = dir => { let d = addDays(S.date, dir); if (st().kind !== 'crypto') while (isWeekend(d)) d = addDays(d, dir); if (d > utcDay()) return; tune({ date: d }); };
  // $('#prevDay').onclick = () => step(-1); $('#nextDay').onclick = () => step(1);
  $('#closedBtn').onclick = () => step(-1);

  // $('#search').addEventListener('keydown', e => {
  //   if (e.key !== 'Enter') return;
  //   const t = e.target.value.trim().toUpperCase().replace(/[^A-Z.\-]/g, ''); if (!t) return;
  //   tune({ sym: t }); e.target.value = ''; e.target.blur();
  // });

  // ------------------------------------------------------------------ loop
  function frame(now) {
    if (S.N && !S.error) {
      if (S.mode === 'live') S.t = clamp((wallNow() * 1000 - lagSeconds() * 1000 - S.k[0].t) / 60000, 0, S.N - .001);
      else if (S.playing && P.ac) {
        const L = CFG.clipSeconds;
        if (!P.stalled && P.next < S.clips.length && P.pos() >= P.next * L - .02) { P.hold = P.next * L; P.stalled = true; }   // ran out of rendered audio: hold the tape
        S.t = Math.max(0, P.pos() * S.speed / 60);
        if (S.t >= S.N - .01) { S.t = S.N - .01; S.playing = false; P.reset(); renderPlay(); }
      }
      renderFrame();
    }
    drawTape(); drawDay(); drawViz(); renderBuf(now);
  }
  function loop(now) {
    try { frame(now); } catch (e) { console.error(e); }
    requestAnimationFrame(loop);
  }

  (async () => {
    CFG = await (await fetch(MEDIA ? MEDIA + '/index.json' : '/api/stations', { cache: 'no-cache' })).json();
    if (MEDIA) {
      API = await fetch('/api/config').then(r => r.ok && /json/.test(r.headers.get('content-type') || '') ? r.json() : null).then(d => !!(d && d.api)).catch(() => false);
      // $('#search').closest('.field').hidden = !API;               // without a transmitter the archive holds fixed sessions only
      // same clock for every listener: Cloudflare tells the time at /cdn-cgi/trace
      fetch('/cdn-cgi/trace').then(r => r.ok ? r.text() : '').then(t => { const m = /^ts=([\d.]+)/m.exec(t); if (m && !ASOF) S.offset = m[1] * 1000 - Date.now(); }).catch(() => {});
      if (ASOF) S.offset = ASOF - Date.now();
    }
    if (!qMarket) MARKET = await Promise.race([
      fetch(`/api/market?symbol=QQQ${ASOF ? '&asof=' + ASOF : ''}`).then(r => r.ok ? r.json() : null).then(d => d ? !!d.open : null).catch(() => null),
      sleep(1500).then(() => null)]);
    if (MARKET === null) MARKET = clockOpen();
    buildDial(); renderStatic();
    window.radio = { S, P, LB };                 // handy in the console when tuning the mix
    requestAnimationFrame(loop);
    addEventListener('resize', () => S.snap = true);
    applyRoute();                            // opens on what the address names; with no station in it, live Bitcoin
  })();
})();
