import { englishSite } from './site-language.ts';
import { resourceKey, labelText } from './resource-names.ts';
import type { ResourceDictionary } from './types.ts';
// The catalogue describes possible parts. Map geometry comes exclusively from
// placed constructions, indexed network/crossing records and model instances.
import { loadShape, sampleEdge } from './assets.ts';
import type {
  AssetCatalog,
  InfrastructureCatalogAsset,
  ParsedShape,
  ProjectedComponentEntry,
} from './assets.ts';
import type { FacilityRecord, MapData, NetworkEdge, PlotRing } from '../shared/types.ts';

export const NEAR_INFRA = .45;
export const ROUTE_PLAN_ZOOM = .6, RAIL_DETAIL_ZOOM = .8;
const key = (x: number, y: number): string => Math.floor(x / 128) + ',' + Math.floor(y / 128);

export interface InfrastructureFilter {
  group?: string;
  year?: string | number;
  era?: string;
  carrier?: string;
  region?: string;
}

export interface WarehouseSite {
  x: number;
  y: number;
  hasPlan: boolean;
}

export type Matrix6 = [number, number, number, number, number, number];

export interface InfraSpot {
  asset: InfrastructureCatalogAsset;
  x: number;
  y: number;
  layer?: string | null;
  detailZoom?: number;
  warehouse?: WarehouseSite;
  radius?: number;
  matrix?: Matrix6;
}

export interface InfraLot extends InfraSpot {
  warehouse: WarehouseSite;
  axes: number[];
}

export interface InfraSpan {
  e: NetworkEdge;
  asset: InfrastructureCatalogAsset;
  layer: string;
  points: Float32Array;
  width: number;
  detailZoom: number;
}

export interface InfraPartItem {
  component: ProjectedComponentEntry;
  owner?: InfraSpot;
  model: string;
  matrix: Matrix6;
  z: number;
}

export interface InfraPartTile {
  bounds: [number, number, number, number];
  items: InfraPartItem[];
}

export interface IndexedInfrastructure {
  markers: InfraSpot[];
  lots: InfraLot[];
  spans: InfraSpan[];
  parts: InfraPartTile[];
  bridgeEdges: NetworkEdge[];
  surfaceEdges: NetworkEdge[];
  warehouses: Map<FacilityRecord, WarehouseSite>;
  shapes: Map<string, ParsedShape | null>;
}

export interface InfraRenderView {
  z: number;
  isEnabled(layer: string): boolean;
  redraw(): void;
  art: { infra: IndexedInfrastructure } | null;
}

const englishLabels: Record<string, string> = {
  "仓库本体": "Warehouse",
  "散货堆场": "Bulk warehouse",
  "平板货仓": "Flatbed warehouse",
  "件货仓": "Goods warehouse",
  "液体罐区": "Liquid warehouse",
  "通用仓": "Universal warehouse",
  "斜拉桥": "Cable-stayed bridge",
  "混凝土桥": "Concrete bridge",
  "钢桥": "Steel bridge",
  "石桥": "Stone bridge",
  "悬索桥": "Suspension bridge",
  "系杆拱桥": "Tied-arch bridge",
  "栈桥（铁路）": "Rail trestle",
  "栈桥（公路）": "Road trestle",
  "早期铁路洞口": "Early rail tunnel portal",
  "早期公路洞口": "Early road tunnel portal",
  "现代铁路洞口": "Modern rail tunnel portal",
  "现代公路洞口": "Modern road tunnel portal",
  "铁路隧道 C（隐藏）": "Rail tunnel C (hidden)",
  "欧洲道口": "European level crossing",
  "俄罗斯道口": "Russian level crossing",
  "美国道口": "US level crossing",
  "早期浮标": "Early buoy",
  "钟形浮标": "Bell buoy",
  "GL 型浮标": "GL buoy",
  "绿色雷达浮标": "Green radar buoy",
  "红色雷达浮标": "Red radar buoy",
  "绿色简式浮标": "Green spar buoy",
  "红色简式浮标": "Red spar buoy"
};

export function infrastructureLabel(asset: InfrastructureCatalogAsset, dictionary?: ResourceDictionary | null): string {
  const official = labelText(dictionary, resourceKey(asset.id));
  if (official) return official;
  const label = asset.label.replace(/ · [ABC] 期建设模板$/, '').replace(/道口 [ABC]$/, '道口');
  return englishSite ? englishLabels[label] || asset.id : label;
}

