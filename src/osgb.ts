import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { Worker } from 'node:worker_threads';
import { lonLatHeightToEcef } from './enu.js';
import { OsgbReader, type OsgbFile, type OsgbMesh } from './osgb-parser.js';
import { encodeSubtree, tilesetDocument } from './tileset.js';
import { limitTextureSize, type TextureSettings } from './texture.js';
import type { Bounds } from './types.js';

interface Meta {
  srs: string;
  x: number;
  y: number;
  z: number;
}

function readMetadata(dir: string): Meta {
  const file = path.join(dir, 'metadata.xml');
  if (!fs.existsSync(file)) throw new Error(`No metadata.xml in ${dir}`);
  const xml = fs.readFileSync(file, 'utf8');
  const srs = xml.match(/<(?:SRS|CoordSys)>\s*([^<]+)\s*</)?.[1]?.trim() ?? '';
  const origin = xml.match(/<SRSOrigin>\s*([^<]+)\s*</)?.[1];
  let x = 0;
  let y = 0;
  let z = 0;
  if (origin) {
    const parts = origin.trim().split(/[,\s]+/).map(Number);
    [x, y, z] = parts;
  }
  if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(z)) throw new Error('metadata.xml has no origin.');
  return { srs, x, y, z };
}

function utmToLonLat(easting: number, northing: number, zone: number, northern: boolean): { lon: number; lat: number } {
  const a = 6378137;
  const f = 1 / 298.257223563;
  const k0 = 0.9996;
  const e2 = f * (2 - f);
  const ep2 = e2 / (1 - e2);
  const e1 = (1 - Math.sqrt(1 - e2)) / (1 + Math.sqrt(1 - e2));
  const x = easting - 500000;
  const y = northern ? northing : northing - 10000000;
  const mu = y / k0 / (a * (1 - e2 / 4 - (3 * e2 * e2) / 64 - (5 * e2 * e2 * e2) / 256));
  const phi1 = mu
    + (3 * e1 / 2 - 27 * e1 ** 3 / 32) * Math.sin(2 * mu)
    + (21 * e1 * e1 / 16 - 55 * e1 ** 4 / 32) * Math.sin(4 * mu)
    + (151 * e1 ** 3 / 96) * Math.sin(6 * mu)
    + (1097 * e1 ** 4 / 512) * Math.sin(8 * mu);
  const sin1 = Math.sin(phi1);
  const cos1 = Math.cos(phi1);
  const t1 = Math.tan(phi1) ** 2;
  const c1 = ep2 * cos1 * cos1;
  const n1 = a / Math.sqrt(1 - e2 * sin1 * sin1);
  const r1 = a * (1 - e2) / (1 - e2 * sin1 * sin1) ** 1.5;
  const d = x / (n1 * k0);
  const lat = phi1 - (n1 * Math.tan(phi1) / r1) * (
    d * d / 2
    - (5 + 3 * t1 + 10 * c1 - 4 * c1 * c1 - 9 * ep2) * d ** 4 / 24
    + (61 + 90 * t1 + 298 * c1 + 45 * t1 * t1 - 252 * ep2 - 3 * c1 * c1) * d ** 6 / 720
  );
  const lon = (d - (1 + 2 * t1 + c1) * d ** 3 / 6 + (5 - 2 * c1 + 28 * t1 - 3 * c1 * c1 + 8 * ep2 + 24 * t1 * t1) * d ** 5 / 120) / cos1;
  const lon0 = ((zone - 1) * 6 - 180 + 3) * Math.PI / 180;
  return { lon: ((lon + lon0) * 180) / Math.PI, lat: (lat * 180) / Math.PI };
}

/**
 * Computes the local UTM -> ECEF 4x4 column-major transform via exact local Jacobian,
 * automatically accounting for both UTM meridian convergence and point scale factor.
 */
