import type { Bounds, MeshData, TileGroups } from './types.js';

export function groupPositions(mesh: MeshData, group: MeshData['groups'][number]): Float32Array {
  return group.positions || mesh.positions || new Float32Array(0);
}

export function groupUvs(mesh: MeshData, group: MeshData['groups'][number]): Float32Array {
  return group.uvs || mesh.uvs || new Float32Array(0);
}

export function boundsOf(mesh: MeshData): Bounds {
  let minX = Infinity;
  let minY = Infinity;
  let minZ = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  let maxZ = -Infinity;
  const visit = (positions: Float32Array) => {
    for (let i = 0; i < positions.length; i += 3) {
      const x = positions[i];
      const y = positions[i + 1];
      const z = positions[i + 2];
      if (x < minX) minX = x;
      if (y < minY) minY = y;
      if (z < minZ) minZ = z;
      if (x > maxX) maxX = x;
      if (y > maxY) maxY = y;
      if (z > maxZ) maxZ = z;
    }
  };
  if (mesh.positions) visit(mesh.positions);
  else for (const group of mesh.groups) if (group.positions) visit(group.positions);
  return { minX, minY, minZ, maxX, maxY, maxZ };
}

export function binTriangles(mesh: MeshData, bounds: Bounds, deepest: number): Map<string, TileGroups> {
  const tiles = new Map<string, TileGroups>();
  const spanX = bounds.maxX - bounds.minX || 1;
  const spanY = bounds.maxY - bounds.minY || 1;
  const spanZ = bounds.maxZ - bounds.minZ || 1;
  const maxDiv = 1 << deepest;
  const invSpanX = maxDiv / spanX;
  const invSpanY = maxDiv / spanY;
  const invSpanZ = maxDiv / spanZ;

  // Bin once at the finest level using integer keys, then roll up bottom-up.
  const leafBuckets = new Map<number, TileGroups>();
  for (let g = 0; g < mesh.groups.length; g += 1) {
    const group = mesh.groups[g];
    const positions = groupPositions(mesh, group);
    const corners = group.corners;
    const triCount = corners.length / 6;
    for (let t = 0; t < triCount; t += 1) {
      const base = t * 6;
      const ai = corners[base] * 3;
      const bi = corners[base + 2] * 3;
      const ci = corners[base + 4] * 3;
      const cx = (positions[ai] + positions[bi] + positions[ci]) / 3;
      const cy = (positions[ai + 1] + positions[bi + 1] + positions[ci + 1]) / 3;
      const cz = (positions[ai + 2] + positions[bi + 2] + positions[ci + 2]) / 3;
      let lx = Math.floor((cx - bounds.minX) * invSpanX);
      let ly = Math.floor((cy - bounds.minY) * invSpanY);
      let lz = Math.floor((cz - bounds.minZ) * invSpanZ);
      if (lx < 0) lx = 0; else if (lx >= maxDiv) lx = maxDiv - 1;
      if (ly < 0) ly = 0; else if (ly >= maxDiv) ly = maxDiv - 1;
      if (lz < 0) lz = 0; else if (lz >= maxDiv) lz = maxDiv - 1;
      // Pack (lx, ly, lz) into a 30-bit integer (up to 10 bits per axis, deepest <= 10).
      const leafId = (lx << 20) | (ly << 10) | lz;
      let bucket = leafBuckets.get(leafId);
      if (!bucket) {
        bucket = new Map();
        leafBuckets.set(leafId, bucket);
      }
      let list = bucket.get(g);
      if (!list) {
        list = [];
        bucket.set(g, list);
      }
      list.push(t);
    }
  }

  for (const [leafId, bucket] of leafBuckets) {
    const lx = (leafId >> 20) & 1023;
    const ly = (leafId >> 10) & 1023;
    const lz = leafId & 1023;
    tiles.set(`${deepest}/${lx}/${ly}/${lz}`, bucket);
    for (let level = deepest - 1; level >= 0; level -= 1) {
      const shift = deepest - level;
      const key = `${level}/${lx >> shift}/${ly >> shift}/${lz >> shift}`;
      let parent = tiles.get(key);
      if (!parent) {
        parent = new Map();
        tiles.set(key, parent);
      }
      for (const [g, list] of bucket) {
        let pList = parent.get(g);
        if (!pList) {
          pList = [];
          parent.set(g, pList);
        }
        for (let i = 0; i < list.length; i += 1) pList.push(list[i]);
      }
    }
  }

  return tiles;
}
