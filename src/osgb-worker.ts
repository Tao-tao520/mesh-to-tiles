import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { parentPort } from 'node:worker_threads';
import { Document, Logger, NodeIO, type Texture } from '@gltf-transform/core';
import { EXTMeshoptCompression, KHRDracoMeshCompression, KHRMaterialsUnlit, KHRMeshQuantization, KHRTextureBasisu } from '@gltf-transform/extensions';
import { draco, meshopt } from '@gltf-transform/functions';
import draco3d from 'draco3dgltf';
import { MeshoptEncoder } from 'meshoptimizer';
import sharp from 'sharp';
import { gltfPosition } from './enu.js';
import { OsgbReader, type OsgbImage, type OsgbMesh } from './osgb-parser.js';
import { encodeRaster, encodeRawRaster, rasterQuality, type MeshCompression, type TextureSettings } from './texture.js';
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
  texCacheDir?: string;
}

if (!parentPort) throw new Error('osgb-worker must be started as a worker.');

sharp.concurrency(1);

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

async function encodeOsgbImage(
  img: OsgbImage,
  texture: TextureSettings,
  texLimit: number,
  level: number,
  maxLevel: number,
): Promise<{ data: Uint8Array; mime: string } | null> {
  if (!img.data || img.data.length < 16) return null;

  if (texture.format === 'ktx2') {
    const zstdLevel = texture.zstdLevel;
    const ktxPath = texture.ktxPath;
    const ktxThreads = texture.ktxThreadsPerJob ?? 1;
    if (img.raw) {
      const { width, height, channels } = img.raw;
      const pixels: Uint8Array = img.data;
      if (texLimit > 0 && (width > texLimit || height > texLimit)) {
        const resized = await sharp(pixels, { raw: { width, height, channels } })
          .resize(texLimit, texLimit, { fit: 'inside', withoutEnlargement: true })
          .removeAlpha()
          .toColourspace('srgb')
          .raw()
          .toBuffer({ resolveWithObject: true });
        const ktx = await encodeRgbToKtx2(
          resized.data,
          resized.info.width,
          resized.info.height,
          texture.ktx2Quality,
          texture.ktxLevel,
          texture.uastc,
          zstdLevel,
          ktxPath,
          ktxThreads,
        );
        return { data: ktx, mime: 'image/ktx2' };
      }
      const ktx = channels === 4
        ? await encodeRgbaToKtx2(pixels, width, height, texture.ktx2Quality, texture.ktxLevel, texture.uastc, zstdLevel, ktxPath, ktxThreads)
        : await encodeRgbToKtx2(pixels, width, height, texture.ktx2Quality, texture.ktxLevel, texture.uastc, zstdLevel, ktxPath, ktxThreads);
      return { data: ktx, mime: 'image/ktx2' };
    }
    const ktx = await encodeImageToKtx2(
      img.data,
      texLimit > 0 ? texLimit : undefined,
      texture.ktx2Quality,
      texture.ktxLevel,
      texture.uastc,
      zstdLevel,
      ktxPath,
      ktxThreads,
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

function imageKey(img: OsgbImage, texLimit: number, texture: TextureSettings, level: number, maxLevel: number): string {
  const hash = createHash('sha1').update(img.data).digest('hex');
  const q = texture.format === 'ktx2'
    ? `${texture.uastc ? 'u' : 'e'}_${texture.ktx2Quality}_${texture.ktxLevel}_${texture.zstdLevel}`
    : String(rasterQuality(texture, level, maxLevel));
  const rawTag = img.raw ? `${img.raw.width}x${img.raw.height}x${img.raw.channels}_` : '';
  return `${texture.format}_${texLimit}_${q}_${rawTag}${hash}`;
}

async function encodeWithDiskCache(
  img: OsgbImage,
  key: string,
  job: OsgbWorkerJob,
): Promise<{ data: Uint8Array; mime: string } | null> {
  const mime = job.texture.format === 'ktx2'
    ? 'image/ktx2'
    : job.texture.format === 'webp'
      ? 'image/webp'
      : 'image/jpeg';

  if (job.texCacheDir) {
    const cacheFile = path.join(job.texCacheDir, key);
    if (fs.existsSync(cacheFile)) {
      try {
        const cached = fs.readFileSync(cacheFile);
        if (cached.byteLength > 0) return { data: cached, mime };
      } catch {
        // Ignore race condition and re-encode.
      }
    }
    const encoded = await encodeOsgbImage(img, job.texture, job.texLimit, job.level, job.maxLevel);
    if (encoded) {
      const tmp = `${cacheFile}.${process.pid}.${job.id}.tmp`;
      try {
        fs.writeFileSync(tmp, encoded.data);
        fs.renameSync(tmp, cacheFile);
      } catch {
        try { fs.rmSync(tmp, { force: true }); } catch { /* ignore */ }
      }
    }
    return encoded;
  }

  return encodeOsgbImage(img, job.texture, job.texLimit, job.level, job.maxLevel);
}

async function processJob(job: OsgbWorkerJob): Promise<number> {
  const meshes: OsgbMesh[] = [];
  for (const osgbPath of job.osgbPaths) {
    const parsed = new OsgbReader(fs.readFileSync(osgbPath)).parse();
    for (let i = 0; i < parsed.meshes.length; i += 1) meshes.push(parsed.meshes[i]);
  }
  if (!meshes.length) return 0;

  const doc = new Document();
  doc.setLogger(new Logger(Logger.Verbosity.ERROR));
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
      const key = imageKey(source.image, job.texLimit, job.texture, job.level, job.maxLevel);
      let tex = texCache.get(key);
      if (tex === undefined) {
        const encoded = await encodeWithDiskCache(source.image, key, job);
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

parentPort.on('message', (job: OsgbWorkerJob) => {
  void processJob(job)
    .then((byteLength) => {
      parentPort?.postMessage({ id: job.id, byteLength });
    })
    .catch((err: unknown) => {
      parentPort?.postMessage({ id: job.id, error: err instanceof Error ? err.message : String(err) });
    });
});
