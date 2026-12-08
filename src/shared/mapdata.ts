import { checkTerrainInference } from './terrain-inference.ts';
import {checkNetworkFacts} from './network-facts.ts';
import { isPlotSurfaceId } from './plot-surfaces.ts';
import { indexShoreTiles } from './shore4.ts';
import { PAYLOAD_FORMAT, PayloadError, packMapBytes, unpackMapBytes } from './map-compression.ts';
import { packRouteDocument, unpackRouteDocument } from './route-data.ts';
import type { PackedRouteDocument } from './route-data.ts';
import { SUPPORTED_VERSIONS } from './formats.ts';
import { localResourcePath } from './resource-id.ts';
import { industryType } from './industry.ts';
import type {
  CityRecord,
  CrossingRecord,
  DecodedMap,
  EncodeMapExtra,
  FacilityRecord,
  FacilitySlot,
  MapData,
  MapGenerationSettings,
  MapSummary,
  ModelInstance,
  NetworkEdge,
  PackageMetadata,
  PlotRing,
  PlotSurfaceId,
  RoadsideStopRecord,
  StationCatchment,
  TerrainData,
  TownBlock,
} from './types.ts';

export { industryType, PAYLOAD_FORMAT, PayloadError, SUPPORTED_VERSIONS };
export type { DecodedMap, EncodeMapExtra, MapData, MapSummary };

// Published map payload: reversible v4 filters + gzip over the following layout (see map-compression.ts):
// ( "TF3M" | u32 format | u32 jsonLength | JSON | pad4 | edges | terrain | optional water-only u16 depths (dm) | optional 4 m shore tiles ).
// Edges: u8 kind per edge (bit0 rail, bits1-2 airport surface), then 8 int32 per edge in decimetres.
const MAGIC = 0x4d334654; // "TF3M"

type SerializedFacilityRow = [
  string,
  number,
  number,
  number[],
  FacilitySlot[],
  string | null,
  (number | null)?,
  PlotRing[]?,
  Record<number, PlotSurfaceId>?,
  true?,
];

export interface SerializedMeta {
  format: number;
  game: number;
  date: string | null;
  sourceSha256?: string;
  sourceName?: string;
  edgeCount: number;
  terrain: { w: number; h: number; left: number; top: number; shore4Bytes?: number };
  cities: [string, number, number, number, ...number[]][];
  fac: SerializedFacilityRow[];
  warnings?: string[];
  models?: string[];
  instances?: ModelInstance[];
  packages?: string[];
  packageDetails?: [id: string, title?: string, provider?: string][];
  generation?: MapGenerationSettings;
  terrainInference?: MapData['terrainInference'];
  population?: number;
  facilityRefs?: [number, number | null, ...true[]][];
  stationCatchments?: [number, ...StationCatchment[]][];
  stationCargo?: [number, 0 | 1][];
  roadsideStops?: [number, string, number, number, ...StationCatchment[]][];
  roadsideStopCargo?: [number, 0 | 1][];
  roadNodes?: number[];
  crossings?: CrossingRecord[];
  townBlocks?: TownBlock[];
  structures?: [number, ...unknown[]][];
  edgeTemplateIndex?: number[];
  edgeTemplates?: string[];
  routeDoc?: PackedRouteDocument;
  routingFacts?: MapData['routingFacts'];
  routeCacheVersion?: number;
  [key: string]: unknown;
}

export function summarize(map: MapData): MapSummary {
  let rail = 0, road = 0;
  for (const e of map.edges) if (e[0]) rail++; else road++;
  const facilities = { facilities: 0, industries: 0, railStations: 0, airports: 0 };
  for (const { path } of map.fac) countFacility(facilities, path);
  return summarizeMapFields(map, facilities, rail, road, map.routes?.lines.length);
}

type FacilityCounts = Pick<MapSummary, 'facilities' | 'industries' | 'railStations' | 'airports'>;

export function countFacility(counts: FacilityCounts, path: string): void {
  const resource = localResourcePath(path);
  counts.facilities++;
  if (industryType(path)) counts.industries++;
  if (resource.startsWith('stations/rail/')) counts.railStations++;
  if (resource.startsWith('stations/air/')) counts.airports++;
}

