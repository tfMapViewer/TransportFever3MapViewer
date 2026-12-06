import { localResourcePath } from '../shared/resource-id.ts';
import type { PlotRing, RouteDocument, TownBlock } from '../shared/types.ts';
import type { MapPoint } from './map-view.ts';

export type PlaceStationMode = 'rail' | 'road' | 'water' | 'air' | 'stop';
export type PlaceTab = 'city' | 'industry' | 'extra';
export type IndustryServiceKind = 'direct' | 'transfer';
export type ReachEvidence = 'catchment' | 'nearby';

export interface PlaceStationEntry {
  index: number;
  point: MapPoint;
  mode: PlaceStationMode;
  lines: number;
  /** Urban service city attribution (within townBlocks/hub threshold). Used for city.stations, "Served", and standaloneStations. */
  townIndex: number | null;
  /**
   * Geometric administrative city inference: equals townIndex when urban, otherwise nearest city center.
   * Distinct from urban service (townIndex) and not guaranteed identical to the engine's runtime townId.
   */
  inferredTownIndex: number | null;
  directIndustryIndices: number[];
  directIndustryEvidence: Partial<Record<number, ReachEvidence>>;
  transferIndustryIndices: number[];
  /** Warehouses whose plot intersects one of this station's saved catchment circles. */
  warehouseIndices: number[];
  /** Legacy geometry-only nearby warehouse candidates when saved catchment circles are absent. */
  nearbyWarehouseIndices: number[];
}

export interface PlaceIndustryStationLink {
  station: PlaceStationEntry;
  relation: IndustryServiceKind;
  evidence?: ReachEvidence;
  viaWarehouseIndex?: number;
  viaWarehouseName?: string;
  viaShuttle?: boolean;
}

export interface PlaceCityEntry {
  index: number;
  point: MapPoint;
  stations: PlaceStationEntry[];
}

export interface PlaceIndustryEntry {
  index: number;
  point: MapPoint;
  typeLabel: string;
  directStations: PlaceIndustryStationLink[];
  transferStations: PlaceIndustryStationLink[];
  /** Combined direct + transfer stations for quick counts & search. */
  stations: PlaceStationEntry[];
}

export interface PlaceWarehouseEntry {
  index: number;
  point: MapPoint;
  /** Stations whose saved catchment circles intersect this warehouse. */
  directStations: PlaceStationEntry[];
  /** Legacy geometry-only nearby station candidates when catchment data is absent. */
  nearbyStations: PlaceStationEntry[];
  /** Combined direct + nearby stations for directory counts and line discovery. */
  stations: PlaceStationEntry[];
}

export interface PlaceOtherEntry {
  index: number;
  point: MapPoint;
  kind: 'landmark' | 'warehouse' | 'depot' | 'other';
  connectedStations?: number;
}

export interface PlaceDirectory {
  cities: PlaceCityEntry[];
  industries: PlaceIndustryEntry[];
  standaloneStations: PlaceStationEntry[];
  warehouses: PlaceWarehouseEntry[];
  others: PlaceOtherEntry[];
}

export interface BuildPlaceDirectoryOptions {
  townBlocks?: TownBlock[];
  routes?: RouteDocument;
  lineCount?: (point: MapPoint) => number;
  locale?: string;
}

const CITY_BLOCK_RADIUS = 320;
const CITY_HUB_BLOCK_RADIUS = 500;
const CITY_OUTLYING_HUB_BLOCK_RADIUS = 1350;
const CITY_FALLBACK_CENTER_RADIUS = 900;
const CITY_FALLBACK_HUB_CENTER_RADIUS = 1300;

const INDUSTRY_NEARBY_PLOT_RADIUS = 190;
const INDUSTRY_NEARBY_CENTER_RADIUS = 280;
const WAREHOUSE_NEARBY_PLOT_RADIUS = 165;
const WAREHOUSE_NEARBY_CENTER_RADIUS = 200;
const CATCHMENT_CENTER_TOLERANCE = 35;
const TRANSFER_SHUTTLE_STOP_DIST = 650;
const TRANSFER_MAX_INDUSTRY_DIST = 1000;

const MODE_ORDER: Record<PlaceStationMode, number> = {
  rail: 0,
  water: 1,
  air: 2,
  road: 3,
  stop: 4,
};