export function menuAssets(
  assets: Record<string, InfrastructureCatalogAsset>,
  { group, year, region, carrier, era }: InfrastructureFilter,
): InfrastructureCatalogAsset[] {
  const yearNum = year ? Number(year) : 0;
  return Object.values(assets).filter(a => {
    if (a.hidden || (group && a.group !== group)) return false;
    if (a.group === 'warehouse' && !a.initialModule) return false;
    if (era && a.era !== era) return false;
    if (region && a.region && a.region !== region) return false;
    if (carrier && a.carriers.length && !a.carriers.includes(carrier)) return false;
    if (!yearNum || a.group === 'buoy') return true;
    const from = a.yearFrom ?? 0;
    const to = a.yearTo ?? 0;
    return (!(from > 0) || yearNum >= from) && (!(to > 0) || yearNum < to);
  });
}

function coversModule(ring: PlotRing, x: number, y: number): boolean {
  let inside = false;
  for (let i = 1, j = ring.length - 2; i < ring.length; j = i, i += 2) {
    const ax = ring[j], ay = ring[j + 1], bx = ring[i], by = ring[i + 1];
    if ((ay > y) !== (by > y) && x < ax + (bx - ax) * (y - ay) / (by - ay)) inside = !inside;
  }
  return inside;
}

interface TunnelEnd {
  asset: InfrastructureCatalogAsset;
  x: number;
  y: number;
  layer: string;
  width: number;
  detailZoom: number;
}

export function indexInfrastructure(map: MapData, catalog: AssetCatalog): IndexedInfrastructure {
  const assets = catalog.infrastructure || {}, components = catalog.components || {};
  const anchors = new Map<string, InfraSpot[]>(), markers: InfraSpot[] = [], lots: InfraLot[] = [];
  const spans: InfraSpan[] = [], parts = new Map<string, InfraPartTile>(), warehouses = new Map<FacilityRecord, WarehouseSite>();
  const bridgeEdges: NetworkEdge[] = [], surfaceEdges: NetworkEdge[] = [], tunnelEnds = new Map<string, TunnelEnd | null>();

  function anchor(asset: InfrastructureCatalogAsset, x: number, y: number, layer?: string | null, detailZoom = 0): InfraSpot {
    const spot: InfraSpot = { asset, x, y, layer, detailZoom };
    const k = key(x, y);
    let bucket = anchors.get(k);
    if (!bucket) { bucket = []; anchors.set(k, bucket); }
    bucket.push(spot);
    return spot;
  }

  for (const f of map.fac) {
    const base = assets[f.path];
    if (base?.group !== 'warehouse') continue;
    anchor(base, f.x, f.y);
    const site: WarehouseSite = { x: f.x, y: f.y, hasPlan: false };
    warehouses.set(f, site);
    const [a, b, c, d] = f.axes;
    let modules = 0, sumX = 0, sumY = 0;
    for (const [slot, id] of f.slots) {
      const asset = assets[id];
      if (asset?.group !== 'warehouse' || !Number.isSafeInteger(slot) || slot % 10 !== 0) continue;
      const cell = slot / 10, u = 8 * (cell % 250000 - 250), v = 8 * (Math.floor(cell / 250000) - 250);
      const spot = anchor(asset, f.x + a * u + c * v, f.y + b * u + d * v, null, NEAR_INFRA);
      spot.warehouse = site;
      if (!f.plots?.some(ring => coversModule(ring, spot.x, spot.y))) lots.push({ ...spot, warehouse: site, axes: f.axes });
      markers.push(spot);
      sumX += spot.x;
      sumY += spot.y;
      modules++;
    }
    if (modules) {
      site.x = sumX / modules;
      site.y = sumY / modules;
    }
  }
  for (const [id, x, y] of map.crossings || []) {
    if (assets[id]?.group === 'crossing') markers.push(anchor(assets[id], x, y, null, RAIL_DETAIL_ZOOM));
  }
  for (const e of map.edges) {
    const structureId = e[11];
    const asset = structureId ? assets[structureId] : undefined;
    if (!asset || !['bridge', 'tunnel'].includes(asset.group)) { surfaceEdges.push(e); continue; }
    if (asset.group === 'bridge') bridgeEdges.push(e);
    const points = sampleEdge(e), layer = e[0] ? 'rail' : 'road';
    const plan = !e[9] && e[10] ? catalog.routes[e[10]] : undefined;
    const width = plan?.width || (e[0] ? 4 : 8);
    const detailZoom = plan ? ROUTE_PLAN_ZOOM : e[0] ? RAIL_DETAIL_ZOOM : Infinity;
    spans.push({ e, asset, layer, points, width, detailZoom });
    if (asset.group === 'bridge') {
      for (let i = 0; i < points.length; i += 4) anchor(asset, points[i], points[i + 1], layer, detailZoom);
    } else {
      for (let j = 0; j < 2; j++) {
        const x = e[1 + 2 * j] as number, y = e[2 + 2 * j] as number;
        const node = (e[12 + j] as number | undefined) ?? [x, y].join(',');
        const k = layer + ':' + node;
        if (tunnelEnds.has(k)) tunnelEnds.set(k, null);
        else tunnelEnds.set(k, { asset, x, y, layer, width, detailZoom });
      }
    }
  }
  // Underground props are serialized too. Only portal components at true ends belong on the surface map.
  for (const end of tunnelEnds.values()) {
    if (!end) continue;
    const spot = anchor(end.asset, end.x, end.y, end.layer, end.detailZoom);
    spot.radius = Math.max(10, end.width);
  }
  const models = map.models || [];
  for (const [mi, x, y, a, b, c, d, z = 0] of map.instances || []) {
    const model = models[mi], component = components[model];
    if (!component) continue;
    if (component.group === 'tunnel' && !/(?:start|end)portal/.test(model)) continue;
    let owner: InfraSpot | undefined, best = Infinity;
    if (assets[model]?.group === 'buoy') {
      owner = { asset: assets[model], x, y, matrix: [a, b, c, d, x, y] };
      markers.push(owner);
    } else if (!component.placementLayer) {
      for (let iy = -1; iy <= 1; iy++) {
        for (let ix = -1; ix <= 1; ix++) {
          for (const spot of anchors.get(key(x + 128 * ix, y + 128 * iy)) || []) {
            if (spot.asset.group !== component.group || !spot.asset.projectedModels.includes(model)) continue;
            const dist = (x - spot.x) ** 2 + (y - spot.y) ** 2;
            if (spot.radius && dist > spot.radius ** 2) continue;
            if (dist < best) { best = dist; owner = spot; }
          }
        }
      }
    }
    if (!owner && !component.placementLayer) continue;
    if (owner?.warehouse) owner.warehouse.hasPlan = true;
    const [x0, y0, x1, y1] = component.bounds;
    const rx = Math.max(Math.abs(x0), Math.abs(x1)), ry = Math.max(Math.abs(y0), Math.abs(y1));
    const dx = Math.abs(a) * rx + Math.abs(c) * ry, dy = Math.abs(b) * rx + Math.abs(d) * ry;
    if (owner?.matrix) owner.radius = Math.hypot(dx, dy);
    const k = key(x, y);
    let tile = parts.get(k);
    if (!tile) { tile = { bounds: [Infinity, Infinity, -Infinity, -Infinity], items: [] }; parts.set(k, tile); }
    const bounds = tile.bounds;
    bounds[0] = Math.min(bounds[0], x - dx); bounds[1] = Math.min(bounds[1], y - dy);
    bounds[2] = Math.max(bounds[2], x + dx); bounds[3] = Math.max(bounds[3], y + dy);
    tile.items.push({ component, owner, model, matrix: [a, b, c, d, x, y], z });
  }
  for (const tile of parts.values()) tile.items.sort((a, b) => a.z - b.z);
  return { markers, lots, spans, parts: [...parts.values()], bridgeEdges, surfaceEdges, warehouses, shapes: new Map() };
}

