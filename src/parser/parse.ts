import { componentPositions } from './component-index.ts';
import { packShoreTile } from '../shared/shore4.ts';
import { SUPPORTED_VERSIONS } from '../shared/formats.ts';
import { isLandmarkConstruction, isLandmarkModel, landmarkIdentity } from '../shared/landmarks.ts';
import { isCleaningPlant, localResourcePath } from '../shared/resource-id.ts';
import { missionEntities, resourceKey } from '../shared/resource-keys.ts';
import { classifyGround, groundPerimeter } from './site-ground.ts';
import type { GroundOwner } from './site-ground.ts';
import { industryType } from '../shared/industry.ts';
// Reads a Transport Fever 3 save into map data. Runs in a browser worker and in Node.
// Format notes: tf3-experiments/{fever_extract,town_places,parcels,tf3save}.py.
import fzstd from '../vendor/fzstd.js';
import { indexWrittenPages, type SavePageIndex } from './scan-index.ts';
import { memoryStore, PAGE, StoreError } from './raw-store.ts';
import type { RawStore } from './raw-store.ts';
import { sha256 } from '@noble/hashes/sha2.js';
import { bytesToHex } from '@noble/hashes/utils.js';
import type {
  CityRecord,
  CrossingRecord,
  FacilityRecord,
  FacilitySlot,
  MapGenerationSettings,
  ModelInstance,
  NetworkEdge,
  PackageMetadata,
  ParsedMap,
  ParseOptions,
  ParseProgressCallback,
  PlotRing,
  PlotSurfaceId,
  RoadsideStopRecord,
  SaveReader,
  TerrainData,
  TownBlock,
} from '../shared/types.ts';

export { SUPPORTED_VERSIONS };
const GRID_SCALE = '\xcd\xcc\x4c\x3d', TILE_COUNT = '\x81\x10\0\0';
export const SCAN_ANCHORS = [GRID_SCALE, TILE_COUNT, '.street', '.con', 'no name'] as const;
type ScanAnchor = typeof SCAN_ANCHORS[number];
const MAX_SIZE = 2 ** 31, SLOT = 0x3fffffff, FREE = 0xffffffff;
const MAX_ENTITY_COMPONENTS = 300;
const utf8 = new TextDecoder('utf-8', { fatal: true });

export class SaveError extends Error {}
export class RawSizeError extends SaveError {
  readonly limit: number;
  constructor(limit: number) {
    super('存档解压后超过读取上限');
    this.limit = limit;
  }
}
const invalidLua = Symbol('invalid Lua record');

export interface PagedParseOptions extends ParseOptions {
  deferTerrain?: (store: RawStore) => void;
  loadTerrainModule?: () => Promise<WebAssembly.Module>;
  /** Where decompressed bytes are kept. Defaults to resident memory pages. */
  store?: RawStore;
  /** Optionally migrate resident pages after an input chunk expands past the threshold. */
  spill?: { threshold: number; open(): Promise<RawStore | undefined>; discard?(): Promise<void>; maxRawBytes: number };
  /** Reports large transient allocations that remain outside the page store. */
  onAllocation?: (label: string, bytes: number) => void;
}

interface ParsedEdgeRecord {
  signals?: number[];
  end: number;
  values: NetworkEdge;
  nodes: [number, number];
}

interface ConstructionRecord {
  path: string;
  explicitBase: boolean;
  x: number;
  y: number;
  row: number;
  params: number;
  matrix: number;
  fac?: FacilityRecord;
}

interface EntityTable {
  n: number;
  counts?: Map<number, number>;
  live(e: number): boolean;
  get(e: number, t: number): number | undefined;
  types(e: number): number[];
}

interface NamesLookup {
  type: number;
  of(e: number): string | null;
}

interface ParcelChain {
  n: number;
  cx: number[];
  cy: number[];
}

interface GroundPlotOwner extends GroundOwner {
  fac: FacilityRecord;
}

type LuaValue = string | number | null;
type BuildingRecord = [town: number, parcels: number[], home: number];

async function decompressSave(
  source: SaveReader,
  progress: ParseProgressCallback,
  { maxRawBytes = MAX_SIZE, store = memoryStore(), spill }: PagedParseOptions,
): Promise<{ store: RawStore; scanIndex: SavePageIndex<ScanAnchor> | undefined; sourceSha256: string }> {
  if (source.size < 64) throw new SaveError('文件太小，不是《狂热运输3》存档');
  const head = await source.read(0, 4), sig = new DataView(head.buffer, head.byteOffset, 4).getUint32(0, true);
  const compressed = sig === 0xfd2fb528;
  if (!compressed && sig !== 0x2a2a6674) throw new SaveError('请选择有效的《狂热运输3》存档（.sav）。');

  // fzstd calls back synchronously, potentially many times per push. Stop inside
  // that callback, before storing output past the threshold. After awaiting OPFS,
  // rebuild the decoder history from the immutable source, skipping the stored prefix.
  const switchStore = Symbol('switch store');
  let reported = -1;
  let checkpoint: { end: number; hash: string } | undefined;
  let scanIndex = indexWrittenPages(store, SCAN_ANCHORS);

  async function decode(): Promise<string> {
    let skip = store.size, chunkEnd = 0;
    const hash = sha256.create(), step = 1 << 20;
    const append = (output: Uint8Array): void => {
      const skipped = Math.min(output.length, skip);
      skip -= skipped;
      const src = skipped ? output.subarray(skipped) : output;
      if (!src.length) return;
      if (spill && spill.threshold <= maxRawBytes && store.size + src.length > spill.threshold) {
        store.append(src.subarray(0, spill.threshold - store.size));
        checkpoint = { end: chunkEnd, hash: bytesToHex(hash.digest()) };
        throw switchStore;
      }
      if (store.size + src.length > maxRawBytes) throw new RawSizeError(maxRawBytes);
      store.append(src);
    };
    const decoder = compressed ? new fzstd.Decompress(append) : null;
    for (let i = 0; i < source.size; i += step) {
      const chunk = await source.read(i, Math.min(step, source.size - i));
      chunkEnd = i + chunk.length;
      hash.update(chunk);
      if (checkpoint && chunkEnd === checkpoint.end) {
        if (bytesToHex(hash.clone().digest()) !== checkpoint.hash) throw new SaveError('读取期间存档已改变，请重新选择文件。');
        checkpoint = undefined;
      }
      if (decoder) {
        try { decoder.push(chunk, i + step >= source.size); }
        catch (err) {
          const message = err instanceof Error ? err.message : String(err);
          if (err === switchStore || err instanceof SaveError || err instanceof StoreError || err instanceof RangeError || /memory|allocation/i.test(message)) throw err;
          throw new SaveError('无法解压存档，文件可能已损坏或不完整。');
        }
      } else append(chunk);
      if (i > reported && i % (step * 8) === 0) {
        reported = i;
        progress('正在解压 ' + Math.round(i / source.size * 100) + '%', 0.45 * i / source.size);
      }
    }
    if (checkpoint || skip) throw new SaveError('读取期间存档已改变，请重新选择文件。');
    return bytesToHex(hash.digest());
  }

  let sourceSha256: string;
  try { sourceSha256 = await decode(); }
  catch (err) {
    if (err !== switchStore || !spill) throw err;
    const migration = spill;
    spill = undefined;
    let disk: RawStore | undefined;
    try { disk = await migration.open(); }
    catch (openErr) {
      if (!(openErr instanceof Error && openErr.name === 'QuotaExceededError')) throw openErr;
      await migration.discard?.();
    }
    if (disk) {
      const diskIndex = indexWrittenPages(disk, SCAN_ANCHORS);
      for (let p = 0; p < store.pageCount; p++) {
        const prefix = store.page(p)!.subarray(0, Math.min(PAGE, store.size - p * PAGE));
        try { disk.append(prefix); }
        catch (writeErr) {
          if (!(writeErr instanceof StoreError) || writeErr.operation !== 'write') throw writeErr;
          await migration.discard?.();
          disk = undefined;
          break;
        }
      }
      if (disk) {
        store = disk;
        scanIndex = diskIndex;
        maxRawBytes = migration.maxRawBytes;
        progress('存档较大，正在继续解压…', reported >= 0 ? 0.45 * reported / source.size : null);
      }
    }
    sourceSha256 = await decode();
  }
  store.finish();
  return { store, scanIndex, sourceSha256 };
}

