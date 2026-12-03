// ---------- Tutorial tab: import a MIDI file, watch the notes fall onto a keyboard ----------
// Builds on app.js globals: audioCtx, sampleCache, loadSample, vexKeyToSampleName, midiToKey, scheduleSample, stopPlayback.

const tabRecord = document.getElementById('tabRecord');
const tabTutorial = document.getElementById('tabTutorial');
const recordView = document.getElementById('recordView');
const tutorialView = document.getElementById('tutorialView');
const tutFile = document.getElementById('tutFile');
const tutPlayBtn = document.getElementById('tutPlay');
const tutSpeed = document.getElementById('tutSpeed');
const tutZoom = document.getElementById('tutZoom');
const tutPlayHidden = document.getElementById('tutPlayHidden');
const tutGhosts = document.getElementById('tutGhosts');
const tutShowAll = document.getElementById('tutShowAll');
const tutStatus = document.getElementById('tutStatus');
const tutTracksEl = document.getElementById('tutTracks');
const tutCanvas = document.getElementById('tutCanvas');
const tutSeek = document.getElementById('tutSeek');
const tutTime = document.getElementById('tutTime');
const tutFullscreen = document.getElementById('tutFullscreen');

const TUT_NORMAL_HEIGHT = 460;
let tutHeight = TUT_NORMAL_HEIGHT; // grows to fill the screen in full screen
const TUT_KEYBOARD_HEIGHT = 90;
const TUT_MIN_WHITE_KEYS = 22;
const TUT_LOOKAHEAD_SEC = 1.5;
const TUT_TRACK_COLORS = ['#4f9dff', '#ff7a59', '#52d273', '#f2c14e', '#c084fc', '#2dd4bf', '#f472b6', '#a3a3a3'];
const BLACK_PITCH_CLASSES = [1, 3, 6, 8, 10];

let song = null;       // { notes (sorted by start), tracks, duration }
let tutPos = 0;        // seconds into the song
let tutPlaying = false;
let tutAnchorTime = 0; // audioCtx time at which the song was at tutAnchorPos
let tutAnchorPos = 0;
let tutNextIndex = 0;  // next note (in song.notes) the scheduler has yet to play
let tutSources = new Set();
let tutSchedulerTimer = null;
let tutFrame = null;
let tutSeeking = false;
let tutLayout = null;  // key rectangles for the current canvas size

// ---------- MIDI file parsing ----------