function originUtmTransform(meta: Meta): { longitude: number; latitude: number; height: number; transform: number[] } {
  const utm = meta.srs.match(/^EPSG:32([67])(\d{2})$/);
  if (!utm) throw new Error(`Unsupported SRS ${meta.srs}. This step supports WGS84 UTM (EPSG:326xx / 327xx).`);
  const zone = Number(utm[2]);
  const northern = utm[1] === '6';
  const origin = utmToLonLat(meta.x, meta.y, zone, northern);
  const delta = 10;
  const eastPt = utmToLonLat(meta.x + delta, meta.y, zone, northern);
  const northPt = utmToLonLat(meta.x, meta.y + delta, zone, northern);
  const p0 = lonLatHeightToEcef(origin.lon, origin.lat, meta.z);
  const pE = lonLatHeightToEcef(eastPt.lon, eastPt.lat, meta.z);
  const pN = lonLatHeightToEcef(northPt.lon, northPt.lat, meta.z);
  const pU = lonLatHeightToEcef(origin.lon, origin.lat, meta.z + delta);
  const ex = (pE[0] - p0[0]) / delta;
  const ey = (pE[1] - p0[1]) / delta;
  const ez = (pE[2] - p0[2]) / delta;
  const nx = (pN[0] - p0[0]) / delta;
  const ny = (pN[1] - p0[1]) / delta;
  const nz = (pN[2] - p0[2]) / delta;
  const ux = (pU[0] - p0[0]) / delta;
  const uy = (pU[1] - p0[1]) / delta;
  const uz = (pU[2] - p0[2]) / delta;
  return {
    longitude: origin.lon,
    latitude: origin.lat,
    height: meta.z,
    transform: [
      ex, ey, ez, 0,
      nx, ny, nz, 0,
      ux, uy, uz, 0,
      p0[0], p0[1], p0[2], 1,
    ],
  };
}

function emptyBounds(): Bounds {
  return { minX: Infinity, minY: Infinity, minZ: Infinity, maxX: -Infinity, maxY: -Infinity, maxZ: -Infinity };
}

function addPoint(bounds: Bounds, x: number, y: number, z: number): void {
  if (x < bounds.minX) bounds.minX = x;
  if (y < bounds.minY) bounds.minY = y;
  if (z < bounds.minZ) bounds.minZ = z;
  if (x > bounds.maxX) bounds.maxX = x;
  if (y > bounds.maxY) bounds.maxY = y;
  if (z > bounds.maxZ) bounds.maxZ = z;
}

function boundsOfMeshes(meshes: OsgbMesh[], bounds = emptyBounds()): Bounds {
  for (const mesh of meshes) {
    const pos = mesh.positions;
    for (let i = 0; i < pos.length; i += 3) addPoint(bounds, pos[i], pos[i + 1], pos[i + 2]);
  }
  return bounds;
}

interface PageNode {
  osgbPath: string | null;
  weight: number;
  cx: number;
  cy: number;
  cz: number;
  children: PageNode[];
}

function hasOsgb(dir: string): boolean {
  return fs.existsSync(dir) && fs.readdirSync(dir).some((name) => name.toLowerCase().endsWith('.osgb'));
}

function resolveOsgbDir(inputDir: string): { dataDir: string; metaDir: string } {
  let dataDir = inputDir;
  if (!hasOsgb(inputDir)) {
    const subs = fs.readdirSync(inputDir).filter((name) => fs.statSync(path.join(inputDir, name)).isDirectory());
    const only = subs.length === 1 ? path.join(inputDir, subs[0]) : '';
    const data = path.join(inputDir, 'Data');
    if (only && hasOsgb(only)) dataDir = only;
    else if (hasOsgb(data)) dataDir = data;
  }
  const metaDir = [dataDir, inputDir, path.dirname(dataDir)].find((dir) => fs.existsSync(path.join(dir, 'metadata.xml'))) ?? dataDir;
  return { dataDir, metaDir };
}

