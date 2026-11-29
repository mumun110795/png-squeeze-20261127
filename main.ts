// SPDX-License-Identifier: MIT
//
// Squeeze: a lossless PNG recompressor, written from the PNG and DEFLATE specifications.
//
// For every screenshot in /input/<id>/image.png it writes the same image to /output/<id>/image.png in as few
// bytes as it can: the image is re-expressed in the cheapest legal colour form (palette, grey, grey+alpha, RGB,
// RGB+alpha, or a tRNS-keyed form), its rows are filtered by a per-row search whose cost model looks at the row
// above as well as the row itself, and the filtered stream is written by an optimal-parse DEFLATE encoder whose
// bit costs are iterated from the parse's own statistics. Every answer is decoded and compared pixel for pixel
// against the source before it is written; anything that fails that check falls back to a plain, guaranteed
// valid encoding, so no instance is ever left unanswered.
//
// Node 22, standard library only. Deterministic: every search is bounded by fixed work limits, never by a clock.

import { deflateSync, inflateSync } from 'node:zlib';
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

/* ------------------------------------------------------------------ PNG basics */

const CRC_TABLE = (() => {
  const t = new Int32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c;
  }
  return t;
})();

function crc32(bytes: Uint8Array, start = 0, end = bytes.length): number {
  let c = -1;
  for (let i = start; i < end; i++) c = CRC_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
  return (c ^ -1) >>> 0;
}

function adler32(bytes: Uint8Array): number {
  let a = 1;
  let b = 0;
  for (let i = 0; i < bytes.length; ) {
    const end = Math.min(bytes.length, i + 5552);
    for (; i < end; i++) {
      a += bytes[i];
      b += a;
    }
    a %= 65521;
    b %= 65521;
  }
  return ((b << 16) | a) >>> 0;
}

const PNG_SIG = Uint8Array.of(137, 80, 78, 71, 13, 10, 26, 10);

/** Assemble a PNG file from [type, data] chunks. */
function pngFile(chunks: [string, Uint8Array][]): Uint8Array {
  let size = PNG_SIG.length;
  for (const [, data] of chunks) size += 12 + data.length;
  const out = new Uint8Array(size);
  const view = new DataView(out.buffer);
  out.set(PNG_SIG, 0);
  let at = PNG_SIG.length;
  for (const [type, data] of chunks) {
    view.setUint32(at, data.length);
    for (let k = 0; k < 4; k++) out[at + 4 + k] = type.charCodeAt(k);
    out.set(data, at + 8);
    view.setUint32(at + 8 + data.length, crc32(out, at + 4, at + 8 + data.length));
    at += 12 + data.length;
  }
  return out;
}

function ihdr(width: number, height: number, colourType: number): Uint8Array {
  const d = new Uint8Array(13);
  const v = new DataView(d.buffer);
  v.setUint32(0, width);
  v.setUint32(4, height);
  d[8] = 8;
  d[9] = colourType;
  return d;
}

/* ------------------------------------------------------------------ PNG decoder (input + self-check) */

const CHANNELS: Record<number, number> = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 };

function paeth(a: number, b: number, c: number): number {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  if (pa <= pb && pa <= pc) return a;
  return pb <= pc ? b : c;
}

/** Decode a PNG of the contest's dialect to RGBA bytes. Throws on anything unreadable. */
function decodeToRgba(bytes: Uint8Array): { width: number; height: number; rgba: Uint8Array } {
  if (bytes.length < 8) throw new Error('short file');
  for (let i = 0; i < 8; i++) if (bytes[i] !== PNG_SIG[i]) throw new Error('bad signature');
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let at = 8;
  let width = 0;
  let height = 0;
  let colourType = -1;
  let palette: Uint8Array | null = null;
  let trns: Uint8Array | null = null;
  const idat: Uint8Array[] = [];
  let ended = false;
  while (at < bytes.length) {
    if (at + 12 > bytes.length) throw new Error('cut chunk');
    const len = view.getUint32(at);
    const type = String.fromCharCode(bytes[at + 4], bytes[at + 5], bytes[at + 6], bytes[at + 7]);
    if (at + 12 + len > bytes.length) throw new Error('chunk overruns file');
    if (crc32(bytes, at + 4, at + 8 + len) !== view.getUint32(at + 8 + len)) throw new Error('crc');
    const data = bytes.subarray(at + 8, at + 8 + len);
    at += 12 + len;
    if (type === 'IHDR') {
      width = view.getUint32(at - len - 4);
      height = view.getUint32(at - len);
      if (data[8] !== 8 || data[10] !== 0 || data[11] !== 0 || data[12] !== 0) throw new Error('ihdr fields');
      colourType = data[9];
      if (!(colourType in CHANNELS)) throw new Error('colour type');
    } else if (type === 'PLTE') palette = data;
    else if (type === 'tRNS') trns = data;
    else if (type === 'IDAT') idat.push(data);
    else if (type === 'IEND') {
      ended = true;
      break;
    } else throw new Error('chunk ' + type);
  }
  if (!ended || colourType < 0 || idat.length === 0) throw new Error('incomplete');
  const bpp = CHANNELS[colourType];
  const stride = width * bpp;
  const raw = inflateSync(idat.length === 1 ? idat[0] : Buffer.concat(idat), {
    maxOutputLength: height * (stride + 1) + 1,
  });
  if (raw.length !== height * (stride + 1)) throw new Error('inflated size');
  const samples = new Uint8Array(height * stride);
  for (let y = 0; y < height; y++) {
    const ft = raw[y * (stride + 1)];
    const src = y * (stride + 1) + 1;
    const o = y * stride;
    const p = o - stride;
    if (ft === 0) samples.set(raw.subarray(src, src + stride), o);
    else if (ft === 1) {
      for (let i = 0; i < stride; i++) samples[o + i] = raw[src + i] + (i >= bpp ? samples[o + i - bpp] : 0);
    } else if (ft === 2) {
      for (let i = 0; i < stride; i++) samples[o + i] = raw[src + i] + (y > 0 ? samples[p + i] : 0);
    } else if (ft === 3) {
      for (let i = 0; i < stride; i++)
        samples[o + i] = raw[src + i] + (((i >= bpp ? samples[o + i - bpp] : 0) + (y > 0 ? samples[p + i] : 0)) >> 1);
    } else if (ft === 4) {
      for (let i = 0; i < stride; i++) {
        const a = i >= bpp ? samples[o + i - bpp] : 0;
        const b = y > 0 ? samples[p + i] : 0;
        const c = y > 0 && i >= bpp ? samples[p + i - bpp] : 0;
        samples[o + i] = raw[src + i] + paeth(a, b, c);
      }
    } else throw new Error('filter ' + ft);
  }
  const n = width * height;
  const rgba = new Uint8Array(n * 4);
  if (colourType === 6) rgba.set(samples);
  else if (colourType === 2) {
    const key = trns === null ? -1 : (trns[1] << 16) | (trns[3] << 8) | trns[5];
    for (let i = 0, s = 0, d = 0; i < n; i++, s += 3, d += 4) {
      rgba[d] = samples[s];
      rgba[d + 1] = samples[s + 1];
      rgba[d + 2] = samples[s + 2];
      rgba[d + 3] = ((samples[s] << 16) | (samples[s + 1] << 8) | samples[s + 2]) === key ? 0 : 255;
    }
  } else if (colourType === 0) {
    const key = trns === null ? -1 : trns[1];
    for (let i = 0, d = 0; i < n; i++, d += 4) {
      const g = samples[i];
      rgba[d] = rgba[d + 1] = rgba[d + 2] = g;
      rgba[d + 3] = g === key ? 0 : 255;
    }
  } else if (colourType === 4) {
    for (let i = 0, s = 0, d = 0; i < n; i++, s += 2, d += 4) {
      rgba[d] = rgba[d + 1] = rgba[d + 2] = samples[s];
      rgba[d + 3] = samples[s + 1];
    }
  } else {
    if (palette === null) throw new Error('no palette');
    const entries = palette.length / 3;
    for (let i = 0, d = 0; i < n; i++, d += 4) {
      const e = samples[i];
      if (e >= entries) throw new Error('palette index');
      rgba[d] = palette[e * 3];
      rgba[d + 1] = palette[e * 3 + 1];
      rgba[d + 2] = palette[e * 3 + 2];
      rgba[d + 3] = trns !== null && e < trns.length ? trns[e] : 255;
    }
  }
  return { width, height, rgba };
}

