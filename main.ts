// png-squeeze entry: a lossless PNG re-encoder for 1280x720 RGBA screenshots.
//
// For every instance it decodes the stored PNG, then screens several exact
// writings of the same pixels and keeps the smallest:
//   - colour type: a palette (at most 256 colours, transparent entries first)
//     when the image holds few colours; grey / grey+alpha when every pixel is
//     grey; RGB / RGBA otherwise; a single fully-transparent value can be
//     keyed by tRNS instead of carrying an alpha channel.
//   - row filters: one fixed filter for every row, or each row its own by the
//     minimum-signed-sum heuristic, the fewest-distinct-pairs heuristic, or
//     brute force (each of the five filters compressed after the 32 KiB
//     written before it, the smallest kept).
// The winner is re-weighed at level 9 under several zlib settings (plus the
// level-6 stream already weighed), since no one setting wins on every image.
// Everything is deterministic:
// no clock, no randomness, no environment reads, so two runs write the same
// bytes. Node's built-ins only; nothing is installed or read from outside
// the repository at run time.

import { inflateSync, deflateSync, constants } from 'node:zlib';
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

// ---------------------------------------------------------------- CRC32 ----

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32(bytes, start = 0, end = bytes.length) {
  let c = 0xffffffff;
  for (let i = start; i < end; i++) c = CRC_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

// ------------------------------------------------------------ PNG decode ----

const CHANNELS = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 };

function readU32be(bytes, at) {
  return ((bytes[at] << 24) | (bytes[at + 1] << 16) | (bytes[at + 2] << 8) | bytes[at + 3]) >>> 0;
}

function paethPredictor(a, b, c) {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  if (pa <= pb && pa <= pc) return a;
  return pb <= pc ? b : c;
}

/** Decode a bit-depth-8, non-interlaced PNG to RGBA. */
function decodePng(bytes) {
  if (bytes.length < 8 || bytes[0] !== 137 || bytes[1] !== 80 || bytes[2] !== 78 || bytes[3] !== 71) {
    throw new Error('not a PNG');
  }
  let width = 0;
  let height = 0;
  let colourType = -1;
  let bitDepth = 0;
  let interlace = 0;
  let plte = null;
  let trns = null;
  const idat = [];
  let at = 8;
  while (at + 8 <= bytes.length) {
    const len = readU32be(bytes, at);
    const type = String.fromCharCode(bytes[at + 4], bytes[at + 5], bytes[at + 6], bytes[at + 7]);
    const data = bytes.subarray(at + 8, at + 8 + len);
    if (type === 'IHDR') {
      width = readU32be(data, 0);
      height = readU32be(data, 4);
      bitDepth = data[8];
      colourType = data[9];
      interlace = data[12];
    } else if (type === 'PLTE') {
      plte = data;
    } else if (type === 'tRNS') {
      trns = data;
    } else if (type === 'IDAT') {
      idat.push(data);
    } else if (type === 'IEND') {
      break;
    }
    at += 12 + len;
  }
  if (bitDepth !== 8 || interlace !== 0 || !(colourType in CHANNELS)) {
    throw new Error(`unsupported PNG: bitDepth ${bitDepth}, colourType ${colourType}, interlace ${interlace}`);
  }
  const total = idat.reduce((a, b) => a + b.length, 0);
  const stream = new Uint8Array(total);
  let off = 0;
  for (const chunk of idat) {
    stream.set(chunk, off);
    off += chunk.length;
  }
  const raw = inflateSync(stream);
  const bpp = CHANNELS[colourType];
  const stride = width * bpp;
  const rgba = new Uint8Array(width * height * 4);
  const prev = new Uint8Array(stride);
  for (let y = 0; y < height; y++) {
    const rowAt = y * (stride + 1);
    const filter = raw[rowAt];
    const row = raw.subarray(rowAt + 1, rowAt + 1 + stride);
    const cur = new Uint8Array(stride);
    for (let i = 0; i < stride; i++) {
      const a = i >= bpp ? cur[i - bpp] : 0;
      const b = prev[i];
      const c = i >= bpp ? prev[i - bpp] : 0;
      let v = row[i];
      if (filter === 1) v = (v + a) & 0xff;
      else if (filter === 2) v = (v + b) & 0xff;
      else if (filter === 3) v = (v + ((a + b) >> 1)) & 0xff;
      else if (filter === 4) v = (v + paethPredictor(a, b, c)) & 0xff;
      cur[i] = v;
    }
    prev.set(cur);
    const dst = y * width * 4;
    if (colourType === 6) {
      rgba.set(cur, dst);
    } else if (colourType === 2) {
      for (let x = 0, s = 0, d = dst; x < width; x++, s += 3, d += 4) {
        rgba[d] = cur[s];
        rgba[d + 1] = cur[s + 1];
        rgba[d + 2] = cur[s + 2];
        rgba[d + 3] = 255;
      }
    } else if (colourType === 0) {
      for (let x = 0, d = dst; x < width; x++, d += 4) {
        rgba[d] = cur[x];
        rgba[d + 1] = cur[x];
        rgba[d + 2] = cur[x];
        rgba[d + 3] = 255;
      }
    } else if (colourType === 4) {
      for (let x = 0, s = 0, d = dst; x < width; x++, s += 2, d += 4) {
        rgba[d] = cur[s];
        rgba[d + 1] = cur[s];
        rgba[d + 2] = cur[s];
        rgba[d + 3] = cur[s + 1];
      }
    } else {
      // Palette: PLTE holds RGB triples, tRNS (when present) their alphas.
      for (let x = 0, d = dst; x < width; x++, d += 4) {
        const idx = cur[x] * 3;
        rgba[d] = plte[idx];
        rgba[d + 1] = plte[idx + 1];
        rgba[d + 2] = plte[idx + 2];
        rgba[d + 3] = trns && cur[x] < trns.length ? trns[cur[x]] : 255;
      }
    }
  }
  return { width, height, rgba };
}

