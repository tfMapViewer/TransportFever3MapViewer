import type { MapData, NetworkEdge } from '../shared/types.ts';

// Map art from the TF3 asset pack (copied by tools/sync-assets.js): building top views and route cross-sections.

export interface BuildingPlanEntry {
  svg: string;
  bounds: [number, number, number, number];
  style?: undefined;
}

export interface FootprintEntry {
  style: ModelLayerKind;
  bounds: [number, number, number, number];
  svg?: undefined;
}

export type RouteBand = [start: number, width: number, color: string];
export type RouteLine = [pos: number, color: string, width: number, dash: string | null];

export interface RoutePlan {
  width: number;
  speedKmh?: number;
  track?: boolean;
  bands: RouteBand[];
  lines: RouteLine[];
}

export interface InfrastructureCatalogAsset {
  id: string;
  plan: string;
  label: string;
  group: string;
  hidden?: boolean;
  era?: string | null;
  region?: string | null;
  carriers: string[];
  yearFrom?: number | null;
  yearTo?: number | null;
  yearBasis?: string;
  planKind?: string;
  initialModule?: string | null;
  projectedModels: string[];
  [key: string]: unknown;
}

export interface ProjectedComponentEntry {
  placementLayer?: 'rail' | 'road' | 'fac';
  group: string;
  svg: string;
  bounds: [number, number, number, number];
}

export interface IndustryCatalogEntry {
  radius?: number;
  early?: string;
  middle?: string;
  late?: string;
  [style: string]: string | number | undefined;
}

export interface AssetCatalog {
  buildings: Record<string, BuildingPlanEntry>;
  routes: Record<string, RoutePlan>;
  industries?: Record<string, IndustryCatalogEntry>;
  infrastructure?: Record<string, InfrastructureCatalogAsset>;
  footprints?: Record<string, FootprintEntry>;
  components?: Record<string, ProjectedComponentEntry>;
}

export interface ParsedSvgLayer {
  path: Path2D;
  group: string | undefined;
  fill: string;
  rule: CanvasFillRule;
  stroke: string | null;
  join: CanvasLineJoin;
  width: number;
}

export interface ParsedShape {
  layers: ParsedSvgLayer[];
  radius: number;
  bounds: [number, number, number, number];
}

export type ModelKind = 'roof' | 'platform' | 'apron' | 'building';
export type ModelLayerKind = 'apron' | 'dock' | 'cargo' | 'platform' | 'building' | 'roof';

export interface IndexedInstance {
  model: string;
  kind: ModelKind;
  style: ModelLayerKind | null;
  plan: boolean;
  layer: number;
  m: [number, number, number, number, number, number];
  inv: [number, number, number, number];
  bounds: [number, number, number, number];
  box: [number, number, number, number];
}

export interface IndexedInstances {
  list: IndexedInstance[];
  covers(kind: ModelKind, wx: number, wy: number, margin?: number): boolean;
}

let catalogPromise: Promise<AssetCatalog> | null = null;
export const loadCatalog = (): Promise<AssetCatalog> =>
  (catalogPromise ??= fetch('/assets/catalog.json')
    .then(r => (r.ok ? (r.json() as Promise<AssetCatalog>) : { buildings: {}, routes: {} }))
    .catch(() => ({ buildings: {}, routes: {} })));

// ---- building plans: SVG in model metres with y flipped; parsed once into Path2D lists
const shapes = new Map<string, Promise<ParsedShape | null>>();
export function loadShape(url: string): Promise<ParsedShape | null> {
  let promise = shapes.get(url);
  if (!promise) {
    promise = fetch(url)
      .then(async r => (r.ok ? parseSvg(await r.text()) : null))
      .catch(() => null);
    shapes.set(url, promise);
  }
  return promise;
}

function parseTransform(t: string | null): DOMMatrix {
  let m = new DOMMatrix();
  for (const [, fn, args] of (t || '').matchAll(/(\w+)\(([^)]*)\)/g)) {
    const v = args.split(/[\s,]+/).filter(Boolean).map(Number);
    if (fn === 'translate') m = m.translate(v[0], v[1] || 0);
    else if (fn === 'scale') m = m.scale(v[0], v[1] ?? v[0]);
    else if (fn === 'matrix') m = m.multiply(new DOMMatrix(v));
    else if (fn === 'rotate') {
      const [, x = 0, y = 0] = v;
      m = m.translate(x, y).rotate(v[0]).translate(-x, -y);
    }
  }
  return m;
}

export function parseSvg(text: string): ParsedShape | null {
  const doc = new DOMParser().parseFromString(text, 'image/svg+xml');
  const out: ParsedSvgLayer[] = [];
  (function walk(el: Element, m: DOMMatrix, group?: string): void {
    for (const c of el.children) {
      let cm = m.multiply(parseTransform(c.getAttribute('transform')));
      if (c.tagName === 'g') walk(c, cm, group || c.id);
      else if (c.tagName === 'path' || c.tagName === 'use') {
        let source: Element | null = c;
        if (c.tagName === 'use') {
          const href = c.getAttribute('href');
          source = href?.startsWith('#') ? doc.getElementById(href.slice(1)) : null;
          if (!source || source.tagName !== 'path') continue;
          cm = cm.translate(Number(c.getAttribute('x')), Number(c.getAttribute('y')))
            .multiply(parseTransform(source.getAttribute('transform')));
        }
        const path = new Path2D();
        path.addPath(new Path2D(source.getAttribute('d') || ''), cm);
        out.push({
          path,
          group,
          fill: source.getAttribute('fill') || '#000',
          rule: (source.getAttribute('fill-rule') || 'nonzero') as CanvasFillRule,
          stroke: source.getAttribute('stroke'),
          join: (source.getAttribute('stroke-linejoin') || 'miter') as CanvasLineJoin,
          width: Number(source.getAttribute('stroke-width') || 1) * Math.hypot(cm.a, cm.b),
        });
      }
    }
  })(doc.documentElement, new DOMMatrix());
  if (!out.length) return null;
  const viewBox = doc.documentElement.getAttribute('viewBox')?.trim();
  if (!viewBox) return null;
  const parts = viewBox.split(/[\s,]+/);
  if (parts.length !== 4) return null;
  const [x, y, w, h] = parts.map(Number);
  if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(w) || !Number.isFinite(h) || w <= 0 || h <= 0) {
    return null;
  }
  return { layers: out, radius: Math.hypot(Math.max(-x, x + w), Math.max(-y, y + h)), bounds: [x, y, x + w, y + h] };
}