function rootOsgbNames(dataDir: string): string[] {
  const files = fs.readdirSync(dataDir).filter((name) => {
    const full = path.join(dataDir, name);
    return name.toLowerCase().endsWith('.osgb') && fs.statSync(full).isFile();
  });
  for (const preferred of ['Data.osgb', 'tileset.osgb', 'Block.osgb']) {
    const found = files.find((name) => name.toLowerCase() === preferred.toLowerCase());
    if (found) return [found];
  }
  if (files.length && files.every((name) => /^\d+\.osgb$/i.test(name))) {
    return [files.reduce((shortest, name) => (name.length < shortest.length ? name : shortest))];
  }
  return files;
}

function collect(file: OsgbFile, osgbPath: string, scene: Bounds): PageNode {
  let hasMesh = false;
  let weight = 0;
  let cx = 0;
  let cy = 0;
  let cz = 0;
  if (file.meshes.length) {
    hasMesh = true;
    const bounds = boundsOfMeshes(file.meshes);
    addPoint(scene, bounds.minX, bounds.minY, bounds.minZ);
    addPoint(scene, bounds.maxX, bounds.maxY, bounds.maxZ);
    cx = (bounds.minX + bounds.maxX) / 2;
    cy = (bounds.minY + bounds.maxY) / 2;
    cz = (bounds.minZ + bounds.maxZ) / 2;
    for (const m of file.meshes) weight += m.indices.length;
  }
  const children: PageNode[] = [];
  for (const link of file.files) {
    const next = path.resolve(path.dirname(osgbPath), link.name);
    if (!fs.existsSync(next)) continue;
    children.push(collect(new OsgbReader(fs.readFileSync(next)).parse(), next, scene));
  }
  return { osgbPath: hasMesh ? osgbPath : null, weight, cx, cy, cz, children };
}

function cellBox(level: number, x: number, y: number, scene: Bounds): Bounds {
  const div = 2 ** level;
  const sx = (scene.maxX - scene.minX) / div;
  const sy = (scene.maxY - scene.minY) / div;
  return {
    minX: scene.minX + x * sx,
    minY: scene.minY + y * sy,
    minZ: scene.minZ,
    maxX: scene.minX + (x + 1) * sx,
    maxY: scene.minY + (y + 1) * sy,
    maxZ: scene.maxZ,
  };
}

function place(
  node: PageNode,
  parentLevel: number,
  parentX: number,
  parentY: number,
  scene: Bounds,
  groups: Map<string, { paths: string[]; weight: number }>,
  depth: { max: number },
): void {
  if (!node.osgbPath && parentLevel < 0) {
    if (node.children.length === 1) {
      place(node.children[0], -1, 0, 0, scene, groups, depth);
      return;
    }
    for (const child of node.children) place(child, 0, 0, 0, scene, groups, depth);
    return;
  }
  let level = parentLevel;
  let x = parentX;
  let y = parentY;
  if (node.osgbPath) {
    if (parentLevel < 0) {
      level = 0;
      x = 0;
      y = 0;
    } else {
      const box = cellBox(parentLevel, parentX, parentY, scene);
      const east = node.cx >= (box.minX + box.maxX) / 2 ? 1 : 0;
      const north = node.cy >= (box.minY + box.maxY) / 2 ? 1 : 0;
      level = parentLevel + 1;
      x = parentX * 2 + east;
      y = parentY * 2 + north;
    }
    depth.max = Math.max(depth.max, level);
    const key = `${level}/${x}/${y}`;
    const entry = groups.get(key);
    if (entry) {
      entry.paths.push(node.osgbPath);
      entry.weight += node.weight;
    } else {
      groups.set(key, { paths: [node.osgbPath], weight: node.weight });
    }
  }
  for (const child of node.children) place(child, level, x, y, scene, groups, depth);
}

