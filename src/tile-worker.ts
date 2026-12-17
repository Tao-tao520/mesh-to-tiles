import fs from 'node:fs';
import path from 'node:path';
import { parentPort, workerData } from 'node:worker_threads';
import { Document, Logger, NodeIO } from '@gltf-transform/core';
import { EXTMeshoptCompression, KHRDracoMeshCompression, KHRMaterialsUnlit, KHRMeshQuantization, KHRTextureBasisu } from '@gltf-transform/extensions';
import { draco, meshopt } from '@gltf-transform/functions';
import draco3d from 'draco3dgltf';
import { MeshoptEncoder } from 'meshoptimizer';
import sharp from 'sharp';
import { gltfPosition } from './enu.js';
import { encodeRawRaster, rasterQuality, type MeshCompression, type TextureSettings } from './texture.js';
import { encodeRgbToKtx2 } from './basis-encode.js';
import { simplifyMesh } from './simplify.js';
import { repackIslandsSync, type RawImage, type SharedRawImage } from './atlas.js';
import type { MaterialGroup, MeshData } from './types.js';

export interface SharedGroupData {
  name: string;
  corners: SharedArrayBuffer;
  positions?: SharedArrayBuffer;
  uvs?: SharedArrayBuffer;
  imageIndex: number;
}

export interface TileWorkerInitData {
  positions: SharedArrayBuffer | null;
  uvs: SharedArrayBuffer | null;
  groups: SharedGroupData[];
  images: SharedRawImage[];
  vZero: 'top' | 'bottom';
}

export interface TileWorkerJob {
  id: number;
  groupIndices: number[];
  groupTriIds: ArrayBuffer[];
  texSize: number;
  dest: string;
  outputUp: 'y' | 'z';
  texture: TextureSettings;
  level: number;
  maxLevel: number;
  simplifyCellSize: number;
}

if (!parentPort) throw new Error('tile-worker must be started as a worker.');

sharp.concurrency(1);

// Reconstruct zero-copy views over SharedArrayBuffers passed once at worker startup.
const init = workerData as TileWorkerInitData;
const sharedImages: RawImage[] = init.images.map((img) => ({
  data: new Uint8Array(img.buffer),
  width: img.width,
  height: img.height,
}));
const groupImages: RawImage[] = init.groups.map((g) => sharedImages[g.imageIndex]);
const sharedMesh: MeshData = {
  positions: init.positions ? new Float32Array(init.positions) : null,
  uvs: init.uvs ? new Float32Array(init.uvs) : null,
  groups: init.groups.map((g): MaterialGroup => ({
    name: g.name,
    image: { key: `shared-${g.imageIndex}` },
    corners: new Uint32Array(g.corners),
    positions: g.positions ? new Float32Array(g.positions) : undefined,
    uvs: g.uvs ? new Float32Array(g.uvs) : undefined,
  })),
};
const vZero = init.vZero;

const ioCache = new Map<MeshCompression, Promise<NodeIO>>();
function getIo(compression: MeshCompression): Promise<NodeIO> {
  let cached = ioCache.get(compression);
  if (!cached) {
    cached = (async () => {
      const io = new NodeIO().registerExtensions([
        KHRDracoMeshCompression,
        EXTMeshoptCompression,
        KHRMeshQuantization,
        KHRMaterialsUnlit,
        KHRTextureBasisu,
      ]);
      if (compression === 'draco') {
        io.registerDependencies({ 'draco3d.encoder': await draco3d.createEncoderModule() });
      } else if (compression === 'meshopt') {
        await MeshoptEncoder.ready;
        io.registerDependencies({ 'meshopt.encoder': MeshoptEncoder });
      }
      return io;
    })();
    ioCache.set(compression, cached);
  }
  return cached;
}

async function processTile(job: TileWorkerJob): Promise<number> {
  const tileGroups: [number, Uint32Array][] = new Array(job.groupIndices.length);
  for (let i = 0; i < job.groupIndices.length; i += 1) {
    tileGroups[i] = [job.groupIndices[i], new Uint32Array(job.groupTriIds[i])];
  }

  const baked = repackIslandsSync(sharedMesh, tileGroups, job.texSize, groupImages, vZero);
  let positions: Float32Array = baked.positions;
  let uvs: Float32Array = baked.uvs;
  let indices: Uint32Array = baked.indices;
  const pixels = baked.pixels;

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
      baked.width,
      baked.height,
      job.texture.ktx2Quality,
      job.texture.ktxLevel,
      job.texture.uastc,
      job.texture.zstdLevel,
      job.texture.ktxPath,
      job.texture.ktxThreadsPerJob ?? 1,
    );
    mimeType = 'image/ktx2';
  } else {
    const quality = rasterQuality(job.texture, job.level, job.maxLevel);
    imageData = await encodeRawRaster(pixels, baked.width, baked.height, 3, job.texture.format, quality, job.texture.maxSize);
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
  doc.setLogger(new Logger(Logger.Verbosity.ERROR));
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

  const compression: MeshCompression = job.texture.compression ?? 'meshopt';
  const io = await getIo(compression);
  if (compression === 'meshopt') {
    await doc.transform(meshopt({ encoder: MeshoptEncoder, level: 'medium' }));
  } else if (compression === 'draco') {
    await doc.transform(draco({ method: 'sequential', quantizePosition: 14, quantizeTexcoord: 12 }));
  }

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