export function infrastructureVisible(
  v: Pick<InfraRenderView, 'z' | 'isEnabled'>,
  spot: Pick<InfraSpot, 'detailZoom' | 'warehouse' | 'asset' | 'layer'>,
): boolean {
  if (v.z < (spot.detailZoom ?? 0)) return false;
  if (spot.warehouse && !spot.warehouse.hasPlan) return false;
  if (spot.asset.group === 'crossing') return v.isEnabled('road') && v.isEnabled('rail');
  return !spot.layer || v.isEnabled(spot.layer);
}

function onScreen(view: [number, number, number, number], x: number, y: number, pad = 0): boolean {
  return x + pad >= view[0] && y + pad >= view[1] && x - pad <= view[2] && y - pad <= view[3];
}

function drawMetricPlan(
  ctx: CanvasRenderingContext2D,
  v: InfraRenderView,
  url: string,
  matrix: Matrix6,
  drawPlan: (ctx: CanvasRenderingContext2D, shape: ParsedShape) => void,
): void {
  const art = v.art!.infra;
  if (!art.shapes.has(url)) {
    art.shapes.set(url, null);
    void loadShape(url).then(shape => {
      if (shape && v.art?.infra === art) {
        art.shapes.set(url, shape);
        v.redraw();
      }
    });
  }
  const shape = art.shapes.get(url);
  if (!shape) return;
  ctx.save();
  ctx.transform(...matrix);
  drawPlan(ctx, shape);
  ctx.restore();
}

