// OGG → MP3 in the browser: decode with Web Audio, encode with lamejs in a worker,
// copy the Vorbis/Opus tags into an ID3v2.3 tag, optionally zip everything up.
// Nothing leaves the device.
"use strict";

const $ = (s) => document.querySelector(s);
const MP3_RATES = [8000, 11025, 12000, 16000, 22050, 24000, 32000, 44100, 48000];

const state = { items: [], queue: [], busy: false, nextId: 1 };
const worker = new Worker("encoder-worker.js");
const pending = new Map();

worker.onmessage = ({ data }) => {
  const p = pending.get(data.id);
  if (!p) return;
  if (data.progress != null) return p.onProgress(data.progress);
  pending.delete(data.id);
  data.error ? p.reject(new Error(data.error)) : p.resolve(data.mp3);
};

function encode(id, channels, sampleRate, kbps, onProgress) {
  return new Promise((resolve, reject) => {
    pending.set(id, { resolve, reject, onProgress });
    worker.postMessage({ id, channels, sampleRate, kbps }, channels.map((c) => c.buffer));
  });
}

/* ---------- Ogg container: identification + comment headers ---------- */

function readOggHeaders(bytes) {
  // Collect the first two packets (identification, comments). Comments can span pages.
  const packets = [];
  let current = [];
  let pos = 0;
  while (pos + 27 <= bytes.length && packets.length < 2) {
    if (bytes[pos] !== 0x4f || bytes[pos + 1] !== 0x67 || bytes[pos + 2] !== 0x67 || bytes[pos + 3] !== 0x53) {
      throw new Error("not an Ogg file");
    }
    const nSeg = bytes[pos + 26];
    const segTable = bytes.subarray(pos + 27, pos + 27 + nSeg);
    let dataPos = pos + 27 + nSeg;
    for (let i = 0; i < nSeg && packets.length < 2; i++) {
      const len = segTable[i];
      current.push(bytes.subarray(dataPos, dataPos + len));
      dataPos += len;
      if (len < 255) {
        packets.push(concat(current));
        current = [];
      }
    }
    pos = pos + 27 + nSeg + segTable.reduce((a, b) => a + b, 0);
  }
  if (packets.length < 2) throw new Error("incomplete Ogg headers");
  return packets;
}

function concat(chunks) {
  const out = new Uint8Array(chunks.reduce((n, c) => n + c.length, 0));
  let o = 0;
  for (const c of chunks) { out.set(c, o); o += c.length; }
  return out;
}

const ascii = (b, start, len) => String.fromCharCode(...b.subarray(start, start + len));

function parseOgg(bytes) {
  const [ident, comment] = readOggHeaders(bytes);
  let codec, sampleRate, channels, tagStart;
  if (ident[0] === 1 && ascii(ident, 1, 6) === "vorbis") {
    codec = "Vorbis";
    channels = ident[11];
    sampleRate = new DataView(ident.buffer, ident.byteOffset).getUint32(12, true);
    tagStart = ascii(comment, 0, 7) === "\x03vorbis" ? 7 : -1;
  } else if (ascii(ident, 0, 8) === "OpusHead") {
    codec = "Opus";
    channels = ident[9];
    sampleRate = 48000; // Opus always decodes at 48 kHz
    tagStart = ascii(comment, 0, 8) === "OpusTags" ? 8 : -1;
  } else {
    throw new Error("unsupported codec (only Vorbis and Opus)");
  }
  return { codec, sampleRate, channels, tags: tagStart < 0 ? {} : parseComments(comment, tagStart) };
}

