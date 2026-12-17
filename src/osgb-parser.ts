import os from 'node:os';

const MAGIC_LOW = 0x6c910ea1;
const MAGIC_HIGH = 0x1afb4545;
const IS_LITTLE_ENDIAN = os.endianness() === 'LE';

export interface OsgbImage {
  data: Buffer;
  /** Present when image data is raw uncompressed RGB/RGBA pixels (decision === 0). */
  raw?: {
    width: number;
    height: number;
    channels: 3 | 4;
  };
}

export interface OsgbMesh {
  positions: Float32Array;
  uvs: Float32Array;
  indices: Uint32Array;
  image: OsgbImage | null;
  weight?: number;
}

export interface OsgbFile {
  meshes: OsgbMesh[];
  files: { name: string; rangeMax: number }[];
  children: OsgbFile[];
  radius: number;
}

export class OsgbReader {
  private offset = 0;
  private version = 0;
  private readonly ids = new Map<number, unknown>();
  private readonly images = new Map<number, OsgbImage | null>();
  private readonly brackets: number[] = [];

  constructor(private readonly data: Buffer, private readonly metadataOnly = false) {}

  parse(): OsgbFile {
    const low = this.data.readUInt32LE(0);
    const high = this.data.readUInt32LE(4);
    if (low !== MAGIC_LOW || high !== MAGIC_HIGH) throw new Error('Not an OSGB file.');
    this.offset = 8;
    const type = this.i32();
    this.version = this.i32();
    const attributes = this.i32();
    if (type !== 1) throw new Error(`Unsupported OSGB type ${type}.`);
    if (attributes & 0x2) throw new Error('OSGB schema blocks are not supported.');
    if (attributes & 0x1) {
      const domains = this.u32();
      for (let i = 0; i < domains; i += 1) {
        this.string();
        this.i32();
      }
    }
    const compressor = this.string();
    if (compressor !== '0') throw new Error(`Compressed OSGB (${compressor}) is not supported.`);
    const root = this.object();
    return asFile(root);
  }

  private object(): unknown {
    const className = this.string();
    if (className === 'NULL' || className === '') return null;
    const start = this.offset;
    const size = this.version > 148 ? Number(this.data.readBigUInt64LE(this.advance(8))) : this.i32();
    const end = start + size;
    const id = this.u32();
    const cached = this.ids.get(id);
    if (cached !== undefined) {
      this.offset = end;
      return cached;
    }
    const value = this.fields(className);
    if (this.offset > end) {
      throw new Error(`${className} overran its block by ${this.offset - end} bytes at ${start}.`);
    }
    this.offset = end;
    this.ids.set(id, value);
    return value;
  }

  private fields(className: string): unknown {
    if (this.metadataOnly && (
      className === 'osg::StateSet'
      || className === 'osg::Material'
      || className === 'osg::Texture2D'
      || className === 'osg::DefaultUserDataContainer'
    )) {
      return null;
    }
    if (className === 'osg::Group') return this.group();
    if (className === 'osg::PagedLOD') return this.pagedLod();
    if (className === 'osg::Geode') return this.geode();
    if (className === 'osg::Geometry') return this.geometry();
    if (className === 'osg::StateSet') return this.stateSet();
    if (className === 'osg::Material') return this.material();
    if (className === 'osg::Texture2D') return this.texture2d();
    if (className === 'osg::DefaultUserDataContainer') return this.userData();
    if (className === 'osg::UserDataContainer') return this.baseObject();
    if (className.endsWith('Array')) return this.array(className);
    if (className.startsWith('osg::DrawElements')) return this.drawElements(className);
    if (className === 'osg::DrawArrays') return this.drawArrays();
    return { kind: 'skip' };
  }

  private baseObject(): { name: string } {
    const name = this.string();
    this.i32();
    if (this.bool()) this.object();
    return { name };
  }

  private nodeTail(): OsgbImage | null {
    if (this.bool()) this.skipBracket();
    for (let i = 0; i < 4; i += 1) {
      if (this.bool()) this.object();
    }
    this.bool();
    this.u32();
    return this.bool() ? (this.object() as OsgbImage | null) : null;
  }

