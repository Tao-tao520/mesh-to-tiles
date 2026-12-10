import fs from 'node:fs';
import path from 'node:path';
import { parentPort } from 'node:worker_threads';
import { Document, NodeIO } from '@gltf-transform/core';
import { KHRDracoMeshCompression, KHRMaterialsUnlit, KHRTextureBasisu } from '@gltf-transform/extensions';
import { draco } from '@gltf-transform/functions';
import draco3d from 'draco3dgltf';
import sharp from 'sharp';
import { gltfPosition } from './enu.js';
import { encodeRawRaster, rasterQuality, type TextureSettings } from './texture.js';
import { encodeRgbToKtx2 } from './basis-encode.js';
import { simplifyMesh } from './simplify.js';

interface TileWorkerJob {
  id: number;
  positions: ArrayBuffer;
  uvs: ArrayBuffer;
  indices: ArrayBuffer;
  pixels: ArrayBuffer;
  width: number;
  height: number;
  dest: string;
  outputUp: 'y' | 'z';
  texture: TextureSettings;
  level: number;
  maxLevel: number;
  simplifyCellSize: number;
}

if (!parentPort) throw new Error('tile-worker must be started as a worker.');

sharp.concurrency(1);

let ioPromise: Promise<NodeIO> | null = null;
function getIo(): Promise<NodeIO> {
  if (!ioPromise) {
    ioPromise = (async () => new NodeIO()
      .registerExtensions([KHRDracoMeshCompression, KHRMaterialsUnlit, KHRTextureBasisu])
      .registerDependencies({
        'draco3d.encoder': await draco3d.createEncoderModule(),
      }))();
  }
  return ioPromise;
}

async function processTile(job: TileWorkerJob): Promise<number> {
  let positions: Float32Array = new Float32Array(job.positions);
  let uvs: Float32Array = new Float32Array(job.uvs);
  let indices: Uint32Array = new Uint32Array(job.indices);
  const pixels = new Uint8Array(job.pixels);

  if (job.simplifyCellSize > 0) {
    const simplified = simplifyMesh(positions, uvs, indices, job.simplifyCellSize);
    positions = simplified.positions;
    uvs = simplified.uvs;
    indices = simplified.indices;
  }

  let imageData: Uint8Array;
  let mimeType: string;
  if (job.texture.format === 'ktx2') {
    imageData = await encodeRgbToKtx2(
      pixels,
      job.width,
      job.height,
      job.texture.ktx2Quality,
      job.texture.ktxLevel,
      job.texture.uastc,
      job.texture.zstdLevel > 0,
    );
    mimeType = 'image/ktx2';
  } else {
    const quality = rasterQuality(job.texture, job.level, job.maxLevel);
    imageData = await encodeRawRaster(pixels, job.width, job.height, 3, job.texture.format, quality, job.texture.maxSize);
    mimeType = job.texture.format === 'webp' ? 'image/webp' : 'image/jpeg';
  }

  const glPositions = new Float32Array(positions.length);
  for (let i = 0; i < positions.length; i += 3) {
    const [gx, gy, gz] = gltfPosition(job.outputUp, positions[i], positions[i + 1], positions[i + 2]);
    glPositions[i] = gx;
    glPositions[i + 1] = gy;
    glPositions[i + 2] = gz;
  }

  const doc = new Document();
  const buffer = doc.createBuffer();
  const unlit = doc.createExtension(KHRMaterialsUnlit).createUnlit();
  if (job.texture.format === 'ktx2') {
    doc.createExtension(KHRTextureBasisu).setRequired(true);
  }
  const scene = doc.createScene();
  const node = doc.createNode();
  const outMesh = doc.createMesh();
  scene.addChild(node);
  node.setMesh(outMesh);

  const prim = doc.createPrimitive();
  prim.setAttribute('POSITION', doc.createAccessor().setType('VEC3').setArray(glPositions).setBuffer(buffer));
  prim.setAttribute('TEXCOORD_0', doc.createAccessor().setType('VEC2').setArray(uvs).setBuffer(buffer));
  prim.setIndices(doc.createAccessor().setType('SCALAR').setArray(indices).setBuffer(buffer));

  const material = doc.createMaterial().setDoubleSided(true).setMetallicFactor(0).setRoughnessFactor(1);
  material.setExtension('KHR_materials_unlit', unlit);
  const texture = doc.createTexture('baseColor').setImage(imageData).setMimeType(mimeType);
  material.setBaseColorTexture(texture);
  const textureInfo = material.getBaseColorTextureInfo();
  if (!textureInfo) throw new Error('Base color texture was not attached.');
  textureInfo.setWrapS(33071);
  textureInfo.setWrapT(33071);
  textureInfo.setMinFilter(9729);
  textureInfo.setMagFilter(9729);
  prim.setMaterial(material);
  outMesh.addPrimitive(prim);

  await doc.transform(draco({ method: 'edgebreaker', quantizePosition: 16, quantizeTexcoord: 12 }));
  const io = await getIo();
  const glb = Buffer.from(await io.writeBinary(doc));
  fs.mkdirSync(path.dirname(job.dest), { recursive: true });
  fs.writeFileSync(job.dest, glb);
  return glb.byteLength;
}

parentPort.on('message', (job: TileWorkerJob) => {
  void processTile(job)
    .then((byteLength) => {
      parentPort?.postMessage({ id: job.id, byteLength });
    })
    .catch((err: unknown) => {
      parentPort?.postMessage({ id: job.id, error: err instanceof Error ? err.message : String(err) });
    });
});
