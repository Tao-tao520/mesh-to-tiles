export interface Bounds {
  minX: number;
  minY: number;
  minZ: number;
  maxX: number;
  maxY: number;
  maxZ: number;
}

export interface ImageSource {
  /** Cache key (file path or unique memory key). */
  key: string;
  /** File path on disk, if backed by a file. */
  filePath?: string;
  /** Encoded image bytes in memory, if extracted from GLB. */
  buffer?: Buffer;
}

export interface MaterialGroup {
  name: string;
  image: ImageSource;
  /** Interleaved position index, texcoord index, three corners per triangle. */
  corners: Uint32Array;
  /** Flat xyz Float32Array when per-group positions are used. */
  positions?: Float32Array;
  /** Flat uv Float32Array when per-group uvs are used. */
  uvs?: Float32Array;
}

export interface MeshData {
  /** Flat xyz Float32Array when shared across groups. */
  positions: Float32Array | null;
  /** Flat uv Float32Array when shared across groups. */
  uvs: Float32Array | null;
  groups: MaterialGroup[];
}

export interface BakedMesh {
  positions: Float32Array;
  uvs: Float32Array;
  indices: Uint32Array;
  /** Raw RGB pixel buffer (3 bytes per pixel), width * height * 3. */
  pixels: Uint8Array;
  width: number;
  height: number;
}

export type TileGroups = Map<number, number[]>;
