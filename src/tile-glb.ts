import { Document, NodeIO } from '@gltf-transform/core';
import { KHRMaterialsUnlit, KHRTextureBasisu } from '@gltf-transform/extensions';
import { draco } from '@gltf-transform/functions';
import type { BakedMesh, MeshData, TileGroups } from './types.js';
import { repackIslands, type RawImageCache } from './atlas.js';
import type { KtxPool } from './ktx2.js';
import { gltfPosition } from './enu.js';
import { encodeRawRaster, rasterQuality, type TextureSettings } from './texture.js';

export async function buildTile(
  nodeIo: NodeIO,
  mesh: MeshData,
  groups: TileGroups,
  texLimit: number,
  ktxPool: KtxPool | null,
  imageCache: RawImageCache,
  vZero: 'top' | 'bottom',
  outputUp: 'y' | 'z' = 'y',
  texture?: TextureSettings,
  level = 0,
  maxLevel = 0,
): Promise<Buffer> {
  const doc = new Document();
  const buffer = doc.createBuffer();
  const unlit = doc.createExtension(KHRMaterialsUnlit).createUnlit();
  const scene = doc.createScene();
  const node = doc.createNode();
  const outMesh = doc.createMesh();
  scene.addChild(node);
  node.setMesh(outMesh);

  const baked = await repackIslands(mesh, groups, texLimit, imageCache, texLimit >= 4096, vZero);
  let imageData: Uint8Array;
  let mimeType: string;
  if (ktxPool && texture?.format === 'ktx2') {
    doc.createExtension(KHRTextureBasisu).setRequired(true);
    const rgba = new Uint8Array(baked.width * baked.height * 4);
    for (let i = 0, s = 0, d = 0; i < baked.width * baked.height; i += 1, s += 3, d += 4) {
      rgba[d] = baked.pixels[s];
      rgba[d + 1] = baked.pixels[s + 1];
      rgba[d + 2] = baked.pixels[s + 2];
      rgba[d + 3] = 255;
    }
    imageData = await ktxPool.encode(rgba, baked.width, baked.height);
    mimeType = 'image/ktx2';
  } else {
    const format = texture?.format === 'webp' ? 'webp' : 'jpeg';
    const quality = texture ? rasterQuality(texture, level, maxLevel) : 75;
    imageData = await encodeRawRaster(baked.pixels, baked.width, baked.height, 3, format, quality, texture?.maxSize ?? 0);
    mimeType = format === 'webp' ? 'image/webp' : 'image/jpeg';
  }

  addBakedPrimitive(doc, buffer, outMesh, unlit, baked, outputUp, imageData, mimeType);
  await doc.transform(draco({ method: 'edgebreaker', quantizePosition: 16, quantizeTexcoord: 12 }));
  return Buffer.from(await nodeIo.writeBinary(doc));
}

function addBakedPrimitive(
  doc: Document,
  buffer: ReturnType<Document['createBuffer']>,
  outMesh: ReturnType<Document['createMesh']>,
  unlit: ReturnType<KHRMaterialsUnlit['createUnlit']>,
  baked: BakedMesh,
  outputUp: 'y' | 'z',
  imageData: Uint8Array,
  mimeType: string,
): void {
  const glPositions = new Float32Array(baked.positions.length);
  for (let i = 0; i < baked.positions.length; i += 3) {
    const [gx, gy, gz] = gltfPosition(outputUp, baked.positions[i], baked.positions[i + 1], baked.positions[i + 2]);
    glPositions[i] = gx;
    glPositions[i + 1] = gy;
    glPositions[i + 2] = gz;
  }
  const prim = doc.createPrimitive();
  prim.setAttribute('POSITION', doc.createAccessor().setType('VEC3').setArray(glPositions).setBuffer(buffer));
  prim.setAttribute('TEXCOORD_0', doc.createAccessor().setType('VEC2').setArray(baked.uvs).setBuffer(buffer));
  prim.setIndices(doc.createAccessor().setType('SCALAR').setArray(baked.indices).setBuffer(buffer));
  const material = doc.createMaterial().setDoubleSided(true).setMetallicFactor(0).setRoughnessFactor(1);
  material.setExtension('KHR_materials_unlit', unlit);
  const texture = doc.createTexture('baseColor');
  texture.setImage(imageData);
  texture.setMimeType(mimeType);
  material.setBaseColorTexture(texture);
  const textureInfo = material.getBaseColorTextureInfo();
  if (!textureInfo) throw new Error('Base color texture was not attached.');
  textureInfo.setWrapS(33071);
  textureInfo.setWrapT(33071);
  textureInfo.setMinFilter(9729);
  textureInfo.setMagFilter(9729);
  prim.setMaterial(material);
  outMesh.addPrimitive(prim);
}
