import fs from 'node:fs';
import path from 'node:path';
import type { ImageSource, MaterialGroup, MeshData } from '../types.js';

export function rotateYUpToZUpInPlace(positions: Float32Array): void {
  for (let i = 0; i < positions.length; i += 3) {
    const y = positions[i + 1];
    const z = positions[i + 2];
    positions[i + 1] = -z;
    positions[i + 2] = y;
  }
}

export function inferUpAxisFromBounds(
  spanX: number,
  spanY: number,
  spanZ: number,
  defaultUp: 'z' | 'y',
  preferZUp = false,
): 'z' | 'y' {
  // Flat terrain / photogrammetry footprint: the thin axis is vertical.
  if (spanZ > 0 && spanZ < Math.min(spanX, spanY) * 0.5 && spanY > spanZ * 2) return 'z';
  if (spanY > 0 && spanY < Math.min(spanX, spanZ) * 0.5 && spanZ > spanY * 2) return 'y';
  if (preferZUp) return 'z';
  return defaultUp;
}

function parseMapKdPath(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed.startsWith('-')) return trimmed;
  const tokens = trimmed.split(/\s+/);
  let i = 0;
  while (i < tokens.length && tokens[i].startsWith('-')) {
    const flag = tokens[i];
    i += 1;
    if (flag === '-s' || flag === '-o' || flag === '-t') i += 3;
    else if (flag === '-mm') i += 2;
    else i += 1;
  }
  return tokens.slice(i).join(' ');
}

function readMtl(mtlPath: string, dir: string, target: Map<string, string>): void {
  if (!fs.existsSync(mtlPath)) return;
  let name: string | null = null;
  for (const rawLine of fs.readFileSync(mtlPath, 'utf8').split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    if (line.startsWith('newmtl ') || line.startsWith('newmtl\t')) {
      name = line.slice(7).trim();
    } else if ((line.startsWith('map_Kd ') || line.startsWith('map_Kd\t')) && name) {
      const texFile = parseMapKdPath(line.slice(7));
      if (texFile) target.set(name, path.resolve(dir, texFile));
    }
  }
}

class GrowableFloat32 {
  data: Float32Array;
  length = 0;
  constructor(initial = 65536) {
    this.data = new Float32Array(initial);
  }
  private grow(minCap: number) {
    let cap = this.data.length * 2;
    while (cap < minCap) cap *= 2;
    const next = new Float32Array(cap);
    next.set(this.data.subarray(0, this.length));
    this.data = next;
  }
  push2(a: number, b: number) {
    const n = this.length;
    if (n + 2 > this.data.length) this.grow(n + 2);
    this.data[n] = a;
    this.data[n + 1] = b;
    this.length = n + 2;
  }
  push3(a: number, b: number, c: number) {
    const n = this.length;
    if (n + 3 > this.data.length) this.grow(n + 3);
    this.data[n] = a;
    this.data[n + 1] = b;
    this.data[n + 2] = c;
    this.length = n + 3;
  }
  finish(): Float32Array {
    return this.data.subarray(0, this.length);
  }
}

class GrowableUint32 {
  data: Uint32Array;
  length = 0;
  constructor(initial = 65536) {
    this.data = new Uint32Array(initial);
  }
  private grow(minCap: number) {
    let cap = this.data.length * 2;
    while (cap < minCap) cap *= 2;
    const next = new Uint32Array(cap);
    next.set(this.data.subarray(0, this.length));
    this.data = next;
  }
  push6(a: number, b: number, c: number, d: number, e: number, f: number) {
    const n = this.length;
    if (n + 6 > this.data.length) this.grow(n + 6);
    this.data[n] = a;
    this.data[n + 1] = b;
    this.data[n + 2] = c;
    this.data[n + 3] = d;
    this.data[n + 4] = e;
    this.data[n + 5] = f;
    this.length = n + 6;
  }
  finish(): Uint32Array {
    return this.data.subarray(0, this.length);
  }
}

/**
 * Fast byte-level ASCII float parser directly on a Buffer slice (no string allocations).
 * Falls back to Number() only on rare edge cases.
 */
function parseFloatFast(buf: Buffer, start: number, end: number): number {
  let i = start;
  let neg = false;
  if (i < end && buf[i] === 45) { // '-'
    neg = true;
    i += 1;
  } else if (i < end && buf[i] === 43) { // '+'
    i += 1;
  }
  let val = 0;
  while (i < end) {
    const c = buf[i];
    if (c >= 48 && c <= 57) {
      val = val * 10 + (c - 48);
      i += 1;
    } else break;
  }
  if (i < end && buf[i] === 46) { // '.'
    i += 1;
    let frac = 0;
    let scale = 1;
    while (i < end) {
      const c = buf[i];
      if (c >= 48 && c <= 57) {
        frac = frac * 10 + (c - 48);
        scale *= 10;
        i += 1;
      } else break;
    }
    val += frac / scale;
  }
  if (i < end && (buf[i] === 101 || buf[i] === 69)) { // 'e' | 'E'
    return Number(buf.toString('ascii', start, end));
  }
  return neg ? -val : val;
}