  private group(): OsgbFile {
    this.baseObject();
    const image = this.nodeTail();
    const children: unknown[] = [];
    if (this.bool()) {
      const count = this.u32();
      this.bracket();
      for (let i = 0; i < count; i += 1) children.push(this.object());
      this.endBracket();
    }
    return mergeFile(children, image, this.metadataOnly);
  }

  private geode(): OsgbFile {
    this.baseObject();
    const stateImage = this.nodeTail();
    const meshes: OsgbMesh[] = [];
    if (this.bool()) {
      const count = this.u32();
      this.bracket();
      for (let i = 0; i < count; i += 1) {
        const geometry = this.object() as OsgbMesh[] | null;
        if (geometry) meshes.push(...geometry);
      }
      this.endBracket();
    }
    if (stateImage) {
      for (const mesh of meshes) if (!mesh.image) mesh.image = stateImage;
    }
    return { meshes, files: [], children: [], radius: this.metadataOnly ? 0 : radiusOf(meshes) };
  }

  private pagedLod(): OsgbFile {
    this.baseObject();
    const stateImage = this.nodeTail();
    this.i32();
    let radius = 0;
    if (this.bool()) {
      this.f64();
      this.f64();
      this.f64();
      radius = this.f64();
    }
    const pixel = this.i32() === 1;
    const ranges: { min: number; max: number }[] = [];
    if (this.bool()) {
      const count = this.u32();
      this.bracket();
      for (let i = 0; i < count; i += 1) ranges.push({ min: this.f32(), max: this.f32() });
      this.endBracket();
    }
    this.bool();
    if (this.bool()) this.string();
    this.u32();
    this.bool();
    const files: { name: string; rangeMax: number }[] = [];
    if (this.bool()) {
      const count = this.u32();
      this.bracket();
      for (let i = 0; i < count; i += 1) {
        const name = this.string();
        if (name) files.push({ name, rangeMax: ranges[i]?.max ?? 0 });
      }
      this.endBracket();
      const priorities = this.u32();
      this.bracket();
      for (let i = 0; i < priorities; i += 1) {
        this.f32();
        this.f32();
      }
      this.endBracket();
    }
    const children: unknown[] = [];
    if (this.bool()) {
      const count = this.u32();
      if (count > 0) {
        this.bracket();
        for (let i = 0; i < count; i += 1) children.push(this.object());
        this.endBracket();
      }
    }
    const file = mergeFile(children, stateImage, this.metadataOnly);
    file.files.push(...files);
    if (!pixel && ranges.length) file.radius = Math.max(file.radius, ...ranges.map((range) => range.max));
    else if (radius > 0) file.radius = Math.max(file.radius, radius);
    return file;
  }

  private geometry(): OsgbMesh[] {
    this.baseObject();
    const image = this.version < 154 ? this.drawableTail() : null;
    const count = this.u32();
    const primitives: { mode: number; indices: number[] }[] = [];
    for (let i = 0; i < count; i += 1) {
      const primitive = this.object() as { mode: number; indices: number[] } | null;
      if (primitive) primitives.push(primitive);
    }
    const vertexArray = this.bool() ? (this.object() as Float32Array | null) : null;
    if (this.metadataOnly) {
      let weight = 0;
      for (const primitive of primitives) weight += primitive.indices.length;
      if (!vertexArray || vertexArray.length < 3 || weight === 0) return [];
      return [{ positions: vertexArray, uvs: new Float32Array(0), indices: new Uint32Array(0), image: null, weight }];
    }
    if (this.bool()) this.object();
    if (this.bool()) this.object();
    if (this.bool()) this.object();
    if (this.bool()) this.object();
    const texCount = this.u32();
    let uvs: Float32Array | null = null;
    for (let i = 0; i < texCount; i += 1) {
      const array = this.object() as Float32Array | null;
      if (i === 0 && array instanceof Float32Array) uvs = array;
    }
    const attribCount = this.u32();
    for (let i = 0; i < attribCount; i += 1) this.object();
    if (!vertexArray || vertexArray.length < 3) return [];
    const uvData = uvs && uvs.length >= 2 ? uvs : new Float32Array((vertexArray.length / 3) * 2);
    const meshes: OsgbMesh[] = [];
    for (const primitive of primitives) {
      const indices = triangleIndices(primitive.mode, primitive.indices);
      if (!indices.length) continue;
      meshes.push({ positions: vertexArray, uvs: uvData, indices: Uint32Array.from(indices), image });
    }
    return meshes;
  }