function parseMidiFile(buffer) {
  const view = new DataView(buffer);
  const text = (at, n) => String.fromCharCode(...new Uint8Array(buffer, at, n));
  if (buffer.byteLength < 14 || text(0, 4) !== 'MThd') throw new Error('Not a MIDI file.');
  const headerLength = view.getUint32(4);
  const trackCount = view.getUint16(10);
  const division = view.getUint16(12);
  if (division & 0x8000) throw new Error('SMPTE-timed MIDI files are not supported.');

  const tempos = [{ tick: 0, mpq: 500000 }];
  const rawNotes = [];
  const trackNames = [];
  let at = 8 + headerLength;

  for (let t = 0; t < trackCount && at + 8 <= buffer.byteLength; t++) {
    const chunkLength = view.getUint32(at + 4);
    const isTrack = text(at, 4) === 'MTrk';
    const end = Math.min(at + 8 + chunkLength, buffer.byteLength);
    const start = at + 8;
    at = end;
    if (!isTrack) { t--; continue; }

    let o = start, tick = 0, running = 0;
    const open = new Map();
    const readVar = () => {
      let v = 0, b;
      do { b = view.getUint8(o++); v = (v << 7) | (b & 0x7f); } while (b & 0x80);
      return v;
    };
    const close = (key, endTick) => {
      const stack = open.get(key);
      const on = stack && stack.shift();
      if (!on) return;
      rawNotes.push({ track: t, channel: key >> 7, pitch: key & 127, vel: on.vel, startTick: on.tick, endTick });
    };
    try {
      while (o < end) {
        tick += readVar();
        let status = view.getUint8(o);
        if (status < 0x80) status = running; else o++;
        if (status === 0xff) {
          const type = view.getUint8(o++);
          const len = readVar();
          if (type === 0x51 && len === 3) {
            tempos.push({ tick, mpq: (view.getUint8(o) << 16) | (view.getUint8(o + 1) << 8) | view.getUint8(o + 2) });
          } else if (type === 0x03 && !trackNames[t]) {
            trackNames[t] = text(o, len).replace(/\0/g, '').trim();
          }
          o += len;
        } else if (status === 0xf0 || status === 0xf7) {
          o += readVar();
        } else {
          running = status;
          const command = status & 0xf0, channel = status & 0x0f;
          const data1 = view.getUint8(o++);
          const data2 = (command === 0xc0 || command === 0xd0) ? 0 : view.getUint8(o++);
          const key = (channel << 7) | data1;
          if (command === 0x90 && data2 > 0) {
            if (!open.has(key)) open.set(key, []);
            open.get(key).push({ tick, vel: data2 });
          } else if (command === 0x80 || command === 0x90) {
            close(key, tick);
          }
        }
      }
    } catch (_) { /* a truncated track keeps what was read before the cut */ }
    for (const key of [...open.keys()]) while (open.get(key).length) close(key, tick);
  }

  // Tempo changes -> seconds
  tempos.sort((a, b) => a.tick - b.tick);
  const segments = [];
  let seconds = 0;
  tempos.forEach((tp, i) => {
    if (i > 0) seconds += (tp.tick - tempos[i - 1].tick) * tempos[i - 1].mpq / 1e6 / division;
    segments.push({ tick: tp.tick, sec: seconds, mpq: tp.mpq });
  });
  const toSeconds = (tick) => {
    let seg = segments[0];
    for (const s of segments) { if (s.tick <= tick) seg = s; else break; }
    return seg.sec + (tick - seg.tick) * seg.mpq / 1e6 / division;
  };

  // One track per (MIDI track, channel) that has notes
  const groups = new Map();
  for (const n of rawNotes) {
    const key = `${n.track}:${n.channel}`;
    if (!groups.has(key)) groups.set(key, { midiTrack: n.track, channel: n.channel, notes: [] });
    groups.get(key).notes.push(n);
  }
  const channelsPerTrack = new Map();
  for (const g of groups.values()) channelsPerTrack.set(g.midiTrack, (channelsPerTrack.get(g.midiTrack) || 0) + 1);

  const tracks = [];
  const notes = [];
  [...groups.values()].sort((a, b) => a.midiTrack - b.midiTrack || a.channel - b.channel).forEach((g) => {
    const drums = g.channel === 9;
    const base = trackNames[g.midiTrack] || `Track ${g.midiTrack + 1}`;
    const track = {
      name: drums ? `${base} (drums, silent)` : channelsPerTrack.get(g.midiTrack) > 1 ? `${base} (ch ${g.channel + 1})` : base,
      color: TUT_TRACK_COLORS[tracks.length % TUT_TRACK_COLORS.length],
      drums,
      visible: !drums,
      count: g.notes.length,
    };
    tracks.push(track);
    for (const n of g.notes) {
      const start = toSeconds(n.startTick);
      notes.push({ pitch: n.pitch, vel: n.vel, start, end: Math.max(toSeconds(n.endTick), start + 0.05), track, hidden: false });
    }
  });
  notes.sort((a, b) => a.start - b.start || a.pitch - b.pitch);
  if (!notes.length) throw new Error('That file has no notes in it.');
  return { notes, tracks, duration: notes.reduce((m, n) => Math.max(m, n.end), 0) };
}

// ---------- Visibility and sound rules ----------

function isShown(note) {
  return note.track.visible && !note.hidden;
}

function isAudible(note) {
  if (note.track.drums) return false;
  return isShown(note) || tutPlayHidden.checked;
}

