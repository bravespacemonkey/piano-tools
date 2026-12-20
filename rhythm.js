// rhythm.js: tempo, beat grid, meter, note values and bars from a piano session.
// Plain browser + node module, no dependencies. Browser: window.Rhythm. Node: require('./rhythm.js').
// All times are ms on the session clock (the same clock as session.events[].t).
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.Rhythm = factory();
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  const DEFAULTS = {
    hand: { mode: 'split', split: 60, lhChannel: 3 }, // the same settings as index.html
    chordMs: 45,          // onsets closer than this are one chord
    minBpm: 40, maxBpm: 200,
    bpm: null,            // override: tempo the player meant
    meter: null,          // override: '2/4' | '3/4' | '4/4' | '6/8' | '9/8' | '12/8'
    firstDownbeatMs: null,// override: time of the first beat 1
    force: false,         // give note values even when the quality is 'loose'
  };

  // ---------- small helpers ----------
  const median = a => { if (!a.length) return NaN; const s = a.slice().sort((x, y) => x - y), m = s.length >> 1; return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2; };
  const mean = a => a.length ? a.reduce((x, y) => x + y, 0) / a.length : 0;
  const sd = a => { const m = mean(a); return Math.sqrt(mean(a.map(x => (x - m) * (x - m)))); };
  const rms = a => a.length ? Math.sqrt(mean(a.map(x => x * x))) : 0;
  const clamp = (x, lo, hi) => Math.max(lo, Math.min(hi, x));
  const r3 = x => Math.round(x * 1000) / 1000;

  function handFor(midi, channel, h) {
    if (h.mode === 'channel') return channel === h.lhChannel ? 'left' : 'right';
    return midi >= h.split ? 'right' : 'left';
  }

  // ---------- 1. notes from the stored session ----------
  // session = { events: [{ t, d: [status, d1, d2] }], clock | midiClock: [ms], durationMs }
  // or { notes: [{ note|midi, velocity, channel, start, end, release? }] }.
  // Each note gets start, release (key up) and end (sound stops: key up, or pedal up when the pedal held it).
  function notesFromSession(session, opts) {
    const h = Object.assign({}, DEFAULTS.hand, (opts && opts.hand) || {});
    const clock = (session.clock || session.midiClock || []).slice().sort((a, b) => a - b);
    let notes = [], pedal = [];
    if (Array.isArray(session.notes)) {
      notes = session.notes.map(n => ({ midi: n.midi != null ? n.midi : n.note, velocity: n.velocity || 64, channel: n.channel || 1,
        start: n.start, release: n.release != null ? n.release : n.end, end: n.end != null ? n.end : n.release }));
      pedal = (session.pedal || []).slice();
    } else {
      const ev = (session.events || []).filter(e => e.d && e.d.length >= 2 && e.d[0] >= 0x80 && e.d[0] <= 0xEF).slice().sort((a, b) => a.t - b.t);
      const endMs = session.durationMs != null ? session.durationMs : (ev.length ? ev[ev.length - 1].t : 0);
      const open = new Map(), waiting = new Map(), down = new Map();
      const finish = (key, t) => { const n = open.get(key); if (n) { if (n.release == null) n.release = t; n.end = Math.max(t, n.start); open.delete(key); } };
      for (const e of ev) {
        const d = e.d, type = d[0] & 0xF0, ch = (d[0] & 0x0F) + 1, key = ch * 128 + d[1];
        if (type === 0x90 && d[2] > 0) {
          finish(key, e.t);
          const n = { midi: d[1], velocity: d[2], channel: ch, start: e.t, release: null, end: null };
          open.set(key, n); notes.push(n);
          if (waiting.has(ch)) waiting.get(ch).delete(key);
        } else if (type === 0x80 || type === 0x90) {
          const n = open.get(key); if (!n) continue;
          n.release = e.t;
          if (down.has(ch)) { if (!waiting.has(ch)) waiting.set(ch, new Set()); waiting.get(ch).add(key); } else finish(key, e.t);
        } else if (type === 0xB0 && d[1] === 64) {
          if (d[2] >= 64) { if (!down.has(ch)) down.set(ch, e.t); }
          else if (down.has(ch)) { pedal.push({ down: down.get(ch), up: e.t, channel: ch }); down.delete(ch); for (const k of waiting.get(ch) || []) finish(k, e.t); waiting.delete(ch); }
        }
      }
      for (const k of Array.from(open.keys())) finish(k, endMs);
      for (const [ch, t] of down) pedal.push({ down: t, up: endMs, channel: ch });
    }
    notes.forEach(n => { n.hand = handFor(n.midi, n.channel, h); if (n.release == null) n.release = n.end; });
    notes.sort((a, b) => a.start - b.start || a.midi - b.midi);
    return { notes, pedal, clock, durationMs: session.durationMs };
  }

  // Onsets closer than chordMs form one group (a chord). The group time is the mean start.
  function onsetGroups(notes, chordMs) {
    const groups = [];
    for (const n of notes) {
      const g = groups[groups.length - 1];
      if (g && n.start - g.first <= chordMs) { g.notes.push(n); }
      else groups.push({ first: n.start, notes: [n] });
    }
    for (const g of groups) {
      g.t = mean(g.notes.map(n => n.start));
      g.vel = Math.max(...g.notes.map(n => n.velocity));
      g.minPitch = Math.min(...g.notes.map(n => n.midi));
      g.w = (g.vel / 127) * (1 + 0.15 * Math.min(4, g.notes.length - 1));
    }
    return groups;
  }

  // ---------- 2. tempo ----------
  // Score every beat period from 40 to 200 BPM by how well the gaps between onsets fit
  // simple multiples of it (1 beat counts most, then 1/2 and 2, then 1/4, 3, 4 ...).
  const RATIOS = [[1, 1], [2, 0.6], [0.5, 0.6], [4, 0.35], [3, 0.35], [1.5, 0.3], [0.25, 0.3], [0.75, 0.2], [1 / 3, 0.25], [2 / 3, 0.25]];
  function estimatePeriod(groups, o) {
    const iois = [];
    for (let i = 1; i < groups.length; i++) { const d = groups[i].t - groups[i - 1].t; if (d >= 80 && d <= 4000) iois.push(d); }
    if (iois.length < 4) return null;
    const cands = [];
    const pMin = 60000 / o.maxBpm, pMax = 60000 / o.minBpm;
    for (let p = pMin; p <= pMax; p *= 1.005) {
      let s = 0;
      for (const d of iois) {
        let best = 0;
        for (const [r, w] of RATIOS) { const e = Math.log(d / (r * p)); best = Math.max(best, w * Math.exp(-e * e / (2 * 0.045 * 0.045))); }
        s += best;
      }
      const prior = Math.exp(-Math.pow(Math.log2(60000 / p / 100), 2) / 2); // mild pull to 100 BPM
      cands.push({ p, s: s / iois.length * (0.8 + 0.2 * prior) });
    }
    const best = cands.reduce((a, b) => (b.s > a.s ? b : a));
    const rival = cands.filter(c => Math.abs(Math.log(c.p / best.p)) > 0.08).reduce((a, b) => (b.s > a.s ? b : a), { s: 0 });
    return { period: best.p, confidence: best.s / (best.s + rival.s) };
  }

  // Dynamic-programming beat tracker (after D. Ellis, 2007): beats sit on strong onsets,
  // and each beat gap is punished by how far it is from the period (log ratio squared).
  // Slow drift costs little; a jump costs much.
  function trackBeats(groups, period, tightness) {
    const F = 10, alpha = tightness || 20;
    const t0 = groups[0].t - period, t1 = groups[groups.length - 1].t + period;
    const N = Math.ceil((t1 - t0) / F) + 1, O = new Float64Array(N);
    for (const g of groups) {
      const c = (g.t - t0) / F;
      for (let k = Math.floor(c - 6); k <= Math.ceil(c + 6); k++) if (k >= 0 && k < N) O[k] += g.w * Math.exp(-((k - c) * (k - c)) / (2 * 2 * 2));
    }
    const P = period / F, lo = Math.round(P / 1.5), hi = Math.round(P * 1.5);
    const pen = new Float64Array(hi + 1);
    for (let d = lo; d <= hi; d++) { const l = Math.log(d / P); pen[d] = alpha * l * l; }
    const C = new Float64Array(N), back = new Int32Array(N).fill(-1);
    for (let t = 0; t < N; t++) {
      let best = 0, arg = -1;
      for (let d = lo; d <= hi && t - d >= 0; d++) { const v = C[t - d] - pen[d]; if (v > best) { best = v; arg = t - d; } }
      C[t] = O[t] + best; back[t] = arg;
    }
    let end = N - 1;
    for (let t = Math.max(0, N - 1 - hi); t < N; t++) if (C[t] > C[end]) end = t;
    const beats = [];
    for (let t = end; t >= 0; t = back[t]) beats.unshift(t0 + t * F);
    return beats;
  }

  // Local straight-line fit over +-k beats: removes finger jitter, keeps slow tempo change.
  function smoothBeats(b, k) {
    const out = [];
    for (let i = 0; i < b.length; i++) {
      const a = Math.max(0, i - k), z = Math.min(b.length - 1, i + k);
      let sx = 0, sy = 0, sxx = 0, sxy = 0, n = 0;
      for (let j = a; j <= z; j++) { sx += j; sy += b[j]; sxx += j * j; sxy += j * b[j]; n++; }
      const den = n * sxx - sx * sx;
      out.push(den ? (sy * sxx - sx * sxy) / den + i * (n * sxy - sx * sy) / den : b[i]);
    }
    return out;
  }

  // Grow the grid so it covers [from, to], with the edge periods.
  function extend(b, from, to) {
    b = b.slice();
    if (b.length < 2) return b;
    while (b[0] > from) b.unshift(b[0] - (b[1] - b[0]));
    while (b[b.length - 1] < to) { const n = b.length; b.push(b[n - 1] + (b[n - 1] - b[n - 2])); }
    return b;
  }

  // Beat position (fractional beat index) of a time, and the inverse.
  function posOf(beats, t) {
    const n = beats.length;
    if (t <= beats[0]) return (t - beats[0]) / (beats[1] - beats[0]);
    if (t >= beats[n - 1]) return n - 1 + (t - beats[n - 1]) / (beats[n - 1] - beats[n - 2]);
    let lo = 0, hi = n - 1;
    while (hi - lo > 1) { const m = (lo + hi) >> 1; if (beats[m] <= t) lo = m; else hi = m; }
    return lo + (t - beats[lo]) / (beats[lo + 1] - beats[lo]);
  }
  function timeOf(beats, x) {
    const n = beats.length;
    if (x <= 0) return beats[0] + x * (beats[1] - beats[0]);
    if (x >= n - 1) return beats[n - 1] + (x - n + 1) * (beats[n - 1] - beats[n - 2]);
    const i = Math.floor(x);
    return beats[i] + (x - i) * (beats[i + 1] - beats[i]);
  }

  // How well onsets sit on the half-beat (or third-beat) grid: 1 = all on it, about 0.4 = random.
  function gridFit(groups, beats, sub) {
    const s = sub || 2;
    let a = 0, w = 0;
    for (const g of groups) { const x = posOf(beats, g.t) * s, d = Math.abs(x - Math.round(x)) / s; a += g.w * Math.exp(-(d / 0.08) * (d / 0.08) / 2); w += g.w; }
    return w ? a / w : 0;
  }

  // MIDI clock: 24 ticks per quarter. The page stores no Start (FA) message, so the tick that
  // is beat 1 is not known. Try the 24 offsets and keep the one the onsets fit best.
  function beatsFromClock(clock, groups) {
    if (clock.length < 48) return null;
    const segs = []; let cur = [clock[0]];
    for (let i = 1; i < clock.length; i++) { if (clock[i] - clock[i - 1] > 250) { segs.push(cur); cur = []; } cur.push(clock[i]); }
    segs.push(cur);
    const seg = segs.reduce((a, b) => (b.length > a.length ? b : a));
    if (seg.length < 48) return null;
    // smooth tick times (USB and browser jitter) with a +-12 tick straight-line fit
    const sm = smoothBeats(seg, 12);
    let best = null;
    for (let off = 0; off < 24; off++) {
      const b = []; for (let k = off; k < sm.length; k += 24) b.push(sm[k]);
      if (b.length < 3) continue;
      const near = groups.filter(g => g.t >= b[0] - 2000 && g.t <= b[b.length - 1] + 2000);
      // the phase: onsets on the beat itself; the check: onsets on the half-beat grid
      const onBeat = gridFit(near, b, 1);
      if (!best || onBeat > best.onBeat) best = { beats: b, onBeat, fit: gridFit(near, b, 2), off };
    }
    if (!best) return null;
    const span = [seg[0], seg[seg.length - 1]];
    const inside = groups.filter(g => g.t >= span[0] && g.t <= span[1]).length / groups.length;
    return Object.assign(best, { cover: inside });
  }

  // ---------- 3. meter ----------
  const METERS = {
    '2/4': { num: 2, den: 4, beatsPerBar: 2, beatQuarters: 1, sub: 2 },
    '3/4': { num: 3, den: 4, beatsPerBar: 3, beatQuarters: 1, sub: 2 },
    '4/4': { num: 4, den: 4, beatsPerBar: 4, beatQuarters: 1, sub: 2 },
    '6/8': { num: 6, den: 8, beatsPerBar: 2, beatQuarters: 1.5, sub: 3 },
    '9/8': { num: 9, den: 8, beatsPerBar: 3, beatQuarters: 1.5, sub: 3 },
    '12/8': { num: 12, den: 8, beatsPerBar: 4, beatQuarters: 1.5, sub: 3 },
  };
  const COMPOUND = { 2: '6/8', 3: '9/8', 4: '12/8' }, SIMPLE = { 2: '2/4', 3: '3/4', 4: '4/4' };

  // Off-beat onsets near 1/3 and 2/3 of the beat, against those near 1/2 (and 1/4, 3/4).
  function subdivision(groups, beats) {
    let three = 0, two = 0;
    for (const g of groups) {
      const f = posOf(beats, g.t) - Math.floor(posOf(beats, g.t) + 0.12);
      const fr = f < 0 ? f + 1 : f;
      if (fr < 0.12 || fr > 0.88) continue;
      const d3 = Math.min(Math.abs(fr - 1 / 3), Math.abs(fr - 2 / 3)), d2 = Math.min(Math.abs(fr - 0.5), Math.abs(fr - 0.25), Math.abs(fr - 0.75));
      if (d3 < 0.06 && d3 < d2) three++; else if (d2 < 0.06) two++;
    }
    return { three, two, compound: three >= 8 && two <= 0.1 * three };
  }

  // Accent per beat: loudness, a low bass note and a long note each point to beat 1.
  // Repetition: bars repeat their pitch and rhythm pattern at the bar length.
  function guessMeter(groups, beats, compound) {
    const nb = beats.length, on = new Array(nb).fill(null), vec = [];
    for (let j = 0; j < nb; j++) vec.push(new Float64Array(16));
    const mins = [];
    for (const g of groups) {
      const x = posOf(beats, g.t), j = Math.round(x);
      const jb = Math.floor(x + 0.12);
      if (jb >= 0 && jb < nb) {
        for (const n of g.notes) vec[jb][n.midi % 12] += 1;
        const f = clamp(x - jb, 0, 0.99); vec[jb][12 + Math.floor((f + 0.125) * 4) % 4] += 1;
      }
      if (j < 0 || j >= nb || Math.abs(x - j) > 0.15) continue;
      const held = Math.max(...g.notes.map(n => posOf(beats, n.release) - x));
      on[j] = { vel: g.vel, minPitch: g.minPitch, held: clamp(held, 0, 4) };
      mins.push(g.minPitch);
    }
    const present = on.filter(Boolean);
    if (present.length < 6) return null;
    const vm = mean(present.map(o => o.vel)), vs = sd(present.map(o => o.vel)) || 1, pm = median(mins);
    const acc = on.map(o => (o ? (o.vel - vm) / vs + 0.7 * clamp((pm - o.minPitch) / 12, 0, 1) * 2 + 0.5 * (o.held / 2) : -1));
    const accSd = sd(acc) || 1;
    const cos = (a, b) => { let d = 0, x = 0, y = 0; for (let i = 0; i < 16; i++) { d += a[i] * b[i]; x += a[i] * a[i]; y += b[i] * b[i]; } return x && y ? d / Math.sqrt(x * y) : null; };
    const rep = L => { const s = []; for (let j = 0; j + L < nb; j++) { const c = cos(vec[j], vec[j + L]); if (c != null) s.push(c); } return s.length ? mean(s) : 0; };
    const rep3 = Math.max(rep(3), rep(6)), rep4 = Math.max(rep(4), rep(8));
    const prior = { 2: -0.15, 3: 0, 4: 0.15 };
    const cands = [];
    for (const m of [2, 3, 4]) {
      let best = null;
      for (let ph = 0; ph < m; ph++) {
        const a = [], b = [];
        acc.forEach((v, j) => ((j % m) === ph ? a : b).push(v));
        const c = (mean(a) - mean(b)) / accSd;
        if (!best || c > best.c) best = { m, ph, c };
      }
      best.score = best.c + prior[m] + (m === 3 ? 1 : -1) * (rep3 - rep4);
      cands.push(best);
    }
    cands.sort((a, b) => b.score - a.score);
    const T = 0.25, z = cands.reduce((s, c) => s + Math.exp((c.score - cands[0].score) / T), 0);
    const top = cands[0];
    return { name: (compound ? COMPOUND : SIMPLE)[top.m], phase: top.ph, confidence: 1 / z,
      scores: cands.map(c => ({ meter: (compound ? COMPOUND : SIMPLE)[c.m], score: r3(c.score) })) };
  }

  // ---------- 4. note values ----------
  // Durations in 1/12 quarter units (k). 12 = quarter, 4 = eighth triplet.
  const NAMES = { 72: 'dotted whole', 48: 'whole', 36: 'dotted half', 24: 'half', 18: 'dotted quarter', 16: 'half triplet', 12: 'quarter',
    9: 'dotted eighth', 8: 'quarter triplet', 6: 'eighth', 4: 'eighth triplet', 3: 'sixteenth', 2: 'sixteenth triplet' };
  const UNITS = Object.keys(NAMES).map(Number).sort((a, b) => b - a);
  // Fewest tied values that add up to k; the bigger value comes first.
  function splitValue(k) {
    if (k <= 0) return [];
    if (NAMES[k]) return [k];
    const best = [[]];
    for (let i = 1; i <= k; i++) {
      let pick = null;
      for (const u of UNITS) if (u <= i && best[i - u] && (!pick || best[i - u].length + 1 < pick.length)) pick = [u].concat(best[i - u]);
      best[i] = pick;
    }
    return best[k] || [k];
  }
  const valueName = quarters => { const k = Math.round(quarters * 12); return NAMES[k] || splitValue(k).map(u => NAMES[u] || (u + '/12 quarter')).join(' + '); };
  const fracText = f => { const t = [[0, '0'], [1 / 4, '1/4'], [1 / 3, '1/3'], [1 / 2, '1/2'], [2 / 3, '2/3'], [3 / 4, '3/4'], [1 / 6, '1/6'], [5 / 6, '5/6']]; for (const [v, s] of t) if (Math.abs(f - v) < 1e-6) return s; return String(r3(f)); };

  // ---------- main ----------
  function analyze(session, options) {
    const o = Object.assign({}, DEFAULTS, options || {});
    const data = notesFromSession(session, o);
    const notes = data.notes;
    const res = { tempo: null, beats: [], meter: null, bars: [], notes: [], rests: [], pedal: [], quality: { level: 'none', reasons: [] } };
    if (notes.length < 8) { res.quality = { level: 'none', reasons: ['fewer than 8 notes'] }; res.notes = notes.map(n => plainNote(n)); return res; }
    const groups = onsetGroups(notes, o.chordMs);
    const lastEnd = Math.max(...notes.map(n => n.release));

    // tempo and beat grid
    let beats = null, source = 'estimate', tconf = 0;
    const clockInfo = !o.bpm && data.clock.length ? beatsFromClock(data.clock, groups) : null;
    let est = null;
    if (o.bpm) { est = { period: 60000 / o.bpm, confidence: 1 }; source = 'override'; }
    else est = estimatePeriod(groups, o);
    if (est) {
      beats = smoothBeats(trackBeats(groups, est.period), 4);
      tconf = est.confidence;
    }
    if (clockInfo) {
      const estFit = beats ? gridFit(groups, beats, 2) : 0;
      if (clockInfo.fit >= 0.6 && clockInfo.cover >= 0.8 && clockInfo.fit >= estFit - 0.1) {
        beats = clockInfo.beats; source = 'midi-clock'; tconf = clamp(clockInfo.fit, 0, 0.99);
      } else res.quality.reasons.push('MIDI clock present but the playing does not follow it (fit ' + r3(clockInfo.fit) + ', notes inside the clock ' + Math.round(clockInfo.cover * 100) + '%); tempo estimated from the notes');
    }
    if (!beats || beats.length < 4) { res.quality = { level: 'loose', reasons: res.quality.reasons.concat(['no steady beat found']) }; res.notes = notes.map(n => plainNote(n)); return res; }
    beats = extend(beats, groups[0].t - 1, lastEnd + 1);

    // meter
    let subInfo = subdivision(groups, beats);
    let mg = guessMeter(groups, beats, subInfo.compound);
    // A beat faster than 140 BPM is most likely the eighth note: group 3 (giving 6/8, 9/8, 12/8) or 2.
    const span = beats.filter(b => b >= groups[0].t && b <= lastEnd);
    const bpm0 = span.length > 2 ? 60000 * (span.length - 1) / (span[span.length - 1] - span[0]) : 0;
    if (!o.bpm && mg && bpm0 > 140) {
      const k = METERS[mg.name].beatsPerBar === 3 ? 3 : 2, nb = [];
      for (let j = mg.phase % k; j < beats.length; j += k) nb.push(beats[j]);
      if (nb.length >= 4) {
        beats = extend(nb, groups[0].t - 1, lastEnd + 1);
        if (est) tconf = Math.min(tconf, 0.7);
        subInfo = subdivision(groups, beats);
        mg = guessMeter(groups, beats, subInfo.compound || k === 3);
      }
    }
    let meter, mconf, phase;
    if (o.meter && METERS[o.meter]) { meter = o.meter; mconf = 1; phase = mg && METERS[o.meter].beatsPerBar === METERS[mg.name].beatsPerBar ? mg.phase : 0; }
    else if (mg) { meter = mg.name; mconf = mg.confidence; phase = mg.phase; }
    else { meter = subInfo.compound ? '6/8' : '4/4'; mconf = 0; phase = 0; res.quality.reasons.push('too few on-beat notes to guess the meter'); }
    const M = METERS[meter], bpb = M.beatsPerBar, sub = M.sub;
    // first downbeat: an override time, else the first beat 1 at or after the first note.
    // Notes before it are a pickup (bar 0).
    const firstPos = posOf(beats, groups[0].t);
    let db;
    if (o.firstDownbeatMs != null) db = Math.round(posOf(beats, o.firstDownbeatMs));
    else { const f = Math.ceil(firstPos - 0.15); db = f + (((phase - f) % bpb) + bpb) % bpb; }

    // the grids the playing uses: always 1/sub of a beat; 1/(2*sub) and triplets only when the onsets show them
    const X = groups.map(g => posOf(beats, g.t));
    const snapTo = (x, s) => Math.round(x * s) / s;
    const fine = X.filter(x => Math.abs(x - snapTo(x, sub)) > 0.17 / (sub / 2) && Math.abs(x - snapTo(x, 2 * sub)) < 0.08 / (sub / 2)).length;
    const useFine = fine >= 3 && fine >= 0.08 * X.length;
    const tri = sub === 2 ? X.filter(x => Math.abs(x - snapTo(x, 2)) > 0.12 && Math.abs(x - snapTo(x, 3)) < 0.06 && Math.abs(x - snapTo(x, 3)) < Math.abs(x - snapTo(x, 4))).length : 0;
    const useTri = tri >= 3 && tri >= 0.05 * X.length;
    const baseGrid = useFine ? 2 * sub : sub;
    // per beat: triplet grid only when it is clearly better for all onsets in that beat
    const triBeat = new Set();
    if (useTri) {
      const byBeat = new Map();
      X.forEach(x => { const j = Math.floor(x + 1 / 8); if (!byBeat.has(j)) byBeat.set(j, []); byBeat.get(j).push(x); });
      for (const [j, xs] of byBeat) {
        const eb = xs.reduce((s, x) => s + Math.pow(x - snapTo(x, baseGrid), 2), 0), et = xs.reduce((s, x) => s + Math.pow(x - snapTo(x, 3), 2), 0);
        const hasThird = xs.some(x => { const f = snapTo(x, 3) - j; return Math.abs(f - 1 / 3) < 1e-6 || Math.abs(f - 2 / 3) < 1e-6; });
        if (hasThird && et < 0.35 * eb) triBeat.add(j);
      }
    }
    const snap = x => { const j = Math.floor(x + 1 / 8); return triBeat.has(j) ? snapTo(x, 3) : snapTo(x, baseGrid); };
    const relGrid = x => snapTo(x, baseGrid);

    // quantized onsets
    const errBeats = [], errMs = [], errStep = [];
    groups.forEach((g, i) => {
      g.q = snap(X[i]);
      g.gridMs = timeOf(beats, g.q);
      errBeats.push(X[i] - g.q); errMs.push(g.t - g.gridMs);
      // error as a share of the grid step: random timing gives about 0.29 on any grid
      errStep.push((X[i] - g.q) * (triBeat.has(Math.floor(X[i] + 1 / 8)) ? 3 : baseGrid));
      for (const n of g.notes) n.q = g.q, n.gridMs = g.gridMs;
    });

    // quality: onset error against the grid, and tempo swings around a straight trend
    const per = []; for (let i = 1; i < beats.length; i++) per.push(Math.log(beats[i] - beats[i - 1]));
    const lo = Math.floor(firstPos), hi = Math.min(per.length - 1, Math.ceil(posOf(beats, groups[groups.length - 1].t)));
    const ys = per.slice(Math.max(0, lo), hi + 1), xs = ys.map((_, i) => i);
    const mx = mean(xs), my = mean(ys), slope = xs.length > 1 ? xs.reduce((s, x, i) => s + (x - mx) * (ys[i] - my), 0) / (xs.reduce((s, x) => s + (x - mx) * (x - mx), 0) || 1) : 0;
    const tempoSwing = rms(ys.map((y, i) => y - (my + slope * (i - mx))));
    const onsetRms = rms(errBeats), stepRms = rms(errStep);
    let level = 'good';
    if (stepRms > 0.10 || tempoSwing > 0.05) level = 'fair';
    if (stepRms > 0.16 || tempoSwing > 0.10) level = 'loose';
    if (level === 'loose') res.quality.reasons.push('timing too loose for a reliable rhythm (onset error ' + Math.round(stepRms * 100) + '% of the grid step rms, tempo swing ' + Math.round(tempoSwing * 100) + '% rms)');
    if (source === 'estimate' && tconf < 0.52) res.quality.reasons.push('tempo may be half or double: check the tempo line');
    res.quality = { level, onsetRmsBeats: r3(onsetRms), onsetRmsStep: r3(stepRms), onsetRmsMs: r3(rms(errMs)), tempoSwing: r3(tempoSwing), reasons: res.quality.reasons };

    // tempo output
    const bpmAt = beats.slice(1).map((b, i) => 60000 / (b - beats[i]));
    const usedBpm = bpmAt.slice(Math.max(0, lo), hi + 1);
    res.tempo = { bpm: r3(median(usedBpm)), source, confidence: r3(gridFit(groups, beats, sub)), octaveConfidence: r3(tconf), drift: r3(Math.exp(slope * Math.max(1, ys.length)) - 1),
      beatUnit: M.beatQuarters === 1 ? 'quarter' : 'dotted quarter', curve: beats.slice(0, -1).map((t, i) => ({ t: r3(t), bpm: r3(bpmAt[i]) })) };
    res.beats = beats.map(r3);
    const firstDownbeatMs = timeOf(beats, db);
    res.meter = { name: meter, num: M.num, den: M.den, beatsPerBar: bpb, confidence: r3(mconf), firstDownbeatMs: r3(firstDownbeatMs),
      subdivision: sub, sixteenths: useFine, triplets: useTri, alternatives: mg ? mg.scores : [] };

    // bars
    const barOfPos = q => Math.floor((q - db + 1e-9) / bpb) + 1;
    const lastBar = barOfPos(posOf(beats, lastEnd) - 1e-6);
    for (let b = barOfPos(Math.min(...groups.map(g => g.q))); b <= lastBar; b++) {
      const sx = db + (b - 1) * bpb, ex = sx + bpb;
      const inBar = groups.map((g, i) => [g, errBeats[i]]).filter(([g]) => g.q >= sx - 1e-9 && g.q < ex - 1e-9).map(([, e]) => e);
      res.bars.push({ bar: b, startMs: r3(timeOf(beats, sx)), endMs: r3(timeOf(beats, ex)), pickup: b === 0, onsetRmsBeats: r3(rms(inBar)) });
    }

    const loose = level === 'loose' && !o.force;
    const place = q => { const rel = q - db - (barOfPos(q) - 1) * bpb, bi = Math.floor(rel + 1e-9); return { bar: barOfPos(q), beat: bi + 1, sub: fracText(r3(rel - bi)) }; };
    // split a span [q0, q0+len) at bar lines into tied values
    const parts = (q0, len) => {
      const out = []; let q = q0, left = len;
      while (left > 1e-6) {
        const barEnd = db + barOfPos(q) * bpb, take = Math.min(left, barEnd - q);
        const k = Math.round(take * M.beatQuarters * 12);
        out.push(Object.assign(place(q), { values: splitValue(k).map(u => NAMES[u] || u + '/12 quarter') }));
        q += take; left -= take;
      }
      return out;
    };

    // durations per hand. Value = the gap to the next onset in the same hand when the key is held
    // for at least half of it (or the gap is 1 beat or less); else the held length plus a rest.
    // Exception: a clearly released note (held value is one plain value, the silence is at least an eighth,
    // and the hold fits the held value better than the gap) keeps its held value plus a rest.
    // A key held past the next onset (by more than half a beat) keeps its held length (a second voice).
    // Articulation: how much of a short gap (1 beat or less) the player holds the key, as a median.
    // When even the upper quartile is short, the player is detached. Else holds under 60% of the gap
    // are left out: they are notes followed by a rest, not detached playing.
    // A detached (staccato) player holds less; scale the held length by it before the rest rule.
    const ratios = [];
    for (const hand of ['right', 'left']) {
      const qs = Array.from(new Set(notes.filter(n => n.hand === hand).map(n => n.q))).sort((a, b) => a - b);
      for (const n of notes) if (n.hand === hand) { const nx = qs.find(x => x > n.q + 1e-9); if (nx != null && nx - n.q <= 1 + 1e-9) ratios.push((posOf(beats, n.release) - n.q) / (nx - n.q)); }
    }
    ratios.sort((a, b) => a - b);
    const upper = ratios.length >= 8 ? ratios[Math.floor(0.75 * (ratios.length - 1))] / 0.88 : 1;
    const detached = upper < 0.8;
    const legatoRatios = ratios.filter(r => r >= 0.6);
    const artic = ratios.length >= 8 ? clamp(median(detached || !legatoRatios.length ? ratios : legatoRatios) / 0.88, 0.3, 1) : 1;
    const eighth = 0.5 / M.beatQuarters, fit = f => Math.abs(Math.log(f / 0.88));
    res.meter.articulation = r3(artic);
    const rests = [];
    for (const hand of ['right', 'left']) {
      const hn = notes.filter(n => n.hand === hand);
      const onsets = Array.from(new Set(hn.map(n => n.q))).sort((a, b) => a - b);
      let soundingTo = -Infinity;
      // the rest reading must fit the hold better than the full reading; actual onset times, so that
      // onset jitter does not shorten the hold
      const restFits = (n, nq, held) => {
        const x0 = posOf(beats, n.start), h = (posOf(beats, n.release) - x0) / artic;
        const gap = Math.min(...hn.filter(m => m.q === nq).map(m => posOf(beats, m.start))) - x0;
        return fit(h / held) < fit(h / gap);
      };
      onsets.forEach((q, idx) => {
        const next = onsets[idx + 1];
        const chord = hn.filter(n => n.q === q);
        let groupEnd = q;
        for (const n of chord) {
          const minStep = 1 / baseGrid;
          // players lift the key before the full value, so round the held length up (0.1 beat slack)
          const rawHeld = (posOf(beats, n.release) - q) / artic;
          const held = Math.max(minStep, Math.ceil((rawHeld - 0.1) * baseGrid - 1e-9) / baseGrid);
          let dur;
          if (next == null) dur = held > 1 ? Math.max(1, Math.round(held)) : held;
          else {
            const ioi = next - q;
            if (rawHeld > ioi + 0.5) dur = held;
            // shortcut: only for a player who is not detached overall; a staccato player keeps the old rule
            else if (!detached && held <= ioi - eighth + 1e-9 && NAMES[Math.round(held * M.beatQuarters * 12)] && restFits(n, next, held)) dur = held;
            else if (ioi <= 1 + 1e-9 || ioi - rawHeld < Math.max(0.45, 0.25 * ioi) || held >= ioi) dur = ioi;
            else dur = held;
          }
          n.durBeats = dur; groupEnd = Math.max(groupEnd, q + dur);
        }
        soundingTo = Math.max(soundingTo, groupEnd);
        if (next != null && next - soundingTo >= 0.5 / M.beatQuarters - 1e-9) {
          rests.push({ hand, startBeats: soundingTo, durBeats: next - soundingTo });
        }
      });
    }
    res.rests = loose ? [] : rests.map(r => ({ hand: r.hand, startMs: r3(timeOf(beats, r.startBeats)), ...place(r.startBeats),
      value: valueName(r.durBeats * M.beatQuarters), parts: parts(r.startBeats, r.durBeats) }));

    res.notes = notes.map(n => {
      const p = plainNote(n);
      p.errorMs = r3(n.start - n.gridMs);
      if (loose) return Object.assign(p, { bar: null, beat: null, sub: null, value: null });
      return Object.assign(p, place(n.q), { gridMs: r3(n.gridMs), posBeats: r3(n.q - db), durBeats: r3(n.durBeats),
        quarters: r3(n.durBeats * M.beatQuarters), value: valueName(n.durBeats * M.beatQuarters), parts: parts(n.q, n.durBeats) });
    });
    res.pedal = data.pedal.map(pd => ({ downMs: pd.down, upMs: pd.up, down: place(relGrid(posOf(beats, pd.down))), up: place(relGrid(posOf(beats, pd.up))) }));
    return res;
  }
  function plainNote(n) { return { midi: n.midi, velocity: n.velocity, channel: n.channel, hand: n.hand, startMs: r3(n.start), releaseMs: r3(n.release), endMs: r3(n.end) }; }

  return { analyze, notesFromSession, onsetGroups, estimatePeriod, trackBeats, smoothBeats, beatsFromClock, guessMeter, valueName, splitValue, posOf, timeOf, METERS, DEFAULTS };
});