export function summarizeMapFields(
  map: Pick<MapData, 'version' | 'date' | 'sourceSha256'> & { terrain: Pick<TerrainData, 'w' | 'h'>; cities: { length: number } },
  facilities: FacilityCounts, rail: number, road: number, lineCount?: number,
): MapSummary {
  const t = map.terrain;
  return {
    game: map.version,
    date: map.date || null,
    sourceSha256: map.sourceSha256,
    widthKm: Math.round(t.w * 8 / 100) / 10,
    heightKm: Math.round(t.h * 8 / 100) / 10,
    cities: map.cities.length,
    ...facilities,
    rail,
    road,
    ...(lineCount ? { lines: lineCount } : {}),
  };
}

async function pipe(
  bytes: Uint8Array,
  stream: CompressionStream | DecompressionStream,
): Promise<Uint8Array> {
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  return new Uint8Array(await new Response(new Blob([copy]).stream().pipeThrough(stream)).arrayBuffer());
}

export async function encodeMap(map: MapData, extra: EncodeMapExtra = {}): Promise<Uint8Array> {
  const n = map.edges.length, coast = map.terrain.shore4;
  const { pixels, depthDm } = map.terrain;
  const format = depthDm ? 3 : coast ? 2 : 1;
  let depthBytes = 0;
  if (depthDm) {
    if (depthDm.length !== pixels.length) throw new PayloadError('地图水深数据长度不符');
    for (const height of pixels) if (!height) depthBytes += 2;
  }
  const meta: SerializedMeta = {
    format,
    game: map.version,
    date: map.date || null,
    ...extra,
    sourceSha256: map.sourceSha256,
    edgeCount: n,
    terrain: { w: map.terrain.w, h: map.terrain.h, left: map.terrain.left, top: map.terrain.top },
    cities: map.cities.map(c => [c.name, c.x, c.y, c.buildings || 0, ...(c.population != null ? [c.population] : [])]),
    fac: map.fac.map((f): SerializedFacilityRow => {
      const row: SerializedFacilityRow = [
        f.path,
        round(f.x),
        round(f.y),
        f.axes.map(v => Math.round(v * 1e4) / 1e4),
        f.slots,
        f.name || null,
      ];
      if (f.plots) {
        row.push(f.level ?? null, f.plots);
        if (f.plotSurfaces) row.push(f.plotSurfaces);
      } else if (f.level != null) {
        row.push(f.level);
      }
      if (f.disableStation) row[9] = true;
      return row;
    }),
    warnings: map.warnings || [],
    // optional since the first release: placed station/depot models (world matrices) and per-edge templates
    models: map.models || [],
    instances: map.instances || [],
  };
  if (map.packages) meta.packages = map.packages;
  if (map.packageDetails?.length) {
    const details: [string, string?, string?][] = [];
    let hasExtra = false;
    for (const p of map.packageDetails) {
      if (!p.id || p.id.length > 256) continue;
      const title = p.title?.trim() ? p.title.slice(0, 256) : '';
      const provider = p.provider?.trim() ? p.provider.slice(0, 64) : '';
      if (title || provider) hasExtra = true;
      if (provider) details.push([p.id, title, provider]);
      else if (title) details.push([p.id, title]);
      else details.push([p.id]);
    }
    if (hasExtra && details.length) meta.packageDetails = details;
  }
  if (map.terrainInference) meta.terrainInference = checkTerrainInference(map.terrainInference);
  if (map.generation) {
    const gen = sanitizeGeneration(map.generation);
    if (gen) meta.generation = gen;
  }
  if (Number.isSafeInteger(map.population) && map.population! >= 0 && map.population! <= 1_000_000_000) {
    meta.population = map.population;
  }
  // Sparse references keep ordinary maps and earlier v4 facility rows compact.
  const refs: [number, number | null, ...true[]][] = [];
  map.fac.forEach((f, i) => {
    if (f.entityId != null || f.baseResource) refs.push([i, f.entityId ?? null, ...(f.baseResource ? ([true] as [true]) : [])]);
  });
  if (refs.length) meta.facilityRefs = refs;
  const catchments: [number, ...StationCatchment[]][] = [];
  map.fac.forEach((f, i) => {
    if (!f.catchment?.length) return;
    const circles: StationCatchment[] = [];
    for (const c of f.catchment) {
      if (circles.length >= 256) break;
      if (!Array.isArray(c) || c.length !== 3 || !c.every(Number.isFinite)) continue;
      const rr = round(c[2]);
      if (rr > 0 && rr <= 5000) circles.push([round(c[0]), round(c[1]), rr]);
    }
    if (circles.length) catchments.push([i, ...circles]);
  });
  if (catchments.length) meta.stationCatchments = catchments;
  const stationCargo: [number, 0 | 1][] = [];
  map.fac.forEach((f, i) => {
    if (typeof f.acceptsCargo === 'boolean') stationCargo.push([i, f.acceptsCargo ? 1 : 0]);
  });
  if (stationCargo.length) meta.stationCargo = stationCargo;
  if (map.roadsideStops?.length) {
    const stops: [number, string, number, number, ...StationCatchment[]][] = [];
    const stopCargo: [number, 0 | 1][] = [];
    for (const s of map.roadsideStops) {
      if (!Number.isSafeInteger(s.id) || s.id < 0 || !Number.isFinite(s.x) || !Number.isFinite(s.y)) continue;
      const circles: StationCatchment[] = [];
      for (const c of s.catchment || []) {
        if (circles.length >= 256) break;
        if (!Array.isArray(c) || c.length !== 3 || !c.every(Number.isFinite)) continue;
        const rr = round(c[2]);
        if (rr > 0 && rr <= 5000) circles.push([round(c[0]), round(c[1]), rr]);
      }
      stops.push([s.id, s.name || '', round(s.x), round(s.y), ...circles]);
      if (typeof s.acceptsCargo === 'boolean') stopCargo.push([s.id, s.acceptsCargo ? 1 : 0]);
    }
    if (stops.length) meta.roadsideStops = stops;
    if (stopCargo.length) meta.roadsideStopCargo = stopCargo;
  }
  if (map.roadNodes?.length) meta.roadNodes = map.roadNodes;
  if (map.crossings?.length) meta.crossings = map.crossings;
  if (map.townBlocks?.length) meta.townBlocks = map.townBlocks;
  if (format >= 2) meta.terrain.shore4Bytes = coast?.length ?? 0;
  const structures: [number, ...unknown[]][] = [];
  map.edges.forEach((e, i) => { if (e[11]) structures.push([i, ...e.slice(11, 14)]); });
  if (structures.length) meta.structures = structures;
  const templates = new Map<string, number>();
  meta.edgeTemplateIndex = map.edges.map(e => {
    const t = e[10] || '';
    let idx = templates.get(t);
    if (idx === undefined) {
      idx = templates.size;
      templates.set(t, idx);
    }
    return idx;
  });
  meta.edgeTemplates = [...templates.keys()];
  if (map.routingFacts) meta.routingFacts = map.routingFacts;
  if (map.routeCacheVersion !== undefined) meta.routeCacheVersion = map.routeCacheVersion;
  if (map.routes !== undefined) meta.routeDoc = packRouteDocument(map.routes);
  const json = new TextEncoder().encode(JSON.stringify(meta));
  const jsonPad = (json.length + 3) & ~3, kindBytes = (n + 3) & ~3;
  const buf = new Uint8Array(12 + jsonPad + kindBytes + n * 32 + pixels.length + depthBytes + (coast?.length || 0)), dv = new DataView(buf.buffer);
  dv.setUint32(0, MAGIC, true); dv.setUint32(4, format, true); dv.setUint32(8, json.length, true);
  buf.set(json, 12);
  const o = 12 + jsonPad, kinds = new Uint8Array(buf.buffer, o, n), coords = new Int32Array(buf.buffer, o + kindBytes, n * 8);
  map.edges.forEach((e, i) => {
    kinds[i] = (e[0] ? 1 : 0) | ((e[9] || 0) << 1);
    for (let k = 0; k < 8; k++) coords[i * 8 + k] = Math.round((e[k + 1] as number) * 10);
  });
  buf.set(map.terrain.pixels, o + kindBytes + n * 32);
  if (depthDm) {
    let at = buf.length - (coast?.length ?? 0) - depthBytes;
    for (let i = 0; i < pixels.length; i++) if (!pixels[i]) {
      dv.setUint16(at, depthDm[i], true);
      at += 2;
    }
  }
  if (coast) buf.set(coast, buf.length - coast.length);
  return pipe(packMapBytes(buf), new CompressionStream('gzip'));
}

