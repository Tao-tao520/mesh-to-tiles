import sharp from 'sharp';
import type { BakedMesh, ImageSource, MeshData, TileGroups } from './types.js';
import { groupPositions, groupUvs } from './partition.js';

export interface RawImage {
  /** Raw RGB pixels (3 bytes per pixel), width * height * 3. */
  data: Uint8Array;
  width: number;
  height: number;
}

export type RawImageCache = Map<string, Promise<RawImage>>;

export interface SharedRawImage {
  buffer: SharedArrayBuffer;
  width: number;
  height: number;
}

interface Island {
  groupIndex: number;
  image: RawImage;
  tris: number[];
  uShift: number;
  vShift: number;
  wrapClamp: boolean;
  left: number;
  top: number;
  w: number;
  h: number;
  dx: number;
  dy: number;
  dw: number;
  dh: number;
}

export function loadRaw(cache: RawImageCache, source: ImageSource, full: boolean): Promise<RawImage> {
  const key = full ? `full:${source.key}` : source.key;
  const cached = cache.get(key);
  if (cached) return cached;
  const promise = (async () => {
    const input = source.buffer ?? source.filePath;
    if (!input) throw new Error(`Image source ${source.key} has neither buffer nor filePath.`);
    let pipeline = sharp(input).removeAlpha().toColourspace('srgb');
    if (!full) pipeline = pipeline.resize(2048, 2048, { fit: 'inside', withoutEnlargement: true });
    const decoded = await pipeline.raw().toBuffer({ resolveWithObject: true });
    return { data: decoded.data, width: decoded.info.width, height: decoded.info.height };
  })();
  cache.set(key, promise);
  return promise;
}

/**
 * Decode an ImageSource directly into a SharedArrayBuffer (RGB, 3 bytes/pixel)
 * so all worker threads can read source textures with zero copying.
 */
export async function decodeImageToShared(source: ImageSource, maxDim: number): Promise<SharedRawImage> {
  const input = source.buffer ?? source.filePath;
  if (!input) throw new Error(`Image source ${source.key} has neither buffer nor filePath.`);
  let pipeline = sharp(input).removeAlpha().toColourspace('srgb');
  if (maxDim > 0) pipeline = pipeline.resize(maxDim, maxDim, { fit: 'inside', withoutEnlargement: true });
  const decoded = await pipeline.raw().toBuffer({ resolveWithObject: true });
  const sab = new SharedArrayBuffer(decoded.data.byteLength);
  new Uint8Array(sab).set(decoded.data);
  return { buffer: sab, width: decoded.info.width, height: decoded.info.height };
}

function wrapMod(n: number, m: number): number {
  const r = n % m;
  return r < 0 ? r + m : r;
}

// Reusable per-thread union-find scratch buffers to avoid allocations and Map overhead.
let ufParent = new Int32Array(0);
let ufStamp = new Int32Array(0);
let ufGen = 0;

function ensureUf(size: number): void {
  if (ufParent.length < size) {
    const next = Math.max(size, ufParent.length * 2, 4096);
    ufParent = new Int32Array(next);
    ufStamp = new Int32Array(next);
    ufGen = 0;
  }
  ufGen += 1;
  if (ufGen >= 0x7fffffff) {
    ufStamp.fill(0);
    ufGen = 1;
  }
}

function ufFind(id: number): number {
  if (ufStamp[id] !== ufGen) {
    ufStamp[id] = ufGen;
    ufParent[id] = id;
    return id;
  }
  let root = id;
  while (ufParent[root] !== root) root = ufParent[root];
  let cursor = id;
  while (cursor !== root) {
    const next = ufParent[cursor];
    ufParent[cursor] = root;
    cursor = next;
  }
  return root;
}

function ufUnion(a: number, b: number): void {
  const ra = ufFind(a);
  const rb = ufFind(b);
  if (ra !== rb) ufParent[rb] = ra;
}

/**
 * Synchronous, zero-corner-object UV island repacker for worker threads
 * where all source images are already pre-decoded in memory / SharedArrayBuffer.
 */