// ------------------------------------------------------------ PNG filters ----

/** Write `cur` filtered by `type` against `prev` (null on the first row) into `out`. */
function filterRow(type, cur, prev, bpp, out) {
  const n = cur.length;
  if (type === 0) {
    out.set(cur);
    return;
  }
  for (let i = 0; i < n; i++) {
    const a = i >= bpp ? cur[i - bpp] : 0;
    const b = prev ? prev[i] : 0;
    const c = prev && i >= bpp ? prev[i - bpp] : 0;
    let p = 0;
    if (type === 1) p = a;
    else if (type === 2) p = b;
    else if (type === 3) p = (a + b) >> 1;
    else p = paethPredictor(a, b, c);
    out[i] = (cur[i] - p) & 0xff;
  }
}

/** Sum of the absolute values of a filtered row's bytes read as signed. */
function signedSum(row) {
  let s = 0;
  for (let i = 0; i < row.length; i++) {
    const v = row[i];
    s += v < 128 ? v : 256 - v;
  }
  return s;
}

/** How many distinct neighbouring byte pairs a filtered row holds. */
function pairsOf(row, seen, stamp) {
  let n = 0;
  for (let i = 1; i < row.length; i++) {
    const pair = (row[i - 1] << 8) | row[i];
    if (seen[pair] !== stamp) {
      seen[pair] = stamp;
      n++;
    }
  }
  return n;
}

// -------------------------------------------------------------- analysis ----

/** Whether every pixel is opaque, whether every pixel is grey, and the colours when at most 256. */
function analyse(rgba) {
  const n = rgba.length >>> 2;
  let opaque = true;
  let grey = true;
  const counts = new Map();
  let many = false;
  for (let i = 0, d = 0; i < n; i++, d += 4) {
    if (rgba[d + 3] !== 255) opaque = false;
    if (rgba[d] !== rgba[d + 1] || rgba[d] !== rgba[d + 2]) grey = false;
    if (!many) {
      const key = ((rgba[d] << 24) | (rgba[d + 1] << 16) | (rgba[d + 2] << 8) | rgba[d + 3]) >>> 0;
      const k = counts.get(key);
      if (k === undefined) {
        if (counts.size === 256) many = true;
        else counts.set(key, 1);
      } else {
        counts.set(key, k + 1);
      }
    }
  }
  const colours = many
    ? null
    : [...counts.entries()].map(([key, count]) => ({
        rgba: [(key >>> 24) & 0xff, (key >>> 16) & 0xff, (key >>> 8) & 0xff, key & 0xff],
        word: key,
        count,
      }));
  return { opaque, grey, colours };
}

/**
 * The one fully transparent value (grey or RGB) the image may key by tRNS
 * instead of an alpha channel: every pixel opaque or that exact value at
 * alpha 0, and no opaque pixel of the same value. Null when there is none.
 */