const round = (v: number): number => Math.round(v * 10) / 10;

const CONTROL_CHAR_RE = /[\u0000-\u001f\u007f]/;

function sanitizeGeneration(input: MapGenerationSettings): MapGenerationSettings | undefined {
  const out: MapGenerationSettings = {};
  if (typeof input.seed === 'string' && input.seed.length > 0 && input.seed.length <= 256 && !CONTROL_CHAR_RE.test(input.seed)) {
    out.seed = input.seed;
  }
  if (typeof input.climate === 'string' && input.climate.length > 0 && input.climate.length <= 256 && !CONTROL_CHAR_RE.test(input.climate)) {
    out.climate = input.climate;
  }
  if (Number.isInteger(input.mapSize) && input.mapSize! >= 1 && input.mapSize! <= 8) out.mapSize = input.mapSize;
  if (Number.isInteger(input.mapFormat) && input.mapFormat! >= 1 && input.mapFormat! <= 5) out.mapFormat = input.mapFormat;
  if (Number.isInteger(input.townDensity) && input.townDensity! >= 1 && input.townDensity! <= 5) out.townDensity = input.townDensity;
  if (Number.isInteger(input.industryDensity) && input.industryDensity! >= 1 && input.industryDensity! <= 5) out.industryDensity = input.industryDensity;
  if (Number.isInteger(input.startYear) && input.startYear! >= 1800 && input.startYear! <= 2200) out.startYear = input.startYear;
  if (typeof input.nameList === 'string' && input.nameList.length > 0 && input.nameList.length <= 256 && !CONTROL_CHAR_RE.test(input.nameList)) {
    out.nameList = input.nameList;
  }
  return Object.keys(out).length ? out : undefined;
}