// ---------- Scheduling ----------

function formatTime(sec) {
  const s = Math.max(0, Math.floor(sec));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
}

function tutSpeedValue() {
  return Number(tutSpeed.value) || 1;
}

function currentPos() {
  if (!tutPlaying) return tutPos;
  return Math.min(song.duration, tutAnchorPos + (audioCtx.currentTime - tutAnchorTime) * tutSpeedValue());
}

function scheduleTutNote(note, fromPos) {
  const buffer = sampleCache.get(vexKeyToSampleName(midiToKey(note.pitch).vexKey));
  if (!buffer) return;
  const begin = Math.max(note.start, fromPos);
  const speed = tutSpeedValue();
  const at = Math.max(audioCtx.currentTime, tutAnchorTime + (begin - tutAnchorPos) / speed);
  const source = scheduleSample(audioCtx, buffer, at, (note.end - begin) / speed, note.vel);
  tutSources.add(source);
  source.onended = () => tutSources.delete(source);
}

function scheduleAhead() {
  const horizon = currentPos() + TUT_LOOKAHEAD_SEC * tutSpeedValue();
  while (tutNextIndex < song.notes.length && song.notes[tutNextIndex].start < horizon) {
    const note = song.notes[tutNextIndex++];
    if (isAudible(note)) scheduleTutNote(note, tutAnchorPos);
  }
}

function silenceTut() {
  for (const src of tutSources) { try { src.stop(); } catch (_) {} }
  tutSources.clear();
}

// Restart timing and scheduling from `pos` (after a seek, or a change to what should sound)
function resumeTutFrom(pos) {
  silenceTut();
  tutPos = pos;
  tutAnchorPos = pos;
  tutAnchorTime = audioCtx.currentTime + 0.05;
  tutNextIndex = song.notes.findIndex((n) => n.start >= pos);
  if (tutNextIndex < 0) tutNextIndex = song.notes.length;
  for (const note of song.notes) {
    if (note.start >= pos) break;
    if (note.end > pos && isAudible(note)) scheduleTutNote(note, pos);
  }
  scheduleAhead();
}

async function playTut() {
  if (!song) return;
  if (audioCtx.state === 'suspended') await audioCtx.resume();
  await Promise.all([...new Set(song.notes.map((n) => n.pitch))]
    .map((p) => loadSample(audioCtx, vexKeyToSampleName(midiToKey(p).vexKey))));
  if (tutPos >= song.duration) tutPos = 0;
  tutPlaying = true;
  resumeTutFrom(tutPos);
  tutPlayBtn.innerHTML = '&#9632; Pause';
  clearInterval(tutSchedulerTimer);
  tutSchedulerTimer = setInterval(scheduleAhead, 100);
  tutFrame = requestAnimationFrame(tutTick);
}

function pauseTut() {
  if (tutPlaying) tutPos = currentPos();
  tutPlaying = false;
  clearInterval(tutSchedulerTimer);
  cancelAnimationFrame(tutFrame);
  silenceTut();
  tutPlayBtn.innerHTML = '&#9654; Play';
  drawTut();
}

function tutTick() {
  if (!tutPlaying) return;
  tutPos = currentPos();
  if (tutPos >= song.duration) { pauseTut(); return; }
  drawTut();
  tutFrame = requestAnimationFrame(tutTick);
}

// Something that changes which notes sound: apply it to playback in progress
function soundRulesChanged() {
  if (song && tutPlaying) resumeTutFrom(currentPos());
  drawTut();
  updateTutStatus();
}

// ---------- Drawing ----------

