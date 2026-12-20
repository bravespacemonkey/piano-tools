// musicxml.js: MusicXML 4.0 (score-partwise) export of a piano session, from rhythm.js output.
// One piano part, two staves: staff 1 treble (right hand), staff 2 bass (left hand).
// Plain browser + node module, no dependencies. Browser: window.MusicXML (load rhythm.js first).
// Node: require('./musicxml.js').
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory(require('./rhythm.js'));
  else root.MusicXML = factory(root.Rhythm);
})(typeof self !== 'undefined' ? self : this, function (Rhythm) {
  'use strict';

  const R = () => { const r = Rhythm || (typeof self !== 'undefined' && self.Rhythm); if (!r) throw new Error('rhythm.js is not loaded'); return r; };
  const DIV = 12; // divisions per quarter: 3 = sixteenth, 4 = eighth triplet, 2 = sixteenth triplet

  // Note values in divisions. tri = written inside a 3:2 triplet.
  const UNITS = [
    [72, 'whole', 1, false], [48, 'whole', 0, false], [36, 'half', 1, false], [24, 'half', 0, false],
    [18, 'quarter', 1, false], [16, 'half', 0, true], [12, 'quarter', 0, false], [9, 'eighth', 1, false],
    [8, 'quarter', 0, true], [6, 'eighth', 0, false], [4, 'eighth', 0, true], [3, '16th', 0, false], [2, '16th', 0, true],
  ];
  const BY_LEN = new Map(UNITS.map(u => [u[0], { len: u[0], type: u[1], dots: u[2], tri: u[3] }]));
  // Fewest values that add up to k, the biggest first (k in divisions).
  const memo = new Map();
  function split(k) {
    if (k <= 0) return [];
    if (k === 1) k = 2; // shortcut: 1/12 quarter has no written value; never seen with the rhythm.js grids
    if (memo.has(k)) return memo.get(k);
    const best = [[]];
    for (let i = 1; i <= k; i++) {
      let pick = null;
      for (const [u] of UNITS) if (u <= i && best[i - u] && (!pick || best[i - u].length + 1 < pick.length)) pick = [u].concat(best[i - u]);
      best[i] = pick;
    }
    const r = (best[k] || [2]).map(u => BY_LEN.get(u));
    memo.set(k, r);
    return r;
  }

  const STEPS = [['C', 0], ['C', 1], ['D', 0], ['D', 1], ['E', 0], ['F', 0], ['F', 1], ['G', 0], ['G', 1], ['A', 0], ['A', 1], ['B', 0]];
  const pitchOf = m => ({ step: STEPS[m % 12][0], alter: STEPS[m % 12][1], octave: Math.floor(m / 12) - 1 });
  const esc = s => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

  // rh: the output of Rhythm.analyze. opts: { title, software }
  // Returns { xml, measures, divisions, warnings } or { xml: null, warnings } when rhythm.js gave no note values.
  function fromRhythm(rh, opts) {
    const o = Object.assign({ title: 'Piano session', software: 'piano-tools musicxml.js' }, opts || {});
    const warnings = rh.quality ? rh.quality.reasons.slice() : [];
    if (!rh.meter || !rh.notes.length || rh.notes.some(n => n.posBeats == null || n.durBeats == null)) {
      return { xml: null, warnings: warnings.concat(['no note values: the timing is too loose or there are too few notes (try the option force: true)']) };
    }
    const M = rh.meter, bq = (M.num * 4 / M.den) / M.beatsPerBar; // quarters per beat
    const measureLen = Math.round(M.num * 4 * DIV / M.den);
    const tick = beats => Math.round(beats * bq * DIV);

    // chords per staff: one voice per staff; a chord lasts its longest note, cut at the next onset
    const staves = { 1: [], 2: [] };
    let clipped = 0;
    for (const n of rh.notes) {
      const st = n.hand === 'left' ? 2 : 1, s = tick(n.posBeats), d = Math.max(2, tick(n.durBeats));
      const list = staves[st], last = list[list.length - 1];
      if (last && last.start === s) { if (!last.midis.includes(n.midi)) last.midis.push(n.midi); last.len = Math.max(last.len, d); }
      else list.push({ start: s, len: d, midis: [n.midi] });
    }
    let minStart = Infinity, maxEnd = 0;
    for (const st of [1, 2]) {
      const list = staves[st].sort((a, b) => a.start - b.start);
      list.forEach((c, i) => {
        c.midis.sort((a, b) => a - b);
        const next = list[i + 1];
        if (next && c.start + c.len > next.start) { c.len = next.start - c.start; clipped++; }
        minStart = Math.min(minStart, c.start); maxEnd = Math.max(maxEnd, c.start + c.len);
      });
    }
    if (clipped) warnings.push(clipped + ' notes held past the next onset in the same hand were cut at that onset (one voice per staff)');
    // a pickup (bar 0) gets a full measure, rests first
    const shift = minStart < 0 ? Math.ceil(-minStart / measureLen) * measureLen : 0;
    const nMeasures = Math.max(1, Math.ceil((maxEnd + shift) / measureLen));
    const firstNumber = 1 - shift / measureLen;

    // per staff: a gap-free list of pieces inside measures; notes split at bar lines get ties
    const pieces = { 1: [], 2: [] };
    for (const st of [1, 2]) {
      const segs = [];
      let cur = 0;
      for (const c of staves[st]) {
        const s = c.start + shift;
        if (s > cur) segs.push({ start: cur, len: s - cur, midis: null });
        segs.push({ start: s, len: c.len, midis: c.midis });
        cur = s + c.len;
      }
      if (cur < nMeasures * measureLen) segs.push({ start: cur, len: nMeasures * measureLen - cur, midis: null });
      for (const g of segs) {
        let s = g.start, left = g.len, first = true;
        while (left > 0) {
          const mEnd = (Math.floor(s / measureLen) + 1) * measureLen, take = Math.min(left, mEnd - s);
          for (const [i, u] of split(take).entries()) {
            const isLast = left - take <= 0 && i === split(take).length - 1;
            pieces[st].push({ measure: Math.floor(s / measureLen), start: s, unit: u, midis: g.midis, tieStop: g.midis && !first, tieStart: g.midis && !isLast });
            s += u.len; first = false;
          }
          left -= take;
        }
      }
    }

    // triplet brackets: a run of triplet values, closed every 3 of the run's first value (or at a non-triplet)
    for (const st of [1, 2]) {
      let open = null;
      const close = () => { if (open) { open.last.tupletStop = true; open = null; } };
      for (const p of pieces[st]) {
        if (!p.unit.tri || (open && open.measure !== p.measure)) close();
        if (!p.unit.tri) continue;
        if (!open) { open = { measure: p.measure, target: 3 * p.unit.len, acc: 0, last: p }; p.tupletStart = true; }
        open.acc += p.unit.len; open.last = p;
        if (open.acc >= open.target) close();
      }
      close();
    }

    const tempoBpm = rh.tempo ? Math.round(rh.tempo.bpm) : null;
    const L = [];
    L.push('<?xml version="1.0" encoding="UTF-8" standalone="no"?>');
    L.push('<!DOCTYPE score-partwise PUBLIC "-//Recordare//DTD MusicXML 4.0 Partwise//EN" "http://www.musicxml.org/dtds/partwise.dtd">');
    L.push('<score-partwise version="4.0">');
    L.push('  <work><work-title>' + esc(o.title) + '</work-title></work>');
    L.push('  <identification><encoding><software>' + esc(o.software) + '</software><encoding-date>' + new Date().toISOString().slice(0, 10) + '</encoding-date></encoding></identification>');
    L.push('  <part-list><score-part id="P1"><part-name>Piano</part-name></score-part></part-list>');
    L.push('  <part id="P1">');
    for (let m = 0; m < nMeasures; m++) {
      L.push('    <measure number="' + (firstNumber + m) + '">');
      if (m === 0) {
        L.push('      <attributes><divisions>' + DIV + '</divisions><key><fifths>0</fifths></key><time><beats>' + M.num + '</beats><beat-type>' + M.den + '</beat-type></time>'
          + '<staves>2</staves><clef number="1"><sign>G</sign><line>2</line></clef><clef number="2"><sign>F</sign><line>4</line></clef></attributes>');
        if (tempoBpm) {
          L.push('      <direction placement="above"><direction-type><metronome><beat-unit>quarter</beat-unit>' + (bq === 1.5 ? '<beat-unit-dot/>' : '')
            + '<per-minute>' + tempoBpm + '</per-minute></metronome></direction-type><staff>1</staff><sound tempo="' + Math.round(tempoBpm * bq * 100) / 100 + '"/></direction>');
        }
      }
      for (const st of [1, 2]) {
        if (st === 2) L.push('      <backup><duration>' + measureLen + '</duration></backup>');
        const voice = st === 1 ? 1 : 5, inM = pieces[st].filter(p => p.measure === m);
        if (inM.length === 1 && !inM[0].midis) { L.push('      <note><rest measure="yes"/><duration>' + measureLen + '</duration><voice>' + voice + '</voice><staff>' + st + '</staff></note>'); continue; }
        const shown = new Map(); // accidental state in this measure: step+octave -> alter
        for (const p of inM) {
          const u = p.unit, tm = u.tri ? '<time-modification><actual-notes>3</actual-notes><normal-notes>2</normal-notes></time-modification>' : '';
          const dots = '<dot/>'.repeat(u.dots);
          const tup = (p.tupletStart ? '<tuplet type="start" bracket="yes"/>' : '') + (p.tupletStop ? '<tuplet type="stop"/>' : '');
          if (!p.midis) {
            L.push('      <note><rest/><duration>' + u.len + '</duration><voice>' + voice + '</voice><type>' + u.type + '</type>' + dots + tm + '<staff>' + st + '</staff>'
              + (tup ? '<notations>' + tup + '</notations>' : '') + '</note>');
            continue;
          }
          p.midis.forEach((midi, i) => {
            const ps = pitchOf(midi), key = ps.step + ps.octave;
            let acc = '';
            if (!p.tieStop && (shown.has(key) ? shown.get(key) : 0) !== ps.alter) { acc = '<accidental>' + (ps.alter ? 'sharp' : 'natural') + '</accidental>'; shown.set(key, ps.alter); }
            const ties = (p.tieStop ? '<tie type="stop"/>' : '') + (p.tieStart ? '<tie type="start"/>' : '');
            const tied = (p.tieStop ? '<tied type="stop"/>' : '') + (p.tieStart ? '<tied type="start"/>' : '');
            const nots = tied + (i === 0 ? tup : '');
            L.push('      <note>' + (i ? '<chord/>' : '') + '<pitch><step>' + ps.step + '</step>' + (ps.alter ? '<alter>' + ps.alter + '</alter>' : '') + '<octave>' + ps.octave + '</octave></pitch>'
              + '<duration>' + u.len + '</duration>' + ties + '<voice>' + voice + '</voice><type>' + u.type + '</type>' + dots + acc + tm + '<staff>' + st + '</staff>'
              + (nots ? '<notations>' + nots + '</notations>' : '') + '</note>');
          });
        }
      }
      if (m === nMeasures - 1) L.push('      <barline location="right"><bar-style>light-heavy</bar-style></barline>');
      L.push('    </measure>');
    }
    L.push('  </part>');
    L.push('</score-partwise>');
    return { xml: L.join('\n') + '\n', measures: nMeasures, divisions: DIV, firstMeasure: firstNumber, warnings };
  }

  // session: a stored session. opts: { title (default: the session name), rhythm: options for Rhythm.analyze (force, bpm, meter ...) }
  function fromSession(session, opts) {
    const o = opts || {};
    const rh = R().analyze(session, o.rhythm || {});
    const res = fromRhythm(rh, Object.assign({ title: session.name || 'Piano session' }, o));
    res.filename = fileName(session.name) + '.musicxml';
    res.rhythm = rh;
    return res;
  }
  // The same safe-name rule as index.html.
  function fileName(name) {
    const s = String(name || '').normalize('NFC').replace(/[\\/:*?"<>|\u0000-\u001f\u007f]+/g, ' ').replace(/\.{2,}/g, '.')
      .trim().replace(/\s+/g, '-').replace(/^[.\-]+|[.\-]+$/g, '').slice(0, 60).replace(/[.\-]+$/, '');
    return s || 'piano';
  }

  return { fromSession, fromRhythm, split, pitchOf, fileName, DIV, MIME: 'application/vnd.recordare.musicxml+xml' };
});