export function repackIslandsSync(
  mesh: MeshData,
  groups: Iterable<[number, ArrayLike<number>]>,
  size: number,
  groupImages: RawImage[],
  vZero: 'top' | 'bottom',
): BakedMesh {
  const islands: Omit<Island, 'dx' | 'dy' | 'dw' | 'dh'>[] = [];

  for (const [groupIndex, triIds] of groups) {
    const triCount = triIds.length;
    if (triCount === 0) continue;
    const group = mesh.groups[groupIndex];
    const srcUv = groupUvs(mesh, group);
    const separate = !group.positions;
    const cornersArr = group.corners;
    const uvCount = srcUv.length >>> 1;
    ensureUf(uvCount + 1);

    // 1. Union-find connected UV islands without allocating Corner objects.
    for (let idx = 0; idx < triCount; idx += 1) {
      const base = triIds[idx] * 6;
      const t0 = separate ? cornersArr[base + 1] : cornersArr[base];
      const t1 = separate ? cornersArr[base + 3] : cornersArr[base + 2];
      const t2 = separate ? cornersArr[base + 5] : cornersArr[base + 4];
      ufUnion(t0, t1);
      ufUnion(t1, t2);
    }

    // 2. Group triangles by island root and compute UV bounding boxes.
    const grouped = new Map<number, { u0: number; u1: number; v0: number; v1: number; tris: number[] }>();
    for (let idx = 0; idx < triCount; idx += 1) {
      const tri = triIds[idx];
      const base = tri * 6;
      const t0 = separate ? cornersArr[base + 1] : cornersArr[base];
      const t1 = separate ? cornersArr[base + 3] : cornersArr[base + 2];
      const t2 = separate ? cornersArr[base + 5] : cornersArr[base + 4];
      const root = ufFind(t0);
      let box = grouped.get(root);
      if (!box) {
        box = { u0: Infinity, u1: -Infinity, v0: Infinity, v1: -Infinity, tris: [] };
        grouped.set(root, box);
      }
      box.tris.push(tri);
      const u0 = srcUv[t0 * 2], v0 = srcUv[t0 * 2 + 1];
      const u1 = srcUv[t1 * 2], v1 = srcUv[t1 * 2 + 1];
      const u2 = srcUv[t2 * 2], v2 = srcUv[t2 * 2 + 1];
      if (u0 < box.u0) box.u0 = u0;
      if (u0 > box.u1) box.u1 = u0;
      if (v0 < box.v0) box.v0 = v0;
      if (v0 > box.v1) box.v1 = v0;
      if (u1 < box.u0) box.u0 = u1;
      if (u1 > box.u1) box.u1 = u1;
      if (v1 < box.v0) box.v0 = v1;
      if (v1 > box.v1) box.v1 = v1;
      if (u2 < box.u0) box.u0 = u2;
      if (u2 > box.u1) box.u1 = u2;
      if (v2 < box.v0) box.v0 = v2;
      if (v2 > box.v1) box.v1 = v2;
    }

    const image = groupImages[groupIndex];
    for (const box of grouped.values()) {
      const pad = 2;
      const uSpan = box.u1 - box.u0;
      const vSpan = box.v1 - box.v0;
      const wrapClamp = uSpan > 1.5 || vSpan > 1.5;
      const uShift = wrapClamp ? 0 : Math.floor(box.u0);
      const vShift = wrapClamp ? 0 : Math.floor(box.v0);
      let left: number;
      let right: number;
      let top: number;
      let bottom: number;
      if (wrapClamp) {
        left = 0;
        right = image.width;
        top = 0;
        bottom = image.height;
      } else {
        const su0 = box.u0 - uShift;
        const su1 = box.u1 - uShift;
        const sv0 = box.v0 - vShift;
        const sv1 = box.v1 - vShift;
        const vTop = vZero === 'top' ? sv0 : 1 - sv1;
        const vBottom = vZero === 'top' ? sv1 : 1 - sv0;
        left = Math.floor(su0 * image.width) - pad;
        right = Math.ceil(su1 * image.width) + pad;
        top = Math.floor(vTop * image.height) - pad;
        bottom = Math.ceil(vBottom * image.height) + pad;
        if (su0 >= 0 && su1 <= 1) {
          left = Math.max(0, left);
          right = Math.min(image.width, right);
        }
        if (vTop >= 0 && vBottom <= 1) {
          top = Math.max(0, top);
          bottom = Math.min(image.height, bottom);
        }
        if (right <= left) right = left + 1;
        if (bottom <= top) bottom = top + 1;
      }
      islands.push({
        groupIndex,
        image,
        tris: box.tris,
        uShift,
        vShift,
        wrapClamp,
        left,
        top,
        w: right - left,
        h: bottom - top,
      });
    }
  }

  let actualSize = size;
  let placed: Island[] | null = null;

  // Lossless shrink-to-fit: if all UV islands fit at 1:1 native resolution into a smaller
  // power-of-2 atlas, shrink the atlas to avoid encoding huge empty black regions.
  let maxDim = 1;
  let totalArea = 0;
  for (let i = 0; i < islands.length; i += 1) {
    const iw = islands[i].w;
    const ih = islands[i].h;
    if (iw > maxDim) maxDim = iw;
    if (ih > maxDim) maxDim = ih;
    totalArea += (iw + 2) * (ih + 2);
  }
  const minEst = Math.max(64, nextPow2(Math.max(maxDim + 2, Math.ceil(Math.sqrt(totalArea * 1.15)))));
  for (let cand = minEst; cand < size; cand *= 2) {
    const trial = packRects(islands, cand, 1);
    if (trial) {
      placed = trial;
      actualSize = cand;
      break;
    }
  }

  if (!placed) {
    placed = packToFit(islands, size);
    if (!placed) {
      const merged = mergeByGroup(islands);
      placed = packToFit(merged, size);
      if (!placed) {
        throw new Error(`Could not pack UV islands (${islands.length} charts, ${merged.length} textures, atlas ${size}).`);
      }
    }
  }

  const pixels = new Uint8Array(actualSize * actualSize * 3);
  // Pre-count total triangle indices for pre-sized typed array output.
  let totalTris = 0;
  for (let i = 0; i < placed.length; i += 1) totalTris += placed[i].tris.length;
  const indices = new Uint32Array(totalTris * 3);
  const positions: number[] = [];
  const uvs: number[] = [];
  let idxCursor = 0;
  const invSize = 1 / actualSize;

  for (let p = 0; p < placed.length; p += 1) {
    const island = placed[p];
    blitAndDilate(island, pixels, actualSize);

    const group = mesh.groups[island.groupIndex];
    const srcPos = groupPositions(mesh, group);
    const srcUv = groupUvs(mesh, group);
    const separate = !group.positions;
    const cornersArr = group.corners;
    const uvStride = Math.max(1, (srcUv.length >>> 1) + 1);

    // Numeric key dedup (no string allocations).
    const vertMap = new Map<number, number>();
    const imgW = island.image.width;
    const imgH = island.image.height;
    const invW = island.dw / island.w;
    const invH = island.dh / island.h;
    const dx = island.dx;
    const dy = island.dy;
    const left = island.left;
    const top = island.top;
    const wrapClamp = island.wrapClamp;
    const uShift = island.uShift;
    const vShift = island.vShift;
    const isVTop = vZero === 'top';
    const tris = island.tris;

    for (let i = 0; i < tris.length; i += 1) {
      const base = tris[i] * 6;
      for (let k = 0; k < 3; k += 1) {
        const vi = cornersArr[base + k * 2];
        const ti = separate ? cornersArr[base + k * 2 + 1] : vi;
        const vKey = separate ? vi * uvStride + ti : vi;
        let idx = vertMap.get(vKey);
        if (idx === undefined) {
          idx = positions.length / 3;
          vertMap.set(vKey, idx);
          const p3 = vi * 3;
          positions.push(srcPos[p3], srcPos[p3 + 1], srcPos[p3 + 2]);
          const t2 = ti * 2;
          const rawU = srcUv[t2];
          const rawV = srcUv[t2 + 1];
          const cu = wrapClamp ? wrapFrac(rawU) : rawU - uShift;
          const cv = wrapClamp ? wrapFrac(rawV) : rawV - vShift;
          const sourceV = isVTop ? cv : 1 - cv;
          const ax = dx + (cu * imgW - left) * invW;
          const ay = dy + (sourceV * imgH - top) * invH;
          uvs.push(ax * invSize, ay * invSize);
        }
        indices[idxCursor] = idx;
        idxCursor += 1;
      }
    }
  }

  return {
    positions: Float32Array.from(positions),
    uvs: Float32Array.from(uvs),
    indices,
    pixels,
    width: actualSize,
    height: actualSize,
  };
}

