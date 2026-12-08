import { PayloadError } from './map-compression.ts';

export const terrainAxes = {
  temperate: ['oceans', 'water', 'mountains'],
  subarctic: ['water', 'swamps', 'mountains'],
  dry: ['lakes', 'water', 'mountains'],
  tropical: ['ocean', 'islands', 'mountains'],
} as const;

export type InferenceClimate = keyof typeof terrainAxes;
export type TerrainLevels = [number, number, number];
export type TerrainInference =
  | { version: 1; status: 'oneCandidate' | 'equivalentTerrain' | 'unresolved'; climate: InferenceClimate; groups: TerrainLevels[][] }
  | { version: 1; status: 'noCandidate' | 'unsupported' | 'unavailable' };

function invalid(): never { throw new PayloadError('地形推测数据损坏'); }

const EMPTY_STATUS_KEYS = new Set(['version', 'status']);
const GROUP_STATUS_KEYS = new Set(['version', 'status', 'climate', 'groups']);

export function checkTerrainInference(input: unknown): TerrainInference | undefined {
  if (input === undefined) return undefined;
  if (!input || typeof input !== 'object' || Array.isArray(input) || !('version' in input) || input.version !== 1 || !('status' in input)) return invalid();
  const {status} = input;
  const keys = Object.keys(input);
  if (status === 'noCandidate' || status === 'unsupported' || status === 'unavailable') {
    if (keys.some(k => !EMPTY_STATUS_KEYS.has(k))) return invalid();
    return {version: 1, status};
  }
  if (status !== 'oneCandidate' && status !== 'equivalentTerrain' && status !== 'unresolved') return invalid();
  if (keys.some(k => !GROUP_STATUS_KEYS.has(k))) return invalid();
  if (!('climate' in input) || typeof input.climate !== 'string' || !Object.hasOwn(terrainAxes, input.climate)) return invalid();
  if (!('groups' in input) || !Array.isArray(input.groups) || !input.groups.length || input.groups.length > 125) return invalid();
  const groups: TerrainLevels[][] = [];
  const seen = new Set<string>();
  for (const group of input.groups) {
    if (!Array.isArray(group) || !group.length || group.length > 125) return invalid();
    const levels: TerrainLevels[] = [];
    for (const tuple of group) {
      if (!Array.isArray(tuple) || tuple.length !== 3 || !tuple.every(n => Number.isInteger(n) && n >= 1 && n <= 5)) return invalid();
      const key = tuple.join(',');
      if (seen.has(key)) return invalid();
      seen.add(key);
      levels.push([tuple[0], tuple[1], tuple[2]]);
    }
    groups.push(levels);
  }
  if ((status === 'oneCandidate') !== (seen.size === 1) || (status === 'unresolved') !== (groups.length > 1)) return invalid();
  return { version: 1, status, climate: input.climate as InferenceClimate, groups };
}