function transparentKey(rgba, grey) {
  let key = -1;
  for (let d = 0; d < rgba.length; d += 4) {
    const a = rgba[d + 3];
    if (a === 255) continue;
    if (a !== 0) return null;
    const v = grey ? rgba[d] : (rgba[d] << 16) | (rgba[d + 1] << 8) | rgba[d + 2];
    if (key === -1) key = v;
    else if (key !== v) return null;
  }
  if (key === -1) return null;
  for (let d = 0; d < rgba.length; d += 4) {
    if (rgba[d + 3] !== 255) continue;
    const v = grey ? rgba[d] : (rgba[d] << 16) | (rgba[d + 1] << 8) | rgba[d + 2];
    if (v === key) return null;
  }
  return key;
}

/** The image's samples in colour type `ct` (0, 2, 4 or 6) from its RGBA. */
function samplesOf(rgba, ct) {
  const n = rgba.length >>> 2;
  if (ct === 6) return rgba;
  const ch = ct === 0 ? 1 : ct === 4 ? 2 : 3;
  const out = new Uint8Array(n * ch);
  for (let i = 0, d = 0, s = 0; i < n; i++, d += 4, s += ch) {
    if (ct === 0) {
      out[s] = rgba[d];
    } else if (ct === 4) {
      out[s] = rgba[d];
      out[s + 1] = rgba[d + 3];
    } else {
      out[s] = rgba[d];
      out[s + 1] = rgba[d + 1];
      out[s + 2] = rgba[d + 2];
    }
  }
  return out;
}

/** A palette's entries in the order a trial writes them: transparent ones first, then by `order`. */
function paletteOrder(colours, order) {
  const lum = (c) => 299 * c.rgba[0] + 587 * c.rgba[1] + 114 * c.rgba[2];
  return [...colours].sort((x, y) => {
    const ta = x.rgba[3] === 255 ? 1 : 0;
    const tb = y.rgba[3] === 255 ? 1 : 0;
    if (ta !== tb) return ta - tb;
    if (ta === 0 && x.rgba[3] !== y.rgba[3]) return x.rgba[3] - y.rgba[3];
    if (order === 'luminance') return lum(x) - lum(y) || x.word - y.word;
    return y.count - x.count || x.word - y.word;
  });
}

/** The palette form: { plte, trns, indices }. */
function paletteForm(rgba, colours, order) {
  const entries = paletteOrder(colours, order);
  const index = new Map(entries.map((c, i) => [c.word, i]));
  const plte = new Uint8Array(entries.length * 3);
  let transparent = 0;
  entries.forEach((c, i) => {
    plte[i * 3] = c.rgba[0];
    plte[i * 3 + 1] = c.rgba[1];
    plte[i * 3 + 2] = c.rgba[2];
    if (c.rgba[3] !== 255) transparent = i + 1;
  });
  const trns = transparent === 0 ? null : Uint8Array.from(entries.slice(0, transparent), (c) => c.rgba[3]);
  const n = rgba.length >>> 2;
  const indices = new Uint8Array(n);
  for (let i = 0, d = 0; i < n; i++, d += 4) {
    const key = ((rgba[d] << 24) | (rgba[d + 1] << 16) | (rgba[d + 2] << 8) | rgba[d + 3]) >>> 0;
    indices[i] = index.get(key);
  }
  return { plte, trns, indices };
}

// ------------------------------------------------------------- filtering ----

const BRUTE_CONTEXT = 32768;
const BRUTE_LEVEL = 4;

/**
 * The raw data of an image of `samples` (height rows of width x bpp samples),
 * each row behind its filter byte, by `choice`: a filter type (0 to 4) for
 * every row, or 'minsum', 'pairs' or 'brute' (per-row choice, the lower type
 * on a tie). Written into `raw` when given.
 */