function withAncestors(content: Set<string>): Set<string> {
  const tiles = new Set<string>();
  for (const key of content) {
    let [level, x, y] = key.split('/').map(Number);
    while (level >= 0) {
      tiles.add(`${level}/${x}/${y}`);
      level -= 1;
      x >>= 1;
      y >>= 1;
    }
  }
  return tiles;
}

function texLimit(level: number, maxLevel: number, settings: TextureSettings): number {
  const hops = maxLevel - level;
  const size = hops <= 0 ? 2048 : hops === 1 ? 1024 : 512;
  return limitTextureSize(size, settings);
}

function guardOutputDir(outputDir: string, inputDir: string): void {
  const resolvedOut = path.resolve(outputDir);
  const resolvedIn = path.resolve(inputDir);
  const parsed = path.parse(resolvedOut);
  if (resolvedOut === parsed.root) throw new Error(`Refusing to clear filesystem root: ${resolvedOut}`);
  if (resolvedOut === resolvedIn || resolvedIn.startsWith(resolvedOut + path.sep)) {
    throw new Error(`Refusing to clear output directory that overlaps input: ${resolvedOut}`);
  }
}

interface WorkerPool {
  run(job: {
    osgbPaths: string[];
    dest: string;
    texLimit: number;
    outputUp: 'y' | 'z';
    texture: TextureSettings;
    level: number;
    maxLevel: number;
  }): Promise<number>;
  close(): Promise<unknown>;
}

function createOsgbWorkerPool(size: number): WorkerPool {
  interface BusyWorker extends Worker {
    busy: boolean;
    activeId: number | null;
    dead: boolean;
  }
  let nextId = 0;
  let closed = false;
  const pending = new Map<number, { resolve: (bytes: number) => void; reject: (err: Error) => void }>();
  const queue: { id: number; payload: object }[] = [];
  const workers: BusyWorker[] = [];

  const dispatch = (worker: BusyWorker) => {
    if (closed || worker.dead || worker.busy) return;
    const item = queue.shift();
    if (!item) return;
    worker.busy = true;
    worker.activeId = item.id;
    worker.postMessage(item.payload);
  };

  const spawn = (): BusyWorker => {
    const worker = new Worker(new URL('./osgb-worker.js', import.meta.url)) as BusyWorker;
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
    run(job) {
      const id = nextId;
      nextId += 1;
      return new Promise((resolve, reject) => {
        pending.set(id, { resolve, reject });
        queue.push({ id, payload: { id, ...job } });
        for (const worker of workers) dispatch(worker);
      });
    },
    close() {
      closed = true;
      return Promise.all(workers.map((w) => w.terminate()));
    },
  };
}

