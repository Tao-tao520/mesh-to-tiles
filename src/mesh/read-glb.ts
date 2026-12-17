import fs from 'node:fs';
import type { Node as GltfNode, NodeIO, Primitive, Texture } from '@gltf-transform/core';
import type { ImageSource, MaterialGroup, MeshData } from '../types.js';
import { inferUpAxisFromBounds, rotateYUpToZUpInPlace } from './read-obj.js';

function primitiveTriangles(prim: Primitive, vertexCount: number): number[] {
  const idx = prim.getIndices();
  const raw = idx?.getArray();
  const mode = prim.getMode();
  const count = raw ? raw.length : vertexCount;
  const at = (i: number) => (raw ? raw[i] : i);
  const out: number[] = [];
  if (mode === 4) {
    for (let i = 0; i + 2 < count; i += 3) out.push(at(i), at(i + 1), at(i + 2));
  } else if (mode === 5) {
    for (let i = 0; i + 2 < count; i += 1) {
      const a = at(i);
      const b = at(i + 1);
      const c = at(i + 2);
      if (a === b || b === c || a === c) continue;
      if (i % 2 === 0) out.push(a, b, c);
      else out.push(b, a, c);
    }
  } else if (mode === 6) {
    const first = at(0);
    for (let i = 1; i + 1 < count; i += 1) out.push(first, at(i), at(i + 1));
  }
  return out;
}

function detectCesiumRtc(glbPath: string): boolean {
  try {
    const fd = fs.openSync(glbPath, 'r');
    try {
      const header = Buffer.alloc(20);
      if (fs.readSync(fd, header, 0, 20, 0) < 20) return false;
      if (header.toString('ascii', 0, 4) === 'glTF') {
        const jsonLen = Math.min(header.readUInt32LE(12), 1024 * 1024);
        const jsonBuf = Buffer.alloc(jsonLen);
        fs.readSync(fd, jsonBuf, 0, jsonLen, 20);
        return jsonBuf.includes('CESIUM_RTC');
      }
      const head = Buffer.alloc(65536);
      const n = fs.readSync(fd, head, 0, head.length, 0);
      return head.subarray(0, n).includes('CESIUM_RTC');
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    return false;
  }
}

export async function readGlb(glbPath: string, nodeIo: NodeIO, up: 'auto' | 'z' | 'y' = 'auto'): Promise<MeshData> {
  const doc = await nodeIo.read(glbPath);
  const groups: MaterialGroup[] = [];
  const texSources = new Map<Texture, ImageSource>();
  let texSeq = 0;
  let groupIndex = 0;

  let minX = Infinity, minY = Infinity, minZ = Infinity;
  let maxX = -Infinity, maxY = -Infinity, maxZ = -Infinity;

  const getTextureSource = (texture: Texture): ImageSource | null => {
    const existing = texSources.get(texture);
    if (existing) return existing;
    const image = texture.getImage();
    if (!image) return null;
    const source: ImageSource = {
      key: `glb-tex-${texSeq}`,
      buffer: Buffer.from(image),
    };
    texSeq += 1;
    texSources.set(texture, source);
    return source;
  };

  const addPrimitive = (prim: Primitive, matrix: readonly number[] | null): void => {
    const posAcc = prim.getAttribute('POSITION');
    const uvAcc = prim.getAttribute('TEXCOORD_0');
    const texture = prim.getMaterial()?.getBaseColorTexture();
    if (!posAcc || !uvAcc || !texture) return;
    const imageSource = getTextureSource(texture);
    if (!imageSource) return;
    const src = posAcc.getArray();
    const uv = uvAcc.getArray();
    if (!src || !uv) return;
    const vertexCount = src.length / 3;
    const tris = primitiveTriangles(prim, vertexCount);
    if (!tris.length) return;

    const positions = new Float32Array(src.length);
    if (matrix) {
      const m0 = matrix[0], m1 = matrix[1], m2 = matrix[2];
      const m4 = matrix[4], m5 = matrix[5], m6 = matrix[6];
      const m8 = matrix[8], m9 = matrix[9], m10 = matrix[10];
      const m12 = matrix[12], m13 = matrix[13], m14 = matrix[14];
      for (let i = 0; i < src.length; i += 3) {
        const vx = src[i];
        const vy = src[i + 1];
        const vz = src[i + 2];
        const wx = m0 * vx + m4 * vy + m8 * vz + m12;
        const wy = m1 * vx + m5 * vy + m9 * vz + m13;
        const wz = m2 * vx + m6 * vy + m10 * vz + m14;
        positions[i] = wx;
        positions[i + 1] = wy;
        positions[i + 2] = wz;
        if (wx < minX) minX = wx; if (wx > maxX) maxX = wx;
        if (wy < minY) minY = wy; if (wy > maxY) maxY = wy;
        if (wz < minZ) minZ = wz; if (wz > maxZ) maxZ = wz;
      }
    } else {
      for (let i = 0; i < src.length; i += 3) {
        const wx = src[i];
        const wy = src[i + 1];
        const wz = src[i + 2];
        positions[i] = wx;
        positions[i + 1] = wy;
        positions[i + 2] = wz;
        if (wx < minX) minX = wx; if (wx > maxX) maxX = wx;
        if (wy < minY) minY = wy; if (wy > maxY) maxY = wy;
        if (wz < minZ) minZ = wz; if (wz > maxZ) maxZ = wz;
      }
    }

    const uvs = new Float32Array(uv.length);
    for (let i = 0; i < uv.length; i += 1) uvs[i] = uv[i];

    const corners = new Uint32Array(tris.length * 2);
    for (let i = 0; i < tris.length; i += 1) {
      const v = tris[i];
      corners[i * 2] = v;
      corners[i * 2 + 1] = v;
    }

    groups.push({ name: `prim${groupIndex}`, image: imageSource, corners, positions, uvs });
    groupIndex += 1;
  };

  const visitedNodes = new Set<GltfNode>();
  const walkNode = (node: GltfNode): void => {
    if (visitedNodes.has(node)) return;
    visitedNodes.add(node);
    const mesh = node.getMesh();
    if (mesh) {
      const worldMatrix = node.getWorldMatrix();
      for (const prim of mesh.listPrimitives()) addPrimitive(prim, worldMatrix);
    }
    for (const child of node.listChildren()) walkNode(child);
  };

  const scenes = doc.getRoot().listScenes();
  if (scenes.length) {
    for (const scene of scenes) {
      for (const child of scene.listChildren()) walkNode(child);
    }
  }
  if (!groups.length) {
    for (const mesh of doc.getRoot().listMeshes()) {
      for (const prim of mesh.listPrimitives()) addPrimitive(prim, null);
    }
  }

  let resolvedUp: 'z' | 'y';
  if (up === 'auto') {
    const hasRtc = detectCesiumRtc(glbPath);
    resolvedUp = inferUpAxisFromBounds(maxX - minX, maxY - minY, maxZ - minZ, 'y', hasRtc);
  } else {
    resolvedUp = up;
  }
  if (resolvedUp === 'y') {
    for (const group of groups) {
      if (group.positions) rotateYUpToZUpInPlace(group.positions);
    }
  }

  return { positions: null, uvs: null, groups };
}