function filtered(samples, width, height, bpp, choice, raw) {
  const stride = width * bpp;
  if (!raw) raw = new Uint8Array(height * (stride + 1));
  const trial = [];
  for (let t = 0; t < 5; t++) {
    const row = new Uint8Array(stride + 1);
    row[0] = t;
    trial.push(row);
  }
  const seen = new Uint32Array(65536);
  let stamp = 0;
  for (let y = 0; y < height; y++) {
    const cur = samples.subarray(y * stride, (y + 1) * stride);
    const prev = y === 0 ? null : samples.subarray((y - 1) * stride, y * stride);
    const at = y * (stride + 1);
    if (typeof choice === 'number') {
      raw[at] = choice;
      filterRow(choice, cur, prev, bpp, raw.subarray(at + 1, at + 1 + stride));
      continue;
    }
    const before = raw.subarray(Math.max(0, at - BRUTE_CONTEXT), at);
    let type = 0;
    let best = Infinity;
    for (let t = 0; t < 5; t++) {
      filterRow(t, cur, prev, bpp, trial[t].subarray(1));
      let cost;
      if (choice === 'minsum') {
        cost = signedSum(trial[t].subarray(1));
      } else if (choice === 'pairs') {
        cost = pairsOf(trial[t].subarray(1), seen, ++stamp);
      } else {
        cost = deflateSync(trial[t], before.length === 0
          ? { level: BRUTE_LEVEL, memLevel: 9 }
          : { level: BRUTE_LEVEL, memLevel: 9, dictionary: before }).length;
      }
      if (cost < best) {
        best = cost;
        type = t;
      }
    }
    raw.set(trial[type], at);
  }
  return raw;
}

// -------------------------------------------------------------- screening ----

const SCREEN = Object.freeze({ level: 6, memLevel: 8, strategy: constants.Z_DEFAULT_STRATEGY });
/** The level-9 settings the final write tries: zlib's levels are not monotonic, and memLevel 8 often beats 9. */
const FINAL_OPTS = Object.freeze([
  Object.freeze({ level: 9, memLevel: 8, strategy: constants.Z_DEFAULT_STRATEGY }),
  Object.freeze({ level: 9, memLevel: 9, strategy: constants.Z_DEFAULT_STRATEGY }),
  Object.freeze({ level: 9, memLevel: 9, strategy: constants.Z_FILTERED }),
]);

/** The filter choices each form is screened with. */
const FILTERS = Object.freeze({
  palette: Object.freeze([0]),
  paletteByLuminance: Object.freeze([0, 'minsum', 'brute']),
  channels: Object.freeze([0, 1, 2, 3, 4, 'minsum', 'pairs', 'brute']),
});

/** The forms an image can be written in exactly: each { colourType, bpp, samples, plte, trns, filters }. */
function formsOf(rgba) {
  const { opaque, grey, colours } = analyse(rgba);
  const forms = [];
  if (colours !== null) {
    for (const [order, filters] of [
      ['count', FILTERS.palette],
      ['luminance', FILTERS.paletteByLuminance],
    ]) {
      const p = paletteForm(rgba, colours, order);
      forms.push({ colourType: 3, bpp: 1, samples: p.indices, plte: p.plte, trns: p.trns, filters });
    }
    if (!grey) return forms;
  }
  const key = opaque ? null : transparentKey(rgba, grey);
  let ct;
  let trns = null;
  if (grey) {
    ct = opaque || key !== null ? 0 : 4;
    if (key !== null) trns = Uint8Array.of(0, key);
  } else {
    ct = opaque || key !== null ? 2 : 6;
    if (key !== null) trns = Uint8Array.of(0, key >>> 16, 0, (key >>> 8) & 0xff, 0, key & 0xff);
  }
  const bpp = { 0: 1, 2: 3, 4: 2, 6: 4 }[ct];
  forms.push({ colourType: ct, bpp, samples: samplesOf(rgba, ct), plte: null, trns, filters: FILTERS.channels });
  return forms;
}

/** The bytes a form's PLTE and tRNS chunks take in its file. */
function chunkBytes(form) {
  return (form.plte === null ? 0 : 12 + form.plte.length) + (form.trns === null ? 0 : 12 + form.trns.length);
}

/**
 * The screen's winner for an image: every form and filter choice is weighed
 * by zlib at level 6, then the three smallest are re-weighed at level 9
 * (three settings each, plus the level-6 stream already weighed, since no
 * one setting wins on every image) with their PLTE and tRNS chunks, and the
 * smallest of those wins. First on a tie.
 */