const GENERATION_KEYS = new Set([
  'seed', 'climate', 'mapSize', 'mapFormat', 'townDensity', 'industryDensity', 'startYear', 'nameList',
]);

export function checkGenerationMetadata(value: unknown): MapGenerationSettings | undefined {
  if (value === undefined) return undefined;
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new PayloadError('地图生成设置数据损坏');
  const raw = value as Record<string, unknown>;
  for (const key of Object.keys(raw)) {
    if (!GENERATION_KEYS.has(key)) throw new PayloadError('地图生成设置数据损坏');
  }
  const out: MapGenerationSettings = {};
  const strField = (k: 'seed' | 'climate' | 'nameList') => {
    if (raw[k] === undefined) return;
    const v = raw[k];
    if (typeof v !== 'string' || v.length === 0 || v.length > 256 || CONTROL_CHAR_RE.test(v)) {
      throw new PayloadError('地图生成设置数据损坏');
    }
    out[k] = v;
  };
  const intField = (k: 'mapSize' | 'mapFormat' | 'townDensity' | 'industryDensity' | 'startYear', min: number, max: number) => {
    if (raw[k] === undefined) return;
    const v = raw[k];
    if (typeof v !== 'number' || !Number.isInteger(v) || v < min || v > max) {
      throw new PayloadError('地图生成设置数据损坏');
    }
    out[k] = v;
  };
  strField('seed');
  strField('climate');
  intField('mapSize', 1, 8);
  intField('mapFormat', 1, 5);
  intField('townDensity', 1, 5);
  intField('industryDensity', 1, 5);
  intField('startYear', 1800, 2200);
  strField('nameList');
  return Object.keys(out).length ? out : undefined;
}

export function checkPackageDetails(value: unknown): PackageMetadata[] | undefined {
  if (value === undefined) return undefined;
  if (!Array.isArray(value) || value.length > 4096) throw new PayloadError('地图资源包信息损坏');
  const out: PackageMetadata[] = [];
  for (const row of value) {
    if (!Array.isArray(row) || row.length < 1 || row.length > 3) throw new PayloadError('地图资源包信息损坏');
    const [id, title, provider] = row;
    if (typeof id !== 'string' || !id || id.length > 256 || CONTROL_CHAR_RE.test(id)) throw new PayloadError('地图资源包信息损坏');
    if (title !== undefined && (typeof title !== 'string' || title.length > 256 || CONTROL_CHAR_RE.test(title))) {
      throw new PayloadError('地图资源包信息损坏');
    }
    if (provider !== undefined && (typeof provider !== 'string' || provider.length > 64 || CONTROL_CHAR_RE.test(provider))) {
      throw new PayloadError('地图资源包信息损坏');
    }
    out.push({
      id,
      ...(title ? { title } : {}),
      ...(provider ? { provider } : {}),
    });
  }
  return out.length ? out : undefined;
}

