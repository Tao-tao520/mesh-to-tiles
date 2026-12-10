import type { Node as GltfNode, NodeIO, Primitive, Texture } from '@gltf-transform/core';
import type { ImageSource, MaterialGroup, MeshData } from '../types.js';
import { toZUp } from './read-obj.js';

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

export async function readGlb(glbPath: string, nodeIo: NodeIO, up: 'z' | 'y'): Promise<MeshData> {
  const doc = await nodeIo.read(glbPath);
  const groups: MaterialGroup[] = [];
  const texSources = new Map<Texture, ImageSource>();
  let texSeq = 0;
  let groupIndex = 0;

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
        const [zx, zy, zz] = toZUp(up, wx, wy, wz);
        positions[i] = zx;
        positions[i + 1] = zy;
        positions[i + 2] = zz;
      }
    } else {
      for (let i = 0; i < src.length; i += 3) {
        const [zx, zy, zz] = toZUp(up, src[i], src[i + 1], src[i + 2]);
        positions[i] = zx;
        positions[i + 1] = zy;
        positions[i + 2] = zz;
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

  return { positions: null, uvs: null, groups };
}
