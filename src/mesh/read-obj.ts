import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import type { ImageSource, MaterialGroup, MeshData } from '../types.js';

export function toZUp(up: 'z' | 'y', x: number, y: number, z: number): [number, number, number] {
  if (up === 'z') return [x, y, z];
  return [x, -z, y];
}

function parseMapKdPath(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed.startsWith('-')) return trimmed;
  // Skip MTL texture options like -s 1 1 1, -o 0 0 0, -bm 1.0, -clamp on, etc.
  const tokens = trimmed.split(/\s+/);
  let i = 0;
  while (i < tokens.length && tokens[i].startsWith('-')) {
    const flag = tokens[i];
    i += 1;
    if (flag === '-s' || flag === '-o' || flag === '-t') i += 3;
    else if (flag === '-mm') i += 2;
    else i += 1;
  }
  return tokens.slice(i).join(' ');
}

function readMtl(mtlPath: string, dir: string, target: Map<string, string>): void {
  if (!fs.existsSync(mtlPath)) return;
  let name: string | null = null;
  for (const rawLine of fs.readFileSync(mtlPath, 'utf8').split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    if (line.startsWith('newmtl ') || line.startsWith('newmtl\t')) {
      name = line.slice(7).trim();
    } else if ((line.startsWith('map_Kd ') || line.startsWith('map_Kd\t')) && name) {
      const texFile = parseMapKdPath(line.slice(7));
      if (texFile) target.set(name, path.resolve(dir, texFile));
    }
  }
}

export async function readObj(objPath: string, up: 'z' | 'y'): Promise<MeshData> {
  const dir = path.dirname(objPath);
  const posList: number[] = [];
  const uvList: number[] = [];
  const groups = new Map<string, { name: string; image: ImageSource; corners: number[] }>();
  const mtl = new Map<string, string>();
  let current: { name: string; image: ImageSource; corners: number[] } | null = null;
  let fallbackUvIndex = -1;

  const ensureFallbackUv = (): number => {
    if (fallbackUvIndex < 0) {
      fallbackUvIndex = uvList.length / 2;
      uvList.push(0, 0);
    }
    return fallbackUvIndex;
  };

  const lines = readline.createInterface({
    input: fs.createReadStream(objPath),
    crlfDelay: Infinity,
  });
  for await (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    if (line.startsWith('v ') || line.startsWith('v\t')) {
      const p = line.split(/\s+/);
      const [x, y, z] = toZUp(up, Number(p[1]), Number(p[2]), Number(p[3]));
      posList.push(x, y, z);
    } else if (line.startsWith('vt ') || line.startsWith('vt\t')) {
      const p = line.split(/\s+/);
      uvList.push(Number(p[1]), Number(p[2]));
    } else if (line.startsWith('mtllib ') || line.startsWith('mtllib\t')) {
      readMtl(path.resolve(dir, line.slice(7).trim()), dir, mtl);
    } else if (line.startsWith('usemtl ') || line.startsWith('usemtl\t')) {
      const name = line.slice(7).trim();
      current = groups.get(name) ?? null;
      if (!current) {
        const imagePath = mtl.get(name);
        if (!imagePath) throw new Error(`Material ${name} has no map_Kd.`);
        current = { name, image: { key: imagePath, filePath: imagePath }, corners: [] };
        groups.set(name, current);
      }
    } else if (line.startsWith('f ') || line.startsWith('f\t')) {
      if (!current) throw new Error('Face before usemtl.');
      const posCount = posList.length / 3;
      const uvCount = uvList.length / 2;
      const parts = line.split(/\s+/).slice(1);
      const face: [number, number][] = [];
      for (const part of parts) {
        const [viStr, tiStr] = part.split('/');
        const rawVi = Number(viStr);
        const vi = rawVi < 0 ? posCount + rawVi : rawVi - 1;
        let ti: number;
        if (!tiStr) {
          ti = ensureFallbackUv();
        } else {
          const rawTi = Number(tiStr);
          ti = rawTi < 0 ? uvCount + rawTi : rawTi - 1;
          if (ti < 0 || ti >= uvCount) ti = ensureFallbackUv();
        }
        face.push([vi, ti]);
      }
      for (let i = 1; i < face.length - 1; i += 1) {
        current.corners.push(
          face[0][0], face[0][1],
          face[i][0], face[i][1],
          face[i + 1][0], face[i + 1][1],
        );
      }
    }
  }

  const outGroups: MaterialGroup[] = [];
  for (const g of groups.values()) {
    if (!g.corners.length) continue;
    outGroups.push({
      name: g.name,
      image: g.image,
      corners: Uint32Array.from(g.corners),
    });
  }
  return {
    positions: Float32Array.from(posList),
    uvs: Float32Array.from(uvList),
    groups: outGroups,
  };
}
