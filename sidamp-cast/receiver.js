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
    case 'stream':   // start (or restart) the sound: {url}
      startStream(msg.url);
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
      if (playing) { if (audio.paused && audio.src) audio.play().catch(() => {}); }
      else audio.pause();
      break;
    case 'flush':    // a jump on the phone: hurry through what's buffered to reach the live edge
      pending = [];
      flushing = true;
      break;
    case 'stop':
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

/** Seconds behind the newest sound we hold, while feeding the player ourselves. */
const FED_TARGET = 0.9;
/** More behind than this: skip ahead to FED_TARGET (a local skip, nothing is asked of the phone). */
const FED_MAX = 2.2;

let feeder = null;       // the current Media Source feed, or null when the player fetches by itself
let flushing = false;
audio.preservesPitch = true;

function startStream(url) {
  pending = [];
  stopFeeder();
  streamStart = 0;
  if (window.MediaSource && MediaSource.isTypeSupported('audio/aac') && window.fetch) {
    feeder = feedStream(url);
  } else {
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

  function pump() {
    if (!sb || sb.updating || !queue.length || stopped) return;
    const total = queue.reduce((n, c) => n + c.length, 0);
    const chunk = new Uint8Array(total);
    let o = 0;
    for (const c of queue) { chunk.set(c, o); o += c.length; }
    queue = [];
    try { sb.appendBuffer(chunk); } catch (e) { /* buffer full: trimming below makes room */ }
  }

  ms.addEventListener('sourceopen', () => {
    try {
      sb = ms.addSourceBuffer('audio/aac');
      sb.mode = 'sequence';
    } catch (e) { fallback(); return; }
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
    }).catch(() => { if (!stopped) fallback(); });
  });

  function fallback() {
    // The page may not fetch from the phone here: let the player fetch by itself.
    stop();
    feeder = null;
    playByAddress(url);
  }

  function stop() {
    stopped = true;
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
function streamSeconds() { return Math.max(0, audio.currentTime - streamStart); }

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
  else if (lag > TARGET_LAG + 3 || (flushing && lag > TARGET_LAG + 0.6)) rate = FAST_CATCH_UP_RATE;
  else if (lag > TARGET_LAG + CATCH_UP_START) rate = CATCH_UP_RATE;
  if (audio.playbackRate !== rate) audio.playbackRate = rate;
}, 250);

// The player can stall on a hiccup: nudge it back to playing.
audio.addEventListener('stalled', () => { if (playing) audio.play().catch(() => {}); });
audio.addEventListener('waiting', () => { if (playing) setTimeout(() => audio.play().catch(() => {}), 300); });

// ---- Screen --------------------------------------------------------------------------------------

function showSong(s) {
  song = s;
  $('wait').classList.add('hidden');
  $('stage').classList.remove('hidden');
  $('title').textContent = s.title || '';
  $('artist').textContent = s.artist || '';
  $('credit').textContent = s.credit || '';
  $('credit').style.display = s.credit ? 'block' : 'none';
  if (s.art) {
    $('cover').src = s.art;
    $('bg').style.backgroundImage = 'url("' + s.art + '")';
  } else {
    $('cover').removeAttribute('src');
    $('bg').style.backgroundImage = 'none';
  }
  lengthMs = s.lengthMs || 0;
  positionMs = 0;
  posAt = performance.now();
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
    $('fill').style.width = lengthMs ? (100 * shown / lengthMs).toFixed(2) + '%' : '0';
  }
  requestAnimationFrame(frame);
}
requestAnimationFrame(frame);