export function stationModeOf(path?: string, roadsideStop?: boolean): PlaceStationMode {
  if (roadsideStop) return 'stop';
  const local = localResourcePath(path || '');
  if (local.startsWith('stations/rail/')) return 'rail';
  if (local.startsWith('stations/water/')) return 'water';
  if (local.startsWith('stations/air/')) return 'air';
  return 'road';
}

export function placeDisplayName(point: MapPoint): string {
  const base = point.name || point.typeName || '';
  return point.missionName && point.missionName !== base
    ? (base ? `${base} · ${point.missionName}` : point.missionName)
    : base;
}

function pointToSegmentDist(px: number, py: number, ax: number, ay: number, bx: number, by: number): number {
  const dx = bx - ax;
  const dy = by - ay;
  const len2 = dx * dx + dy * dy;
  if (len2 === 0) return Math.hypot(px - ax, py - ay);
  const t = Math.max(0, Math.min(1, ((px - ax) * dx + (py - ay) * dy) / len2));
  return Math.hypot(px - (ax + t * dx), py - (ay + t * dy));
}

function pointInRing(px: number, py: number, ring: PlotRing): boolean {
  let inside = false;
  const n = (ring.length - 1) >> 1;
  if (n < 3) return false;
  for (let i = 0, j = n - 1; i < n; j = i++) {
    const xi = ring[1 + i * 2], yi = ring[2 + i * 2];
    const xj = ring[1 + j * 2], yj = ring[2 + j * 2];
    const intersect = ((yi > py) !== (yj > py)) && (px < ((xj - xi) * (py - yi)) / (yj - yi) + xi);
    if (intersect) inside = !inside;
  }
  return inside;
}

function distanceToFacility(px: number, py: number, target: MapPoint): { dist: number; usedPlots: boolean } {
  const centerDist = Math.hypot(px - target.x, py - target.y);
  const plots = target.plots;
  if (!plots || !plots.length) return { dist: centerDist, usedPlots: false };
  let best = Infinity;
  let anyPlot = false;
  for (const ring of plots) {
    const n = (ring.length - 1) >> 1;
    if (n < 2) continue;
    anyPlot = true;
    if (ring[0] && pointInRing(px, py, ring)) return { dist: 0, usedPlots: true };
    for (let i = 0; i < n; i++) {
      const j = (i + 1) % n;
      const d = pointToSegmentDist(
        px,
        py,
        ring[1 + i * 2],
        ring[2 + i * 2],
        ring[1 + j * 2],
        ring[2 + j * 2],
      );
      if (d < best) best = d;
    }
  }
  return anyPlot ? { dist: best, usedPlots: true } : { dist: centerDist, usedPlots: false };
}

interface CitySpatial {
  city: PlaceCityEntry;
  blocks: [number, number][];
  minX: number;
  minY: number;
  maxX: number;
  maxY: number;
}

function minDistToCityBlocks(px: number, py: number, cs: CitySpatial): number {
  if (!cs.blocks.length) return Infinity;
  // Quick AABB lower bound check not needed unless comparing against an already smaller best,
  // caller can pass current best or check directly.
  let best = Infinity;
  for (let i = 0; i < cs.blocks.length; i++) {
    const dx = px - cs.blocks[i][0];
    const dy = py - cs.blocks[i][1];
    const d2 = dx * dx + dy * dy;
    if (d2 < best) best = d2;
  }
  return Math.sqrt(best);
}

function aabbLowerBound(px: number, py: number, cs: CitySpatial): number {
  const dx = px < cs.minX ? cs.minX - px : px > cs.maxX ? px - cs.maxX : 0;
  const dy = py < cs.minY ? cs.minY - py : py > cs.maxY ? py - cs.maxY : 0;
  return Math.hypot(dx, dy);
}

function nameStartsWithCity(stationName: string, cityName: string): boolean {
  const s = stationName.trim().toLowerCase();
  const c = cityName.trim().toLowerCase();
  if (!c || !s.startsWith(c)) return false;
  if (s.length === c.length) return true;
  const next = s[c.length];
  return next === ' ' || next === '-' || next === '·' || /[\u4e00-\u9fff]/.test(c);
}

