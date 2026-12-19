// Encodes decoded PCM to MP3 with lamejs, off the main thread.
// In:  { id, channels: Float32Array[] (1 or 2), sampleRate, kbps }
// Out: { id, progress } … then { id, mp3: Uint8Array[] } or { id, error }
importScripts("vendor/lame.min.js");

const BLOCK = 1152 * 20;

function toInt16(f32) {
  const out = new Int16Array(f32.length);
  for (let i = 0; i < f32.length; i++) {
    const s = Math.max(-1, Math.min(1, f32[i]));
    out[i] = s < 0 ? s * 0x8000 : s * 0x7fff;
  }
  return out;
}

self.onmessage = ({ data }) => {
  const { id, channels, sampleRate, kbps } = data;
  try {
    const left = toInt16(channels[0]);
    const right = channels.length > 1 ? toInt16(channels[1]) : null;
    const enc = new lamejs.Mp3Encoder(right ? 2 : 1, sampleRate, kbps);
    const parts = [];
    let lastReport = 0;
    for (let i = 0; i < left.length; i += BLOCK) {
      const l = left.subarray(i, i + BLOCK);
      const buf = right ? enc.encodeBuffer(l, right.subarray(i, i + BLOCK)) : enc.encodeBuffer(l);
      if (buf.length) parts.push(new Uint8Array(buf));
      const pct = Math.floor((i / left.length) * 100);
      if (pct >= lastReport + 2) {
        lastReport = pct;
        self.postMessage({ id, progress: pct });
      }
    }
    const end = enc.flush();
    if (end.length) parts.push(new Uint8Array(end));
    self.postMessage({ id, mp3: parts }, parts.map((p) => p.buffer));
  } catch (e) {
    self.postMessage({ id, error: String(e && e.message || e) });
  }
};
