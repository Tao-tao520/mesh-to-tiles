import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Worker } from 'node:worker_threads';
import { NodeIO } from '@gltf-transform/core';
import { EXTMeshoptCompression, KHRDracoMeshCompression, KHRMaterialsUnlit, KHRMeshQuantization, KHRTextureBasisu } from '@gltf-transform/extensions';
import draco3d from 'draco3dgltf';
import { MeshoptDecoder } from 'meshoptimizer';
import { readObj } from './mesh/read-obj.js';
import { readGlb } from './mesh/read-glb.js';
import { boundsOf, binTriangles } from './partition.js';
import { decodeImageToShared, type SharedRawImage } from './atlas.js';
import { detectKtxBinary } from './basis-encode.js';
import type { TextureSettings } from './texture.js';
import { encodeSubtree, tilesetDocument } from './tileset.js';
import type { ImageSource, MeshData, TileGroups } from './types.js';
import type { SharedGroupData, TileWorkerInitData } from './tile-worker.js';

export interface PipelineOptions {
  input: string;
  output: string;
  up?: 'z' | 'y';
  inputUp?: 'auto' | 'z' | 'y';
  simplify?: boolean;
  leafSize: number;
  leafError: number;
  maxLevels: number;
  longitude?: number;
  latitude?: number;
  height: number;
  texture: TextureSettings;
}

interface TileWorkerPool {
  submit(
    groups: TileGroups,
    meta: {
      texSize: number;
      dest: string;
      outputUp: 'y' | 'z';
      texture: TextureSettings;
      level: number;
      maxLevel: number;
      simplifyCellSize: number;
    },
  ): Promise<number>;
  close(): Promise<unknown>;
}

function toSharedBuffer(arr: Float32Array | Uint32Array): SharedArrayBuffer {
  const sab = new SharedArrayBuffer(arr.byteLength);
  new Uint8Array(sab).set(new Uint8Array(arr.buffer, arr.byteOffset, arr.byteLength));
  return sab;
}

function createTileWorkerPool(size: number, initData: TileWorkerInitData): TileWorkerPool {
  interface BusyWorker extends Worker {
    busy: boolean;
    activeId: number | null;
    dead: boolean;
  }
  let nextId = 0;
  let closed = false;
  const pending = new Map<number, { resolve: (bytes: number) => void; reject: (err: Error) => void }>();
  const queue: { id: number; payload: object; transfer: ArrayBuffer[] }[] = [];
  const workers: BusyWorker[] = [];

  const dispatch = (worker: BusyWorker) => {
    if (closed || worker.dead || worker.busy) return;
    const item = queue.shift();
    if (!item) return;
    worker.busy = true;
    worker.activeId = item.id;
    worker.postMessage(item.payload, item.transfer);
  };

  const spawn = (): BusyWorker => {
    const worker = new Worker(new URL('./tile-worker.js', import.meta.url), { workerData: initData }) as BusyWorker;
    worker.busy = false;
    worker.activeId = null;
    worker.dead = false;
    worker.on('message', (msg: { id: number; byteLength?: number; error?: string }) => {
      const waiter = pending.get(msg.id);
      pending.delete(msg.id);
      worker.busy = false;
      worker.activeId = null;
      if (waiter) {
        if (msg.error) waiter.reject(new Error(msg.error));
        else waiter.resolve(msg.byteLength ?? 0);
      }
      dispatch(worker);
    });
    worker.on('error', (err) => {
      worker.dead = true;
      worker.busy = false;
      const failedId = worker.activeId;
      worker.activeId = null;
      if (failedId !== null) {
        const waiter = pending.get(failedId);
        pending.delete(failedId);
        waiter?.reject(err instanceof Error ? err : new Error(String(err)));
      }
      const idx = workers.indexOf(worker);
      if (idx !== -1 && !closed) {
        const replacement = spawn();
        workers[idx] = replacement;
        dispatch(replacement);
      }
    });
    return worker;
  };

  for (let i = 0; i < size; i += 1) workers.push(spawn());

  return {
    submit(groups, meta) {
      const id = nextId;
      nextId += 1;
      const groupIndices: number[] = [];
      const groupTriIds: ArrayBuffer[] = [];
      for (const [gIdx, triIds] of groups) {
        groupIndices.push(gIdx);
        const arr = Uint32Array.from(triIds);
        groupTriIds.push(arr.buffer as ArrayBuffer);
      }
      return new Promise((resolve, reject) => {
        pending.set(id, { resolve, reject });
        queue.push({
          id,
          payload: {
            id,
            groupIndices,
            groupTriIds,
            ...meta,
          },
          transfer: groupTriIds,
        });
        for (const worker of workers) dispatch(worker);
      });
    },
    close() {
      closed = true;
      return Promise.all(workers.map((w) => w.terminate()));
    },
  };
}

