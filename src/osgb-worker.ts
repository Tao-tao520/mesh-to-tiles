import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { parentPort } from 'node:worker_threads';
import { Document, NodeIO, type Texture } from '@gltf-transform/core';
import { KHRDracoMeshCompression, KHRMaterialsUnlit, KHRTextureBasisu } from '@gltf-transform/extensions';
import { draco } from '@gltf-transform/functions';
import draco3d from 'draco3dgltf';
import sharp from 'sharp';
import { gltfPosition } from './enu.js';
import { OsgbReader, type OsgbImage, type OsgbMesh } from './osgb-parser.js';
import { encodeRaster, encodeRawRaster, rasterQuality, type TextureSettings } from './texture.js';
import { encodeImageToKtx2, encodeRgbaToKtx2, encodeRgbToKtx2 } from './basis-encode.js';

interface OsgbWorkerJob {
  id: number;
  osgbPaths: string[];
  dest: string;
  texLimit: number;
  outputUp: 'y' | 'z';
  texture: TextureSettings;
  level: number;
  maxLevel: number;
}

if (!parentPort) throw new Error('osgb-worker must be started as a worker.');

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

async function encodeOsgbImage(
  img: OsgbImage,
  texture: TextureSettings,
  texLimit: number,
  level: number,
  maxLevel: number,
): Promise<{ data: Uint8Array; mime: string } | null> {
  if (!img.data || img.data.length < 16) return null;

  if (texture.format === 'ktx2') {
    const zstd = texture.zstdLevel > 0;
    if (img.raw) {
      const { width, height, channels } = img.raw;
      let pixels: Uint8Array = img.data;
      let w = width;
      let h = height;
      if (texLimit > 0 && (w > texLimit || h > texLimit)) {
        const resized = await sharp(pixels, { raw: { width: w, height: h, channels } })
          .resize(texLimit, texLimit, { fit: 'inside', withoutEnlargement: true })
          .ensureAlpha()
          .raw()
          .toBuffer({ resolveWithObject: true });
        const ktx = await encodeRgbaToKtx2(
          resized.data,
          resized.info.width,
          resized.info.height,
          texture.ktx2Quality,
          texture.ktxLevel,
          texture.uastc,
          zstd,
        );
        return { data: ktx, mime: 'image/ktx2' };
      }
      const ktx = channels === 4
        ? await encodeRgbaToKtx2(pixels, w, h, texture.ktx2Quality, texture.ktxLevel, texture.uastc, zstd)
        : await encodeRgbToKtx2(pixels, w, h, texture.ktx2Quality, texture.ktxLevel, texture.uastc, zstd);
      return { data: ktx, mime: 'image/ktx2' };
    }
    const ktx = await encodeImageToKtx2(
      img.data,
      texLimit > 0 ? texLimit : undefined,
      texture.ktx2Quality,
      texture.ktxLevel,
      texture.uastc,
      zstd,
    );
    return { data: ktx, mime: 'image/ktx2' };
  }

  const quality = rasterQuality(texture, level, maxLevel);
  const mime = texture.format === 'webp' ? 'image/webp' : 'image/jpeg';
  if (img.raw) {
    const raster = await encodeRawRaster(
      img.data,
      img.raw.width,
      img.raw.height,
      img.raw.channels,
      texture.format,
      quality,
      texLimit,
    );
    return { data: raster, mime };
  }
  const raster = await encodeRaster(img.data, texture.format, quality, texLimit);
  return { data: raster, mime };
}

function imageKey(img: OsgbImage): string {
  const hash = createHash('sha1').update(img.data).digest('hex');
  return img.raw ? `raw:${img.raw.width}x${img.raw.height}x${img.raw.channels}:${hash}` : hash;
}

async function processJob(job: OsgbWorkerJob): Promise<number> {
  const meshes: OsgbMesh[] = [];
  for (const osgbPath of job.osgbPaths) {
    const parsed = new OsgbReader(fs.readFileSync(osgbPath)).parse();
    for (let i = 0; i < parsed.meshes.length; i += 1) meshes.push(parsed.meshes[i]);
  }
  if (!meshes.length) return 0;

  const doc = new Document();
  const buffer = doc.createBuffer();
  const unlit = doc.createExtension(KHRMaterialsUnlit).createUnlit();
  if (job.texture.format === 'ktx2') {
    doc.createExtension(KHRTextureBasisu).setRequired(true);
  }
  const scene = doc.createScene();
  const node = doc.createNode();
  const mesh = doc.createMesh();
  scene.addChild(node);
  node.setMesh(mesh);

  // Deduplicate textures across primitives within this tile.
  const texCache = new Map<string, Texture | null>();
  for (const source of meshes) {
    const positions = new Float32Array(source.positions.length);
    for (let i = 0; i < source.positions.length; i += 3) {
      const [gx, gy, gz] = gltfPosition(job.outputUp, source.positions[i], source.positions[i + 1], source.positions[i + 2]);
      positions[i] = gx;
      positions[i + 1] = gy;
      positions[i + 2] = gz;
    }
    const uvs = new Float32Array(source.uvs.length);
    for (let i = 0; i < source.uvs.length; i += 2) {
      uvs[i] = source.uvs[i];
      uvs[i + 1] = 1 - source.uvs[i + 1];
    }
    const prim = doc.createPrimitive();
    prim.setAttribute('POSITION', doc.createAccessor().setType('VEC3').setArray(positions).setBuffer(buffer));
    prim.setAttribute('TEXCOORD_0', doc.createAccessor().setType('VEC2').setArray(uvs).setBuffer(buffer));
    prim.setIndices(doc.createAccessor().setType('SCALAR').setArray(source.indices).setBuffer(buffer));

    const material = doc.createMaterial().setDoubleSided(true).setMetallicFactor(0).setRoughnessFactor(1);
    material.setExtension('KHR_materials_unlit', unlit);

    if (source.image) {
      const key = imageKey(source.image);
      let tex = texCache.get(key);
      if (tex === undefined) {
        const encoded = await encodeOsgbImage(source.image, job.texture, job.texLimit, job.level, job.maxLevel);
        if (encoded) {
          tex = doc.createTexture('baseColor').setImage(encoded.data).setMimeType(encoded.mime);
        } else {
          tex = null;
        }
        texCache.set(key, tex);
      }
      if (tex) material.setBaseColorTexture(tex);
    }

    prim.setMaterial(material);
    mesh.addPrimitive(prim);
  }

  await doc.transform(draco({ method: 'sequential', quantizePosition: 14, quantizeTexcoord: 12 }));
  const io = await getIo();
  const glb = Buffer.from(await io.writeBinary(doc));
  fs.mkdirSync(path.dirname(job.dest), { recursive: true });
  fs.writeFileSync(job.dest, glb);
  return glb.byteLength;
}

parentPort.on('message', (job: OsgbWorkerJob) => {
  void processJob(job)
    .then((byteLength) => {
      parentPort?.postMessage({ id: job.id, byteLength });
    })
    .catch((err: unknown) => {
      parentPort?.postMessage({ id: job.id, error: err instanceof Error ? err.message : String(err) });
    });
});