  private drawableTail(): OsgbImage | null {
    const image = this.bool() ? (this.object() as OsgbImage | null) : null;
    if (this.bool()) this.skipBracket();
    if (this.bool()) this.object();
    if (this.bool()) this.object();
    this.bool();
    this.bool();
    this.bool();
    for (let i = 0; i < 4; i += 1) if (this.bool()) this.object();
    return image;
  }

  private stateSet(): OsgbImage | null {
    this.baseObject();
    let image: OsgbImage | null = null;
    if (this.bool()) this.modes();
    if (this.bool()) image = this.attributes() ?? image;
    if (this.bool()) {
      const units = this.u32();
      this.bracket();
      for (let i = 0; i < units; i += 1) this.modes();
      this.endBracket();
    }
    if (this.bool()) {
      const units = this.u32();
      this.bracket();
      for (let i = 0; i < units; i += 1) {
        const found = this.attributes();
        if (found) image = found;
      }
      this.endBracket();
    }
    if (this.bool()) {
      const count = this.u32();
      this.bracket();
      for (let i = 0; i < count; i += 1) {
        this.object();
        this.i32();
      }
      this.endBracket();
    }
    this.i32();
    this.i32();
    this.i32();
    this.string();
    this.bool();
    if (this.bool()) this.object();
    if (this.bool()) this.object();
    return image;
  }

  private modes(): void {
    const count = this.u32();
    if (!count) return;
    this.bracket();
    for (let i = 0; i < count; i += 1) {
      this.i32();
      this.i32();
    }
    this.endBracket();
  }

  private attributes(): OsgbImage | null {
    const count = this.u32();
    if (!count) return null;
    this.bracket();
    let image: OsgbImage | null = null;
    for (let i = 0; i < count; i += 1) {
      const value = this.object();
      this.i32();
      if (isOsgbImage(value)) image = value;
    }
    this.endBracket();
    return image;
  }

  private material(): null {
    this.baseObject();
    if (this.bool()) this.object();
    if (this.bool()) this.object();
    this.i32();
    for (let i = 0; i < 5; i += 1) {
      if (!this.bool()) continue;
      this.bool();
      if (i === 4) {
        this.f32();
        this.f32();
      } else {
        this.skip(16);
        this.skip(16);
      }
    }
    return null;
  }

  private texture2d(): OsgbImage | null {
    this.baseObject();
    if (this.bool()) this.object();
    if (this.bool()) this.object();
    for (let i = 0; i < 5; i += 1) {
      if (this.bool()) this.i32();
    }
    this.f32();
    this.bool();
    this.bool();
    this.bool();
    this.bool();
    this.skip(32);
    this.i32();
    this.i32();
    if (this.bool()) this.i32();
    if (this.bool()) this.i32();
    if (this.bool()) this.i32();
    this.bool();
    this.i32();
    this.i32();
    this.f32();
    if (this.bool()) this.skip(4 + 4 + 1 + 4 + 4 + 4);
    if (this.bool()) this.string();
    const image = this.bool() ? this.image() : null;
    this.i32();
    this.i32();
    return image;
  }

  private image(): OsgbImage | null {
    const className = this.string();
    if (className === 'NULL') return null;
    const id = this.u32();
    if (this.images.has(id)) return this.images.get(id) ?? null;
    this.string(); // fileName
    this.i32();
    const decision = this.i32();
    let image: OsgbImage | null = null;
    if (decision === 0) {
      this.i32();
      const s = this.i32();
      const t = this.i32();
      this.i32();
      this.i32();
      const pixelFormat = this.i32();
      const dataType = this.i32();
      this.i32();
      this.i32();
      const size = this.u32();
      const bytes = this.take(size);
      image = buildRawImage(bytes, s, t, pixelFormat, dataType);
    } else if (decision === 1) {
      const size = this.u32();
      const bytes = this.take(size);
      image = bytes.length ? { data: Buffer.from(bytes) } : null;
    }
    if (decision === 0) {
      const levels = this.u32();
      for (let i = 0; i < levels; i += 1) this.u32();
    }
    this.baseObject();
    this.images.set(id, image);
    return image;
  }