function parseIntFast(buf: Buffer, start: number, end: number): number {
  let i = start;
  let neg = false;
  if (i < end && buf[i] === 45) {
    neg = true;
    i += 1;
  }
  let val = 0;
  while (i < end) {
    const c = buf[i];
    if (c >= 48 && c <= 57) {
      val = val * 10 + (c - 48);
      i += 1;
    } else break;
  }
  return neg ? -val : val;
}

/**
 * High-speed Buffer-based OBJ parser: eliminates readline, regex splits, and per-line strings.
 */
export async function readObj(objPath: string, up: 'auto' | 'z' | 'y' = 'auto'): Promise<MeshData> {
  const dir = path.dirname(objPath);
  const posList = new GrowableFloat32(262144);
  const uvList = new GrowableFloat32(262144);
  const groups = new Map<string, { name: string; image: ImageSource; corners: GrowableUint32 }>();
  const mtl = new Map<string, string>();
  let current: { name: string; image: ImageSource; corners: GrowableUint32 } | null = null;
  let fallbackUvIndex = -1;

  const ensureFallbackUv = (): number => {
    if (fallbackUvIndex < 0) {
      fallbackUvIndex = uvList.length >>> 1;
      uvList.push2(0, 0);
    }
    return fallbackUvIndex;
  };

  // Scratch arrays for face vertices (reused across all faces, zero allocations).
  const faceVi = new Int32Array(64);
  const faceTi = new Int32Array(64);

  const fd = fs.openSync(objPath, 'r');
  const chunkSize = 8 * 1024 * 1024; // 8 MB read buffer
  const readBuf = Buffer.allocUnsafe(chunkSize);
  let leftover = Buffer.alloc(0);

  const processLine = (buf: Buffer, lineStart: number, lineEnd: number) => {
    let i = lineStart;
    while (i < lineEnd && (buf[i] === 32 || buf[i] === 9)) i += 1;
    if (i >= lineEnd || buf[i] === 35) return; // empty or '#'
    while (lineEnd > i && (buf[lineEnd - 1] === 13 || buf[lineEnd - 1] === 32 || buf[lineEnd - 1] === 9)) {
      lineEnd -= 1;
    }
    if (i >= lineEnd) return;

    const c0 = buf[i];
    const c1 = i + 1 < lineEnd ? buf[i + 1] : 0;

    // 'v ' or 'v\t'
    if (c0 === 118 && (c1 === 32 || c1 === 9)) {
      i += 2;
      while (i < lineEnd && (buf[i] === 32 || buf[i] === 9)) i += 1;
      let s = i;
      while (i < lineEnd && buf[i] !== 32 && buf[i] !== 9) i += 1;
      const x = parseFloatFast(buf, s, i);

      while (i < lineEnd && (buf[i] === 32 || buf[i] === 9)) i += 1;
      s = i;
      while (i < lineEnd && buf[i] !== 32 && buf[i] !== 9) i += 1;
      const y = parseFloatFast(buf, s, i);

      while (i < lineEnd && (buf[i] === 32 || buf[i] === 9)) i += 1;
      s = i;
      while (i < lineEnd && buf[i] !== 32 && buf[i] !== 9) i += 1;
      const z = parseFloatFast(buf, s, i);

      posList.push3(x, y, z);
      return;
    }

    // 'vt ' or 'vt\t'
    if (c0 === 118 && c1 === 116 && i + 2 < lineEnd && (buf[i + 2] === 32 || buf[i + 2] === 9)) {
      i += 3;
      while (i < lineEnd && (buf[i] === 32 || buf[i] === 9)) i += 1;
      let s = i;
      while (i < lineEnd && buf[i] !== 32 && buf[i] !== 9) i += 1;
      const u = parseFloatFast(buf, s, i);

      while (i < lineEnd && (buf[i] === 32 || buf[i] === 9)) i += 1;
      s = i;
      while (i < lineEnd && buf[i] !== 32 && buf[i] !== 9) i += 1;
      const v = parseFloatFast(buf, s, i);

      uvList.push2(u, v);
      return;
    }

    // 'f ' or 'f\t'
    if (c0 === 102 && (c1 === 32 || c1 === 9)) {
      if (!current) throw new Error('Face before usemtl.');
      const posCount = posList.length / 3;
      const uvCount = uvList.length >>> 1;
      i += 2;
      let fLen = 0;
      while (i < lineEnd) {
        while (i < lineEnd && (buf[i] === 32 || buf[i] === 9)) i += 1;
        if (i >= lineEnd) break;
        const tokStart = i;
        while (i < lineEnd && buf[i] !== 32 && buf[i] !== 9) i += 1;
        const tokEnd = i;

        // Parse vi[/ti[/ni]]
        let slash1 = tokStart;
        while (slash1 < tokEnd && buf[slash1] !== 47) slash1 += 1;
        const rawVi = parseIntFast(buf, tokStart, slash1);
        const vi = rawVi < 0 ? posCount + rawVi : rawVi - 1;

        let ti: number;
        if (slash1 >= tokEnd || slash1 + 1 >= tokEnd || buf[slash1 + 1] === 47) {
          ti = ensureFallbackUv();
        } else {
          let slash2 = slash1 + 1;
          while (slash2 < tokEnd && buf[slash2] !== 47) slash2 += 1;
          const rawTi = parseIntFast(buf, slash1 + 1, slash2);
          ti = rawTi < 0 ? uvCount + rawTi : rawTi - 1;
          if (ti < 0 || ti >= uvCount) ti = ensureFallbackUv();
        }

        if (fLen < 64) {
          faceVi[fLen] = vi;
          faceTi[fLen] = ti;
          fLen += 1;
        }
      }
      const corners = current.corners;
      const v0 = faceVi[0];
      const t0 = faceTi[0];
      for (let k = 1; k < fLen - 1; k += 1) {
        corners.push6(v0, t0, faceVi[k], faceTi[k], faceVi[k + 1], faceTi[k + 1]);
      }
      return;
    }

    // 'mtllib ' / 'usemtl ' (rare lines, safe to slice string)
    if (c0 === 109 && lineEnd - i > 7) { // 'm'
      const line = buf.toString('utf8', i, lineEnd);
      if (line.startsWith('mtllib ') || line.startsWith('mtllib\t')) {
        readMtl(path.resolve(dir, line.slice(7).trim()), dir, mtl);
      }
      return;
    }
    if (c0 === 117 && lineEnd - i > 7) { // 'u'
      const line = buf.toString('utf8', i, lineEnd);
      if (line.startsWith('usemtl ') || line.startsWith('usemtl\t')) {
        const name = line.slice(7).trim();
        current = groups.get(name) ?? null;
        if (!current) {
          const imagePath = mtl.get(name);
          if (!imagePath) throw new Error(`Material ${name} has no map_Kd.`);
          current = { name, image: { key: imagePath, filePath: imagePath }, corners: new GrowableUint32(65536) };
          groups.set(name, current);
        }
      }
    }
  };

  try {
    while (true) {
      const bytesRead = fs.readSync(fd, readBuf, 0, chunkSize, null);
      if (bytesRead === 0) break;
      const buf = leftover.length > 0
        ? Buffer.concat([leftover, readBuf.subarray(0, bytesRead)])
        : readBuf.subarray(0, bytesRead);
      let lineStart = 0;
      const len = buf.length;
      for (let pos = 0; pos < len; pos += 1) {
        if (buf[pos] === 10) { // '\n'
          processLine(buf, lineStart, pos);
          lineStart = pos + 1;
        }
      }
      leftover = lineStart < len ? Buffer.from(buf.subarray(lineStart)) : Buffer.alloc(0);
    }
    if (leftover.length > 0) {
      processLine(leftover, 0, leftover.length);
    }
  } finally {
    fs.closeSync(fd);
  }

  const outGroups: MaterialGroup[] = [];
  for (const g of groups.values()) {
    if (!g.corners.length) continue;
    outGroups.push({
      name: g.name,
      image: g.image,
      corners: g.corners.finish(),
    });
  }
  const positions = posList.finish();
  let resolvedUp: 'z' | 'y';
  if (up === 'auto') {
    let minX = Infinity, minY = Infinity, minZ = Infinity;
    let maxX = -Infinity, maxY = -Infinity, maxZ = -Infinity;
    for (let i = 0; i < positions.length; i += 3) {
      const x = positions[i], y = positions[i + 1], z = positions[i + 2];
      if (x < minX) minX = x; if (x > maxX) maxX = x;
      if (y < minY) minY = y; if (y > maxY) maxY = y;
      if (z < minZ) minZ = z; if (z > maxZ) maxZ = z;
    }
    resolvedUp = inferUpAxisFromBounds(maxX - minX, maxY - minY, maxZ - minZ, 'z');
  } else {
    resolvedUp = up;
  }
  if (resolvedUp === 'y') rotateYUpToZUpInPlace(positions);

  return {
    positions,
    uvs: uvList.finish(),
    groups: outGroups,
  };
}
