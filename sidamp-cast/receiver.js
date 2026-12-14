/*
 * SIDAmp on TV: the page a Chromecast loads when SIDAmp casts to it.
 *
 * The phone plays the SID and streams the sound (live AAC) from its own small web server on the
 * same Wi-Fi. This page plays that stream with a short buffer (it keeps itself close to the live
 * edge, so pause, skip and seek reach the TV in about a second) and shows the song.
 *
 * Messages arrive on the namespace below as JSON (see README.md for the full list).
 */
'use strict';

const NS = 'urn:x-cast:org.sidamp.cast';
/** How far behind the live edge we like to play, in seconds: enough to ride out Wi-Fi hiccups. */
const TARGET_LAG = 1.5;
/*
 * We never seek in the live stream (a seek makes the player ask the phone for a byte range, and a live
 * stream can't give one: the sound stops). Instead we play a little fast, pitch kept, until caught up.
 */
const CATCH_UP_RATE = 1.03;
const FAST_CATCH_UP_RATE = 1.15;
/** Catch up only when this far past the target (and stop a little past it), so the buffer never runs dry. */
const CATCH_UP_START = 1.0;
const CATCH_UP_STOP = 0.3;

const $ = (id) => document.getElementById(id);
const audio = $('audio');

let song = null;           // the song on screen
let pending = [];          // songs waiting for the stream to reach their first note
let streamStart = 0;       // audio.currentTime that matches stream second 0
let playing = false;
let positionMs = 0, lengthMs = 0, posAt = 0, speed = 1;

// ---- Cast receiver ---------------------------------------------------------------------------

const inCast = typeof cast !== 'undefined' && cast.framework;
let context = null;
if (inCast) {
  context = cast.framework.CastReceiverContext.getInstance();
  context.addCustomMessageListener(NS, (event) => {
    let msg = event.data;
    if (typeof msg === 'string') { try { msg = JSON.parse(msg); } catch (e) { return; } }
    handle(msg, event.senderId);
  });
  const options = new cast.framework.CastReceiverOptions();
  options.disableIdleTimeout = true;   // music with no Google media session must not time out
  options.skipPlayersLoad = true;      // we play the stream ourselves
  options.maxInactivity = 3600;
  context.start(options);
} else {
  $('waitText').textContent = 'This page runs on a Chromecast. Cast from SIDAmp on your phone.';
}

function reply(type, extra, senderId) {
  if (!context) return;
  const body = Object.assign({ type }, extra || {});
  try { context.sendCustomMessage(NS, senderId, body); } catch (e) { /* phone gone */ }
}

// ---- Messages from the phone -------------------------------------------------------------------

function handle(msg, senderId) {
  switch (msg.type) {
    case 'stream':   // start (or restart) the sound: {url, pcm, rate}
      if (msg.pcm) startPcm(msg.pcm, msg.rate || 48000, msg.url);
      else startStream(msg.url);
      reply('streaming', {}, senderId);
      break;
    case 'song':     // {title, artist, credit, art, lengthMs, lyrics, at}: at = stream second of its first note
      if (msg.at === undefined || msg.at === null || streamSeconds() >= msg.at) showSong(msg);
      else pending.push(Object.assign({ kind: 'song' }, msg));
      break;
    case 'lyric':    // {index, at}: the sung line (the song's FLG count) from that stream second on
      // A line stamped far ahead of our sound clock means the clocks disagree (the stream restarted, or
      // the AAC fallback counts differently): show it now rather than wait for a moment that never comes.
      if (msg.at === undefined || msg.at === null || streamSeconds() >= msg.at || msg.at - streamSeconds() > 4) setLyric(msg.index);
      else pending.push({ kind: 'lyric', index: msg.index, at: msg.at });
      break;
    case 'volume':   // {level 0..1}: the page turns its own sound up or down
      volume = Math.max(0, Math.min(1, +msg.level || 0));
      if (pcm && pcm.gain) pcm.gain.gain.value = volume;
      audio.volume = volume;
      break;
    case 'state':    // {playing, positionMs, speed}
      playing = !!msg.playing;
      if (typeof msg.positionMs === 'number') { positionMs = msg.positionMs; posAt = performance.now(); }
      if (typeof msg.speed === 'number') speed = msg.speed;
      $('paused').style.display = playing ? 'none' : 'block';
      if (pcm) { if (playing) pcm.ctx.resume(); else pcm.ctx.suspend(); break; }
      if (playing) { if (audio.paused && audio.src) audio.play().catch(() => {}); }
      else audio.pause();
      break;
    case 'screen':   // {screen: album|picture|card|screensaver, size: 1|2}
      screen = msg.screen || 'album';
      saverSize = msg.size === 2 ? 2 : 1;
      if (msg.lyricFont) lyricOpts = { font: msg.lyricFont, color: msg.lyricColor || 'white', style: msg.lyricStyle || 'highlight' };
      if (song) render();
      break;
    case 'flush':    // a jump on the phone: hurry through what's buffered to reach the live edge
      pending = [];
      flushing = true;
      if (pcm) pcm.node.port.postMessage({ type: 'flush' });
      break;
    case 'stop':
      stopPcm();
      stopFeeder();
      audio.pause();
      audio.removeAttribute('src');
      audio.load();
      if (context) context.stop();
      break;
  }
}

