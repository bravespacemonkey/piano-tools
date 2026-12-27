// follow.js: score following. Aligns played notes to a piece (piece.js model) and marks each piece note.
// Plain browser + node module, no dependencies. Browser: window.Follow. Node: require('./follow.js').
// Method: dynamic programming (an edit-distance alignment, like DTW) over onset groups.
// Piece side: one event per onset (all notes that start together, both hands). Played side: key presses
// grouped into clusters (presses closer than chordMs). Moves: match an event with one cluster, match an event
// with two clusters (a chord played apart), skip an event (its notes are missed), skip a cluster (extra notes).
// The match cost counts missing, extra and wrong pitches, so wrong, missed and extra notes do not derail it.
// Time does not enter the alignment, so tempo changes, pauses and rushing do not matter to it.
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.Follow = factory();
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  const DEFAULTS = { chordMs: 70, miss: 1, extra: 1, wrong: 1.4, merge: 0.15, wrongRange: 7, startBar: 1, endBar: null, openEnd: false, bpm: null, firstDownbeatMs: null, lateMs: 40, click: null, apartMs: 500 };
  const median = a => { if (!a.length) return NaN; const s = a.slice().sort((x, y) => x - y), m = s.length >> 1; return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2; };

  function pieceEvents(piece, o) {
    const out = [];
    const notes = piece.notes.filter(n => n.bar >= o.startBar && (o.endBar == null || n.bar <= o.endBar)).sort((a, b) => a.posQ - b.posQ || a.midi - b.midi);
    for (const n of notes) {
      const last = out[out.length - 1];
      if (last && Math.abs(last.posQ - n.posQ) < 1e-3) last.notes.push(n); else out.push({ posQ: n.posQ, bar: n.bar, notes: [n] });
    }
    return out;
  }
  function clustersOf(played, chordMs) {
    const out = [];
    played.forEach((p, k) => {
      const last = out[out.length - 1];
      if (last && p.t - last.t0 <= chordMs) last.notes.push(Object.assign({ k }, p)); else out.push({ t0: p.t, notes: [Object.assign({ k }, p)] });
    });
    return out;
  }
  // Pair the piece notes of one event with played notes: same pitch first, then the nearest pitch as a wrong note.
  function pairUp(pn, qn, o) {
    const used = new Set(), pairs = [], left = [];
    for (const n of pn) {
      const k = qn.findIndex((q, i) => !used.has(i) && q.midi === n.midi);
      if (k >= 0) { used.add(k); pairs.push({ n, q: qn[k], ok: true }); } else left.push(n);
    }
    const missed = [];
    for (const n of left) {
      let best = -1, d = Infinity;
      qn.forEach((q, i) => { if (!used.has(i) && Math.abs(q.midi - n.midi) < d) { d = Math.abs(q.midi - n.midi); best = i; } });
      if (best >= 0 && d <= o.wrongRange) { used.add(best); pairs.push({ n, q: qn[best], ok: false }); } else missed.push(n);
    }
    return { pairs, missed, extra: qn.filter((q, i) => !used.has(i)) };
  }
  function cost(pn, qn, o) {
    const r = pairUp(pn, qn, o);
    return r.missed.length * o.miss + r.extra.length * o.extra + r.pairs.filter(p => !p.ok).length * o.wrong;
  }

  // played: [{ midi, t (ms), velocity? }] in any order. Returns the marks for each piece note.
  function align(piece, played, options) {
    const o = Object.assign({}, DEFAULTS, options || {});
    const E = pieceEvents(piece, o);
    const P = played.slice().sort((a, b) => a.t - b.t || a.midi - b.midi);
    const C = clustersOf(P, o.chordMs);
    const N = E.length, M = C.length, W = M + 1;
    const D = new Float64Array((N + 1) * W), B = new Uint8Array((N + 1) * W); // B: 1 skip event, 2 extra cluster, 3 match, 4 match with two clusters
    for (let j = 1; j <= M; j++) { D[j] = D[j - 1] + C[j - 1].notes.length * o.extra; B[j] = 2; }
    for (let i = 1; i <= N; i++) {
      const pn = E[i - 1].notes, row = i * W, up = (i - 1) * W;
      D[row] = D[up] + pn.length * o.miss; B[row] = 1;
      for (let j = 1; j <= M; j++) {
        // On a tie, the backtrace skips the later piece event: the playing is placed as early in the piece as it fits
        // (a piece whose second half repeats the first half, played only once, is the first half).
        let best = D[up + j - 1] + cost(pn, C[j - 1].notes, o), how = 3;
        if (j >= 2 && C[j - 1].t0 - C[j - 2].t0 <= o.chordMs * 3) {
          const m2 = D[up + j - 2] + cost(pn, C[j - 2].notes.concat(C[j - 1].notes), o) + o.merge; if (m2 < best) { best = m2; how = 4; }
        }
        const x = D[row + j - 1] + C[j - 1].notes.length * o.extra; if (x < best) { best = x; how = 2; }
        const s = D[up + j] + pn.length * o.miss; if (s <= best) { best = s; how = 1; }
        D[row + j] = best; B[row + j] = how;
      }
    }
    // Open end (live): the playing so far may stop anywhere in the piece. Ties go to the later place (a press that fits the next-but-one note moves on).
    let iEnd = N;
    if (o.openEnd) { let b = Infinity; for (let i = 0; i <= N; i++) if (D[i * W + M] <= b + 1e-9) { b = D[i * W + M]; iEnd = i; } }
    const match = new Array(N).fill(null), extraClusters = [];
    let i = iEnd, j = M;
    while (i > 0 || j > 0) {
      const how = B[i * W + j];
      if (how === 3) { match[i - 1] = C[j - 1].notes; i--; j--; }
      else if (how === 4) { match[i - 1] = C[j - 2].notes.concat(C[j - 1].notes); i--; j -= 2; }
      else if (how === 1) i--;
      else { extraClusters.push({ c: C[j - 1], after: i - 1 }); j--; }
    }
    // Marks per piece note.
    const marks = new Map(), extras = [];
    let lastMatched = -1;
    E.forEach((e, ei) => {
      if (ei >= iEnd) return;
      const r = pairUp(e.notes, match[ei] || [], o);
      if (match[ei]) lastMatched = ei;
      for (const p of r.pairs) marks.set(p.n.id, { id: p.n.id, status: p.ok ? 'played' : 'wrong', playedMidi: p.q.midi, t: p.q.t, k: p.q.k });
      for (const n of r.missed) marks.set(n.id, { id: n.id, status: 'missed' });
      for (const q of r.extra) extras.push({ midi: q.midi, t: q.t, k: q.k, bar: e.bar, ei });
    });
    for (const x of extraClusters) for (const q of x.c.notes) {
      // The two hands (or a chord) played further apart than a cluster: this press is the note that its event still misses.
      if (lateHand(E, marks, x.after, q, o)) { x.used = (x.used || 0) + 1; continue; }
      extras.push({ midi: q.midi, t: q.t, k: q.k, bar: x.after >= 0 ? E[Math.min(x.after, N - 1)].bar : (E[0] ? E[0].bar : 1), ei: Math.min(x.after + 1, N - 1), between: true });
    }
    extras.sort((a, b) => a.t - b.t);
    for (const x of extras) { // where to draw the press: at (or just before) this place, on the staff of the nearest written note
      const e = E[x.ei]; if (!e) continue;
      x.posQ = e.posQ;
      const near = E.filter(v => v.bar === e.bar).flatMap(v => v.notes).reduce((b, n) => !b || Math.abs(n.midi - x.midi) < Math.abs(b.midi - x.midi) ? n : b, null);
      x.near = near ? near.id : null; x.hand = near ? near.hand : 'right';
    }
    if (o.click) judgeClick(piece, E, marks, extras, o);
    const timing = timeMap(E, marks, o);
    let tail = 0; for (const x of extraClusters) if (x.after === iEnd - 1) tail += x.c.notes.length - (x.used || 0);
    const res = summarize(piece, E, marks, extras, timing, iEnd, lastMatched, o);
    res.unmatchedTail = o.openEnd ? tail : 0; // live: presses after the last matched place (a wrong note waits here)
    return res;
  }

  function lateHand(E, marks, after, q, o) {
    for (const ei of [after, after + 1]) {
      const e = E[ei]; if (!e) continue;
      const ts = e.notes.map(n => marks.get(n.id)).filter(m => m && m.t != null).map(m => m.t);
      if (!ts.length || Math.min(...ts.map(t => Math.abs(t - q.t))) > o.apartMs) continue;
      const n = e.notes.find(n => n.midi === q.midi && marks.has(n.id) && marks.get(n.id).status === 'missed');
      if (n) { marks.set(n.id, { id: n.id, status: 'played', playedMidi: q.midi, t: q.t, k: q.k }); return true; }
    }
    return false;
  }

  // How far from the click a note may be (ms). Default: a quarter of a quarter-note beat, from 100 to 200 ms.
  const CLICK_LEVELS = { easy: [0.35, 140, 300], normal: [0.25, 100, 200], strict: [0.15, 60, 120] };
  function clickTolerance(stepMs, stepQ, level) {
    const [f, lo, hi] = CLICK_LEVELS[level] || CLICK_LEVELS.normal;
    return Math.min(0.45 * stepMs, Math.max(lo, Math.min(hi, f * stepMs / stepQ)));
  }
  // With a running metronome, a right note too far from the click is marked missed, with off = 'late' or 'early'.
  // click = { stepMs, stepQ, phaseMs, level }: ms and quarters per click, and the time of any one click.
  // The click can run for any time before you play: your first note only picks the click where the piece starts, and is never marked.
  // After a pause, the note that came late is marked once; then the count goes on from the click you came back on.
  function judgeClick(piece, E, marks, extras, o) {
    const c = o.click, step = c.stepMs, qMs = step / c.stepQ, tol = clickTolerance(step, c.stepQ, c.level);
    const q0 = piece.measures && piece.measures[1] ? piece.measures[1].startQ : 0; // a bar line is on a click, also after an upbeat
    const pts = [];
    E.forEach((e, ei) => {
      const ms = e.notes.map(n => marks.get(n.id)).filter(m => m && m.t != null);
      if (ms.length) pts.push({ ei, q: e.posQ - q0, ms, t: Math.min(...ms.map(m => m.t)) });
    });
    if (!pts.length) return;
    const near = r => Math.round(r / step) * step, first = pts[0];
    const base = c.phaseMs + near(first.t - first.q * qMs - c.phaseMs);
    // The sound of the click reaches you a little later than its time: take that steady part (at most 60 ms) out, from the first notes.
    const early = pts.slice(1, 9).map(p => { const r = p.t - base - p.q * qMs; return r - near(r); });
    const lag = early.length >= 3 ? Math.max(-60, Math.min(60, median(early))) : 0;
    let shift = 0;
    pts.forEach((p, k) => {
      if (!k) return;
      const at = base + lag + p.q * qMs, prev = pts[k - 1];
      let r = p.t - at - shift;
      // After a skipped or repeated place, count from the nearest click: the jump itself is already marked.
      if (p.ei !== prev.ei + 1 || extras.some(x => x.t > prev.t && x.t < p.t)) { shift += near(r); r = p.t - at - shift; }
      for (const m of p.ms) {
        const d = m.t - at - shift; m.clickMs = Math.round(d);
        if (Math.abs(d) > tol && m.status === 'played') { m.status = 'missed'; m.off = d > 0 ? 'late' : 'early'; }
      }
      shift += near(r);
    });
  }

  // Expected time of each matched event, and the tempo. The played line is cut into segments at jumps
  // (a skipped or repeated bar). Without a metronome: a local straight-line fit over the neighbours (the note
  // itself left out), so the error is against your own local tempo. With a metronome tempo: the slope is the
  // metronome beat, and only the offset comes from the neighbours, so rushing against the click shows as error.
  function timeMap(E, marks, o) {
    const pts = [];
    E.forEach((e, ei) => {
      const ts = e.notes.map(n => marks.get(n.id)).filter(m => m && m.t != null).map(m => m.t);
      if (ts.length) pts.push({ ei, q: e.posQ, t: median(ts), bar: e.bar });
    });
    if (pts.length < 2) return { pts, expected: new Map(), qMs: null, segments: 0 };
    const slopes = [];
    for (let k = 1; k < pts.length; k++) { const dq = pts[k].q - pts[k - 1].q; if (dq > 1e-6) slopes.push((pts[k].t - pts[k - 1].t) / dq); }
    const qMsAll = median(slopes.filter(s => s > 0)) || 500;
    const seg = [0];
    for (let k = 1; k < pts.length; k++) {
      const dq = pts[k].q - pts[k - 1].q, dt = pts[k].t - pts[k - 1].t, want = dq * qMsAll;
      seg.push(seg[k - 1] + (Math.abs(dt - want) > Math.max(qMsAll * 1.5, want * 0.5) ? 1 : 0));
    }
    const fixed = o.bpm ? 60000 / o.bpm : null, win = 4; // quarters each side
    const expected = new Map(), localQms = new Map();
    pts.forEach((p, k) => {
      const nb = pts.filter((x, m) => m !== k && seg[m] === seg[k] && Math.abs(x.q - p.q) <= win);
      let e = null, slope = null;
      if (nb.length >= 2) {
        const mq = nb.reduce((s, x) => s + x.q, 0) / nb.length, mt = nb.reduce((s, x) => s + x.t, 0) / nb.length;
        let sxx = 0, sxy = 0; for (const x of nb) { sxx += (x.q - mq) * (x.q - mq); sxy += (x.q - mq) * (x.t - mt); }
        slope = sxx > 1e-9 ? sxy / sxx : qMsAll;
        if (!(slope > 0)) slope = qMsAll;
        e = mt + slope * (p.q - mq);
      }
      if (fixed) e = nb.length ? p.q * fixed + median(nb.map(x => x.t - x.q * fixed)) : null; // the tempo curve still uses your own slope
      if (e != null) expected.set(p.ei, e);
      if (slope) localQms.set(p.ei, slope);
    });
    return { pts, expected, localQms, qMs: qMsAll, segments: seg[seg.length - 1] + 1 };
  }

  function summarize(piece, E, marks, extras, tm, iEnd, lastMatched, o) {
    const evOf = new Map(); E.forEach((e, ei) => e.notes.forEach(n => evOf.set(n.id, ei)));
    const errs = [];
    for (const m of marks.values()) {
      if (m.t == null) continue;
      const ei = evOf.get(m.id), ex = tm.expected.get(ei);
      if (ex != null) { m.errorMs = Math.round((m.t - ex) * 10) / 10; if (m.status === 'played' || m.off) errs.push(m.errorMs); }
    }
    const blank = () => ({ total: 0, played: 0, wrong: 0, missed: 0, off: 0, extra: 0, pct: null, score: null });
    const hands = { right: blank(), left: blank() }, all = blank(), bars = new Map();
    // Bars after the last bar with a played (or wrong) note were not reached: you stopped there. They stay unmarked in the score.
    let reached = 0;
    for (const [id, m] of marks) if (m.status !== 'missed' || m.off) reached = Math.max(reached, piece.notes[id].bar);
    const firstBar = E.length ? E[0].bar : 1, lastBar = E.length ? E[E.length - 1].bar : 0;
    const notReached = !o.openEnd && reached && reached < lastBar ? { from: reached + 1, to: lastBar } : null;
    if (notReached) for (const [id] of marks) if (piece.notes[id].bar > reached) marks.delete(id);
    const judged = piece.notes.filter(n => marks.has(n.id));
    for (const n of judged) {
      const m = marks.get(n.id), h = hands[n.hand] || hands.right;
      if (!bars.has(n.bar)) bars.set(n.bar, Object.assign(blank(), { bar: n.bar, extras: 0 }));
      for (const x of [h, all, bars.get(n.bar)]) { x.total++; x[m.status]++; if (m.off) x.off++; }
    }
    for (const x of extras) { if (!bars.has(x.bar)) bars.set(x.bar, Object.assign(blank(), { bar: x.bar, extras: 0 })); for (const b of [bars.get(x.bar), all, hands[x.hand] || hands.right]) b.extra++; bars.get(x.bar).extras++; }
    // pct = right of the written notes. score = right of everything written or pressed: an extra press (also a wrong key
    // that you then corrected) counts as a mistake. It is rounded down, so 100 is a run with no mistake.
    const pct = x => { x.pct = x.total ? Math.round(x.played / x.total * 1000) / 10 : null; x.score = x.total ? Math.floor(x.played / (x.total + x.extra) * 1000 + 1e-9) / 10 : null; };
    pct(all); pct(hands.right); pct(hands.left);
    const barList = [...bars.values()].sort((a, b) => a.bar - b.bar); barList.forEach(pct);
    const badness = b => (b.total ? (b.missed + b.wrong) / b.total : 0) + b.extras * 0.1;
    const worst = barList.filter(b => b.missed + b.wrong + b.extras > 0).sort((a, b) => badness(b) - badness(a) || a.bar - b.bar).slice(0, 3);
    // Tempo per bar from the local slope (quarter-note BPM), and the trend from the first to the last quarter of the playing.
    const perBar = new Map();
    for (const [ei, s] of tm.localQms || []) { const b = E[ei].bar; if (!perBar.has(b)) perBar.set(b, []); perBar.get(b).push(60000 / s); }
    const curve = [...perBar.entries()].sort((a, b) => a[0] - b[0]).map(([bar, v]) => ({ bar, bpm: Math.round(median(v)) }));
    let trendPct = null;
    if (curve.length >= 4) {
      const qn = Math.max(1, Math.floor(curve.length / 4));
      const a = median(curve.slice(0, qn).map(c => c.bpm)), z = median(curve.slice(-qn).map(c => c.bpm));
      trendPct = Math.round((z / a - 1) * 1000) / 10;
    }
    const rms = errs.length ? Math.sqrt(errs.reduce((s, e) => s + e * e, 0) / errs.length) : null;
    const next = E[Math.min(lastMatched + 1, E.length - 1)];
    return {
      notes: piece.notes.map(n => marks.get(n.id) || { id: n.id, status: null }), extras, total: all, hands, bars: barList, worstBars: worst,
      tempo: { bpm: tm.qMs ? Math.round(60000 / tm.qMs * 10) / 10 : null, source: o.bpm ? 'metronome' : 'playing', curve, trendPct, segments: tm.segments || 0 },
      timing: { rmsMs: rms == null ? null : Math.round(rms), early: errs.filter(e => e < -o.lateMs).length, late: errs.filter(e => e > o.lateMs).length, judged: errs.length, against: o.bpm ? 'metronome' : 'your local tempo' },
      cursor: E.length ? { event: lastMatched + 1, posQ: lastMatched + 1 < E.length ? next.posQ : piece.lengthQ, bar: lastMatched + 1 < E.length ? next.bar : (piece.measures.length || 1), done: lastMatched + 1 >= E.length } : null,
      events: E.length, judgedUntil: iEnd, firstBar, notReached,
      click: o.click ? { tolMs: Math.round(clickTolerance(o.click.stepMs, o.click.stepQ, o.click.level)) } : null
    };
  }

  // Live score following: push each key press; the result is the alignment so far (open end).
  // shortcut: the whole alignment runs again on each key press (fine for pieces up to about 500 onsets); a windowed DTW is the upgrade for longer pieces.
  class Follower {
    constructor(piece, options) { this.piece = piece; this.o = Object.assign({}, options, { openEnd: true }); this.played = []; this.result = null; }
    push(midi, t, velocity) { this.played.push({ midi, t, velocity }); this.result = align(this.piece, this.played, this.o); return this.result; }
    reset() { this.played = []; this.result = null; }
  }

  // Key presses from a recorded session (index.html format: events [{ t, d: [status, d1, d2] }]).
  function playedFromSession(s) {
    const out = [];
    for (const e of s.events || []) if (e.d && (e.d[0] & 0xF0) === 0x90 && e.d[2] > 0) out.push({ midi: e.d[1], t: e.t, velocity: e.d[2] });
    return out;
  }

  return { align, Follower, clickTolerance, playedFromSession, pieceEvents, clustersOf, DEFAULTS };
});
