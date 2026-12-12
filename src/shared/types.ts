// Shared data contracts between the save parser (browser worker & Node CLI),
// share payload codec (client & server), local preview snapshots, and map viewer.

export type SupportedSaveVersion = 568 | 585 | 596 | 598 | 599 | 601 | 602 | 603 | 604 | 605;

export interface TerrainBounds {
  w: number;
  h: number;
  left: number;
  top: number;
}

export interface TerrainData extends TerrainBounds {
  pixels: Uint8Array;
  depthDm?: Uint16Array;
  shore4?: Uint8Array;
}

export interface ShoreTile {
  mask: Uint8Array;
  cells: Uint8Array;
}

/**
 * Serialized network edge tuple:
 * [0] kind (1 = rail, 0 = road)
 * [1..8] Bezier endpoints & tangents (x1, y1, x2, y2, tx1, ty1, tx2, ty2) in metres
 * [9] airport surface flag (0 = normal, 1 = runway, 2 = taxiway)
 * [10] optional street/track template resource path
 * [11] optional bridge/tunnel resource ID
 * [12..13] optional structure start/end node IDs
 */
export type NetworkEdge =
  | [
      kind: number,
      x1: number,
      y1: number,
      x2: number,
      y2: number,
      tx1: number,
      ty1: number,
      tx2: number,
      ty2: number,
      surface?: number,
      template?: string,
      structure?: string,
      fromNode?: number,
      toNode?: number,
    ]
  | [
      kind: number,
      x1: number,
      y1: number,
      x2: number,
      y2: number,
      tx1: number,
      ty1: number,
      tx2: number,
      ty2: number,
      surface: number,
      template: string,
      structure: string,
      fromNode: number,
      toNode: number,
    ];

export interface CityRecord {
  name: string;
  x: number;
  y: number;
  buildings: number;
  population?: number;
}

export type FacilitySlot = [slotId: number, moduleName: string];

/** [filled: 0 | 1, x0, y0, x1, y1, ...] */
export type PlotRing = [filled: number, ...coords: number[]];

export type PlotSurfaceId =
  | 'asphalt'
  | 'gravel'
  | 'quay'
  | 'warehouse'
  | 'depot'
  | 'slipway'
  | 'stone'
  | 'soil'
  | 'crop'
  | 'forest';

/** [x, y, radius] in world metres from the game's Station catchment circles. */
export type StationCatchment = [x: number, y: number, radius: number];

/** Roadside bus/tram stop (StationGroup without a .con station building). */
export interface RoadsideStopRecord {
  id: number;
  name: string;
  x: number;
  y: number;
  catchment?: StationCatchment[];
  acceptsCargo?: boolean;
}

export interface FacilityRecord {
  disableStation?: true;
  path: string;
  x: number;
  y: number;
  axes: number[];
  slots: FacilitySlot[];
  name?: string;
  level?: number;
  plots?: PlotRing[];
  plotSurfaces?: Record<number, PlotSurfaceId>;
  catchment?: StationCatchment[];
  acceptsCargo?: boolean;
  entityId?: number;
  baseResource?: true;
}

/** [cx, cy, halfAx, halfAy, halfUx, halfUy] */
export type TownBlock = [
  cx: number,
  cy: number,
  halfAx: number,
  halfAy: number,
  halfUx: number,
  halfUy: number,
];

/** [crossingResourceId, x, y] */
export type CrossingRecord = [resourceId: string, x: number, y: number];

/** [modelIndex, x, y, a, b, c, d, z?] */
export type ModelInstance =
  | [modelIndex: number, x: number, y: number, a: number, b: number, c: number, d: number]
  | [modelIndex: number, x: number, y: number, a: number, b: number, c: number, d: number, z: number];

export interface RouteWaypoint {
  entity?: number;
  edge?: number;
  param?: number;
  x?: number;
  y?: number;
}

export interface RouteStop {
  id: number;
  name: string;
  station?: number;
  terminal?: number;
  x?: number;
  y?: number;
  platform?: [number, number];
  waypoints?: RouteWaypoint[];
}

export interface RouteObservedLeg {
  extent: 'full' | 'partial';
  xy: number[];
  keys?: (number | null)[];
  interpolatedBeforeEdge?: number[];
}

export interface RouteEstimateLeg {
  profile?: 'rail' | 'road' | 'tram' | 'air' | 'helicopter' | 'water';
  gates?: [number, number];
  turnRadiusMeters?: number;
  radiusSource?: 'other-leg' | 'default';
  departureMeters?: number;
  departureSource?: 'other-leg';
  exactAnchors?: boolean;
  method?: string;
  xy: number[];
  keys?: number[];
  anchorGapMeters?: number[];
}