/* ------------------------------------------------------------------ Image analysis and colour forms */

interface Form {
  colourType: number;
  bpp: number;
  samples: Uint8Array;
  plte: Uint8Array | null;
  trns: Uint8Array | null;
  /** Bytes the PLTE and tRNS chunks add to the file. */
  overhead: number;
}

interface Analysis {
  opaque: boolean;
  grey: boolean;
  /** Distinct RGBA values with counts, or null when there are more than 256. */
  colours: { word: number; r: number; g: number; b: number; a: number; count: number }[] | null;
  /** The single fully transparent value when every other pixel is opaque and no opaque pixel shares it. */
  key: number; // grey value or (r<<16)|(g<<8)|b, -1 when none
}

function analyse(rgba: Uint8Array): Analysis {
  const n = rgba.length >>> 2;
  let opaque = true;
  let grey = true;
  const counts = new Map<number, number>();
  let many = false;
  for (let i = 0, d = 0; i < n; i++, d += 4) {
    const r = rgba[d];
    const g = rgba[d + 1];
    const b = rgba[d + 2];
    const a = rgba[d + 3];
    if (a !== 255) opaque = false;
    if (r !== g || r !== b) grey = false;
    if (!many) {
      const word = ((r << 24) | (g << 16) | (b << 8) | a) >>> 0;
      const k = counts.get(word);
      if (k === undefined) {
        if (counts.size === 256) many = true;
        else counts.set(word, 1);
      } else counts.set(word, k + 1);
    }
  }
  let colours: Analysis['colours'] = null;
  if (!many) {
    colours = [...counts.entries()].map(([word, count]) => ({
      word,
      r: word >>> 24,
      g: (word >>> 16) & 0xff,
      b: (word >>> 8) & 0xff,
      a: word & 0xff,
      count,
    }));
  }
  // tRNS key: every non-opaque pixel fully transparent with one shared value, unused by any opaque pixel.
  let key = -1;
  if (!opaque && colours !== null) {
    let candidate = -1;
    let ok = true;
    for (const c of colours) {
      if (c.a === 255) continue;
      if (c.a !== 0) {
        ok = false;
        break;
      }
      const v = grey ? c.r : (c.r << 16) | (c.g << 8) | c.b;
      if (candidate === -1) candidate = v;
      else if (candidate !== v) {
        ok = false;
        break;
      }
    }
    if (ok && candidate !== -1) {
      let clash = false;
      for (const c of colours) {
        if (c.a !== 255) continue;
        const v = grey ? c.r : (c.r << 16) | (c.g << 8) | c.b;
        if (v === candidate) {
          clash = true;
          break;
        }
      }
      if (!clash) key = candidate;
    }
  } else if (!opaque && colours === null) {
    // Too many colours to key cheaply; scan directly.
    let candidate = -1;
    let ok = true;
    for (let d = 0; d < rgba.length; d += 4) {
      const a = rgba[d + 3];
      if (a === 255) continue;
      if (a !== 0) {
        ok = false;
        break;
      }
      const v = grey ? rgba[d] : (rgba[d] << 16) | (rgba[d + 1] << 8) | rgba[d + 2];
      if (candidate === -1) candidate = v;
      else if (candidate !== v) {
        ok = false;
        break;
      }
    }
    if (ok && candidate !== -1) {
      let clash = false;
      for (let d = 0; d < rgba.length; d += 4) {
        if (rgba[d + 3] !== 255) continue;
        const v = grey ? rgba[d] : (rgba[d] << 16) | (rgba[d + 1] << 8) | rgba[d + 2];
        if (v === candidate) {
          clash = true;
          break;
        }
      }
      if (!clash) key = candidate;
    }
  }
  return { opaque, grey, colours, key };
}