function nextPow2(n: number): number {
  let p = 1;
  while (p < n) p <<= 1;
  return p;
}

export async function repackIslands(
  mesh: MeshData,
  groups: TileGroups,
  size: number,
  cache: RawImageCache,
  full: boolean,
  vZero: 'top' | 'bottom',
): Promise<BakedMesh> {
  const groupImages: RawImage[] = new Array(mesh.groups.length);
  await Promise.all(
    [...groups.keys()].map(async (groupIndex) => {
      groupImages[groupIndex] = await loadRaw(cache, mesh.groups[groupIndex].image, full);
    }),
  );
  return repackIslandsSync(mesh, groups, size, groupImages, vZero);
}

function wrapFrac(v: number): number {
  const f = v - Math.floor(v);
  return f < 0 ? f + 1 : f;
}

function packToFit(islands: Omit<Island, 'dx' | 'dy' | 'dw' | 'dh'>[], size: number): Island[] | null {
  let maxDim = 1;
  for (let i = 0; i < islands.length; i += 1) {
    if (islands[i].w > maxDim) maxDim = islands[i].w;
    if (islands[i].h > maxDim) maxDim = islands[i].h;
  }
  let scale = Math.min(1, (size - 2) / maxDim);
  for (let attempt = 0; attempt < 32; attempt += 1) {
    const placed = packRects(islands, size, scale);
    if (placed) return placed;
    scale *= 0.8;
  }
  return null;
}