export function checkPopulation(value: unknown): number | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0 || value > 1_000_000_000) {
    throw new PayloadError('地图数据损坏');
  }
  return value;
}

export function parseMapMetadata(bytes: Uint8Array): SerializedMeta {
  try { return JSON.parse(new TextDecoder().decode(bytes)) as SerializedMeta; }
  catch { throw new PayloadError('地图数据损坏'); }
}

export function checkMapMetadataHeader(meta: SerializedMeta, verifyNetwork: boolean): void {
  if (meta.routingFacts !== undefined) checkNetworkFacts(meta.routingFacts, verifyNetwork);
  if (meta.routeCacheVersion !== undefined && (!Number.isSafeInteger(meta.routeCacheVersion) || meta.routeCacheVersion < 1)) throw new PayloadError('线路缓存版本无效');
  if (meta.sourceSha256 !== undefined && (typeof meta.sourceSha256 !== 'string' || !/^[0-9a-f]{64}$/.test(meta.sourceSha256))) {
    throw new PayloadError('存档校验信息无效，请重新选择原始存档。');
  }
}

export function validTownBlock(row: unknown): boolean {
  return Array.isArray(row) && row.length === 6 && row.every(Number.isFinite);
}

export function validCrossing(row: unknown): boolean {
  return Array.isArray(row) && typeof row[0] === 'string' && Number.isFinite(row[1]) && Number.isFinite(row[2]);
}

export function checkTownBlocks(meta: SerializedMeta): TownBlock[] {
  const townBlocks = meta.townBlocks ?? [];
  if (!Array.isArray(townBlocks) || !townBlocks.every(validTownBlock)) {
    throw new PayloadError('城市建筑数据损坏');
  }
  return townBlocks;
}

export function checkStructures(meta: SerializedMeta, edgeCount: number): [number, ...unknown[]][] {
  const structures = meta.structures ?? [];
  if (!Array.isArray(structures) || structures.length > edgeCount) throw new PayloadError('地图桥隧数据损坏');
  const seen = new Set<number>();
  for (const row of structures) checkStructure(row, edgeCount, seen);
  return structures;
}

export function checkStructure(row: unknown, edgeCount: number, seen: Set<number>): void {
  if (!Array.isArray(row)) throw new PayloadError('地图桥隧数据损坏');
  const [index, id, from, to] = row;
  if (!Number.isInteger(index) || index < 0 || index >= edgeCount || seen.has(index) || typeof id !== 'string' || !id) throw new PayloadError('地图桥隧数据损坏');
  seen.add(index);
  if (row.length === 2) return;
  if (row.length !== 4 || !Number.isInteger(from) || !Number.isInteger(to)) throw new PayloadError('地图桥隧节点损坏');
}

export function checkRoadMetadata(meta: SerializedMeta, plainRoads: number) {
  const roadNodes = meta.roadNodes;
  if (roadNodes !== undefined && (!Array.isArray(roadNodes) ||
      roadNodes.length !== 2 * plainRoads ||
      !roadNodes.every(id => Number.isSafeInteger(id) && id > 0))) throw new PayloadError('道路节点数据损坏');
  const crossings = meta.crossings ?? [];
  if (!Array.isArray(crossings) || !crossings.every(validCrossing)) throw new PayloadError('地图道口数据损坏');
  if (meta.packages != null && (!Array.isArray(meta.packages) || meta.packages.length > 4096 ||
      !meta.packages.every(s => typeof s === 'string' && s.length <= 256))) throw new PayloadError('地图资源包信息损坏');
  return { roadNodes, crossings };
}