function buildLayout(width) {
  let lo = song.notes.reduce((m, n) => Math.min(m, n.pitch), 127);
  let hi = song.notes.reduce((m, n) => Math.max(m, n.pitch), 0);
  const black = (p) => BLACK_PITCH_CLASSES.includes(p % 12);
  const whiteCount = () => { let c = 0; for (let p = lo; p <= hi; p++) if (!black(p)) c++; return c; };
  while (black(lo) && lo > 21) lo--;
  while (black(hi) && hi < 108) hi++;
  for (let widen = 0; whiteCount() < TUT_MIN_WHITE_KEYS && (lo > 21 || hi < 108); widen++) {
    if (widen % 2 === 0 && lo > 21) lo--; else if (hi < 108) hi++; else lo--;
    while (black(lo) && lo > 21) lo--;
    while (black(hi) && hi < 108) hi++;
  }
  const whites = [];
  for (let p = lo; p <= hi; p++) if (!black(p)) whites.push(p);
  const whiteW = width / whites.length;
  const blackW = whiteW * 0.6;
  const keys = new Map();
  whites.forEach((p, i) => keys.set(p, { x: i * whiteW, w: whiteW, black: false }));
  for (let p = lo; p <= hi; p++) {
    if (!black(p)) continue;
    const below = whites.indexOf(p - 1);
    if (below >= 0) keys.set(p, { x: (below + 1) * whiteW - blackW / 2, w: blackW, black: true });
  }
  return { width, lo, hi, whites, keys, whiteW, blackW };
}

function keyAtX(x) {
  const blackHit = [...tutLayout.keys].find(([, k]) => k.black && x >= k.x && x < k.x + k.w);
  if (blackHit) return blackHit[0];
  const white = tutLayout.whites[Math.floor(x / tutLayout.whiteW)];
  return white === undefined ? null : white;
}

function sizeTutCanvas() {
  tutHeight = document.fullscreenElement === tutorialView
    ? Math.max(300, Math.floor(window.innerHeight - tutCanvas.getBoundingClientRect().top - 80))
    : TUT_NORMAL_HEIGHT;
  const width = Math.max(320, Math.floor(tutCanvas.clientWidth || tutCanvas.parentElement.clientWidth));
  const ratio = window.devicePixelRatio || 1;
  if (!tutLayout || tutLayout.width !== width || tutCanvas.height !== Math.round(tutHeight * ratio)) {
    tutCanvas.width = Math.round(width * ratio);
    tutCanvas.height = Math.round(tutHeight * ratio);
    tutCanvas.style.height = `${tutHeight}px`;
    if (song) tutLayout = buildLayout(width);
  }
  return ratio;
}

function drawTut() {
  const ratio = sizeTutCanvas();
  const ctx = tutCanvas.getContext('2d');
  ctx.setTransform(ratio, 0, 0, ratio, 0, 0);
  const width = tutCanvas.width / ratio;
  const fallH = tutHeight - TUT_KEYBOARD_HEIGHT;
  ctx.fillStyle = '#16161a';
  ctx.fillRect(0, 0, width, tutHeight);
  if (!song) return;

  const seconds = Number(tutZoom.value) || 4;
  const pps = fallH / seconds;
  const pos = tutPos;
  const { keys, lo, hi } = tutLayout;

  // octave lines at every C
  ctx.strokeStyle = 'rgba(255,255,255,0.07)';
  ctx.lineWidth = 1;
  for (let p = lo; p <= hi; p++) {
    if (p % 12 !== 0) continue;
    const k = keys.get(p);
    if (!k) continue;
    ctx.beginPath(); ctx.moveTo(Math.round(k.x) + 0.5, 0); ctx.lineTo(Math.round(k.x) + 0.5, fallH); ctx.stroke();
  }

  const lit = new Map(); // pitch -> color of a shown note sounding now
  ctx.save();
  ctx.beginPath(); ctx.rect(0, 0, width, fallH); ctx.clip();
  for (const note of song.notes) {
    if (note.start > pos + seconds) break;
    if (note.end < pos) continue;
    const key = keys.get(note.pitch);
    if (!key) continue;
    const shown = isShown(note);
    if (!shown && !tutGhosts.checked) continue;
    const bottom = fallH - (note.start - pos) * pps;
    const top = fallH - (note.end - pos) * pps;
    const h = Math.max(3, bottom - top);
    const x = key.x + 1, w = key.w - 2;
    if (shown) {
      const now = note.start <= pos && pos < note.end;
      if (now) lit.set(note.pitch, note.track.color);
      ctx.globalAlpha = now ? 1 : 0.85;
      ctx.fillStyle = note.track.color;
      ctx.beginPath(); ctx.roundRect(x, bottom - h, w, h, 3); ctx.fill();
    } else {
      ctx.globalAlpha = 0.45;
      ctx.strokeStyle = note.track.color;
      ctx.setLineDash([4, 3]);
      ctx.beginPath(); ctx.roundRect(x + 0.5, bottom - h + 0.5, w - 1, h - 1, 3); ctx.stroke();
      ctx.setLineDash([]);
    }
  }
  ctx.restore();

  // hit line
  ctx.fillStyle = 'rgba(255,255,255,0.35)';
  ctx.fillRect(0, fallH - 1, width, 1);

  // keyboard: whites first, then blacks on top
  for (const [pitch, k] of keys) {
    if (k.black) continue;
    ctx.fillStyle = lit.get(pitch) || '#f2f2f2';
    ctx.fillRect(k.x + 0.5, fallH, k.w - 1, TUT_KEYBOARD_HEIGHT);
  }
  for (const [pitch, k] of keys) {
    if (!k.black) continue;
    ctx.fillStyle = lit.get(pitch) || '#1b1b1b';
    ctx.fillRect(k.x, fallH, k.w, TUT_KEYBOARD_HEIGHT * 0.62);
  }

  if (!tutSeeking) tutSeek.value = pos;
  tutTime.textContent = `${formatTime(pos)} / ${formatTime(song.duration)}`;
}