function guardOutputDir(outputDir: string, inputPath: string): void {
  const resolvedOut = path.resolve(outputDir);
  const resolvedIn = path.resolve(inputPath);
  const parsed = path.parse(resolvedOut);
  if (resolvedOut === parsed.root) throw new Error(`Refusing to clear filesystem root: ${resolvedOut}`);
  if (resolvedOut === resolvedIn || resolvedIn.startsWith(resolvedOut + path.sep)) {
    throw new Error(`Refusing to clear output directory that overlaps input: ${resolvedOut}`);
  }
}

function tileTriCount(groups: TileGroups): number {
  let count = 0;
  for (const list of groups.values()) count += list.length;
  return count;
}

async function prepareSharedData(
  mesh: MeshData,
  maxTexSize: number,
  vZero: 'top' | 'bottom',
  concurrency: number,
): Promise<TileWorkerInitData> {
  // Deduplicate source images across groups and decode them in parallel into SharedArrayBuffers.
  const uniqueSources: ImageSource[] = [];
  const sourceIndexByKey = new Map<string, number>();
  const groupImageIndices: number[] = new Array(mesh.groups.length);

  for (let i = 0; i < mesh.groups.length; i += 1) {
    const src = mesh.groups[i].image;
    let idx = sourceIndexByKey.get(src.key);
    if (idx === undefined) {
      idx = uniqueSources.length;
      sourceIndexByKey.set(src.key, idx);
      uniqueSources.push(src);
    }
    groupImageIndices[i] = idx;
  }

  // Keep full resolution when output can reach 4096+, otherwise cap source decode at 4096 to save RAM.
  const decodeCap = maxTexSize > 0 && maxTexSize <= 2048 ? 4096 : 0;
  const images: SharedRawImage[] = new Array(uniqueSources.length);
  let imgCursor = 0;
  const decodeWorkers = Math.min(Math.max(1, concurrency), uniqueSources.length);
  await Promise.all(Array.from({ length: decodeWorkers }, async () => {
    while (imgCursor < uniqueSources.length) {
      const idx = imgCursor;
      imgCursor += 1;
      images[idx] = await decodeImageToShared(uniqueSources[idx], decodeCap);
    }
  }));

  const sharedGroups: SharedGroupData[] = mesh.groups.map((g, idx) => ({
    name: g.name,
    corners: toSharedBuffer(g.corners),
    positions: g.positions ? toSharedBuffer(g.positions) : undefined,
    uvs: g.uvs ? toSharedBuffer(g.uvs) : undefined,
    imageIndex: groupImageIndices[idx],
  }));

  return {
    positions: mesh.positions ? toSharedBuffer(mesh.positions) : null,
    uvs: mesh.uvs ? toSharedBuffer(mesh.uvs) : null,
    groups: sharedGroups,
    images,
    vZero,
  };
}