export function checkFacilityRefs(meta: SerializedMeta) {
  const refs = new Map<number, Pick<FacilityRecord, 'entityId' | 'baseResource'>>();
  if (!Array.isArray(meta.facilityRefs ?? [])) throw new PayloadError('地图设施标识损坏');
  for (const row of meta.facilityRefs ?? []) {
    const [i, entityId, baseResource] = readFacilityRef(row);
    if (i >= meta.fac.length || refs.has(i)) throw new PayloadError('地图设施标识损坏');
    refs.set(i, { ...(entityId != null && { entityId }), ...(baseResource && { baseResource }) });
  }
  return refs;
}

export function checkStationCatchments(meta: SerializedMeta): Map<number, StationCatchment[]> {
  const out = new Map<number, StationCatchment[]>();
  if (meta.stationCatchments === undefined) return out;
  if (!Array.isArray(meta.stationCatchments)) throw new PayloadError('车站覆盖范围数据损坏');
  for (const row of meta.stationCatchments) {
    if (!Array.isArray(row) || row.length < 2 || row.length > 257) throw new PayloadError('车站覆盖范围数据损坏');
    const [i, ...circles] = row;
    if (!Number.isInteger(i) || i < 0 || i >= meta.fac.length || out.has(i)) throw new PayloadError('车站覆盖范围数据损坏');
    const valid: StationCatchment[] = [];
    for (const c of circles) {
      if (
        !Array.isArray(c)
        || c.length !== 3
        || !c.every(v => typeof v === 'number' && Number.isFinite(v))
        || c[2] <= 0
        || c[2] > 5000
      ) {
        throw new PayloadError('车站覆盖范围数据损坏');
      }
      valid.push([c[0], c[1], c[2]]);
    }
    if (valid.length) out.set(i, valid);
  }
  return out;
}

export function checkStationCargo(meta: SerializedMeta): Map<number, boolean> {
  const out = new Map<number, boolean>();
  if (meta.stationCargo === undefined) return out;
  if (!Array.isArray(meta.stationCargo)) throw new PayloadError('车站货运能力数据损坏');
  for (const row of meta.stationCargo) {
    if (!Array.isArray(row) || row.length !== 2) throw new PayloadError('车站货运能力数据损坏');
    const [i, flag] = row;
    if (!Number.isInteger(i) || i < 0 || i >= meta.fac.length || out.has(i) || (flag !== 0 && flag !== 1)) {
      throw new PayloadError('车站货运能力数据损坏');
    }
    out.set(i, flag === 1);
  }
  return out;
}

export function checkRoadsideStopCargo(meta: SerializedMeta): Map<number, boolean> {
  const out = new Map<number, boolean>();
  if (meta.roadsideStopCargo === undefined) return out;
  if (!Array.isArray(meta.roadsideStopCargo)) throw new PayloadError('车站货运能力数据损坏');
  for (const row of meta.roadsideStopCargo) {
    if (!Array.isArray(row) || row.length !== 2) throw new PayloadError('车站货运能力数据损坏');
    const [id, flag] = row;
    if (!Number.isSafeInteger(id) || id < 0 || out.has(id) || (flag !== 0 && flag !== 1)) {
      throw new PayloadError('车站货运能力数据损坏');
    }
    out.set(id, flag === 1);
  }
  return out;
}

export function checkRoadsideStops(meta: SerializedMeta): RoadsideStopRecord[] | undefined {
  const cargoMap = checkRoadsideStopCargo(meta);
  if (meta.roadsideStops === undefined) {
    if (cargoMap.size > 0) throw new PayloadError('车站货运能力数据损坏');
    return undefined;
  }
  if (!Array.isArray(meta.roadsideStops)) throw new PayloadError('路边站牌数据损坏');
  const out: RoadsideStopRecord[] = [];
  const seen = new Set<number>();
  for (const row of meta.roadsideStops) {
    if (!Array.isArray(row) || row.length < 4 || row.length > 260) throw new PayloadError('路边站牌数据损坏');
    const [id, name, x, y, ...circles] = row;
    if (
      !Number.isSafeInteger(id) || id < 0 || seen.has(id)
      || typeof name !== 'string'
      || typeof x !== 'number' || !Number.isFinite(x)
      || typeof y !== 'number' || !Number.isFinite(y)
    ) {
      throw new PayloadError('路边站牌数据损坏');
    }
    seen.add(id);
    const valid: StationCatchment[] = [];
    for (const c of circles) {
      if (
        !Array.isArray(c)
        || c.length !== 3
        || !c.every(v => typeof v === 'number' && Number.isFinite(v))
        || c[2] <= 0
        || c[2] > 5000
      ) {
        throw new PayloadError('路边站牌覆盖范围数据损坏');
      }
      valid.push([c[0], c[1], c[2]]);
    }
    out.push({
      id,
      name,
      x,
      y,
      ...(valid.length && { catchment: valid }),
      ...(cargoMap.has(id) && { acceptsCargo: cargoMap.get(id) }),
    });
  }
  for (const id of cargoMap.keys()) {
    if (!seen.has(id)) throw new PayloadError('车站货运能力数据损坏');
  }
  return out.length ? out : undefined;
}