// ---------- Hiding notes ----------

tutCanvas.addEventListener('click', (e) => {
  if (!song) return;
  const rect = tutCanvas.getBoundingClientRect();
  const x = e.clientX - rect.left, y = e.clientY - rect.top;
  const fallH = tutHeight - TUT_KEYBOARD_HEIGHT;
  if (y >= fallH) return;
  const pitch = keyAtX(x);
  if (pitch === null) return;
  const seconds = Number(tutZoom.value) || 4;
  const t = tutPos + (fallH - y) / (fallH / seconds);
  const hit = song.notes.find((n) => n.pitch === pitch && n.start <= t && t <= n.end
    && (isShown(n) || tutGhosts.checked));
  if (!hit) return;
  if (!hit.track.visible) { tutStatus.textContent = `"${hit.track.name}" is hidden as a whole; tick it in the track list to show it.`; return; }
  hit.hidden = !hit.hidden;
  soundRulesChanged();
});

tutShowAll.addEventListener('click', () => {
  if (!song) return;
  song.notes.forEach((n) => { n.hidden = false; });
  song.tracks.forEach((t) => { if (!t.drums) t.visible = true; });
  renderTrackList();
  soundRulesChanged();
});

function updateTutStatus() {
  if (!song) return;
  const hiddenNotes = song.notes.filter((n) => n.hidden).length;
  const hiddenTracks = song.tracks.filter((t) => !t.visible).length;
  const parts = [`${song.notes.length} notes, ${song.tracks.length} track${song.tracks.length === 1 ? '' : 's'}`];
  if (hiddenNotes) parts.push(`${hiddenNotes} note${hiddenNotes === 1 ? '' : 's'} hidden`);
  if (hiddenTracks) parts.push(`${hiddenTracks} track${hiddenTracks === 1 ? '' : 's'} hidden`);
  parts.push(tutPlayHidden.checked ? 'hidden notes will play' : 'hidden notes are silent');
  tutStatus.textContent = parts.join(' · ') + '. Click a falling note to hide it.';
  tutShowAll.disabled = !(hiddenNotes || hiddenTracks);
}

