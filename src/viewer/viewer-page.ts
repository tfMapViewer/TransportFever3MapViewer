import { prepareTransportSeams } from './transport-seam.ts';
import { englishReaderMessage } from '../i18n/reader.ts';
import { payloadErrorText } from '../i18n/payload.ts';
import { englishSite, ui } from './site-language.ts';
import { openedLocalSave, pageVisit, viewedMap } from '../client/traffic.ts';
import {
  $,
  $$,
  fmtBytes,
  fmtDate,
  h,
  locale,
  mine,
  overlay,
  ownerControls,
  toast,
  validTitle,
  voteButtons,
} from '../client/api.ts';
import {
  awaitPublication, pendingPublicationFor, preparePublication, publicationLabel, PublicationPendingError, uploadPublication,
} from '../client/publication.ts';
import type { ApiError } from '../client/api.ts';
import type { SaveInput, SaveLoadCallbacks, SaveLoadTask } from '../client/save-loader.ts';
import { photoCover } from './map-cover.ts';
import { readSnapshot } from '../shared/local-preview.ts';
import { loadCatalog } from './assets.ts';
import { menuAssets, infrastructureLabel } from './infrastructure.ts';
import { climates } from './climates.ts';
import { loadResourceLanguage } from './resource-names.ts';
import { buildMapHeading, buildSharedHeadingContext } from './map-header-card.ts';
import { createLinePanel } from './line-panel.ts';
import type { LinePanelController, StationLookupTarget } from './line-panel.ts';
import { buildPlaceDirectory, placeDisplayName } from './place-directory.ts';
import type {
  PlaceCityEntry,
  PlaceDirectory,
  PlaceIndustryEntry,
  PlaceIndustryStationLink,
  PlaceStationEntry,
  PlaceStationMode,
  PlaceTab,
  PlaceWarehouseEntry,
} from './place-directory.ts';
import {
  DEFAULT_ANNOTATION_MODES,
  MapView,
  facilityKind,
  migrateAnnotationControls,
  normalizeAngle,
  wholeMapSize,
} from './map-view.ts';
import type {
  AnnotationGroup,
  AnnotationGroupMode,
  AnnotationVisibility,
  MapFraming,
  MapPoint,
  RelationLink,
  RelationNode,
  RelationOverlay,
  RelationPlotHighlight,
} from './map-view.ts';
import { decodeMap, encodeMap, summarize, PAYLOAD_FORMAT } from '../shared/mapdata.ts';
import type {
  MapCamera,
  MapData,
  MapSnapshot,
  PublicMapRecord,
  PublishedMapRecord,
  RouteDocument,
} from '../shared/types.ts';
import type { ResourceDictionary } from './types.ts';

declare global {
  interface Window {
    __tf3EnableBench?: boolean;
    __tf3Viewer?: {
      view: MapView;
      MapView: typeof MapView;
      decodeMap: typeof decodeMap;
      setRoutes?: (doc: RouteDocument | undefined) => void;
    };
  }
}

export interface MapHeadingOptions {
  summary?: Node[];
  meta?: Node[];
  headActions?: HTMLElement[];
  expandable?: boolean;
}

export interface ViewerHost {
  showPage(id: string): void;
  setMapHeading(title: string, options?: string | MapHeadingOptions, notes?: HTMLElement[]): void;
  closeMapDetails(): void;
  showError(title: string, text: string): void;
  navigate(path: string, replace?: boolean, state?: unknown): void;
  route(): void;
  getViewingTicket(): number;
  openSave(input: SaveInput, callbacks: SaveLoadCallbacks): SaveLoadTask;
  applyLanguage(lang: string): void;
  onMapPublished?(): void;
}

export type LanguageChangeDecision = 'ready' | 'deferred' | 'blocked';

export interface ViewerController {
  confirmReplaceLocal(): boolean;
  startPreview(input: SaveInput, name: string, options?: { confirmed?: boolean }): void;
  renderLocal(): void;
  renderShared(id: string, ticket: number, metaPromise: Promise<PublicMapRecord>): Promise<void>;
  onRouteChange(path: string): void;
  prepareLanguageChange(selected: string): LanguageChangeDecision;
  canResumeLocal(): boolean;
  resumeLocal(): void;
  retryLocal(): boolean;
  isCoverDropTarget(): boolean;
  handleCoverDrop(file: File): void;
}

interface LocalDraftState {
  angle?: number;
  turns?: number; // Earlier local drafts stored quarter turns.
  camera: MapFraming | [number, number, number];
  title: string;
  author: string;
  listed: boolean;
  useDefaultCamera?: boolean;
  coverSource: string;
  controls?: Record<string, string | boolean>;
  panel?: string;
  metaExpanded?: boolean;
}

interface SharedReloadState {
  id: string;
  controls: Record<string, string | boolean>;
  panel?: string;
  metaExpanded?: boolean;
}

interface LocalHistoryState {
  id: string;
  name?: string;
  modhubUrl?: string;
  snapshot?: MapSnapshot;
  payload?: Blob;
  uploadCover?: Blob | null;
  draft?: LocalDraftState;
}

interface CancelTarget {
  back: boolean;
  path: string;
  entry: unknown;
  preview: LocalSession | null;
}

interface LocalSession {
  terrainTask?: SaveLoadTask;
  refreshTerrainCard?: () => void;
  id: string;
  input: SaveInput | null;
  name: string;
  remote: boolean;
  cancelTarget: CancelTarget | null;
  map: MapData | null;
  published: PublishedMapRecord | null;
  status: [string, number | null, boolean?];
  choices?: string[] | null;
  snapshot?: MapSnapshot | null;
  payload?: Blob;
  uploadCover?: Blob | null;
  saved?: boolean;
  draft?: LocalDraftState;
  publishing?: boolean;
}