export function readFacilityRef(row: unknown): NonNullable<SerializedMeta['facilityRefs']>[number] {
  if (Array.isArray(row)) {
    const [i, entityId, baseResource] = row;
    if (Number.isInteger(i) && i >= 0 &&
        (entityId === null || (Number.isSafeInteger(entityId) && entityId >= 0)) &&
        (baseResource === undefined || baseResource === true)) return row as NonNullable<SerializedMeta['facilityRefs']>[number];
  }
  throw new PayloadError('地图设施标识损坏');
}

export function checkPlots(plots: unknown, surfaces: unknown): void {
  if (plots != null && (!Array.isArray(plots) || !plots.every(ring => Array.isArray(ring) &&
      ring.length >= 7 && ring.length % 2 === 1 && (ring[0] === 0 || ring[0] === 1) && ring.every(Number.isFinite))))
    throw new PayloadError('地图地块数据损坏');
  if (surfaces != null && (!plots || typeof surfaces !== 'object' || Array.isArray(surfaces) ||
      !Object.entries(surfaces).every(([index, id]) => /^(0|[1-9]\d*)$/.test(index) &&
        Number(index) < plots.length && typeof id === 'string' && isPlotSurfaceId(id)))) {
    throw new PayloadError('地图地块数据损坏');
  }
}

