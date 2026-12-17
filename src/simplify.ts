/**
 * Watertight spatial-grid vertex clustering simplifier for baked atlas meshes.
 * - All vertices falling into the same 3D voxel share the EXACT same collapsed 3D position,
 *   so UV seams never tear open.
 * - Tile boundary vertices (on open edges used by only 1 triangle) are locked to their
 *   original 3D positions so adjacent tiles never crack apart.
 * - Uses numeric / BigInt keys instead of strings to avoid GC overhead on large meshes.
 */
const BIAS_21 = 1048576n; // 2^20 offset for signed 21-bit quantized coords
const MASK_21 = 0x1fffffn;

function pack3i(x: number, y: number, z: number): bigint {
  const bx = (BigInt(x) + BIAS_21) & MASK_21;
  const by = (BigInt(y) + BIAS_21) & MASK_21;
  const bz = (BigInt(z) + BIAS_21) & MASK_21;
  return (bx << 42n) | (by << 21n) | bz;
}

export function simplifyMesh(
  positions: Float32Array,
  uvs: Float32Array,
  indices: Uint32Array,
  cellSize: number,
): { positions: Float32Array; uvs: Float32Array; indices: Uint32Array } {
  const triCount = indices.length / 3;
  if (cellSize <= 0 || triCount <= 256) {
    return { positions, uvs, indices };
  }

  const vertCount = positions.length / 3;

  // 1. Identify boundary vertices (belonging to edges referenced by only 1 triangle)
  //    using quantized 3D position keys so UV-seam duplicate vertices count as the same geometric edge.
  const posKeyOf = new Int32Array(vertCount);
  const posHash = new Map<bigint, number>();
  let uniquePosCount = 0;
  for (let i = 0; i < vertCount; i += 1) {
    const p3 = i * 3;
    const k = pack3i(
      Math.round(positions[p3] * 1e4),
      Math.round(positions[p3 + 1] * 1e4),
      Math.round(positions[p3 + 2] * 1e4),
    );
    let pid = posHash.get(k);
    if (pid === undefined) {
      pid = uniquePosCount;
      uniquePosCount += 1;
      posHash.set(k, pid);
    }
    posKeyOf[i] = pid;
  }

  // Pack undirected edge (min(a,b), max(a,b)) into a single JS safe integer (up to 67M unique positions).
  const stride = Math.max(1, uniquePosCount);
  const edgeCounts = new Map<number, number>();
  const incEdge = (a: number, b: number) => {
    const k = a < b ? a * stride + b : b * stride + a;
    edgeCounts.set(k, (edgeCounts.get(k) ?? 0) + 1);
  };
  for (let t = 0; t < indices.length; t += 3) {
    const a = posKeyOf[indices[t]];
    const b = posKeyOf[indices[t + 1]];
    const c = posKeyOf[indices[t + 2]];
    incEdge(a, b);
    incEdge(b, c);
    incEdge(c, a);
  }

  const lockedPos = new Uint8Array(uniquePosCount);
  for (const [k, count] of edgeCounts) {
    if (count === 1) {
      const a = Math.floor(k / stride);
      const b = k - a * stride;
      lockedPos[a] = 1;
      lockedPos[b] = 1;
    }
  }

  // 2. Cluster interior vertices by 3D voxel ONLY for shared 3D position,
  //    while keeping distinct UV clusters (per voxel + coarse UV bucket) pointing to the SAME 3D position.
  const invCell = 1 / cellSize;
  const voxelMap = new Map<bigint, number>();
  const voxelSumX: number[] = [];
  const voxelSumY: number[] = [];
  const voxelSumZ: number[] = [];
  const voxelCount: number[] = [];

  const vertVoxel = new Int32Array(vertCount);
  for (let i = 0; i < vertCount; i += 1) {
    if (lockedPos[posKeyOf[i]]) {
      vertVoxel[i] = -1;
      continue;
    }
    const p3 = i * 3;
    const x = positions[p3];
    const y = positions[p3 + 1];
    const z = positions[p3 + 2];
    const vKey = pack3i(Math.floor(x * invCell), Math.floor(y * invCell), Math.floor(z * invCell));
    let vid = voxelMap.get(vKey);
    if (vid === undefined) {
      vid = voxelCount.length;
      voxelMap.set(vKey, vid);
      voxelSumX.push(x);
      voxelSumY.push(y);
      voxelSumZ.push(z);
      voxelCount.push(1);
    } else {
      voxelSumX[vid] += x;
      voxelSumY[vid] += y;
      voxelSumZ[vid] += z;
      voxelCount[vid] += 1;
    }
    vertVoxel[i] = vid;
  }

  const outPos: number[] = [];
  const outUv: number[] = [];
  const remap = new Int32Array(vertCount);
  const uvClusterMap = new Map<number, number>();
  const uvSumU: number[] = [];
  const uvSumV: number[] = [];
  const uvCounts: number[] = [];
  const clusterToOutIdx: number[] = [];

  for (let i = 0; i < vertCount; i += 1) {
    const vid = vertVoxel[i];
    const p3 = i * 3;
    const t2 = i * 2;
    if (vid === -1) {
      const idx = outPos.length / 3;
      outPos.push(positions[p3], positions[p3 + 1], positions[p3 + 2]);
      outUv.push(uvs[t2], uvs[t2 + 1]);
      remap[i] = idx;
    } else {
      const u = uvs[t2];
      const v = uvs[t2 + 1];
      const ub = (Math.floor(u * 16) + 128) & 0xff;
      const vb = (Math.floor(v * 16) + 128) & 0xff;
      const key = vid * 65536 + (ub << 8) + vb;
      let cid = uvClusterMap.get(key);
      if (cid === undefined) {
        cid = uvCounts.length;
        uvClusterMap.set(key, cid);
        const inv = 1 / voxelCount[vid];
        const idx = outPos.length / 3;
        outPos.push(voxelSumX[vid] * inv, voxelSumY[vid] * inv, voxelSumZ[vid] * inv);
        outUv.push(u, v);
        uvSumU.push(u);
        uvSumV.push(v);
        uvCounts.push(1);
        clusterToOutIdx.push(idx);
      } else {
        uvSumU[cid] += u;
        uvSumV[cid] += v;
        uvCounts[cid] += 1;
      }
      remap[i] = clusterToOutIdx[cid];
    }
  }

  for (let cid = 0; cid < uvCounts.length; cid += 1) {
    const idx = clusterToOutIdx[cid];
    const inv = 1 / uvCounts[cid];
    outUv[idx * 2] = uvSumU[cid] * inv;
    outUv[idx * 2 + 1] = uvSumV[cid] * inv;
  }

  // 3. Rebuild triangles, dropping any triangle whose 3 corners collapse to fewer than 3 distinct 3D positions.
  const outIdx: number[] = [];
  for (let t = 0; t < indices.length; t += 3) {
    const i0 = indices[t];
    const i1 = indices[t + 1];
    const i2 = indices[t + 2];
    const g0 = vertVoxel[i0] === -1 ? -(posKeyOf[i0] + 1) : vertVoxel[i0];
    const g1 = vertVoxel[i1] === -1 ? -(posKeyOf[i1] + 1) : vertVoxel[i1];
    const g2 = vertVoxel[i2] === -1 ? -(posKeyOf[i2] + 1) : vertVoxel[i2];
    if (g0 === g1 || g1 === g2 || g0 === g2) continue;
    outIdx.push(remap[i0], remap[i1], remap[i2]);
  }

  if (outIdx.length < 3) {
    return { positions, uvs, indices };
  }

  // Compact unreferenced vertices
  const used = new Int32Array(outPos.length / 3).fill(-1);
  const finalPos: number[] = [];
  const finalUv: number[] = [];
  const finalIdx = new Uint32Array(outIdx.length);
  for (let i = 0; i < outIdx.length; i += 1) {
    const oldIdx = outIdx[i];
    let newIdx = used[oldIdx];
    if (newIdx === -1) {
      newIdx = finalPos.length / 3;
      used[oldIdx] = newIdx;
      finalPos.push(outPos[oldIdx * 3], outPos[oldIdx * 3 + 1], outPos[oldIdx * 3 + 2]);
      finalUv.push(outUv[oldIdx * 2], outUv[oldIdx * 2 + 1]);
    }
    finalIdx[i] = newIdx;
  }

  return {
    positions: Float32Array.from(finalPos),
    uvs: Float32Array.from(finalUv),
    indices: finalIdx,
  };
}