export async function convertOsgb(inputDir: string, outputDir: string, outputUp: 'y' | 'z', texture: TextureSettings): Promise<void> {
  const started = Date.now();
  const located = resolveOsgbDir(inputDir);
  const meta = readMetadata(located.metaDir);
  const georef = originUtmTransform(meta);
  const roots = rootOsgbNames(located.dataDir);
  if (!roots.length) throw new Error(`No .osgb files in ${located.dataDir}`);

  guardOutputDir(outputDir, located.dataDir);
  fs.rmSync(outputDir, { recursive: true, force: true });
  fs.mkdirSync(outputDir, { recursive: true });

  const bounds = emptyBounds();
  const pages: PageNode[] = [];
  for (const name of roots) {
    const osgbPath = path.join(located.dataDir, name);
    pages.push(collect(new OsgbReader(fs.readFileSync(osgbPath)).parse(), osgbPath, bounds));
  }
  const pad = 0.01;
  bounds.minX -= pad;
  bounds.minY -= pad;
  bounds.minZ -= pad;
  bounds.maxX += pad;
  bounds.maxY += pad;
  bounds.maxZ += pad;

  const groups = new Map<string, { paths: string[]; weight: number }>();
  const depth = { max: 0 };
  // Multiple root OSGB blocks are placed under virtual root 0/0/0 instead of colliding into 0/0/0.
  const startParentLevel = pages.length > 1 ? 0 : -1;
  for (const page of pages) place(page, startParentLevel, 0, 0, bounds, groups, depth);

  const content = new Set(groups.keys());
  const available = withAncestors(content);
  const maxLevel = depth.max;
  const levels = maxLevel + 1;
  const sizeX = bounds.maxX - bounds.minX;
  const sizeY = bounds.maxY - bounds.minY;
  const sizeZ = bounds.maxZ - bounds.minZ;
  const finestCell = Math.max(sizeX, sizeY) / 2 ** maxLevel;
  // Geometric error proportional to scene extent so LOD switching matches actual tile scale.
  const rootError = Math.max(2 ** maxLevel, Math.hypot(sizeX, sizeY, sizeZ) * 0.25);

  console.log(`Reading ${path.resolve(inputDir)} (output up=${outputUp})`);
  console.log(
    `Bounds x[${bounds.minX.toFixed(1)}, ${bounds.maxX.toFixed(1)}] y[${bounds.minY.toFixed(1)}, ${bounds.maxY.toFixed(1)}] z[${bounds.minZ.toFixed(1)}, ${bounds.maxZ.toFixed(1)}]`,
  );
  console.log(`Quadtree levels=${levels} finestCell=${finestCell.toFixed(1)}m rootError=${rootError.toFixed(1)}`);
  console.log(`Occupied tiles: ${content.size}`);

  const parallel = Math.max(1, texture.threads > 0 ? texture.threads : Math.min(16, os.availableParallelism()));
  // Longest Processing Time (LPT) scheduling: process heaviest tiles first to eliminate tail idle time.
  const jobs = [...groups.entries()].sort((a, b) => b[1].weight - a[1].weight);
  const pool = createOsgbWorkerPool(Math.min(parallel, Math.max(1, jobs.length)));
  let written = 0;

  try {
    console.log(`Writing ${jobs.length} tiles across ${Math.min(parallel, Math.max(1, jobs.length))} workers`);
    let cursor = 0;
    const workerCount = Math.min(parallel, jobs.length);
    await Promise.all(Array.from({ length: workerCount }, async () => {
      while (cursor < jobs.length) {
        const index = cursor;
        cursor += 1;
        const [key, entry] = jobs[index];
        const [levelStr, x, y] = key.split('/');
        const level = Number(levelStr);
        const dest = path.join(outputDir, 'tiles', levelStr, x, `${y}.glb`);
        const byteLength = await pool.run({
          osgbPaths: entry.paths,
          dest,
          texLimit: texLimit(level, maxLevel, texture),
          outputUp,
          texture,
          level,
          maxLevel,
        });
        if (byteLength > 0) {
          written += 1;
          console.log(`  ${written}/${jobs.length}  ${key}  ${(byteLength / 1024).toFixed(0)} KB  ${formatElapsed(started)}`);
        }
      }
    }));
  } finally {
    await pool.close();
  }

  const subtree = encodeSubtree(maxLevel, available, content, 'QUADTREE');
  fs.mkdirSync(path.join(outputDir, 'subtrees', '0', '0'), { recursive: true });
  fs.writeFileSync(path.join(outputDir, 'subtrees', '0', '0', '0.subtree'), subtree);
  const tileset = tilesetDocument(bounds, rootError, levels, { transform: georef.transform }, 'QUADTREE');
  console.log(`Placed local origin at lon=${georef.longitude} lat=${georef.latitude} height=${georef.height} (UTM convergence compensated)`);
  fs.writeFileSync(path.join(outputDir, 'tileset.json'), JSON.stringify(tileset));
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
    const full = path.join(dir, entry.name);
    total += entry.isDirectory() ? dirSize(full) : fs.statSync(full).size;
  }
  return total;
}