// ---- Sound ---------------------------------------------------------------------------------------
//
// Best way: fetch the stream ourselves and feed it to the player (Media Source). Then we decide when
// playback starts (after about half a second of sound) and can skip ahead within what we hold, so a jump
// on the phone reaches the TV in about a second. If the TV won't let the page fetch from the phone, fall
// back to handing the address to the player, which works but waits for its own big cushion first.

const DIRECT = new URLSearchParams(location.search).get('direct') === '1';

/** Seconds behind the newest sound we hold, while feeding the player ourselves. */
const FED_TARGET = 0.9;
/** More behind than this: skip ahead to FED_TARGET (a local skip, nothing is asked of the phone). */
const FED_MAX = 2.2;

let feeder = null;       // the current Media Source feed, or null when the player fetches by itself
let mode = '';           // 'feed' or 'address', shown in the status line
let lastNote = '';

/** A small status line in the corner, for testing only: shown when the page is opened with ?debug=1. */
const DEBUG = new URLSearchParams(location.search).get('debug') === '1';
function status(note) { if (note) lastNote = note; }
setInterval(() => {
  const el = document.getElementById('status');
  if (!el || !DEBUG) return;
  if (pcm) {
    el.textContent = 'pcm · ' + (pcm.queued / pcm.rate).toFixed(2) + ' s held · ' + pcm.ctx.state +
      ' · ly ' + (song && song.lyrics ? song.lyrics.lines.length + '/' + lyricIndex : (song && song.lyricsUrl ? 'loading' : '-')) +
      ' · ' + window.innerWidth + 'x' + window.innerHeight + ' · dpr ' + (window.devicePixelRatio || 1).toFixed(2) + ' · art ' + Math.round(parseFloat($('cover').style.width) || 0) +
      (lastNote ? ' · ' + lastNote : '');
    return;
  }
  if (!audio.src) return;
  const lag = Math.max(0, liveEdge() - audio.currentTime);
  el.textContent = (mode === 'feed' ? 'direct' : 'player') + ' · ' + lag.toFixed(1) + ' s behind' +
    (audio.paused ? ' · paused' : '') + (lastNote ? ' · ' + lastNote : '');
}, 500);
let flushing = false;
audio.preservesPitch = true;

function startStream(url) {
  pending = [];
  stopFeeder();
  streamStart = 0;
  // Feeding the sound ourselves (Media Source) plays silently on some Chromecasts (seen 2026-12-13), so the
  // player fetches by itself unless the page is opened with ?direct=1 for testing.
  if (DIRECT && window.MediaSource && MediaSource.isTypeSupported('audio/aac') && window.fetch) {
    mode = 'feed';
    feeder = feedStream(url);
  } else {
    mode = 'address';
    playByAddress(url);
  }
}

function stopFeeder() {
  if (feeder) { feeder.stop(); feeder = null; }
}

function playByAddress(url) {
  audio.src = url;
  audio.play().catch(() => {});
}

