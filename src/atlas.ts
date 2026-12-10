import sharp from 'sharp';
import type { BakedMesh, ImageSource, MeshData, TileGroups } from './types.js';
import { groupPositions, groupUvs } from './partition.js';

export interface RawImage {
  data: Uint8Array;
  width: number;
  height: number;
}

export type RawImageCache = Map<string, Promise<RawImage>>;

interface Corner {
  vi: number;
  ti: number;
  px: number;
  py: number;
  pz: number;
  u: number;
  v: number;
}

interface Island {
  image: RawImage;
  tris: Corner[][];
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
    let pipeline = sharp(input).ensureAlpha();
    if (!full) pipeline = pipeline.resize(2048, 2048, { fit: 'inside', withoutEnlargement: true });
    const decoded = await pipeline.raw().toBuffer({ resolveWithObject: true });
    return { data: decoded.data, width: decoded.info.width, height: decoded.info.height };
  })();
  cache.set(key, promise);
  return promise;
}

function wrapMod(n: number, m: number): number {
  const r = n % m;
  return r < 0 ? r + m : r;
}

export async function repackIslands(
  mesh: MeshData,
  groups: TileGroups,
  size: number,
  cache: RawImageCache,
  full: boolean,
  vZero: 'top' | 'bottom',
): Promise<BakedMesh> {
  const islands: Omit<Island, 'dx' | 'dy' | 'dw' | 'dh'>[] = [];
  for (const [groupIndex, triIds] of groups) {
    const group = mesh.groups[groupIndex];
    const srcPos = groupPositions(mesh, group);
    const srcUv = groupUvs(mesh, group);
    const separate = !group.positions;
    const cornersArr = group.corners;
    const parent = new Map<number, number>();
    const find = (id: number): number => {
      if (!parent.has(id)) parent.set(id, id);
      let root = id;
      while (parent.get(root) !== root) root = parent.get(root) as number;
      let cursor = id;
      while (cursor !== root) {
        const next = parent.get(cursor) as number;
        parent.set(cursor, root);
        cursor = next;
      }
      return root;
    };
    const union = (a: number, b: number) => {
      const ra = find(a);
      const rb = find(b);
      if (ra !== rb) parent.set(rb, ra);
    };
    const tris: Corner[][] = [];
    for (let idx = 0; idx < triIds.length; idx += 1) {
      const tri = triIds[idx];
      const base = tri * 6;
      const c: Corner[] = new Array(3);
      for (let k = 0; k < 3; k += 1) {
        const vi = cornersArr[base + k * 2];
        const ti = separate ? cornersArr[base + k * 2 + 1] : vi;
        const p3 = vi * 3;
        const t2 = ti * 2;
        c[k] = {
          vi,
          ti,
          px: srcPos[p3],
          py: srcPos[p3 + 1],
          pz: srcPos[p3 + 2],
          u: srcUv[t2],
          v: srcUv[t2 + 1],
        };
      }
      union(c[0].ti, c[1].ti);
      union(c[1].ti, c[2].ti);
      tris.push(c);
    }
    const grouped = new Map<number, { u0: number; u1: number; v0: number; v1: number; tris: Corner[][] }>();
    for (let i = 0; i < tris.length; i += 1) {
      const corners = tris[i];
      const id = find(corners[0].ti);
      let box = grouped.get(id);
      if (!box) {
        box = { u0: Infinity, u1: -Infinity, v0: Infinity, v1: -Infinity, tris: [] };
        grouped.set(id, box);
      }
      box.tris.push(corners);
      for (let k = 0; k < 3; k += 1) {
        const u = corners[k].u;
        const v = corners[k].v;
        if (u < box.u0) box.u0 = u;
        if (u > box.u1) box.u1 = u;
        if (v < box.v0) box.v0 = v;
        if (v > box.v1) box.v1 = v;
      }
    }
    const image = await loadRaw(cache, group.image, full);
    for (const box of grouped.values()) {
      const pad = 2;
      const uSpan = box.u1 - box.u0;
      const vSpan = box.v1 - box.v0;
      // Handle UVs outside [0, 1]: shift by integer tile if compact, or clamp to full texture if heavily tiled.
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

  let placed = packToFit(islands, size);
  if (!placed) {
    const merged = mergeByImage(islands);
    placed = packToFit(merged, size);
    if (!placed) {
      throw new Error(`Could not pack UV islands (${islands.length} charts, ${merged.length} textures, atlas ${size}).`);
    }
  }

  const pixels = new Uint8Array(size * size * 3);
  const positions: number[] = [];
  const uvs: number[] = [];
  const indices: number[] = [];

  for (const island of placed) {
    blitAndDilate(island, pixels, size);
    // Deduplicate shared vertices within each island to keep mesh indexed for faster/smaller Draco.
    const vertMap = new Map<string, number>();
    for (let i = 0; i < island.tris.length; i += 1) {
      const corners = island.tris[i];
      for (let k = 0; k < 3; k += 1) {
        const corner = corners[k];
        const vKey = `${corner.vi}:${corner.ti}`;
        let idx = vertMap.get(vKey);
        if (idx === undefined) {
          idx = positions.length / 3;
          vertMap.set(vKey, idx);
          positions.push(corner.px, corner.py, corner.pz);
          let cu = island.wrapClamp ? wrapFrac(corner.u) : corner.u - island.uShift;
          let cv = island.wrapClamp ? wrapFrac(corner.v) : corner.v - island.vShift;
          const sourceV = vZero === 'top' ? cv : 1 - cv;
          const ax = island.dx + ((cu * island.image.width - island.left) / island.w) * island.dw;
          const ay = island.dy + ((sourceV * island.image.height - island.top) / island.h) * island.dh;
          uvs.push(ax / size, ay / size);
        }
        indices.push(idx);
      }
    }
  }

  return {
    positions: Float32Array.from(positions),
    uvs: Float32Array.from(uvs),
    indices: Uint32Array.from(indices),
    pixels,
    width: size,
    height: size,
  };
}

function wrapFrac(v: number): number {
  const f = v - Math.floor(v);
  return f < 0 ? f + 1 : f;
}

function packToFit(islands: Omit<Island, 'dx' | 'dy' | 'dw' | 'dh'>[], size: number): Island[] | null {
  const maxDim = islands.reduce((m, island) => Math.max(m, island.w, island.h), 1);
  let scale = Math.min(1, (size - 2) / maxDim);
  for (let attempt = 0; attempt < 32; attempt += 1) {
    const placed = packRects(islands, size, scale);
    if (placed) return placed;
    scale *= 0.8;
  }
  return null;
}

function mergeByImage(islands: Omit<Island, 'dx' | 'dy' | 'dw' | 'dh'>[]): Omit<Island, 'dx' | 'dy' | 'dw' | 'dh'>[] {
  const grouped = new Map<RawImage, Omit<Island, 'dx' | 'dy' | 'dw' | 'dh'>>();
  for (const island of islands) {
    const acc = grouped.get(island.image);
    if (!acc) {
      grouped.set(island.image, {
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
  // 2px gutter between islands (1px edge dilation per side) to prevent mipmap black bleeding.
  const gutter = 2;
  let x = 1;
  let y = 1;
  let rowH = 0;
  const placed: Island[] = [];
  for (const box of boxes) {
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
  const scaleX = w / dw;
  const scaleY = h / dh;
  const downsample = scaleX > 1.25 || scaleY > 1.25;

  for (let y = 0; y < dh; y += 1) {
    const destRow = (dy + y) * size;
    if (downsample) {
      const sy0 = top + Math.floor(y * scaleY);
      const sy1 = Math.max(sy0 + 1, top + Math.floor((y + 1) * scaleY));
      const yStep = Math.max(1, Math.floor((sy1 - sy0) / 4));
      for (let x = 0; x < dw; x += 1) {
        const sx0 = left + Math.floor(x * scaleX);
        const sx1 = Math.max(sx0 + 1, left + Math.floor((x + 1) * scaleX));
        const xStep = Math.max(1, Math.floor((sx1 - sx0) / 4));
        let r = 0;
        let g = 0;
        let b = 0;
        let count = 0;
        for (let sy = sy0; sy < sy1; sy += yStep) {
          const wy = wrapMod(sy, srcH) * srcW;
          for (let sx = sx0; sx < sx1; sx += xStep) {
            const si = (wy + wrapMod(sx, srcW)) * 4;
            r += src[si];
            g += src[si + 1];
            b += src[si + 2];
            count += 1;
          }
        }
        const di = (destRow + dx + x) * 3;
        pixels[di] = Math.round(r / count);
        pixels[di + 1] = Math.round(g / count);
        pixels[di + 2] = Math.round(b / count);
      }
    } else {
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
        const i00 = (wy0 + wx0) * 4;
        const i10 = (wy0 + wx1) * 4;
        const i01 = (wy1 + wx0) * 4;
        const i11 = (wy1 + wx1) * 4;
        const w00 = itx * ity;
        const w10 = tx * ity;
        const w01 = itx * ty;
        const w11 = tx * ty;
        const di = (destRow + dx + x) * 3;
        pixels[di] = Math.round(src[i00] * w00 + src[i10] * w10 + src[i01] * w01 + src[i11] * w11);
        pixels[di + 1] = Math.round(src[i00 + 1] * w00 + src[i10 + 1] * w10 + src[i01 + 1] * w01 + src[i11 + 1] * w11);
        pixels[di + 2] = Math.round(src[i00 + 2] * w00 + src[i10 + 2] * w10 + src[i01 + 2] * w01 + src[i11 + 2] * w11);
      }
    }
  }

  // 1px edge dilation into the gutter to eliminate black mipmap seams.
  const copyPx = (srcX: number, srcY: number, dstX: number, dstY: number) => {
    if (dstX < 0 || dstX >= size || dstY < 0 || dstY >= size) return;
    const si = (srcY * size + srcX) * 3;
    const di = (dstY * size + dstX) * 3;
    pixels[di] = pixels[si];
    pixels[di + 1] = pixels[si + 1];
    pixels[di + 2] = pixels[si + 2];
  };
  for (let x = 0; x < dw; x += 1) {
    copyPx(dx + x, dy, dx + x, dy - 1);
    copyPx(dx + x, dy + dh - 1, dx + x, dy + dh);
  }
  for (let y = -1; y <= dh; y += 1) {
    const sy = Math.min(dy + dh - 1, Math.max(dy, dy + y));
    copyPx(dx, sy, dx - 1, dy + y);
    copyPx(dx + dw - 1, sy, dx + dw, dy + y);
  }
}