function renderTrackList() {
  tutTracksEl.textContent = '';
  if (!song) return;
  song.tracks.forEach((track) => {
    const row = document.createElement('label');
    row.className = 'tut-track';
    const box = document.createElement('input');
    box.type = 'checkbox';
    box.checked = track.visible;
    box.addEventListener('change', () => { track.visible = box.checked; soundRulesChanged(); });
    const swatch = document.createElement('span');
    swatch.className = 'swatch';
    swatch.style.background = track.color;
    const name = document.createElement('span');
    name.className = 'name';
    name.textContent = track.name;
    name.title = track.name;
    const count = document.createElement('span');
    count.className = 'count';
    count.textContent = track.count;
    row.append(box, swatch, name, count);
    tutTracksEl.append(row);
  });
}

// ---------- Controls ----------

tutFile.addEventListener('change', async () => {
  const file = tutFile.files[0];
  if (!file) return;
  if (tutPlaying) pauseTut();
  try {
    song = parseMidiFile(await file.arrayBuffer());
  } catch (err) {
    song = null;
    tutStatus.textContent = `Could not read ${file.name}: ${err.message}`;
    tutPlayBtn.disabled = true;
    tutSeek.disabled = true;
    renderTrackList();
    drawTut();
    return;
  }
  tutPos = 0;
  tutLayout = null;
  tutSeek.max = song.duration;
  tutSeek.value = 0;
  tutSeek.disabled = false;
  tutPlayBtn.disabled = false;
  renderTrackList();
  updateTutStatus();
  drawTut();
});

tutPlayBtn.addEventListener('click', () => { if (tutPlaying) pauseTut(); else playTut(); });
tutPlayHidden.addEventListener('change', soundRulesChanged);
tutGhosts.addEventListener('change', drawTut);
tutZoom.addEventListener('change', drawTut);
tutSpeed.addEventListener('change', () => { if (song && tutPlaying) resumeTutFrom(currentPos()); });

tutSeek.addEventListener('input', () => {
  tutSeeking = true;
  tutPos = Number(tutSeek.value);
  if (tutPlaying) resumeTutFrom(tutPos);
  drawTut();
});
tutSeek.addEventListener('change', () => { tutSeeking = false; });

document.addEventListener('keydown', (e) => {
  if (tutorialView.hidden || e.metaKey || e.ctrlKey || e.altKey) return;
  if (['INPUT', 'SELECT'].includes(e.target.tagName)) return;
  if (e.key.toLowerCase() === 'f') { e.preventDefault(); toggleTutFullscreen(); return; }
  if (e.key !== ' ' || !song || e.target.tagName === 'BUTTON') return; // a focused button handles space itself
  e.preventDefault();
  tutPlayBtn.click();
});

function toggleTutFullscreen() {
  if (document.fullscreenElement) { document.exitFullscreen(); return; }
  if (!tutorialView.requestFullscreen) { tutStatus.textContent = 'This browser does not support full screen.'; return; }
  tutorialView.requestFullscreen().catch((err) => { tutStatus.textContent = `Full screen was blocked: ${err.message}`; });
}
tutFullscreen.addEventListener('click', toggleTutFullscreen);
document.addEventListener('fullscreenchange', () => {
  tutFullscreen.textContent = document.fullscreenElement ? 'Exit full screen' : 'Full screen';
  drawTut();
});

window.addEventListener('resize', () => { if (!tutorialView.hidden) drawTut(); });

// ---------- Tabs ----------

function showTab(name) {
  const tutorial = name === 'tutorial';
  if (tutorial) stopPlayback(); else if (tutPlaying) pauseTut();
  recordView.hidden = tutorial;
  tutorialView.hidden = !tutorial;
  tabRecord.classList.toggle('active', !tutorial);
  tabTutorial.classList.toggle('active', tutorial);
  tabRecord.setAttribute('aria-selected', String(!tutorial));
  tabTutorial.setAttribute('aria-selected', String(tutorial));
  if (tutorial) drawTut();
}

tabRecord.addEventListener('click', () => showTab('record'));
tabTutorial.addEventListener('click', () => showTab('tutorial'));