export interface RouteHistoryLeg {
  method: string;
  date: string;
  sourceHash: string;
  xy: number[];
}

export interface RouteLeg {
  from: number;
  to: number;
  observed?: RouteObservedLeg;
  estimate?: RouteEstimateLeg;
  history?: RouteHistoryLeg;
}

export interface RouteLine {
  id: number;
  name: string;
  color: string;
  modes: number;
  stops: RouteStop[];
  legs: RouteLeg[];
}

export interface RouteDocument {
  schemaVersion: 1;
  hash?: string;
  date?: string | null;
  version?: number;
  warnings?: string[];
  lines: RouteLine[];
}

export interface MapGenerationSettings {
  seed?: string;
  climate?: string;
  mapSize?: number;
  mapFormat?: number;
  townDensity?: number;
  industryDensity?: number;
  startYear?: number;
  nameList?: string;
}

export interface PackageMetadata {
  id: string;
  title?: string;
  provider?: string;
}

export interface MapData {
  terrainInference?: import('./terrain-inference.ts').TerrainInference;
  packages?: string[];
  packageDetails?: PackageMetadata[];
  generation?: MapGenerationSettings;
  population?: number;
  sourceSha256?: string;
  sourceName?: string | null;
  version: number;
  date: string | null;
  terrain: TerrainData;
  edges: NetworkEdge[];
  roadNodes?: number[];
  crossings?: CrossingRecord[];
  fac: FacilityRecord[];
  roadsideStops?: RoadsideStopRecord[];
  cities: CityRecord[];
  townBlocks?: TownBlock[];
  models?: string[];
  instances?: ModelInstance[];
  routes?: RouteDocument;
  routingFacts?: import('./network-facts.ts').NetworkFacts;
  routeCacheVersion?: number;
  warnings?: string[];
}

export interface ParsedMap extends MapData {
  sourceSha256: string;
  roadNodes: number[];
  crossings: CrossingRecord[];
  townBlocks: TownBlock[];
  models: string[];
  instances: ModelInstance[];
  warnings: string[];
  rawSize: number;
}

export interface DecodedMap extends MapData {
  sourceName: string | null;
  crossings: CrossingRecord[];
  townBlocks: TownBlock[];
  models: string[];
  instances: ModelInstance[];
  warnings: string[];
}

export interface MapSummary {
  game: number;
  date: string | null;
  sourceSha256?: string;
  widthKm: number;
  heightKm: number;
  cities: number;
  industries: number;
  facilities: number;
  railStations: number;
  airports: number;
  rail: number;
  road: number;
  lines?: number;
  payloadRevision?: string | number;
}

export interface EncodeMapExtra {
  sourceName?: string;
  [key: string]: unknown;
}

export interface MapSnapshot {
  terrainInference?: MapData['terrainInference'];
  features: Blob;
  bounds: TerrainBounds;
  pixels: Blob;
  depthDm?: Blob;
  shore4?: Blob;
}

export interface SaveReader {
  size: number;
  read(offset: number, length: number): Promise<Uint8Array>;
}

export type ParseProgressCallback = (message: string, fraction?: number | null) => void;

export interface ParseOptions {
  maxRawBytes?: number;
}

export interface MapCamera {
  cx: number;
  cy: number;
  z: number;
  angle: number;
}

export interface PublicMapRecord {
  id: string;
  title: string;
  author: string;
  sourceName: string;
  listed: boolean;
  createdAt: number;
  bytes: number;
  stats: MapSummary;
  defaultCamera?: MapCamera;
  up: number;
  down: number;
  score: number;
  myVote: -1 | 0 | 1;
}

export interface PublishedMapRecord extends PublicMapRecord {
  ownerToken: string;
  url: string;
}

export interface LeaderboardResponse {
  total: number;
  maps: PublicMapRecord[];
}

export type WorkerToMainMessage =
  | { type: 'source'; name: string }
  | { type: 'choices'; names: string[] }
  | { type: 'progress'; progress: string; fraction?: number | null }
  | { type: 'terrain'; estimate: NonNullable<MapData['terrainInference']>; needsSweep: boolean }
  | { type: 'result'; terrainPending?: boolean; result: ParsedMap; snapshot?: MapSnapshot; needsSweep?: boolean }
  | { type: 'error'; error: string; needsSweep?: boolean };

export type MainToWorkerMessage =
  | { type: 'parse'; file: File; experiment?: unknown }
  | { type: 'choose'; index: number };