function mergeByGroup(islands: Omit<Island, 'dx' | 'dy' | 'dw' | 'dh'>[]): Omit<Island, 'dx' | 'dy' | 'dw' | 'dh'>[] {
  const grouped = new Map<number, Omit<Island, 'dx' | 'dy' | 'dw' | 'dh'>>();
  for (const island of islands) {
    const acc = grouped.get(island.groupIndex);
    if (!acc) {
      grouped.set(island.groupIndex, {
        groupIndex: island.groupIndex,
        image: island.image,
        tris: [...island.tris],
        uShift: 0,
        vShift: 0,
        wrapClamp: true,
        left: 0,
        top: 0,
        w: island.image.width,
        h: island.image.height,
      });
      continue;
    }
    for (let i = 0; i < island.tris.length; i += 1) acc.tris.push(island.tris[i]);
  }
  return [...grouped.values()];
}

function packRects(islands: Omit<Island, 'dx' | 'dy' | 'dw' | 'dh'>[], size: number, scale: number): Island[] | null {
  const boxes = islands.map((island) => ({
    island,
    w: Math.max(1, Math.ceil(island.w * scale)),
    h: Math.max(1, Math.ceil(island.h * scale)),
  }));
  boxes.sort((a, b) => b.h - a.h || b.w - a.w);
  const gutter = 2;
  let x = 1;
  let y = 1;
  let rowH = 0;
  const placed: Island[] = [];
  for (let i = 0; i < boxes.length; i += 1) {
    const box = boxes[i];
    if (box.w > size - 2 || box.h > size - 2) return null;
    if (x + box.w + 1 > size) {
      x = 1;
      y += rowH + gutter;
      rowH = 0;
    }
    if (y + box.h + 1 > size) return null;
    placed.push({ ...box.island, dx: x, dy: y, dw: box.w, dh: box.h });
    x += box.w + gutter;
    if (box.h > rowH) rowH = box.h;
  }
  return placed;
}