export function createViewerController(host: ViewerHost): ViewerController {
  const layerBox = (k: string): HTMLInputElement => $<HTMLInputElement>('input[data-layer=' + k + ']');
  let sharedMapId: string | null = null;
  let sharedDefaultCamera: MapCamera | undefined;
  let cameraTimer: ReturnType<typeof setTimeout> | undefined;
  let infoTimer: ReturnType<typeof setTimeout> | undefined;
  const markerModes: Record<AnnotationGroup, AnnotationGroupMode> = {
    city: { ...DEFAULT_ANNOTATION_MODES.city },
    industry: { ...DEFAULT_ANNOTATION_MODES.industry },
    station: { ...DEFAULT_ANNOTATION_MODES.station },
    other: { ...DEFAULT_ANNOTATION_MODES.other },
  };
  const visibilityOptions: readonly [string, AnnotationVisibility][] = [
    [ui('始终显示', 'Always'), 'always'],
    [ui('放大后显示', 'Zoomed in'), 'auto'],
    [ui('始终隐藏', 'Hidden'), 'hidden'],
  ];

  for (const select of $$<HTMLSelectElement>('[data-marker-group]')) {
    const group = select.dataset.markerGroup as AnnotationGroup;
    const part = select.dataset.markerPart as keyof AnnotationGroupMode;
    for (const [label, value] of visibilityOptions) {
      select.add(new Option(label, value));
    }
    select.value = markerModes[group][part];
    select.onchange = () => {
      markerModes[group][part] = select.value as AnnotationVisibility;
      view.draw();
    };
  }

  const dictionaryReady: Promise<ResourceDictionary | null> = loadResourceLanguage(locale.replace('-', '_')).catch(() => {
    toast(ui('地图译名加载失败，可刷新页面重试', 'Could not load map labels. Refresh the page to try again.'));
    return null;
  });

  let linePanel: LinePanelController | null = null;
  const view = new MapView($<HTMLCanvasElement>('#map'), {
    isEnabled: k => layerBox(k).checked,
    markerModes,
    industryFilter: () => $<HTMLSelectElement>('#industryKind').value,
    onInfo: p => showInfo(p),
    onLinePick: hit => linePanel?.handlePick(hit),
    onLineHover: hover => linePanel?.handleHover(hover),
    onCameraChange: reason => {
      linePanel?.repositionCard();
      if (reason === 'animation') {
        $('#north-arrow').style.transform = `rotate(${view.angle}deg)`;
        return;
      }
      const orientationChanged = updateOrientation();
      if (location.pathname === '/local') {
        rememberLocalView();
        if ($<HTMLDetailsElement>('#publish').open && (coverSource.value === 'view' || (orientationChanged && coverSource.value === 'whole')) && !local?.publishing) {
          clearCover();
          publishButton.disabled = true;
          coverTimer = setTimeout(() => { void prepareCover(); }, 150);
        }
      } else if (sharedMapId && location.pathname === '/m/' + sharedMapId) {
        clearTimeout(cameraTimer);
        if (reason === 'resize') updateViewLink();
        else cameraTimer = setTimeout(updateViewLink, 120);
      }
    },
    onZoom: (zoom, interval) => {
      $('#contour-key').textContent = ui(`相对水面 · 等高距 ${interval} 米 · 每 ${interval * 5} 米加粗`, `Relative to water level · ${interval} m contours · bold every ${interval * 5} m`);
      const maxMetres = 90 / zoom;
      const unit = 10 ** Math.floor(Math.log10(maxMetres));
      const metres = ([5, 2, 1].find(n => n * unit <= maxMetres) || 1) * unit;
      const line = h('span', { 'aria-hidden': 'true' });
      line.style.width = metres * zoom + 'px';
      $('#map-scale').replaceChildren(metres >= 1000 ? `${metres / 1000} km` : `${metres} m`, line);
      linePanel?.repositionCard();
    },
  });

  void dictionaryReady.then(dictionary => {
    if (!dictionary) return;
    view.setDictionary(dictionary);
    if (view.map) {
      rebuildPlaceDirectory();
      renderPlacesPanel();
    }
  });

  if (window.__tf3EnableBench === true) {
    window.__tf3Viewer = {
      view,
      MapView,
      decodeMap,
      setRoutes: doc => {
        if (view.map) {
          prepareTransportSeams(doc, view.map.terrain);
          view.map.routes = doc;
        }
        linePanel?.setRoutes(doc);
        if (view.map) {
          rebuildPlaceDirectory();
          if (placeTab === 'extra' && placeDirectory.cities.length) placeTab = 'city';
          renderPlacesPanel();
        }
      },
    };
  }

  function stationTargets(stations: PlaceStationEntry[]): StationLookupTarget[] {
    return stations.map(s => ({
      id: s.point.entityId,
      name: s.point.name,
      pos: [s.point.x, s.point.y],
    }));
  }

  function pointWorldPos(p: MapPoint): [number, number] {
    const pos = p.warehouseSite || p;
    return [pos.x, pos.y];
  }

  function buildRelationOverlay(p: MapPoint | null): RelationOverlay | null {
    if (!p || p.depth != null) return null;
    const idx = view.points.indexOf(p);
    if (idx < 0) return null;
    const links: RelationLink[] = [];
    const seenLink = new Set<string>();
    const addLink = (from: [number, number], to: [number, number], kind: RelationLink['kind']): void => {
      const a = `${Math.round(from[0])},${Math.round(from[1])}`;
      const b = `${Math.round(to[0])},${Math.round(to[1])}`;
      const key = `${kind}:${a < b ? a + '|' + b : b + '|' + a}`;
      if (seenLink.has(key)) return;
      seenLink.add(key);
      links.push({ from, to, kind });
    };
    const nodes: RelationNode[] = [];
    const seenNode = new Set<number>();
    const addNode = (index: number, role: RelationNode['role']): void => {
      if (seenNode.has(index)) return;
      const pt = view.points[index];
      if (!pt) return;
      seenNode.add(index);
      const [x, y] = pointWorldPos(pt);
      nodes.push({ x, y, role });
    };
    const plotHighlights: RelationPlotHighlight[] = [];
    const seenPlot = new Set<number>();
    const addPlotHighlight = (index: number, kind: RelationPlotHighlight['kind']): void => {
      if (seenPlot.has(index)) return;
      const pt = view.points[index];
      if (!pt?.plots?.length) return;
      seenPlot.add(index);
      plotHighlights.push({ plots: pt.plots, kind });
    };

    const ind = placeIndustryByIndex.get(idx);
    if (ind) {
      const indPos = pointWorldPos(ind.point);
      addNode(ind.index, 'anchor');
      addPlotHighlight(ind.index, 'direct');
      for (const l of ind.directStations) {
        if (l.evidence === 'catchment') {
          addNode(l.station.index, 'direct');
          addLink(indPos, pointWorldPos(l.station.point), 'direct');
        }
      }
      for (const l of ind.transferStations) {
        const whIdx = l.viaWarehouseIndex !== undefined && l.station.warehouseIndices.includes(l.viaWarehouseIndex)
          ? l.viaWarehouseIndex
          : undefined;
        if (!l.viaShuttle && whIdx === undefined) continue;
        addNode(l.station.index, 'transfer');
        const wh = whIdx !== undefined ? placeWarehouseByIndex.get(whIdx) : undefined;
        if (wh) {
          const whPos = pointWorldPos(wh.point);
          addNode(wh.index, 'warehouse');
          addPlotHighlight(wh.index, 'warehouse');
          addLink(indPos, whPos, 'transfer');
          addLink(whPos, pointWorldPos(l.station.point), 'warehouse');
        } else {
          addLink(indPos, pointWorldPos(l.station.point), 'transfer');
        }
      }
      return links.length ? { links, nodes, plotHighlights: plotHighlights.length ? plotHighlights : undefined } : null;
    }

    const wh = placeWarehouseByIndex.get(idx);
    if (wh) {
      const whPos = pointWorldPos(wh.point);
      addNode(wh.index, 'anchor');
      addPlotHighlight(wh.index, 'warehouse');
      for (const s of wh.directStations) {
        addNode(s.index, 'direct');
        addLink(whPos, pointWorldPos(s.point), 'warehouse');
      }
      if (wh.directStations.length) {
        for (const candidate of placeDirectory.industries) {
          if (candidate.transferStations.some(l => l.viaWarehouseIndex === wh.index && l.station.warehouseIndices.includes(wh.index))) {
            addNode(candidate.index, 'transfer');
            addLink(whPos, pointWorldPos(candidate.point), 'transfer');
          }
        }
      }
      return links.length ? { links, nodes, plotHighlights: plotHighlights.length ? plotHighlights : undefined } : null;
    }

    const st = placeStationByIndex.get(idx);
    if (st) {
      const stPos = pointWorldPos(st.point);
      addNode(st.index, 'anchor');
      for (const indIdx of st.directIndustryIndices) {
        if (st.directIndustryEvidence[indIdx] !== 'catchment') continue;
        const target = placeIndustryByIndex.get(indIdx);
        if (!target) continue;
        addNode(target.index, 'direct');
        addPlotHighlight(target.index, 'direct');
        addLink(stPos, pointWorldPos(target.point), 'direct');
      }
      for (const whIdx of st.warehouseIndices) {
        const target = placeWarehouseByIndex.get(whIdx);
        if (!target) continue;
        addNode(target.index, 'warehouse');
        addPlotHighlight(target.index, 'warehouse');
        addLink(stPos, pointWorldPos(target.point), 'warehouse');
      }
      for (const indIdx of st.transferIndustryIndices) {
        const target = placeIndustryByIndex.get(indIdx);
        if (!target) continue;
        const link = target.transferStations.find(l => l.station.index === st.index);
        const hasCatchmentWh = link?.viaWarehouseIndex !== undefined && st.warehouseIndices.includes(link.viaWarehouseIndex);
        if (!link?.viaShuttle && !hasCatchmentWh) continue;
        addNode(target.index, 'transfer');
        addLink(stPos, pointWorldPos(target.point), 'transfer');
      }
      const catchments = st.point.catchment?.length ? st.point.catchment : undefined;
      if (links.length || catchments?.length) {
        return { links, nodes, catchments, plotHighlights: plotHighlights.length ? plotHighlights : undefined };
      }
      return null;
    }

    const city = placeCityByIndex.get(idx);
    if (city && city.stations.length) {
      addNode(city.index, 'anchor');
      for (const s of city.stations) addNode(s.index, 'direct');
      return { links, nodes };
    }

    return null;
  }

  function openPlacesFor(tab: PlaceTab, masterKey: string): void {
    placeTab = tab;
    placeQuery = '';
    placesSearch.value = '';
    placeCityFilter = 'all';
    placeIndustryFilter = 'all';
    placeIndustryType = '';
    placeMasterKey = masterKey;
    linePanel?.collapse();
    placesMenu.open = true;
    renderPlacesPanel();
    placesMaster.querySelector<HTMLElement>('[aria-selected="true"]')?.scrollIntoView({ block: 'nearest' });
  }

  function showInfo(p: MapPoint | null): void {
    const info = $('#info');
    clearTimeout(infoTimer);
    if (!p) {
      info.textContent = '';
      placeActiveIndex = null;
      view.setRelationOverlay(null);
      if (placesMenu.open) renderPlacesPanel();
      return;
    }
    const coordinates = ui(`坐标 (${Math.round(p.x)}, ${Math.round(p.y)}) 米`, `Coordinates (${Math.round(p.x)}, ${Math.round(p.y)}) m`);
    if (p.depth != null) {
      placeActiveIndex = null;
      view.setRelationOverlay(null);
      if (placesMenu.open && placeMasterKey) selectPlaceMaster(placeMasterKey);
      info.textContent = ui(`水深约 ${p.depth.toFixed(1)} 米 · ${coordinates}`, `Water depth approx. ${p.depth.toFixed(1)} m · ${coordinates}`);
      return;
    }
    const idx = view.points.indexOf(p);
    placeActiveIndex = idx >= 0 ? idx : null;
    view.setRelationOverlay(buildRelationOverlay(p));
    if (placesMenu.open && placeMasterKey) selectPlaceMaster(placeMasterKey);

    const kind = p.city
      ? ui('城市', 'City') + (p.buildings ? ui(` · ${p.buildings} 栋建筑`, ` · ${p.buildings} ${p.buildings === 1 ? 'building' : 'buildings'}`) : '')
      : facilityKind(p);
    const summary = [...new Set([p.name, p.missionName, p.typeName, kind, coordinates].filter(Boolean))].join(' · ');
    const chips: HTMLElement[] = [];

    const makeChip = (label: string, onClick: () => void, extraClass = ''): HTMLElement => h(
      'button',
      {
        type: 'button',
        class: ('btn info-chip ' + extraClass).trim(),
        onclick: onClick,
      },
      label,
    );

    if (idx >= 0) {
      const st = placeStationByIndex.get(idx);
      if (st) {
        if (st.townIndex !== null) {
          const city = placeCityByIndex.get(st.townIndex);
          if (city) {
            chips.push(makeChip(ui(`属 ${city.point.name}`, `In ${city.point.name}`), () => focusPlacePoint(city.index)));
          }
        } else if (st.inferredTownIndex !== null) {
          const city = placeCityByIndex.get(st.inferredTownIndex);
          if (city) {
            chips.push(makeChip(
              ui(`最近城市：${city.point.name}（推测）`, `Nearest city: ${city.point.name} (est.)`),
              () => focusPlacePoint(city.index),
              'nearby',
            ));
          }
        }
        const indIds: [number, 'catchment' | 'nearby' | 'transfer'][] = [
          ...st.directIndustryIndices.map(i => [i, st.directIndustryEvidence[i] || 'nearby'] as [number, 'catchment' | 'nearby' | 'transfer']),
          ...st.transferIndustryIndices.map(i => [i, 'transfer'] as [number, 'catchment' | 'nearby' | 'transfer']),
        ];
        for (const [indIdx, rel] of indIds.slice(0, 2)) {
          const ind = placeIndustryByIndex.get(indIdx);
          if (!ind) continue;
          const label = rel === 'catchment'
            ? ui(`服务 ${placeDisplayName(ind.point)}`, `Serves ${placeDisplayName(ind.point)}`)
            : rel === 'nearby'
              ? ui(`附近 ${placeDisplayName(ind.point)}`, `Nearby: ${placeDisplayName(ind.point)}`)
              : ui(`中转 ${placeDisplayName(ind.point)}`, `Via transfer: ${placeDisplayName(ind.point)}`);
          chips.push(makeChip(label, () => focusPlacePoint(ind.index), rel === 'catchment' ? 'direct' : rel));
        }
        const whIds = st.warehouseIndices.length ? st.warehouseIndices : st.nearbyWarehouseIndices;
        const whIsCatchment = st.warehouseIndices.length > 0;
        if (whIds.length) {
          const whEntries = whIds
            .map(wi => placeWarehouseByIndex.get(wi))
            .filter((w): w is PlaceWarehouseEntry => Boolean(w));
          const shown = whEntries.slice(0, 2);
          const dupNames = shown.length === 2 && placeDisplayName(shown[0].point) === placeDisplayName(shown[1].point);
          for (let wi = 0; wi < shown.length; wi++) {
            const wh = shown[wi];
            const baseName = placeDisplayName(wh.point) + (dupNames ? ` #${wi + 1}` : '');
            const label = whIsCatchment
              ? ui(`覆盖 ${baseName}`, `In range: ${baseName}`)
              : ui(`附近 ${baseName}`, `Nearby: ${baseName}`);
            chips.push(makeChip(label, () => focusPlacePoint(wh.index), whIsCatchment ? 'warehouse' : 'nearby'));
          }
          if (whEntries.length > 2) {
            chips.push(makeChip(
              ui(`全部 ${whEntries.length} 座仓库`, `All ${whEntries.length} warehouses`),
              () => openPlacesFor('extra', 'extra:warehouses'),
              whIsCatchment ? 'warehouse' : 'nearby',
            ));
          }
        }
        const lookupKey = p.entityId ?? p.name;
        const pos: [number, number] = [p.x, p.y];
        const matchingLines = linePanel?.linesForStation(lookupKey, p.name, pos) ?? [];
        if (matchingLines.length) {
          chips.push(makeChip(ui(`途经线路（${matchingLines.length}）`, `Lines (${matchingLines.length})`), () => {
            linePanel?.openForStation(lookupKey, p.name, pos);
          }, 'info-line-btn'));
        }
      } else if (placeIndustryByIndex.has(idx)) {
        const ind = placeIndustryByIndex.get(idx)!;
        const previewLinks = [...ind.directStations, ...ind.transferStations].slice(0, 2);
        for (const l of previewLinks) {
          const label = l.relation === 'direct'
            ? (l.evidence === 'catchment'
                ? ui(`覆盖 ${placeDisplayName(l.station.point)}`, `In range: ${placeDisplayName(l.station.point)}`)
                : ui(`附近 ${placeDisplayName(l.station.point)}`, `Nearby: ${placeDisplayName(l.station.point)}`))
            : ui(`中转 ${placeDisplayName(l.station.point)}`, `Transfer: ${placeDisplayName(l.station.point)}`);
          const cls = l.relation === 'direct' ? (l.evidence === 'catchment' ? 'direct' : 'nearby') : 'transfer';
          chips.push(makeChip(label, () => focusPlacePoint(l.station.index), cls));
        }
        if (ind.stations.length > 2) {
          chips.push(makeChip(ui(`全部 ${ind.stations.length} 站`, `All ${ind.stations.length} stations`), () => openPlacesFor('industry', 'industry:' + ind.index)));
        }
        const indLines = linePanel?.linesForStations(stationTargets(ind.stations)) ?? [];
        if (indLines.length) {
          chips.push(makeChip(ui(`相关线路（${indLines.length}）`, `Lines (${indLines.length})`), () => {
            linePanel?.openForPlace(placeDisplayName(ind.point), stationTargets(ind.stations));
          }, 'info-line-btn'));
        }
      } else if (placeCityByIndex.has(idx)) {
        const city = placeCityByIndex.get(idx)!;
        if (city.stations.length) {
          chips.push(makeChip(
            ui(`${city.stations.length} 座车站`, `${city.stations.length} ${city.stations.length === 1 ? 'station' : 'stations'}`),
            () => openPlacesFor('city', 'city:' + city.index),
            'direct',
          ));
        }
        const cityLines = linePanel?.linesForStations(stationTargets(city.stations)) ?? [];
        if (cityLines.length) {
          chips.push(makeChip(ui(`相关线路（${cityLines.length}）`, `Lines (${cityLines.length})`), () => {
            linePanel?.openForPlace(city.point.name, stationTargets(city.stations));
          }, 'info-line-btn'));
        }
      } else if (placeWarehouseByIndex.has(idx)) {
        const wh = placeWarehouseByIndex.get(idx)!;
        const preview = [
          ...wh.directStations.map(s => ({ s, kind: 'warehouse' as const })),
          ...wh.nearbyStations.map(s => ({ s, kind: 'nearby' as const })),
        ].slice(0, 2);
        for (const { s, kind } of preview) {
          const label = kind === 'warehouse'
            ? ui(`覆盖 ${placeDisplayName(s.point)}`, `In range: ${placeDisplayName(s.point)}`)
            : ui(`附近 ${placeDisplayName(s.point)}`, `Nearby: ${placeDisplayName(s.point)}`);
          chips.push(makeChip(label, () => focusPlacePoint(s.index), kind));
        }
        if (wh.stations.length > 2) {
          chips.push(makeChip(ui(`全部 ${wh.stations.length} 站`, `All ${wh.stations.length} stations`), () => openPlacesFor('extra', 'extra:warehouses')));
        }
        const whLines = linePanel?.linesForStations(stationTargets(wh.stations)) ?? [];
        if (whLines.length) {
          chips.push(makeChip(ui(`相关线路（${whLines.length}）`, `Lines (${whLines.length})`), () => {
            linePanel?.openForPlace(placeDisplayName(wh.point), stationTargets(wh.stations));
          }, 'info-line-btn'));
        }
      } else {
        const lookupKey = !p.city ? (p.entityId ?? p.name) : undefined;
        const pos: [number, number] = [p.x, p.y];
        const matchingLines = lookupKey ? (linePanel?.linesForStation(lookupKey, p.name, pos) ?? []) : [];
        if (matchingLines.length) {
          chips.push(makeChip(ui(`途经线路（${matchingLines.length}）`, `Lines (${matchingLines.length})`), () => {
            linePanel?.openForStation(lookupKey!, p.name, pos);
          }, 'info-line-btn'));
        }
      }
    }

    if (chips.length) {
      info.replaceChildren(
        h('span', { class: 'info-summary' }, summary),
        h('span', { class: 'info-chips' }, ...chips),
      );
      return;
    }
    info.textContent = summary;
  }

  const climateSelect = $<HTMLSelectElement>('#climate');
  for (const [id, { label }] of Object.entries(climates)) climateSelect.add(new Option(ui(label, id[0].toUpperCase() + id.slice(1)), id));
  climateSelect.value = view.climate;
  climateSelect.onchange = e => { view.setClimate((e.target as HTMLSelectElement).value); updateTerrainKeys(); };
  $<HTMLSelectElement>('#industry-style').onchange = e => view.setIndustryStyle((e.target as HTMLSelectElement).value);

  const exportForm = $<HTMLFormElement>('#export-form');
  const exportArea = () => exportForm.elements.namedItem('area') as HTMLSelectElement;
  const exportMetresPerPixel = () => exportForm.elements.namedItem('metresPerPixel') as HTMLSelectElement;
  const exportFormat = () => exportForm.elements.namedItem('format') as HTMLSelectElement;
  exportForm.onchange = () => {
    $('#export-resolution').hidden = exportArea().value !== 'whole';
  };
  exportForm.onsubmit = async event => {
    event.preventDefault();
    if (!view.map) return;
    view.stopCameraMotion();
    const button = (event.submitter || exportForm.querySelector('button')) as HTMLButtonElement;
    if (exportForm.getAttribute('aria-busy') === 'true') return;
    exportForm.setAttribute('aria-busy', 'true');
    const buttons = [...exportForm.querySelectorAll('button')];
    buttons.forEach(b => { b.disabled = true; });
    const caption = button.textContent;
    const whole = exportArea().value === 'whole', resolution = Number(exportMetresPerPixel().value);
    button.textContent = ui('正在导出…', 'Exporting…');
    const format = button.value || exportFormat().value;
    const name = ($('#v-title').textContent || '').replace(/\.sav$/i, '').replace(/[\/:*?"<>|\\]/g, '_').trim() || ui('狂热运输3地图', 'Transport Fever 3 map');
    try {
      await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
      const blob = await view.exportImage(format, whole, resolution);
      const url = URL.createObjectURL(blob);
      const link = h('a', { href: url, download: name + '.' + format });
      document.body.append(link);
      link.click();
      link.remove();
      setTimeout(() => URL.revokeObjectURL(url), 60000);
      $<HTMLDetailsElement>('#export').open = false;
    } catch (err: unknown) {
      toast((err instanceof Error && err.message) || ui('图片导出失败，请重试。', 'Image export failed. Try again.'));
    } finally {
      button.textContent = caption;
      buttons.forEach(b => { b.disabled = false; });
      exportForm.removeAttribute('aria-busy');
    }
  };

  let displayedAngle = -1;
  function updateOrientation(force = false): boolean {
    if (!view.map) return false;
    $('#north-arrow').style.transform = `rotate(${view.angle}deg)`;
    if (!force && displayedAngle === view.angle) return false;
    displayedAngle = view.angle;
    for (const option of exportMetresPerPixel().options) {
      const { width, height } = wholeMapSize(view.map!.terrain, Number(option.value), view.angle);
      option.textContent = option.value + ui(' 米/像素 · ', ' m/pixel · ') + width + ' × ' + height;
    }
    return true;
  }
  $('#rotate').onclick = () => view.rotateCamera();
  $('#north').onclick = () => view.rotateCamera(true);
  $('#fill').onclick = () => view.fit('cover', true);
  $('#fit').onclick = () => view.fit('contain', true);
  const zoomTools = $('.zoom-tools');
  const bottomControls = $('.float-bottom');
  const dockEl = $('.dock');
  const scaleEl = $('#map-scale');
  const controlsEl = $('#viewer-controls');
  const syncControlMetrics = (): void => {
    controlsEl.style.setProperty('--zoom-tools-width', zoomTools.offsetWidth + 'px');
    controlsEl.style.setProperty('--bottom-controls-height', bottomControls.offsetHeight + 'px');
    controlsEl.style.setProperty('--dock-width', dockEl.offsetWidth + 'px');
    controlsEl.style.setProperty('--scale-width', scaleEl.offsetWidth + 'px');
  };
  const controlResizeObserver = new ResizeObserver(syncControlMetrics);
  for (const target of [zoomTools, bottomControls, dockEl, scaleEl]) controlResizeObserver.observe(target);
  $('#plus').onclick = () => view.zoomByButton(1.6);
  $('#minus').onclick = () => view.zoomByButton(1 / 1.6);
  $$<HTMLInputElement>('[data-layer]').forEach(a => { a.onchange = () => view.draw(); });
  layerBox('annotations').onchange = () => {
    $<HTMLFieldSetElement>('#marker-options').disabled = !layerBox('annotations').checked;
    view.draw();
  };
  layerBox('depth').onchange = () => {
    view.refreshTerrain(); updateTerrainKeys(); view.draw();
    showInfo(null);
  };

  function paintKey(key: HTMLElement, title: string, stops: [number, string][]): void {
    key.replaceChildren(h('span', {}, title), ...stops.map(([metres, color], i) => {
      const swatch = h('i', { 'aria-hidden': 'true' });
      swatch.style.backgroundColor = color;
      return h('span', {}, swatch, metres + (i === stops.length - 1 ? ui('+ 米', '+ m') : ui(' 米', ' m')));
    }));
  }

  function updateTerrainKeys(): void {
    if (!view.map) return;
    paintKey($('#elevation-key'), ui('陆地 · 高出水面', 'Land elevation above water'), view.elevation.stops);
    const key = $('#depth-key'), input = layerBox('depth');
    input.disabled = !view.map.terrain.depthDm;
    key.hidden = !input.disabled && !view.bathymetry;
    if (input.disabled) key.textContent = ui('此地图未保存水深数据', 'No water depths recorded for this map');
    else if (view.bathymetry) paintKey(key, ui('水深', 'Water depth'), view.bathymetry.stops);
  }

  const industryKindSelect = $<HTMLSelectElement>('#industryKind');
  industryKindSelect.onchange = () => { if (industryKindSelect.value) layerBox('industry').checked = true; view.draw(); };

  const placesMenu = $<HTMLDetailsElement>('#places-menu');
  const placesSummary = $('#places');
  const placesSearch = $<HTMLInputElement>('#places-search');
  const placesSearchClear = $<HTMLButtonElement>('#places-search-clear');
  const placesTabs = $$<HTMLButtonElement>('[data-places-tab]');
  const placesFilters = $('#places-filters');
  const placesMaster = $('#places-master');
  const placesDetail = $('#places-detail');

  let placeDirectory: PlaceDirectory = { cities: [], industries: [], standaloneStations: [], warehouses: [], others: [] };
  let placeCityByIndex = new Map<number, PlaceCityEntry>();
  let placeIndustryByIndex = new Map<number, PlaceIndustryEntry>();
  let placeStationByIndex = new Map<number, PlaceStationEntry>();
  let placeWarehouseByIndex = new Map<number, PlaceWarehouseEntry>();
  let placeTab: PlaceTab = 'city';
  let placeCityFilter: 'all' | 'served' | 'rail' | 'water' | 'air' = 'all';
  let placeIndustryFilter: 'all' | 'served' | 'unserved' = 'all';
  let placeIndustryType = '';
  let placeMasterKey: string | null = null;
  let placeActiveIndex: number | null = null;
  let placeQuery = '';
  let placeMasterKeys: { key: string; focusIndex?: number }[] = [];
  let placeDetailRenderers = new Map<string, () => HTMLElement[]>();

  function selectPlaceMaster(key: string): void {
    placeMasterKey = key;
    for (const el of placesMaster.querySelectorAll<HTMLElement>('[data-master-key]')) {
      el.setAttribute('aria-selected', String(el.dataset.masterKey === key));
    }
    const renderDetail = placeDetailRenderers.get(key);
    placesDetail.replaceChildren(
      ...(renderDetail ? renderDetail() : [h('div', { class: 'places-empty' }, ui('没有可显示的地点', 'No places to show'))]),
    );
  }

  const MODE_META: Record<PlaceStationMode, { badge: string; label: string }> = {
    rail: { badge: ui('铁', 'R'), label: ui('铁路', 'Rail') },
    road: { badge: ui('公', 'B'), label: ui('公路车站', 'Road stations') },
    water: { badge: ui('港', 'W'), label: ui('水运', 'Water') },
    air: { badge: ui('航', 'A'), label: ui('航空', 'Air') },
    stop: { badge: ui('牌', 'S'), label: ui('路边站牌', 'Roadside stops') },
  };
  const MODE_SEQUENCE: readonly PlaceStationMode[] = ['rail', 'water', 'air', 'road', 'stop'];

  function focusPlacePoint(index: number): void {
    const p = view.points[index];
    if (!p) return;
    if (p.industry) {
      industryKindSelect.value = '';
      layerBox('industry').checked = true;
    } else if (!p.city) {
      const layer = p.landmark ? 'landmarks' : p.warehouse ? 'infra' : 'fac';
      layerBox(layer).checked = true;
    }
    placeActiveIndex = index;
    view.focus(p);
    showInfo(p);
  }

  function rebuildPlaceDirectory(): void {
    placeDirectory = buildPlaceDirectory(view.points, {
      locale,
      townBlocks: view.map?.townBlocks,
      routes: view.map?.routes,
      lineCount: p => {
        const key = p.entityId ?? p.name;
        return linePanel?.linesForStation(key, p.name, [p.x, p.y]).length ?? 0;
      },
    });
    placeCityByIndex = new Map(placeDirectory.cities.map(c => [c.index, c]));
    placeIndustryByIndex = new Map(placeDirectory.industries.map(i => [i.index, i]));
    placeWarehouseByIndex = new Map(placeDirectory.warehouses.map(w => [w.index, w]));
    placeStationByIndex = new Map<number, PlaceStationEntry>();
    for (const c of placeDirectory.cities) for (const s of c.stations) placeStationByIndex.set(s.index, s);
    for (const ind of placeDirectory.industries) for (const s of ind.stations) placeStationByIndex.set(s.index, s);
    for (const wh of placeDirectory.warehouses) for (const s of wh.stations) placeStationByIndex.set(s.index, s);
    for (const s of placeDirectory.standaloneStations) placeStationByIndex.set(s.index, s);
  }

  function renderModeBadges(stations: PlaceStationEntry[]): HTMLElement[] {
    const counts: Partial<Record<PlaceStationMode, number>> = {};
    for (const s of stations) counts[s.mode] = (counts[s.mode] || 0) + 1;
    return MODE_SEQUENCE
      .filter(mode => counts[mode])
      .map(mode => {
        const n = counts[mode]!;
        const meta = MODE_META[mode];
        return h(
          'span',
          {
            class: `places-mode-badge ${mode}`,
            title: ui(`${meta.label} ${n} 座`, `${meta.label}: ${n}`),
          },
          n > 1 ? `${meta.badge}${n}` : meta.badge,
        );
      });
  }

  function renderStationRow(s: PlaceStationEntry, extraSub?: string): HTMLElement {
    const meta = MODE_META[s.mode];
    const lineText = s.lines > 0 ? ui(`${s.lines} 线`, `${s.lines} ${s.lines === 1 ? 'line' : 'lines'}`) : '';
    const whTag = !extraSub
      ? (s.warehouseIndices.length > 0
          ? ui('覆盖仓库', 'In-range wh.')
          : s.nearbyWarehouseIndices.length > 0
            ? ui('附近仓库', 'Nearby wh.')
            : '')
      : '';
    const rightMeta = [lineText, whTag].filter(Boolean).join(' · ');
    return h(
      'button',
      {
        type: 'button',
        class: 'places-row' + (placeActiveIndex === s.index ? ' active' : ''),
        onclick: () => {
          focusPlacePoint(s.index);
          renderPlacesPanel();
        },
      },
      h('span', { class: `places-mode-badge ${s.mode}` }, meta.badge),
      extraSub
        ? h(
            'span',
            { class: 'places-row-main' },
            h('span', { class: 'places-row-name' }, placeDisplayName(s.point)),
            h('span', { class: 'places-row-sub' }, extraSub),
          )
        : h('span', { class: 'places-row-name' }, placeDisplayName(s.point)),
      h('span', { class: 'places-row-meta' }, rightMeta),
    );
  }

  function renderTransferStationRow(link: PlaceIndustryStationLink): HTMLElement {
    const reason = link.viaWarehouseName
      ? ui(`经${link.viaWarehouseName}`, `via ${link.viaWarehouseName}`)
      : link.viaShuttle
        ? ui('经接驳线', 'via shuttle')
        : ui('周边中转', 'nearby transfer');
    return renderStationRow(link.station, reason);
  }

  function renderPlacesPanel(): void {
    const q = placeQuery.trim().toLowerCase();
    placesSearchClear.hidden = !placeQuery;
    const hit = (text?: string | null): boolean => Boolean(text && text.toLowerCase().includes(q));
    const hitStation = (s: PlaceStationEntry): boolean => (
      !q
      || hit(placeDisplayName(s.point))
      || hit(s.point.typeName)
      || hit(MODE_META[s.mode].label)
    );

    const queryCities = placeDirectory.cities.filter(c => !q || hit(c.point.name) || c.stations.some(hitStation));
    const queryIndustries = placeDirectory.industries.filter(i => !q || hit(placeDisplayName(i.point)) || hit(i.typeLabel) || i.stations.some(hitStation));
    const standalone = placeDirectory.standaloneStations.filter(hitStation);
    const warehouses = placeDirectory.warehouses.filter(w => !q || hit(placeDisplayName(w.point)) || w.stations.some(hitStation));
    const landmarks = placeDirectory.others.filter(o => o.kind === 'landmark' && (!q || hit(placeDisplayName(o.point)) || hit(facilityKind(o.point))));
    const otherFacs = placeDirectory.others.filter(o => o.kind !== 'landmark' && o.kind !== 'warehouse' && (!q || hit(placeDisplayName(o.point)) || hit(o.point.typeName) || hit(facilityKind(o.point))));

    const tabCounts: Record<PlaceTab, number> = {
      city: queryCities.length,
      industry: queryIndustries.length,
      extra: standalone.length + warehouses.length + landmarks.length + otherFacs.length,
    };
    if (q && tabCounts[placeTab] === 0) {
      if (tabCounts.city > 0) placeTab = 'city';
      else if (tabCounts.industry > 0) placeTab = 'industry';
      else if (tabCounts.extra > 0) placeTab = 'extra';
    }

    const tabLabels: Record<PlaceTab, string> = {
      city: `${ui('城市', 'Cities')} ${tabCounts.city}`,
      industry: `${ui('产业', 'Industries')} ${tabCounts.industry}`,
      extra: `${ui('枢纽与设施', 'Hubs & other')} ${tabCounts.extra}`,
    };
    for (const tabBtn of placesTabs) {
      const key = tabBtn.dataset.placesTab as PlaceTab;
      tabBtn.textContent = tabLabels[key];
      tabBtn.setAttribute('aria-selected', String(placeTab === key));
    }

    // Contextual quick filters for Cities / Industries.
    if (placeTab === 'city' && placeDirectory.cities.length > 0) {
      placesFilters.hidden = false;
      const chipDefs: readonly [typeof placeCityFilter, string][] = [
        ['all', ui('全部', 'All')],
        ['served', ui('已通车', 'Served')],
        ['rail', ui('铁路', 'Rail')],
        ['water', ui('水运', 'Water')],
        ['air', ui('航空', 'Air')],
      ];
      placesFilters.replaceChildren(...chipDefs.map(([value, label]) => h(
        'button',
        {
          type: 'button',
          class: 'places-chip',
          'aria-pressed': String(placeCityFilter === value),
          onclick: () => {
            placeCityFilter = value;
            placeMasterKey = null;
            renderPlacesPanel();
          },
        },
        label,
      )));
    } else if (placeTab === 'industry' && placeDirectory.industries.length > 0) {
      placesFilters.hidden = false;
      const chipDefs: readonly [typeof placeIndustryFilter, string][] = [
        ['all', ui('全部', 'All')],
        ['served', ui('已服务', 'Served')],
        ['unserved', ui('待接站', 'Unserved')],
      ];
      const coll = new Intl.Collator(locale);
      const typeOptions = [...new Set(placeDirectory.industries.map(i => i.typeLabel))].sort((a, b) => coll.compare(a, b));
      const typeSelect = h(
        'select',
        {
          class: 'places-type-select',
          'aria-label': ui('筛选产业品类', 'Filter industry type'),
          onchange: (e: Event) => {
            placeIndustryType = (e.target as HTMLSelectElement).value;
            placeMasterKey = null;
            renderPlacesPanel();
          },
        },
        h('option', { value: '' }, ui('全部品类', 'All types')),
        ...typeOptions.map(label => h('option', { value: label }, label)),
      ) as HTMLSelectElement;
      if (typeOptions.includes(placeIndustryType)) typeSelect.value = placeIndustryType;
      else placeIndustryType = '';
      placesFilters.replaceChildren(
        ...chipDefs.map(([value, label]) => h(
          'button',
          {
            type: 'button',
            class: 'places-chip',
            'aria-pressed': String(placeIndustryFilter === value),
            onclick: () => {
              placeIndustryFilter = value;
              placeMasterKey = null;
              renderPlacesPanel();
            },
          },
          label,
        )),
        typeSelect,
      );
    } else {
      placesFilters.hidden = true;
      placesFilters.replaceChildren();
    }

    const cities = queryCities.filter(c => {
      if (placeCityFilter === 'served') return c.stations.some(s => s.lines > 0);
      if (placeCityFilter === 'rail' || placeCityFilter === 'water' || placeCityFilter === 'air') {
        return c.stations.some(s => s.mode === placeCityFilter);
      }
      return true;
    });

    const industries = queryIndustries.filter(i => {
      if (placeIndustryFilter === 'served' && !i.stations.length) return false;
      if (placeIndustryFilter === 'unserved' && i.stations.length > 0) return false;
      if (placeIndustryType && i.typeLabel !== placeIndustryType) return false;
      return true;
    });

    interface MasterOption {
      key: string;
      focusIndex?: number;
      renderRow: () => HTMLElement;
      renderDetail: () => HTMLElement[];
    }
    const options: MasterOption[] = [];

    if (placeTab === 'city') {
      for (const c of cities) {
        const key = 'city:' + c.index;
        const cityMatched = !q || hit(c.point.name);
        const modeFiltered = (placeCityFilter === 'rail' || placeCityFilter === 'water' || placeCityFilter === 'air')
          ? c.stations.filter(s => s.mode === placeCityFilter)
          : c.stations;
        const visibleStations = cityMatched ? modeFiltered : modeFiltered.filter(hitStation);
        options.push({
          key,
          focusIndex: c.index,
          renderRow: () => h(
            'button',
            {
              type: 'button',
              role: 'option',
              class: 'places-master-item',
              'data-master-key': key,
              'aria-selected': String(placeMasterKey === key),
              onclick: () => {
                selectPlaceMaster(key);
              },
              ondblclick: () => {
                selectPlaceMaster(key);
                focusPlacePoint(c.index);
              },
            },
            h(
              'span',
              { class: 'places-master-top' },
              h('span', { class: 'places-master-name' }, c.point.name),
              h('span', { class: 'places-master-count' }, ui(`${c.stations.length} 站`, `${c.stations.length} st`)),
            ),
            h(
              'span',
              { class: 'places-master-sub' },
              c.point.buildings ? ui(`${c.point.buildings} 栋`, `${c.point.buildings} bldg`) : ui('城市', 'City'),
              ...renderModeBadges(c.stations),
            ),
          ),
          renderDetail: () => {
            const cityLines = c.stations.length ? (linePanel?.linesForStations(stationTargets(c.stations)) ?? []) : [];
            const head = h(
              'div',
              { class: 'places-detail-head' },
              h(
                'div',
                {},
                h('span', { class: 'places-detail-title' }, c.point.name),
                h(
                  'span',
                  { class: 'places-detail-sub' },
                  (c.point.buildings
                    ? ui(`${c.point.buildings} 栋建筑 · `, `${c.point.buildings} ${c.point.buildings === 1 ? 'building' : 'buildings'} · `)
                    : '')
                    + ui(`${c.stations.length} 座车站`, `${c.stations.length} ${c.stations.length === 1 ? 'station' : 'stations'}`),
                ),
              ),
              h(
                'span',
                { class: 'places-detail-actions' },
                cityLines.length
                  ? h(
                      'button',
                      {
                        type: 'button',
                        class: 'btn sm places-lines-btn',
                        onclick: () => {
                          linePanel?.openForPlace(c.point.name, stationTargets(c.stations));
                        },
                      },
                      ui(`线路（${cityLines.length}）`, `Lines (${cityLines.length})`),
                    )
                  : null,
                h(
                  'button',
                  {
                    type: 'button',
                    class: 'btn sm',
                    onclick: () => {
                      focusPlacePoint(c.index);
                      renderPlacesPanel();
                    },
                  },
                  ui('定位城心', 'Focus city'),
                ),
              ),
            );
            if (!visibleStations.length) {
              return [head, h('div', { class: 'places-empty' }, ui('该城市附近暂无车站', 'No stations serving this city'))];
            }
            const groups = MODE_SEQUENCE
              .map(mode => [mode, visibleStations.filter(s => s.mode === mode)] as const)
              .filter(([, list]) => list.length > 0)
              .map(([mode, list]) => h(
                'div',
                { class: 'places-detail-group' },
                h('div', { class: 'places-detail-sec' }, ui(`${MODE_META[mode].label}（${list.length}）`, `${MODE_META[mode].label} (${list.length})`)),
                ...list.map(s => renderStationRow(s)),
              ));
            return [head, ...groups];
          },
        });
      }
    } else if (placeTab === 'industry') {
      for (const ind of industries) {
        const key = 'industry:' + ind.index;
        const name = placeDisplayName(ind.point);
        const indMatched = !q || hit(name) || hit(ind.typeLabel);
        const visibleDirect = indMatched ? ind.directStations : ind.directStations.filter(l => hitStation(l.station));
        const visibleTransfer = indMatched ? ind.transferStations : ind.transferStations.filter(l => hitStation(l.station));
        const hasDirect = ind.directStations.length > 0;
        const hasTransfer = ind.transferStations.length > 0;
        const statusClass = hasDirect ? 'served' : hasTransfer ? 'transfer' : 'unserved';
        const statusText = hasDirect
          ? ui('已接站', 'Served')
          : hasTransfer
            ? ui('中转接驳', 'Transfer')
            : ui('待接站', 'No station');
        options.push({
          key,
          focusIndex: ind.index,
          renderRow: () => h(
            'button',
            {
              type: 'button',
              role: 'option',
              class: 'places-master-item',
              'data-master-key': key,
              'aria-selected': String(placeMasterKey === key),
              onclick: () => {
                selectPlaceMaster(key);
              },
              ondblclick: () => {
                selectPlaceMaster(key);
                focusPlacePoint(ind.index);
              },
            },
            h(
              'span',
              { class: 'places-master-top' },
              h('span', { class: 'places-master-name' }, name),
              ind.stations.length ? h('span', { class: 'places-master-count' }, ui(`${ind.stations.length} 站`, `${ind.stations.length} st`)) : null,
            ),
            h(
              'span',
              { class: 'places-master-sub nowrap' },
              h('span', { class: 'places-status-dot ' + statusClass, 'aria-hidden': 'true' }),
              h('span', { class: 'places-master-sub-text' }, `${ind.typeLabel} · ${statusText}`),
            ),
          ),
          renderDetail: () => {
            const indLines = ind.stations.length ? (linePanel?.linesForStations(stationTargets(ind.stations)) ?? []) : [];
            const head = h(
              'div',
              { class: 'places-detail-head' },
              h(
                'div',
                {},
                h('span', { class: 'places-detail-title' }, name),
                h('span', { class: 'places-detail-sub' }, `${ind.typeLabel} · ${statusText}`),
              ),
              h(
                'span',
                { class: 'places-detail-actions' },
                indLines.length
                  ? h(
                      'button',
                      {
                        type: 'button',
                        class: 'btn sm places-lines-btn',
                        onclick: () => {
                          linePanel?.openForPlace(name, stationTargets(ind.stations));
                        },
                      },
                      ui(`线路（${indLines.length}）`, `Lines (${indLines.length})`),
                    )
                  : null,
                h(
                  'button',
                  {
                    type: 'button',
                    class: 'btn sm',
                    onclick: () => {
                      focusPlacePoint(ind.index);
                      renderPlacesPanel();
                    },
                  },
                  ui('定位产业', 'Focus'),
                ),
              ),
            );
            const sections: HTMLElement[] = [head];
            const visibleCatchment = visibleDirect.filter(l => l.evidence === 'catchment');
            const visibleNearby = visibleDirect.filter(l => l.evidence !== 'catchment');
            if (visibleCatchment.length) {
              sections.push(h(
                'div',
                { class: 'places-detail-group' },
                h('div', { class: 'places-detail-sec' }, ui(`覆盖范围内（${visibleCatchment.length}）`, `In catchment (${visibleCatchment.length})`)),
                ...visibleCatchment.map(l => renderStationRow(l.station)),
              ));
            }
            if (visibleNearby.length) {
              sections.push(h(
                'div',
                { class: 'places-detail-group' },
                h('div', { class: 'places-detail-sec' }, ui(`附近车站（${visibleNearby.length}）`, `Nearby stations (${visibleNearby.length})`)),
                ...visibleNearby.map(l => renderStationRow(l.station)),
              ));
            }
            if (visibleTransfer.length) {
              sections.push(h(
                'div',
                { class: 'places-detail-group' },
                h('div', { class: 'places-detail-sec' }, ui(`经仓库 / 线路中转（${visibleTransfer.length}）`, `Via warehouse / shuttle (${visibleTransfer.length})`)),
                ...visibleTransfer.map(renderTransferStationRow),
              ));
            }
            if (!visibleDirect.length && !visibleTransfer.length) {
              sections.push(h('div', { class: 'places-empty' }, ui('该产业附近尚未接入车站', 'No stations serving this industry yet')));
            }
            return sections;
          },
        });
      }
    } else {
      if (standalone.length) {
        const key = 'extra:hubs';
        options.push({
          key,
          renderRow: () => h(
            'button',
            {
              type: 'button',
              role: 'option',
              class: 'places-master-item',
              'data-master-key': key,
              'aria-selected': String(placeMasterKey === key),
              onclick: () => { selectPlaceMaster(key); },
            },
            h(
              'span',
              { class: 'places-master-top' },
              h('span', { class: 'places-master-name' }, ui('独立中转车站', 'Standalone hubs')),
              h('span', { class: 'places-master-count' }, String(standalone.length)),
            ),
          ),
          renderDetail: () => [
            h(
              'div',
              { class: 'places-detail-group' },
              h('div', { class: 'places-detail-sec' }, ui(`独立中转车站（${standalone.length}）`, `Standalone hubs (${standalone.length})`)),
              ...standalone.map(s => {
                const city = s.inferredTownIndex !== null ? placeCityByIndex.get(s.inferredTownIndex) : undefined;
                const sub = city
                  ? ui(`最近城市：${city.point.name}（推测）`, `Nearest city: ${city.point.name} (est.)`)
                  : undefined;
                return renderStationRow(s, sub);
              }),
            ),
          ],
        });
      }
      if (warehouses.length) {
        const key = 'extra:warehouses';
        options.push({
          key,
          renderRow: () => h(
            'button',
            {
              type: 'button',
              role: 'option',
              class: 'places-master-item',
              'data-master-key': key,
              'aria-selected': String(placeMasterKey === key),
              onclick: () => { selectPlaceMaster(key); },
            },
            h(
              'span',
              { class: 'places-master-top' },
              h('span', { class: 'places-master-name' }, ui('仓库', 'Warehouses')),
              h('span', { class: 'places-master-count' }, String(warehouses.length)),
            ),
          ),
          renderDetail: () => [
            h(
              'div',
              { class: 'places-detail-group' },
              h('div', { class: 'places-detail-sec' }, ui(`仓库（${warehouses.length}）`, `Warehouses (${warehouses.length})`)),
              ...warehouses.map(wh => {
                const sub = wh.stations.length
                  ? (wh.directStations.length ? '' : ui('附近：', 'Nearby: '))
                    + wh.stations.map(s => placeDisplayName(s.point)).join(ui('、', ', '))
                  : undefined;
                return h(
                  'button',
                  {
                    type: 'button',
                    class: 'places-row' + (placeActiveIndex === wh.index ? ' active' : ''),
                    onclick: () => {
                      focusPlacePoint(wh.index);
                      renderPlacesPanel();
                    },
                  },
                  h('span', { class: 'places-mode-badge warehouse' }, ui('仓', 'W')),
                  sub
                    ? h(
                        'span',
                        { class: 'places-row-main' },
                        h('span', { class: 'places-row-name' }, placeDisplayName(wh.point)),
                        h('span', { class: 'places-row-sub' }, sub),
                      )
                    : h('span', { class: 'places-row-name' }, placeDisplayName(wh.point)),
                  h('span', { class: 'places-row-meta' }, wh.stations.length ? ui(`${wh.stations.length} 站`, `${wh.stations.length} st`) : ''),
                );
              }),
            ),
          ],
        });
      }
      if (landmarks.length) {
        const key = 'extra:landmarks';
        options.push({
          key,
          renderRow: () => h(
            'button',
            {
              type: 'button',
              role: 'option',
              class: 'places-master-item',
              'data-master-key': key,
              'aria-selected': String(placeMasterKey === key),
              onclick: () => { selectPlaceMaster(key); },
            },
            h(
              'span',
              { class: 'places-master-top' },
              h('span', { class: 'places-master-name' }, ui('地标', 'Landmarks')),
              h('span', { class: 'places-master-count' }, String(landmarks.length)),
            ),
          ),
          renderDetail: () => [
            h(
              'div',
              { class: 'places-detail-group' },
              h('div', { class: 'places-detail-sec' }, ui(`地标（${landmarks.length}）`, `Landmarks (${landmarks.length})`)),
              ...landmarks.map(o => h(
                'button',
                {
                  type: 'button',
                  class: 'places-row' + (placeActiveIndex === o.index ? ' active' : ''),
                  onclick: () => {
                    focusPlacePoint(o.index);
                    renderPlacesPanel();
                  },
                },
                h('span', { class: 'places-mode-badge other' }, ui('标', 'L')),
                h('span', { class: 'places-row-name' }, placeDisplayName(o.point)),
                h('span', { class: 'places-row-meta' }, facilityKind(o.point)),
              )),
            ),
          ],
        });
      }
      if (otherFacs.length) {
        const key = 'extra:others';
        options.push({
          key,
          renderRow: () => h(
            'button',
            {
              type: 'button',
              role: 'option',
              class: 'places-master-item',
              'data-master-key': key,
              'aria-selected': String(placeMasterKey === key),
              onclick: () => { selectPlaceMaster(key); },
            },
            h(
              'span',
              { class: 'places-master-top' },
              h('span', { class: 'places-master-name' }, ui('维护与其他设施', 'Depots & other')),
              h('span', { class: 'places-master-count' }, String(otherFacs.length)),
            ),
          ),
          renderDetail: () => [
            h(
              'div',
              { class: 'places-detail-group' },
              h('div', { class: 'places-detail-sec' }, ui(`维护与其他设施（${otherFacs.length}）`, `Depots & other (${otherFacs.length})`)),
              ...otherFacs.map(o => h(
                'button',
                {
                  type: 'button',
                  class: 'places-row' + (placeActiveIndex === o.index ? ' active' : ''),
                  onclick: () => {
                    focusPlacePoint(o.index);
                    renderPlacesPanel();
                  },
                },
                h('span', { class: 'places-mode-badge other' }, ui('设', 'F')),
                h('span', { class: 'places-row-name' }, placeDisplayName(o.point)),
                h('span', { class: 'places-row-meta' }, facilityKind(o.point)),
              )),
            ),
          ],
        });
      }
    }

    if (!options.some(o => o.key === placeMasterKey)) {
      placeMasterKey = options[0]?.key ?? null;
    }
    placeMasterKeys = options.map(o => ({ key: o.key, focusIndex: o.focusIndex }));
    placeDetailRenderers = new Map(options.map(o => [o.key, o.renderDetail]));
    const active = options.find(o => o.key === placeMasterKey) ?? null;

    placesMaster.replaceChildren(
      ...(options.length ? options.map(o => o.renderRow()) : [h('div', { class: 'places-empty' }, ui('无匹配项', 'No matches'))]),
    );
    placesDetail.replaceChildren(
      ...(active ? active.renderDetail() : [h('div', { class: 'places-empty' }, ui('没有可显示的地点', 'No places to show'))]),
    );
  }

  function stepPlaceMaster(delta: number): void {
    if (!placeMasterKeys.length) return;
    const wasInMaster = placesMaster.contains(document.activeElement);
    const currentIdx = placeMasterKeys.findIndex(o => o.key === placeMasterKey);
    const nextIdx = currentIdx < 0
      ? 0
      : (currentIdx + delta + placeMasterKeys.length) % placeMasterKeys.length;
    const next = placeMasterKeys[nextIdx];
    selectPlaceMaster(next.key);
    const activeEl = placesMaster.querySelector<HTMLElement>('[aria-selected="true"]');
    activeEl?.scrollIntoView({ block: 'nearest' });
    if (wasInMaster) activeEl?.focus({ preventScroll: true });
  }

  for (const tabBtn of placesTabs) {
    tabBtn.onclick = () => {
      placeTab = tabBtn.dataset.placesTab as PlaceTab;
      placeMasterKey = null;
      renderPlacesPanel();
    };
  }
  placesSearch.oninput = () => {
    placeQuery = placesSearch.value;
    renderPlacesPanel();
  };
  placesSearch.addEventListener('keydown', e => {
    if (e.key === 'Escape' && placeQuery) {
      e.preventDefault();
      placeQuery = '';
      placesSearch.value = '';
      renderPlacesPanel();
    } else if (e.key === 'ArrowDown') {
      e.preventDefault();
      stepPlaceMaster(1);
    } else if (e.key === 'ArrowUp') {
      e.preventDefault();
      stepPlaceMaster(-1);
    } else if (e.key === 'Enter') {
      const firstRow = placesDetail.querySelector<HTMLButtonElement>('.places-row');
      if (firstRow) {
        e.preventDefault();
        firstRow.click();
      } else {
        const active = placeMasterKeys.find(o => o.key === placeMasterKey);
        if (active?.focusIndex !== undefined) {
          e.preventDefault();
          focusPlacePoint(active.focusIndex);
          renderPlacesPanel();
        }
      }
    }
  });
  placesMaster.addEventListener('keydown', e => {
    if (e.key === 'ArrowDown') {
      e.preventDefault();
      stepPlaceMaster(1);
    } else if (e.key === 'ArrowUp') {
      e.preventDefault();
      stepPlaceMaster(-1);
    } else if (e.key === 'Enter') {
      const focusedKey = (e.target instanceof HTMLElement ? e.target.closest<HTMLElement>('[data-master-key]')?.dataset.masterKey : undefined) || placeMasterKey;
      const active = placeMasterKeys.find(o => o.key === focusedKey);
      if (active) {
        selectPlaceMaster(active.key);
        if (active.focusIndex !== undefined) {
          e.preventDefault();
          focusPlacePoint(active.focusIndex);
        }
      }
    }
  });
  placesSearchClear.onclick = () => {
    placeQuery = '';
    placesSearch.value = '';
    renderPlacesPanel();
    placesSearch.focus();
  };

  const popovers = $$<HTMLDetailsElement>('.map-popover');
  const layerMenu = $<HTMLDetailsElement>('#layer-menu');
  const persistentDockPanels = new Set<HTMLDetailsElement>([placesMenu, layerMenu]);
  function closePopovers(): void {
    for (const panel of popovers) panel.open = false;
  }
  function closeTransientPopovers(): void {
    for (const panel of popovers) {
      if (!persistentDockPanels.has(panel)) panel.open = false;
    }
  }
  linePanel = createLinePanel(view, { closePopovers });
  placesMenu.addEventListener('toggle', () => {
    if (placesMenu.open) {
      linePanel?.collapse();
      renderPlacesPanel();
      if (window.matchMedia('(pointer: fine)').matches) placesSearch.focus();
    }
  });
  layerMenu.addEventListener('toggle', () => {
    if (layerMenu.open) linePanel?.collapse();
  });
  document.addEventListener('pointerdown', e => {
    if (!(e.target as Element | null)?.closest('.map-popover, #site-language')) closeTransientPopovers();
  });
  document.addEventListener('keydown', e => {
    if (e.defaultPrevented || e.key !== 'Escape' || $('#viewer').hidden) return;
    if (document.querySelector('dialog[open]')) return;
    const panel = popovers.find(p => p.open);
    if (panel) {
      closePopovers();
      panel.querySelector('summary')?.focus();
      return;
    }
    linePanel?.handleEscape();
  });

  const infraMenu = $<HTMLDetailsElement>('#infra-menu');
  async function updateInfraMenu(): Promise<void> {
    if (!infraMenu.open) return;
    const { infrastructure = {} } = await loadCatalog();
    const filters = Object.fromEntries(
      [...infraMenu.querySelectorAll<HTMLInputElement | HTMLSelectElement>('[name]')].map(input => [input.name, input.value]),
    );
    const cards = menuAssets(infrastructure, filters).map(asset => {
      const period = [
        asset.yearFrom && asset.yearFrom > 0 && ui(`${asset.yearFrom} 年起`, `from ${asset.yearFrom}`),
        asset.yearTo && asset.yearTo > 0 && ui(`至 ${asset.yearTo} 年前`, `before ${asset.yearTo}`),
      ].filter(Boolean).join(ui('，', ', '));
      const initialLabel = asset.initialModule && infrastructure[asset.initialModule] ? infrastructureLabel(infrastructure[asset.initialModule], view.dictionary) : undefined;
      return h(
        'div',
        {},
        h('img', { src: asset.plan, alt: '', loading: 'lazy' }),
        h('span', {}, infrastructureLabel(asset, view.dictionary), h('small', {}, period)),
        initialLabel ? h('small', { class: 'initial-module' }, ui('初始模块 · ', 'Initial module · ') + initialLabel) : null,
      );
    });
    infraMenu.querySelector('.infra-list')!.replaceChildren(...(cards.length ? cards : [ui('没有符合条件的设施', 'No facilities match these filters')]));
  }
  infraMenu.addEventListener('toggle', () => { void updateInfraMenu(); });
  infraMenu.addEventListener('input', () => { void updateInfraMenu(); });

  function showMap(map: MapData, defaultCamera?: MapCamera): void {
    view.setMap(map);
    linePanel?.setRoutes(map.routes);
    syncControlMetrics();
    updateOrientation(true);
    updateTerrainKeys();
    layerBox('houses').disabled = !map.townBlocks?.length;
    const hasIsland = view.plannedSites.some(p => p.landmark?.id === 'lighthouse' && p.plan);
    for (const layer of ['islandTerrain', 'islandStructure']) {
      (layerBox(layer).closest('label') as HTMLElement).hidden = !hasIsland;
    }
    const at = location.hash.match(/^#@(-?[\d.]+),(-?[\d.]+),([\d.]+)(?:,(-?\d+(?:\.\d+)?))?$/);
    const linkedCamera = at && { cx: +at[1], cy: +at[2], z: +at[3], angle: Number(at[4] || 0) };
    const camera = linkedCamera && linkedCamera.z > 0 && Object.values(linkedCamera).every(Number.isFinite)
      ? linkedCamera : defaultCamera;
    if (camera) view.setCamera(camera.cx, camera.cy, camera.z, camera.angle);
    updatePlaceMenus('');
    const info = $('#info');
    info.textContent = ui('点选城市、设施或水域可查看信息，放大可看建筑细节', 'Select a city, facility, or body of water for details. Zoom in to see buildings.');
    clearTimeout(infoTimer);
    infoTimer = setTimeout(() => {
      if (info.textContent === ui('点选城市、设施或水域可查看信息，放大可看建筑细节', 'Select a city, facility, or body of water for details. Zoom in to see buildings.')) info.textContent = '';
    }, 5000);
  }

  function updatePlaceMenus(industry: string): void {
    const label = view.map!.cities.length ? ui('定位城市或设施', 'Find a city or facility') : ui('定位设施', 'Find a facility');
    placesSummary.textContent = label;
    placesSummary.setAttribute('aria-label', label);
    rebuildPlaceDirectory();
    placeQuery = '';
    placesSearch.value = '';
    placeCityFilter = 'all';
    placeIndustryFilter = 'all';
    placeIndustryType = '';
    placeActiveIndex = null;
    placeMasterKey = null;
    placeTab = placeDirectory.cities.length ? 'city' : placeDirectory.industries.length ? 'industry' : 'extra';
    renderPlacesPanel();
    const coll = new Intl.Collator(locale);
    industryKindSelect.replaceChildren(new Option(ui('全部产业', 'All industries'), ''));
    const types = new Map(
      view.points
        .filter((p): p is MapPoint & { industry: string } => !!p.industry)
        .map(p => [p.industry, p.typeName || p.resourceId || p.industry]),
    );
    for (const [id, typeLabel] of [...types].sort((a, b) => coll.compare(a[1], b[1]))) {
      industryKindSelect.add(new Option(typeLabel, id));
    }
    industryKindSelect.value = industry;
  }

  // ---- local save: delegate extraction through host adapter, preview, publish
  let local: LocalSession | null = null;
  let activeLoad: SaveLoadTask | null = null;
  function cancelTerrain(): void {
    local?.terrainTask?.cancel();
    if (local) {
      delete local.terrainTask;
      delete local.refreshTerrainCard;
    }
  }

  let pendingPublications = 0;
  let pendingLanguage: string | null = null;

  function confirmReplaceLocal(): boolean {
    if (local && !local.remote && !local.published) {
      if (local.map && !confirm(ui('打开其他存档会替换当前未发布的预览。继续吗？', 'Replace the current unpublished preview with another save?'))) return false;
      if (activeLoad && !local.choices && !confirm(ui('正在读取当前存档。停止读取并打开其他存档吗？', 'Stop reading this save and open another one?'))) return false;
    }
    return true;
  }

  function warnBeforeUnload(e: BeforeUnloadEvent): void {
    e.preventDefault();
    e.returnValue = '';
  }

  const publishDetails = $<HTMLDetailsElement>('#publish');
  const publishForm = $<HTMLFormElement>('#publish-form');
  const publishTitle = publishForm.elements.namedItem('title') as HTMLInputElement;
  const publishAuthor = publishForm.elements.namedItem('author') as HTMLInputElement;
  const publishListed = publishForm.elements.namedItem('listed') as HTMLInputElement;
  const publishDefaultCamera = publishForm.elements.namedItem('defaultCamera') as HTMLInputElement;
  const coverSource = publishForm.elements.namedItem('coverSource') as HTMLSelectElement;
  const publishButton = publishForm.querySelector('[type=submit]') as HTMLButtonElement;
  const coverFileInput = $<HTMLInputElement>('#cover-file');

  function startPreview(input: SaveInput, name: string, options?: { confirmed?: boolean }): void {
    if (!options?.confirmed && !confirmReplaceLocal()) return;
    let cancelTarget: CancelTarget | null = null;
    if (location.pathname === '/local' && local?.cancelTarget) cancelTarget = local.cancelTarget;
    else {
      const preview = local?.map && !local.published ? local : null;
      const here = location.pathname + location.search + location.hash;
      rememberLocalView();
      cancelTarget = {
        back: location.pathname !== '/local',
        path: location.pathname === '/local' && !preview ? '/' : here,
        entry: history.state,
        preview,
      };
    }
    window.removeEventListener('beforeunload', warnBeforeUnload);
    cancelTerrain();
    activeLoad?.cancel();
    activeLoad = null;
    publishForm.reset();
    publishTitle.setCustomValidity('');
    const remote = !!(input as { modhubUrl?: string }).modhubUrl;
    const id = Array.from(crypto.getRandomValues(new Uint32Array(2))).join('-');
    const session: LocalSession = local = {
      id,
      input,
      name,
      remote,
      cancelTarget,
      map: null,
      published: null,
      status: [remote ? ui('正在获取 Mod Hub 存档', 'Fetching Mod Hub save') : ui('正在打开存档', 'Opening save'), null],
    };
    if (!remote) window.addEventListener('beforeunload', warnBeforeUnload);
    host.navigate('/local', location.pathname === '/local', { id });
    const report = (text: string, fraction: number | null = null, error?: boolean): void => {
      if (local !== session) return;
      local.status = [text, fraction, error];
      if (error) {
        local.cancelTarget = null;
        window.removeEventListener('beforeunload', warnBeforeUnload);
      }
      if (location.pathname === '/local') {
        overlay(local.name, text, fraction, error);
        $('#ov-cancel').hidden = !local.cancelTarget;
      }
    };
    const task: SaveLoadTask = host.openSave(input, {
      onSourceName(sourceName: string) {
        if (activeLoad !== task || local !== session) return;
        local.name = sourceName;
        if (location.pathname === '/local') renderLocal();
      },
      onChoices(choices: string[]) {
        if (activeLoad !== task || local !== session) return;
        window.removeEventListener('beforeunload', warnBeforeUnload);
        local.choices = choices;
        report(ui('请选择要预览的存档', 'Choose a save to preview'), null);
        if (location.pathname === '/local') renderLocal();
      },
      onProgress(progress: string, fraction: number | null) {
        if (activeLoad !== task || local !== session) return;
        report(progress, fraction);
      },
      onError(error: string) {
        if (activeLoad !== task || local !== session) return;
        activeLoad = null;
        local.cancelTarget = null;
        const text = englishSite
          ? (/^Could not /i.test(error) ? error : 'Could not open save: ' + error)
          : '读取失败：' + error;
        report(text, null, true);
      },
      onTerrain(estimate) {
        if (local !== session || session.terrainTask !== task || !session.map) return;
        delete session.terrainTask;
        session.map.terrainInference = estimate;
        if (session.snapshot) session.snapshot.terrainInference = estimate;
        session.refreshTerrainCard?.();
        delete session.refreshTerrainCard;
        if (location.pathname !== '/local' || history.state?.id !== session.id) return;
        if (session.saved && session.snapshot) {
          try { history.replaceState({ ...history.state, snapshot: session.snapshot }, ''); } catch { /* Keep the live result. */ }
        }
      },
      onResult(map: MapData, snapshot?: MapSnapshot, terrainPending?: boolean) {
        if (activeLoad !== task || local !== session) return;
        activeLoad = null;
        local.cancelTarget = null;
        local.map = map;
        if (terrainPending) session.terrainTask = task;
        if (!remote) openedLocalSave(local.map.sourceSha256);
        local.snapshot = snapshot;
        if (location.pathname === '/local') {
          $('#ov-cancel').hidden = true;
          void dictionaryReady.then(() => {
            if (location.pathname === '/local') renderLocal();
          });
        } else if (['/', '/mine', '/community'].includes(location.pathname)) {
          $('#resume-local').hidden = false;
        }
      },
    });
    activeLoad = task;
  }

  // The preview Blob belongs to this browser history entry, including across reloads.
  // Keep frequent camera and form edits separate from the map-sized snapshot.
  const SHARED_RELOAD_KEY = 'tf3.reload.shared';
  const LOCAL_RELOAD_KEY = 'tf3.reload.local';
  const viewControls = $$<HTMLInputElement | HTMLSelectElement>(
    '[data-layer], [data-marker-group], #industryKind, #climate, #industry-style, #export-form select, #infra-menu [name], #share-camera',
  );
  function controlKey(control: HTMLInputElement | HTMLSelectElement): string {
    return control.id || control.dataset.layer || control.name;
  }
  function snapshotControls(): Record<string, string | boolean> {
    return Object.fromEntries(viewControls.map(control => [
      controlKey(control),
      control instanceof HTMLInputElement && control.type === 'checkbox' ? control.checked : control.value,
    ]));
  }
  function restoreControls(controls?: Record<string, string | boolean>): void {
    const resolved = migrateAnnotationControls(controls);
    if (!resolved) return;
    for (const control of viewControls) {
      if (control.disabled && !control.closest('#marker-options')) continue;
      const key = controlKey(control);
      if (!Object.hasOwn(resolved, key)) continue;
      const value = resolved[key];
      if (typeof value === 'boolean' && control instanceof HTMLInputElement) {
        if (control.checked === value) continue;
        control.checked = value;
      } else if (typeof value === 'string' && control.value !== value) {
        if (control instanceof HTMLSelectElement && ![...control.options].some(option => option.value === value)) continue;
        control.value = value;
      } else continue;
      control.dispatchEvent(new Event('change', { bubbles: true }));
    }
    // Restoring #industryKind triggers its onchange which checks the industry layer; re-apply explicit industry state.
    if (typeof resolved.industry === 'boolean' && layerBox('industry').checked !== resolved.industry) {
      layerBox('industry').checked = resolved.industry;
      view.draw();
    }
  }
  function restoreMetaExpanded(expanded?: boolean): void {
    $('#meta-toggle').setAttribute('aria-expanded', String(Boolean(expanded)));
  }
  function saveSharedReloadState(id: string): void {
    const state: SharedReloadState = {
      id,
      controls: snapshotControls(),
      panel: popovers.find(p => p.open)?.id,
      metaExpanded: $('#meta-toggle').getAttribute('aria-expanded') === 'true',
    };
    try { sessionStorage.setItem(SHARED_RELOAD_KEY, JSON.stringify(state)); } catch {}
  }
  function consumeSharedReloadState(id: string): SharedReloadState | null {
    try {
      const raw = sessionStorage.getItem(SHARED_RELOAD_KEY);
      if (!raw) return null;
      sessionStorage.removeItem(SHARED_RELOAD_KEY);
      const parsed = JSON.parse(raw) as SharedReloadState;
      return parsed?.id === id ? parsed : null;
    } catch {
      return null;
    }
  }
  function saveLocalReloadPanel(id: string, panel?: string): void {
    try {
      if (panel) sessionStorage.setItem(LOCAL_RELOAD_KEY, JSON.stringify({ id, panel }));
      else sessionStorage.removeItem(LOCAL_RELOAD_KEY);
    } catch {}
  }
  function consumeLocalReloadPanel(id: string): string | undefined {
    try {
      const raw = sessionStorage.getItem(LOCAL_RELOAD_KEY);
      if (!raw) return undefined;
      sessionStorage.removeItem(LOCAL_RELOAD_KEY);
      const parsed = JSON.parse(raw) as { id?: string; panel?: string };
      return parsed?.id === id ? parsed.panel : undefined;
    } catch {
      return undefined;
    }
  }
  function rememberLocalView(): void {
    if (!local?.map || local.map !== view.map || location.pathname !== '/local') return;
    const state: LocalDraftState = {
      controls: snapshotControls(),
      metaExpanded: $('#meta-toggle').getAttribute('aria-expanded') === 'true',
      angle: view.angle,
      camera: view.framing || [view.cx, view.cy, view.z],
      title: publishTitle.value,
      author: publishAuthor.value,
      listed: publishListed.checked,
      useDefaultCamera: publishDefaultCamera.checked,
      coverSource: coverSource.value,
    };
    local.draft = state;
    if (local.saved) try { sessionStorage.setItem('tf3.view.' + local.id, JSON.stringify(state)); } catch {}
  }
  for (const control of viewControls) {
    control.addEventListener('change', () => { if (location.pathname === '/local') rememberLocalView(); });
    if (control instanceof HTMLInputElement && control.type !== 'checkbox') {
      control.addEventListener('input', () => { if (location.pathname === '/local') rememberLocalView(); });
    }
  }
  $('#meta-toggle').addEventListener('change', rememberLocalView);
  publishForm.addEventListener('input', rememberLocalView);

  function saveLocalEntry(): void {
    if (!local) return;
    const { id, name, input, snapshot } = local;
    const modhubUrl = input && 'modhubUrl' in input ? input.modhubUrl : undefined;
    if (snapshot) {
      try {
        history.replaceState({ id, name, modhubUrl, snapshot }, '');
        local.saved = true;
        window.removeEventListener('beforeunload', warnBeforeUnload);
        return;
      } catch { /* The current browser may limit session history storage. */ }
    }
    toast(ui('浏览器未能保存预览，刷新后需要重新选择存档。', 'Your browser could not store this preview. Choose the save again after refreshing.'));
  }

  async function restoreLocal(entry: LocalHistoryState | null): Promise<void> {
    cancelTerrain();
    activeLoad?.cancel(); activeLoad = null;
    window.removeEventListener('beforeunload', warnBeforeUnload);
    local = null;
    if (!entry?.snapshot && !(entry?.payload instanceof Blob)) {
      host.navigate('/', true);
      toast(ui('没有可恢复的本地预览，请重新选择存档。', 'No local preview to restore. Choose your save again.'), 6000);
      return;
    }
    const { id, name = ui('本地预览', 'Local preview'), modhubUrl } = entry;
    if (entry.draft && location.pathname === '/local') {
      const { draft: _consumed, ...cleanEntry } = entry;
      try { history.replaceState(cleanEntry, ''); } catch {}
    }
    const current: LocalSession = local = {
      id,
      name,
      snapshot: entry.snapshot,
      payload: entry.payload,
      draft: entry.draft,
      uploadCover: entry.uploadCover,
      saved: true,
      remote: !!modhubUrl,
      cancelTarget: null,
      input: { modhubUrl },
      map: null,
      published: null,
      status: [ui('正在恢复本地预览', 'Restoring local preview'), null],
    };
    publishForm.reset();
    publishTitle.setCustomValidity('');
    renderLocal();
    try {
      const [map] = await Promise.all([
        entry.snapshot
          ? readSnapshot(entry.snapshot)
          : decodeMap(new Uint8Array(await entry.payload!.arrayBuffer())),
        dictionaryReady,
      ]);
      current.map = map;
    } catch {
      if (local === current) {
        local = null;
        if (location.pathname === '/local') {
          host.navigate('/', true);
          toast(ui('本地预览无法恢复，请重新选择存档。', 'Could not restore the local preview. Choose your save again.'), 6000);
        }
      }
      return;
    }
    if (local === current && location.pathname === '/local') renderLocal();
  }

  function readingNotes(map: MapData | null): HTMLElement[] {
    return map?.warnings?.length
      ? [h('details', {}, h('summary', {}, ui('地图读取提示', 'Loading notes')), map.warnings.map(w => h('p', { class: 'warn' }, englishSite ? englishReaderMessage(w) : w)))]
      : [];
  }

  function openRecoveredPublication(previewId: string, mapId: string): void {
    if (local?.id === previewId) {
      cancelTerrain();
      activeLoad?.cancel();
      activeLoad = null;
      local = null;
      clearCover();
      if (pendingPublications === 0) window.removeEventListener('beforeunload', warnBeforeUnload);
    }
    try { sessionStorage.removeItem('tf3.view.' + previewId); } catch {}
    host.navigate('/m/' + mapId, true);
  }

  function renderLocal(): void {
    const entry = history.state as LocalHistoryState | null;
    const recovered = entry?.id && mine.all().find(map => map.previewId === entry.id);
    if (recovered) {
      openRecoveredPublication(entry.id, recovered.id);
      return;
    }
    if (!local || local.id !== entry?.id) {
      void restoreLocal(entry);
      return;
    }
    if (local.published) {
      host.navigate('/m/' + local.published.id, true);
      return;
    }
    host.showPage('viewer');
    document.title = local.name.replace(/\.sav$/i, '') + ui(' · 本地预览 · 狂热运输3存档查看器', ' · Local preview · Transport Fever 3 Save Viewer');
    $('#share').hidden = true;
    $('#v-actions').replaceChildren();
    if (!local.map) {
      host.setMapHeading(local.name, local.remote ? ui('Mod Hub 预览', 'Mod Hub preview') : ui('本地预览 · 尚未发布', 'Local preview · Unpublished'));
      publishDetails.hidden = true;
      view.map = null;
      view.draw();
      overlay(local.name, ...local.status);
      $('#ov-cancel').hidden = !local.cancelTarget;
      if (local.choices) {
        const picker = $<HTMLSelectElement>('#ov-choices');
        picker.replaceChildren(new Option(ui('选择存档…', 'Choose a save…'), ''), ...local.choices.map((name, i) => new Option(name, String(i))));
        picker.hidden = $('#ov-cancel').hidden = false;
        $('#ov-bar').hidden = true;
      }
      return;
    }
    overlay();
    const session = local;
    const s = summarize(local.map);
    host.setMapHeading(
      local.name,
      buildMapHeading({
        kind: local.remote ? 'modhub' : 'local',
        title: local.name,
        stats: s,
        map: local.map,
        onTerrainReady: session.terrainTask ? refresh => { session.refreshTerrainCard = refresh; } : undefined,
        notes: readingNotes(local.map),
        locale,
        fmtDate,
        onToast: toast,
        onClose: () => host.closeMapDetails(),
      }),
    );
    if (view.map !== local.map) {
      const largest = local.map.cities.reduce((best, city) => !best || city.buildings > best.buildings ? city : best, null as (typeof local.map.cities)[number] | null);
      publishTitle.value ||= [largest?.name || ui('交通地图', 'Transport map'), s.date?.slice(0, 4)].filter(Boolean).join(' · ');
      let sessionDraft: LocalDraftState | null = null;
      try {
        publishAuthor.value ||= localStorage.getItem('tf3.author') || '';
        sessionDraft = JSON.parse(sessionStorage.getItem('tf3.view.' + local.id) || 'null') as LocalDraftState | null;
      } catch { /* The map remains usable if browser storage is disabled. */ }
      const state = sessionDraft ?? local.draft;
      const reopenPanel = consumeLocalReloadPanel(local.id) ?? local.draft?.panel;
      showMap(local.map);
      if (state) {
        publishTitle.value = state.title;
        publishAuthor.value = state.author;
        publishListed.checked = state.listed;
        publishDefaultCamera.checked = state.useDefaultCamera ?? false;
        coverSource.value = state.coverSource === 'view' || state.coverSource === 'upload'
          ? state.coverSource : 'whole';
        restoreControls(state.controls);
        restoreMetaExpanded(state.metaExpanded);
        view.angle = normalizeAngle(state.angle ?? (state.turns ?? 0) * 90);
        updateOrientation();
        if (Array.isArray(state.camera)) view.setCamera(...state.camera);
        else if (state.camera === 'cover' || state.camera === 'contain') view.fit(state.camera);
      }
      if (!local.saved) saveLocalEntry();
      publishDetails.hidden = local.remote;
      if (reopenPanel) {
        const panel = popovers.find(p => p.id === reopenPanel && !p.hidden);
        if (panel) {
          if (panel === publishDetails && coverSource.value === 'view') view.paint();
          panel.open = true;
        }
      }
      rememberLocalView();
    }
    publishDetails.hidden = local.remote;
    if (local.remote) {
      const modhubUrl = local.input && 'modhubUrl' in local.input ? local.input.modhubUrl : undefined;
      if (modhubUrl) {
        $('#v-actions').append(h('a', { class: 'btn modhub-source', href: modhubUrl, target: '_blank', rel: 'noopener' }, ui('前往 Mod Hub 原页分享', 'Share on Mod Hub')));
      }
      return;
    }
    $('#publish-note').textContent = ui('只上传解析后的地图数据，不上传原始存档。', 'Only the extracted map data will be uploaded. Your original save stays on this device.');
  }

  let coverTimer: ReturnType<typeof setTimeout> | undefined;
  let coverVersion = 0;
  let coverUrl: string | null = null;
  let readyCover: Blob | null = null;

  function clearCover(): void {
    clearTimeout(coverTimer);
    coverVersion++;
    readyCover = null;
    const preview = $<HTMLImageElement>('#cover-preview');
    preview.hidden = true;
    preview.removeAttribute('src');
    if (coverUrl) URL.revokeObjectURL(coverUrl);
    coverUrl = null;
  }

  async function prepareCover(file?: File): Promise<void> {
    clearCover();
    const current = local, version = coverVersion, source = coverSource.value;
    const uploading = source === 'upload', status = $('#cover-status');
    $('#cover-upload').hidden = !uploading;
    publishButton.disabled = true;
    status.hidden = false;
    status.textContent = ui('正在生成封面…', 'Generating cover…');
    if (!current?.map || current.map !== view.map) return;
    if (uploading && file) {
      current.uploadCover = null;
      if (current.saved && (history.state as LocalHistoryState | null)?.id === current.id) {
        try { history.replaceState({ ...(history.state as Record<string, unknown>), uploadCover: null }, ''); } catch {}
      }
    }
    if (uploading && !file && !current.uploadCover) {
      status.textContent = ui('请选择一张 PNG、JPEG 或 WebP 图片。', 'Choose a PNG, JPEG, or WebP image.');
      return;
    }
    try {
      let blob = current.uploadCover ?? null;
      if (!uploading) blob = await view.thumbnail(source === 'whole');
      else if (file) blob = await photoCover(file);
      if (version !== coverVersion || local !== current || view.map !== current.map || !blob) return;
      if (uploading && file) {
        current.uploadCover = blob;
        if (current.saved && (history.state as LocalHistoryState | null)?.id === current.id) {
          try { history.replaceState({ ...(history.state as Record<string, unknown>), uploadCover: blob }, ''); } catch { /* Keep the cover in memory. */ }
        }
      }
      readyCover = blob;
      coverUrl = URL.createObjectURL(blob);
      const preview = $<HTMLImageElement>('#cover-preview');
      preview.src = coverUrl;
      preview.hidden = false;
      status.hidden = true;
      publishButton.disabled = !!current.publishing;
      rememberLocalView();
    } catch (err: unknown) {
      if (version === coverVersion) status.textContent = (err instanceof Error && err.message) || ui('无法生成封面，请重新选择。', 'Could not generate the cover. Choose another image or view.');
    }
  }

  publishDetails.addEventListener('toggle', () => {
    if (publishDetails.open) void prepareCover();
    else clearCover();
  });
  coverSource.onchange = () => { void prepareCover(); };
  coverFileInput.onchange = e => {
    const input = e.target as HTMLInputElement;
    const file = input.files?.[0];
    if (file) void prepareCover(file);
    input.value = '';
  };

  publishForm.onsubmit = async e => {
    e.preventDefault();
    const current = local, btn = publishButton;
    if (btn.disabled || current?.publishing || !current?.map || !readyCover || !validTitle(publishTitle)) return;
    const existing = mine.all().find(map => map.previewId === current.id);
    if (existing) {
      openRecoveredPublication(current.id, existing.id);
      return;
    }
    const thumb = readyCover;
    const sourceName = current.name, authorName = publishAuthor.value;
    const { cx, cy, z, angle } = view;
    const meta = new TextEncoder().encode(JSON.stringify({
      title: publishTitle.value.trim(),
      author: authorName,
      listed: publishListed.checked,
      sourceName,
      defaultCamera: publishDefaultCamera.checked ? { cx, cy, z, angle } : undefined,
    }));
    const note = (text: string) => { if (local === current) $('#publish-note').textContent = text; };
    let publishedOk = false;
    let uploading = true;
    current.publishing = true;
    pendingPublications++;
    window.addEventListener('beforeunload', warnBeforeUnload);
    btn.disabled = coverSource.disabled = coverFileInput.disabled = publishDefaultCamera.disabled = true;
    try {
      const pending = pendingPublicationFor(current.id);
      const onState = (state: 'queued' | 'running') => {
        if (uploading) {
          uploading = false;
          pendingPublications--;
          if (pendingPublications === 0 && (!local || local.saved)) window.removeEventListener('beforeunload', warnBeforeUnload);
        }
        note(publicationLabel(state));
      };
      let m = pending ? await awaitPublication(pending, onState, true) : null;
      let packedWhilePending = false;
      if (!m) {
        note(ui('正在打包地图数据…', 'Packing map data…'));
        packedWhilePending = !!current.terrainTask;
        const payload = await encodeMap(current.map, { sourceName });
        const head = new DataView(new ArrayBuffer(4));
        head.setUint32(0, meta.length, true);
        const metaLength = head.buffer.slice(0);
        head.setUint32(0, thumb.size, true);
        const body = new Blob([metaLength, meta, head.buffer, thumb, Uint8Array.from(payload)]);
        const job = await preparePublication(body, publishTitle.value.trim(), current.id, pending);
        const size = body.size;
        note(ui(`正在上传 ${fmtBytes(size)}…`, `Uploading ${fmtBytes(size)}…`));
        const submitted = await uploadPublication(body, job, !!pending, bytes => {
          if (bytes === null) note(ui('正在处理发布请求…', 'Processing publication…'));
          else {
            const percent = Math.min(100, Math.floor(bytes / size * 100));
            note(ui(`正在上传 ${fmtBytes(size)} · ${percent}%`, `Uploading ${fmtBytes(size)} · ${percent}%`));
          }
        });
        if ('token' in submitted) {
          onState('queued');
          m = await awaitPublication(submitted, onState);
        } else {
          m = submitted;
        }
      }
      if (!m) throw new PublicationPendingError(ui('暂时无法获取进度。', 'Could not check progress.'));
      try { localStorage.setItem('tf3.author', authorName); } catch {}
      if (local === current) cancelTerrain();
      // An estimate completed during upload is absent from the shared payload.
      if (packedWhilePending && current.map) delete current.map.terrainInference;
      current.published = m;
      current.snapshot = current.input = current.map = current.uploadCover = null;
      try { sessionStorage.removeItem('tf3.view.' + current.id); } catch {}
      if (local === current && location.pathname === '/local') {
        publishDetails.open = false;
        publishDetails.hidden = true;
        const camera = m.defaultCamera;
        sharedDefaultCamera = camera;
        history.replaceState(null, '', '/m/' + m.id + (camera ? '' : selectedCameraHash()));
        if (camera) view.setCamera(camera.cx, camera.cy, camera.z, camera.angle);
        sharedMapId = m.id;
        renderSharedHeader(m, true);
        pageVisit(location.pathname);
        viewedMap(m.id);
        toast(ui('发布成功', 'Map published'));
        host.onMapPublished?.();
      }
      publishedOk = true;
    } catch (err: unknown) {
      note(err instanceof PublicationPendingError ? err.message :
        ui('发布失败：', 'Could not publish: ') + (err instanceof Error ? payloadErrorText(err.message, englishSite) : ui('未知错误', 'Unknown error')));
      if (pendingLanguage) {
        pendingLanguage = null;
        toast(ui('发布失败，已取消切换语言。', 'Publish failed. Language switch was canceled.'));
      }
    } finally {
      current.publishing = false;
      if (uploading) pendingPublications--;
      coverSource.disabled = coverFileInput.disabled = publishDefaultCamera.disabled = !!local?.publishing;
      btn.disabled = !readyCover || !!local?.publishing;
      if (pendingPublications === 0) {
        if (!local || local.saved || local.published) window.removeEventListener('beforeunload', warnBeforeUnload);
        if (publishedOk && pendingLanguage && pendingLanguage !== document.documentElement.lang) {
          const nextLang = pendingLanguage;
          pendingLanguage = null;
          if (sharedMapId && location.pathname === '/m/' + sharedMapId) saveSharedReloadState(sharedMapId);
          window.removeEventListener('beforeunload', warnBeforeUnload);
          host.applyLanguage(nextLang);
        }
      }
    }
  };

  const shareDetails = $<HTMLDetailsElement>('#share');
  const shareCamera = $<HTMLInputElement>('#share-camera');
  const shareUrlInput = $<HTMLInputElement>('#share-url');

  function showShare(id: string, open = false): void {
    const url = shareUrl(id);
    shareDetails.hidden = false;
    shareDetails.open = open;
    $('#owner-note').hidden = !mine.get(id);
    shareUrlInput.value = url;
  }

  function cameraHash(): string {
    return '#@' + [view.cx.toFixed(1), view.cy.toFixed(1), view.z.toFixed(6)].join(',') + (view.angle ? ',' + Number(view.angle.toFixed(6)) : '');
  }

  function selectedCameraHash(): string {
    return view.framing === 'initial' ? '' : cameraHash();
  }

  function shareUrl(id = location.pathname.slice(3)): string {
    const hash = view.map ? cameraHash() : location.hash;
    return location.origin + '/m/' + id + (shareCamera.checked ? hash : '');
  }

  function updateViewLink(): void {
    if (!view.map || !sharedMapId || location.pathname !== '/m/' + sharedMapId) return;
    const camera = sharedDefaultCamera;
    const atDefault = !location.hash && camera && camera.cx === view.cx && camera.cy === view.cy
      && camera.z === view.z && camera.angle === view.angle;
    const hash = atDefault ? '' : selectedCameraHash();
    if (location.hash !== hash) history.replaceState(history.state, '', location.pathname + location.search + hash);
    shareUrlInput.value = shareUrl();
  }

  shareCamera.onchange = () => { shareUrlInput.value = shareUrl(); };
  shareDetails.ontoggle = () => { if (shareDetails.open) shareUrlInput.value = shareUrl(); };
  $('#copy').onclick = async () => {
    const url = shareUrlInput.value = shareUrl();
    try { await navigator.clipboard.writeText(url); toast(ui('已复制分享链接', 'Share link copied')); }
    catch { shareUrlInput.focus(); shareUrlInput.select(); toast(ui('请选择并复制链接', 'Select and copy the link')); }
  };
  $('#system-share').hidden = !navigator.share;
  $('#system-share').onclick = async () => {
    try { await navigator.share({ title: $('#v-title').textContent || '', url: shareUrl() }); }
    catch (err: unknown) { if (!(err instanceof Error) || err.name !== 'AbortError') toast(ui('系统分享未能打开，请复制链接。', 'Could not open device sharing. Copy the link instead.')); }
  };

  // ---- ZIP member picker & cancel
  const choicesSelect = $<HTMLSelectElement>('#ov-choices');
  choicesSelect.onchange = e => {
    const el = e.target as HTMLSelectElement;
    if (!activeLoad || !local?.choices || el.value === '') return;
    const index = Number(el.value);
    local.name = local.choices[index];
    local.choices = null;
    local.status = [ui('正在解压所选存档', 'Extracting selected save'), null];
    if (!local.remote) window.addEventListener('beforeunload', warnBeforeUnload);
    activeLoad.choose(index);
    overlay(local.name, ...local.status);
    $('#ov-cancel').hidden = !local.cancelTarget;
  };
  $('#ov-cancel').onclick = () => {
    if (!local?.cancelTarget || !activeLoad) return;
    const target = local.cancelTarget;
    activeLoad?.cancel(); activeLoad = null;
    window.removeEventListener('beforeunload', warnBeforeUnload);
    local = target?.preview || null;
    if (local && !local.saved) window.addEventListener('beforeunload', warnBeforeUnload);
    if (target?.back) history.back();
    else host.navigate(target?.path || '/', true, target?.entry);
  };

  // ---- shared map page
  function renderSharedHeading(m: PublicMapRecord, map: MapData | null = view.map): void {
    if (location.pathname !== '/m/' + m.id) return;
    document.title = m.title + ui(' · 狂热运输3存档查看器', ' · Transport Fever 3 Save Viewer');
    host.setMapHeading(
      m.title,
      buildMapHeading(buildSharedHeadingContext(m, map, readingNotes(map), {
        locale,
        fmtDate,
        onToast: toast,
        onClose: () => host.closeMapDetails(),
      })),
    );
  }

  function renderSharedHeader(m: PublicMapRecord, openShare = false): void {
    if (location.pathname !== '/m/' + m.id) return;
    renderSharedHeading(m, view.map);
    $('#v-actions').replaceChildren(
      voteButtons(m),
      ...(mine.get(m.id) ? ownerControls(m, () => renderSharedHeader(m), host.navigate) : []),
    );
    showShare(m.id, openShare);
  }

  async function renderShared(id: string, ticket: number, metaPromise: Promise<PublicMapRecord>): Promise<void> {
    host.showPage('viewer');
    publishDetails.hidden = true;
    shareDetails.hidden = true;
    $('#v-actions').replaceChildren();
    host.setMapHeading(ui('正在加载…', 'Loading…'));
    view.map = null;
    view.draw();
    let source = ui('分享地图', 'Shared map');
    overlay(source, ui('正在获取地图信息', 'Loading map details'), null);
    try {
      const m = await metaPromise;
      if (ticket !== host.getViewingTicket()) return;
      source = m.sourceName || m.title;
      renderSharedHeader(m);
      overlay(source, ui(`正在下载地图数据（${fmtBytes(m.bytes)}）`, `Downloading map data (${fmtBytes(m.bytes)})`), 0);
      const query = new URLSearchParams({ v: String(PAYLOAD_FORMAT) });
      if (m.stats.payloadRevision) query.set('rev', String(m.stats.payloadRevision));
      const res = await fetch(`/api/maps/${id}/data?${query}`);
      if (!res.ok) throw new Error(res.status === 404 ? ui('找不到这张地图的数据。', 'Map data not found.') : ui('地图数据下载失败，请稍后重试。', 'Map download failed. Try again later.'));
      const reader = res.body!.getReader(), chunks: Uint8Array[] = [];
      let got = 0;
      for (;;) {
        const { done, value } = await reader.read();
        if (ticket !== host.getViewingTicket()) { await reader.cancel(); return; }
        if (done) break;
        chunks.push(value); got += value.length;
        overlay(source, ui(`正在下载地图数据（${fmtBytes(m.bytes)}）`, `Downloading map data (${fmtBytes(m.bytes)})`), got / m.bytes);
      }
      const bytes = new Uint8Array(got); let o = 0;
      for (const c of chunks) { bytes.set(c, o); o += c.length; }
      overlay(source, ui('正在绘制地图', 'Drawing map'), null);
      const [map] = await Promise.all([decodeMap(bytes), dictionaryReady]);
      if (ticket !== host.getViewingTicket()) return;
      overlay();
      sharedDefaultCamera = m.defaultCamera;
      showMap(map, sharedDefaultCamera);
      sharedMapId = id;
      const reloadState = consumeSharedReloadState(id);
      if (reloadState) {
        restoreControls(reloadState.controls);
        restoreMetaExpanded(reloadState.metaExpanded);
        if (reloadState.panel) {
          const panel = popovers.find(p => p.id === reloadState.panel && !p.hidden);
          if (panel) panel.open = true;
        }
      }
      shareUrlInput.value = shareUrl(id);
      viewedMap(id);
      renderSharedHeading(m, map);
    } catch (err: unknown) {
      if (ticket !== host.getViewingTicket()) return;
      if ((err as ApiError)?.status === 404) {
        host.showError(ui('链接无效或地图已删除', 'Invalid link or deleted map'), ui('找不到这张地图。它可能已被发布者删除，或者链接不完整。', 'Map not found. The publisher may have deleted it, or the link may be incomplete.'));
        return;
      }
      const detail = err instanceof Error ? payloadErrorText(err.message, englishSite) : ui('未知错误', 'Unknown error');
      overlay(source, englishSite ? (/^Could not /i.test(detail) ? detail : 'Could not load map: ' + detail) : '加载失败：' + detail, null, true, { canChooseSave: false });
    }
  }

  return {
    confirmReplaceLocal,
    startPreview,
    renderLocal,
    renderShared,
    onRouteChange(path: string) {
      sharedMapId = null;
      sharedDefaultCamera = undefined;
      view.stopCameraMotion();
      clearTimeout(cameraTimer);
      if (path !== '/local' && local?.remote && activeLoad) {
        activeLoad.cancel(); activeLoad = null; local = null;
      }
      closePopovers();
      view.setRelationOverlay(null);
      linePanel?.clearTransient();
    },
    prepareLanguageChange(selected: string): LanguageChangeDecision {
      if (pendingPublications > 0) {
        pendingLanguage = selected;
        toast(ui('正在发布地图，保存完成后将切换语言。', 'Publishing map. Language will switch once publishing finishes.'));
        return 'deferred';
      }
      if (activeLoad) {
        toast(local?.choices
          ? ui('请先选择存档或取消打开，再切换语言。', 'Choose a save or cancel opening before switching languages.')
          : ui('正在读取存档，请等待读取完成后再切换语言。', 'Reading save. Wait until it finishes before switching languages.'));
        return 'blocked';
      }
      view.stopCameraMotion();
      if (sharedMapId && location.pathname === '/m/' + sharedMapId) {
        clearTimeout(cameraTimer);
        updateViewLink();
        saveSharedReloadState(sharedMapId);
      }
      if (!local?.map || local.published) return 'ready';
      if (!local.snapshot && !local.payload) {
        toast(ui('浏览器无法保存当前预览，请稍后再切换语言。', 'Your browser could not save this preview. Try switching languages later.'));
        return 'blocked';
      }
      const openPanel = location.pathname === '/local' ? popovers.find(p => p.open)?.id : undefined;
      if (location.pathname === '/local') {
        rememberLocalView();
        saveLocalReloadPanel(local.id, openPanel);
      }
      const draft: LocalDraftState | undefined = local.draft
        ? {
            ...local.draft,
            ...(openPanel ? { panel: openPanel } : {}),
          }
        : undefined;
      const entry: LocalHistoryState = {
        id: local.id, name: local.name, snapshot: local.snapshot ?? undefined, payload: local.payload,
        uploadCover: local.uploadCover, draft,
      };
      try {
        if (location.pathname === '/local') history.replaceState(entry, '');
        else {
          const base = history.state && typeof history.state === 'object' ? history.state : {};
          history.replaceState({ ...base, resumePreview: entry }, '');
        }
      } catch {
        toast(ui('浏览器无法保存当前预览，请稍后再切换语言。', 'Your browser could not save this preview. Try switching languages later.'));
        return 'blocked';
      }
      window.removeEventListener('beforeunload', warnBeforeUnload);
      return 'ready';
    },
    canResumeLocal(): boolean {
      return !!local?.map && !local.published;
    },
    resumeLocal(): void {
      if (!local?.map) return;
      try {
        host.navigate('/local', false, {
          id: local.id,
          name: local.name,
          snapshot: local.snapshot,
          payload: local.payload,
          uploadCover: local.uploadCover,
        });
      } catch (err: unknown) {
        if (!(err instanceof Error) || (err.name !== 'QuotaExceededError' && err.name !== 'DataCloneError')) throw err;
        local.saved = false;
        host.navigate('/local', false, { id: local.id });
        toast(ui('当前预览可以继续浏览，刷新后需要重新选择存档。', 'You can keep browsing this preview. Choose the save again after refreshing.'), 6000);
      }
    },
    retryLocal(): boolean {
      if (!local?.input) return false;
      startPreview(local.input, local.name);
      return true;
    },
    isCoverDropTarget(): boolean {
      return !publishDetails.hidden && publishDetails.open && coverSource.value === 'upload';
    },
    handleCoverDrop(file: File): void {
      if (!coverSource.disabled) void prepareCover(file);
    },
  };
}