function parseComments(b, p) {
  const dv = new DataView(b.buffer, b.byteOffset, b.byteLength);
  const dec = new TextDecoder();
  const vendorLen = dv.getUint32(p, true);
  p += 4 + vendorLen;
  const count = dv.getUint32(p, true);
  p += 4;
  const tags = {};
  for (let i = 0; i < count && p + 4 <= b.length; i++) {
    const len = dv.getUint32(p, true);
    p += 4;
    const s = dec.decode(b.subarray(p, p + len));
    p += len;
    const eq = s.indexOf("=");
    if (eq > 0) {
      const key = s.slice(0, eq).toUpperCase();
      if (key !== "METADATA_BLOCK_PICTURE" && !(key in tags)) tags[key] = s.slice(eq + 1);
    }
  }
  return {
    title: tags.TITLE, artist: tags.ARTIST, album: tags.ALBUM,
    track: tags.TRACKNUMBER, year: (tags.DATE || "").slice(0, 4) || undefined, genre: tags.GENRE,
    albumArtist: tags.ALBUMARTIST,
  };
}

/* ---------- Tags from the folder structure (Artist/Album/01 - Title.ogg) ---------- */

function tagsFromPath(path) {
  const parts = path.split("/").filter(Boolean);
  const file = parts[parts.length - 1].replace(/\.[^.]+$/, "");
  const m = file.match(/^(\d{1,3})\s*[-._ ]\s*(.+)$/);
  const out = { title: m ? m[2] : file, track: m ? String(Number(m[1])) : undefined };
  if (parts.length >= 3) {
    out.artist = parts[parts.length - 3];
    out.album = parts[parts.length - 2];
  }
  return out;
}

/* ---------- ID3v2.3 writer ---------- */

function id3Frame(id, text) {
  // Encoding 1 = UTF-16 with BOM.
  const body = new Uint8Array(3 + text.length * 2);
  body[0] = 1; body[1] = 0xff; body[2] = 0xfe;
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i);
    body[3 + i * 2] = c & 0xff;
    body[4 + i * 2] = c >> 8;
  }
  const f = new Uint8Array(10 + body.length);
  for (let i = 0; i < 4; i++) f[i] = id.charCodeAt(i);
  new DataView(f.buffer).setUint32(4, body.length);
  f.set(body, 10);
  return f;
}

function id3Tag(t) {
  const map = [["TIT2", t.title], ["TPE1", t.artist], ["TALB", t.album], ["TPE2", t.albumArtist],
    ["TRCK", t.track], ["TYER", t.year], ["TCON", t.genre]];
  const frames = map.filter(([, v]) => v).map(([k, v]) => id3Frame(k, String(v)));
  if (!frames.length) return new Uint8Array(0);
  const body = concat(frames);
  const h = new Uint8Array(10);
  h.set([0x49, 0x44, 0x33, 3, 0, 0]);
  const n = body.length; // synchsafe size
  h[6] = (n >> 21) & 0x7f; h[7] = (n >> 14) & 0x7f; h[8] = (n >> 7) & 0x7f; h[9] = n & 0x7f;
  return concat([h, body]);
}

/* ---------- Zip (store only, UTF-8 names) ---------- */

const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();