function screen(rgba, width, height) {
  const candidates = [];
  let spare = null;
  for (const form of formsOf(rgba)) {
    const size = height * (width * form.bpp + 1);
    const chunks = chunkBytes(form);
    for (const choice of form.filters) {
      const data = filtered(form.samples, width, height, form.bpp, choice,
        spare !== null && spare.length === size ? spare : new Uint8Array(size));
      spare = null;
      const zlib = deflateSync(data, SCREEN);
      const bytes = zlib.length + chunks;
      candidates.push({ form, choice, data, zlib, bytes });
      if (candidates.length > 3) {
        candidates.sort((x, y) => x.bytes - y.bytes);
        const dropped = candidates.pop();
        spare = dropped.data;
      }
    }
  }
  candidates.sort((x, y) => x.bytes - y.bytes);
  let best = null;
  for (const cand of candidates) {
    const chunks = chunkBytes(cand.form);
    // Finalists: the level-6 stream weighed in screening, and each level-9 setting.
    const streams = [cand.zlib];
    for (const opts of FINAL_OPTS) streams.push(deflateSync(cand.data, opts));
    for (const stream of streams) {
      const bytes = stream.length + chunks;
      if (best === null || bytes < best.bytes) {
        best = {
          form: cand.form,
          choice: cand.choice,
          data: cand.data,
          zlib: new Uint8Array(stream.buffer, stream.byteOffset, stream.length),
          bytes,
        };
      }
    }
  }
  return best;
}

// ----------------------------------------------------------- PNG assembly ----

function ihdrOf(width, height, colourType) {
  const ihdr = new Uint8Array(13);
  ihdr[0] = (width >>> 24) & 0xff;
  ihdr[1] = (width >>> 16) & 0xff;
  ihdr[2] = (width >>> 8) & 0xff;
  ihdr[3] = width & 0xff;
  ihdr[4] = (height >>> 24) & 0xff;
  ihdr[5] = (height >>> 16) & 0xff;
  ihdr[6] = (height >>> 8) & 0xff;
  ihdr[7] = height & 0xff;
  ihdr[8] = 8; // bit depth
  ihdr[9] = colourType;
  ihdr[10] = 0; // compression
  ihdr[11] = 0; // filter
  ihdr[12] = 0; // interlace
  return ihdr;
}

function pngOf(chunks) {
  const parts = [Uint8Array.of(137, 80, 78, 71, 13, 10, 26, 10)];
  for (const [type, data] of chunks) {
    const head = new Uint8Array(8);
    head[0] = (data.length >>> 24) & 0xff;
    head[1] = (data.length >>> 16) & 0xff;
    head[2] = (data.length >>> 8) & 0xff;
    head[3] = data.length & 0xff;
    head[4] = type.charCodeAt(0);
    head[5] = type.charCodeAt(1);
    head[6] = type.charCodeAt(2);
    head[7] = type.charCodeAt(3);
    const tail = new Uint8Array(4);
    // CRC covers the type bytes followed by the data.
    const crcInput = new Uint8Array(4 + data.length);
    crcInput.set(head.subarray(4, 8), 0);
    crcInput.set(data, 4);
    const c = crc32(crcInput);
    tail[0] = (c >>> 24) & 0xff;
    tail[1] = (c >>> 16) & 0xff;
    tail[2] = (c >>> 8) & 0xff;
    tail[3] = c & 0xff;
    parts.push(head, data, tail);
  }
  const total = parts.reduce((s, p) => s + p.length, 0);
  const out = new Uint8Array(total);
  let off = 0;
  for (const p of parts) {
    out.set(p, off);
    off += p.length;
  }
  return out;
}

/** The PNG of an image of `form` whose IDAT holds the zlib stream `idat`. */
function pngOfForm(width, height, form, idat) {
  const chunks = [['IHDR', ihdrOf(width, height, form.colourType)]];
  if (form.plte !== null) chunks.push(['PLTE', form.plte]);
  if (form.trns !== null) chunks.push(['tRNS', form.trns]);
  chunks.push(['IDAT', idat]);
  chunks.push(['IEND', new Uint8Array(0)]);
  return pngOf(chunks);
}

// ------------------------------------------------------------------- main ----

const I = process.env.MAKEFUN_INPUT_DIR ?? '/input';
const O = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';

for (const id of readdirSync(I).sort()) {
  const image = decodePng(new Uint8Array(readFileSync(join(I, id, 'image.png'))));
  const winner = screen(image.rgba, image.width, image.height);
  mkdirSync(join(O, id), { recursive: true });
  writeFileSync(join(O, id, 'image.png'), pngOfForm(image.width, image.height, winner.form, winner.zlib));
}
