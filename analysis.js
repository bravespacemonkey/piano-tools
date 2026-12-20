// analysis.js: timing check, evenness and practice log stats for piano sessions.
// Plain browser + node module, no dependencies. Browser: window.Analysis (load rhythm.js first).
// Node: require('./analysis.js'). Input is a stored session or the output of Rhythm.analyze(session).
// All times are ms on the session clock. Tempo values use the rhythm.js beat unit
// (a quarter in 2/4, 3/4, 4/4; a dotted quarter in 6/8, 9/8, 12/8).
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory(require('./rhythm.js'));
  else root.Analysis = factory(root.Rhythm);
})(typeof self !== 'undefined' ? self : this, function (Rhythm) {
  'use strict';

  const mean = a => a.length ? a.reduce((x, y) => x + y, 0) / a.length : 0;
  const sd = a => { const m = mean(a); return Math.sqrt(mean(a.map(x => (x - m) * (x - m)))); };
  const rms = a => a.length ? Math.sqrt(mean(a.map(x => x * x))) : 0;
  const r1 = x => Math.round(x * 10) / 10;
  const r3 = x => Math.round(x * 1000) / 1000;
  // rhythm.js may load after this file in the browser, so look it up at call time
  const R = () => { const r = Rhythm || (typeof self !== 'undefined' && self.Rhythm); if (!r) throw new Error('rhythm.js is not loaded'); return r; };
  const NAMES = ['C', 'C#', 'D', 'D#', 'E', 'F', 'F#', 'G', 'G#', 'A', 'A#', 'B'];
  const noteName = m => NAMES[m % 12] + (Math.floor(m / 12) - 1);

  // A rhythm.js result, from a session or as given.
  function rhythmOf(x, opts) {
    if (x && x.quality && Array.isArray(x.notes) && 'tempo' in x) return x;
    return R().analyze(x, (opts && opts.rhythm) || {});
  }

  // Beat length in ms at a time, from the beat grid.
  function beatMsAt(beats, t) {
    if (beats.length < 2) return NaN;
    let i = 0;
    while (i < beats.length - 2 && beats[i + 1] <= t) i++;
    return beats[i + 1] - beats[i];
  }

  // Linear fit y = a + b x.
  function fit(xs, ys) {
    const mx = mean(xs), my = mean(ys);
    let sxy = 0, sxx = 0;
    xs.forEach((x, i) => { sxy += (x - mx) * (ys[i] - my); sxx += (x - mx) * (x - mx); });
    const b = sxx ? sxy / sxx : 0;
    return { a: my - b * mx, b };
  }

  // ---------- 1. timing ----------
  // opts: { worst: 5 (list length), minPct: 4 (smaller errors are not listed), rhythm: options for Rhythm.analyze }
  function timing(input, opts) {
    const o = Object.assign({ worst: 5, minPct: 4 }, opts || {});
    const rh = rhythmOf(input, o);
    const level = rh.quality.level;
    const out = { judged: false, level, reasons: rh.quality.reasons.slice(), tempoSource: rh.tempo ? rh.tempo.source : null,
      notes: [], stats: null, tempo: null, worst: [], verdict: '' };
    if (level === 'none') { out.verdict = 'Too few notes to check the timing (8 or more are needed).'; return out; }
    if (!rh.tempo || rh.beats.length < 2) { out.verdict = 'No steady beat found. The timing is not checked.'; return out; }
    out.tempo = tempoSteadiness(rh);
    if (level === 'loose') {
      out.verdict = 'Free or rubato playing: no steady beat to measure against. Timing errors are not judged.'
        + (out.tempo ? ' The tempo moves between ' + out.tempo.minBpm + ' and ' + out.tempo.maxBpm + ' BPM.' : '');
      return out;
    }
    out.judged = true;
    out.notes = rh.notes.map(n => {
      const beatMs = beatMsAt(rh.beats, n.gridMs != null ? n.gridMs : n.startMs);
      const pct = r1(n.errorMs / beatMs * 100);
      return { midi: n.midi, name: noteName(n.midi), hand: n.hand, startMs: n.startMs, gridMs: n.gridMs, bar: n.bar, beat: n.beat, sub: n.sub,
        errorMs: r1(n.errorMs), errorPct: pct, side: Math.abs(pct) < o.minPct ? 'on time' : (n.errorMs < 0 ? 'early' : 'late') };
    });
    const ms = out.notes.map(n => n.errorMs), pct = out.notes.map(n => n.errorPct);
    const byHand = h => { const a = out.notes.filter(n => n.hand === h); return a.length ? { notes: a.length, meanMs: r1(mean(a.map(n => n.errorMs))), rmsMs: r1(rms(a.map(n => n.errorMs))), rmsPct: r1(rms(a.map(n => n.errorPct))) } : null; };
    out.stats = { notes: out.notes.length, meanMs: r1(mean(ms)), rmsMs: r1(rms(ms)), meanPct: r1(mean(pct)), rmsPct: r1(rms(pct)),
      early: out.notes.filter(n => n.side === 'early').length, late: out.notes.filter(n => n.side === 'late').length,
      right: byHand('right'), left: byHand('left') };
    out.worst = out.notes.filter(n => n.side !== 'on time').sort((a, b) => Math.abs(b.errorMs) - Math.abs(a.errorMs)).slice(0, o.worst);
    out.verdict = timingVerdict(out);
    return out;
  }

  // BPM per bar, drift (fitted end against fitted start), spread (sd of the bar BPM).
  function tempoSteadiness(rh) {
    const bpb = rh.meter ? rh.meter.beatsPerBar : 4;
    const first = Math.min(...rh.notes.map(n => n.startMs)), last = Math.max(...rh.notes.map(n => n.startMs));
    let perBar = rh.bars.filter(b => b.endMs > first && b.startMs <= last)
      .map(b => ({ bar: b.bar, t: b.startMs, bpm: r1(bpb * 60000 / (b.endMs - b.startMs)) }));
    // when bars are not given (loose playing), use the tempo curve in steps of 4 beats
    if (!perBar.length && rh.tempo && rh.tempo.curve) {
      const c = rh.tempo.curve.filter(p => p.t >= first - 1 && p.t <= last);
      for (let i = 0; i < c.length; i += 4) { const s = c.slice(i, i + 4); perBar.push({ bar: null, t: s[0].t, bpm: r1(mean(s.map(p => p.bpm))) }); }
    }
    if (!perBar.length) return null;
    const bpms = perBar.map(p => p.bpm), f = fit(perBar.map(p => p.t), bpms);
    const startBpm = f.a + f.b * perBar[0].t, endBpm = f.a + f.b * perBar[perBar.length - 1].t;
    const m = mean(bpms);
    return { bpm: rh.tempo.bpm, beatUnit: rh.tempo.beatUnit, perBar, startBpm: r1(startBpm), endBpm: r1(endBpm),
      driftPct: r1((endBpm - startBpm) / startBpm * 100), spreadBpm: r1(sd(bpms)), spreadPct: r1(sd(bpms) / m * 100),
      minBpm: r1(Math.min(...bpms)), maxBpm: r1(Math.max(...bpms)) };
  }

  function timingVerdict(t) {
    const s = t.stats, parts = [];
    if (s.rmsPct < 5) parts.push('Tight timing: notes are ' + Math.round(s.rmsMs) + ' ms off the beat grid (rms).');
    else if (s.rmsPct < 10) parts.push('Fair timing: notes are ' + Math.round(s.rmsMs) + ' ms off the beat grid (rms).');
    else parts.push('Uneven timing: notes are ' + Math.round(s.rmsMs) + ' ms off the beat grid (rms).');
    // No "ahead of / behind the click" claim: the beat grid follows the player, and with the MIDI clock
    // rhythm.js picks the clock phase that fits the notes best (no Start message), so a steady offset is not measurable.
    const p = t.tempo;
    if (p) {
      if (p.driftPct >= 3) parts.push('You speed up: ' + p.startBpm + ' to ' + p.endBpm + ' BPM.');
      else if (p.driftPct <= -3) parts.push('You slow down: ' + p.startBpm + ' to ' + p.endBpm + ' BPM.');
      else if (p.spreadPct >= 5) parts.push('The tempo wanders: ' + p.minBpm + ' to ' + p.maxBpm + ' BPM.');
      else parts.push('Steady tempo near ' + p.bpm + ' BPM.');
    }
    if (t.worst.length) parts.push('Most off: ' + t.worst.slice(0, 3).map(n => n.name + ' in bar ' + n.bar + ' (' + Math.round(Math.abs(n.errorMs)) + ' ms ' + n.side + ')').join(', ') + '.');
    return parts.join(' ');
  }

  // ---------- 2. evenness ----------
  // opts: { chordMs: 45, minRun: 4 (notes), balanceVel: 8 (velocity difference that counts), rhythm }
  function evenness(input, opts) {
    const o = Object.assign({ chordMs: 45, minRun: 4, balanceVel: 8 }, opts || {});
    const notes = Array.isArray(input && input.notes) && input.notes.length && 'startMs' in input.notes[0] ? input.notes : rhythmOf(input, o).notes;
    const velStats = h => {
      const v = notes.filter(n => n.hand === h).map(n => n.velocity);
      if (!v.length) return null;
      return { notes: v.length, mean: r1(mean(v)), sd: r1(sd(v)), cvPct: r1(sd(v) / mean(v) * 100), min: Math.min(...v), max: Math.max(...v) };
    };
    const right = velStats('right'), left = velStats('left');
    let balance = null;
    if (right && left) {
      const diff = r1(right.mean - left.mean);
      balance = { diff, ratio: r3(right.mean / left.mean),
        louder: Math.abs(diff) < o.balanceVel ? 'even' : (diff > 0 ? 'right' : 'left') };
    }
    const runs = findRuns(notes, o);
    const spacingCvPct = runs.length ? r1(mean(runs.map(r => r.ioiCvPct))) : null;
    const parts = [];
    if (right) parts.push('Right hand velocity ' + right.mean + ' (spread ' + right.sd + ').');
    if (left) parts.push('Left hand velocity ' + left.mean + ' (spread ' + left.sd + ').');
    if (balance) parts.push(balance.louder === 'even' ? 'The hands are balanced.' : 'The ' + balance.louder + ' hand is louder by ' + Math.abs(balance.diff) + '.');
    if (spacingCvPct != null) parts.push(spacingCvPct < 6 ? 'Runs are even (' + spacingCvPct + '% spacing spread).' : spacingCvPct < 12 ? 'Runs are a little uneven (' + spacingCvPct + '% spacing spread).' : 'Runs are uneven (' + spacingCvPct + '% spacing spread).');
    return { right, left, balance, runs, spacingCvPct, verdict: parts.join(' ') };
  }

  // A run: 4 or more single notes in one hand in a row, with no chord between,
  // each gap within 35% of the run's first gap, and gaps 80 to 1000 ms.
  function findRuns(notes, o) {
    const runs = [];
    for (const hand of ['right', 'left']) {
      const hn = notes.filter(n => n.hand === hand).sort((a, b) => a.startMs - b.startMs);
      const groups = [];
      for (const n of hn) { const g = groups[groups.length - 1]; if (g && n.startMs - g[0].startMs <= o.chordMs) g.push(n); else groups.push([n]); }
      let cur = [];
      const flush = () => {
        if (cur.length >= o.minRun) {
          const t = cur.map(n => n.startMs), iois = t.slice(1).map((x, i) => x - t[i]), v = cur.map(n => n.velocity);
          runs.push({ hand, startMs: t[0], endMs: t[t.length - 1], notes: cur.length, meanIoiMs: r1(mean(iois)), ioiSdMs: r1(sd(iois)),
            ioiCvPct: r1(sd(iois) / mean(iois) * 100), velSd: r1(sd(v)) });
        }
        cur = [];
      };
      for (const g of groups) {
        if (g.length > 1) { flush(); continue; }
        const n = g[0];
        if (cur.length) {
          const gap = n.startMs - cur[cur.length - 1].startMs;
          const ref = cur.length > 1 ? cur[1].startMs - cur[0].startMs : gap;
          if (gap < 80 || gap > 1000 || Math.abs(gap - ref) > 0.35 * ref) { const last = cur[cur.length - 1]; flush(); cur = [last]; if (gap < 80 || gap > 1000) cur = []; }
        }
        cur.push(n);
      }
      flush();
    }
    return runs.sort((a, b) => a.startMs - b.startMs);
  }

  // ---------- 3. practice log ----------
  // sessions: stored sessions ({ created, durationMs, name, events, ... }).
  // opts: { timeZone: IANA name (default: the device zone), now: Date (default: now),
  //         tempoOf: session -> bpm | null (default: Rhythm.analyze, good or fair quality only) }
  const DEFAULT_NAME = /^\d{4}-\d\d-\d\d \d\d:\d\d$/;
  function practiceLog(sessions, opts) {
    const o = Object.assign({ now: new Date() }, opts || {});
    const fmt = new Intl.DateTimeFormat('en-CA', { timeZone: o.timeZone, year: 'numeric', month: '2-digit', day: '2-digit' });
    const dayOf = d => fmt.format(d);
    const dayNum = s => Date.UTC(+s.slice(0, 4), +s.slice(5, 7) - 1, +s.slice(8, 10)) / 86400000;
    const dayStr = n => new Date(n * 86400000).toISOString().slice(0, 10);
    const tempoOf = o.tempoOf || (s => {
      const r = R().analyze(s);
      return r.tempo && (r.quality.level === 'good' || r.quality.level === 'fair') ? r.tempo.bpm : null;
    });
    const list = (sessions || []).filter(s => s && s.created && !isNaN(new Date(s.created)))
      .map(s => ({ s, d: new Date(s.created), day: dayOf(new Date(s.created)), min: (s.durationMs || 0) / 60000 }))
      .sort((a, b) => a.d - b.d);
    const today = dayOf(o.now);
    const out = { sessions: list.length, totalMinutes: r1(list.reduce((x, e) => x + e.min, 0)), days: [], daysPracticed: 0,
      sessionsPerDay: 0, minutesPerDay: 0, currentStreak: 0, longestStreak: 0, tempoByName: [] };
    if (!list.length) return out;
    const byDay = new Map();
    for (const e of list) { const d = byDay.get(e.day) || { minutes: 0, sessions: 0 }; d.minutes += e.min; d.sessions++; byDay.set(e.day, d); }
    // every day from the first session to today (or to the last session when it is later), zero days included
    const n0 = dayNum(list[0].day), n1 = Math.max(dayNum(today), dayNum(list[list.length - 1].day));
    let run = 0;
    for (let n = n0; n <= n1; n++) {
      const k = dayStr(n), d = byDay.get(k);
      out.days.push({ date: k, minutes: d ? r1(d.minutes) : 0, sessions: d ? d.sessions : 0 });
      run = d ? run + 1 : 0;
      out.longestStreak = Math.max(out.longestStreak, run);
    }
    // the current streak counts back from today; a day with no session yet today does not break it
    let i = out.days.length - 1;
    if (out.days[i].date === today && !out.days[i].sessions) i--;
    while (i >= 0 && out.days[i].sessions) { out.currentStreak++; i--; }
    out.daysPracticed = byDay.size;
    out.sessionsPerDay = r1(list.length / byDay.size);
    out.minutesPerDay = r1(out.totalMinutes / byDay.size);
    // tempo per session name; default date names are each used once, so they are left out
    const byName = new Map();
    for (const e of list) {
      const name = String(e.s.name || '').trim();
      if (!name || DEFAULT_NAME.test(name)) continue;
      const key = name.toLowerCase();
      if (!byName.has(key)) byName.set(key, { name, points: [] });
      let bpm = null;
      try { bpm = tempoOf(e.s); } catch (err) { bpm = null; }
      byName.get(key).points.push({ date: e.day, created: e.d.toISOString(), bpm: bpm != null ? r1(bpm) : null });
    }
    for (const g of byName.values()) {
      const b = g.points.filter(p => p.bpm != null).map(p => p.bpm);
      out.tempoByName.push(Object.assign(g, { firstBpm: b.length ? b[0] : null, lastBpm: b.length ? b[b.length - 1] : null, bestBpm: b.length ? Math.max(...b) : null }));
    }
    return out;
  }

  // All three per-session checks in one call; Rhythm.analyze runs once.
  function analyzeSession(session, opts) {
    const rh = R().analyze(session, (opts && opts.rhythm) || {});
    return { rhythm: rh, timing: timing(rh, opts), evenness: evenness(rh, opts) };
  }

  return { timing, tempoSteadiness, evenness, findRuns, practiceLog, analyzeSession, noteName };
});