function feedStream(url) {
  const ms = new MediaSource();
  const abort = new AbortController();
  let sb = null, queue = [], stopped = false, started = false;
  audio.src = URL.createObjectURL(ms);

  let carry = new Uint8Array(0);   // bytes of a frame not yet complete

  /** Joins what arrived and cuts it at the last whole ADTS frame (the player wants whole frames). */
  function wholeFrames() {
    const total = carry.length + queue.reduce((n, c) => n + c.length, 0);
    const buf = new Uint8Array(total);
    buf.set(carry, 0);
    let o = carry.length;
    for (const c of queue) { buf.set(c, o); o += c.length; }
    queue = [];
    let i = 0;
    // Find the first frame start (0xFFF sync word).
    while (i + 1 < buf.length && !(buf[i] === 0xFF && (buf[i + 1] & 0xF0) === 0xF0)) i++;
    const start = i;
    let end = start;
    while (i + 7 <= buf.length && buf[i] === 0xFF && (buf[i + 1] & 0xF0) === 0xF0) {
      const len = ((buf[i + 3] & 0x03) << 11) | (buf[i + 4] << 3) | (buf[i + 5] >> 5);
      if (len < 7 || i + len > buf.length) break;
      i += len;
      end = i;
    }
    carry = buf.slice(end);
    return end > start ? buf.subarray(start, end) : null;
  }

  function pump() {
    if (!sb || sb.updating || stopped) return;
    if (!queue.length) return;
    const frames = wholeFrames();
    if (!frames) return;
    try { sb.appendBuffer(frames); } catch (e) { status('append failed: ' + e.name); }
  }

  ms.addEventListener('sourceopen', () => {
    try {
      sb = ms.addSourceBuffer('audio/aac');
      sb.mode = 'sequence';
    } catch (e) { fallback(); return; }
    sb.addEventListener('error', () => { status('player refused the sound'); fallback(); });
    sb.addEventListener('updateend', () => {
      if (!started && liveEdge() >= 0.5) {
        started = true;
        audio.currentTime = Math.max(0, liveEdge() - FED_TARGET);
        audio.play().catch(() => {});
      }
      pump();
    });
    fetch(url, { signal: abort.signal, cache: 'no-store' }).then((res) => {
      if (!res.ok || !res.body) throw new Error('no stream');
      const reader = res.body.getReader();
      const read = () => reader.read().then(({ value, done }) => {
        if (done || stopped) return;
        queue.push(value);
        pump();
        read();
      });
      return read();
    }).catch((e) => { status('fetch failed: ' + (e && e.message)); if (!stopped) fallback(); });
  });
  ms.addEventListener('sourceclose', () => { if (!stopped) fallback(); });

  // Watchdog: no sound within 3 seconds of a running stream means this way doesn't work here.
  const watchdog = setTimeout(() => { if (!started && !stopped) { status('no sound after 3 s'); fallback(); } }, 3000);

  function fallback() {
    // The page may not fetch from the phone here: let the player fetch by itself.
    if (stopped) return;
    stop();
    mode = 'address';
    feeder = null;
    playByAddress(url);
  }

  function stop() {
    stopped = true;
    clearTimeout(watchdog);
    abort.abort();
    try { if (ms.readyState === 'open') ms.endOfStream(); } catch (e) { /* closing anyway */ }
  }

  // Keep the held sound short: drop what's long played.
  const trim = setInterval(() => {
    if (stopped) { clearInterval(trim); return; }
    if (sb && !sb.updating && audio.currentTime > 30) {
      try { sb.remove(0, audio.currentTime - 20); } catch (e) { /* try again later */ }
    }
  }, 10000);

  return { stop };
}

/** Seconds of the stream played so far (the phone counts the same way). */
function streamSeconds() {
  if (pcm) return pcm.played / pcm.rate;
  return Math.max(0, audio.currentTime - streamStart);
}

function liveEdge() {
  const b = audio.buffered;
  return b.length ? b.end(b.length - 1) : 0;
}

// Stay near the newest sound.
setInterval(() => {
  if (audio.paused || !audio.src) return;
  const lag = liveEdge() - audio.currentTime;
  if (feeder) {
    // We hold the sound ourselves: skipping ahead is instant and safe.
    if (lag > FED_MAX || (flushing && lag > FED_TARGET + 0.3)) audio.currentTime = liveEdge() - FED_TARGET;
    flushing = false;
    if (audio.playbackRate !== 1) audio.playbackRate = 1;
    return;
  }
  // The player fetches by itself: never seek (it would ask the phone for a range); play a bit faster instead.
  let rate = audio.playbackRate;
  if (lag < TARGET_LAG + CATCH_UP_STOP) { rate = 1; flushing = false; }
  else if (lag > TARGET_LAG + CATCH_UP_START) rate = CATCH_UP_RATE; // 3%: not heard, closes 10 s in ~5 min
  if (audio.playbackRate !== rate) audio.playbackRate = rate;
}, 250);

// The player can stall on a hiccup: nudge it back to playing.
audio.addEventListener('stalled', () => { if (playing) audio.play().catch(() => {}); });
audio.addEventListener('waiting', () => { if (playing) setTimeout(() => audio.play().catch(() => {}), 300); });

// ---- Uncompressed sound through Web Audio (lowest delay) ---------------------------------------
//
// The phone also offers its sound uncompressed (16-bit little-endian stereo). We fetch it and play it
// with an AudioWorklet that keeps about 0.4 s in hand, so taps on the phone reach the TV in about half a
// second. If it doesn't start within 3 seconds, the AAC stream in the audio player takes over.

let pcm = null;   // {ctx, node, abort, rate, played, queued}