function blitAndDilate(island: Island, pixels: Uint8Array, size: number): void {
  const { image, left, top, w, h, dx, dy, dw, dh } = island;
  const srcW = image.width;
  const srcH = image.height;
  const src = image.data;
  const inBounds = left >= 0 && top >= 0 && left + w <= srcW && top + h <= srcH;

  if (inBounds && dw === w && dh === h) {
    // Ultra-fast 1:1 row memcpy path (no per-pixel math).
    const rowBytes = dw * 3;
    for (let y = 0; y < dh; y += 1) {
      const srcOff = ((top + y) * srcW + left) * 3;
      const dstOff = ((dy + y) * size + dx) * 3;
      pixels.set(src.subarray(srcOff, srcOff + rowBytes), dstOff);
    }
  } else {
    const scaleX = w / dw;
    const scaleY = h / dh;
    const downsample = scaleX > 1.25 || scaleY > 1.25;

    if (downsample) {
      if (inBounds) {
        for (let y = 0; y < dh; y += 1) {
          const destRow = (dy + y) * size + dx;
          const sy0 = top + ((y * scaleY) | 0);
          const sy1 = Math.min(srcH, Math.max(sy0 + 1, top + (((y + 1) * scaleY) | 0)));
          const yStep = Math.max(1, (sy1 - sy0) >> 2);
          for (let x = 0; x < dw; x += 1) {
            const sx0 = left + ((x * scaleX) | 0);
            const sx1 = Math.min(srcW, Math.max(sx0 + 1, left + (((x + 1) * scaleX) | 0)));
            const xStep = Math.max(1, (sx1 - sx0) >> 2);
            let r = 0;
            let g = 0;
            let b = 0;
            let count = 0;
            for (let sy = sy0; sy < sy1; sy += yStep) {
              const rowOff = sy * srcW;
              for (let sx = sx0; sx < sx1; sx += xStep) {
                const si = (rowOff + sx) * 3;
                r += src[si];
                g += src[si + 1];
                b += src[si + 2];
                count += 1;
              }
            }
            const di = (destRow + x) * 3;
            const inv = 1 / count;
            pixels[di] = (r * inv + 0.5) | 0;
            pixels[di + 1] = (g * inv + 0.5) | 0;
            pixels[di + 2] = (b * inv + 0.5) | 0;
          }
        }
      } else {
        for (let y = 0; y < dh; y += 1) {
          const destRow = (dy + y) * size + dx;
          const sy0 = top + Math.floor(y * scaleY);
          const sy1 = Math.max(sy0 + 1, top + Math.floor((y + 1) * scaleY));
          const yStep = Math.max(1, (sy1 - sy0) >> 2);
          for (let x = 0; x < dw; x += 1) {
            const sx0 = left + Math.floor(x * scaleX);
            const sx1 = Math.max(sx0 + 1, left + Math.floor((x + 1) * scaleX));
            const xStep = Math.max(1, (sx1 - sx0) >> 2);
            let r = 0;
            let g = 0;
            let b = 0;
            let count = 0;
            for (let sy = sy0; sy < sy1; sy += yStep) {
              const wy = wrapMod(sy, srcH) * srcW;
              for (let sx = sx0; sx < sx1; sx += xStep) {
                const si = (wy + wrapMod(sx, srcW)) * 3;
                r += src[si];
                g += src[si + 1];
                b += src[si + 2];
                count += 1;
              }
            }
            const di = (destRow + x) * 3;
            const inv = 1 / count;
            pixels[di] = (r * inv + 0.5) | 0;
            pixels[di + 1] = (g * inv + 0.5) | 0;
            pixels[di + 2] = (b * inv + 0.5) | 0;
          }
        }
      }
    } else if (inBounds) {
      const maxX = srcW - 1;
      const maxY = srcH - 1;
      for (let y = 0; y < dh; y += 1) {
        const destRow = (dy + y) * size + dx;
        const fy = top + (y + 0.5) * scaleY - 0.5;
        let y0 = fy < 0 ? 0 : fy | 0;
        let y1 = y0 < maxY ? y0 + 1 : maxY;
        const ty = fy < 0 ? 0 : fy - y0;
        const ity = 1 - ty;
        const wy0 = y0 * srcW;
        const wy1 = y1 * srcW;
        for (let x = 0; x < dw; x += 1) {
          const fx = left + (x + 0.5) * scaleX - 0.5;
          let x0 = fx < 0 ? 0 : fx | 0;
          let x1 = x0 < maxX ? x0 + 1 : maxX;
          const tx = fx < 0 ? 0 : fx - x0;
          const itx = 1 - tx;
          const i00 = (wy0 + x0) * 3;
          const i10 = (wy0 + x1) * 3;
          const i01 = (wy1 + x0) * 3;
          const i11 = (wy1 + x1) * 3;
          const w00 = itx * ity;
          const w10 = tx * ity;
          const w01 = itx * ty;
          const w11 = tx * ty;
          const di = (destRow + x) * 3;
          pixels[di] = (src[i00] * w00 + src[i10] * w10 + src[i01] * w01 + src[i11] * w11 + 0.5) | 0;
          pixels[di + 1] = (src[i00 + 1] * w00 + src[i10 + 1] * w10 + src[i01 + 1] * w01 + src[i11 + 1] * w11 + 0.5) | 0;
          pixels[di + 2] = (src[i00 + 2] * w00 + src[i10 + 2] * w10 + src[i01 + 2] * w01 + src[i11 + 2] * w11 + 0.5) | 0;
        }
      }
    } else {
      for (let y = 0; y < dh; y += 1) {
        const destRow = (dy + y) * size + dx;
        const fy = top + (y + 0.5) * scaleY - 0.5;
        const y0 = Math.floor(fy);
        const y1 = y0 + 1;
        const ty = fy - y0;
        const wy0 = wrapMod(y0, srcH) * srcW;
        const wy1 = wrapMod(y1, srcH) * srcW;
        const ity = 1 - ty;
        for (let x = 0; x < dw; x += 1) {
          const fx = left + (x + 0.5) * scaleX - 0.5;
          const x0 = Math.floor(fx);
          const x1 = x0 + 1;
          const tx = fx - x0;
          const itx = 1 - tx;
          const wx0 = wrapMod(x0, srcW);
          const wx1 = wrapMod(x1, srcW);
          const i00 = (wy0 + wx0) * 3;
          const i10 = (wy0 + wx1) * 3;
          const i01 = (wy1 + wx0) * 3;
          const i11 = (wy1 + wx1) * 3;
          const w00 = itx * ity;
          const w10 = tx * ity;
          const w01 = itx * ty;
          const w11 = tx * ty;
          const di = (destRow + x) * 3;
          pixels[di] = (src[i00] * w00 + src[i10] * w10 + src[i01] * w01 + src[i11] * w11 + 0.5) | 0;
          pixels[di + 1] = (src[i00 + 1] * w00 + src[i10 + 1] * w10 + src[i01 + 1] * w01 + src[i11 + 1] * w11 + 0.5) | 0;
          pixels[di + 2] = (src[i00 + 2] * w00 + src[i10 + 2] * w10 + src[i01 + 2] * w01 + src[i11 + 2] * w11 + 0.5) | 0;
        }
      }
    }
  }

  // 1px edge dilation into the gutter to eliminate black mipmap seams.
  const rowBytes = dw * 3;
  if (dy > 0) {
    const srcOff = (dy * size + dx) * 3;
    const dstOff = ((dy - 1) * size + dx) * 3;
    pixels.set(pixels.subarray(srcOff, srcOff + rowBytes), dstOff);
  }
  if (dy + dh < size) {
    const srcOff = ((dy + dh - 1) * size + dx) * 3;
    const dstOff = ((dy + dh) * size + dx) * 3;
    pixels.set(pixels.subarray(srcOff, srcOff + rowBytes), dstOff);
  }
  const hasLeft = dx > 0;
  const hasRight = dx + dw < size;
  const yStart = Math.max(0, dy - 1);
  const yEnd = Math.min(size - 1, dy + dh);
  for (let py = yStart; py <= yEnd; py += 1) {
    const sy = py < dy ? dy : py >= dy + dh ? dy + dh - 1 : py;
    if (hasLeft) {
      const si = (sy * size + dx) * 3;
      const di = (py * size + dx - 1) * 3;
      pixels[di] = pixels[si];
      pixels[di + 1] = pixels[si + 1];
      pixels[di + 2] = pixels[si + 2];
    }
    if (hasRight) {
      const si = (sy * size + dx + dw - 1) * 3;
      const di = (py * size + dx + dw) * 3;
      pixels[di] = pixels[si];
      pixels[di + 1] = pixels[si + 1];
      pixels[di + 2] = pixels[si + 2];
    }
  }
}
