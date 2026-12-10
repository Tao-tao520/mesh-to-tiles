import { Worker } from 'node:worker_threads';
import { Document } from '@gltf-transform/core';
import { KHRTextureBasisu } from '@gltf-transform/extensions';
import sharp from 'sharp';
import type { TextureSettings } from './texture.js';

interface BusyWorker extends Worker {
  busy: boolean;
  activeId: number | null;
  dead: boolean;
}

export interface KtxPool {
  encode(rgba: Uint8Array, width: number, height: number): Promise<Buffer>;
  encodeImage(image: Buffer, maxSize: number): Promise<Buffer>;
  close(): Promise<unknown>;
}

export function createKtxPool(size: number, settings: TextureSettings): KtxPool {
  let nextId = 0;
  let closed = false;
  const pending = new Map<number, { resolve: (buf: Buffer) => void; reject: (err: Error) => void }>();
  const queue: { id: number; message: object; transfer: ArrayBuffer[] }[] = [];
  const workers: BusyWorker[] = [];

  const dispatch = (worker: BusyWorker) => {
    if (closed || worker.dead || worker.busy) return;
    const job = queue.shift();
    if (!job) return;
    worker.busy = true;
    worker.activeId = job.id;
    worker.postMessage(job.message, job.transfer);
  };

  const spawnWorker = (): BusyWorker => {
    const worker = new Worker(new URL('./ktx2-worker.js', import.meta.url)) as BusyWorker;
    worker.busy = false;
    worker.activeId = null;
    worker.dead = false;
    worker.on('message', (msg: { id: number; error?: string; data?: Uint8Array }) => {
      const waiter = pending.get(msg.id);
      pending.delete(msg.id);
      worker.busy = false;
      worker.activeId = null;
      if (waiter) {
        if (msg.error) waiter.reject(new Error(msg.error));
        else waiter.resolve(Buffer.from(msg.data as Uint8Array));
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
        const replacement = spawnWorker();
        workers[idx] = replacement;
        dispatch(replacement);
      }
    });
    return worker;
  };

  for (let i = 0; i < size; i += 1) workers.push(spawnWorker());

  return {
    encode(rgba, width, height) {
      const id = nextId;
      nextId += 1;
      const copy = new Uint8Array(rgba.byteLength);
      copy.set(rgba);
      return new Promise((resolve, reject) => {
        pending.set(id, { resolve, reject });
        queue.push({
          id,
          message: {
            id,
            rgba: copy.buffer,
            width,
            height,
            quality: settings.ktx2Quality,
            compressionLevel: settings.ktxLevel,
            uastc: settings.uastc,
            zstd: settings.zstdLevel > 0,
          },
          transfer: [copy.buffer],
        });
        for (const worker of workers) dispatch(worker);
      });
    },
    encodeImage(image, maxSize) {
      const id = nextId;
      nextId += 1;
      const copy = new Uint8Array(image.byteLength);
      copy.set(image);
      return new Promise((resolve, reject) => {
        pending.set(id, { resolve, reject });
        queue.push({
          id,
          message: {
            id,
            image: copy.buffer,
            maxSize,
            quality: settings.ktx2Quality,
            compressionLevel: settings.ktxLevel,
            uastc: settings.uastc,
            zstd: settings.zstdLevel > 0,
          },
          transfer: [copy.buffer],
        });
        for (const worker of workers) dispatch(worker);
      });
    },
    close() {
      closed = true;
      return Promise.all(workers.map((worker) => worker.terminate()));
    },
  };
}

export async function encodeKtx2(doc: Document, pool: KtxPool, maxSize?: number): Promise<void> {
  doc.createExtension(KHRTextureBasisu).setRequired(true);
  const textures = doc.getRoot().listTextures();
  const encoded = await Promise.all(textures.map(async (texture) => {
    const image = texture.getImage();
    if (!image) throw new Error('Texture has no image.');
    if (maxSize) return { texture, ktx: await pool.encodeImage(Buffer.from(image), maxSize) };
    const decoded = await sharp(Buffer.from(image)).ensureAlpha().raw().toBuffer({ resolveWithObject: true });
    const ktx = await pool.encode(decoded.data, decoded.info.width, decoded.info.height);
    return { texture, ktx };
  }));
  for (const item of encoded) item.texture.setImage(item.ktx).setMimeType('image/ktx2');
}
