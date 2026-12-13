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
    case 'song':     // {title, artist, credit, art, lengthMs, at}: at = stream second of its first note
      if (msg.at === undefined || msg.at === null || streamSeconds() >= msg.at) showSong(msg);
      else pending.push(msg);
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

/** A small status line in the corner (for testing; it says how the sound is playing). */
function status(note) { if (note) lastNote = note; }
setInterval(() => {
  const el = document.getElementById('status');
  if (!el) return;
  if (pcm) {
    el.textContent = 'pcm · ' + (pcm.queued / pcm.rate).toFixed(2) + ' s held · ' + pcm.ctx.state +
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
    node.connect(ctx.destination);
    const abort = new AbortController();
    pcm = { ctx, node, abort, rate, played: 0, queued: 0, gaveUp: false };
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
    if (s < 1) s = Math.min(boxW * k / w, boxH * k / h);
    img.style.width = (w * s / k) + 'px';
    img.style.height = (h * s / k) + 'px';
  };
  if (img.complete && img.naturalWidth) apply(); else img.addEventListener('load', apply, { once: true });
}

/** TV pixels per page pixel. */
function tvScale() {
  const dpr = window.devicePixelRatio || 1;
  if (dpr > 1.01) return dpr;
  // Some Chromecasts report 1 but still enlarge the page to fill the TV: assume a 1080p picture then.
  return window.innerHeight < 1000 ? 1080 / window.innerHeight : 1;
}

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
  if (which === 'picture' && !s.picture && !s.art) which = 'album';
  if ((which === 'card' || which === 'screensaver') && !s.card && !s.art) which = 'album';
  if (which === 'card' && !s.card) which = 'picture';
  $('stage').classList.toggle('hidden', which !== 'album');
  $('picScreen').classList.toggle('hidden', which !== 'picture');
  $('cardScreen').classList.toggle('hidden', which !== 'card');
  $('saver').classList.toggle('hidden', which !== 'screensaver');
  $('corner').classList.toggle('hidden', which === 'album' || which === 'screensaver');
  $('bg').style.display = which === 'screensaver' || which === 'card' ? 'none' : 'block';
  if (which === 'picture') {
    const big = $('bigPic');
    big.src = s.picture || s.art;
    big.classList.toggle('square', !s.picture);
    fitWhole(big, vw(92), vh(85), s.picture ? 1 : 3); // 3x a C64 picture (600 px tall) fits a 720p TV
  }
  if (which === 'card') { $('bigCard').src = s.card; fitWhole($('bigCard'), vw(92), vh(60), 4); }
  if (which === 'screensaver') startSaver(); else stopSaver();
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

function showSong(s) {
  // The phone repeats the song every few seconds: the same song again only refreshes its details.
  const same = song && song.title === s.title && song.artist === s.artist && song.lengthMs === s.lengthMs;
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
  if (!same) { positionMs = 0; posAt = performance.now(); }
  $('dur').textContent = lengthMs ? fmt(lengthMs) : '';
}

function fmt(ms) {
  const t = Math.max(0, Math.floor(ms / 1000));
  return Math.floor(t / 60) + ':' + String(t % 60).padStart(2, '0');
}

function frame() {
  // A song that follows on its own shows up when its first note reaches the TV.
  while (pending.length && streamSeconds() >= pending[0].at) showSong(pending.shift());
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