function crc32(bytes) {
  let c = 0xffffffff;
  for (let i = 0; i < bytes.length; i++) c = CRC_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function dosDateTime(d = new Date()) {
  const time = (d.getHours() << 11) | (d.getMinutes() << 5) | (d.getSeconds() >> 1);
  const date = ((d.getFullYear() - 1980) << 9) | ((d.getMonth() + 1) << 5) | d.getDate();
  return [time, date];
}

async function makeZip(entries) {
  const enc = new TextEncoder();
  const [dosTime, dosDate] = dosDateTime();
  const parts = [];
  const central = [];
  let offset = 0;
  for (const { name, blob } of entries) {
    const data = new Uint8Array(await blob.arrayBuffer());
    const nameBytes = enc.encode(name);
    const crc = crc32(data);
    const local = new DataView(new ArrayBuffer(30));
    local.setUint32(0, 0x04034b50, true);
    local.setUint16(4, 20, true);
    local.setUint16(6, 0x0800, true); // UTF-8 names
    local.setUint16(10, dosTime, true);
    local.setUint16(12, dosDate, true);
    local.setUint32(14, crc, true);
    local.setUint32(18, data.length, true);
    local.setUint32(22, data.length, true);
    local.setUint16(26, nameBytes.length, true);
    parts.push(local.buffer, nameBytes, data);

    const cd = new DataView(new ArrayBuffer(46));
    cd.setUint32(0, 0x02014b50, true);
    cd.setUint16(4, 20, true);
    cd.setUint16(6, 20, true);
    cd.setUint16(8, 0x0800, true);
    cd.setUint16(12, dosTime, true);
    cd.setUint16(14, dosDate, true);
    cd.setUint32(16, crc, true);
    cd.setUint32(20, data.length, true);
    cd.setUint32(24, data.length, true);
    cd.setUint16(28, nameBytes.length, true);
    cd.setUint32(42, offset, true);
    central.push(cd.buffer, nameBytes);
    offset += 30 + nameBytes.length + data.length;
  }
  const cdSize = central.reduce((n, p) => n + p.byteLength, 0);
  const end = new DataView(new ArrayBuffer(22));
  end.setUint32(0, 0x06054b50, true);
  end.setUint16(8, entries.length, true);
  end.setUint16(10, entries.length, true);
  end.setUint32(12, cdSize, true);
  end.setUint32(16, offset, true);
  return new Blob([...parts, ...central, end.buffer], { type: "application/zip" });
}

/* ---------- Conversion ---------- */

async function decode(arrayBuffer, sampleRate) {
  const ctx = new OfflineAudioContext(1, 1, sampleRate);
  const audio = await ctx.decodeAudioData(arrayBuffer);
  // MP3 holds at most two channels: keep L/R, mix down mono-compatible otherwise.
  const chans = [];
  for (let c = 0; c < Math.min(2, audio.numberOfChannels); c++) {
    chans.push(new Float32Array(audio.getChannelData(c)));
  }
  return chans;
}

async function convert(item) {
  setState(item, "Reading…");
  const buf = await item.file.arrayBuffer();
  const info = parseOgg(new Uint8Array(buf));
  const fromPath = $("#useFolders").checked ? tagsFromPath(item.path) : {};
  item.tags = { ...fromPath, ...Object.fromEntries(Object.entries(info.tags).filter(([, v]) => v)) };
  if (!item.tags.title) item.tags.title = tagsFromPath(item.path).title;
  renderTags(item, info.codec);

  const rate = MP3_RATES.includes(info.sampleRate) ? info.sampleRate : 44100;
  setState(item, "Decoding…");
  let channels;
  try {
    channels = await decode(buf, rate);
  } catch {
    throw new Error(`This browser can't decode Ogg ${info.codec}. Try Firefox or Chrome.`);
  }

  setState(item, "Encoding…", 0);
  const kbps = Number($("#bitrate").value);
  const mp3 = await encode(item.id, channels, rate, kbps, (p) => setState(item, "Encoding…", p));
  item.blob = new Blob([id3Tag(item.tags), ...mp3], { type: "audio/mpeg" });
  item.outName = item.path.replace(/\.(ogg|oga|opus)$/i, "") + ".mp3";
  item.url = URL.createObjectURL(item.blob);
  setDone(item);
}

async function runQueue() {
  if (state.busy) return;
  state.busy = true;
  while (state.queue.length) {
    const item = state.queue.shift();
    if (item.removed) continue;
    try {
      await convert(item);
    } catch (e) {
      item.error = e.message;
      setState(item, e.message);
      item.el.classList.add("error");
    }
    updateSummary();
  }
  state.busy = false;
  updateSummary();
}

/* ---------- UI ---------- */

function el(tag, cls, text) {
  const n = document.createElement(tag);
  if (cls) n.className = cls;
  if (text != null) n.textContent = text;
  return n;
}

function addFiles(list) {
  const oggs = list.filter(({ file }) => /\.(ogg|oga|opus)$/i.test(file.name));
  for (const { file, path } of oggs) {
    const item = { id: state.nextId++, file, path: path || file.name };
    item.el = el("li", "file");
    item.el.append(el("span", "file-name", item.path), el("span", "file-tags", ""), el("span", "file-state", "Waiting…"));
    $("#list").append(item.el);
    state.items.push(item);
    state.queue.push(item);
  }
  if (list.length && !oggs.length) alert("No .ogg, .oga or .opus files found.");
  updateSummary();
  runQueue();
}

function renderTags(item, codec) {
  const t = item.tags;
  const bits = [t.artist, t.album, t.track && `#${t.track}`, t.title].filter(Boolean);
  item.el.querySelector(".file-tags").textContent = `${codec} · ${bits.join(" · ")}`;
}

function setState(item, text, progress) {
  const s = item.el.querySelector(".file-state");
  s.textContent = text;
  let bar = item.el.querySelector("progress");
  if (progress != null) {
    if (!bar) { bar = el("progress"); bar.max = 100; item.el.append(bar); }
    bar.value = progress;
  } else if (bar) bar.remove();
}

function setDone(item) {
  item.el.querySelector("progress")?.remove();
  const s = item.el.querySelector(".file-state");
  s.textContent = "";
  const a = el("a", null, `MP3 · ${(item.blob.size / 1048576).toFixed(1)} MB`);
  a.href = item.url;
  a.download = item.outName.split("/").pop();
  s.append(a);
}

function updateSummary() {
  const done = state.items.filter((i) => i.blob).length;
  const failed = state.items.filter((i) => i.error).length;
  const total = state.items.length;
  $("#summary").hidden = total === 0;
  $("#summaryText").textContent = `${done} of ${total} converted` + (failed ? ` · ${failed} failed` : "");
  $("#zipBtn").disabled = state.busy || done === 0;
}

// Folder drops: walk the directory entries to keep relative paths.
async function entriesToFiles(entry, prefix = "") {
  if (entry.isFile) {
    const file = await new Promise((res, rej) => entry.file(res, rej));
    return [{ file, path: prefix + file.name }];
  }
  const reader = entry.createReader();
  const out = [];
  for (;;) {
    const batch = await new Promise((res, rej) => reader.readEntries(res, rej));
    if (!batch.length) break;
    for (const e of batch) out.push(...(await entriesToFiles(e, prefix + entry.name + "/")));
  }
  return out;
}

const drop = $("#drop");
["dragenter", "dragover"].forEach((t) => drop.addEventListener(t, (e) => {
  e.preventDefault();
  drop.classList.add("over");
}));
["dragleave", "drop"].forEach((t) => drop.addEventListener(t, () => drop.classList.remove("over")));
drop.addEventListener("drop", async (e) => {
  e.preventDefault();
  const entries = [...e.dataTransfer.items].map((i) => i.webkitGetAsEntry && i.webkitGetAsEntry()).filter(Boolean);
  if (entries.length) {
    const files = (await Promise.all(entries.map((en) => entriesToFiles(en)))).flat();
    addFiles(files);
  } else {
    addFiles([...e.dataTransfer.files].map((file) => ({ file })));
  }
});
drop.addEventListener("keydown", (e) => {
  if (e.key === "Enter" || e.key === " ") { e.preventDefault(); $("#fileInput").click(); }
});
$("#folderBtn").addEventListener("click", (e) => {
  e.preventDefault();
  e.stopPropagation();
  $("#folderInput").click();
});
$("#fileInput").addEventListener("change", (e) => {
  addFiles([...e.target.files].map((file) => ({ file })));
  e.target.value = "";
});
$("#folderInput").addEventListener("change", (e) => {
  addFiles([...e.target.files].map((file) => ({ file, path: file.webkitRelativePath })));
  e.target.value = "";
});
$("#zipBtn").addEventListener("click", async () => {
  const btn = $("#zipBtn");
  btn.disabled = true;
  btn.textContent = "Packing…";
  const zip = await makeZip(state.items.filter((i) => i.blob).map((i) => ({ name: i.outName, blob: i.blob })));
  const a = el("a");
  a.href = URL.createObjectURL(zip);
  a.download = "mp3s.zip";
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 60000);
  btn.textContent = "Download all (.zip)";
  updateSummary();
});
$("#clearBtn").addEventListener("click", () => {
  for (const i of state.items) {
    i.removed = true;
    if (i.url) URL.revokeObjectURL(i.url);
  }
  state.items = [];
  state.queue = [];
  $("#list").replaceChildren();
  updateSummary();
});
