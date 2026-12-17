import sharp from 'sharp';

export type MeshCompression = 'meshopt' | 'draco' | 'none';

export interface TextureSettings {
  format: 'jpeg' | 'webp' | 'ktx2';
  quality: number;
  fineQuality: number;
  maxSize: number;
  ktx2Quality: number;
  uastc: boolean;
  threads: number;
  zstdLevel: number;
  ktxLevel: number;
  ktxPath?: string;
  ktxThreadsPerJob?: number;
  compression?: MeshCompression;
}

export function rasterQuality(settings: TextureSettings, level: number, maxLevel: number): number {
  if (level === maxLevel && settings.fineQuality > 0) return settings.fineQuality;
  return settings.quality;
}

export function limitTextureSize(size: number, settings: TextureSettings): number {
  if (settings.maxSize <= 0) return size;
  return Math.min(size, settings.maxSize);
}

export async function encodeRaster(image: Buffer, format: 'jpeg' | 'webp', quality: number, maxSize: number): Promise<Buffer> {
  let pipeline = sharp(image).rotate();
  if (maxSize > 0) pipeline = pipeline.resize(maxSize, maxSize, { fit: 'inside', withoutEnlargement: true });
  if (format === 'webp') return pipeline.webp({ quality }).toBuffer();
  return pipeline.jpeg({ quality }).toBuffer();
}

export async function encodeRawRaster(
  pixels: Uint8Array,
  width: number,
  height: number,
  channels: 3 | 4,
  format: 'jpeg' | 'webp',
  quality: number,
  maxSize = 0,
): Promise<Buffer> {
  let pipeline = sharp(pixels, { raw: { width, height, channels } });
  if (maxSize > 0 && (width > maxSize || height > maxSize)) {
    pipeline = pipeline.resize(maxSize, maxSize, { fit: 'inside', withoutEnlargement: true });
  }
  if (format === 'webp') return pipeline.webp({ quality }).toBuffer();
  return pipeline.jpeg({ quality }).toBuffer();
}
