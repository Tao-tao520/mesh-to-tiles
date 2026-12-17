import sharp from 'sharp';
import { spawn, spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

interface BasisEncoder {
  setCreateKTX2File(v: boolean): void;
  setKTX2UASTCSupercompression(v: boolean): void;
  setKTX2SRGBTransferFunc(v: boolean): void;
  setPerceptual(v: boolean): void;
  setMipSRGB(v: boolean): void;
  setQualityLevel(level: number): void;
  setCompressionLevel(level: number): void;
  setPackUASTCFlags?(flags: number): void;
  setNoSelectorRDO(v: boolean): void;
  setNoEndpointRDO(v: boolean): void;
  setUASTC(v: boolean): void;
  setMipGen(v: boolean): void;
  setSliceSourceImage(slice: number, data: Uint8Array, w: number, h: number, alpha: boolean): void;
  encode(output: Uint8Array): number;
  delete(): void;
}

interface BasisModule {
  BasisEncoder: new () => BasisEncoder;
  initializeBasis(): void;
}

export interface KtxEncodeOptions {
  quality?: number;
  compressionLevel?: number;
  uastc?: boolean;
  zstdLevel?: number;
  ktxPath?: string;
  threads?: number;
}

let basisPromise: Promise<BasisModule> | null = null;
let scratchOutput: Uint8Array = new Uint8Array(0);
let cachedKtxPath: string | null | undefined = undefined;
let cachedKtxKey: string | undefined = undefined;

function getScratchOutput(minBytes: number): Uint8Array {
  if (scratchOutput.byteLength < minBytes) {
    scratchOutput = new Uint8Array(minBytes);
  }
  return scratchOutput;
}

/**
 * Locate the native Khronos `ktx` CLI (KTX-Software 4.3+).
 * Priority: explicitPath -> KTX_PATH env -> bundled bin/<platform>-<arch>/ktx -> PATH.
 */
export function detectKtxBinary(explicitPath?: string): string | null {
  const key = explicitPath ?? process.env.KTX_PATH ?? '';
  if (cachedKtxPath !== undefined && cachedKtxKey === key) return cachedKtxPath;
  cachedKtxKey = key;

  const exe = process.platform === 'win32' ? 'ktx.exe' : 'ktx';
  const candidates: string[] = [];
  if (explicitPath) candidates.push(explicitPath);
  if (process.env.KTX_PATH) candidates.push(process.env.KTX_PATH);

  const thisDir = path.dirname(fileURLToPath(import.meta.url));
  const platformDir = `${process.platform}-${process.arch}`;
  candidates.push(
    path.join(thisDir, 'bin', platformDir, exe),
    path.join(thisDir, '..', 'bin', platformDir, exe),
    path.join(thisDir, 'bin', exe),
    path.join(thisDir, '..', 'bin', exe),
  );

  for (const candidate of candidates) {
    if (candidate && fs.existsSync(candidate)) {
      cachedKtxPath = candidate;
      return candidate;
    }
  }

  // Probe PATH for `ktx`
  const probe = spawnSync(exe, ['--version'], { stdio: 'ignore', windowsHide: true });
  if (probe.status === 0) {
    cachedKtxPath = exe;
    return exe;
  }

  cachedKtxPath = null;
  return null;
}

function encodeRawWithNativeKtx(
  ktxBin: string,
  pixels: Uint8Array,
  width: number,
  height: number,
  channels: 3 | 4,
  opts: KtxEncodeOptions,
): Promise<Uint8Array> {
  const quality = opts.quality ?? 128;
  const compressionLevel = opts.compressionLevel ?? 1;
  const uastc = opts.uastc === true;
  const zstdLevel = opts.zstdLevel ?? 0;
  const threads = Math.max(1, opts.threads ?? 1);
  const format = channels === 4 ? 'R8G8B8A8_SRGB' : 'R8G8B8_SRGB';

  const args: string[] = [
    'create',
    '--format', format,
    '--raw',
    '--width', String(width),
    '--height', String(height),
    '--threads', String(threads),
  ];

  if (uastc) {
    args.push('--encode', 'uastc', '--uastc-quality', String(Math.max(0, Math.min(4, quality))));
    if (zstdLevel > 0) {
      args.push('--zstd', String(Math.max(1, Math.min(22, zstdLevel))));
    }
  } else {
    args.push(
      '--encode', 'basis-lz',
      '--qlevel', String(Math.max(1, Math.min(255, quality))),
      '--clevel', String(Math.max(0, Math.min(6, compressionLevel))),
      '--no-endpoint-rdo',
      '--no-selector-rdo',
    );
  }

  // Read raw pixels from stdin, write KTX2 to stdout
  args.push('-', '-');

  return new Promise((resolve, reject) => {
    const child = spawn(ktxBin, args, {
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    });
    const outChunks: Buffer[] = [];
    const errChunks: Buffer[] = [];

    child.stdout.on('data', (chunk: Buffer) => outChunks.push(chunk));
    child.stderr.on('data', (chunk: Buffer) => errChunks.push(chunk));
    child.on('error', (err) => reject(err));
    child.on('close', (code) => {
      if (code !== 0) {
        const msg = Buffer.concat(errChunks).toString('utf8').trim();
        reject(new Error(`ktx create failed (exit ${code}): ${msg}`));
        return;
      }
      const out = Buffer.concat(outChunks);
      if (out.byteLength === 0) {
        reject(new Error('ktx create produced 0 bytes'));
        return;
      }
      resolve(new Uint8Array(out.buffer, out.byteOffset, out.byteLength));
    });

    child.stdin.on('error', () => {
      // Ignore EPIPE if child exited early; handled in close event.
    });
    child.stdin.end(Buffer.from(pixels.buffer, pixels.byteOffset, pixels.byteLength));
  });
}

function loadBasis(): Promise<BasisModule> {
  if (basisPromise) return basisPromise;
  basisPromise = (async () => {
    const nodeRequire = createRequire(import.meta.url);
    const entry = nodeRequire.resolve('@loaders.gl/textures');
    const libDir = path.join(path.dirname(entry), 'libs');
    const jsCode = fs.readFileSync(path.join(libDir, 'basis_encoder.js'), 'utf8');
    const wasm = fs.readFileSync(path.join(libDir, 'basis_encoder.wasm'));
    const wasmBinary = wasm.buffer.slice(wasm.byteOffset, wasm.byteOffset + wasm.byteLength);
    const sandbox: { exports: unknown } = { exports: {} };
    const wrapper = new Function('module', 'exports', 'require', '__filename', '__dirname', jsCode);
    wrapper(sandbox, sandbox.exports, nodeRequire, path.join(libDir, 'basis_encoder.js'), libDir);
    const createModule = sandbox.exports as (opts: { wasmBinary: ArrayBuffer }) => Promise<BasisModule>;
    const basis = await createModule({ wasmBinary });
    basis.initializeBasis();
    sharp.concurrency(1);
    return basis;
  })();
  return basisPromise;
}

function encodePixelsWasm(
  basis: BasisModule,
  rgba: Uint8Array,
  width: number,
  height: number,
  quality: number,
  compressionLevel: number,
  uastc: boolean,
  zstd: boolean,
): Uint8Array {
  const encoder = new basis.BasisEncoder();
  try {
    encoder.setCreateKTX2File(true);
    encoder.setKTX2SRGBTransferFunc(true);
    encoder.setPerceptual(true);
    encoder.setMipSRGB(true);
    encoder.setUASTC(uastc);
    if (uastc) {
      // Map UASTC quality 0..4 to Basis UASTC pack level flags (0=fastest, 1=faster, 2=default, 3=slower, 4=very slow).
      const uastcLevel = Math.max(0, Math.min(4, quality));
      if (typeof encoder.setPackUASTCFlags === 'function') {
        encoder.setPackUASTCFlags(uastcLevel);
      }
      encoder.setKTX2UASTCSupercompression(zstd);
    } else {
      encoder.setQualityLevel(quality);
      encoder.setCompressionLevel(compressionLevel);
      encoder.setNoEndpointRDO(true);
      encoder.setNoSelectorRDO(true);
      encoder.setKTX2UASTCSupercompression(false);
    }
    encoder.setMipGen(false);
    encoder.setSliceSourceImage(0, rgba, width, height, false);
    const output = getScratchOutput(Math.max(width * height * 4, 4096));
    const bytes = encoder.encode(output);
    if (!bytes) throw new Error('BasisEncoder returned 0 bytes');
    return output.slice(0, bytes);
  } finally {
    encoder.delete();
  }
}

export async function encodeRgbaToKtx2(
  rgba: Uint8Array,
  width: number,
  height: number,
  quality = 128,
  compressionLevel = 1,
  uastc = false,
  zstdLevel = 0,
  ktxPath?: string,
  threads = 1,
): Promise<Uint8Array> {
  const ktxBin = detectKtxBinary(ktxPath);
  if (ktxBin) {
    return encodeRawWithNativeKtx(ktxBin, rgba, width, height, 4, {
      quality,
      compressionLevel,
      uastc,
      zstdLevel,
      threads,
    });
  }
  return encodePixelsWasm(await loadBasis(), rgba, width, height, quality, compressionLevel, uastc, zstdLevel > 0);
}

export async function encodeRgbToKtx2(
  rgb: Uint8Array,
  width: number,
  height: number,
  quality = 128,
  compressionLevel = 1,
  uastc = false,
  zstdLevel = 0,
  ktxPath?: string,
  threads = 1,
): Promise<Uint8Array> {
  const ktxBin = detectKtxBinary(ktxPath);
  if (ktxBin) {
    // Native ktx create accepts raw R8G8B8_SRGB directly with zero RGB->RGBA expansion!
    return encodeRawWithNativeKtx(ktxBin, rgb, width, height, 3, {
      quality,
      compressionLevel,
      uastc,
      zstdLevel,
      threads,
    });
  }
  const pixelCount = width * height;
  const rgba = new Uint8Array(pixelCount * 4);
  for (let i = 0, s = 0, d = 0; i < pixelCount; i += 1, s += 3, d += 4) {
    rgba[d] = rgb[s];
    rgba[d + 1] = rgb[s + 1];
    rgba[d + 2] = rgb[s + 2];
    rgba[d + 3] = 255;
  }
  return encodePixelsWasm(await loadBasis(), rgba, width, height, quality, compressionLevel, uastc, zstdLevel > 0);
}

export async function encodeImageToKtx2(
  image: Uint8Array,
  maxSize: number | undefined,
  quality = 128,
  compressionLevel = 1,
  uastc = false,
  zstdLevel = 0,
  ktxPath?: string,
  threads = 1,
): Promise<Uint8Array> {
  const ktxBin = detectKtxBinary(ktxPath);
  let pipeline = sharp(image).rotate();
  if (maxSize) pipeline = pipeline.resize(maxSize, maxSize, { fit: 'inside', withoutEnlargement: true });
  if (ktxBin) {
    const decoded = await pipeline.removeAlpha().toColourspace('srgb').raw().toBuffer({ resolveWithObject: true });
    return encodeRawWithNativeKtx(ktxBin, decoded.data, decoded.info.width, decoded.info.height, 3, {
      quality,
      compressionLevel,
      uastc,
      zstdLevel,
      threads,
    });
  }
  const decoded = await pipeline.ensureAlpha().raw().toBuffer({ resolveWithObject: true });
  return encodePixelsWasm(await loadBasis(), decoded.data, decoded.info.width, decoded.info.height, quality, compressionLevel, uastc, zstdLevel > 0);
}