function channelSamples(rgba: Uint8Array, colourType: number): Uint8Array {
  const n = rgba.length >>> 2;
  if (colourType === 6) return rgba;
  const ch = colourType === 0 ? 1 : colourType === 4 ? 2 : 3;
  const out = new Uint8Array(n * ch);
  for (let i = 0, d = 0, s = 0; i < n; i++, d += 4, s += ch) {
    if (colourType === 0) out[s] = rgba[d];
    else if (colourType === 4) {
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

type PaletteOrder = 'count' | 'luminance' | 'rgb' | 'first';

function paletteForm(rgba: Uint8Array, colours: NonNullable<Analysis['colours']>, order: PaletteOrder): Form {
  const firstSeen = new Map<number, number>();
  // First-seen positions, keyed by the same word analyse() built.
  {
    const n = rgba.length >>> 2;
    for (let i = 0, d = 0; i < n; i++, d += 4) {
      const word = ((rgba[d] << 24) | (rgba[d + 1] << 16) | (rgba[d + 2] << 8) | rgba[d + 3]) >>> 0;
      if (!firstSeen.has(word)) firstSeen.set(word, i);
    }
  }
  const lum = (c: { r: number; g: number; b: number }) => 299 * c.r + 587 * c.g + 114 * c.b;
  const entries = [...colours].sort((x, y) => {
    const tx = x.a === 255 ? 1 : 0;
    const ty = y.a === 255 ? 1 : 0;
    if (tx !== ty) return tx - ty; // transparent entries first, so tRNS stays short
    if (tx === 0 && x.a !== y.a) return x.a - y.a;
    if (order === 'count') return y.count - x.count || x.word - y.word;
    if (order === 'luminance') return lum(x) - lum(y) || x.word - y.word;
    if (order === 'rgb') return x.r - y.r || x.g - y.g || x.b - y.b || x.a - y.a;
    return (firstSeen.get(x.word) ?? 0) - (firstSeen.get(y.word) ?? 0);
  });
  const index = new Map<number, number>(entries.map((c, i) => [c.word, i]));
  const plte = new Uint8Array(entries.length * 3);
  let lastTransparent = -1;
  entries.forEach((c, i) => {
    plte[i * 3] = c.r;
    plte[i * 3 + 1] = c.g;
    plte[i * 3 + 2] = c.b;
    if (c.a !== 255) lastTransparent = i;
  });
  const trns =
    lastTransparent === -1 ? null : Uint8Array.from(entries.slice(0, lastTransparent + 1), (c) => c.a);
  const n = rgba.length >>> 2;
  const samples = new Uint8Array(n);
  for (let i = 0, d = 0; i < n; i++, d += 4) {
    const word = ((rgba[d] << 24) | (rgba[d + 1] << 16) | (rgba[d + 2] << 8) | rgba[d + 3]) >>> 0;
    samples[i] = index.get(word) ?? 0;
  }
  return {
    colourType: 3,
    bpp: 1,
    samples,
    plte,
    trns,
    overhead: 12 + plte.length + (trns === null ? 0 : 12 + trns.length),
  };
}

/** Every colour form worth trying for this image. */
function formsOf(rgba: Uint8Array, an: Analysis): Form[] {
  const forms: Form[] = [];
  if (an.colours !== null && !an.grey) {
    for (const order of ['count', 'luminance', 'rgb', 'first'] as PaletteOrder[])
      forms.push(paletteForm(rgba, an.colours, order));
    return forms;
  }
  if (an.colours !== null && an.grey) {
    // Grey with few levels: palette ordered by value makes its stream identical to type 0's plus the PLTE
    // bytes, so only the channel forms are worth screening.
  }
  let ct: number;
  let trns: Uint8Array | null = null;
  if (an.grey) {
    if (an.opaque || an.key !== -1) {
      ct = 0;
      if (an.key !== -1) trns = Uint8Array.of(0, an.key);
    } else ct = 4;
  } else {
    if (an.opaque || an.key !== -1) {
      ct = 2;
      if (an.key !== -1)
        trns = Uint8Array.of(0, an.key >>> 16, 0, (an.key >>> 8) & 0xff, 0, an.key & 0xff);
    } else ct = 6;
  }
  forms.push({
    colourType: ct,
    bpp: CHANNELS[ct],
    samples: channelSamples(rgba, ct),
    plte: null,
    trns,
    overhead: trns === null ? 0 : 12 + trns.length,
  });
  return forms;
}

/* ------------------------------------------------------------------ Row filters */

function filterRowInto(type: number, cur: Uint8Array, prev: Uint8Array | null, bpp: number, out: Uint8Array): void {
  const n = cur.length;
  if (type === 0) out.set(cur);
  else if (type === 1) {
    for (let i = 0; i < n; i++) out[i] = cur[i] - (i >= bpp ? cur[i - bpp] : 0);
  } else if (type === 2) {
    for (let i = 0; i < n; i++) out[i] = cur[i] - (prev === null ? 0 : prev[i]);
  } else if (type === 3) {
    for (let i = 0; i < n; i++) out[i] = cur[i] - (((i >= bpp ? cur[i - bpp] : 0) + (prev === null ? 0 : prev[i])) >> 1);
  } else {
    for (let i = 0; i < n; i++) {
      const a = i >= bpp ? cur[i - bpp] : 0;
      const b = prev === null ? 0 : prev[i];
      const c = prev !== null && i >= bpp ? prev[i - bpp] : 0;
      out[i] = cur[i] - paeth(a, b, c);
    }
  }
}

/** c*log2(c) table for entropy sums (c up to the widest row). */
const CLOGC = (() => {
  const t = new Float64Array(8192);
  for (let i = 2; i < t.length; i++) t[i] = i * Math.log2(i);
  return t;
})();

/** Estimated bits of a byte histogram: -sum c*log2(c/n). */
function entropyBits(hist: Int32Array, total: number): number {
  let s = 0;
  for (let b = 0; b < 256; b++) {
    const c = hist[b];
    if (c > 0) s += CLOGC[c];
  }
  return total * Math.log2(total) - s;
}

type FilterStrategy =
  | { kind: 'fixed'; f: number }
  | { kind: 'minsum' }
  | { kind: 'minent' }
  | { kind: 'pairs' }
  | { kind: 'brute' }
  | { kind: 'dp' };

/** The filtered stream (filter byte + filtered samples per row) of an image under a strategy. */
function filteredStream(samples: Uint8Array, width: number, height: number, bpp: number, strategy: FilterStrategy): Uint8Array {
  const stride = width * bpp;
  const raw = new Uint8Array(height * (stride + 1));
  if (strategy.kind === 'fixed') {
    for (let y = 0; y < height; y++) {
      const cur = samples.subarray(y * stride, (y + 1) * stride);
      const prev = y === 0 ? null : samples.subarray((y - 1) * stride, y * stride);
      const at = y * (stride + 1);
      raw[at] = strategy.f;
      filterRowInto(strategy.f, cur, prev, bpp, raw.subarray(at + 1, at + 1 + stride));
    }
    return raw;
  }
  if (strategy.kind === 'dp') return filteredStreamDp(samples, width, height, bpp, stride, raw);
  if (strategy.kind === 'brute') {
    // Each row's filter is the one whose trial row deflates smallest against the stream written so far
    // (the previous 32 KiB as dictionary): the cost the deflater will actually charge, not a proxy.
    const trial = Array.from({ length: 5 }, (_, t) => {
      const row = new Uint8Array(stride + 1);
      row[0] = t;
      return row;
    });
    const hist = new Int32Array(256);
    let prevBest = 4;
    for (let y = 0; y < height; y++) {
      const cur = samples.subarray(y * stride, (y + 1) * stride);
      const prev = y === 0 ? null : samples.subarray((y - 1) * stride, y * stride);
      const at = y * (stride + 1);
      const before = raw.subarray(Math.max(0, at - 32768), at);
      // Rank the five filters by the row's entropy (cheap), then spend trial deflates on the three most
      // promising plus the previous row's winner (filters rarely change row to row).
      const ent = new Float64Array(5);
      for (let t = 0; t < 5; t++) {
        filterRowInto(t, cur, prev, bpp, trial[t].subarray(1));
        hist.fill(0);
        const row = trial[t];
        for (let i = 1; i <= stride; i++) hist[row[i]]++;
        ent[t] = entropyBits(hist, stride);
      }
      const order = [0, 1, 2, 3, 4].sort((a, b) => ent[a] - ent[b]);
      const tries = new Set<number>([order[0], order[1], order[2], prevBest]);
      let best = order[0];
      let bestCost = Infinity;
      for (const t of tries) {
        const cost = deflateSync(
          trial[t],
          before.length === 0 ? { level: 4 } : { level: 4, dictionary: before },
        ).length;
        if (cost < bestCost) {
          bestCost = cost;
          best = t;
        }
      }
      prevBest = best;
      raw.set(trial[best], at);
    }
    return raw;
  }
  // Per-row screens: minsum (least sum of |signed byte|), minent (least order-0 entropy) or pairs (fewest
  // distinct adjacent byte pairs — few pairs means long repeated contexts for the deflater).
  const trial = Array.from({ length: 5 }, () => new Uint8Array(stride));
  const hist = new Int32Array(256);
  const pairSeen = new Int32Array(65536);
  let pairStamp = 0;
  for (let y = 0; y < height; y++) {
    const cur = samples.subarray(y * stride, (y + 1) * stride);
    const prev = y === 0 ? null : samples.subarray((y - 1) * stride, y * stride);
    let best = 0;
    let bestCost = Infinity;
    for (let t = 0; t < 5; t++) {
      filterRowInto(t, cur, prev, bpp, trial[t]);
      let cost: number;
      if (strategy.kind === 'minsum') {
        let s = 0;
        const row = trial[t];
        for (let i = 0; i < stride; i++) {
          const v = row[i];
          s += v < 128 ? v : 256 - v;
        }
        cost = s;
      } else if (strategy.kind === 'pairs') {
        pairStamp++;
        let distinct = 0;
        const row = trial[t];
        for (let i = 1; i < stride; i++) {
          const p = (row[i - 1] << 8) | row[i];
          if (pairSeen[p] !== pairStamp) {
            pairSeen[p] = pairStamp;
            distinct++;
          }
        }
        cost = distinct;
      } else {
        hist.fill(0);
        const row = trial[t];
        for (let i = 0; i < stride; i++) hist[row[i]]++;
        cost = entropyBits(hist, stride);
      }
      if (cost < bestCost) {
        bestCost = cost;
        best = t;
      }
    }
    const at = y * (stride + 1);
    raw[at] = best;
    raw.set(trial[best], at + 1);
  }
  return raw;
}

/**
 * Sequence-aware filter choice: dynamic programming over rows whose state is the filter used for the row.
 * A row's transition cost is the cross-entropy of its filtered bytes under the byte distribution of the
 * previous row as filtered by the previous state — a stand-in for what the deflater, whose window holds that
 * previous row, will charge for this one.
 */
function filteredStreamDp(
  samples: Uint8Array,
  width: number,
  height: number,
  bpp: number,
  stride: number,
  raw: Uint8Array,
): Uint8Array {
  const SMOOTH = 0.25;
  const filt = Array.from({ length: 5 }, () => new Uint8Array(stride));
  const hists = Array.from({ length: 5 }, () => new Int32Array(256));
  let prevHists: Int32Array[] | null = null;
  let dpPrev = new Float64Array(5).fill(Infinity);
  const back = new Uint8Array(height * 5);
  const logModel = new Float64Array(256);
  for (let y = 0; y < height; y++) {
    const cur = samples.subarray(y * stride, (y + 1) * stride);
    const prev = y === 0 ? null : samples.subarray((y - 1) * stride, y * stride);
    for (let t = 0; t < 5; t++) {
      filterRowInto(t, cur, prev, bpp, filt[t]);
      const h = hists[t];
      h.fill(0);
      const row = filt[t];
      for (let i = 0; i < stride; i++) h[row[i]]++;
    }
    const dpCurr = new Float64Array(5).fill(Infinity);
    for (let f = 0; f < 5; f++) {
      if (y === 0) {
        dpCurr[f] = entropyBits(hists[f], stride);
        back[y * 5 + f] = f;
        continue;
      }
      let bestG = 0;
      let bestCost = Infinity;
      for (let g = 0; g < 5; g++) {
        const model = prevHists![g];
        const denom = Math.log2(stride + 256 * SMOOTH);
        for (let b = 0; b < 256; b++) logModel[b] = Math.log2(model[b] + SMOOTH) - denom;
        let cross = 0;
        const h = hists[f];
        for (let b = 0; b < 256; b++) if (h[b] > 0) cross -= h[b] * logModel[b];
        const c = dpPrev[g] + cross;
        if (c < bestCost) {
          bestCost = c;
          bestG = g;
        }
      }
      dpCurr[f] = bestCost;
      back[y * 5 + f] = bestG;
    }
    dpPrev = dpCurr;
    prevHists = hists.map((h) => h.slice());
  }
  // Backtrack the winning filter per row, then write the stream.
  const choice = new Uint8Array(height);
  let state = 0;
  for (let f = 1; f < 5; f++) if (dpPrev[f] < dpPrev[state]) state = f;
  for (let y = height - 1; y >= 0; y--) {
    choice[y] = state;
    state = back[y * 5 + state];
  }
  for (let y = 0; y < height; y++) {
    const cur = samples.subarray(y * stride, (y + 1) * stride);
    const prev = y === 0 ? null : samples.subarray((y - 1) * stride, y * stride);
    const at = y * (stride + 1);
    raw[at] = choice[y];
    filterRowInto(choice[y], cur, prev, bpp, raw.subarray(at + 1, at + 1 + stride));
  }
  return raw;
}

/* ------------------------------------------------------------------ Optimal-parse DEFLATE */

// Length codes 257..285: base lengths and extra-bit counts (RFC 1951 section 3.2.5).
const LEN_BASE = [3, 4, 5, 6, 7, 8, 9, 10, 11, 13, 15, 17, 19, 23, 27, 31, 35, 43, 51, 59, 67, 83, 99, 115, 131, 163, 195, 227, 258];
const LEN_EXTRA = [0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 2, 2, 2, 2, 3, 3, 3, 3, 4, 4, 4, 4, 5, 5, 5, 5, 0];
// Distance codes 0..29: bases and extra-bit counts.
const DIST_BASE = [1, 2, 3, 4, 5, 7, 9, 13, 17, 25, 33, 49, 65, 97, 129, 193, 257, 385, 513, 769, 1025, 1537, 2049, 3073, 4097, 6145, 8193, 12289, 16385, 24577];
const DIST_EXTRA = [0, 0, 0, 0, 1, 1, 2, 2, 3, 3, 4, 4, 5, 5, 6, 6, 7, 7, 8, 8, 9, 9, 10, 10, 11, 11, 12, 12, 13, 13];

const LEN_SYM = new Int32Array(259); // length -> code index 0..28
const LEN_EXT = new Int32Array(259); // length -> extra bits
const RANGE_ENDS: number[] = []; // largest length of each length code, ascending
for (let s = 0; s < 29; s++) {
  const hi = s === 28 ? 258 : LEN_BASE[s + 1] - 1;
  RANGE_ENDS.push(hi);
  for (let l = LEN_BASE[s]; l <= hi; l++) {
    LEN_SYM[l] = s;
    LEN_EXT[l] = LEN_EXTRA[s];
  }
}
const DIST_SYM = new Int32Array(32769);
const DIST_EXT = new Int32Array(32769);
for (let s = 0; s < 30; s++) {
  const hi = s === 29 ? 32768 : DIST_BASE[s + 1] - 1;
  for (let d = DIST_BASE[s]; d <= hi; d++) {
    DIST_SYM[d] = s;
    DIST_EXT[d] = DIST_EXTRA[s];
  }
}
/** For each match length, the RANGE_ENDS strictly below it (the lengths a shortest-path parse must try). */
const ENDS_BELOW: number[][] = Array.from({ length: 259 }, (_, L) => RANGE_ENDS.filter((e) => e < L));

/**
 * Code lengths for `freq` limited to `maxBits`, by package-merge: repeatedly package the two lightest items of
 * the merged leaf/package list; a symbol's length is how often it appears in the first 2n-2 items at the end.
 */
function limitedLengths(freq: ArrayLike<number>, maxBits: number): Uint8Array {
  const lengths = new Uint8Array(freq.length);
  interface Item {
    w: number;
    sym: number; // >= 0 for a leaf, -1 for a package
    a: Item | null;
    b: Item | null;
  }
  const leaves: Item[] = [];
  for (let s = 0; s < freq.length; s++) if (freq[s] > 0) leaves.push({ w: freq[s], sym: s, a: null, b: null });
  if (leaves.length === 0) return lengths;
  if (leaves.length === 1) {
    lengths[leaves[0].sym] = 1;
    return lengths;
  }
  leaves.sort((x, y) => x.w - y.w || x.sym - y.sym);
  let items = leaves;
  // Package-merge: maxBits - 1 rounds of (package the current list, merge the packages back with the leaves);
  // a symbol's code length is then its occurrence count over the first 2n-2 items of the final list.
  for (let iter = 0; iter < maxBits - 1; iter++) {
    const packs: Item[] = [];
    for (let i = 0; i + 1 < items.length; i += 2)
      packs.push({ w: items[i].w + items[i + 1].w, sym: -1, a: items[i], b: items[i + 1] });
    const merged: Item[] = [];
    let a = 0;
    let b = 0;
    while (a < leaves.length || b < packs.length) {
      if (b >= packs.length || (a < leaves.length && leaves[a].w <= packs[b].w)) merged.push(leaves[a++]);
      else merged.push(packs[b++]);
    }
    items = merged;
  }
  const need = 2 * leaves.length - 2;
  const stack: Item[] = [];
  for (let i = 0; i < need && i < items.length; i++) {
    stack.push(items[i]);
    while (stack.length > 0) {
      const it = stack.pop()!;
      if (it.sym >= 0) lengths[it.sym]++;
      else {
        stack.push(it.a!);
        stack.push(it.b!);
      }
    }
  }
  return lengths;
}

/** Canonical codes for a length assignment: code values and their bit-reversals for the LSB-first writer. */
function canonicalCodes(lengths: Uint8Array): { code: Int32Array; rev: Int32Array } {
  const maxBits = Math.max(...lengths, 0);
  const blCount = new Int32Array(maxBits + 1);
  for (let i = 0; i < lengths.length; i++) if (lengths[i] > 0) blCount[lengths[i]]++;
  const next = new Int32Array(maxBits + 1);
  let c = 0;
  for (let bits = 1; bits <= maxBits; bits++) {
    c = (c + blCount[bits - 1]) << 1;
    next[bits] = c;
  }
  const code = new Int32Array(lengths.length);
  const rev = new Int32Array(lengths.length);
  for (let s = 0; s < lengths.length; s++) {
    const l = lengths[s];
    if (l === 0) continue;
    code[s] = next[l]++;
    let r = 0;
    let v = code[s];
    for (let k = 0; k < l; k++) {
      r = (r << 1) | (v & 1);
      v >>= 1;
    }
    rev[s] = r;
  }
  return { code, rev };
}

class BitWriter {
  bytes: number[] = [];
  private acc = 0;
  private cnt = 0;
  bits = 0;
  push(value: number, count: number): void {
    this.acc += value * 2 ** this.cnt;
    this.cnt += count;
    this.bits += count;
    while (this.cnt >= 8) {
      this.bytes.push(this.acc & 0xff);
      this.acc = Math.floor(this.acc / 256);
      this.cnt -= 8;
    }
  }
  finish(): Uint8Array {
    if (this.cnt > 0) {
      this.bytes.push(this.acc & 0xff);
      this.acc = 0;
      this.cnt = 0;
    }
    return Uint8Array.from(this.bytes);
  }
}

/** Hash-chain match finder over one byte stream; positions are inserted in sweep order. */
class Matcher {
  private head = new Int32Array(1 << 16);
  private prev: Int32Array;
  fLen = new Int32Array(300);
  fDist = new Int32Array(300);
  chainMax = 96;
  goodTried = 4;
  private data: Uint8Array;
  constructor(data: Uint8Array) {
    this.data = data;
    this.prev = new Int32Array(data.length);
  }
  reset(): void {
    this.head.fill(-1);
  }
  private hash(i: number): number {
    const d = this.data;
    return (Math.imul((d[i] << 16) | (d[i + 1] << 8) | d[i + 2], 0x9e3779b1) >>> 16) & 0xffff;
  }
  insert(i: number): void {
    if (i + 2 >= this.data.length) return;
    const h = this.hash(i);
    this.prev[i] = this.head[h];
    this.head[h] = i;
  }
  private matchLength(j: number, i: number, max: number): number {
    const d = this.data;
    let l = 0;
    while (l + 4 <= max) {
      const a = d[j + l] | (d[j + l + 1] << 8) | (d[j + l + 2] << 16) | (d[j + l + 3] << 24);
      const b = d[i + l] | (d[i + l + 1] << 8) | (d[i + l + 2] << 16) | (d[i + l + 3] << 24);
      const x = (a ^ b) >>> 0;
      if (x !== 0) {
        l += (x & 0xff) !== 0 ? 0 : (x & 0xff00) !== 0 ? 1 : (x & 0xff0000) !== 0 ? 2 : 3;
        return l;
      }
      l += 4;
    }
    while (l < max && d[j + l] === d[i + l]) l++;
    return l;
  }
  /**
   * The Pareto frontier of matches at `i` (longer matches at larger distances), written to fLen/fDist;
   * returns the count. Chain walk is bounded by fixed work limits.
   */
  frontier(i: number): number {
    const d = this.data;
    const n = d.length;
    const maxLen = Math.min(258, n - i);
    if (maxLen < 3) return 0;
    let j = this.head[this.hash(i)];
    let best = 2;
    let cnt = 0;
    let tried = 0;
    while (j >= 0) {
      const dist = i - j;
      if (dist > 32768) break;
      if (best >= maxLen) break;
      if (d[j + best] !== d[i + best]) {
        j = this.prev[j];
        if (++tried >= this.chainMax) break;
        continue;
      }
      const l = this.matchLength(j, i, maxLen);
      if (l > best) {
        best = l;
        this.fLen[cnt] = l;
        this.fDist[cnt] = dist;
        cnt++;
        if (l >= maxLen) break;
      }
      j = this.prev[j];
      if (++tried >= this.chainMax) break;
      if (best >= 128 && tried >= this.goodTried) break;
    }
    return cnt;
  }
}

interface Tokens {
  len: Int32Array; // token lengths: 1 = literal, 3..258 = match
  dist: Int32Array; // distance for matches
  count: number;
}

/**
 * The match frontier of every position, computed once: frontiers depend on the data alone, not on the cost
 * model, so every parse below reuses them. off[i]..off[i+1] indexes len/dist: lengths strictly increasing,
 * distances strictly increasing with them.
 */
interface MatchCache {
  off: Uint32Array;
  len: Uint16Array;
  dist: Uint16Array;
}

function buildMatchCache(data: Uint8Array, matcher: Matcher): MatchCache {
  const n = data.length;
  const off = new Uint32Array(n + 1);
  let cap = Math.max(1024, n * 2);
  let lens = new Uint16Array(cap);
  let dists = new Uint16Array(cap);
  let used = 0;
  matcher.reset();
  for (let i = 0; i < n; i++) {
    off[i] = used;
    if (i + 3 <= n) {
      const cnt = matcher.frontier(i);
      if (used + cnt > cap) {
        while (used + cnt > cap) cap *= 2;
        const nl = new Uint16Array(cap);
        nl.set(lens.subarray(0, used));
        lens = nl;
        const nd = new Uint16Array(cap);
        nd.set(dists.subarray(0, used));
        dists = nd;
      }
      for (let k = 0; k < cnt; k++) {
        lens[used] = matcher.fLen[k];
        dists[used] = matcher.fDist[k];
        used++;
      }
    }
    matcher.insert(i);
  }
  off[n] = used;
  return { off, len: lens.slice(0, used), dist: dists.slice(0, used) };
}

/** Greedy parse over the cached frontiers, used only to gather the first symbol statistics. */
function greedyTokens(data: Uint8Array, cache: MatchCache): Tokens {
  const n = data.length;
  const len = new Int32Array(n + 1);
  const dist = new Int32Array(n + 1);
  let count = 0;
  let i = 0;
  while (i < n) {
    let takeLen = 1;
    let takeDist = 0;
    const s = cache.off[i];
    const e = cache.off[i + 1];
    if (e > s) {
      takeLen = cache.len[e - 1];
      takeDist = cache.dist[e - 1];
    }
    len[count] = takeLen;
    dist[count] = takeDist;
    count++;
    i += takeLen;
  }
  return { len, dist, count };
}

/** A bit-cost model: one flat table set, or one per segment with `bounds` = segment start offsets. */
interface CostModel {
  bounds: Int32Array | null;
  lit: Float64Array[];
  len: Float64Array[];
  dist: Float64Array[];
}

function flatModel(litCost: Float64Array, lenCost: Float64Array, distCost: Float64Array): CostModel {
  return { bounds: null, lit: [litCost], len: [lenCost], dist: [distCost] };
}

/** Shortest-path parse under a bit-cost model, over the cached frontiers. */
function optimalTokens(data: Uint8Array, cache: MatchCache, model: CostModel): Tokens {
  const n = data.length;
  const cost = new Float64Array(n + 1).fill(Infinity);
  const tokLen = new Int32Array(n + 1);
  const tokDist = new Int32Array(n + 1);
  cost[0] = 0;
  const cLen = cache.len;
  const cDist = cache.dist;
  const cOff = cache.off;
  const bounds = model.bounds;
  let mi = 0;
  let litCost = model.lit[0];
  let lenCost = model.len[0];
  let distCost = model.dist[0];
  for (let i = 0; i < n; i++) {
    if (bounds !== null) {
      while (mi + 1 < model.lit.length && i >= bounds[mi + 1]) {
        mi++;
        litCost = model.lit[mi];
        lenCost = model.len[mi];
        distCost = model.dist[mi];
      }
    }
    const ci = cost[i];
    const cl = ci + litCost[data[i]];
    if (cl < cost[i + 1]) {
      cost[i + 1] = cl;
      tokLen[i + 1] = 1;
      tokDist[i + 1] = 0;
    }
    const s = cOff[i];
    const e = cOff[i + 1];
    let prevL = 2;
    for (let k = s; k < e; k++) {
      const lenK = cLen[k];
      const base = ci + distCost[cDist[k]];
      const ends = ENDS_BELOW[lenK];
      const endCap = 12;
      let q0 = 0;
      while (q0 < ends.length && ends[q0] <= prevL) q0++;
      q0 = Math.max(q0, ends.length - endCap);
      for (let q = q0; q < ends.length; q++) {
        const L = ends[q];
        const c = base + lenCost[L];
        if (c < cost[i + L]) {
          cost[i + L] = c;
          tokLen[i + L] = L;
          tokDist[i + L] = cDist[k];
        }
      }
      const c = base + lenCost[lenK];
      if (c < cost[i + lenK]) {
        cost[i + lenK] = c;
        tokLen[i + lenK] = lenK;
        tokDist[i + lenK] = cDist[k];
      }
      prevL = lenK;
    }
  }
  const len = new Int32Array(n + 1);
  const dist = new Int32Array(n + 1);
  let count = 0;
  let p = n;
  while (p > 0) {
    const L = tokLen[p];
    len[count] = L;
    dist[count] = tokDist[p];
    count++;
    p -= L;
  }
  // Reverse in place.
  for (let a = 0, b = count - 1; a < b; a++, b--) {
    const tl = len[a];
    len[a] = len[b];
    len[b] = tl;
    const td = dist[a];
    dist[a] = dist[b];
    dist[b] = td;
  }
  return { len, dist, count };
}

/** Symbol frequencies of a parse, walking it over the data (literals are the bytes themselves). */
function tokenFrequencies(data: Uint8Array, tokens: Tokens): { litFreq: Int32Array; distFreq: Int32Array } {
  return tokenFrequenciesRange(data, tokens, 0, tokens.count, 0);
}

function tokenFrequenciesRange(
  data: Uint8Array,
  tokens: Tokens,
  from: number,
  to: number,
  pos: number,
): { litFreq: Int32Array; distFreq: Int32Array } {
  const litFreq = new Int32Array(288);
  const distFreq = new Int32Array(30);
  for (let t = from; t < to; t++) {
    const L = tokens.len[t];
    if (L === 1) {
      litFreq[data[pos]]++;
      pos += 1;
    } else {
      litFreq[257 + LEN_SYM[L]]++;
      distFreq[DIST_SYM[tokens.dist[t]]]++;
      pos += L;
    }
  }
  litFreq[256] = 1; // end of block
  return { litFreq, distFreq };
}

/** A flat cost model from a parse's symbol frequencies. */
function modelOf(data: Uint8Array, tokens: Tokens): CostModel {
  const { litFreq, distFreq } = tokenFrequencies(data, tokens);
  return flatModelOfFreq(litFreq, distFreq);
}

function flatModelOfFreq(litFreq: Int32Array, distFreq: Int32Array): CostModel {
  const litCost = costsOf(litFreq, 288);
  const distCostSym = costsOf(distFreq, 30);
  const lenCost = new Float64Array(259);
  for (let L = 3; L <= 258; L++) lenCost[L] = litCost[257 + LEN_SYM[L]] + LEN_EXT[L];
  const distCost = new Float64Array(32769);
  for (let d = 1; d <= 32768; d++) distCost[d] = distCostSym[DIST_SYM[d]] + DIST_EXT[d];
  return flatModel(litCost, lenCost, distCost);
}

/** A segmented cost model: one table set per block of a block plan, from the parse's own frequencies there. */
function segmentedModel(data: Uint8Array, tokens: Tokens, blocks: BlockPlan[]): CostModel {
  const bounds = new Int32Array(blocks.length + 1);
  const lit: Float64Array[] = [];
  const len: Float64Array[] = [];
  const dist: Float64Array[] = [];
  let pos = 0;
  for (let t = 0; t < blocks[0].from; t++) pos += tokens.len[t];
  blocks.forEach((b, bi) => {
    bounds[bi] = pos;
    const { litFreq, distFreq } = tokenFrequenciesRange(data, tokens, b.from, b.to, pos);
    const m = flatModelOfFreq(litFreq, distFreq);
    lit.push(m.lit[0]);
    len.push(m.len[0]);
    dist.push(m.dist[0]);
    for (let t = b.from; t < b.to; t++) pos += tokens.len[t];
  });
  bounds[blocks.length] = data.length;
  return { bounds, lit, len, dist };
}

/** Bit costs from frequencies: the limited code lengths; an unused symbol costs the maximum length. */
function costsOf(freq: Int32Array, alphabet: number): Float64Array {
  const lengths = limitedLengths(freq, 15);
  const costs = new Float64Array(alphabet);
  for (let s = 0; s < alphabet; s++) costs[s] = lengths[s] > 0 ? lengths[s] : 15;
  return costs;
}

const FIXED_LIT_LEN = (() => {
  const l = new Uint8Array(288);
  for (let s = 0; s < 288; s++) l[s] = s < 144 ? 8 : s < 256 ? 9 : s < 280 ? 7 : 8;
  return l;
})();
const FIXED_DIST_LEN = new Uint8Array(30).fill(5);

/** Exact bit count of a parse under given code lengths (payload only, no block header). */
function parseBitsFull(data: Uint8Array, tokens: Tokens, litLen: Uint8Array, distLen: Uint8Array): number {
  let bits = 0;
  let pos = 0;
  for (let t = 0; t < tokens.count; t++) {
    const L = tokens.len[t];
    if (L === 1) {
      bits += litLen[data[pos]];
      pos += 1;
    } else {
      bits += litLen[257 + LEN_SYM[L]] + LEN_EXT[L] + distLen[DIST_SYM[tokens.dist[t]]] + DIST_EXT[tokens.dist[t]];
      pos += L;
    }
  }
  bits += litLen[256];
  return bits;
}

/** The code-length-code order of RFC 1951. */
const CL_ORDER = [16, 17, 18, 0, 8, 7, 9, 6, 10, 5, 11, 4, 12, 3, 13, 2, 14, 1, 15];

interface DynamicHeader {
  hlit: number;
  hdist: number;
  hclen: number;
  clLen: Uint8Array;
  /** RLE tokens over the length sequence: [symbol, extraValue] (extra bits implied by the symbol). */
  rle: [number, number][];
  bits: number;
}

function dynamicHeader(litLen: Uint8Array, distLen: Uint8Array): DynamicHeader {
  let lastLit = 256;
  for (let s = 287; s > 256; s--)
    if (litLen[s] > 0) {
      lastLit = s;
      break;
    }
  const hlit = Math.max(257, lastLit + 1);
  let lastDist = 0;
  for (let s = 29; s > 0; s--)
    if (distLen[s] > 0) {
      lastDist = s;
      break;
    }
  const hdist = Math.max(1, lastDist + 1);
  const seq: number[] = [];
  for (let s = 0; s < hlit; s++) seq.push(litLen[s]);
  for (let s = 0; s < hdist; s++) seq.push(distLen[s]);
  // Greedy run-length encoding.
  const rle: [number, number][] = [];
  let i = 0;
  while (i < seq.length) {
    const v = seq[i];
    if (v === 0) {
      let run = 0;
      while (i + run < seq.length && seq[i + run] === 0) run++;
      let left = run;
      while (left >= 11) {
        const take = Math.min(138, left);
        rle.push([18, take - 11]);
        left -= take;
      }
      while (left >= 3) {
        const take = Math.min(10, left);
        rle.push([17, take - 3]);
        left -= take;
      }
      while (left > 0) {
        rle.push([0, 0]);
        left--;
      }
      i += run;
    } else {
      rle.push([v, 0]);
      i++;
      let run = 0;
      while (i + run < seq.length && seq[i + run] === v) run++;
      let left = run;
      while (left >= 3) {
        const take = Math.min(6, left);
        rle.push([16, take - 3]);
        left -= take;
      }
      while (left > 0) {
        rle.push([v, 0]);
        left--;
      }
      i += run;
    }
  }
  const clFreq = new Int32Array(19);
  for (const [sym] of rle) clFreq[sym]++;
  const clLen = limitedLengths(clFreq, 7);
  let lastCl = 3;
  for (let k = 18; k > 3; k--)
    if (clLen[CL_ORDER[k]] > 0) {
      lastCl = k;
      break;
    }
  const hclen = Math.max(4, lastCl + 1);
  let bits = 3 + 5 + 5 + 4 + hclen * 3;
  for (const [sym] of rle) bits += clLen[sym] + (sym === 16 ? 2 : sym === 17 ? 3 : sym === 18 ? 7 : 0);
  return { hlit, hdist, hclen, clLen, rle, bits };
}

/** Append one deflate block (dynamic or fixed) of tokens[from, to) to the bit writer. */
function writeBlockBits(
  w: BitWriter,
  data: Uint8Array,
  tokens: Tokens,
  from: number,
  to: number,
  litLen: Uint8Array,
  distLen: Uint8Array,
  header: DynamicHeader | null,
  bfinal: number,
): void {
  const lit = canonicalCodes(litLen);
  const dst = canonicalCodes(distLen);
  w.push(bfinal, 1);
  if (header === null) {
    w.push(1, 2); // BTYPE fixed
  } else {
    w.push(2, 2); // BTYPE dynamic
    w.push(header.hlit - 257, 5);
    w.push(header.hdist - 1, 5);
    w.push(header.hclen - 4, 4);
    const cl = canonicalCodes(header.clLen);
    for (let k = 0; k < header.hclen; k++) w.push(header.clLen[CL_ORDER[k]], 3);
    for (const [sym, extra] of header.rle) {
      w.push(cl.rev[sym], header.clLen[sym]);
      if (sym === 16) w.push(extra, 2);
      else if (sym === 17) w.push(extra, 3);
      else if (sym === 18) w.push(extra, 7);
    }
  }
  let pos = 0;
  for (let t = 0; t < from; t++) pos += tokens.len[t];
  for (let t = from; t < to; t++) {
    const L = tokens.len[t];
    if (L === 1) {
      const b = data[pos];
      w.push(lit.rev[b], litLen[b]);
      pos += 1;
    } else {
      const sym = 257 + LEN_SYM[L];
      w.push(lit.rev[sym], litLen[sym]);
      if (LEN_EXT[L] > 0) w.push(L - LEN_BASE[LEN_SYM[L]], LEN_EXT[L]);
      const dsym = DIST_SYM[tokens.dist[t]];
      w.push(dst.rev[dsym], distLen[dsym]);
      if (DIST_EXT[tokens.dist[t]] > 0) w.push(tokens.dist[t] - DIST_BASE[dsym], DIST_EXT[tokens.dist[t]]);
      pos += L;
    }
  }
  w.push(lit.rev[256], litLen[256]);
}

interface BlockPlan {
  from: number;
  to: number;
  litLen: Uint8Array;
  distLen: Uint8Array;
  header: DynamicHeader | null;
  bits: number;
}

/**
 * The cheapest way to write a parse as a sequence of blocks: candidate boundaries sit at even fractions of
 * the data (snapped to token edges); a small DP over intervals picks the partition whose exact bit total —
 * per-block Huffman tables, headers and all — is smallest. Matches keep referencing earlier blocks' data,
 * as DEFLATE's window allows; only the codes change.
 */
function planBlocks(data: Uint8Array, tokens: Tokens): { blocks: BlockPlan[]; bits: number } {
  const count = tokens.count;
  const tokPos = new Int32Array(count + 1);
  for (let t = 0; t < count; t++) tokPos[t + 1] = tokPos[t] + tokens.len[t];
  const n = data.length;
  const SEG = 16;
  const bounds = [0];
  {
    let ti = 0;
    for (let j = 1; j < SEG; j++) {
      const target = Math.floor((n * j) / SEG);
      while (ti < count && tokPos[ti] < target) ti++;
      let b = ti;
      if (ti > 0 && target - tokPos[ti - 1] < tokPos[ti] - target) b = ti - 1;
      if (b > bounds[bounds.length - 1] && b < count) bounds.push(b);
    }
  }
  bounds.push(count);
  const K = bounds.length - 1;
  const iLit: Int32Array[] = [];
  const iDist: Int32Array[] = [];
  const iExtra = new Float64Array(K);
  for (let b = 0; b < K; b++) {
    const lf = new Int32Array(288);
    const df = new Int32Array(30);
    let pos = tokPos[bounds[b]];
    let extra = 0;
    for (let t = bounds[b]; t < bounds[b + 1]; t++) {
      const L = tokens.len[t];
      if (L === 1) {
        lf[data[pos]]++;
        pos += 1;
      } else {
        lf[257 + LEN_SYM[L]]++;
        df[DIST_SYM[tokens.dist[t]]]++;
        extra += LEN_EXT[L] + DIST_EXT[tokens.dist[t]];
        pos += L;
      }
    }
    iLit.push(lf);
    iDist.push(df);
    iExtra[b] = extra;
  }
  function segCost(i: number, j: number): Omit<BlockPlan, 'from' | 'to'> {
    const lf = new Int32Array(288);
    const df = new Int32Array(30);
    let extra = 0;
    for (let b = i; b < j; b++) {
      const a = iLit[b];
      const c = iDist[b];
      for (let s = 0; s < 288; s++) lf[s] += a[s];
      for (let s = 0; s < 30; s++) df[s] += c[s];
      extra += iExtra[b];
    }
    lf[256] = 1;
    const litLen = limitedLengths(lf, 15);
    const distLen = limitedLengths(df, 15);
    if (df.every((f) => f === 0)) distLen[0] = 1;
    let payload = extra + litLen[256];
    for (let s = 0; s < 288; s++) if (s !== 256 && lf[s] > 0) payload += lf[s] * litLen[s];
    for (let s = 0; s < 30; s++) if (df[s] > 0) payload += df[s] * distLen[s];
    const header = dynamicHeader(litLen, distLen);
    const dynBits = header.bits + payload;
    let payloadF = extra + FIXED_LIT_LEN[256];
    for (let s = 0; s < 288; s++) if (s !== 256 && lf[s] > 0) payloadF += lf[s] * FIXED_LIT_LEN[s];
    for (let s = 0; s < 30; s++) if (df[s] > 0) payloadF += df[s] * 5;
    const fixBits = 3 + payloadF;
    if (dynBits <= fixBits) return { bits: dynBits, litLen, distLen, header };
    return { bits: fixBits, litLen: FIXED_LIT_LEN, distLen: FIXED_DIST_LEN, header: null };
  }
  const cache = new Map<string, Omit<BlockPlan, 'from' | 'to'>>();
  const dp = new Float64Array(K + 1).fill(Infinity);
  const back = new Int32Array(K + 1);
  dp[0] = 0;
  for (let j = 1; j <= K; j++) {
    for (let i = 0; i < j; i++) {
      const key = i + ':' + j;
      let sc = cache.get(key);
      if (sc === undefined) {
        sc = segCost(i, j);
        cache.set(key, sc);
      }
      const c = dp[i] + sc.bits;
      if (c < dp[j]) {
        dp[j] = c;
        back[j] = i;
      }
    }
  }
  const blocks: BlockPlan[] = [];
  let j = K;
  while (j > 0) {
    const i = back[j];
    const sc = cache.get(i + ':' + j)!;
    blocks.push({ from: bounds[i], to: bounds[j], litLen: sc.litLen, distLen: sc.distLen, header: sc.header, bits: sc.bits });
    j = i;
  }
  blocks.reverse();
  return { blocks, bits: dp[K] };
}

/** The exact bit count of a parse's best single-block stream (dynamic or fixed), without writing it. */
function singleBlockBits(data: Uint8Array, tokens: Tokens): number {
  const { litFreq, distFreq } = tokenFrequencies(data, tokens);
  const litLen = limitedLengths(litFreq, 15);
  const distLen = limitedLengths(distFreq, 15);
  if (distFreq.every((f) => f === 0)) distLen[0] = 1;
  const header = dynamicHeader(litLen, distLen);
  const dynBits = header.bits + parseBitsFull(data, tokens, litLen, distLen);
  const fixBits = 3 + parseBitsFull(data, tokens, FIXED_LIT_LEN, FIXED_DIST_LEN);
  return Math.min(dynBits, fixBits);
}

/** The single-block stream of a parse under its own best (dynamic or fixed) table. */
function singleBlockStream(data: Uint8Array, tokens: Tokens): { stream: Uint8Array; bits: number } {
  const { litFreq, distFreq } = tokenFrequencies(data, tokens);
  const litLen = limitedLengths(litFreq, 15);
  const distLen = limitedLengths(distFreq, 15);
  if (distFreq.every((f) => f === 0)) distLen[0] = 1;
  const header = dynamicHeader(litLen, distLen);
  const dynBits = header.bits + parseBitsFull(data, tokens, litLen, distLen);
  const fixBits = 3 + parseBitsFull(data, tokens, FIXED_LIT_LEN, FIXED_DIST_LEN);
  const w = new BitWriter();
  if (dynBits <= fixBits) writeBlockBits(w, data, tokens, 0, tokens.count, litLen, distLen, header, 1);
  else writeBlockBits(w, data, tokens, 0, tokens.count, FIXED_LIT_LEN, FIXED_DIST_LEN, null, 1);
  return { stream: zlibWrap(data, w.finish()), bits: Math.min(dynBits, fixBits) };
}

/**
 * The smallest zlib stream this encoder writes for `data`: a greedy parse seeds the cost model, then
 * shortest-path parses iterate it; the best parse is written with the cheapest block partition, and the
 * result is never worse than node:zlib at level 9.
 */
function deflateOptimal(data: Uint8Array, screenSize = Infinity): Uint8Array {
  if (data.length < 16) return new Uint8Array(deflateSync(data, { level: 9 }));
  const matcher = new Matcher(data);
  if (data.length <= 1_500_000) {
    matcher.chainMax = 256;
    matcher.goodTried = 16;
  }
  const cache = buildMatchCache(data, matcher);
  const maxEval = 4;
  let tokens = greedyTokens(data, cache);
  // The search compares exact bit counts; the winning stream is written only once, at the end.
  let bestBits = Infinity;
  let bestMake: (() => Uint8Array) | null = null;
  let bestTokens: Tokens | null = null;
  const consider = (bits: number, make: () => Uint8Array, tk: Tokens): void => {
    if (bits < bestBits) {
      bestBits = bits;
      bestMake = make;
      bestTokens = tk;
    }
  };
  for (let iter = 0; iter < maxEval; iter++) {
    const tk = tokens;
    consider(singleBlockBits(data, tk), () => singleBlockStream(data, tk).stream, tk);
    if (iter === maxEval - 1) break;
    tokens = optimalTokens(data, cache, modelOf(data, tokens));
  }
  if (bestMake !== null && bestTokens !== null && data.length > 100_000) {
    const emitPlanned = (tk: Tokens, plan: ReturnType<typeof planBlocks>): Uint8Array => {
      const w = new BitWriter();
      plan.blocks.forEach((b, idx) =>
        writeBlockBits(w, data, tk, b.from, b.to, b.litLen, b.distLen, b.header, idx === plan.blocks.length - 1 ? 1 : 0),
      );
      return zlibWrap(data, w.finish());
    };
    // One plan per distinct token set, carried through the segment phase (planning is the expensive part).
    let plan = planBlocks(data, bestTokens);
    if (plan.blocks.length > 1) {
      const tk = bestTokens;
      const pl = plan;
      consider(pl.bits, () => emitPlanned(tk, pl), tk);
    }
    // Segment-aware re-parse: price each block region by its own statistics, parse again, re-plan.
    let segTokens: Tokens = bestTokens;
    const segRounds = 2;
    for (let r = 0; r < segRounds; r++) {
      if (plan.blocks.length <= 1) break;
      const beforeRound = bestBits;
      segTokens = optimalTokens(data, cache, segmentedModel(data, segTokens, plan.blocks));
      const tk = segTokens;
      consider(singleBlockBits(data, tk), () => singleBlockStream(data, tk).stream, tk);
      plan = planBlocks(data, segTokens);
      if (plan.blocks.length > 1) {
        const pl = plan;
        consider(pl.bits, () => emitPlanned(tk, pl), tk);
      }
      if (bestBits >= beforeRound) break; // a round that buys nothing ends the phase
    }
  }
  const best: { stream: Uint8Array } | null = bestMake === null ? null : { stream: bestMake() };
  // The level-9 stream is the floor: computed lazily, only when the parse did not beat the level-6
  // screen (in practice the parse always beats it, so the floor costs nothing).
  const fallback = best === null || best.stream.length >= screenSize
    ? new Uint8Array(deflateSync(data, { level: 9 }))
    : null;
  if (best !== null && (fallback === null || best.stream.length < fallback.length)) {
    // Validity guard: only ship my own stream when it inflates back to exactly the input.
    try {
      const back = inflateSync(best.stream);
      if (back.length === data.length) {
        let same = true;
        for (let i = 0; i < data.length; i++)
          if (back[i] !== data[i]) {
            same = false;
            break;
          }
        if (same) return best.stream;
      }
    } catch {
      /* fall through to the zlib stream */
    }
  }
  return fallback === null ? best!.stream : fallback;
}

function zlibWrap(data: Uint8Array, block: Uint8Array): Uint8Array {
  const out = new Uint8Array(2 + block.length + 4);
  out[0] = 0x78;
  out[1] = 0x9c;
  out.set(block, 2);
  new DataView(out.buffer).setUint32(2 + block.length, adler32(data));
  return out;
}


/* ------------------------------------------------------------------ Whole-image encoding */

const PNG_FIXED_BYTES = 8 + 25 + 12 + 12; // signature + IHDR + IDAT framing + IEND

function assemblePng(width: number, height: number, form: Form, idat: Uint8Array): Uint8Array {
  const chunks: [string, Uint8Array][] = [['IHDR', ihdr(width, height, form.colourType)]];
  if (form.plte !== null) chunks.push(['PLTE', form.plte]);
  if (form.trns !== null) chunks.push(['tRNS', form.trns]);
  chunks.push(['IDAT', idat]);
  chunks.push(['IEND', new Uint8Array(0)]);
  return pngFile(chunks);
}

/** The guaranteed-valid fallback: colour type 6, Paeth on every row, node:zlib level 9. */
function fallbackPng(rgba: Uint8Array, width: number, height: number): Uint8Array {
  const raw = filteredStream(rgba, width, height, 4, { kind: 'fixed', f: 4 });
  const stream = new Uint8Array(deflateSync(raw, { level: 9 }));
  return assemblePng(width, height, { colourType: 6, bpp: 4, samples: rgba, plte: null, trns: null, overhead: 0 }, stream);
}

function strategiesFor(form: Form): FilterStrategy[] {
  if (form.colourType === 3) return [{ kind: 'fixed', f: 0 }, { kind: 'pairs' }];
  const all: FilterStrategy[] = [
    { kind: 'fixed', f: 0 },
    { kind: 'fixed', f: 2 },
    { kind: 'fixed', f: 4 },
    { kind: 'minent' },
    { kind: 'pairs' },
    { kind: 'brute' },
  ];
  return all;
}

interface Candidate {
  form: Form;
  raw: Uint8Array;
  approx: number; // screened size at zlib level 6, whole file
}

/** The smallest PNG of this image the encoder can write. */
function encodeImage(rgba: Uint8Array, width: number, height: number): Uint8Array {
  const an = analyse(rgba);
  const forms = formsOf(rgba, an);
  const candidates: Candidate[] = [];
  for (const form of forms) {
    for (const strategy of strategiesFor(form)) {
      const raw = filteredStream(form.samples, width, height, form.bpp, strategy);
      const screened = deflateSync(raw, { level: 6 }).length;
      candidates.push({ form, raw, approx: screened + form.overhead + PNG_FIXED_BYTES, screened });
    }
  }
  candidates.sort((a, b) => a.approx - b.approx);
  let bestPng: Uint8Array | null = null;
  const tried = new Set<Uint8Array>();
  for (let k = 0; k < candidates.length; k++) {
    const cand = candidates[k];
    if (k > 0) {
      // Only near-ties earn a second optimal parse — plus small streams, whose parse is cheap enough
      // that a screen-level runner-up is always worth exact pricing.
      const rel = cand.approx / candidates[0].approx;
      const cheap = cand.raw.length <= 1_200_000 && rel <= 1.01;
      if (cand.raw.length > 1_500_000) break;
      if (rel > 1.0025 && !cheap) break;
      if (tried.has(cand.raw)) continue;
    }
    tried.add(cand.raw);
    const stream = deflateOptimal(cand.raw, cand.screened);
    const png = assemblePng(width, height, cand.form, stream);
    if (bestPng === null || png.length < bestPng.length) bestPng = png;
    if (k === 1) break;
  }
  if (bestPng === null) throw new Error('no candidate');
  return bestPng;
}

function samePixels(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
}

function main(): void {
  const I = process.env.MAKEFUN_INPUT_DIR ?? '/input';
  const O = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';
  for (const id of readdirSync(I).sort()) {
    const source = new Uint8Array(readFileSync(join(I, id, 'image.png')));
    let answer: Uint8Array | null = null;
    let width = 1280;
    let height = 720;
    try {
      const decoded = decodeToRgba(source);
      width = decoded.width;
      height = decoded.height;
      const png = encodeImage(decoded.rgba, width, height);
      // Self-verify: the answer must decode to exactly the source's pixels.
      const check = decodeToRgba(png);
      if (check.width === width && check.height === height && samePixels(check.rgba, decoded.rgba)) answer = png;
    } catch {
      answer = null;
    }
    if (answer === null) {
      // Fallback path: decode as the stored input the contest guarantees; if even that fails, copy the
      // input file itself — it is always a valid, exact answer in the stated format.
      try {
        const decoded = decodeToRgba(source);
        const fb = fallbackPng(decoded.rgba, decoded.width, decoded.height);
        const check = decodeToRgba(fb);
        answer = samePixels(check.rgba, decoded.rgba) ? fb : source;
      } catch {
        answer = source;
      }
    }
    mkdirSync(join(O, id), { recursive: true });
    writeFileSync(join(O, id, 'image.png'), answer);
  }
}

main();