function stopPcm() {
  if (!pcm) return;
  try { pcm.abort.abort(); } catch (e) { /* already gone */ }
  try { pcm.ctx.close(); } catch (e) { /* already closed */ }
  pcm = null;
}

async function startPcm(url, rate, aacUrl) {
  pending = [];
  stopPcm();
  stopFeeder();
  audio.pause();
  audio.removeAttribute('src');
  mode = 'pcm';
  const fallback = (why) => {
    if (!pcm || pcm.gaveUp) return;
    pcm.gaveUp = true;
    status(why);
    stopPcm();
    startStream(aacUrl);
  };
  try {
    const ctx = new AudioContext({ sampleRate: rate, latencyHint: 'interactive' });
    await ctx.audioWorklet.addModule('pcm-worklet.js?t=' + Date.now());
    const node = new AudioWorkletNode(ctx, 'pcm-player', { outputChannelCount: [2] });
    const gain = ctx.createGain();
    gain.gain.value = volume;
    node.connect(gain);
    gain.connect(ctx.destination);
    const abort = new AbortController();
    pcm = { ctx, node, gain, abort, rate, played: 0, queued: 0, gaveUp: false };
    node.port.onmessage = (e) => { if (pcm) { pcm.played = e.data.played; pcm.queued = e.data.queued; } };
    ctx.resume().catch(() => {});
    // Give up on this way only if the phone has been playing for 3 seconds and no sound came through
    // (casting while paused sends nothing, and that's fine).
    const dog = setInterval(() => {
      if (!pcm || pcm.abort !== abort) { clearInterval(dog); return; }
      if (pcm.played > 0 && pcm.ctx.state === 'running') { clearInterval(dog); return; }
      if (playing) pcm.playingFor = (pcm.playingFor || 0) + 500; else pcm.playingFor = 0;
      if (pcm.playingFor >= 3000) {
        clearInterval(dog);
        fallback('pcm: ' + (pcm.ctx.state !== 'running' ? pcm.ctx.state : 'no sound') + ' after 3 s of playing');
      }
    }, 500);
    const res = await fetch(url, { signal: abort.signal, cache: 'no-store' });
    if (!res.ok || !res.body) throw new Error('no stream');
    const reader = res.body.getReader();
    let carry = new Uint8Array(0);   // 0-3 bytes of a stereo frame left over between reads
    for (;;) {
      const { value, done } = await reader.read();
      if (done || !pcm || pcm.abort !== abort) break;
      const bytes = new Uint8Array(carry.length + value.length);
      bytes.set(carry, 0);
      bytes.set(value, carry.length);
      const usable = bytes.length - (bytes.length % 4);   // whole stereo frames only
      post(bytes.subarray(0, usable));
      carry = bytes.slice(usable);
    }
  } catch (e) {
    fallback('pcm failed: ' + (e && e.message));
  }

  function post(b) {
    if (!pcm || b.length < 4) return;
    const n = b.length >> 1;
    const f = new Float32Array(n);
    const dv = new DataView(b.buffer, b.byteOffset, b.length);
    for (let i = 0; i < n; i++) f[i] = dv.getInt16(i * 2, true) / 32768;
    pcm.node.port.postMessage({ type: 'data', samples: f }, [f.buffer]);
  }
}

// ---- Screen --------------------------------------------------------------------------------------

// ---- Screens ---------------------------------------------------------------------------------------

/**
 * Draws a C64 image at a whole-number scale (in real screen pixels), so every C64 pixel is the same size.
 * Scaling by, say, 2.9 makes some pixel rows one line taller than others, which shows as seams in text.
 * [div] says how much the phone already enlarged the image: the 600 x 600 cover is 200 x 200 x 3, and the
 * title card comes at 4 times the C64 size; the whole picture comes at its C64 size (div 1).
 */
function fitWhole(img, boxW, boxH, div) {
  const apply = () => {
    const d = div || 1;
    const w = img.naturalWidth / d, h = img.naturalHeight / d;
    if (!w || !h) return;
    // Whole TV pixels per C64 pixel. The Chromecast lays the page out smaller than the TV (1021 x 574 on a
    // 1080p TV, about 1.88 TV pixels per page pixel), so the scale is counted in TV pixels, not page pixels.
    const k = tvScale();
    let s = Math.floor(Math.min(boxW * k / w, boxH * k / h));
    if (needsEven() && s >= 2 && s % 2) s -= 1;
    if (s < 1) s = Math.min(boxW * k / w, boxH * k / h);
    img.style.width = (w * s / k) + 'px';
    img.style.height = (h * s / k) + 'px';
    if (img.id === 'bigPic') drawLyrics();   // the picture's lyric rows follow its size
  };
  if (img.complete && img.naturalWidth) apply(); else img.addEventListener('load', apply, { once: true });
}