export function buildPlaceDirectory(
  points: MapPoint[],
  options: BuildPlaceDirectoryOptions = {},
): PlaceDirectory {
  const coll = new Intl.Collator(options.locale || 'zh-CN');
  const lineCount = options.lineCount || (() => 0);
  const townBlocks = options.townBlocks || [];
  const routes = options.routes;

  const citiesByIndex = new Map<number, PlaceCityEntry>();
  const industriesByIndex = new Map<number, PlaceIndustryEntry>();
  const warehousesByIndex = new Map<number, PlaceWarehouseEntry>();
  const stationEntries: PlaceStationEntry[] = [];
  const stationByIndex = new Map<number, PlaceStationEntry>();
  const stationByEntityId = new Map<number, PlaceStationEntry>();
  const others: PlaceOtherEntry[] = [];

  for (let i = 0; i < points.length; i++) {
    const p = points[i];
    if (p.city) {
      citiesByIndex.set(i, { index: i, point: p, stations: [] });
    } else if (p.industry) {
      industriesByIndex.set(i, {
        index: i,
        point: p,
        typeLabel: p.typeName || p.resourceId || p.industry,
        directStations: [],
        transferStations: [],
        stations: [],
      });
    } else if (p.station) {
      const entry: PlaceStationEntry = {
        index: i,
        point: p,
        mode: stationModeOf(p.path, p.roadsideStop),
        lines: Math.max(0, lineCount(p)),
        townIndex: null,
        inferredTownIndex: null,
        directIndustryIndices: [],
        directIndustryEvidence: {},
        transferIndustryIndices: [],
        warehouseIndices: [],
        nearbyWarehouseIndices: [],
      };
      stationEntries.push(entry);
      stationByIndex.set(i, entry);
      if (p.entityId !== undefined) stationByEntityId.set(p.entityId, entry);
    } else {
      const local = localResourcePath(p.path || '');
      const kind = p.landmark
        ? 'landmark'
        : (p.warehouse || local.startsWith('warehouses/'))
          ? 'warehouse'
          : local.startsWith('depots/')
            ? 'depot'
            : 'other';
      if (kind === 'warehouse') {
        warehousesByIndex.set(i, { index: i, point: p, directStations: [], nearbyStations: [], stations: [] });
      }
      others.push({ index: i, point: p, kind });
    }
  }

  const cityList = [...citiesByIndex.values()];
  const industryList = [...industriesByIndex.values()];
  const warehouseList = [...warehousesByIndex.values()];

  // 1. Group townBlocks to their nearest city center so we have per-city urban footprints.
  const citySpatials: CitySpatial[] = cityList.map(city => ({
    city,
    blocks: [],
    minX: Infinity,
    minY: Infinity,
    maxX: -Infinity,
    maxY: -Infinity,
  }));
  if (citySpatials.length && townBlocks.length) {
    for (let b = 0; b < townBlocks.length; b++) {
      const bx = townBlocks[b][0];
      const by = townBlocks[b][1];
      let best: CitySpatial = citySpatials[0];
      let bestD2 = Infinity;
      for (let c = 0; c < citySpatials.length; c++) {
        const cs = citySpatials[c];
        const dx = bx - cs.city.point.x;
        const dy = by - cs.city.point.y;
        const d2 = dx * dx + dy * dy;
        if (d2 < bestD2) {
          bestD2 = d2;
          best = cs;
        }
      }
      best.blocks.push([bx, by]);
      if (bx < best.minX) best.minX = bx;
      if (by < best.minY) best.minY = by;
      if (bx > best.maxX) best.maxX = bx;
      if (by > best.maxY) best.maxY = by;
    }
  }
  const hasTownBlocks = citySpatials.some(cs => cs.blocks.length > 0);

  // 2. Station -> industry and station -> warehouse spatial matching.
  //    Saved catchment circles test plot edges when plots exist and center distance against
  //    the exact radius when plots are absent. Outer-ring center candidates (<= r + 35m)
  //    without plots stay conservative as 'nearby' rather than 'catchment'; legacy maps
  //    without saved catchments fall back to conservative 'nearby' candidates only.
  //    Note: cargo capability + catchment intersection is still geometric inference (not a
  //    direct engine stockList link), but verified passenger-only stations (acceptsCargo === false)
  //    never accept cargo stockLists and are excluded; unknown/legacy (undefined) stays allowed.
  const canHandleCargo = (p: MapPoint): boolean => p.acceptsCargo !== false;
  const stationReachesTarget = (
    p: MapPoint,
    target: MapPoint,
    plotFallbackLimit: number,
    centerFallbackLimit: number,
  ): ReachEvidence | null => {
    if (p.catchment?.length) {
      let hasNearbyCandidate = false;
      for (const [cx, cy, cr] of p.catchment) {
        const { dist, usedPlots } = distanceToFacility(cx, cy, target);
        if (dist <= cr) return 'catchment';
        if (!usedPlots && dist <= cr + CATCHMENT_CENTER_TOLERANCE) hasNearbyCandidate = true;
      }
      return hasNearbyCandidate ? 'nearby' : null;
    }
    const { dist, usedPlots } = distanceToFacility(p.x, p.y, target);
    return dist <= (usedPlots ? plotFallbackLimit : centerFallbackLimit) ? 'nearby' : null;
  };

  for (const s of stationEntries) {
    const p = s.point;
    if (!canHandleCargo(p)) continue;
    for (const ind of industryList) {
      const evidence = stationReachesTarget(p, ind.point, INDUSTRY_NEARBY_PLOT_RADIUS, INDUSTRY_NEARBY_CENTER_RADIUS);
      if (evidence) {
        s.directIndustryIndices.push(ind.index);
        s.directIndustryEvidence[ind.index] = evidence;
        ind.directStations.push({ station: s, relation: 'direct', evidence });
      }
    }
    for (const wh of warehouseList) {
      const pos = wh.point.warehouseSite || wh.point;
      const whTarget: MapPoint = { ...wh.point, x: pos.x, y: pos.y };
      const evidence = stationReachesTarget(p, whTarget, WAREHOUSE_NEARBY_PLOT_RADIUS, WAREHOUSE_NEARBY_CENTER_RADIUS);
      if (evidence === 'catchment') {
        s.warehouseIndices.push(wh.index);
        wh.directStations.push(s);
        wh.stations.push(s);
      } else if (evidence === 'nearby') {
        s.nearbyWarehouseIndices.push(wh.index);
        wh.nearbyStations.push(s);
        wh.stations.push(s);
      }
    }
  }

  // 3. Build local shuttle adjacency from routes (matched by entityId first, then spatial <= 120m; NEVER by name).
  const shuttleNeighbors = new Map<number, Set<number>>();
  const addShuttleEdge = (a: number, b: number): void => {
    if (a === b) return;
    let sa = shuttleNeighbors.get(a);
    if (!sa) { sa = new Set(); shuttleNeighbors.set(a, sa); }
    sa.add(b);
    let sb = shuttleNeighbors.get(b);
    if (!sb) { sb = new Set(); shuttleNeighbors.set(b, sb); }
    sb.add(a);
  };

  if (routes?.lines?.length && stationEntries.length) {
    const resolveStopStation = (stop: { id?: number; name?: string; x?: number; y?: number; platform?: [number, number] }): PlaceStationEntry | null => {
      if (stop.id !== undefined) {
        const byId = stationByEntityId.get(stop.id);
        if (byId) return byId;
      }
      const pos: [number, number] | undefined = stop.x != null && stop.y != null
        ? [stop.x, stop.y]
        : stop.platform;
      if (pos) {
        const stopName = stop.name?.trim() || '';
        let best: PlaceStationEntry | null = null;
        let bestD = 120;
        for (const s of stationEntries) {
          const stName = s.point.name?.trim() || '';
          if (stopName && stName && stopName !== stName) continue;
          const d = Math.hypot(s.point.x - pos[0], s.point.y - pos[1]);
          if (d <= bestD) { bestD = d; best = s; }
        }
        return best;
      }
      return null;
    };

    for (const line of routes.lines) {
      const resolved: PlaceStationEntry[] = [];
      for (const stop of line.stops || []) {
        const st = resolveStopStation(stop);
        if (st && !resolved.includes(st)) resolved.push(st);
      }
      for (let i = 0; i < resolved.length; i++) {
        for (let j = i + 1; j < resolved.length; j++) {
          const a = resolved[i], b = resolved[j];
          if (!canHandleCargo(a.point) || !canHandleCargo(b.point)) continue;
          if (Math.hypot(a.point.x - b.point.x, a.point.y - b.point.y) <= TRANSFER_SHUTTLE_STOP_DIST) {
            addShuttleEdge(a.index, b.index);
          }
        }
      }
    }
  }

  // 4. Transfer propagation per industry:
  //    - Shared warehouse with a directly-serving station
  //    - 1-hop local shuttle from a directly-serving station (and then across any warehouse touched by that shuttle station!)
  for (const ind of industryList) {
    const directSet = new Set(ind.directStations.map(l => l.station.index));
    const transferMap = new Map<number, PlaceIndustryStationLink>();

    const recordTransfer = (
      st: PlaceStationEntry,
      viaWarehouseIndex?: number,
      viaWarehouseName?: string,
      viaShuttle?: boolean,
    ): void => {
      if (!canHandleCargo(st.point) || directSet.has(st.index)) return;
      const dist = Math.hypot(st.point.x - ind.point.x, st.point.y - ind.point.y);
      if (dist > TRANSFER_MAX_INDUSTRY_DIST) return;
      const existing = transferMap.get(st.index);
      if (existing) {
        if (existing.viaWarehouseIndex === undefined && viaWarehouseIndex !== undefined) {
          existing.viaWarehouseIndex = viaWarehouseIndex;
        }
        if (!existing.viaWarehouseName && viaWarehouseName) existing.viaWarehouseName = viaWarehouseName;
        if (viaShuttle) existing.viaShuttle = true;
        return;
      }
      const link: PlaceIndustryStationLink = {
        station: st,
        relation: 'transfer',
        viaWarehouseIndex,
        viaWarehouseName,
        viaShuttle,
      };
      transferMap.set(st.index, link);
      st.transferIndustryIndices.push(ind.index);
    };

    // 4a. Direct station -> shared warehouse -> peer stations
    //     Only propagate across catchment-backed warehouse connections (never guessed legacy proximity).
    const reachedWarehouses = new Set<number>();
    for (const { station } of ind.directStations) {
      for (const whIdx of station.warehouseIndices) {
        reachedWarehouses.add(whIdx);
        const wh = warehousesByIndex.get(whIdx)!;
        for (const peer of wh.directStations) {
          recordTransfer(peer, wh.index, placeDisplayName(wh.point) || undefined, false);
        }
      }
    }

    // 4b. Direct station -> local shuttle neighbor (real saved route!) -> and across any catchment-backed warehouse it touches
    for (const { station } of ind.directStations) {
      const neighbors = shuttleNeighbors.get(station.index);
      if (!neighbors) continue;
      for (const nIdx of neighbors) {
        if (directSet.has(nIdx)) continue;
        const neighbor = stationByIndex.get(nIdx);
        if (!neighbor) continue;
        const firstWh = neighbor.warehouseIndices.length ? warehousesByIndex.get(neighbor.warehouseIndices[0]) : undefined;
        recordTransfer(neighbor, firstWh?.index, firstWh ? (placeDisplayName(firstWh.point) || undefined) : undefined, true);
        for (const whIdx of neighbor.warehouseIndices) {
          if (reachedWarehouses.has(whIdx)) continue;
          const wh = warehousesByIndex.get(whIdx)!;
          for (const peer of wh.directStations) {
            recordTransfer(peer, wh.index, placeDisplayName(wh.point) || undefined, true);
          }
        }
      }
    }

    // 4c. Warehouse directly adjacent to industry (<= 260m plot/center) -> only catchment-backed stations using that warehouse
    for (const wh of warehouseList) {
      if (!wh.directStations.length) continue;
      const pos = wh.point.warehouseSite || wh.point;
      const { dist, usedPlots } = distanceToFacility(pos.x, pos.y, ind.point);
      if (dist <= (usedPlots ? 260 : 320)) {
        for (const st of wh.directStations) {
          recordTransfer(st, wh.index, placeDisplayName(wh.point) || undefined, false);
        }
      }
    }

    ind.transferStations = [...transferMap.values()];
  }

  // 5. Station -> City attribution (city urban service and industry service may coexist).
  //    townIndex records urban service only (keeps standaloneStations intact and prevents rural
  //    stations from being counted as urban "Served"); inferredTownIndex records nearest city
  //    center separately when townIndex is null.
  for (const s of stationEntries) {
    if (!citySpatials.length) continue;
    const p = s.point;
    const isHubMode = s.mode === 'air' || s.mode === 'water';

    let nearestCenterCity: PlaceCityEntry | null = null;
    let nearestCenterDist = Infinity;
    for (const cs of citySpatials) {
      const d = Math.hypot(p.x - cs.city.point.x, p.y - cs.city.point.y);
      if (d < nearestCenterDist) { nearestCenterDist = d; nearestCenterCity = cs.city; }
    }

    let bestCity: PlaceCityEntry | null = null;
    if (hasTownBlocks) {
      let bestBlockDist = Infinity;
      let bestBlockCity: PlaceCityEntry | null = null;
      for (const cs of citySpatials) {
        if (!cs.blocks.length) continue;
        if (aabbLowerBound(p.x, p.y, cs) >= bestBlockDist) continue;
        const d = minDistToCityBlocks(p.x, p.y, cs);
        if (d < bestBlockDist) {
          bestBlockDist = d;
          bestBlockCity = cs.city;
        }
      }
      const primaryLimit = isHubMode ? CITY_HUB_BLOCK_RADIUS : CITY_BLOCK_RADIUS;
      if (bestBlockCity && bestBlockDist <= primaryLimit) {
        bestCity = bestBlockCity;
      } else if (isHubMode && bestBlockCity && bestBlockDist <= CITY_OUTLYING_HUB_BLOCK_RADIUS && !s.directIndustryIndices.length) {
        // Outlying port / airport serving a city (e.g. coastal harbor or suburban airport);
        // keep outlying industry ports (> 500m from urban blocks) from being misattributed to a neighboring city.
        bestCity = bestBlockCity;
      } else if (isHubMode && nearestCenterCity && nearestCenterDist <= 2400 && nameStartsWithCity(p.name, nearestCenterCity.point.name)) {
        // Very outlying coastal port/airport whose name explicitly starts with the nearest city name.
        bestCity = nearestCenterCity;
      }
    } else {
      const limit = isHubMode ? CITY_FALLBACK_HUB_CENTER_RADIUS : CITY_FALLBACK_CENTER_RADIUS;
      if (nearestCenterCity && nearestCenterDist <= limit) {
        bestCity = nearestCenterCity;
      }
    }

    if (bestCity) {
      s.townIndex = bestCity.index;
      s.inferredTownIndex = bestCity.index;
      bestCity.stations.push(s);
    } else if (nearestCenterCity) {
      s.inferredTownIndex = nearestCenterCity.index;
    }
  }

  // 6. Standalone hubs = stations belonging to no city and serving no industry (direct or transfer).
  const standaloneStations = stationEntries.filter(
    s => s.townIndex === null && !s.directIndustryIndices.length && !s.transferIndustryIndices.length,
  );

  const sortStations = (list: PlaceStationEntry[]): void => {
    list.sort((a, b) => (
      MODE_ORDER[a.mode] - MODE_ORDER[b.mode]
      || b.lines - a.lines
      || coll.compare(a.point.name, b.point.name)
    ));
  };
  const sortLinks = (list: PlaceIndustryStationLink[]): void => {
    list.sort((a, b) => (
      MODE_ORDER[a.station.mode] - MODE_ORDER[b.station.mode]
      || b.station.lines - a.station.lines
      || coll.compare(a.station.point.name, b.station.point.name)
    ));
  };

  for (const city of cityList) sortStations(city.stations);
  for (const ind of industryList) {
    sortLinks(ind.directStations);
    sortLinks(ind.transferStations);
    ind.stations = [
      ...ind.directStations.map(l => l.station),
      ...ind.transferStations.map(l => l.station),
    ];
  }
  for (const wh of warehouseList) {
    sortStations(wh.directStations);
    sortStations(wh.nearbyStations);
    wh.stations = [...wh.directStations, ...wh.nearbyStations];
  }
  sortStations(standaloneStations);

  // Connected cities first (by buildings desc), then unconnected cities (by buildings desc).
  cityList.sort((a, b) => (
    Number(b.stations.length > 0) - Number(a.stations.length > 0)
    || (b.point.buildings || 0) - (a.point.buildings || 0)
    || coll.compare(a.point.name, b.point.name)
  ));

  // Direct-served industries first, then transfer-only industries, then unserved industries.
  industryList.sort((a, b) => (
    Number(b.directStations.length > 0) - Number(a.directStations.length > 0)
    || Number(b.transferStations.length > 0) - Number(a.transferStations.length > 0)
    || b.stations.length - a.stations.length
    || coll.compare(a.point.name, b.point.name)
  ));

  warehouseList.sort((a, b) => (
    b.stations.length - a.stations.length
    || coll.compare(a.point.name, b.point.name)
  ));

  for (const o of others) {
    if (o.kind === 'warehouse') {
      o.connectedStations = warehousesByIndex.get(o.index)?.stations.length ?? 0;
    }
  }
  const otherOrder: Record<PlaceOtherEntry['kind'], number> = {
    landmark: 0,
    warehouse: 1,
    depot: 2,
    other: 3,
  };
  others.sort((a, b) => (
    otherOrder[a.kind] - otherOrder[b.kind]
    || coll.compare(a.point.name, b.point.name)
  ));

  return {
    cities: cityList,
    industries: industryList,
    standaloneStations,
    warehouses: warehouseList,
    others,
  };
}