// Accept both legacy layouts and the v4 envelope, with or without outer gzip.
export async function decodeMap(bytes: Uint8Array, {verifyNetwork=false, loadCachedRoutes=true} = {}): Promise<DecodedMap> {
  if (bytes[0] === 0x1f && bytes[1] === 0x8b) {
    try { bytes = await pipe(bytes, new DecompressionStream('gzip')); } catch { throw new PayloadError('地图数据损坏'); }
  }
  bytes = unpackMapBytes(bytes);
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (dv.getUint32(0, true) !== MAGIC) throw new PayloadError('不是有效的地图数据');
  const format = dv.getUint32(4, true);
  const jl = dv.getUint32(8, true);
  if (12 + jl > bytes.length) throw new PayloadError('地图数据损坏');
  const meta = parseMapMetadata(bytes.subarray(12, 12 + jl));
  checkMapMetadataHeader(meta, verifyNetwork);
  const n = meta.edgeCount, t = meta.terrain;
  if (!Number.isInteger(n) || n < 0 || !t || !Number.isInteger(t.w) || !Number.isInteger(t.h)) throw new PayloadError('地图数据损坏');
  const o = 12 + ((jl + 3) & ~3), kindBytes = (n + 3) & ~3, terrainAt = o + kindBytes + n * 32;
  const coastLength = format === 1 ? 0 : (t.shore4Bytes as number);
  const depthAt = terrainAt + t.w * t.h;
  const coastAt = bytes.length - coastLength;
  if (!Number.isSafeInteger(coastLength) || coastLength < 0 || t.w < 0 || t.h < 0 || depthAt > coastAt || (format < 3 && depthAt !== coastAt)) throw new PayloadError('地图数据长度不符');
  const terrain: Omit<TerrainData, 'pixels'> = { w: t.w, h: t.h, left: t.left, top: t.top };
  if (format === 3) {
    const pixels = bytes.subarray(terrainAt, depthAt);
    let expected = 0;
    for (const height of pixels) if (!height) expected += 2;
    if (expected !== coastAt - depthAt) throw new PayloadError('地图水深数据长度不符');
    terrain.depthDm = new Uint16Array(pixels.length);
    let at = depthAt;
    for (let i = 0; i < pixels.length; i++) if (!pixels[i]) {
      terrain.depthDm[i] = dv.getUint16(at, true);
      at += 2;
    }
  }
  if (format >= 2) {
    terrain.shore4 = bytes.slice(coastAt);
    try { indexShoreTiles(terrain.shore4, terrain); } catch { throw new PayloadError('地图岸线数据损坏'); }
  }
  const townBlocks = checkTownBlocks(meta);
  const aligned = new Uint8Array(depthAt - o);
  aligned.set(bytes.subarray(o, depthAt));
  const kinds = new Uint8Array(aligned.buffer, 0, n), coords = new Int32Array(aligned.buffer, kindBytes, n * 8);
  const edges: NetworkEdge[] = new Array(n), tIndex = meta.edgeTemplateIndex, tNames = meta.edgeTemplates || [];
  for (let i = 0; i < n; i++) {
    const e: unknown[] = [kinds[i] & 1];
    for (let k = 0; k < 8; k++) e.push(coords[i * 8 + k] / 10);
    e.push(kinds[i] >> 1, (tIndex && tNames[tIndex[i]]) || '');
    edges[i] = e as NetworkEdge;
  }
  for (const row of checkStructures(meta, n)) {
    const [index, id, from, to] = row;
    edges[index][11] = id as string;
    if (row.length === 4) (edges[index] as unknown[]).push(from, to);
  }
  const { roadNodes, crossings } = checkRoadMetadata(meta, meta.roadNodes === undefined ? 0 : edges.reduce((count, e) => count + Number(!e[0] && !e[9]), 0));
  const terrainInference = checkTerrainInference(meta.terrainInference);
  const generation = checkGenerationMetadata(meta.generation);
  const packageDetails = checkPackageDetails(meta.packageDetails);
  const population = checkPopulation(meta.population);
  const refs = checkFacilityRefs(meta);
  const catchments = checkStationCatchments(meta);
  const stationCargo = checkStationCargo(meta);
  const roadsideStops = checkRoadsideStops(meta);
  const routes = loadCachedRoutes && meta.routeDoc !== undefined ? unpackRouteDocument(meta.routeDoc) : undefined;
  return {
    ...(meta.packages && { packages: meta.packages }),
    ...(packageDetails && { packageDetails }),
    ...(generation && { generation }),
    ...(terrainInference && { terrainInference }),
    ...(population !== undefined && { population }),
    version: meta.game,
    date: meta.date,
    sourceSha256: meta.sourceSha256,
    sourceName: meta.sourceName || null,
    warnings: meta.warnings || [],
    terrain: { ...terrain, pixels: aligned.subarray(kindBytes + n * 32) },
    edges,
    townBlocks,
    crossings,
    ...(roadNodes && { roadNodes }),
    ...(roadsideStops && { roadsideStops }),
    ...(routes && { routes }),
    ...(meta.routingFacts && {routingFacts:meta.routingFacts}),
    ...(meta.routeCacheVersion !== undefined && {routeCacheVersion:meta.routeCacheVersion}),
    cities: meta.cities.map(([name, x, y, buildings, population]) => {
      const city: CityRecord = { name, x, y, buildings };
      if (Number.isSafeInteger(population) && population >= 0) city.population = population;
      return city;
    }),
    fac: meta.fac.map(([path, x, y, axes, slots, name, level, plots, surfaces, disableStation], i): FacilityRecord => {
      checkPlots(plots, surfaces);
      return {
        ...refs.get(i),
        ...(catchments.has(i) && { catchment: catchments.get(i) }),
        ...(stationCargo.has(i) && { acceptsCargo: stationCargo.get(i) }),
        ...(disableStation === true && { disableStation }),
        ...(plots && { plots }),
        ...(surfaces && { plotSurfaces: surfaces }),
        path,
        x,
        y,
        axes,
        slots,
        ...(level != null && Number.isInteger(level) && level >= 0 && level <= 4 && { level }),
        ...(name ? { name } : {}),
      };
    }),
    models: meta.models || [],
    instances: meta.instances || [],
  };
}