/**
 * Drawing pixels per page pixel: what the Chromecast reports (devicePixelRatio). Found on Chris's Chromecast:
 * at 1021 x 574 (x1.33) whole scales, odd ones too, look clean; at 961 x 540 (x1.33 = exactly 720 tall) it draws at
 * 720p and stretches 1.5x for the TV, and then only even scales land on whole TV lines.
 */
function tvScale() { return window.devicePixelRatio || 1; }
function needsEven() { return Math.abs(window.innerHeight * tvScale() - 720) < 8; }

/** Puts C64-font text and the sprite bolt on whole TV pixels. */
function sizeC64Things() {
  const k = tvScale();
  document.querySelectorAll('.c64').forEach(el => { el.style.fontSize = (8 * 6 / k) + 'px'; }); // 6 TV px a C64 pixel
  document.querySelectorAll('svg[viewBox="0 0 40 40"]').forEach(el => {
    const px = 40 * 4 / k; el.setAttribute('width', px); el.setAttribute('height', px); // 4 TV px a viewBox unit
  });
}
window.addEventListener('load', sizeC64Things);
window.addEventListener('resize', sizeC64Things);
setTimeout(sizeC64Things, 0);

/** Tries an image again (the phone may be busy for a moment), then gives up. */
function loadImg(img, url) {
  let tries = 0;
  img.onerror = () => {
    if (++tries > 4) { lastNote = 'image failed: ' + url.split('/').slice(-2).join('/'); return; }
    setTimeout(() => { img.src = url + (url.includes('?') ? '&' : '?') + 'r=' + tries; }, 700 * tries);
  };
  img.src = url;
}

function vw(n) { return window.innerWidth * n / 100; }
function vh(n) { return window.innerHeight * n / 100; }

let screen = 'album';
let saverSize = 1;
let saverTimer = null;

/** Shows the chosen screen for the current song (a screen the song can't fill falls back to Album and title). */
function render() {
  const s = song;
  let which = screen;
  if (which === 'piclyrics' && !(s.lyrics || s.lyricsUrl)) which = 'picture';
  // No picture: the words still show, under the title card (or large, without one).
  if (which === 'piclyrics' && !s.picture) which = s.card ? 'cardlyrics' : 'lyrics';
  const withWords = which === 'piclyrics';
  if (withWords) which = 'picture';
  if (which === 'picture' && !s.picture && !s.art) which = 'album';
  if ((which === 'card' || which === 'screensaver') && !s.card && !s.art) which = 'album';
  if (which === 'card' && !s.card) which = 'picture';
  // Lyric screens: without words, Title card and lyrics shows the title card; Big lyrics, the album screen.
  const hasWords = !!(s.lyrics || s.lyricsUrl);
  if (which === 'cardlyrics' && !hasWords) which = s.card ? 'card' : 'album';
  if (which === 'lyrics' && !hasWords) which = 'album';
  shownScreen = withWords ? 'piclyrics' : which;
  $('stage').classList.toggle('hidden', which !== 'album');
  $('picScreen').classList.toggle('hidden', which !== 'picture');
  $('cardScreen').classList.toggle('hidden', which !== 'card');
  $('saver').classList.toggle('hidden', which !== 'screensaver');
  $('lyrScreen').classList.toggle('hidden', which !== 'cardlyrics' && which !== 'lyrics');
  $('corner').classList.toggle('hidden', which === 'album' || which === 'screensaver');
  $('bg').style.display = which === 'screensaver' || which === 'card' || which === 'cardlyrics' ? 'none' : 'block';
  if (which === 'picture') {
    const big = $('bigPic');
    big.src = s.picture || s.art;
    big.classList.toggle('square', !s.picture);
    // With lyrics, two text rows go under the picture: leave room for them (16 of the picture's 200 rows).
    $('picScreen').classList.toggle('words', withWords);
    fitWhole(big, vw(92), (withWords ? vh(86) : vh(85)) * (withWords ? 200 / 216 : 1), s.picture ? 1 : 3);
  }
  if (which === 'card') { $('bigCard').src = s.card; fitWhole($('bigCard'), vw(92), vh(60), 4); }
  if (which === 'cardlyrics') {
    const c = $('lyrCard');
    c.classList.toggle('hidden', !s.card);
    if (s.card) { if (c.getAttribute('src') !== s.card) c.src = s.card; fitWhole(c, vw(92), vh(42), 4); }
  } else $('lyrCard').classList.add('hidden');
  if (which === 'screensaver') startSaver(); else stopSaver();
  drawLyrics();
}