export function drawInfraParts(
  ctx: CanvasRenderingContext2D,
  v: InfraRenderView,
  view: [number, number, number, number],
  under: boolean,
  drawPlan: (ctx: CanvasRenderingContext2D, shape: ParsedShape) => void,
): void {
  const art = v.art?.infra;
  if (!art) return;
  const showInfra = v.isEnabled('infra');
  if (under) {
    if (!showInfra) return;
    for (const lot of art.lots) {
      if (!lot.warehouse.hasPlan || !onScreen(view, lot.x, lot.y, 40)) continue;
      ctx.save();
      ctx.transform(lot.axes[0], lot.axes[1], lot.axes[2], lot.axes[3], lot.x, lot.y);
      ctx.fillStyle = '#bdb39b';
      ctx.fillRect(-20, -20, 40, 40);
      ctx.restore();
    }
  }
  if (v.z < NEAR_INFRA) return;
  for (const { bounds, items } of art.parts) {
    if (bounds[2] < view[0] || bounds[3] < view[1] || bounds[0] > view[2] || bounds[1] > view[3]) continue;
    for (const part of items) {
      const group = part.component.group;
      if ((group === 'bridge' || group === 'warehouse') !== under) continue;
      const layer = part.component.placementLayer;
      if (layer) {
        if (v.z < 1 || !v.isEnabled(layer)) continue;
      } else if (!showInfra || !part.owner || !infrastructureVisible(v, part.owner)) continue;
      drawMetricPlan(ctx, v, part.component.svg, part.matrix, drawPlan);
    }
  }
}

export function drawSpanLines(
  ctx: CanvasRenderingContext2D,
  v: InfraRenderView,
  view: [number, number, number, number],
  group: string,
  curve: (ctx: CanvasRenderingContext2D, e: NetworkEdge) => void,
): void {
  if (!v.isEnabled('infra') || !v.art?.infra) return;
  ctx.save();
  for (const span of v.art.infra.spans) {
    const { e, asset, width } = span;
    if (asset.group !== group || !infrastructureVisible(v, span)) continue;
    const radius = Math.max(Math.hypot(e[3] - e[1], e[4] - e[2]), Math.hypot(e[5], e[6]), Math.hypot(e[7], e[8])) + width;
    if (!onScreen(view, e[1], e[2], radius)) continue;
    ctx.beginPath();
    curve(ctx, e);
    if (group === 'bridge') {
      ctx.strokeStyle = '#766b59';
      ctx.lineWidth = width + 2;
      ctx.stroke();
    } else {
      ctx.setLineDash([]);
      ctx.strokeStyle = '#77736840';
      ctx.lineWidth = Math.max(width * .65, 2.5);
      ctx.stroke();
      ctx.setLineDash([5, 3]); // metres along the tunnel
      ctx.strokeStyle = '#69665d';
      ctx.lineWidth = Math.max(width * .22, 1.15);
      ctx.stroke();
    }
  }
  ctx.restore();
}

export function drawBuoys(
  ctx: CanvasRenderingContext2D,
  v: InfraRenderView,
  view: [number, number, number, number],
  drawPlan: (ctx: CanvasRenderingContext2D, shape: ParsedShape) => void,
): void {
  const art = v.art?.infra;
  if (!art || !v.isEnabled('infra') || v.z >= NEAR_INFRA) return;
  for (const spot of art.markers) {
    if (spot.asset.group === 'buoy' && spot.matrix && onScreen(view, spot.x, spot.y, spot.radius ?? 0)) {
      drawMetricPlan(ctx, v, spot.asset.plan, spot.matrix, drawPlan);
    }
  }
}

export function drawBuoyMarkers(
  ctx: CanvasRenderingContext2D,
  v: InfraRenderView,
  project: (x: number, y: number) => [number, number],
  width: number,
  height: number,
): void {
  if (!v.isEnabled('infra') || !v.art?.infra) return;
  for (const spot of v.art.infra.markers) {
    if (spot.asset.group !== 'buoy') continue;
    const [x, y] = project(spot.x, spot.y), radius = Math.max(3, (spot.radius ?? 0) * v.z + 1.5);
    if (x + radius < 0 || x - radius > width || y + radius < 0 || y - radius > height) continue;
    ctx.beginPath(); ctx.arc(x, y, radius, 0, 2 * Math.PI);
    ctx.strokeStyle = '#f3eee0'; ctx.lineWidth = 3; ctx.stroke();
    ctx.strokeStyle = spot.asset.id.includes('_red.') ? '#a34840' : spot.asset.id.includes('_green.') ? '#35754f' : '#77674e';
    ctx.lineWidth = 1.5; ctx.stroke();
  }
}