  private array(className: string): Float32Array | null {
    this.baseObject();
    if (this.version >= 147 && this.bool()) this.object();
    this.i32();
    this.bool();
    this.bool();
    const count = this.u32();
    if (className === 'osg::Vec3Array') {
      return this.readFloat32Bulk(count * 3);
    }
    if (className === 'osg::Vec2Array') {
      return this.readFloat32Bulk(count * 2);
    }
    const width = arrayWidth(className);
    this.skip(count * width);
    return null;
  }

  private readFloat32Bulk(floatCount: number): Float32Array {
    const byteLen = floatCount * 4;
    const start = this.advance(byteLen);
    const out = new Float32Array(floatCount);
    if (IS_LITTLE_ENDIAN) {
      Buffer.from(out.buffer, out.byteOffset, byteLen).set(this.data.subarray(start, start + byteLen));
    } else {
      for (let i = 0; i < floatCount; i += 1) {
        out[i] = this.data.readFloatLE(start + i * 4);
      }
    }
    return out;
  }

  private drawElements(className: string): { mode: number; indices: number[] } {
    this.baseObject();
    if (this.version >= 147 && this.bool()) this.object();
    this.i32();
    const mode = this.i32();
    const count = this.u32();
    const indices: number[] = new Array(count);
    if (className.endsWith('UInt')) {
      for (let i = 0; i < count; i += 1) indices[i] = this.u32();
    } else if (className.endsWith('UShort')) {
      for (let i = 0; i < count; i += 1) indices[i] = this.u16();
    } else {
      for (let i = 0; i < count; i += 1) indices[i] = this.u8();
    }
    return { mode, indices };
  }

  private drawArrays(): { mode: number; indices: number[] } {
    this.baseObject();
    if (this.version >= 147 && this.bool()) this.object();
    this.i32();
    const mode = this.i32();
    const first = this.i32();
    const count = this.i32();
    const indices: number[] = new Array(count);
    for (let i = 0; i < count; i += 1) indices[i] = first + i;
    return { mode, indices };
  }

  private userData(): null {
    this.baseObject();
    if (this.bool()) {
      this.bracket();
      this.object();
      this.endBracket();
    }
    if (this.bool()) {
      const count = this.u32();
      this.bracket();
      for (let i = 0; i < count; i += 1) this.string();
      this.endBracket();
    }
    if (this.bool()) {
      const count = this.u32();
      this.bracket();
      for (let i = 0; i < count; i += 1) this.object();
      this.endBracket();
    }
    return null;
  }

  private skipBracket(): void {
    this.bracket();
    this.offset = this.brackets.pop() ?? this.offset;
  }

  private bracket(): void {
    const start = this.offset;
    const size = this.version > 148 ? Number(this.data.readBigUInt64LE(this.advance(8))) : this.i32();
    this.brackets.push(start + size);
  }

  private endBracket(): void {
    const end = this.brackets.pop();
    if (end === undefined) throw new Error('Unbalanced OSGB block.');
    if (this.offset > end) throw new Error(`OSGB block overrun at ${this.offset}.`);
    this.offset = end;
  }

  private bool(): boolean { return this.u8() !== 0; }

  private string(): string {
    const size = this.i32();
    if (size < 0) throw new Error('Negative OSGB string.');
    const start = this.offset;
    this.advance(size);
    return this.data.toString('utf8', start, this.offset);
  }

  private take(size: number): Buffer {
    const start = this.offset;
    this.advance(size);
    return this.data.subarray(start, start + size);
  }

  private skip(size: number): void {
    this.advance(size);
  }

  private advance(size: number): number {
    if (this.offset + size > this.data.length) throw new Error(`OSGB truncated at ${this.offset}.`);
    const current = this.offset;
    this.offset += size;
    return current;
  }

  private u8(): number { return this.data.readUInt8(this.advance(1)); }
  private u16(): number { return this.data.readUInt16LE(this.advance(2)); }
  private i32(): number { return this.data.readInt32LE(this.advance(4)); }
  private u32(): number { return this.data.readUInt32LE(this.advance(4)); }
  private f32(): number { return this.data.readFloatLE(this.advance(4)); }
  private f64(): number { return this.data.readDoubleLE(this.advance(8)); }
}