// ---- Lyrics ----------------------------------------------------------------------------------------
//
// The phone sends the song's lines with the song, and the sung line (the song's FLG count: line n, from 1,
// while the count is n) stamped with its spot in the sound stream, so the words change when the TV plays
// that note. They follow the phone's lyric settings: font (C64 / Modern), colors (white / the C64's own),
// and the sung line (Highlight, Markers, Reverse, Larger).

const C64_COLORS = ['#000000', '#FFFFFF', '#813338', '#75CEC8', '#8E3C97', '#56AC4D', '#2E2C9B', '#EDF171',
  '#8E5029', '#553800', '#C46C71', '#4A4A4A', '#7B7B7B', '#A9FF9F', '#706DEB', '#B2B2B2'];
const YELLOW = '#EDF171', WHITE = '#EAECEF', GREY = '#B2B2B2';
let lyricIndex = 0;
let lyricOpts = { font: 'c64', color: 'white', style: 'highlight' };
let shownScreen = 'album';
let volume = 1;

function setLyric(i) {
  if (i === lyricIndex) return;
  lyricIndex = i;
  drawLyrics();
}

/** One lyric line as an element. state: 'past', 'now' or 'next'; px: the C64 font size in page pixels. */
function lyricLine(line, state, px, big, pxLarge) {
  const el = document.createElement('div');
  const c64 = lyricOpts.font !== 'modern';
  const st = lyricOpts.style;
  const now = state === 'now';
  const dim = state === 'past' && (st === 'highlight' || st === 'larger');
  el.className = 'ly ' + (c64 ? 'c64' : 'modern');
  const add = (text, color, bg) => {
    if (!text) return;
    const sp = document.createElement('span');
    sp.textContent = text;
    sp.style.color = color;
    if (bg) sp.style.background = bg;
    el.append(sp);
  };
  const textOf = (sp) => c64 ? sp[0] : sp[1];
  const plain = () => c64 ? (line.c || '').padEnd(40, ' ').slice(0, 40) : (line.t || '').trim() || ' ';
  const colored = (forceColor) => {
    if (lyricOpts.color !== 'c64' || forceColor) { add(plain(), forceColor || (dim ? GREY : WHITE)); return; }
    if (!line.s || !line.s.length) { add(c64 ? ' '.repeat(40) : ' ', WHITE); return; }
    for (const sp of line.s) {
      const col = C64_COLORS[(sp[2] | 0) & 15];
      // In the C64 font a reversed span already uses the reversed characters: only its color, as on the phone.
      if (sp[3] && !c64) add(textOf(sp), '#000000', col); else add(textOf(sp), col);
    }
  };
  if (now && st === 'highlight') add(plain(), YELLOW);
  else if (now && st === 'reverse' && !line.r) add(plain(), '#000000', YELLOW);
  else if (now && st === 'markers') {
    add(c64 ? '>' : '> ', YELLOW);
    if (c64) { const t = plain(); add(t.slice(1, 39), lyricOpts.color === 'c64' ? WHITE : WHITE); } else colored();
    add(c64 ? '<' : ' <', YELLOW);
    if (c64 && lyricOpts.color === 'c64') { el.textContent = ''; add('>', YELLOW); colorRange(el, line, 1, 39); add('<', YELLOW); }
  } else if (now && st === 'larger') {
    if (c64) { const t = plain().trim() || ' '; add(t, lyricOpts.color === 'c64' ? firstColor(line) : WHITE); el.style.whiteSpace = 'pre-wrap'; }
    else colored();
  } else colored();
  el.style.fontSize = (now && st === 'larger' ? (pxLarge || px) : px) + 'px';
  if (!c64 && now && (st === 'highlight' || st === 'larger')) el.style.fontWeight = '700';
  if (big) el.classList.add('big');
  return el;
}

function firstColor(line) {
  const sp = (line.s || []).find(s => (s[0] || '').trim());
  return sp ? C64_COLORS[(sp[2] | 0) & 15] : WHITE;
}

/** C64 text columns a..b of a line in its own colors (for Markers in C64 colors). */
function colorRange(el, line, a, b) {
  let col = 0;
  for (const sp of line.s || []) {
    const t = sp[0] || '';
    const from = Math.max(a, col), to = Math.min(b, col + t.length);
    if (to > from) {
      const s = document.createElement('span');
      s.textContent = t.slice(from - col, to - col);
      const c = C64_COLORS[(sp[2] | 0) & 15];
      s.style.color = c;   // C64 font: reversed characters are already reversed
      el.append(s);
    }
    col += t.length;
  }
  if (col < b) { const s = document.createElement('span'); s.textContent = ' '.repeat(b - Math.max(col, a)); el.append(s); }
}

