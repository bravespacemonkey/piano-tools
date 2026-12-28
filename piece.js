// piece.js: read a piece (MusicXML, compressed MusicXML .mxl, or a standard MIDI file) into one plain model.
// Plain browser + node module, no dependencies. Browser: window.Piece. Node: require('./piece.js').
// Model: staff 1 = right hand, staff 2 = left hand. Times are in quarter notes from the start (posQ, durQ).
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.Piece = factory();
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  const STEPS = ['C', 'D', 'E', 'F', 'G', 'A', 'B'];
  const STEP_PC = { C: 0, D: 2, E: 4, F: 5, G: 7, A: 9, B: 11 };
  const SHARP_ORDER = ['F', 'C', 'G', 'D', 'A', 'E', 'B'];
  const ACC_ALTER = { sharp: 1, flat: -1, natural: 0, 'double-sharp': 2, 'sharp-sharp': 2, 'flat-flat': -2, 'double-flat': -2 };
  const ALTER_ACC = { '-2': 'bb', '-1': 'b', '0': 'n', '1': '#', '2': '##' };
  const TYPE_Q = { maxima: 32, long: 16, breve: 8, whole: 4, half: 2, quarter: 1, eighth: 0.5, '16th': 0.25, '32nd': 0.125, '64th': 0.0625 };
  const EPS = 1e-6;

  const midiOf = (step, alter, octave) => (octave + 1) * 12 + STEP_PC[step] + alter;
  // The alter that the key signature gives to a step (fifths > 0: sharps, < 0: flats).
  function keyAlter(fifths, step) {
    const i = SHARP_ORDER.indexOf(step);
    if (fifths > 0) return i < fifths ? 1 : 0;
    if (fifths < 0) return 6 - i < -fifths ? -1 : 0;
    return 0;
  }
  // Spell a MIDI number in a key: the scale step when it fits, else a sharp (sharp keys and C) or a flat (flat keys).
  function spell(midi, fifths) {
    const pc = ((midi % 12) + 12) % 12, oct = Math.floor(midi / 12) - 1;
    for (const st of STEPS) { const a = keyAlter(fifths, st); if (((STEP_PC[st] + a) % 12 + 12) % 12 === pc) return fix(st, a); }
    for (const st of STEPS) { const a = fifths < 0 ? -1 : 1; if (((STEP_PC[st] + a) % 12 + 12) % 12 === pc && !(STEP_PC[st] === pc)) return fix(st, a); }
    return fix(STEPS.find(s => STEP_PC[s] === pc), 0);
    function fix(st, a) { const raw = STEP_PC[st] + a; return { step: st, alter: a, octave: oct + (raw < 0 ? 1 : raw > 11 ? -1 : 0) }; }
  }
  // A plain note value for a length in quarters: { type, dots }, or null when no single value fits.
  function valueOf(q) {
    for (const [t, v] of Object.entries(TYPE_Q)) {
      if (Math.abs(q - v) < EPS) return { type: t, dots: 0 };
      if (Math.abs(q - v * 1.5) < EPS) return { type: t, dots: 1 };
      if (Math.abs(q - v * 1.75) < EPS) return { type: t, dots: 2 };
    }
    return null;
  }

  // ---------- A small XML reader (elements, attributes, text). Enough for MusicXML. ----------
  function parseXml(text) {
    const root = { name: '#doc', attrs: {}, kids: [], text: '' };
    const stack = [root];
    const re = /<!--[\s\S]*?-->|<!\[CDATA\[([\s\S]*?)\]\]>|<![^>]*>|<\?[\s\S]*?\?>|<\/\s*([^\s>]+)\s*>|<([^\s/>]+)((?:\s+[^\s=/>]+\s*=\s*(?:"[^"]*"|'[^']*'))*)\s*(\/?)>|([^<]+)/g;
    let m;
    while ((m = re.exec(text))) {
      const top = stack[stack.length - 1];
      if (m[1] != null) top.text += m[1];
      else if (m[2]) { if (stack.length > 1) stack.pop(); }
      else if (m[3]) {
        const node = { name: m[3].replace(/^.*:/, ''), attrs: {}, kids: [], text: '' };
        const ar = /([^\s=]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g; let a;
        while ((a = ar.exec(m[4] || ''))) node.attrs[a[1]] = unesc(a[2] != null ? a[2] : a[3]);
        top.kids.push(node);
        if (!m[5]) stack.push(node);
      } else if (m[6]) top.text += unesc(m[6]);
    }
    return root;
  }
  function unesc(s) {
    return s.replace(/&(#x[0-9a-f]+|#\d+|lt|gt|amp|quot|apos);/gi, (all, e) => {
      if (e[0] === '#') return String.fromCodePoint(e[1] === 'x' || e[1] === 'X' ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10));
      return { lt: '<', gt: '>', amp: '&', quot: '"', apos: "'" }[e.toLowerCase()];
    });
  }
  const kid = (n, name) => n && n.kids.find(k => k.name === name);
  const kids = (n, name) => n ? n.kids.filter(k => k.name === name) : [];
  const txt = (n, name) => { const k = kid(n, name); return k ? k.text.trim() : null; };
  const num = (n, name, d) => { const v = parseFloat(txt(n, name)); return isFinite(v) ? v : d; };
  function find(n, name) { if (!n) return null; if (n.name === name) return n; for (const k of n.kids) { const f = find(k, name); if (f) return f; } return null; }

  // ---------- MusicXML ----------
  function fromMusicXML(text) {
    const doc = parseXml(String(text));
    let score = find(doc, 'score-partwise');
    const warnings = [];
    if (!score) {
      if (find(doc, 'score-timewise')) score = timewiseToPartwise(find(doc, 'score-timewise'));
      else throw new Error('This is not a MusicXML score (no score-partwise element).');
    }
    const title = txt(kid(score, 'work'), 'work-title') || txt(score, 'movement-title') || null;
    const creator = find(kid(score, 'identification'), 'creator');
    const partNames = {};
    for (const sp of find(score, 'part-list') ? kids(find(score, 'part-list'), 'score-part') : []) partNames[sp.attrs.id] = txt(sp, 'part-name') || '';
    const partNodes = kids(score, 'part');
    if (!partNodes.length) throw new Error('The score has no parts.');
    // Does this file write the key signature alters on each note (the MusicXML rule)? Then a missing alter means natural.
    let keyedSteps = 0, keyedWithAlter = 0;
    { let fifths = 0;
      for (const p of partNodes) for (const ms of kids(p, 'measure')) for (const k of ms.kids) {
        if (k.name === 'attributes' && kid(k, 'key')) fifths = num(kid(k, 'key'), 'fifths', 0);
        if (k.name === 'note' && kid(k, 'pitch') && fifths !== 0 && keyAlter(fifths, txt(kid(k, 'pitch'), 'step')) !== 0) { keyedSteps++; if (kid(kid(k, 'pitch'), 'alter')) keyedWithAlter++; }
      } }
    const keyInAlter = keyedSteps === 0 || keyedWithAlter > 0;
    if (!keyInAlter) warnings.push('The file does not write the key signature on the notes. The key signature and the accidentals in each bar were applied.');

    const parts = [], staffPairs = []; // staffPairs: one entry per part staff, with its clef sign
    let measures = null, firstKey = null, firstTime = null, tempo = null;
    partNodes.forEach((p, pi) => {
      const ms = kids(p, 'measure');
      parts.push({ id: p.attrs.id || 'P' + (pi + 1), name: partNames[p.attrs.id] || '' });
      let div = 1, fifths = 0, beats = 4, beatType = 4, staves = 1;
      const clefs = {}, firstClefs = {}; // the clef of each staff at this point, and at its start
      const pm = [];
      ms.forEach((m, mi) => {
        let cur = 0, maxCur = 0, lastOnset = 0;
        const acc = new Map(); // carried accidentals in this bar: staff|step|octave -> alter
        const meas = { number: m.attrs.number || String(mi + 1), implicit: m.attrs.implicit === 'yes', notes: [], rests: [], forward: false, backward: false, times: 2, ending: null, fifths: null, beats: null, beatType: null, lenQ: 0 };
        for (const k of m.kids) {
          if (k.name === 'attributes') {
            div = num(k, 'divisions', div);
            const key = kid(k, 'key'); if (key) { fifths = num(key, 'fifths', 0); meas.fifths = fifths; if (firstKey == null) firstKey = { fifths, mode: txt(key, 'mode') || 'major' }; }
            const time = kid(k, 'time'); if (time) { beats = num(time, 'beats', 4); beatType = num(time, 'beat-type', 4); meas.beats = beats; meas.beatType = beatType; if (!firstTime) firstTime = { beats, beatType }; }
            staves = num(k, 'staves', staves);
            for (const c of kids(k, 'clef')) { const s = c.attrs.number || '1'; clefs[s] = txt(c, 'sign') || 'G'; firstClefs[s] = firstClefs[s] || clefs[s]; }
          } else if (k.name === 'backup') { cur -= num(k, 'duration', 0); if (cur < 0) cur = 0; }
          else if (k.name === 'forward') { cur += num(k, 'duration', 0); maxCur = Math.max(maxCur, cur); }
          else if (k.name === 'direction' || k.name === 'sound') {
            const snd = k.name === 'sound' ? k : find(k, 'sound');
            if (tempo == null && snd && isFinite(parseFloat(snd.attrs.tempo))) tempo = parseFloat(snd.attrs.tempo);
            const mt = find(k, 'metronome');
            if (tempo == null && mt && isFinite(parseFloat(txt(mt, 'per-minute')))) {
              const unit = TYPE_Q[txt(mt, 'beat-unit')] || 1, dots = kids(mt, 'beat-unit-dot').length;
              tempo = parseFloat(txt(mt, 'per-minute')) * unit * (dots ? 1.5 : 1);
            }
          } else if (k.name === 'barline') {
            const rp = kid(k, 'repeat'), loc = k.attrs.location || 'right';
            if (rp && rp.attrs.direction === 'forward') { if (loc === 'left') meas.forward = true; else meas.forwardAfter = true; }
            if (rp && rp.attrs.direction === 'backward') { meas.backward = true; if (rp.attrs.times) meas.times = Math.max(2, parseInt(rp.attrs.times, 10) || 2); }
            const en = kid(k, 'ending');
            if (en && (en.attrs.type === 'start' || !meas.ending)) meas.ending = String(en.attrs.number || '1').split(/[,\s]+/).map(Number).filter(Boolean);
          } else if (k.name === 'note') {
            if (kid(k, 'grace') || kid(k, 'cue')) continue;
            const dur = num(k, 'duration', 0);
            const chord = !!kid(k, 'chord');
            const onset = chord ? lastOnset : cur;
            if (!chord) { lastOnset = cur; cur += dur; maxCur = Math.max(maxCur, cur); }
            const staff = parseInt(txt(k, 'staff') || '1', 10) || 1;
            const voice = txt(k, 'voice') || '1';
            const type = txt(k, 'type'), dots = kids(k, 'dot').length;
            const base = { staffKey: pi + ':' + staff, voice, offQ: onset / div, durQ: dur / div, type, dots };
            if (kid(k, 'rest')) { meas.rests.push(base); continue; }
            const pitch = kid(k, 'pitch');
            if (!pitch) continue; // unpitched
            const step = txt(pitch, 'step'), octave = num(pitch, 'octave', 4);
            if (!STEP_PC.hasOwnProperty(step)) continue;
            const accEl = txt(k, 'accidental');
            const carryKey = staff + '|' + step + '|' + octave;
            const implied = acc.has(carryKey) ? acc.get(carryKey) : keyAlter(fifths, step);
            let alter;
            if (kid(pitch, 'alter')) alter = num(pitch, 'alter', 0);
            else if (accEl && ACC_ALTER.hasOwnProperty(accEl)) alter = ACC_ALTER[accEl];
            else alter = keyInAlter ? 0 : implied;
            alter = Math.round(alter); // quarter tones round to the nearest key
            let shown = accEl && ALTER_ACC[String(ACC_ALTER[accEl])] ? ALTER_ACC[String(ACC_ALTER[accEl])] : null;
            if (!shown && alter !== implied) shown = ALTER_ACC[String(alter)] || null;
            acc.set(carryKey, alter);
            const ties = kids(k, 'tie').map(t => t.attrs.type).concat(kids(kid(k, 'notations'), 'tied').map(t => t.attrs.type));
            meas.notes.push(Object.assign(base, { step, alter, octave, midi: midiOf(step, alter, octave), acc: shown, chord, tieStart: ties.includes('start'), tieStop: ties.includes('stop'), sign: clefs[String(staff)] || null }));
          }
        }
        const nominal = beats * 4 / beatType;
        meas.lenQ = maxCur / div > EPS ? maxCur / div : nominal;
        if (Math.abs(meas.lenQ - nominal) > EPS && !(meas.implicit || mi === 0 || mi === ms.length - 1)) meas.lenQ = Math.max(meas.lenQ, nominal);
        meas.beatsNow = beats; meas.beatTypeNow = beatType; meas.fifthsNow = fifths;
        pm.push(meas);
      });
      for (let s = 1; s <= staves; s++) staffPairs.push({ key: pi + ':' + s, sign: firstClefs[String(s)] || (s === 1 ? 'G' : 'F') });
      if (!measures) measures = pm.map(m => [m]); else pm.forEach((m, i) => { (measures[i] = measures[i] || []).push(m); });
    });
    // Each part staff becomes staff 1 (right hand) or staff 2 (left hand).
    const staffOf = {};
    const used = staffPairs.filter(sp => measures.some(row => row.some(m => m.notes.some(n => n.staffKey === sp.key))));
    const pairs = used.length ? used : staffPairs;
    if (pairs.length === 1) staffOf[pairs[0].key] = pairs[0].sign === 'F' ? 2 : 1;
    else pairs.forEach((sp, i) => { staffOf[sp.key] = i === 0 ? 1 : 2; });
    if (pairs.length > 1 && pairs[0].sign === 'F' && pairs.slice(1).some(sp => sp.sign !== 'F')) pairs.forEach(sp => { staffOf[sp.key] = sp.sign === 'F' ? 2 : 1; });
    if (pairs.length > 2) warnings.push('The score has ' + pairs.length + ' staves. Staff 1 is the right hand; all other staves are the left hand.');
    for (const sp of staffPairs) if (!(sp.key in staffOf)) staffOf[sp.key] = 2;

    const src = measures.map((row, i) => ({
      number: row[0].number, lenQ: Math.max(...row.map(m => m.lenQ)),
      beats: row[0].beatsNow, beatType: row[0].beatTypeNow, fifths: row[0].fifthsNow,
      forward: row.some(m => m.forward) || (i > 0 && measures[i - 1].some(m => m.forwardAfter)),
      backward: row.some(m => m.backward), times: Math.max(...row.map(m => m.times)), ending: (row.find(m => m.ending) || {}).ending || null,
      notes: [].concat(...row.map(m => m.notes)), rests: [].concat(...row.map(m => m.rests))
    }));
    const piece = build(src, staffOf, warnings);
    piece.title = title; piece.composer = creator ? creator.text.trim() : null;
    piece.parts = parts;
    // The clef of each hand, as written (early Beyer has the treble clef in both hands). piece.clefs = the clef at the start.
    // A staff can change clef: each note has its own clef, and piece.clefChanges lists { staff, posQ, sign } in playing order.
    piece.clefs = { 1: 'G', 2: 'F' }; piece.clefChanges = [];
    for (const st of [1, 2]) {
      const ns = piece.notes.filter(n => n.staff === st), sps = pairs.filter(sp => staffOf[sp.key] === st);
      const plain = sps.length === 1 && ns.every(n => n.sign === 'G' || n.sign === 'F'); // two staves in one hand, or another clef: the usual one
      if (plain && ns.length) piece.clefs[st] = ns[0].sign;
      else if (plain && (sps[0].sign === 'G' || sps[0].sign === 'F')) piece.clefs[st] = sps[0].sign;
      let now = piece.clefs[st];
      for (const n of ns) {
        n.clef = plain ? n.sign : piece.clefs[st];
        if (n.clef === now) continue;
        now = n.clef;
        const first = ns.find(x => x.bar === n.bar) === n, bar = piece.measures[n.bar - 1]; // a change before the first note of a bar stands at the bar line
        piece.clefChanges.push({ staff: st, posQ: first ? bar.startQ : n.posQ, sign: now });
      }
    }
    for (const n of piece.notes) delete n.sign;
    piece.key = firstKey || { fifths: 0, mode: 'major' };
    piece.time = firstTime || { beats: 4, beatType: 4 };
    piece.tempo = tempo ? { bpm: Math.round(tempo * 100) / 100, source: 'file' } : null;
    piece.format = 'musicxml';
    return piece;
  }
  function timewiseToPartwise(tw) {
    const parts = new Map();
    for (const m of kids(tw, 'measure')) for (const p of kids(m, 'part')) {
      if (!parts.has(p.attrs.id)) parts.set(p.attrs.id, { name: 'part', attrs: { id: p.attrs.id }, kids: [], text: '' });
      parts.get(p.attrs.id).kids.push({ name: 'measure', attrs: m.attrs, kids: p.kids, text: '' });
    }
    return { name: 'score-partwise', attrs: {}, kids: kids(tw, 'part-list').concat([...parts.values()]), text: '' };
  }

  // Unfold simple repeats (forward/backward bars, first and second endings). D.C., D.S. and coda are not followed.
  function unfold(src, warnings) {
    const order = [], done = {};
    let i = 0, start = 0, pass = 1;
    while (i < src.length && order.length < src.length * 8) {
      const m = src[i];
      if (m.forward && i !== start) { start = i; pass = 1; }
      if (m.ending && !m.ending.includes(pass)) { i++; continue; }
      order.push(i);
      if (m.backward && (done[i] || 0) < m.times - 1) { done[i] = (done[i] || 0) + 1; pass++; i = start; continue; }
      if (m.backward) { done[i] = 0; start = i + 1; pass = 1; }
      i++;
    }
    if (order.length > src.length) warnings.push('Repeats were played out: ' + src.length + ' bars in the file, ' + order.length + ' bars to play.');
    return order;
  }

  function build(src, staffOf, warnings) {
    const order = unfold(src, warnings);
    const measures = [], notes = [], rests = [];
    let q = 0;
    order.forEach((si, bi) => {
      const m = src[si];
      measures.push({ index: bi, bar: bi + 1, number: m.number, src: si, startQ: q, lenQ: m.lenQ, beats: m.beats, beatType: m.beatType, fifths: m.fifths, repeatOf: order.indexOf(si) < bi ? order.indexOf(si) : null });
      const beatQ = 4 / m.beatType;
      for (const n of m.notes) notes.push({ staff: staffOf[n.staffKey] || 1, voice: n.voice, measure: bi, bar: bi + 1, posQ: q + n.offQ, beat: 1 + n.offQ / beatQ, durQ: n.durQ,
        midi: n.midi, step: n.step, alter: n.alter, octave: n.octave, acc: n.acc, sign: n.sign, type: n.type, dots: n.dots, tieStart: n.tieStart, tieStop: n.tieStop });
      for (const r of m.rests) rests.push({ staff: staffOf[r.staffKey] || 1, voice: r.voice, measure: bi, bar: bi + 1, posQ: q + r.offQ, durQ: r.durQ, type: r.type, dots: r.dots });
      q += m.lenQ;
    });
    // Merge ties: a tie-stop note that starts where an open tied note of the same staff and pitch ends.
    notes.sort((a, b) => a.posQ - b.posQ || a.staff - b.staff || b.midi - a.midi);
    const open = new Map(), out = [];
    for (const n of notes) {
      const key = n.staff + '|' + n.midi, prev = open.get(key);
      if (n.tieStop && prev && Math.abs(prev.posQ + prev.durQ - n.posQ) < 1e-3) {
        prev.durQ += n.durQ; prev.tiedParts.push({ bar: n.bar, posQ: n.posQ, durQ: n.durQ, type: n.type, dots: n.dots });
        if (!n.tieStart) open.delete(key);
        continue;
      }
      const note = Object.assign({}, n, { tiedParts: [] });
      delete note.tieStop;
      out.push(note);
      if (n.tieStart) open.set(key, note); else open.delete(key);
    }
    out.forEach((n, i) => { n.id = i; n.hand = n.staff === 1 ? 'right' : 'left'; if (!n.type) Object.assign(n, valueOf(n.durQ) || { type: null, dots: 0 }); delete n.tieStart; });
    for (const r of rests) if (!r.type) Object.assign(r, valueOf(r.durQ) || { type: null, dots: 0 });
    return { measures, notes: out, rests, lengthQ: q, warnings };
  }

  // ---------- Standard MIDI file ----------
  function fromMidi(bytes) {
    const b = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
    const str = (o, n) => String.fromCharCode(...b.subarray(o, o + n));
    const u32 = o => (b[o] << 24 | b[o + 1] << 16 | b[o + 2] << 8 | b[o + 3]) >>> 0, u16 = o => b[o] << 8 | b[o + 1];
    if (str(0, 4) !== 'MThd') throw new Error('This is not a MIDI file (no MThd header).');
    const ntr = u16(10), division = u16(12);
    if (division & 0x8000) throw new Error('SMPTE time in MIDI files is not supported.');
    let o = 8 + u32(4);
    const tracks = [], tempos = [], warnings = [];
    let timeSig = null, keySig = null, name = null;
    for (let t = 0; t < ntr && o + 8 <= b.length; t++) {
      if (str(o, 4) !== 'MTrk') { o += 8 + u32(o + 4); t--; if (o >= b.length) break; continue; }
      const end = o + 8 + u32(o + 4); let p = o + 8, tick = 0, run = 0;
      const notes = [], on = new Map();
      const vlq = () => { let v = 0, c; do { c = b[p++]; v = (v << 7) | (c & 0x7F); } while (c & 0x80 && p < end); return v; };
      while (p < end) {
        tick += vlq();
        let st = b[p];
        if (st & 0x80) p++; else st = run;
        if (st === 0xFF) {
          const type = b[p++], len = vlq(), d = b.subarray(p, p + len); p += len;
          if (type === 0x51 && len === 3) tempos.push({ tick, us: d[0] << 16 | d[1] << 8 | d[2] });
          else if (type === 0x58 && !timeSig) timeSig = { beats: d[0], beatType: Math.pow(2, d[1]) };
          else if (type === 0x59 && !keySig) keySig = { fifths: d[0] > 127 ? d[0] - 256 : d[0], mode: d[1] ? 'minor' : 'major' };
          else if (type === 0x03 && !name && len) name = String.fromCharCode(...d).trim() || null;
          else if (type === 0x2F) break;
          continue;
        }
        if (st === 0xF0 || st === 0xF7) { p += vlq(); continue; }
        run = st;
        const type = st & 0xF0, ch = st & 0x0F;
        const d1 = b[p++], d2 = type === 0xC0 || type === 0xD0 ? 0 : b[p++];
        const key = ch * 128 + d1;
        if (type === 0x90 && d2 > 0) { if (on.has(key)) { const n = on.get(key); n.end = tick; } const n = { tick, end: null, midi: d1, ch, vel: d2 }; on.set(key, n); notes.push(n); }
        else if (type === 0x80 || type === 0x90) { const n = on.get(key); if (n) { n.end = tick; on.delete(key); } }
      }
      for (const n of on.values()) n.end = tick;
      if (notes.length) tracks.push(notes);
      o = end;
    }
    const all = [].concat(...tracks.map((ns, ti) => ns.map(n => Object.assign(n, { track: ti }))));
    if (!all.length) throw new Error('The MIDI file has no notes.');
    // Staff: two or more tracks with notes -> the first is the right hand. Else two channels -> the lower channel is the right hand. Else split at middle C.
    const chans = [...new Set(all.map(n => n.ch))].sort((x, y) => x - y);
    const staffOfNote = tracks.length >= 2 ? n => (n.track === 0 ? 1 : 2) : chans.length >= 2 ? n => (n.ch === chans[0] ? 1 : 2) : n => (n.midi >= 60 ? 1 : 2);
    // Quantize to sixteenths or triplet eighths, whichever is closer.
    const qOf = tk => { const x = tk / division, s = Math.round(x * 4) / 4, t3 = Math.round(x * 3) / 3; return Math.abs(t3 - x) < Math.abs(s - x) - 0.02 ? t3 : s; };
    const ts = timeSig || { beats: 4, beatType: 4 }, fifths = keySig ? keySig.fifths : 0;
    const barQ = ts.beats * 4 / ts.beatType;
    const evs = all.map(n => { const s = qOf(n.tick); return { staff: staffOfNote(n), posQ: s, durQ: Math.max(0.25, qOf(n.end) - s), midi: n.midi }; });
    const lastQ = Math.max(...evs.map(e => e.posQ + e.durQ));
    const nBars = Math.max(1, Math.ceil(lastQ / barQ - 1e-6));
    const src = [];
    for (let i = 0; i < nBars; i++) src.push({ number: String(i + 1), lenQ: barQ, beats: ts.beats, beatType: ts.beatType, fifths, forward: false, backward: false, times: 2, ending: null, notes: [], rests: [] });
    // Notes that cross a bar line are split into tied parts, so each bar holds its own part.
    for (const e of evs.sort((a, b) => a.posQ - b.posQ || b.midi - a.midi)) {
      const sp = spell(e.midi, fifths);
      let s = e.posQ, left = e.durQ, first = true;
      while (left > EPS) {
        const bi = Math.min(nBars - 1, Math.floor(s / barQ + 1e-9)), bEnd = (bi + 1) * barQ, part = Math.min(left, bEnd - s);
        src[bi].notes.push({ staffKey: 'm:' + e.staff, voice: String(e.staff), offQ: s - bi * barQ, durQ: part, type: null, dots: 0, step: sp.step, alter: sp.alter, octave: sp.octave, midi: e.midi, acc: null, tieStop: !first, tieStart: left - part > EPS });
        s += part; left -= part; first = false;
      }
    }
    // Accidentals to show: against the key signature and the earlier notes in the same bar.
    for (const m of src) {
      const carry = new Map();
      for (const n of m.notes.sort((a, b) => a.offQ - b.offQ)) {
        const k = n.staffKey + '|' + n.step + '|' + n.octave, implied = carry.has(k) ? carry.get(k) : keyAlter(fifths, n.step);
        if (n.alter !== implied && !n.tieStop) n.acc = ALTER_ACC[String(n.alter)];
        carry.set(k, n.alter);
      }
    }
    const piece = build(src, { 'm:1': 1, 'm:2': 2 }, warnings);
    const us = tempos.length ? tempos[0].us : 500000;
    if (tempos.length > 1 && new Set(tempos.map(t => t.us)).size > 1) warnings.push('The MIDI file changes tempo. The first tempo is used.');
    warnings.push('MIDI has no written note values. Notes were rounded to sixteenths or triplet eighths.');
    Object.assign(piece, { title: name, composer: null, parts: [{ id: 'MIDI', name: name || '' }], key: keySig || { fifths: 0, mode: 'major' }, time: ts,
      tempo: { bpm: Math.round(60000000 / us * 100) / 100, source: tempos.length ? 'file' : 'default' }, format: 'midi' });
    return piece;
  }

  // ---------- .mxl (zip) ----------
  // inflateRaw(Uint8Array) -> Promise<Uint8Array> or Uint8Array. Browser: DecompressionStream('deflate-raw'). Node: zlib.inflateRawSync.
  async function unzipMxl(bytes, inflateRaw) {
    const b = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
    const dv = new DataView(b.buffer, b.byteOffset, b.byteLength);
    let e = -1;
    for (let i = b.length - 22; i >= Math.max(0, b.length - 65557); i--) if (dv.getUint32(i, true) === 0x06054b50) { e = i; break; }
    if (e < 0) throw new Error('This .mxl file is not a zip file.');
    const count = dv.getUint16(e + 10, true); let p = dv.getUint32(e + 16, true);
    const files = {};
    const dec = new TextDecoder();
    for (let i = 0; i < count; i++) {
      if (dv.getUint32(p, true) !== 0x02014b50) break;
      const method = dv.getUint16(p + 10, true), csize = dv.getUint32(p + 20, true), nlen = dv.getUint16(p + 28, true), xlen = dv.getUint16(p + 30, true), clen = dv.getUint16(p + 32, true), lo = dv.getUint32(p + 42, true);
      const name = dec.decode(b.subarray(p + 46, p + 46 + nlen));
      files[name] = { method, csize, lo };
      p += 46 + nlen + xlen + clen;
    }
    const read = async name => {
      const f = files[name]; if (!f) return null;
      const start = f.lo + 30 + dv.getUint16(f.lo + 26, true) + dv.getUint16(f.lo + 28, true);
      const data = b.subarray(start, start + f.csize);
      if (f.method === 0) return dec.decode(data);
      if (f.method === 8) { if (!inflateRaw) throw new Error('No inflate function for .mxl.'); return dec.decode(await inflateRaw(data)); }
      throw new Error('This .mxl file uses an unknown compression.');
    };
    let rootName = null;
    const cont = await read('META-INF/container.xml');
    if (cont) { const rf = find(parseXml(cont), 'rootfile'); if (rf) rootName = rf.attrs['full-path']; }
    if (!rootName || !files[rootName]) rootName = Object.keys(files).find(n => !/^META-INF\//.test(n) && /\.(musicxml|xml)$/i.test(n));
    if (!rootName) throw new Error('The .mxl file holds no MusicXML score.');
    return read(rootName);
  }

  // Any file: .mxl, .musicxml, .xml, .mid. Returns { piece, kind, text (MusicXML text, or null for MIDI) }.
  async function fromFile(name, bytes, env) {
    const b = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
    const head = String.fromCharCode(...b.subarray(0, 4));
    if (head === 'MThd') return { kind: 'midi', piece: fromMidi(b), text: null };
    if (head === 'PK\u0003\u0004') { const t = await unzipMxl(b, env && env.inflateRaw); return { kind: 'mxl', piece: fromMusicXML(t), text: t }; }
    const t = new TextDecoder().decode(b);
    if (/<score-(partwise|timewise)/.test(t)) return { kind: 'musicxml', piece: fromMusicXML(t), text: t };
    throw new Error('"' + name + '" is not a MusicXML (.musicxml, .xml, .mxl) or MIDI (.mid) file.');
  }

  // Onset groups: piece notes that start at the same place (a chord, or both hands together).
  function events(piece) {
    const out = [];
    for (const n of piece.notes.slice().sort((a, b) => a.posQ - b.posQ || a.midi - b.midi)) {
      const last = out[out.length - 1];
      if (last && Math.abs(last.posQ - n.posQ) < 1e-3) last.notes.push(n); else out.push({ posQ: n.posQ, bar: n.bar, measure: n.measure, notes: [n] });
    }
    out.forEach((e, i) => { e.i = i; });
    return out;
  }
  function describe(piece) {
    const fifths = piece.key.fifths, keyNames = ['C♭', 'G♭', 'D♭', 'A♭', 'E♭', 'B♭', 'F', 'C', 'G', 'D', 'A', 'E', 'B', 'F♯', 'C♯'];
    const minor = ['A♭', 'E♭', 'B♭', 'F', 'C', 'G', 'D', 'A', 'E', 'B', 'F♯', 'C♯', 'G♯', 'D♯', 'A♯'];
    const key = piece.key.mode === 'minor' ? minor[fifths + 7] + ' minor' : keyNames[fifths + 7] + ' major';
    return key + ' · ' + piece.time.beats + '/' + piece.time.beatType + (piece.tempo ? ' · ♩ = ' + Math.round(piece.tempo.bpm) : '') + ' · ' + piece.measures.length + ' bars · ' + piece.notes.length + ' notes';
  }

  return { fromMusicXML, fromMidi, unzipMxl, fromFile, events, describe, parseXml, keyAlter, spell, valueOf, midiOf, TYPE_Q };
});
