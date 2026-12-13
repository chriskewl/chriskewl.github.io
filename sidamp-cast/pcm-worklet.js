/*
 * SIDAmp on TV: plays the phone's uncompressed sound (16-bit stereo, already turned into floats by the
 * page) with a short buffer. Starts after a quarter second of sound, keeps about 0.4 s in hand, and if it
 * ever holds more than 1.2 s (the phone jumped, or Wi-Fi delivered a burst) it drops the oldest sound.
 * "played" counts every frame that went by, dropped ones included, so it stays the stream's clock.
 */
class PcmPlayer extends AudioWorkletProcessor {
  constructor() {
    super();
    this.chunks = [];
    this.off = 0;          // position in chunks[0] (in samples: L,R interleaved)
    this.queued = 0;       // frames waiting
    this.played = 0;       // frames gone by (the stream clock)
    this.started = false;
    this.startAt = sampleRate * 0.25;
    this.target = sampleRate * 0.4;
    this.max = sampleRate * 1.2;
    this.tick = 0;
    this.port.onmessage = (e) => {
      const d = e.data;
      if (d.type === 'data') {
        this.chunks.push(d.samples);
        this.queued += d.samples.length / 2;
      } else if (d.type === 'flush') {
        this.drop(Math.max(0, this.queued - sampleRate * 0.05));
      }
    };
  }

  drop(frames) {
    while (frames > 0 && this.chunks.length) {
      const c = this.chunks[0];
      const avail = (c.length - this.off) / 2;
      if (avail <= frames) {
        frames -= avail; this.queued -= avail; this.played += avail;
        this.chunks.shift(); this.off = 0;
      } else {
        this.off += frames * 2; this.queued -= frames; this.played += frames;
        frames = 0;
      }
    }
  }

  process(inputs, outputs) {
    const out = outputs[0];
    const L = out[0], R = out[1] || out[0];
    const n = L.length;
    if (!this.started) {
      if (this.queued >= this.startAt) this.started = true;
      else { L.fill(0); R.fill(0); this.report(); return true; }
    }
    if (this.queued > this.max) this.drop(this.queued - this.target);
    let i = 0;
    while (i < n && this.chunks.length) {
      const c = this.chunks[0];
      while (i < n && this.off < c.length) {
        L[i] = c[this.off]; R[i] = c[this.off + 1];
        this.off += 2; i++;
      }
      if (this.off >= c.length) { this.chunks.shift(); this.off = 0; }
    }
    this.queued -= i; this.played += i;
    if (i < n) {
      for (let k = i; k < n; k++) { L[k] = 0; R[k] = 0; }
      // Ran dry (Wi-Fi hiccup): wait for a little sound before going on.
      this.started = false;
      this.startAt = sampleRate * 0.15;
    }
    this.report();
    return true;
  }

  report() {
    if (++this.tick % 20 === 0) this.port.postMessage({ played: this.played, queued: this.queued });
  }
}

registerProcessor('pcm-player', PcmPlayer);