/** C64 font size (page px) for a scale of n TV pixels per C64 pixel. */
function c64px(n) { return 8 * n / tvScale(); }

/** The longest line of a song's lyrics, in C64 columns, without the padding around it. */
function longestLine(lines) {
  let m = 1;
  for (const l of lines) {
    const t = (l.s && l.s.length ? l.s.map(sp => sp[0] || '').join('') : (l.c || '')).replace(/\s+$/, '').replace(/^\s+/, '');
    m = Math.max(m, t.length);
  }
  return Math.min(40, m);
}

function drawLyrics() {
  const box = $('lyrLines'), pic = $('picLyrics');
  box.textContent = '';
  pic.textContent = '';
  if (!song || !song.lyrics || !song.lyrics.lines) return;
  const lines = song.lyrics.lines;
  const cur = lyricIndex - 1;           // the sung line (index from 0), -1 before the first
  const c64 = lyricOpts.font !== 'modern';
  if (shownScreen === 'lyrics' || shownScreen === 'cardlyrics') {
    const big = shownScreen === 'lyrics';
    // C64 font: 40 columns on whole TV pixels, as wide as fits.
    // As large as the song's longest line allows (most lines are shorter than the full 40 columns).
    let n = Math.max(1, Math.floor(vw(big ? 96 : 92) * tvScale() / (8 * longestLine(lines))));
    if (needsEven() && n >= 2 && n % 2) n -= 1;
    const px = c64 ? c64px(n) : (big ? vw(3.6) : vw(2.4));
    // Larger: about 1.4 times, still on whole TV pixels for the C64 font.
    let nLarge = Math.max(n + 1, Math.round(n * 1.4));
    if (needsEven() && nLarge % 2) nLarge += 1;
    const pxLarge = c64 ? c64px(nLarge) : px * 1.35;
    const before = big ? 2 : 1, after = big ? 2 : 1;
    // Every row has a fixed height (the sung one room for two lines when Larger), so the block never
    // changes size and the title card above it stays put. Before the first word the sung row is empty.
    const whole = (v) => Math.round(v * tvScale()) / tvScale();   // whole TV pixels, so rows don't land between them
    const rowH = whole(px * 1.5);
    const nowH = lyricOpts.style === 'larger' ? whole(c64 ? pxLarge * 2.4 : pxLarge * 2.7) : rowH;
    for (let i = cur - before; i <= cur + after; i++) {
      const slot = document.createElement('div');
      slot.style.cssText = 'display:flex;align-items:center;justify-content:center;width:96vw;height:' +
        (i === cur ? nowH : rowH) + 'px';
      if (i >= 0 && i < lines.length) slot.append(lyricLine(lines[i], i < cur ? 'past' : i === cur ? 'now' : 'next', px, big, pxLarge));
      box.append(slot);
    }
    return;
  }
  if (shownScreen === 'piclyrics' && song.picture) {
    // Two text rows right under the picture, at the picture's own scale: the line before and the sung one.
    // (Blank before the first word, so the picture doesn't move when the words start.)
    const img = $('bigPic');
    const w = parseFloat(img.style.width) || img.offsetWidth;
    if (!w) return;
    const px = w / 40;                   // one C64 character cell, in page pixels
    for (const i of [cur - 1, cur]) {
      let e;
      if (i < 0 || i >= lines.length) {
        e = document.createElement('div'); e.className = 'ly c64'; e.textContent = ' ';
      } else {
        const keep = lyricOpts.font; lyricOpts.font = 'c64';
        e = lyricLine(lines[i], i === cur ? 'now' : 'past', px, false);
        lyricOpts.font = keep;
        if (lyricOpts.style === 'larger') e.style.fontSize = px + 'px'; // the picture's rows stay 8 px tall
      }
      e.style.fontSize = px + 'px'; e.style.height = px + 'px'; e.style.overflow = 'hidden';
      pic.append(e);
    }
  }
}

function startSaver() {
  const img = $('saverCard');
  const src = song.card || song.art;
  if (img.getAttribute('src') !== src) img.src = src;
  // Normal: 2x (half the screen wide); double: 4x (the whole width).
  if (song.card) fitWhole(img, saverSize === 2 ? vw(100) : vw(60), vh(90), 4);
  else fitWhole(img, saverSize === 2 ? vh(90) : vh(45), vh(90), 3);
  if (!saverTimer) {
    hop();
    saverTimer = setInterval(hop, 8000);
  } else {
    hop(); // the size may have changed (normal / double): move it to a spot where it fits
  }
}

function stopSaver() {
  if (saverTimer) { clearInterval(saverTimer); saverTimer = null; }
}

