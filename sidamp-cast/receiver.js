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
/** How far behind the live edge we play, in seconds: enough to ride out Wi-Fi hiccups. */
const TARGET_LAG = 0.6;
/** If we fall further behind than this, jump forward to TARGET_LAG. */
const MAX_LAG = 1.6;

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
    case 'flush':    // a jump on the phone: skip what's buffered and play from the live edge
      pending = [];
      jumpToLive();
      break;
    case 'stop':
      audio.pause();
      audio.removeAttribute('src');
      audio.load();
      if (context) context.stop();
      break;
  }
}

// ---- Sound ---------------------------------------------------------------------------------------

function startStream(url) {
  pending = [];
  audio.src = url;
  streamStart = 0;
  audio.play().catch(() => {});
}

/** Seconds of the stream played so far (the phone counts the same way). */
function streamSeconds() { return Math.max(0, audio.currentTime - streamStart); }

function liveEdge() {
  const b = audio.buffered;
  return b.length ? b.end(b.length - 1) : 0;
}

function jumpToLive() {
  const edge = liveEdge();
  if (edge > TARGET_LAG) audio.currentTime = edge - TARGET_LAG;
}

// Stay near the live edge: a progressive stream otherwise drifts behind by many seconds.
setInterval(() => {
  if (audio.paused || !audio.src) return;
  const lag = liveEdge() - audio.currentTime;
  if (lag > MAX_LAG) jumpToLive();
}, 500);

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