// Which simplified drawing an instance replaces: roofs, platforms, aprons or buildings.
export const modelKind = (id: string): ModelKind =>
  /roof|^assets\/stations\/street\/shelter_/.test(id)
    ? 'roof'
    : /perron|pltfrm|platform|dock|\/pedestrian_era_/.test(id)
      ? 'platform'
      : /asphalt/.test(id)
        ? 'apron'
        : 'building';

const LAYER: Record<ModelLayerKind, number> = { apron: 0, dock: 1, cargo: 2, platform: 3, building: 4, roof: 5 };

// Instances with plans, with world boxes and a coarse grid for "is this spot already drawn from the asset pack".
export function indexInstances(map: Pick<MapData, 'models' | 'instances'>, catalog: AssetCatalog): IndexedInstances {
  const list: IndexedInstance[] = [];
  const grid = new Map<string, IndexedInstance[]>();
  const CELL = 64;
  const models = map.models || [];
  for (const [mi, x, y, a, b, c, d] of map.instances || []) {
    const model = models[mi];
    const entry: BuildingPlanEntry | FootprintEntry | undefined = catalog.buildings[model] || catalog.footprints?.[model];
    if (!entry) continue;
    const [x0, y0, x1, y1] = entry.bounds;
    let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
    for (const [u, v] of [[x0, y0], [x1, y0], [x0, y1], [x1, y1]] as const) {
      const wx = x + a * u + c * v, wy = y + b * u + d * v;
      minX = Math.min(minX, wx); maxX = Math.max(maxX, wx); minY = Math.min(minY, wy); maxY = Math.max(maxY, wy);
    }
    const det = a * d - b * c;
    const kind = modelKind(model), style = entry.style || null;
    const inst: IndexedInstance = {
      model,
      kind,
      style,
      plan: !style,
      layer: LAYER[style || kind],
      m: [a, b, c, d, x, y],
      inv: [d / det, -b / det, -c / det, a / det],
      bounds: entry.bounds,
      box: [minX, minY, maxX, maxY],
    };
    list.push(inst);
    for (let gx = Math.floor(minX / CELL); gx <= Math.floor(maxX / CELL); gx++) {
      for (let gy = Math.floor(minY / CELL); gy <= Math.floor(maxY / CELL); gy++) {
        const k = gx + ',' + gy;
        let bucket = grid.get(k);
        if (!bucket) { bucket = []; grid.set(k, bucket); }
        bucket.push(inst);
      }
    }
  }
  list.sort((p, q) => p.layer - q.layer);
  return {
    list,
    covers(kind: ModelKind, wx: number, wy: number, margin = 1): boolean {
      for (const s of grid.get(Math.floor(wx / CELL) + ',' + Math.floor(wy / CELL)) || []) {
        if (s.kind !== kind) continue;
        const dx = wx - s.m[4], dy = wy - s.m[5];
        const u = s.inv[0] * dx + s.inv[2] * dy, v = s.inv[1] * dx + s.inv[3] * dy;
        if (u >= s.bounds[0] - margin && u <= s.bounds[2] + margin && v >= s.bounds[1] - margin && v <= s.bounds[3] + margin) return true;
      }
      return false;
    },
  };
}

// ---- routes: sample each edge's cubic curve into a polyline with unit normals (left of travel direction)
export function sampleEdge(e: NetworkEdge): Float32Array {
  const [, x, y, X, Y, a, b, c, d] = e;
  const p1x = x + a / 3, p1y = y + b / 3, p2x = X - c / 3, p2y = Y - d / 3;
  const len = Math.hypot(X - x, Y - y) + Math.hypot(a, b) / 6 + Math.hypot(c, d) / 6;
  const n = Math.max(2, Math.min(48, Math.ceil(len / 5)));
  const pts = new Float32Array((n + 1) * 4);
  for (let i = 0; i <= n; i++) {
    const t = i / n, s = 1 - t;
    const px = s * s * s * x + 3 * s * s * t * p1x + 3 * s * t * t * p2x + t * t * t * X;
    const py = s * s * s * y + 3 * s * s * t * p1y + 3 * s * t * t * p2y + t * t * t * Y;
    let tx = 3 * s * s * (p1x - x) + 6 * s * t * (p2x - p1x) + 3 * t * t * (X - p2x);
    let ty = 3 * s * s * (p1y - y) + 6 * s * t * (p2y - p1y) + 3 * t * t * (Y - p2y);
    const l = Math.hypot(tx, ty) || 1;
    tx /= l; ty /= l;
    pts.set([px, py, -ty, tx], i * 4);
  }
  return pts;
}

export function offsetPath(path: Path2D, pts: Float32Array, off: number): void {
  for (let i = 0; i < pts.length; i += 4) {
    const px = pts[i] + pts[i + 2] * off, py = pts[i + 1] + pts[i + 3] * off;
    if (i) path.lineTo(px, py); else path.moveTo(px, py);
  }
}