// source: { size, read(offset, length) -> Promise<Uint8Array> }
export async function parseSave(source: SaveReader, progress: ParseProgressCallback = () => {},
  options: PagedParseOptions = {}): Promise<ParsedMap> {
  const map = await collectSave(source, progress, options);
  await computeCollectedRoutes(map, progress);
  return map;
}
export async function computeCollectedRoutes(map: ParsedMap, progress: ParseProgressCallback) {
  if (!map.routingFacts) return;
  progress('正在从简化地图计算线路', .98);
  const {calculateSavedRoutes} = await import('../routing/network.mjs');
  await calculateSavedRoutes(map, stage => progress(stage, .98));
}
export async function collectSave(
  source: SaveReader,
  progress: ParseProgressCallback = () => {},
  options: PagedParseOptions = {},
): Promise<ParsedMap> {
  const { onAllocation } = options;
  const { store, scanIndex, sourceSha256 } = await decompressSave(source, progress, options);
  const size = store.size;
  const pageCount = store.pageCount;
  // Sequential field reads share a page view. A word straddling two pages uses the byte path.
  const pageAt = (p: number): Uint8Array | undefined => store.page(p);
  let currentIndex = -1, current: Uint8Array | undefined;

  let currentView: DataView | undefined;
  function selectPage(p: number): void {
    current = pageAt(p);
    currentIndex = p;
    currentView = current && new DataView(current.buffer, current.byteOffset, current.byteLength);
  }
  const B = (i: number): number => {
    const p = Math.floor(i / PAGE);
    if (p !== currentIndex) selectPage(p);
    return current?.[i - p * PAGE] ?? 0;
  };
  const U = (i: number): number => {
    const p = Math.floor(i / PAGE), offset = i - p * PAGE;
    if (offset > PAGE - 4) return B(i) + B(i + 1) * 256 + B(i + 2) * 65536 + B(i + 3) * 16777216;
    if (p !== currentIndex) selectPage(p);
    return currentView?.getUint32(offset, true) ?? 0;
  };
  const tmp = new DataView(new ArrayBuffer(8));
  const F = (i: number): number => { tmp.setUint32(0, U(i), true); return tmp.getFloat32(0, true); };
  function bytes(i: number, n: number): Uint8Array {
    const out = new Uint8Array(n);
    for (let k = 0; k < n;) {
      const page = pageAt(Math.floor((i + k) / PAGE)), o = (i + k) % PAGE, m = Math.min(n - k, PAGE - o);
      if (page) out.set(page.subarray(o, o + m), k);
      k += m;
    }
    return out;
  }
  function* hits(needle: number | ScanAnchor, from = 0, to = size): Generator<number> {
    const first = typeof needle === 'number' ? needle : needle.charCodeAt(0);
    for (let p = Math.floor(from / PAGE); p < pageCount && p * PAGE < to; p++) {
      if (typeof needle === 'string' && scanIndex && !scanIndex.mayContain(p, needle)) continue;
      const page = pageAt(p)!, base = p * PAGE;
      for (let k = page.indexOf(first, Math.max(0, from - base)); k >= 0 && base + k < to; k = page.indexOf(first, k + 1)) yield base + k;
    }
  }
  function* rhits(first: number, from: number, to: number): Generator<number> {
    for (let p = Math.floor((to - 1) / PAGE); p >= 0 && (p + 1) * PAGE > from; p--) {
      const page = pageAt(p);
      if (!page) continue;
      const base = p * PAGE;
      for (let k = page.lastIndexOf(first, Math.min(PAGE - 1, to - 1 - base)); k >= 0 && base + k >= from; k = k ? page.lastIndexOf(first, k - 1) : -1) yield base + k;
    }
  }
  const eq = (i: number, s: string): boolean => {
    for (let j = 0; j < s.length; j++) if (B(i + j) !== s.charCodeAt(j)) return false;
    return true;
  };
  const str = (i: number, n: number): string => {
    let s = '';
    for (let j = 0; j < n; j++) s += String.fromCharCode(B(i + j));
    return s;
  };
  function text(p: number, max = 400, multiline = false): [string, number] | null {
    if (p < 0 || p + 4 > size) return null;
    const n = U(p);
    if (n > max || p + 4 + n > size) return null;
    let t: string;
    const data = bytes(p + 4, n);
    try { t = utf8.decode(data); } catch (err) { if (err instanceof TypeError) return null; throw err; }
    for (let i = 0; i < t.length; i++) if (t.charCodeAt(i) < 32 && !(multiline && '\t\r\n'.includes(t[i]))) return null;
    return [t, p + 4 + n];
  }

  if (U(0) !== 0x2a2a6674) throw new SaveError('解压后的数据不是《狂热运输3》存档');
  const version = U(4);
  if (!(SUPPORTED_VERSIONS as readonly number[]).includes(version)) {
    throw new SaveError('查看器暂不支持这份存档，请选择其他存档。');
  }
  const warnings: string[] = [];
  // The package vector follows the Lua settings table in the save header.
  // Each row has five counted strings (ID, provider, reference, title, URL) and severityRemove.
  function readPackages(): { packages: string[]; packageDetails?: PackageMetadata[]; end: number } | undefined {
    let pos: number;
    try { pos = table(36); } catch (err) { if (err !== invalidLua) throw err; return undefined; }
    const count = U(pos), packages: string[] = [];
    const details: PackageMetadata[] = [];
    const seen = new Set<string>();
    let hasMeta = false;
    if (pos + 4 > size || count > 4096) return undefined;
    pos += 4;
    for (let i = 0; i < count; i++) {
      const id = text(pos, 256);
      if (!id || !id[0]) return undefined;
      pos = id[1];
      let provider = '', title = '';
      for (let j = 0; j < 4; j++) {
        const length = U(pos);
        if (pos + 4 + length > size) return undefined;
        if (j === 0 && length > 0 && length <= 64) {
          provider = text(pos, 64)?.[0].trim() || '';
        } else if (j === 2 && length > 0 && length <= 256) {
          title = text(pos, 256)?.[0].trim() || '';
        }
        pos += 4 + length;
      }
      if (pos + 4 > size) return undefined;
      pos += 4;
      if (!seen.has(id[0])) {
        seen.add(id[0]);
        packages.push(id[0]);
        if (title || provider) hasMeta = true;
        details.push({
          id: id[0],
          ...(title && { title }),
          ...(provider && { provider }),
        });
      }
    }
    return { packages, ...(hasMeta && { packageDetails: details }), end: pos };
  }
  const packageHeader = readPackages();
  const packages = packageHeader?.packages;
  const packageDetails = packageHeader?.packageDetails;

  progress('正在读取地形', 0.5);
  const grids: { cols: number; rows: number; level: number }[] = [];
  for (const pos of hits(GRID_SCALE)) {
    const p = pos - 8;
    if (p < 12 || p + 24 > size || U(pos) !== 0x3d4ccccd || F(p) !== 4 || F(p + 4) !== 4) continue;
    const cols = U(p - 12), rows = U(p - 8), offset = F(p + 16), water = F(p + 20);
    if (cols && rows && cols * rows <= 65536 && Math.abs(offset) < 1000 && Math.abs(water) < 1000) {
      grids.push({ cols, rows, level: (water - offset) / F(pos) });
    }
  }
  let terrain: TerrainData | undefined;
  for (const q of hits(TILE_COUNT)) {
    if (U(q) !== 4225 || U(q + 8454) !== 4225) continue;
    const n = U(q - 4), list = q - 32 - n * 12;
    if (!n || n > 65536 || q + n * 8454 > size) continue;
    const listed = list >= 8 && U(list - 8) === n && U(list - 4) === 2 && U(q - 28) === n;
    // A standalone height block has type 14, three zero words and the tile count.
    // Its tiles run west to east, then south to north, centred on world zero.
    let grid: { cols: number; rows: number; level: number } | undefined;
    if (!listed) {
      if (q < 20 || U(q - 20) !== 14 || U(q - 16) || U(q - 12) || U(q - 8)) continue;
      grid = grids.find(g => g.cols * g.rows === n);
      if (!grid) continue;
    }
    const tiles: [number, number][] = [];
    let xmin = Infinity, ymin = Infinity, xmax = -Infinity, ymax = -Infinity;
    for (let j = 0; j < n; j++) {
      const x = listed ? U(list + j * 12) | 0 : j % grid!.cols - grid!.cols / 2;
      const y = listed ? U(list + j * 12 + 4) | 0 : Math.floor(j / grid!.cols) - grid!.rows / 2;
      if (Math.abs(x) > 4096 || Math.abs(y) > 4096 || U(q + j * 8454) !== 4225) break;
      tiles.push([x, y]);
      xmin = Math.min(xmin, x); xmax = Math.max(xmax, x); ymin = Math.min(ymin, y); ymax = Math.max(ymax, y);
    }
    const w = (xmax - xmin + 1) * 32, h = (ymax - ymin + 1) * 32;
    if (tiles.length !== n || w * h !== n * 1024) continue;
    // Match the resolution record to this tile grid before trusting its vertical datum.
    const waterLevel = (grid ?? grids.find(g => g.cols === w / 32 && g.rows === h / 32))?.level;
    const overviewLevel = waterLevel ?? 2000;
    const pixels = new Uint8Array(w * h), coast: Uint8Array[] = [];
    const depthDm = waterLevel === undefined ? null : new Uint16Array(w * h);
    let length = 0;
    tiles.forEach(([x, y], j) => {
      const heights = new Uint16Array(bytes(q + 8454 * j + 4, 8450).buffer);
      for (let r = 0; r < 32; r++) {
        for (let c = 0; c < 32; c++) {
          const raw = heights[r * 130 + c * 2];
          const i = ((ymax - y) * 32 + 31 - r) * w + (x - xmin) * 32 + c;
          if (depthDm && waterLevel !== undefined && raw < waterLevel) {
            depthDm[i] = Math.round((waterLevel - raw) * .5); // raw unit = 0.05 m
          }
          pixels[i] = raw < overviewLevel ? 0 : Math.min(255, 1 + Math.floor((raw - overviewLevel) / 30));
        }
      }
      if (waterLevel !== undefined) {
        const tile = packShoreTile((ymax - y) * (w / 32) + x - xmin, heights, waterLevel);
        if (tile) { coast.push(tile); length += tile.length; }
      }
    });
    terrain = { pixels, w, h, left: xmin * 256, top: (ymax + 1) * 256 };
    if (waterLevel !== undefined && depthDm) {
      terrain.depthDm = depthDm;
      terrain.shore4 = new Uint8Array(length);
      let offset = 0;
      for (const part of coast) { terrain.shore4.set(part, offset); offset += part.length; }
    }
    break;
  }
  if (!terrain) throw new SaveError('无法读取地图地形，存档可能已损坏');
  const resolvedTerrain = terrain;

  progress('正在读取轨道和道路', 0.56);
  // Each resource table is a counted list of (namespace, path, index).
  // Edge records store a structure kind and an index into the corresponding table.
  function locateResourceTable(suffix: string, maxCount = 4096): { ids: Map<number, string>; start: number } {
    const limit = Math.min(size, 1 << 26);
    for (const dot of hits(46, 0, limit)) {
      if (!eq(dot, suffix)) continue;
      let first = dot;
      while (first > 0 && B(first - 1) >= 32 && B(first - 1) < 127) first--;
      if (first < 12 || U(first - 4) !== dot + suffix.length - first || U(first - 8) !== 0) continue;
      const count = U(first - 12);
      if (!count || count > maxCount) continue;
      const ids = new Map<number, string>();
      let p = first - 8;
      for (let i = 0; i < count; i++) {
        const scope = text(p), path = scope && text(scope[1]);
        if (!path || !path[0].endsWith(suffix)) break;
        const index = U(path[1]);
        if (index >= count || ids.has(index)) break;
        ids.set(index, scope[0] ? scope[0] + '::/' + path[0] : path[0]);
        p = path[1] + 4;
      }
      if (ids.size === count) return { ids, start: first - 12 };
    }
    return { ids: new Map(), start: -1 };
  }
  const resourceTable = (suffix: string, maxCount = 4096): Map<number, string> => locateResourceTable(suffix, maxCount).ids;
  const bridges = resourceTable('.bridge'), tunnels = resourceTable('.tunnel'), crossingTypes = resourceTable('.rcr');
  function edge(p: number): ParsedEdgeRecord | undefined {
    if (p < 0 || p + 100 >= size || !U(p) || U(p) > 16777215 || !U(p + 4) || U(p + 4) > 16777215 || U(p) === U(p + 4)) return undefined;
    let k = p + 64, n = U(k); if (n > 64) return undefined;
    k += 4 + n * 8; n = U(k); if (n > 64) return undefined;
    k += 4 + n * 5; n = U(k); if (!n || n > 32) return undefined;
    k += 4; let modes = 0;
    for (let i = 0; i < n; i++) modes |= U(k + 21 * i + 13);
    k += n * 21 + 9; n = U(k); if (n > 256) return undefined;
    const scopeOffset = k;
    k += 4 + n; n = U(k);
    if (n > 512 || n < 16 || !eq(k + 4 + n - 16, '.street_template')) return undefined;
    const localTemplate = text(k, 512)?.[0] ?? str(k + 4, n);
    const scope = U(scopeOffset) ? text(scopeOffset, 256)?.[0] : '';
    const template = scope && scope !== 'base' && !localTemplate.includes('::')
      ? scope + '::/' + localTemplate.replace(/^\//, '') : localTemplate;
    const routePath = localResourcePath(template);
    const surface = routePath.startsWith('infrastructure/street/airport/')
      ? routePath.includes('runway') ? 1 : routePath.includes('taxiway') ? 2 : 0 : 0;
    k += 4 + n; n = U(k); if (n > 256) return undefined;
    k += 4 + n; n = U(k);
    if (n < 7 || n > 512 || !eq(k + 4 + n - 7, '.street')) return undefined;
    const v = [8, 12, 20, 24, 32, 36, 44, 48].map(j => F(p + j));
    if (!v.every(Number.isFinite)) return undefined;
    const values: NetworkEdge = [
      modes & 384 ? 1 : 0,
      v[0], v[1], v[2], v[3], v[4], v[5], v[6], v[7],
      surface,
      template,
    ];
    const kind = U(p + 56), index = U(p + 60);
    const structure = kind === 1 ? bridges.get(index) : kind === 2 ? tunnels.get(index) : null;
    if (structure) (values as unknown[]).push(structure, U(p), U(p + 4));
    let signals: number[] | undefined;
    if (values[0]) for (let i = 0; i < U(p+64); i++) {
      if (U(p+72+i*8) === 2) (signals ??= []).push(U(p+68+i*8));
    }
    return { end: k + 4 + n, signals, values, nodes: [U(p), U(p + 4)] };
  }
  let edgeRecords: ParsedEdgeRecord[] = [], skip = 0;
  for (const o of hits('.street')) {
    if (o < skip || !eq(o, '.street')) continue;
    const p = o + 7; let a = edge(p);
    if (!a || !edge(a.end)) continue;
    const batch: ParsedEdgeRecord[] = [];
    for (let j = Math.max(0, p - 1600); j < p - 56; j++) {
      const e = edge(j);
      if (e && e.end === p) { batch.push(e); break; }
    }
    while (a) { batch.push(a); skip = a.end - 7; a = edge(a.end); }
    if (batch.length > edgeRecords.length) edgeRecords = batch;
  }

  progress('正在识别车站、机场和产业', 0.64);
  function table(p: number, depth = 0): number {
    const n = U(p); if (depth > 30 || n > 10000) throw invalidLua;
    p += 4;
    for (let i = 0; i < n * 2; i++) {
      const tag = U(p); p += 4;
      if (tag === 0) continue;
      if (tag === 1) p++;
      else if (tag === 2) p += 8;
      else if (tag === 3) { const l = U(p); if (l > 1000000) throw invalidLua; p += 4 + l; }
      else if (tag === 4) p = table(p + 1, depth + 1);
      else throw invalidLua;
    }
    return p;
  }
  function readValue(pos: number): [LuaValue, number] {
    const tag = U(pos), v = pos + 4;
    if (tag === 0) return [null, v];
    if (tag === 1) return [null, v + 1];
    if (tag === 2) { tmp.setUint32(0, U(v), true); tmp.setUint32(4, U(v + 4), true); return [tmp.getFloat64(0, true), v + 8]; }
    if (tag === 3) { const len = U(v); return [len < 512 ? str(v + 4, len) : null, v + 4 + len]; }
    if (tag === 4) return [null, table(v + 1)];
    throw invalidLua;
  }
  function fields(pos: number, callback: (key: LuaValue, val: number) => void): void {
    const count = U(pos); pos += 4;
    for (let i = 0; i < count; i++) { const [key, val] = readValue(pos); callback(key, val); pos = readValue(val)[1]; }
  }
  // Only retain the module slot number and resource name. Other Lua values are skipped.
  function constructionModules(pos: number, fullPath: boolean): FacilitySlot[] {
    const slots: FacilitySlot[] = [];
    fields(pos, (key, val) => {
      if (key !== 'modules' || U(val) !== 4) return;
      fields(val + 5, (id, entry) => {
        if (typeof id !== 'number' || U(entry) !== 4) return;
        fields(entry + 5, (field, raw) => {
          if (field === 'name') {
            const name = readValue(raw)[0];
            if (typeof name === 'string') {
              slots.push([id, fullPath ? name.replace(/^(?:base::|::)?\/+/, '') : (name.split('/').pop() || name)]);
            }
          }
        });
      });
    });
    return slots;
  }
  // Every construction record with a placement matrix, in stream order.
  const cons: ConstructionRecord[] = [];
  const pathChar = (c: number): boolean =>
    (c >= 48 && c <= 57) || (c >= 65 && c <= 90) || (c >= 97 && c <= 122) || c === 95 || c === 47 || c === 45;
  // Resource row starts at the counted namespace, even when the first construction is modded.
  function resourceRef(start: number, n: number): { explicitBase: boolean; path: string; row: number } {
    let path = str(start, n);
    const end = start - 4;
    let first = end;
    while (first > 4 && end - first < 128 && pathChar(B(first - 1)) && B(first - 1) !== 47) first--;
    const length = end - first;
    const scoped = length > 0 && U(first - 4) === length;
    const explicitBase = path.startsWith('base::') || (scoped && !path.includes('::') && str(first, length) === 'base');
    if (scoped && !path.includes('::')) {
      const scope = str(first, length);
      if (scope !== 'base') path = scope + '::/' + path.replace(/^\//, '');
    }
    return { explicitBase, path: path.replace(/^(?:base::|::)?\/+/, ''), row: (scoped ? first : end) - 4 };
  }
  for (const o of hits('.con')) {
    if (!eq(o, '.con')) continue;
    // Placed building assets occupy slots in the same vector as .con rows.
    const suffix = eq(o + 4, '_asset') ? '.con_asset' : '.con';
    const end = o + suffix.length;
    let j = o - 1;
    while (j >= o - 512 && (pathChar(B(j)) || B(j) === 58)) j--;
    const start = j + 1, n = end - start;
    if (n <= 4 || U(start - 4) !== n) continue;
    const { path, row, explicitBase } = resourceRef(start, n);
    try {
      const p = table(end);
      if (F(p + 60) !== 1 || F(p + 12) || F(p + 28) || F(p + 44)) continue;
      if (!isLandmarkConstruction(path) && Math.abs(F(p + 40) - 1) > .001) continue;
      if (isLandmarkConstruction(path) && ![0, 4, 16, 20, 32, 36].every(i => Number.isFinite(F(p + i)))) continue;
      const x = F(p + 48), y = F(p + 52);
      if (Number.isFinite(x) && Number.isFinite(y)) cons.push({ path, explicitBase, x, y, row, params: end, matrix: p });
    } catch (err) { if (err !== invalidLua) throw err; }
  }
  function facility(c: ConstructionRecord, slots: FacilitySlot[]): FacilityRecord {
    const axes = [F(c.matrix), F(c.matrix + 4), F(c.matrix + 16), F(c.matrix + 20)];
    const result: FacilityRecord = { path: c.path, x: c.x, y: c.y, axes, slots };
    if (c.explicitBase && resourceKey(c.path, packages) !== resourceKey('base::/' + c.path)) result.baseResource = true;
    return result;
  }
  for (const c of cons) {
    const landmark = landmarkIdentity(c.path);
    const local = localResourcePath(c.path);
    if (!landmark && !/^(stations|warehouses|depots)\//.test(local) && !industryType(c.path)) continue;
    let slots: FacilitySlot[] = [];
    if (/^(stations\/(rail|air)|warehouses)\//.test(c.path)) {
      try { slots = constructionModules(c.params, c.path.startsWith('warehouses/')); } catch (err) { if (err !== invalidLua) throw err; }
    }
    const fac = facility(c, slots);
    c.fac = fac;
    if (landmark && (F(c.matrix + 32) || F(c.matrix + 36))) fac.axes.push(F(c.matrix + 32), F(c.matrix + 36));
    if (landmark?.kind === 'main') fac.slots = constructionModules(c.params, true);
    if (landmark?.kind === 'stages') {
      fields(c.params, (key, raw) => {
        if (key !== 'level') return;
        const level = readValue(raw)[0];
        if (typeof level === 'number' && Number.isInteger(level) && level >= 0 && level <= 4) fac.level = level;
      });
    }
  }

  progress('正在读取城市和名称', 0.72);
  const ents = entityTable();
  const crossings = readCrossings(ents);
  const railSignals = new Set<number>(), streetPairs = new Set<string>();
  const roadNodes: number[] = [];
  const edges: NetworkEdge[] = [];
  for (const record of edgeRecords) {
    edges.push(record.values);
    for (const id of record.signals || []) railSignals.add(id);
    if (!record.values[0] && !record.values[9]) {
      roadNodes.push(...record.nodes);
      const [a,b] = record.nodes;
      streetPairs.add(Math.min(a,b) + '/' + Math.max(a,b));
    }
  }
  const constructions = ents ? constructionEntities(ents) : undefined;
  const linked = constructions?.placed;
  const mission = missionEntities(packages);
  if (linked) {
    for (const [c, id] of linked) {
      if (isCleaningPlant(c.path)) {
        const plant = facility(c, []);
        fields(c.params, (key, raw) => {
          if (key === 'disableStation' && U(raw) === 1 && B(raw + 4)) plant.disableStation = true;
        });
        plant.entityId = id;
        c.fac = plant;
      }
      if (!mission || !Object.hasOwn(mission, id)) continue;
      // Mission facilities such as the festival stage can also be ordinary asset constructions.
      c.fac ??= facility(c, []);
      c.fac.entityId = id;
    }
  }
  const names = ents && (namesTable(ents) || namesFromFacilities(ents, linked));
  let boxHeader: number | undefined;
  const positions = ents && names ? componentPositions(store, typeCounts(ents), U, hits, version === 568 && constructions?.type === 38 ? 22 : 16) : undefined;
  progress('正在读取建筑', 0.77);
  const { buildings, models, instances, simplified, modelTableStart } = readPlacedRecords(!!names);
  const generation = readGenerationSettings(packageHeader?.end, modelTableStart);
  const rawStartYear = U(8), rawPop = U(32) | 0;
  const population = rawStartYear >= 1800 && rawStartYear <= 2200 && rawPop >= 0 && rawPop < 100_000_000 ? rawPop : undefined;
  let located: CityRecord[] | null = null;
  const placed = linked ? linked.map(([c]) => c) : cons;
  if (!names) warnings.push('未能读取城市和设施名称');
  else {
    progress('正在定位城市', 0.8);
    located = towns(ents, names, buildings);
    progress('正在匹配设施名称', 0.93);
    if (linked) {
      for (const [c, e] of linked) {
        if (!c.fac) continue;
        const name = names.of(e);
        if (name) c.fac.name = name;
      }
    } else warnings.push('未能匹配设施名称，设施以类型标注');
  }
  if (linked && ents && constructions) constructionPlots(ents, placed, constructions.type);
  if (!located) warnings.push('未能从存档读取城市位置');
  const cities = located || [];
  const fac: FacilityRecord[] = [], townBlocks: TownBlock[] = [];
  for (const c of placed) {
    if (c.fac) fac.push(c.fac);
    const block = townBlock(c);
    if (block) townBlocks.push(block);
  }
  if (simplified) warnings.push('建筑将以简化图形显示');
  const day = U(20), date = day > 2300000 && day < 2600000 ? julianDate(day) : null;
  let routingFacts: ParsedMap['routingFacts'];
  const roadsideStops: RoadsideStopRecord[] = [];
  if (ents && names) {
    progress('正在采集站台、线路和车辆记录', .96);
    try {
      const {collectLineFacts} = await import('./routing/lines.js');
      const counts = typeCounts(ents);
      routingFacts = collectLineFacts({version, streetPairs, counts, positions, railSignals, ents, names, size, hits, U, F, B,
        centers: ids => townBoxes(ents, names, ids),
        onStationCatchments: entries => {
          const stationFacs = fac.filter(f => localResourcePath(f.path).startsWith('stations/'));
          // Match StationGroups 1-to-1 to station FacilityRecords so roadside bus/tram stops
          // (which have no FacilityRecord) never leak their 160 m catchment circles into nearby
          // rail/cargo stations, and instead are emitted as first-class peer roadsideStops.
          const candidates: { entry: typeof entries[number]; fac: FacilityRecord; dist: number; bothNamed: boolean }[] = [];
          const entryPos = new Map<typeof entries[number], [number, number]>();
          for (const entry of entries) {
            let ax = entry.pos?.[0] ?? 0, ay = entry.pos?.[1] ?? 0;
            if (!entry.pos) {
              if (!entry.circles.length) continue;
              for (const [cx, cy] of entry.circles) { ax += cx; ay += cy; }
              ax /= entry.circles.length; ay /= entry.circles.length;
            }
            entryPos.set(entry, [ax, ay]);
            const entryName = entry.name?.trim() || '';
            for (const f of stationFacs) {
              const facName = f.name?.trim() || '';
              const bothNamed = Boolean(entryName && facName);
              if (bothNamed && entryName !== facName) continue;
              let minD = Math.hypot(f.x - ax, f.y - ay);
              for (const [cx, cy] of entry.circles) {
                const d = Math.hypot(f.x - cx, f.y - cy);
                if (d < minD) minD = d;
              }
              // Named exact matches allow up to 180 m (large modular rail/harbor stations whose
              // construction anchor is offset from platform/building circles); unnamed fallbacks
              // require tight co-location (<= 25 m).
              const limit = bothNamed ? 180 : 25;
              if (minD > limit) continue;
              candidates.push({ entry, fac: f, dist: minD, bothNamed });
            }
          }
          candidates.sort((a, b) => Number(b.bothNamed) - Number(a.bothNamed) || a.dist - b.dist);
          const usedEntry = new Set<typeof entries[number]>();
          const usedFac = new Set<FacilityRecord>();
          for (const { entry, fac: target } of candidates) {
            if (usedEntry.has(entry) || usedFac.has(target)) continue;
            usedEntry.add(entry);
            usedFac.add(target);
            if (typeof entry.acceptsCargo === 'boolean') {
              target.acceptsCargo = target.acceptsCargo === true || entry.acceptsCargo;
            }
            if (!entry.circles.length) continue;
            const list = (target.catchment ??= []);
            for (const [cx, cy, cr] of entry.circles) {
              if (!list.some(([x, y, r]) => Math.abs(x - cx) < 1 && Math.abs(y - cy) < 1 && Math.abs(r - cr) < 1)) {
                list.push([cx, cy, cr]);
              }
            }
          }
          for (const entry of entries) {
            if (usedEntry.has(entry)) continue;
            const pos = entryPos.get(entry);
            if (!pos || !Number.isFinite(pos[0]) || !Number.isFinite(pos[1])) continue;
            const circles: [number, number, number][] = [];
            for (const [cx, cy, cr] of entry.circles) {
              if (!circles.some(([x, y, r]) => Math.abs(x - cx) < 1 && Math.abs(y - cy) < 1 && Math.abs(r - cr) < 1)) {
                circles.push([cx, cy, cr]);
              }
            }
            roadsideStops.push({
              id: entry.groupId,
              name: entry.name || '',
              x: Math.round(pos[0] * 10) / 10,
              y: Math.round(pos[1] * 10) / 10,
              ...(circles.length && { catchment: circles }),
              ...(typeof entry.acceptsCargo === 'boolean' && { acceptsCargo: entry.acceptsCargo }),
            });
          }
        },
      }) ?? undefined;
    } catch (err) {
      if (err instanceof StoreError) throw err;
      console.warn('读取线路失败', err);
    }
  }
  if (!routingFacts) warnings.push('未能验证存档线路记录');
  let terrainInference: ParsedMap['terrainInference'];
  if (version !== 604 && version !== 605) terrainInference = {version: 1, status: 'unsupported'};
  else if (options.deferTerrain) options.deferTerrain(store);
  else if (options.loadTerrainModule) {
    progress('正在根据地图数据推测地形设置', .97);
    const {inferTerrain} = await import('./terrain-inference.ts');
    terrainInference = await inferTerrain(store, options.loadTerrainModule);
  }
  progress('简化地图采集完成', .97);
  return {
    ...(packages && { packages }),
    ...(packageDetails && { packageDetails }),
    ...(generation && { generation }),
    ...(terrainInference && { terrainInference }),
    ...(population !== undefined && { population }),
    sourceSha256,
    version,
    date,
    terrain: resolvedTerrain,
    edges,
    roadNodes,
    crossings,
    fac,
    ...(roadsideStops.length && { roadsideStops }),
    cities,
    townBlocks,
    models,
    instances,
    warnings,
    rawSize: size,
    ...(routingFacts && {routingFacts}),
  };

  // Crossing table: vec<node>, vec<connecting edge>, rcr index, flag, i64 time.
  // Locate it by a real road/rail junction, then verify its table header and free slots.
  function readCrossings(ents: EntityTable | null): CrossingRecord[] {
    if (!ents || !crossingTypes.size) return [];
    const nodes = new Map<number, { x: number; y: number; modes: number }>();
    for (const rec of edgeRecords) {
      const e = rec.values;
      for (let j = 0; j < 2; j++) {
        const id = rec.nodes[j], i = 1 + 2 * j;
        const p = nodes.get(id) || { x: e[i] as number, y: e[i + 1] as number, modes: 0 };
        p.modes |= e[0] ? 2 : 1;
        nodes.set(id, p);
      }
    }
    const junctions = new Set([...nodes].filter(([, p]) => p.modes === 3).map(([id]) => id));
    if (!junctions.size) return [];
    const counts = typeCounts(ents);
    // Format 605 also uses value 2 in live crossing rows.
    const maxCrossingState = version === 605 ? 2 : 1;
    function rowEnd(p: number): number {
      const n = U(p), q = p + 4 + 4 * n, end = p + 20 + 8 * n;
      return n && n <= 256 && end <= size && U(q) === n - 1 && crossingTypes.has(U(end - 16)) && U(end - 12) <= maxCrossingState ? end : 0;
    }
    function fromHeader(start: number): CrossingRecord[] | undefined {
      const count = U(start - 4);
      if (!count || count > ents!.n) return undefined;
      // The type count counts live entities; the serialized table also contains its free rows.
      for (const [type, live] of counts) {
        const f = count - live, head = start - 12 - 4 * f;
        if (f < 0 || head < 0 || U(head) !== type || U(head + 4) !== f) continue;
        const free = new Set<number>();
        for (let i = 0; i < f; i++) free.add(U(head + 8 + i * 4));
        if (free.size !== f || [...free].some(i => i >= count)) continue;
        const out: CrossingRecord[] = [];
        let p = start;
        for (let i = 0; i < count; i++) {
          const end = rowEnd(p);
          if (!end) break;
          if (!free.has(i)) {
            const n = U(p); let x = 0, y = 0, found = 0;
            for (let j = 0; j < n; j++) {
              const node = nodes.get(U(p + 4 + 4 * j));
              if (node?.modes === 3) { x += node.x; y += node.y; found++; }
            }
            const crossingId = crossingTypes.get(U(end - 16));
            if (found && crossingId) out.push([crossingId, x / found, y / found]);
          }
          p = end;
          if (i + 1 === count && out.length) return out;
        }
      }
      return undefined;
    }
    // The first node of each row is a network node. Test the counted row
    // and header, rather than treating an isolated resource name as a placement.
    for (let pi = 0; pi < pageCount; pi++) {
      const pg = pageAt(pi)!, base = pi * PAGE, limit = Math.min(pg.length, size - base);
      for (let i = 0; i < limit; i++) {
        if (!pg[i] || (i + 8 < limit && (pg[i + 1] || pg[i + 2] || pg[i + 3] || pg[i + 7]))) continue;
        const p = base + i;
        if (p < 12 || !junctions.has(U(p + 4)) || !rowEnd(p)) continue;
        // A freed first row may no longer reference a live junction.
        let start = p;
        for (;;) {
          const out = fromHeader(start);
          if (out) return out;
          let prev = 0;
          for (let n = 1; n <= 256; n++) {
            const q = start - 20 - 8 * n;
            if (q >= 12 && U(q) === n && rowEnd(q) === start) { prev = q; break; }
          }
          if (!prev) break;
          start = prev;
        }
      }
    }
    return [];
  }

  // Water installations often have no textured ground mesh. The placed construction
  // stores each slot's local bounds and transform; its modules parameter selects live slots.
  function waterSlotPlots(c: ConstructionRecord, start: number): PlotRing[] | undefined {
    if (start + 8 > size || U(start) !== 0 || !c.fac) return undefined;
    const installed = new Map(constructionModules(c.params, true).filter(([, path]) =>
      /\/(floating_raft|drilling_ground|dredging_ground)\.module$/.test(path)));
    if (!installed.size) return undefined;
    const count = U(start + 4);
    if (count < installed.size || count > 4096) return undefined;
    const rings: PlotRing[] = [];
    const [xx, xy, yx, yy] = c.fac.axes;
    // Slot row: ID, four bounds, local matrix, counted slot name, 11 bytes of flags.
    let p = start + 8;
    for (let i = 0; i < count; i++) {
      if (p + 99 > size) return undefined;
      const slot = U(p), len = U(p + 84), end = p + 88 + len;
      if (!len || len > 512 || end + 11 > size || F(p + 80) !== 1) return undefined;
      const resource = installed.get(slot);
      if (resource) {
        if (!resource.endsWith('/' + str(p + 88, len) + '.module')) return undefined;
        const [left, right, bottom, top] = [4, 8, 12, 16].map(k => F(p + k));
        if (!(left < right && bottom < top)) return undefined;
        const ring: PlotRing = [1];
        for (const [x, y] of [[left, bottom], [right, bottom], [right, top], [left, top]] as const) {
          const lx = F(p + 68) + x * F(p + 20) + y * F(p + 36);
          const ly = F(p + 72) + x * F(p + 24) + y * F(p + 40);
          ring.push(c.x + xx * lx + yx * ly, c.y + xy * lx + yy * ly);
        }
        if (!ring.every(Number.isFinite)) return undefined;
        rings.push(ring);
        installed.delete(slot);
      }
      p = end + 11;
    }
    if (!installed.size) return rings;
    return undefined;
  }

  // The seventh vector references the construction's owned entities. Their ground component
  // supplies world-space surfaces, including field plots and depot paving.
  function constructionPlots(ents: EntityTable, placed: ConstructionRecord[], constructionType: number): void {
    // Format 568 has two observed component layouts. Identify the construction
    // table by its verified rows before selecting the associated ground and field IDs.
    const earlyLayout = version === 568 && constructionType === 38;
    const groundType = earlyLayout ? 22 : 16, fieldType = earlyLayout ? 49 : 52;
    const owners = new Map<number, GroundPlotOwner>();
    for (const c of placed) {
      if (!c.fac) continue;
      const industry = industryType(c.path);
      // Landmark plans already carry their stage-specific ground (notably the lighthouse island).
      if (isLandmarkConstruction(c.path)) continue;
      const local = localResourcePath(c.path), [folder, mode] = local.split('/');
      const group = folder === 'warehouses' ? folder : folder + '/' + mode;
      const scoped = c.path.includes('::');
      const directory = local.slice(0, local.lastIndexOf('/') + 1);
      let p = c.matrix + 72;
      for (let i = 0; i < 6 && p < size; i++) p += 4 + 4 * U(p);
      const count = U(p);
      if (p + 4 + count * 4 > size || count > ents.n) continue;
      const water = industry ? waterSlotPlots(c, p + 4 + count * 4) : undefined;
      if (water) c.fac.plots = water;
      for (let j = 0; j < count; j++) {
        const id = U(p + 4 + 4 * j);
        if (!ents.live(id)) continue;
        const field = ents.get(id, fieldType) !== undefined;
        const slot = ents.get(id, groundType);
        if (slot !== undefined) owners.set(slot & SLOT, { fac: c.fac, field, industry, group, scoped, directory });
      }
    }
    if (!owners.size) return;
    const live = typeCounts(ents).get(groundType);
    if (live === undefined) return;
    for (const header of positions ? positions(groundType, true) : hits(groundType)) {
      if (U(header) !== groundType) continue;
      const free = U(header + 12), count = live + free, at = header + 16 + 4 * free;
      if (at + 4 + 4 * count > size || U(at) !== count) continue;
      const plots = readGroundRows(at + 4, count, owners);
      if (!plots?.length) continue;
      for (const [fac, plot, surface] of plots) {
        const index = (fac.plots ??= []).push(plot) - 1;
        if (surface) (fac.plotSurfaces ??= {})[index] = surface;
      }
      return;
    }
  }

  function readGroundRows(
    p: number,
    count: number,
    owners: Map<number, GroundPlotOwner>,
  ): [FacilityRecord, PlotRing, PlotSurfaceId | undefined][] | undefined {
    const plots: [FacilityRecord, PlotRing, PlotSurfaceId | undefined][] = [];
    for (let row = 0; row < count; row++) {
      const owner = owners.get(row), layers = U(p); p += 4;
      if (p + layers * 21 > size) return undefined;
      for (let layer = 0; layer < layers; layer++) {
        const n = U(p), vertices = p + 4;
        p = vertices + 8 * n;
        p += 4 + 8 * U(p); // per-vertex height bounds
        const indices = p + 4, triangles = U(p);
        p = indices + 4 * triangles;
        p += 4 + U(p); // material namespace
        const length = U(p), name = p + 4;
        p = name + length + 1;
        if (p > size) return undefined;
        // The textured plot itself; omit overlays such as borders, lanes and invisible masks.
        if (!owner || B(p - 1) !== 1 || length < 5 || !eq(p - 6, '.gtex')) continue;
        if (length > 512) continue;
        const ground = classifyGround(owner, str(name, length));
        if (!ground) continue;
        const perimeter = groundPerimeter(n, triangles, i => U(indices + 4 * i));
        if (!perimeter) continue;
        const plot: PlotRing = [ground.field ? 1 : 0];
        for (const i of perimeter) plot.push(F(vertices + i * 8), F(vertices + i * 8 + 4));
        if (plot.every(Number.isFinite)) plots.push([owner.fac, plot, ground.surface]);
      }
    }
    return plots;
  }

  function townBlock(c: ConstructionRecord): TownBlock | null {
    const resource = /^(?:[\w-]*::\/)?buildings\/[^/]+\/[rci]\d+\/([^/]+)/.exec(c.path);
    if (!resource) return null;
    // Local y=0 faces the street. Use the saved parcel boundary when present,
    // otherwise the construction's width x depth in 8 m parcel cells.
    const lotSize = /^(\d+)x(\d+)/.exec(resource[1]);
    const width = lotSize ? Number(lotSize[1]) * 8 : 8, depth = lotSize ? Number(lotSize[2]) * 8 : 8;
    let left = Infinity, right = -Infinity, front = Infinity, back = -Infinity;
    fields(c.params, (key, value) => {
      if (key !== 'parcelFace' || U(value) !== 4) return;
      fields(value + 5, (_, point) => {
        if (U(point) !== 4) return;
        let x: LuaValue = null, y: LuaValue = null;
        fields(point + 5, (axis, coord) => {
          if (axis === 1) x = readValue(coord)[0];
          if (axis === 2) y = readValue(coord)[0];
        });
        if (typeof x !== 'number' || typeof y !== 'number' || !Number.isFinite(x) || !Number.isFinite(y)) return;
        left = Math.min(left, x); right = Math.max(right, x);
        front = Math.min(front, y); back = Math.max(back, y);
      });
    });
    if (!(right > left && back > front)) {
      left = -width / 2; right = width / 2; front = 0; back = depth;
    }
    const a = F(c.matrix), b = F(c.matrix + 4), u = F(c.matrix + 16), v = F(c.matrix + 20);
    const x = (left + right) / 2, y = (front + back) / 2;
    // One plain block covering 70% of the lot width and depth.
    const w = (right - left) * .35, h = (back - front) * .35;
    const block: TownBlock = [c.x + x * a + y * u, c.y + x * b + y * v, w * a, w * b, h * u, h * v];
    return block.every(Number.isFinite) ? (block.map(n => Math.round(n * 10) / 10) as TownBlock) : null;
  }

  function readMapSeedBackward(tableStart: number): string | undefined {
    if (tableStart < 9) return undefined;
    const maxLen = Math.min(256, tableStart - 9);
    for (let len = 1; len <= maxLen; len++) {
      const lenPos = tableStart - len - 4;
      const initVer = U(lenPos - 4);
      if (U(lenPos) !== len || initVer < 400 || initVer > version) continue;
      if (B(lenPos - 5) > 1) continue; // u8 flag before initVersion
      const decoded = text(lenPos, 256);
      if (decoded && decoded[1] === tableStart && decoded[0].length > 0) return decoded[0];
    }
    return undefined;
  }

  function readBaseModParams(tablePos: number, out: MapGenerationSettings): void {
    fields(tablePos, (key, valPos) => {
      if (typeof key !== 'string' || U(valPos) !== 2) return;
      const num = readValue(valPos)[0];
      if (typeof num !== 'number' || !Number.isInteger(num)) return;
      if (key === 'map.size' && num >= 1 && num <= 8) out.mapSize = num;
      else if (key === 'map.format' && num >= 1 && num <= 5) out.mapFormat = num;
      else if (key === 'locations.towns.frequency' && num >= 1 && num <= 5) out.townDensity = num;
      else if (key === 'locations.industry.initialIndustryDensity' && num >= 1 && num <= 5) out.industryDensity = num;
    });
  }

  // Sequential walk from readPackages() end through SavegameInfo metadata,
  // matching LoadSavegameInfo (stats branches at format < 591 and >= 595)
  // straight to configDict with zero string searching.
  function walkToConfigDict(packagesEnd: number): number | undefined {
    let p = packagesEnd;
    if (p < 36 || p + 13 > size) return undefined;
    const shotFlag = B(p);
    if (shotFlag > 1) return undefined;
    p += 1;
    const shotW = U(p), shotH = U(p + 4), shotBytes = U(p + 8);
    if (shotW > 16384 || shotH > 16384 || shotBytes > 64 * 1024 * 1024 || p + 12 + shotBytes > size) return undefined;
    p += 12 + shotBytes;
    p += 92;
    if (p + 4 > size) return undefined;
    const n1 = U(p);
    if (n1 > 1_000_000 || p + 4 + n1 * 8 > size) return undefined;
    p += 4 + n1 * 8;
    p += 88 + (version < 591 ? 8 : 0);
    if (p + 4 > size) return undefined;
    const n2 = U(p);
    if (n2 > 1_000_000) return undefined;
    p += 4;
    for (let i = 0; i < n2; i++) {
      if (p + 4 > size) return undefined;
      const len = U(p);
      if (len > 4096 || p + 8 + len > size) return undefined;
      p += 8 + len;
    }
    p += 20 + (version >= 595 ? 4 : 0);
    if (p + 4 > size) return undefined;
    const nMods = U(p);
    if (nMods > 4096) return undefined;
    p += 4;
    for (let i = 0; i < nMods; i++) {
      if (p + 4 > size) return undefined;
      const len = U(p);
      if (len > 512 || p + 4 + len > size) return undefined;
      p += 4 + len;
    }
    return p < size ? p : undefined;
  }

  function tryStructuredConfigChain(configStart: number, modelTableStart: number, allowEmptyConfig = false): MapGenerationSettings | undefined {
    if (configStart < 36 || configStart + 4 > size) return undefined;
    const configCount = U(configStart);
    if ((!allowEmptyConfig && configCount < 1) || configCount > 64) return undefined;
    let p = configStart + 4;
    const config = new Map<string, string>();
    for (let i = 0; i < configCount; i++) {
      const k = text(p, 128);
      if (!k || !k[0]) return undefined;
      const v = text(k[1], 4096);
      if (!v) return undefined;
      config.set(k[0], v[0]);
      p = v[1];
    }
    if (p + 4 > size) return undefined;
    const nsCount = U(p);
    if (nsCount > 4096) return undefined;
    p += 4;
    let baseTablePos = -1;
    for (let i = 0; i < nsCount; i++) {
      const ns = text(p, 256);
      if (!ns) return undefined;
      if (ns[0] === '' || ns[0] === 'base') baseTablePos = ns[1];
      try { p = table(ns[1]); } catch (err) { if (err !== invalidLua) throw err; return undefined; }
    }
    const missionScope = text(p, 256);
    if (!missionScope) return undefined;
    const missionName = text(missionScope[1], 256);
    if (!missionName || missionName[1] + 9 > size) return undefined;
    const flag = B(missionName[1]);
    if (flag > 1) return undefined;
    const initVer = U(missionName[1] + 1);
    if (initVer < 400 || initVer > version) return undefined;
    const seed = text(missionName[1] + 5, 256);
    if (!seed) return undefined;
    if (modelTableStart > 0 && seed[1] !== modelTableStart) return undefined;

    const out: MapGenerationSettings = {};
    if (seed[0]) out.seed = seed[0];
    const climate = config.get('climate');
    if (climate && climate.endsWith('.clima')) out.climate = climate.replace(/^(?:base::|::)?\/+/, '');
    const nameList = config.get('nameList');
    if (nameList && nameList.endsWith('.names')) out.nameList = nameList.replace(/^(?:base::|::)?\/+/, '');
    if (baseTablePos >= 0) readBaseModParams(baseTablePos, out);
    return out;
  }

  function findPlainPairValue(key: string, from: number, to: number, suffix: string): { keyPos: number; value: string } | undefined {
    const firstByte = key.charCodeAt(0);
    for (const pos of hits(firstByte, from, to)) {
      if (pos < 4 || pos + key.length + 4 > to) continue;
      if (U(pos - 4) !== key.length || !eq(pos, key)) continue;
      const decoded = text(pos + key.length, 256);
      if (!decoded || !decoded[0].endsWith(suffix)) continue;
      return { keyPos: pos - 4, value: decoded[0].replace(/^(?:base::|::)?\/+/, '') };
    }
    return undefined;
  }

  function findHeaderLuaInt(key: string, from: number, to: number, min: number, max: number): number | undefined {
    const firstByte = key.charCodeAt(0);
    for (const pos of hits(firstByte, from, to)) {
      if (pos < 8 || pos + key.length + 12 > to) continue;
      if (U(pos - 4) !== key.length || U(pos - 8) !== 3 || !eq(pos, key)) continue;
      const valPos = pos + key.length;
      if (U(valPos) !== 2) continue;
      tmp.setUint32(0, U(valPos + 4), true);
      tmp.setUint32(4, U(valPos + 8), true);
      const val = tmp.getFloat64(0, true);
      if (Number.isInteger(val) && val >= min && val <= max) return val;
    }
    return undefined;
  }

  function readGenerationSettings(packagesEnd: number | undefined, modelTableStart: number): MapGenerationSettings | undefined {
    const out: MapGenerationSettings = {};
    const headerStartYear = U(8);
    if (headerStartYear >= 1800 && headerStartYear <= 2200) out.startYear = headerStartYear;
    // Primary path: zero-scan sequential walk from readPackages() end through SavegameInfo.
    if (packagesEnd !== undefined) {
      const configStart = walkToConfigDict(packagesEnd);
      if (configStart !== undefined) {
        const sequential = tryStructuredConfigChain(configStart, modelTableStart, true);
        if (sequential) {
          Object.assign(out, sequential);
          return Object.keys(out).length ? out : undefined;
        }
      }
    }
    const scanFrom = Math.max(36, packagesEnd ?? 36);
    const scanTo = modelTableStart > scanFrom ? modelTableStart : Math.min(size, scanFrom + (1 << 22));
    if (scanTo > scanFrom) {
      // Secondary structural fallback for synthetic or non-standard header preambles.
      const climateHit = findPlainPairValue('climate', scanFrom, scanTo, '.clima');
      if (climateHit) {
        let pairStart = climateHit.keyPos;
        let structured: MapGenerationSettings | undefined;
        for (let step = 0; step < 32; step++) {
          structured = tryStructuredConfigChain(pairStart - 4, modelTableStart);
          if (structured) break;
          // Walk backwards one [str key, str val] pair
          let prevVal = -1;
          for (let n = 0; n <= 256 && pairStart - 4 - n >= scanFrom; n++) {
            const q = pairStart - 4 - n;
            if (U(q) === n && text(q, 256)?.[1] === pairStart) { prevVal = q; break; }
          }
          if (prevVal < 0) break;
          let prevKey = -1;
          for (let n = 1; n <= 128 && prevVal - 4 - n >= scanFrom; n++) {
            const q = prevVal - 4 - n;
            if (U(q) === n && text(q, 128)?.[1] === prevVal) { prevKey = q; break; }
          }
          if (prevKey < 0) break;
          pairStart = prevKey;
        }
        if (structured) {
          Object.assign(out, structured);
          return Object.keys(out).length ? out : undefined;
        }
        out.climate = climateHit.value;
      }
      // Last-resort fallback for minimal synthetic saves.
      const seed = readMapSeedBackward(modelTableStart);
      if (seed) out.seed = seed;
      const nameList = findPlainPairValue('nameList', scanFrom, scanTo, '.names');
      if (nameList) out.nameList = nameList.value;
      const mapSize = findHeaderLuaInt('map.size', scanFrom, scanTo, 1, 8);
      if (mapSize !== undefined) out.mapSize = mapSize;
      const mapFormat = findHeaderLuaInt('map.format', scanFrom, scanTo, 1, 5);
      if (mapFormat !== undefined) out.mapFormat = mapFormat;
      const townDensity = findHeaderLuaInt('locations.towns.frequency', scanFrom, scanTo, 1, 5);
      if (townDensity !== undefined) out.townDensity = townDensity;
      const industryDensity = findHeaderLuaInt('locations.industry.initialIndustryDensity', scanFrom, scanTo, 1, 5);
      if (industryDensity !== undefined) out.industryDensity = industryDensity;
    }
    return Object.keys(out).length ? out : undefined;
  }

  // ---- placed models: the model table (str path, u64 index) near the start of the stream, then every
  // instance record "u32 index, float[16] world matrix". The matrix already composes construction, module slot
  // and the module's own placement, and only the variant the game picked is instanced.
  // Town buildings and model matrices can occur anywhere. Inspect both while the page is resident.
  function readPlacedRecords(readBuildings: boolean) {
    const index = new Map<number, string>();
    const wanted = /^(?:(?:stations|depots|warehouses|infrastructure\/(?:bridge|tunnel|railroad_crossing|signal|traffic_light)|assets\/waterway\/buoys|assets\/stations\/air\/signs)\/|assets\/stations\/street\/shelter_)/;
    const placedModel = (path: string) => wanted.test(localResourcePath(path)) || isLandmarkModel(path);
    const modelTable = locateResourceTable('.mdl', 1000000);
    const table = modelTable.ids;
    for (const [id, path] of table) if (placedModel(path)) index.set(id, path);
    // Older or modded tables may contain records outside the known schema.
    if (!table.size) {
      for (const o of hits(46, 0, Math.min(size, 1 << 26))) {
        if (!eq(o, '.mdl')) continue;
        let j = o - 1;
        while (j >= o - 240 && (pathChar(B(j)) || B(j) === 58)) j--;
        const start = j + 1, n = o + 4 - start;
        if (n <= 4 || U(start - 4) !== n || U(o + 8) !== 0) continue;
        const id = U(o + 4);
        const { path } = resourceRef(start, n);
        if (id < 1000000 && placedModel(path) && !index.has(id)) index.set(id, path);
      }
    }
    // Model IDs also occur before local-space matrices in non-placement tables.
    // Placed signal/airfield records carry tag 10 after the matrix; street light parts carry 11.
    const placementTags = new Map<number, number>();
    for (const [id, path] of index) {
      const local = localResourcePath(path);
      if (local.startsWith('infrastructure/traffic_light/')) placementTags.set(id, 11);
      else if (local.startsWith('infrastructure/signal/') || local.startsWith('assets/stations/air/signs/')) placementTags.set(id, 10);
    }
    const buildings: BuildingRecord[] = [];
    let nextBuilding = 0;
    const used = new Map<string, number>(), out: ModelInstance[] = [], seen = new Set<string>();
    const x0 = resolvedTerrain.left - 2000, x1 = resolvedTerrain.left + resolvedTerrain.w * 8 + 2000;
    const y1 = resolvedTerrain.top + 2000, y0 = resolvedTerrain.top - resolvedTerrain.h * 8 - 2000;
    const zero = (i: number) => (U(i) & 0x7fffffff) === 0;
    const countOffset = version === 568 ? 16 : 17;
    function collectBuilding(p:number, parcels:number) {
      if (p < nextBuilding) return;
      nextBuilding = p+21;
      readBuilding(p,countOffset,parcels,buildings);
    }
    for (let pi = 0; pi < pageCount && (index.size || readBuildings); pi++) {
      const pg = pageAt(pi)!, base = pi * PAGE, end = Math.min(PAGE, size - base);
      positions?.indexPage(pi, pg, collectBuilding, countOffset);
      if (!index.size) continue;
      for (let k = pg.indexOf(0x3f); k >= 0 && k < end; k = pg.indexOf(0x3f, k + 1)) {
        if (k >= 3 ? (pg[k - 1] !== 0x80 || pg[k - 2] || pg[k - 3]) : U(base + k - 3) !== 0x3f800000) continue;
        const i = base + k - 67; // m[15] == 1.0 ends at i + 68
        if (i < 0) continue;
        const id = U(i), path = index.get(id);
        if (!path || !zero(i + 16) || !zero(i + 32) || !zero(i + 48)) continue;
        const placementTag = placementTags.get(id);
        if (placementTag !== undefined && (B(i + 68) !== 0 || U(i + 69) !== placementTag)) continue;
        const infra = !/^(stations|depots)\//.test(path);
        if (!infra && Math.abs(F(i + 44) - 1) > 1e-3) continue;
        const a = F(i + 4), b = F(i + 8), c = F(i + 20), d = F(i + 24), x = F(i + 52), y = F(i + 56);
        const sx = Math.hypot(a, b), sy = Math.hypot(c, d), z = F(i + 60);
        if (!(sx > .1 && sx < (infra ? 256 : 10) && sy > .1 && sy < (infra ? 256 : 10) && x > x0 && x < x1 && y > y0 && y < y1)) continue;
        if (infra && !(Math.abs(z) < 10000 && Math.abs(F(i + 44)) < 256)) continue;
        const key = path + '|' + (infra ? Math.round(z * 100) : '') + '|' + Math.round(x * 10) + '|' + Math.round(y * 10) + '|' + Math.round(a * 1e3) + '|' + Math.round(b * 1e3) + '|' + Math.round(c * 1e3);
        if (seen.has(key)) continue;
        seen.add(key);
        let modelIndex = used.get(path);
        if (modelIndex === undefined) { modelIndex = used.size; used.set(path, modelIndex); }
        const r4 = (v: number) => Math.round(v * 1e4) / 1e4, r2 = (v: number) => Math.round(v * 100) / 100;
        const instance: ModelInstance = infra
          ? [modelIndex, r2(x), r2(y), r4(a), r4(b), r4(c), r4(d), r2(z)]
          : [modelIndex, r2(x), r2(y), r4(a), r4(b), r4(c), r4(d)];
        out.push(instance);
      }
    }
    return { buildings, models: [...used.keys()], instances: out, simplified: !index.size, modelTableStart: modelTable.start };
  }

  // ---- entity table (town_places.find_entity_table / read_entities)
  function entityEnd(q: number): number {
    if (q + 4 > size) return -1;
    const k = U(q);
    if (k === 0 || k > MAX_ENTITY_COMPONENTS || q + 4 + 8 * k > size) return -1;
    const seen: number[] = [];
    for (let j = 0; j < k; j++) {
      const t = U(q + 4 + 8 * j);
      if ((t >= 4096 && t !== FREE) || seen.includes(t)) return -1;
      seen.push(t);
    }
    return q + 4 + 8 * k;
  }
  // Every row already accepted by entityEnd has a 4-byte count and 8 bytes per
  // component. Rule out false table ends locally before searching gigabytes backwards.
  function hasEntityTail(end: number): boolean {
    for (let row = 0; row < 3; row++) {
      let previous = -1;
      for (let k = 1; k <= MAX_ENTITY_COMPONENTS; k++) {
        const q = end - 4 - k * 8;
        if (q < 0) break;
        if (U(q) !== k || entityEnd(q) !== end) continue;
        if (previous >= 0) return true; // Ambiguous. Let the full validator decide.
        previous = q;
      }
      if (previous < 0) return false;
      end = previous;
    }
    return true;
  }
  function parsesTo(q: number, n: number, end: number): boolean {
    for (let i = 0; i < n; i++) { q = entityEnd(q); if (q < 0 || q > end) return false; }
    return q === end;
  }
  function entityTable(): EntityTable | null {
    const lo = Math.floor(size * 0.88), found: number[] = [];
    for (const p of hits(1, lo + 4)) {
      const m = p - 4;
      if (U(p) === 1 && U(p + 4) === 1 && U(p + 12) === 1 && U(p + 16) === 1 && U(p + 24) === 1) found.push(m);
    }
    for (let h = found.length - 1; h >= 0; h--) {
      const end = found[h], n = U(end);
      if (n < 1000 || n > 20000000 || !hasEntityTail(end)) continue;
      const from = Math.max(0, end - (4 + 8 * MAX_ENTITY_COMPONENTS) * n);
      for (const p of rhits(B(end), from, end)) {
        if (U(p) !== n || !parsesTo(p + 4, n, end)) continue;
        const start = p + 4;
        onAllocation?.('entityTable', end - start + 4 * n);
        const region = bytes(start, end - start), dv = new DataView(region.buffer);
        const offs = new Uint32Array(n);
        for (let i = 0, q = 0; i < n; i++) { offs[i] = q; q += 4 + 8 * dv.getUint32(q, true); }
        return {
          n,
          live(e: number): boolean {
            if (e >= n) return false;
            const o = offs[e], k = dv.getUint32(o, true);
            for (let j = 0; j < k; j++) if (dv.getUint32(o + 4 + 8 * j, true) === FREE) return false;
            return true;
          },
          get(e: number, t: number): number | undefined {
            if (e >= n) return undefined;
            const o = offs[e], k = dv.getUint32(o, true);
            for (let j = 0; j < k; j++) if (dv.getUint32(o + 4 + 8 * j, true) === t) return dv.getUint32(o + 8 + 8 * j, true);
            return undefined;
          },
          types(e: number): number[] {
            const o = offs[e], k = dv.getUint32(o, true), out: number[] = [];
            for (let j = 0; j < k; j++) out.push(dv.getUint32(o + 4 + 8 * j, true));
            return out;
          },
        };
      }
    }
    return null;
  }
  function typeCounts(ents: EntityTable): Map<number, number> {
    if (ents.counts) return ents.counts;
    const counts = new Map<number, number>();
    for (let e = 0; e < ents.n; e++) {
      if (ents.live(e)) for (const t of ents.types(e)) counts.set(t, (counts.get(t) || 0) + 1);
    }
    return (ents.counts = counts);
  }

  // ---- entity names (tf3save.entity_names_at / town_places.names_table)
  function strBefore(p: number): number {
    for (let n = 0; n < 300; n++) {
      const q = p - 4 - n;
      if (q < 0) return -1;
      if (U(q) === n) { const r = text(q, 300, true); if (r && r[1] === p) return q; }
    }
    return -1;
  }
  function namesTable(ents: EntityTable): NamesLookup | null {
    let best: [number, number] | null = null, tries = 0;
    for (const i of hits('no name')) {
      if (!eq(i, 'no name') || U(i - 4) !== 7) continue;
      let p = i - 4, n = 0;
      for (let q: number; (q = strBefore(p)) >= 0;) { p = q; n++; }
      if (!best || n > best[0]) best = [n, p];
      if (++tries >= 6) break;
    }
    if (!best || best[0] < 3) return null;
    const nat = best[1] - 4;
    if (nat < 0) return null;
    const n = U(nat);
    if (!n || n > (size - best[1]) / 4) return null;
    const found: [number, Set<number>][] = [];
    for (let f = 0; f <= n; f++) {
      const q = nat - 4 - 4 * f;
      if (q < 4) break;
      if (U(q) !== f) continue;
      const v = new Set<number>();
      let ok = true;
      for (let j = 0; j < f && ok; j++) { const x = U(q + 4 + 4 * j); ok = x < n && !v.has(x); v.add(x); }
      if (ok) found.push([U(q - 4), v]);
    }
    if (!found.length) return null;
    const counts = typeCounts(ents), fits = found.filter(([t, v]) => (counts.get(t) || 0) === n - v.size);
    if (!fits.length) return null;
    const [type, free] = fits[fits.length - 1];
    const all: (string | null)[] = [];
    let pos = best[1];
    for (let i = 0; i < n; i++) {
      if (pos + 4 > size) return null;
      const length = U(pos), end = pos + 4 + length;
      if (end > size) return null;
      // Even an unused or unreadable label occupies a length-prefixed slot.
      all.push(free.has(i) ? null : (text(pos, length, true)?.[0] ?? null));
      pos = end;
    }
    return {
      type,
      of(e: number): string | null {
        const s = ents.get(e, type);
        return s !== undefined && s < n && !free.has(s) ? all[s] : null;
      },
    };
  }

  // Maps without unnamed entities may have no "no name" anchor. Use the component
  // types of verified constructions and validate the entire string table and slot allocation.
  function namesFromFacilities(ents: EntityTable, linked?: [ConstructionRecord, number][]): NamesLookup | null {
    if (!linked) return null;
    const types = new Set<number>();
    for (const [c, e] of linked) {
      if (!c.fac) continue;
      for (const type of ents.types(e)) if (type !== 0) types.add(type);
    }
    const counts = typeCounts(ents);
    for (const type of types) {
      const live = counts.get(type);
      if (live === undefined) continue;
      for (const p of hits(type & 255)) {
        if (U(p) !== type) continue;
        const free = U(p + 4), n = live + free, header = p + 8 + 4 * free;
        if (header + 4 + 4 * n > size || U(header) !== n) continue;
        const unused = new Set<number>();
        for (let j = 0; j < free; j++) {
          const slot = U(p + 8 + 4 * j);
          if (slot >= n || unused.has(slot)) break;
          unused.add(slot);
        }
        if (unused.size !== free) continue;
        const all: string[] = [];
        let pos = header + 4;
        for (let i = 0; i < n && pos + 4 <= size; i++) {
          const length = U(pos);
          if (length > size - pos - 4) break;
          const name = unused.has(i) ? '' : text(pos, 65536, true)?.[0];
          if (name == null) break;
          all.push(name); pos += 4 + length;
        }
        if (all.length !== n || !all.some(Boolean)) continue;
        const slots = new Set(unused);
        for (let e = 0; e < ents.n; e++) {
          const raw = ents.get(e, type);
          if (raw === undefined || !ents.live(e)) continue;
          const slot = raw & SLOT;
          if (slot >= n || slots.has(slot)) break;
          slots.add(slot);
        }
        if (slots.size === n) {
          return {
            type,
            of(e: number): string | null {
              const slot = ents.get(e, type);
              return slot === undefined ? null : all[slot & SLOT];
            },
          };
        }
      }
    }
    return null;
  }

  // Component 0 is a packed array of world-space min/max XYZ boxes. Its first
  // row spans the terrain. Town boxes in the supported layouts span 180 m on each axis.
  function townBoxes(ents: EntityTable, names: NamesLookup, selected?: Set<number>): Map<number, [number, number]> | null {
    const { left, top, w, h } = resolvedTerrain, bottom = top - 8 * h, right = left + 8 * w;
    tmp.setFloat32(0, left, true);
    const high = tmp.getUint8(3), live = typeCounts(ents).get(0);
    if (!live) return null;
    for (const last of boxHeader === undefined ? hits(high) : [boxHeader]) {
      const start = last - 3;
      if (start < 12 || F(start) !== left || F(start + 4) !== bottom || F(start + 12) !== right || F(start + 16) !== top) continue;
      const count = U(start - 4), free = count - live, head = start - 12 - 4 * free;
      if (free < 0 || head < 0 || start + 24 * count > size || U(head) !== 0 || U(head + 4) !== free) continue;
      boxHeader = last;
      const centers = new Map<number, [number, number]>();
      for (let e = 0; e < ents.n; e++) {
        if ((selected && !selected.has(e)) || !ents.live(e) || ents.get(e, names.type) === undefined || ents.get(e, 10) === undefined) continue;
        const slot = ents.get(e, 0);
        if (slot === undefined || (slot & SLOT) >= count) continue;
        const p = start + 24 * (slot & SLOT), x = F(p), y = F(p + 4), z = F(p + 8);
        const maxX = F(p + 12), maxY = F(p + 16), maxZ = F(p + 20);
        if (![maxX - x, maxY - y, maxZ - z].every(span => selected ? Number.isFinite(span) && span >= 0 : Math.abs(span - 180) < .02)) continue;
        const cx = (x + maxX) / 2, cy = (y + maxY) / 2;
        if (cx >= left && cx <= right && cy >= bottom && cy <= top) centers.set(e, [cx, cy]);
      }
      return centers;
    }
    return null;
  }

  // ---- towns: retain parcel-centre positions where available, or use the entity's own world bounds.
  function readBuilding(p:number, countOffset:number, n:number, out: BuildingRecord[]): void {
      const a = U(p), b = U(p + 4);
      if (a === 0 || (b !== a && b !== FREE)) return;
      const q = p + countOffset + 4 + 4 * n;
      if (q + 20 > size) return;
      const parcels: number[] = [];
      for (let j = 0; j < n; j++) { const v = U(p + countOffset + 4 + 4 * j); if (!v) return; parcels.push(v); }
      const depth = U(q), height = F(q + 4), town = U(q + 8);
      if (depth >= 1 && depth <= 4 && height > 2 && height < 120 && town) out.push([town, parcels, a]);
  }
  function readParcels(): ParcelChain | null {
    for (const pos of hits(4)) {
      if (U(pos) !== 4 || U(pos + 4) !== 4 || pos < 13) continue;
      const r = parcelChain(pos - 13);
      if (r) return r;
    }
    return null;
  }
  function parcelChain(s: number): ParcelChain | null {
    const n = U(s);
    if (n < 1 || n > 2000000) return null;
    const cx: number[] = [], cy: number[] = [];
    let p = s + 4;
    for (let i = 0; i < n; i++) {
      if (p + 17 > size) return null;
      const edgeId = U(p), left = B(p + 4), curve = F(p + 5), nf = U(p + 9);
      if (edgeId >= 1 << 24 || left > 1 || !(curve >= 0 && curve <= 1.0001) || nf > 8) return null;
      p += 13;
      cx[i] = NaN; cy[i] = NaN;
      for (let f = 0; f < nf; f++) {
        if (U(p) !== 4 || U(p + 52) >= 8) return null;
        let sx = 0, sy = 0;
        for (let k = 0; k < 12; k++) { const v = F(p + 4 + 4 * k); if (!Number.isFinite(v) || Math.abs(v) >= 40000) return null; }
        for (let k = 0; k < 4; k++) { sx += F(p + 4 + 12 * k); sy += F(p + 8 + 12 * k); }
        if (f === 0) { cx[i] = sx / 4; cy[i] = sy / 4; }
        p += 56;
      }
      p += 4;
    }
    return { n, cx, cy };
  }
  // Resident component 48: free slots, u64 row count, then 120-byte rows.
  // The first vector lists the person's home, workplace and shopping destination.
  function townPopulations(counts: Map<number, number>, buildings: BuildingRecord[]): Map<number, number> | null {
    const type = 48, rowSize = 120, live = counts.get(type);
    if (!live) return null;
    for (const p of positions ? positions(type) : hits(type)) {
      if (U(p) !== type) continue;
      const free = U(p + 4), n = live + free, header = p + 8 + 4 * free;
      const start = header + 8;
      if (start + n * rowSize > size || U(header) !== n || U(header + 4) !== 0) continue;
      const unused = new Set<number>();
      for (let i = 0; i < free; i++) {
        const slot = U(p + 8 + 4 * i);
        if (slot < n) unused.add(slot);
      }
      if (unused.size !== free) continue;
      const homeToTown = new Map(buildings.map(([town, , home]): [number, number] => [home, town]));
      const residents = new Map<number, number>();
      for (let slot = 0; slot < n; slot++) {
        if (unused.has(slot)) continue;
        const r = start + rowSize * slot;
        if (U(r) !== 3 || U(r + 16) !== 3 || U(r + 32) !== 3) return null;
        const town = homeToTown.get(U(r + 4));
        if (town !== undefined) residents.set(town, (residents.get(town) || 0) + 1);
      }
      return residents.size ? residents : null;
    }
    return null;
  }
  function towns(ents: EntityTable, names: NamesLookup, blds: BuildingRecord[]): CityRecord[] | null {
    const owners = new Set<number>();
    for (const [t] of blds) if (t < ents.n && ents.live(t) && ents.get(t, names.type) !== undefined) owners.add(t);
    let boxes: Map<number, [number, number]> | null | undefined = version === 568 || !owners.size ? townBoxes(ents, names) : undefined;
    if (!owners.size) {
      if (!boxes) return null;
      if (!boxes.size) return [];
      // Independent of buildings: town entities have a town component before the
      // name, world box and spatial-index components. Some saves add more components.
      for (const e of boxes.keys()) {
        const [, name, bounds, index] = ents.types(e);
        if (name === names.type && bounds === 0 && index === 10) owners.add(e);
      }
      if (!owners.size) return null;
    }
    let shared: Set<number> | null = null;
    for (const t of owners) {
      const ty = new Set(ents.types(t));
      if (!shared) shared = ty;
      else shared = new Set([...shared].filter((x: number) => ty.has(x)));
    }
    if (!shared) return null;
    shared.delete(names.type);
    if (!shared.size) return null;
    const counts = typeCounts(ents);
    const townType = [...shared].sort((a, b) => ((counts.get(a) ?? 0) - (counts.get(b) ?? 0)) || a - b)[0];
    const kinds = new Map<number, number>();
    for (const [, ps] of blds.slice(0, 500)) {
      for (const p of ps) {
        if (p < ents.n && ents.live(p)) {
          const ty = ents.types(p);
          if (ty.length === 1) kinds.set(ty[0], (kinds.get(ty[0]) || 0) + 1);
        }
      }
    }
    let parcelType: number | null = null, most = 0;
    for (const [k, c] of kinds) if (c > most) { most = c; parcelType = k; }
    progress('正在读取地块', 0.86);
    const parcels = version === 568 && boxes && [...owners].every(id => boxes!.has(id)) ? null : readParcels();
    const population = townPopulations(counts, blds);
    const byTown = new Map<number, number[][]>();
    for (const [t, ps] of blds) {
      let list = byTown.get(t);
      if (!list) { list = []; byTown.set(t, list); }
      list.push(ps);
    }
    const out: CityRecord[] = [];
    for (let tid = 0; tid < ents.n; tid++) {
      if (!ents.live(tid) || ents.get(tid, townType) === undefined) continue;
      const list = byTown.get(tid) || [];
      let sx = 0, sy = 0, np = 0;
      for (const ps of list) {
        for (const p of ps) {
          const slot = parcelType !== null && ents.live(p) ? ents.get(p, parcelType) : undefined;
          if (!parcels || slot === undefined || (slot & SLOT) >= parcels.n) continue;
          const x = parcels.cx[slot & SLOT], y = parcels.cy[slot & SLOT];
          if (Number.isNaN(x)) continue;
          sx += x; sy += y; np++;
        }
      }
      const name = names.of(tid);
      if (!np) {
        if (boxes === undefined) boxes = townBoxes(ents, names);
        const center = boxes?.get(tid);
        if (!center) { if (name) warnings.push('未能确定城市“' + name + '”的位置，已跳过标注'); continue; }
        [sx, sy] = center; np = 1;
      }
      const city: CityRecord = {
        name: name || '',
        x: Math.round(sx / np * 10) / 10,
        y: Math.round(sy / np * 10) / 10,
        buildings: list.length,
      };
      if (population) city.population = population.get(tid) || 0;
      out.push(city);
    }
    return out;
  }

  // ---- construction names: the construction table's row i is the i-th placed .con record after its count
  function constructionEntities(ents: EntityTable): { placed: [ConstructionRecord, number][]; type: number } | undefined {
    const counts = typeCounts(ents);
    for (let i = 0; i < cons.length; i++) {
      const row = cons[i].row, n = U(row - 4);
      if (!n || n > cons.length - i) continue;
      // type, two words, free-slot count and indices, u64 allocated row count.
      // A freed row still occupies its original position in the construction table.
      for (const [type, live] of counts) {
        if (live > n) continue;
        const free = n - live, header = row - 20 - free * 4;
        if (header < 0 || U(header) !== type || U(header + 12) !== free) continue;
        const seen = new Set<number>();
        for (let j = 0; j < free; j++) {
          const slot = U(header + 16 + j * 4);
          if (slot < n) seen.add(slot);
        }
        if (seen.size !== free) continue;
        const placed: [ConstructionRecord, number][] = [];
        for (let e = 0; e < ents.n; e++) {
          if (!ents.live(e)) continue;
          const raw = ents.get(e, type);
          if (raw === undefined) continue;
          const slot = raw & SLOT;
          if (slot >= n || seen.has(slot)) break;
          seen.add(slot);
          placed.push([cons[i + slot], e]);
        }
        if (placed.length !== live) continue;
        return { placed, type };
      }
    }
    return undefined;
  }
}

function julianDate(day: number): string {
  const d = new Date(Date.UTC(1900, 0, 1) + (day - 2415021) * 86400000);
  return d.toISOString().slice(0, 10);
}