export async function run(options: PipelineOptions): Promise<void> {
  const started = Date.now();
  const inputPath = path.resolve(options.input);
  const outputDir = path.resolve(options.output);
  const ext = path.extname(inputPath).toLowerCase();
  const outputUp = options.up ?? 'y';
  if (outputUp !== 'z' && outputUp !== 'y') throw new Error('--up must be z or y');
  const inputUpMode = options.inputUp ?? 'auto';
  const inputUp: 'z' | 'y' = inputUpMode === 'auto' ? (ext === '.obj' ? 'z' : 'y') : inputUpMode;
  const simplify = options.simplify !== false;
  const hasGeoref = options.longitude !== undefined || options.latitude !== undefined;
  if (hasGeoref && (options.longitude === undefined || options.latitude === undefined)) {
    throw new Error('Pass both --longitude and --latitude, or neither. Height is not inferred.');
  }

  guardOutputDir(outputDir, inputPath);

  console.log(`Reading ${inputPath} (input up=${inputUp}, output up=${outputUp})`);
  let mesh: MeshData;
  if (ext === '.obj') {
    mesh = await readObj(inputPath, inputUp);
  } else {
    await MeshoptDecoder.ready;
    const io = new NodeIO()
      .registerExtensions([KHRDracoMeshCompression, EXTMeshoptCompression, KHRMeshQuantization, KHRMaterialsUnlit, KHRTextureBasisu])
      .registerDependencies({
        'draco3d.decoder': await draco3d.createDecoderModule(),
        'meshopt.decoder': MeshoptDecoder,
      });
    mesh = await readGlb(inputPath, io, inputUp);
  }
  if (!mesh.groups.length) throw new Error('No textured triangles were read.');
  console.log(`Loaded mesh in ${formatElapsed(started)} (${mesh.groups.length} material groups)`);

  const bounds = boundsOf(mesh);
  const sizeX = bounds.maxX - bounds.minX;
  const sizeY = bounds.maxY - bounds.minY;
  const sizeZ = bounds.maxZ - bounds.minZ;
  let levels = 1;
  while (levels < options.maxLevels && Math.max(sizeX, sizeY, sizeZ) / 2 ** (levels - 1) > options.leafSize) levels += 1;
  const maxLevel = levels - 1;
  const rootError = options.leafError * 2 ** maxLevel;
  console.log(
    `Bounds x[${bounds.minX.toFixed(1)}, ${bounds.maxX.toFixed(1)}] y[${bounds.minY.toFixed(1)}, ${bounds.maxY.toFixed(1)}] z[${bounds.minZ.toFixed(1)}, ${bounds.maxZ.toFixed(1)}]`,
  );
  console.log(`Octree levels=${levels} finestCell=${(Math.max(sizeX, sizeY, sizeZ) / 2 ** maxLevel).toFixed(1)}m rootError=${rootError}`);

  const tiles = binTriangles(mesh, bounds, maxLevel);
  console.log(`Occupied tiles: ${tiles.size}`);

  fs.rmSync(outputDir, { recursive: true, force: true });
  fs.mkdirSync(outputDir, { recursive: true });

  const totalCores = os.availableParallelism();
  const parallel = Math.max(1, options.texture.threads > 0 ? options.texture.threads : totalCores);
  const vZero = ext === '.obj' ? 'bottom' : 'top';

  const ktxBin = options.texture.format === 'ktx2' ? detectKtxBinary(options.texture.ktxPath) : null;
  if (options.texture.format === 'ktx2') {
    console.log(`KTX2 encoder: ${ktxBin ? `native ktx (${ktxBin})` : 'WASM fallback'}`);
  }
  console.log(`Mesh compression: ${options.texture.compression ?? 'meshopt'}, simplify coarser LODs: ${simplify}`);

  // Longest Processing Time (LPT) scheduling: heaviest tiles first to avoid tail stalls.
  const tileJobs = [...tiles.entries()].sort((a, b) => tileTriCount(b[1]) - tileTriCount(a[1]));
  const workerCount = Math.min(parallel, Math.max(1, tileJobs.length));
  // Split native ktx internal threads across concurrent workers without oversubscribing cores.
  const ktxThreadsPerJob = ktxBin ? Math.max(1, Math.floor(totalCores / workerCount)) : 1;
  const textureForWorkers: TextureSettings = { ...options.texture, ktxThreadsPerJob };

  console.log(`Decoding source textures into SharedArrayBuffer...`);
  const initData = await prepareSharedData(mesh, options.texture.maxSize, vZero, Math.min(8, totalCores));
  console.log(`Decoded ${initData.images.length} unique textures in ${formatElapsed(started)}`);

  const available = new Set<string>();
  let written = 0;
  const pool = createTileWorkerPool(workerCount, initData);

  try {
    console.log(`Writing ${tileJobs.length} tiles across ${workerCount} workers`);
    let cursor = 0;
    await Promise.all(Array.from({ length: workerCount }, async () => {
      while (cursor < tileJobs.length) {
        const idx = cursor;
        cursor += 1;
        const [key, groups] = tileJobs[idx];
        const [level, x, y, z] = key.split('/').map(Number);
        const baseTexSize = Math.max(128, 2048 / 2 ** Math.max(0, maxLevel - level));
        const texSize = options.texture.maxSize > 0
          ? Math.min(options.texture.maxSize, Math.max(128, (options.texture.maxSize >= 4096 ? 4096 : 2048) / 2 ** (maxLevel - level)))
          : baseTexSize;
        const dest = path.join(outputDir, 'tiles', String(level), String(x), String(y), `${z}.glb`);
        const tileSpan = Math.max(sizeX, sizeY, sizeZ) / 2 ** level;
        const simplifyCellSize = simplify && level < maxLevel
          ? Math.max(options.leafError * 2 ** (maxLevel - level - 1) * 0.5, tileSpan / 32)
          : 0;
        const byteLength = await pool.submit(groups, {
          texSize,
          dest,
          outputUp,
          texture: textureForWorkers,
          level,
          maxLevel,
          simplifyCellSize,
        });
        available.add(key);
        written += 1;
        if (written === 1 || written % 10 === 0 || written === tiles.size) {
          console.log(`  ${written}/${tiles.size}  ${key}  ${(byteLength / 1024).toFixed(0)} KB  ${formatElapsed(started)}`);
        }
      }
    }));
  } finally {
    await pool.close();
  }

  const subtree = encodeSubtree(maxLevel, available);
  fs.mkdirSync(path.join(outputDir, 'subtrees', '0', '0', '0'), { recursive: true });
  fs.writeFileSync(path.join(outputDir, 'subtrees', '0', '0', '0', '0.subtree'), subtree);
  const tileset = tilesetDocument(
    bounds,
    rootError,
    levels,
    hasGeoref
      ? { longitude: options.longitude as number, latitude: options.latitude as number, height: options.height }
      : undefined,
  );
  if (hasGeoref) console.log(`Placed local origin at lon=${options.longitude} lat=${options.latitude} height=${options.height}`);
  else console.log('No --longitude/--latitude given. Tileset stays in local Z-up meters.');
  fs.writeFileSync(path.join(outputDir, 'tileset.json'), JSON.stringify(tileset, null, 2));
  console.log(`Done. ${written} tiles, ${(dirSize(outputDir) / 1024 / 1024).toFixed(1)} MB, ${formatElapsed(started)} -> ${outputDir}`);
}

function formatElapsed(started: number): string {
  const total = Math.round((Date.now() - started) / 1000);
  const hours = Math.floor(total / 3600);
  const minutes = Math.floor((total % 3600) / 60);
  const seconds = total % 60;
  if (hours > 0) return `${hours}h${String(minutes).padStart(2, '0')}m${String(seconds).padStart(2, '0')}s`;
  return `${minutes}m${String(seconds).padStart(2, '0')}s`;
}

function dirSize(dir: string): number {
  let total = 0;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, entry.name);
    total += entry.isDirectory() ? dirSize(p) : fs.statSync(p).size;
  }
  return total;
}