function isOsgbImage(value: unknown): value is OsgbImage {
  return Boolean(value && typeof value === 'object' && 'data' in value && Buffer.isBuffer((value as OsgbImage).data));
}

function arrayWidth(className: string): number {
  if (className.includes('Matrixd')) return 128;
  if (className.includes('Matrixf') || className.includes('Matrix')) return 64;
  if (className.includes('Vec4d')) return 32;
  if (className.includes('Vec3d')) return 24;
  if (className.includes('Vec2d') || className.includes('Vec4b') || className.includes('Vec4ub')) {
    return className.includes('Vec2d') ? 16 : 4;
  }
  if (className.includes('Vec4s') || className.includes('Vec4us')) return 8;
  if (className.includes('Vec4')) return 16;
  if (className.includes('Vec3b') || className.includes('Vec3ub')) return 3;
  if (className.includes('Vec3s') || className.includes('Vec3us')) return 6;
  if (className.includes('Vec3')) return 12;
  if (className.includes('Vec2b') || className.includes('Vec2ub')) return 2;
  if (className.includes('Vec2s') || className.includes('Vec2us')) return 4;
  if (className.includes('Vec2') || className.includes('Double')) return 8;
  if (className.includes('Short') || className.includes('UShort')) return 2;
  if (className.includes('Byte') || className.includes('UByte')) return 1;
  // osg::FloatArray, osg::IntArray, osg::UIntArray -> 4 bytes
  return 4;
}

function triangleIndices(mode: number, indices: number[]): number[] {
  const out: number[] = [];
  if (mode === 4) {
    for (let i = 0; i + 2 < indices.length; i += 3) out.push(indices[i], indices[i + 1], indices[i + 2]);
  } else if (mode === 5) {
    for (let i = 0; i + 2 < indices.length; i += 1) {
      if (i % 2 === 0) out.push(indices[i], indices[i + 1], indices[i + 2]);
      else out.push(indices[i + 1], indices[i], indices[i + 2]);
    }
  } else if (mode === 6) {
    for (let i = 1; i + 1 < indices.length; i += 1) out.push(indices[0], indices[i], indices[i + 1]);
  } else if (mode === 7) {
    for (let i = 0; i + 3 < indices.length; i += 4) out.push(indices[i], indices[i + 1], indices[i + 2], indices[i], indices[i + 2], indices[i + 3]);
  }
  return out;
}

function mergeFile(children: unknown[], image: OsgbImage | null, skipRadius = false): OsgbFile {
  const file: OsgbFile = { meshes: [], files: [], children: [], radius: 0 };
  for (const child of children) {
    if (!child || typeof child !== 'object') continue;
    const node = child as OsgbFile;
    if (!node.meshes || !node.files) continue;
    if (image) for (const mesh of node.meshes) if (!mesh.image) mesh.image = image;
    file.meshes.push(...node.meshes);
    file.files.push(...node.files);
    file.children.push(...node.children);
    file.radius = Math.max(file.radius, node.radius);
  }
  if (!skipRadius) file.radius = Math.max(file.radius, radiusOf(file.meshes));
  return file;
}

function asFile(value: unknown): OsgbFile {
  if (value && typeof value === 'object' && 'meshes' in value) return value as OsgbFile;
  return { meshes: [], files: [], children: [], radius: 1 };
}

function radiusOf(meshes: OsgbMesh[]): number {
  let max = 0;
  for (const mesh of meshes) {
    for (let i = 0; i < mesh.positions.length; i += 3) {
      const r = Math.hypot(mesh.positions[i], mesh.positions[i + 1], mesh.positions[i + 2]);
      if (r > max) max = r;
    }
  }
  return max;
}

function buildRawImage(
  bytes: Buffer,
  width: number,
  height: number,
  pixelFormat: number,
  dataType: number,
): OsgbImage | null {
  if (!bytes.length) return null;
  if (width > 0 && height > 0 && dataType === 0x1401) {
    const channels = pixelFormat === 0x1907 ? 3 : pixelFormat === 0x1908 ? 4 : 0;
    if (channels === 3 || channels === 4) {
      const expected = width * height * channels;
      if (bytes.length >= expected) {
        return {
          data: Buffer.from(bytes.subarray(0, expected)),
          raw: { width, height, channels },
        };
      }
    }
  }
  return { data: Buffer.from(bytes) };
}