/** The title card jumps to a new random spot (fading out and in, so nothing stays lit in one place). */
function hop() {
  const img = $('saverCard');
  img.style.opacity = '0';
  setTimeout(() => {
    // The size fitWhole() gave it (even before the picture has loaded), so it always lands fully on screen.
    const w = Math.min(window.innerWidth, parseFloat(img.style.width) || img.offsetWidth || window.innerWidth * 0.5);
    const h = Math.min(window.innerHeight, parseFloat(img.style.height) || img.offsetHeight || w / 8);
    img.style.left = Math.round(Math.random() * Math.max(0, window.innerWidth - w)) + 'px';
    img.style.top = Math.round(Math.random() * Math.max(0, window.innerHeight - h)) + 'px';
    img.style.opacity = '1';
  }, 400);
}

// Lyric lines, fetched from the phone (by address; the same song keeps its address).
const lyricsCache = {};
function fetchLyrics(s) {
  const url = s.lyricsUrl;
  if (!url) return;
  if (lyricsCache[url]) { s.lyrics = lyricsCache[url]; return; }
  let tries = 0;
  const go = () => fetch(url, { cache: 'no-store' }).then(r => { if (!r.ok) throw new Error(r.status); return r.json(); })
    .then(j => {
      lyricsCache[url] = j;
      if (song && song.lyricsUrl === url) { song.lyrics = j; render(); }
    })
    .catch(e => { if (++tries < 4) setTimeout(go, 800 * tries); else status('lyrics failed: ' + e.message); });
  go();
}

function showSong(s) {
  fetchLyrics(s);
  // The phone repeats the song every few seconds: the same song again only refreshes its details.
  const same = song && song.title === s.title && song.artist === s.artist && song.lengthMs === s.lengthMs;
  // The phone resends the song every few seconds with new image addresses: for the same song keep the ones
  // already shown, or the background and pictures reload and flicker.
  if (same) for (const k of ['art', 'picture', 'card']) if (song[k] && s[k]) s[k] = song[k];
  if (same && song.lyrics && s.lyricsUrl === song.lyricsUrl) s.lyrics = song.lyrics;
  song = s;
  $('wait').classList.add('hidden');
  render();
  $('cTitle').textContent = s.title || '';
  $('cSub').textContent = s.artist || '';
  if (s.credit) {
    const span = document.createElement('span');
    span.textContent = s.credit;
    if (s.artist) $('cSub').append(' · ');
    $('cSub').append(span);
  }
  if (!$('cornerBolt').firstChild) {
    const bolt = document.querySelector('#wait svg');
    if (bolt) $('cornerBolt').append(bolt.cloneNode(true));
  }
  $('title').textContent = s.title || '';
  $('artist').textContent = s.artist || '';
  $('credit').textContent = s.credit || '';
  $('credit').style.display = s.credit ? 'block' : 'none';
  if (s.art) {
    if ($('cover').dataset.url !== s.art) { $('cover').dataset.url = s.art; loadImg($('cover'), s.art); }
    fitWhole($('cover'), vw(32), vh(60), 3);
    $('bg').style.backgroundImage = 'url("' + s.art + '")';
  } else {
    $('cover').removeAttribute('src'); delete $('cover').dataset.url;
    $('bg').style.backgroundImage = 'none';
  }
  lengthMs = s.lengthMs || 0;
  if (!same) { positionMs = 0; posAt = performance.now(); lyricIndex = 0; drawLyrics(); }
  $('dur').textContent = lengthMs ? fmt(lengthMs) : '';
}

function fmt(ms) {
  const t = Math.max(0, Math.floor(ms / 1000));
  return Math.floor(t / 60) + ':' + String(t % 60).padStart(2, '0');
}

function frame() {
  // A song that follows on its own shows up when its first note reaches the TV.
  // Lyric lines likewise change when the sound they were stamped with plays.
  // Anything stuck more than 4 s ahead of our clock (clocks disagree): take it now.
  if (pending.length && pending[0].at - streamSeconds() > 4) pending[0].at = streamSeconds();
  while (pending.length && streamSeconds() >= pending[0].at) {
    const m = pending.shift();
    if (m.kind === 'lyric') setLyric(m.index); else showSong(m);
  }
  if (song) {
    const now = playing ? positionMs + (performance.now() - posAt) * speed : positionMs;
    const shown = lengthMs ? Math.min(now, lengthMs) : now;
    $('pos').textContent = fmt(shown);
    $('cTime').textContent = fmt(shown) + (lengthMs ? ' / ' + fmt(lengthMs) : '');
    $('fill').style.width = lengthMs ? (100 * shown / lengthMs).toFixed(2) + '%' : '0';
  }
  requestAnimationFrame(frame);
}
requestAnimationFrame(frame);
