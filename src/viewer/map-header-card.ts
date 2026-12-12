import { describeTerrainEstimate } from './terrain-estimate.ts';
import { ui } from './site-language.ts';
import type {
  MapData,
  MapGenerationSettings,
  MapSummary,
  PackageMetadata,
  PublicMapRecord,
} from '../shared/types.ts';

export interface MapHeadingRender {
  summary: Node[];
  meta: Node[];
  headActions: HTMLElement[];
  expandable: boolean;
}

export interface MapHeadingContext {
  kind: 'shared' | 'local' | 'modhub';
  title: string;
  author?: string;
  createdAt?: number;
  stats?: MapSummary;
  map?: MapData | null;
  onTerrainReady?: (refresh: () => void) => void;
  notes?: HTMLElement[];
  locale: string;
  fmtDate: (ms: number | string) => string;
  onToast: (message: string) => void;
  onClose: () => void;
}

const CLIMATE_LABELS: Record<string, [zh: string, en: string, dot: string]> = {
  temperate: ['温带', 'Temperate', 'temperate'],
  dry: ['干燥', 'Dry', 'dry'],
  tropical: ['热带', 'Tropical', 'tropical'],
  subarctic: ['亚寒带植被', 'Subarctic', 'subarctic'],
};

const MAP_SIZE_LABELS: Record<number, [zh: string, en: string, experimental: boolean]> = {
  1: ['极小', 'Tiny', true],
  2: ['小', 'Small', false],
  3: ['中', 'Medium', false],
  4: ['大', 'Large', false],
  5: ['特大', 'Very Large', false],
  6: ['巨大', 'Huge', true],
  7: ['巨无霸', 'Megalomaniac', true],
  8: ['巨型狂热者', 'Gigantomaniac', true],
};

const MAP_FORMAT_LABELS: Record<number, [label: string, experimental: boolean]> = {
  1: ['1 : 1', false],
  2: ['1 : 2', false],
  3: ['1 : 3', false],
  4: ['1 : 4', true],
  5: ['1 : 5', true],
};

const DENSITY_LABELS: Record<number, [zh: string, en: string]> = {
  1: ['稀少', 'Sparse'],
  2: ['分散', 'Scattered'],
  3: ['中等', 'Medium'],
  4: ['密', 'Dense'],
  5: ['拥挤', 'Packed'],
};

const NAME_LIST_LABELS: Record<string, [zh: string, en: string]> = {
  american: ['美国', 'American'],
  usa: ['美国', 'United States'],
  australian: ['澳大利亚', 'Australian'],
  australia: ['澳大利亚', 'Australia'],
  brazilian: ['巴西', 'Brazilian'],
  brazil: ['巴西', 'Brazil'],
  british: ['英国', 'British'],
  uk: ['英国', 'United Kingdom'],
  canadian: ['加拿大', 'Canadian'],
  canada: ['加拿大', 'Canada'],
  chinese: ['中国', 'Chinese'],
  china: ['中国', 'China'],
  dutch: ['荷兰', 'Dutch'],
  netherlands: ['荷兰', 'Netherlands'],
  english: ['英语', 'English'],
  europe: ['欧洲', 'Europe'],
  european: ['欧洲', 'European'],
  french: ['法国', 'French'],
  france: ['法国', 'France'],
  german: ['德国', 'German'],
  germany: ['德国', 'Germany'],
  indian: ['印度', 'Indian'],
  india: ['印度', 'India'],
  italian: ['意大利', 'Italian'],
  italy: ['意大利', 'Italy'],
  japanese: ['日本', 'Japanese'],
  japan: ['日本', 'Japan'],
  korean: ['韩国', 'Korean'],
  korea: ['韩国', 'Korea'],
  nordic: ['北欧', 'Nordic'],
  norwegian: ['挪威', 'Norwegian'],
  norway: ['挪威', 'Norway'],
  polish: ['波兰', 'Polish'],
  poland: ['波兰', 'Poland'],
  russian: ['俄罗斯', 'Russian'],
  russia: ['俄罗斯', 'Russia'],
  spanish: ['西班牙', 'Spanish'],
  spain: ['西班牙', 'Spain'],
  swedish: ['瑞典', 'Swedish'],
  sweden: ['瑞典', 'Sweden'],
  swiss: ['瑞士', 'Swiss'],
  switzerland: ['瑞士', 'Switzerland'],
};

type Child = Node | string | number | false | null | undefined | Child[];

function el<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  attrs: Record<string, unknown> = {},
  ...children: Child[]
): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (v == null || v === false) continue;
    if (k.startsWith('on') && typeof v === 'function') node.addEventListener(k.slice(2), v as EventListener);
    else if (k === 'class') node.className = String(v);
    else node.setAttribute(k, v === true ? '' : String(v));
  }
  const flat: (Node | string)[] = [];
  const push = (item: Child): void => {
    if (item == null || item === false) return;
    if (Array.isArray(item)) item.forEach(push);
    else flat.push(typeof item === 'number' ? String(item) : item);
  };
  children.forEach(push);
  node.append(...flat);
  return node;
}

function climateStem(raw: string): string {
  const local = raw.includes('::/') ? raw.split('::/').pop()! : raw;
  const file = local.split('/').pop() || local;
  return file.replace(/\.clima$/i, '').toLowerCase();
}

function formatClimate(raw: string): { label: string; dot: string } {
  const stem = climateStem(raw);
  const known = CLIMATE_LABELS[stem];
  if (known) return { label: ui(known[0], known[1]), dot: known[2] };
  const pretty = stem.replace(/[_-]+/g, ' ').replace(/\b\w/g, ch => ch.toUpperCase());
  return { label: pretty || raw, dot: 'custom' };
}

function formatNameList(raw: string): string {
  const local = raw.includes('::/') ? raw.split('::/').pop()! : raw;
  const file = local.split('/').pop() || local;
  const stem = file.replace(/\.names$/i, '').toLowerCase();
  const known = NAME_LIST_LABELS[stem];
  if (known) return ui(known[0], known[1]);
  return stem.replace(/[_-]+/g, ' ').replace(/\b\w/g, ch => ch.toUpperCase()) || raw;
}

function formatMapSize(code: number): { label: string; experimental: boolean } {
  const entry = MAP_SIZE_LABELS[code];
  if (!entry) return { label: String(code), experimental: false };
  return { label: ui(entry[0], entry[1]), experimental: entry[2] };
}

function formatMapFormat(code: number): { label: string; experimental: boolean } {
  const entry = MAP_FORMAT_LABELS[code];
  if (!entry) return { label: String(code), experimental: false };
  return { label: entry[0], experimental: entry[1] };
}

function formatDensity(code: number): string {
  const entry = DENSITY_LABELS[code];
  return entry ? ui(entry[0], entry[1]) : String(code);
}

const EXPERIMENTAL_MAP_SIZES = new Set([1, 6, 7, 8]);

function renderPips(level: number, total = 5): HTMLElement {
  const box = el('span', { class: 'dossier-pips', 'aria-hidden': 'true' });
  for (let i = 1; i <= total; i++) {
    box.append(el('i', { class: i <= level ? 'on' : '' }));
  }
  return box;
}

function renderMapSizeBar(sizeCode: number): HTMLElement {
  const total = 8;
  const clamped = Math.max(1, Math.min(total, Math.round(sizeCode)));
  const pips = el('span', { class: 'dossier-pips dossier-size-pips', 'aria-hidden': 'true' });
  for (let i = 1; i <= total; i++) {
    const on = i <= clamped;
    const isExpSlot = EXPERIMENTAL_MAP_SIZES.has(i);
    const isExpFill = on && (i >= 6 || clamped === 1);
    const cls = [on ? 'on' : '', isExpSlot ? 'exp-slot' : '', isExpFill ? 'exp-on' : ''].filter(Boolean).join(' ');
    pips.append(el('i', { class: cls }));
  }
  return el(
    'div',
    {
      class: 'dossier-size-meter',
      title: ui(
        `地图大小等级：${clamped}/${total}（1 极小 ～ 8 巨型狂热者；1、6–8 为实验尺寸）`,
        `Map size tier: ${clamped}/${total} (1 Tiny to 8 Gigantomaniac; 1 and 6–8 are experimental)`,
      ),
    },
    pips,
    el('span', { class: 'dossier-pips-ratio mono' }, `${clamped}/${total}`),
  );
}

function resolvePackages(map: MapData | null | undefined): PackageMetadata[] {
  if (!map) return [];
  if (map.packageDetails?.length) {
    const byId = new Map(map.packageDetails.map(p => [p.id, p]));
    if (map.packages?.length) {
      const merged: PackageMetadata[] = [];
      const seen = new Set<string>();
      for (const id of map.packages) {
        seen.add(id);
        merged.push(byId.get(id) ?? { id });
      }
      for (const p of map.packageDetails) {
        if (!seen.has(p.id)) merged.push(p);
      }
      return merged;
    }
    return map.packageDetails;
  }
  if (map.packages?.length) return map.packages.map(id => ({ id }));
  return [];
}

function resolvePopulation(map: MapData | null | undefined): number | undefined {
  if (!map) return undefined;
  if (typeof map.population === 'number' && Number.isFinite(map.population)) return map.population;
  if (map.cities.some(c => typeof c.population === 'number')) {
    return map.cities.reduce((sum, c) => sum + (c.population || 0), 0);
  }
  return undefined;
}

function providerTag(provider?: string): { text: string; cls: string } | null {
  if (!provider) return null;
  const upper = provider.toUpperCase();
  if (upper === 'DLC') return { text: 'DLC', cls: 'dlc' };
  if (upper === 'STEAM') return { text: 'Steam', cls: 'mod' };
  if (upper === 'MODIO' || upper === 'MOD.IO') return { text: 'mod.io', cls: 'mod' };
  if (upper === 'LOCAL') return { text: ui('本地', 'Local'), cls: 'mod' };
  return { text: provider, cls: 'mod' };
}

function formatCompactPublished(ms: number, locale: string, fmtDate: (v: number | string) => string): string {
  if (locale.startsWith('zh')) {
    const d = new Date(ms);
    const y = d.getFullYear();
    const m = String(d.getMonth() + 1).padStart(2, '0');
    const day = String(d.getDate()).padStart(2, '0');
    return `${y}-${m}-${day} 发布`;
  }
  return `Published ${fmtDate(ms)}`;
}

const emptyModsLabel = (): string => ui('仅基础游戏（或未记录额外模组）', 'Base game only (or none recorded)');

function buildCopyRecipe(
  title: string,
  gen: MapGenerationSettings,
  version: number | undefined,
  sizeKm: string | undefined,
  packages: PackageMetadata[],
  estimate: ReturnType<typeof describeTerrainEstimate>,
): string {
  const worldParts: string[] = [];
  if (gen.climate) worldParts.push(`${ui('气候', 'Climate')}=${formatClimate(gen.climate).label}`);
  if (gen.mapSize) {
    const sz = formatMapSize(gen.mapSize);
    worldParts.push(`${ui('地图大小', 'Map Size')}=${sz.label}${sz.experimental ? ui('（实验）', ' (Exp.)') : ''}`);
  }
  if (gen.mapFormat) {
    const fm = formatMapFormat(gen.mapFormat);
    worldParts.push(`${ui('地图规格', 'Map Format')}=${fm.label}${sizeKm ? ui(`（实测 ${sizeKm}）`, ` (Measured ${sizeKm})`) : ''}`);
  }
  const civParts: string[] = [];
  if (gen.townDensity) civParts.push(`${ui('城镇密度', 'Town Density')}=${formatDensity(gen.townDensity)}`);
  if (gen.industryDensity) civParts.push(`${ui('产业密度', 'Industry Density')}=${formatDensity(gen.industryDensity)}`);
  if (gen.startYear) civParts.push(`${ui('起始年份', 'Start Year')}=${gen.startYear}`);
  if (gen.nameList) civParts.push(`${ui('名称', 'Names')}=${formatNameList(gen.nameList)}`);
  const modIds = packages.map(p => p.id);

  return [
    ui(`【${title}】狂热运输3 新建游戏参数参考`, `[${title}] Transport Fever 3 New Game Setup`),
    gen.seed ? `${ui('种子 (Seed)：', 'Seed: ')}${gen.seed}` : null,
    version ? `${ui('存档格式：', 'Save format: ')}${version}` : null,
    worldParts.length ? `${ui('世界：', 'World: ')}${worldParts.join(' · ')}` : null,
    civParts.length ? `${ui('文明：', 'Civilization: ')}${civParts.join(' · ')}` : null,
    `${ui('模组与 DLC：', 'Mods & DLCs: ')}${modIds.length ? modIds.join(', ') : emptyModsLabel()}`,
    '',
    ...estimate.copyLines,
  ].filter(line => line !== null).join('\n');
}

interface ManualCopyFallback {
  box: HTMLElement;
  show(label: string, text: string): void;
  hide(): void;
}

function createManualCopyFallback(): ManualCopyFallback {
  const labelEl = el('span', { class: 'dossier-manual-copy-label' });
  const closeBtn = el('button', {
    type: 'button',
    class: 'btn xs subtle dossier-manual-copy-close',
    'aria-label': ui('关闭手动复制框', 'Close manual copy box'),
  }, '✕');
  const textarea = el('textarea', {
    class: 'dossier-manual-copy-text mono',
    readonly: true,
    spellcheck: 'false',
    rows: '2',
    'aria-label': ui('手动复制内容', 'Text to copy manually'),
  }) as HTMLTextAreaElement;
  const box = el(
    'div',
    { class: 'dossier-manual-copy', hidden: true },
    el('div', { class: 'dossier-manual-copy-head' }, labelEl, closeBtn),
    textarea,
  );
  closeBtn.addEventListener('click', () => { box.hidden = true; });
  textarea.addEventListener('click', () => {
    textarea.select();
    textarea.setSelectionRange(0, textarea.value.length);
  });
  return {
    box,
    show(label: string, text: string): void {
      labelEl.textContent = ui(
        `无法自动复制${label}，请手动复制下方选中内容：`,
        `Could not copy ${label} automatically. Copy the selected text below:`,
      );
      textarea.value = text;
      const lineCount = text.split('\n').length;
      textarea.rows = lineCount > 1 ? Math.min(6, Math.max(3, lineCount)) : 1;
      box.hidden = false;
      box.scrollIntoView?.({ block: 'nearest' });
      textarea.focus();
      textarea.select();
      textarea.setSelectionRange(0, text.length);
    },
    hide(): void {
      box.hidden = true;
    },
  };
}

async function writeClipboardText(text: string): Promise<boolean> {
  if (navigator.clipboard?.writeText) {
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch {
      // Fall through to execCommand fallback
    }
  }
  const area = document.createElement('textarea');
  area.value = text;
  area.setAttribute('readonly', '');
  area.style.position = 'fixed';
  area.style.opacity = '0';
  area.style.pointerEvents = 'none';
  document.body.append(area);
  area.focus();
  area.select();
  let ok = false;
  try {
    ok = document.execCommand('copy') === true;
  } catch {
    ok = false;
  }
  area.remove();
  return ok;
}

async function copyToClipboard(
  text: string,
  button: HTMLButtonElement,
  toastMsg: string,
  fallbackLabel: string,
  manualCopy: ManualCopyFallback,
  onToast: (m: string) => void,
): Promise<boolean> {
  const prev = Number(button.dataset.copyTimer || 0);
  if (prev) {
    clearTimeout(prev);
    delete button.dataset.copyTimer;
  }
  const original = button.dataset.origLabel || button.textContent || '';
  button.dataset.origLabel = original;

  const ok = await writeClipboardText(text);
  if (!ok) {
    button.textContent = original;
    button.classList.remove('copied');
    manualCopy.show(fallbackLabel, text);
    onToast(ui('无法自动复制，请手动复制下方内容', 'Could not copy automatically. Copy the text below.'));
    return false;
  }

  manualCopy.hide();
  onToast(toastMsg);
  button.textContent = ui('已复制 ✓', 'Copied ✓');
  button.classList.add('copied');
  button.dataset.copyTimer = String(setTimeout(() => {
    button.textContent = original;
    button.classList.remove('copied');
    delete button.dataset.copyTimer;
  }, 1500));
  return true;
}

function hasUsableGeneration(gen: MapGenerationSettings | undefined): gen is MapGenerationSettings {
  if (!gen) return false;
  return Boolean(
    gen.seed
    || gen.climate
    || gen.mapSize
    || gen.mapFormat
    || gen.townDensity
    || gen.industryDensity
    || gen.startYear
    || gen.nameList,
  );
}

function buildModsModule(
  packages: PackageMetadata[],
  mapLoaded: boolean,
  manualCopy: ManualCopyFallback,
  onToast: (m: string) => void,
): HTMLElement {
  const section = el('div', { class: 'dossier-sec dossier-mods-sec' });
  const head = el('div', { class: 'dossier-sec-head' });
  const titleWrap = el(
    'span',
    { class: 'dossier-sec-title' },
    ui('模组与 DLC', 'Mods & DLCs'),
    el('span', { class: 'dossier-count-pill' }, String(packages.length)),
  );
  head.append(titleWrap);

  if (packages.length) {
    const copyModsBtn = el('button', {
      type: 'button',
      class: 'btn xs subtle',
      onclick: () => {
        const lines = packages.map(p => (p.title && p.title !== p.id ? `${p.title} (${p.id})` : p.id)).join('\n');
        void copyToClipboard(
          lines,
          copyModsBtn,
          ui('已复制模组与 DLC 列表', 'Mods & DLCs list copied'),
          ui('模组与 DLC 列表', 'the mods & DLCs list'),
          manualCopy,
          onToast,
        );
      },
    }, ui('复制列表', 'Copy list'));
    head.append(copyModsBtn);
  }
  section.append(head);

  if (!mapLoaded) {
    section.append(el('p', { class: 'dossier-empty-note' }, ui('正在读取模组信息…', 'Loading mod list…')));
    return section;
  }
  if (!packages.length) {
    section.append(el('p', { class: 'dossier-empty-note' }, emptyModsLabel()));
    return section;
  }

  const box = el('div', { class: 'dossier-mods-box' });
  const listEl = el('div', { class: 'dossier-mods-scroll', role: 'list' });
  let filterStatus: HTMLElement | null = null;

  const updateScrollCue = (): void => {
    const hasTop = listEl.scrollTop > 2;
    const hasBottom = listEl.scrollHeight - listEl.clientHeight - listEl.scrollTop > 2;
    box.classList.toggle('scroll-top', hasTop);
    box.classList.toggle('scroll-bottom', hasBottom);
  };
  listEl.addEventListener('scroll', updateScrollCue, { passive: true });

  const renderRows = (query: string): void => {
    const q = query.trim().toLowerCase();
    const matched = q
      ? packages.filter(p =>
          p.id.toLowerCase().includes(q)
          || (p.title && p.title.toLowerCase().includes(q))
          || (p.provider && p.provider.toLowerCase().includes(q)))
      : packages;

    if (filterStatus) {
      filterStatus.textContent = q ? `${matched.length}/${packages.length}` : '';
      filterStatus.hidden = !q;
    }

    if (!matched.length) {
      listEl.replaceChildren(el('div', { class: 'dossier-mods-empty' }, ui('没有匹配的模组或 DLC', 'No matching mods or DLCs')));
    } else {
      listEl.replaceChildren(
        ...matched.map(p => {
          const primary = p.title || p.id;
          const secondary = p.title && p.title !== p.id ? p.id : '';
          const tag = providerTag(p.provider);
          return el(
            'div',
            { class: 'dossier-mod-row', role: 'listitem', title: secondary ? `${primary} (${secondary})` : primary },
            el(
              'span',
              { class: 'dossier-mod-text' },
              el('span', { class: 'dossier-mod-name' }, primary),
              secondary ? el('span', { class: 'dossier-mod-id mono' }, secondary) : null,
            ),
            tag ? el('span', { class: `dossier-pkg-kind ${tag.cls}` }, tag.text) : null,
          );
        }),
      );
    }
    listEl.scrollTop = 0;
    requestAnimationFrame(updateScrollCue);
  };

  if (packages.length >= 8) {
    const clearBtn = el('button', {
      type: 'button',
      class: 'dossier-mod-clear',
      hidden: true,
      'aria-label': ui('清空筛选', 'Clear filter'),
    }, '✕');
    const searchInput = el('input', {
      type: 'search',
      class: 'dossier-mod-search',
      placeholder: ui(`筛选 ${packages.length} 项模组或 DLC…`, `Filter ${packages.length} mods or DLCs…`),
      'aria-label': ui('筛选模组或 DLC', 'Filter mods or DLCs'),
    });
    filterStatus = el('span', { class: 'dossier-mod-match muted', hidden: true });
    searchInput.addEventListener('input', () => {
      clearBtn.hidden = !searchInput.value;
      renderRows(searchInput.value);
    });
    clearBtn.onclick = () => {
      searchInput.value = '';
      clearBtn.hidden = true;
      renderRows('');
      searchInput.focus();
    };
    const searchWrap = el(
      'div',
      { class: 'dossier-mod-search-wrap' },
      searchInput,
      filterStatus,
      clearBtn,
    );
    box.append(searchWrap);
  }

  box.append(listEl);
  section.append(box);
  renderRows('');
  return section;
}

export function buildMapHeading(ctx: MapHeadingContext): MapHeadingRender {
  const { kind, title, author, createdAt, stats, map, notes = [], locale, fmtDate, onToast, onClose } = ctx;
  const dateStr = stats?.date ?? map?.date ?? null;
  const year = dateStr ? dateStr.slice(0, 4) : null;
  const yearLabel = year ? ui(`${year}年`, year) : null;

  // Collapsed header card: strictly minimal (title + year + published date; local preview shows status + year)
  const summary: Node[] = [];
  if (kind === 'shared') {
    if (yearLabel) summary.push(el('span', { class: 'header-year-chip' }, yearLabel));
    if (createdAt) {
      if (summary.length) summary.push(el('span', { class: 'header-dot', 'aria-hidden': 'true' }, '·'));
      summary.push(el('span', { class: 'header-pub-text' }, formatCompactPublished(createdAt, locale, fmtDate)));
    }
  } else {
    summary.push(el('span', { class: 'header-local-chip' }, kind === 'modhub' ? ui('Mod Hub 预览', 'Mod Hub preview') : ui('本地预览', 'Local preview')));
    if (yearLabel) {
      summary.push(el('span', { class: 'header-dot', 'aria-hidden': 'true' }, '·'));
      summary.push(el('span', { class: 'header-year-chip' }, yearLabel));
    }
  }

  const gen = map?.generation;
  let estimate = describeTerrainEstimate(map?.terrainInference, !!ctx.onTerrainReady);
  const hasGen = hasUsableGeneration(gen);
  const packages = resolvePackages(map);
  const version = map?.version ?? stats?.game;
  const sizeKm = stats ? `${stats.widthKm}×${stats.heightKm} km` : (map ? `${Math.round(map.terrain.w * 8 / 100) / 10}×${Math.round(map.terrain.h * 8 / 100) / 10} km` : undefined);
  const tilesLabel = map
    ? ui(`${Math.round(map.terrain.w / 32)}×${Math.round(map.terrain.h / 32)} 区块`, `${Math.round(map.terrain.w / 32)}×${Math.round(map.terrain.h / 32)} tiles`)
    : undefined;

  const manualCopy = createManualCopyFallback();

  // Header action buttons (top-right inside #map-details)
  const headActions: HTMLElement[] = [];
  if (hasGen) {
    const copyAllBtn = el('button', {
      type: 'button',
      class: 'btn sm subtle',
      onclick: () => {
        const recipe = buildCopyRecipe(title, gen, version, sizeKm, packages, estimate);
        void copyToClipboard(
          recipe,
          copyAllBtn,
          ui('已复制新建游戏参数参考', 'New Game setup copied'),
          ui('新建游戏参数', 'the New Game setup'),
          manualCopy,
          onToast,
        );
      },
    }, ui('复制新建参数', 'Copy setup'));
    headActions.push(copyAllBtn);
  }
  headActions.push(el('button', {
    type: 'button',
    class: 'btn icon-only',
    'aria-label': ui('关闭地图信息', 'Close map details'),
    onclick: onClose,
  }, '✕'));

  // Sub-meta row (inside #v-meta so existing text assertions and screen readers get full identity context)
  const subParts: (Node | string)[] = [];
  const pushSub = (node: Node | string): void => {
    if (subParts.length) subParts.push(el('span', { 'aria-hidden': 'true' }, '·'));
    subParts.push(node);
  };
  if (kind !== 'shared') {
    pushSub(el('span', {}, kind === 'modhub' ? ui('Mod Hub 预览', 'Mod Hub preview') : ui('本地预览', 'Local preview')));
  }
  if (author) {
    pushSub(el('span', {}, ui('作者 ', 'By '), el('strong', {}, author)));
  }
  if (dateStr) {
    pushSub(el('span', { class: 'tnum' }, ui('游戏日期 ', 'Game date '), el('strong', {}, fmtDate(dateStr + 'T12:00:00'))));
  }
  if (createdAt) {
    pushSub(el('span', {}, ui(`${fmtDate(createdAt)} 发布`, `Published ${fmtDate(createdAt)}`)));
  }
  const submeta = el('div', { class: 'dossier-submeta muted' }, ...subParts);

  // Left Column: Seed + New Game Generation Settings
  const leftCol = el('div', { class: 'dossier-col dossier-col-main' });
  let seedInfoWrap: HTMLElement | null = null;
  let closeSeedInfo: (() => void) | null = null;
  if (hasGen) {
    if (gen.seed) {
      const caveatText = ui(
        '仅输入种子不保证完全复现地图，重建还需保持相同的游戏版本、气候、大小规格、密度设置与模组。',
        'Seed alone does not guarantee an identical map. Match game version, climate, map size & format, density settings, and mods.',
      );
      const ns = 'http://www.w3.org/2000/svg';
      const infoSvg = document.createElementNS(ns, 'svg');
      infoSvg.setAttribute('viewBox', '0 0 16 16');
      infoSvg.setAttribute('width', '14');
      infoSvg.setAttribute('height', '14');
      infoSvg.setAttribute('aria-hidden', 'true');
      const circle = document.createElementNS(ns, 'circle');
      circle.setAttribute('cx', '8');
      circle.setAttribute('cy', '8');
      circle.setAttribute('r', '6.5');
      circle.setAttribute('fill', 'none');
      circle.setAttribute('stroke', 'currentColor');
      circle.setAttribute('stroke-width', '1.3');
      const stem = document.createElementNS(ns, 'path');
      stem.setAttribute('d', 'M8 7.2v4.1');
      stem.setAttribute('fill', 'none');
      stem.setAttribute('stroke', 'currentColor');
      stem.setAttribute('stroke-width', '1.4');
      stem.setAttribute('stroke-linecap', 'round');
      const dot = document.createElementNS(ns, 'circle');
      dot.setAttribute('cx', '8');
      dot.setAttribute('cy', '4.8');
      dot.setAttribute('r', '0.85');
      dot.setAttribute('fill', 'currentColor');
      infoSvg.append(circle, stem, dot);

      const infoWrap = el('span', { class: 'dossier-info-wrap' });
      let infoOpen = false;
      let infoPinned = false;
      let hoverDismissed = false;
      const setInfoOpen = (next: boolean): void => {
        infoOpen = next;
        infoWrap.classList.toggle('open', next);
        infoBtn.setAttribute('aria-expanded', String(next));
      };
      seedInfoWrap = infoWrap;
      closeSeedInfo = () => {
        infoPinned = false;
        hoverDismissed = false;
        setInfoOpen(false);
      };
      const infoBtn = el('button', {
        type: 'button',
        class: 'dossier-info-btn',
        'aria-label': ui('地图种子复现说明', 'About map seed reproduction'),
        'aria-expanded': 'false',
        'aria-describedby': 'dossier-seed-caveat-tip',
        onclick: (event: Event) => {
          event.stopPropagation();
          if (infoPinned) {
            infoPinned = false;
            hoverDismissed = true;
            setInfoOpen(false);
          } else {
            infoPinned = true;
            hoverDismissed = false;
            setInfoOpen(true);
          }
        },
        onkeydown: (event: KeyboardEvent) => {
          if (event.key === 'Escape' && infoOpen) {
            infoPinned = false;
            hoverDismissed = true;
            setInfoOpen(false);
            event.preventDefault();
            event.stopPropagation();
          }
        },
      }, infoSvg);
      const infoTip = el('span', {
        id: 'dossier-seed-caveat-tip',
        class: 'dossier-info-tip',
        role: 'tooltip',
      }, caveatText);
      infoWrap.addEventListener('pointerenter', (event: PointerEvent) => {
        if (event.pointerType !== 'mouse' || hoverDismissed) return;
        setInfoOpen(true);
      });
      infoWrap.addEventListener('pointerleave', (event: PointerEvent) => {
        if (event.pointerType !== 'mouse') return;
        hoverDismissed = false;
        if (!infoPinned) setInfoOpen(false);
      });
      infoWrap.addEventListener('focusout', (event: FocusEvent) => {
        const nextFocus = event.relatedTarget as Node | null;
        if (!nextFocus || !infoWrap.contains(nextFocus)) {
          infoPinned = false;
          hoverDismissed = false;
          setInfoOpen(false);
        }
      });
      infoWrap.append(infoBtn, infoTip);

      const copySeedBtn = el('button', {
        type: 'button',
        class: 'btn sm primary',
        onclick: () => {
          void copyToClipboard(
            gen.seed!,
            copySeedBtn,
            ui(`已复制地图种子：${gen.seed}`, `Map seed copied: ${gen.seed}`),
            ui('地图种子', 'the map seed'),
            manualCopy,
            onToast,
          );
        },
      }, ui('复制种子', 'Copy seed'));
      leftCol.append(
        el(
          'div',
          { class: 'dossier-seed-box' },
          el(
            'div',
            { class: 'dossier-seed-head' },
            el('span', { class: 'dossier-seed-label' }, ui('地图种子 (Seed)', 'Seed')),
            infoWrap,
          ),
          el(
            'div',
            { class: 'dossier-seed-row' },
            el('div', { class: 'dossier-seed-value mono', title: gen.seed }, gen.seed),
            copySeedBtn,
          ),
        ),
      );
    }

    if (gen.climate || gen.mapSize || gen.mapFormat) {
      const worldGrid = el('div', { class: 'dossier-kv-grid' });
      if (gen.climate) {
        const c = formatClimate(gen.climate);
        worldGrid.append(
          el(
            'div',
            { class: 'dossier-kv' },
            el('span', { class: 'dossier-k' }, ui('气候', 'Climate')),
            el('span', { class: 'dossier-v' }, el('span', { class: 'dossier-climate-val' }, el('span', { class: `dossier-climate-dot ${c.dot}` }), c.label)),
          ),
        );
      }
      if (gen.mapSize || gen.mapFormat) {
        const sz = gen.mapSize ? formatMapSize(gen.mapSize) : null;
        const fm = gen.mapFormat ? formatMapFormat(gen.mapFormat) : null;
        const isExp = Boolean(sz?.experimental || fm?.experimental);
        const combined = [sz?.label, fm?.label].filter(Boolean).join(' · ');
        worldGrid.append(
          el(
            'div',
            { class: 'dossier-kv' },
            el('span', { class: 'dossier-k' }, ui('地图大小 · 规格', 'Map Size · Format')),
            el(
              'span',
              { class: 'dossier-v tnum' },
              combined,
              isExp ? el('span', { class: 'dossier-exp-tag' }, ui('实验', 'Exp.')) : null,
            ),
            gen.mapSize ? renderMapSizeBar(gen.mapSize) : null,
          ),
        );
      }
      leftCol.append(
        el(
          'div',
          { class: 'dossier-sec' },
          el('div', { class: 'dossier-sec-head' }, el('span', { class: 'dossier-sec-title' }, ui('世界', 'World'))),
          worldGrid,
        ),
      );
    }

    if (gen.townDensity || gen.industryDensity || gen.startYear || gen.nameList) {
      const civGrid = el('div', { class: 'dossier-kv-grid' });
      if (gen.townDensity) {
        civGrid.append(
          el(
            'div',
            { class: 'dossier-kv' },
            el('span', { class: 'dossier-k' }, ui('城镇密度', 'Town Density')),
            el('span', { class: 'dossier-v' }, el('span', {}, formatDensity(gen.townDensity)), renderPips(gen.townDensity)),
          ),
        );
      }
      if (gen.industryDensity) {
        civGrid.append(
          el(
            'div',
            { class: 'dossier-kv' },
            el('span', { class: 'dossier-k' }, ui('产业密度', 'Industry Density')),
            el('span', { class: 'dossier-v' }, el('span', {}, formatDensity(gen.industryDensity)), renderPips(gen.industryDensity)),
          ),
        );
      }
      if (gen.startYear) {
        civGrid.append(
          el(
            'div',
            { class: 'dossier-kv' },
            el('span', { class: 'dossier-k' }, ui('起始年份', 'Start Year')),
            el('span', { class: 'dossier-v tnum' }, String(gen.startYear)),
          ),
        );
      }
      if (gen.nameList) {
        civGrid.append(
          el(
            'div',
            { class: 'dossier-kv' },
            el('span', { class: 'dossier-k' }, ui('名称', 'Names')),
            el('span', { class: 'dossier-v' }, formatNameList(gen.nameList)),
          ),
        );
      }
      leftCol.append(
        el(
          'div',
          { class: 'dossier-sec' },
          el('div', { class: 'dossier-sec-head' }, el('span', { class: 'dossier-sec-title' }, ui('文明', 'Civilization'))),
          civGrid,
        ),
      );
    }

  } else if (map) {
    leftCol.append(
      el(
        'div',
        { class: 'dossier-legacy-box' },
        el('strong', {}, ui('未记录地图种子与新建游戏设置', 'Seed & New Game settings unavailable')),
        el(
          'p',
          {},
          kind === 'shared'
            ? ui(
                '此地图发布于旧版分享包（或存档未包含生成参数），右侧仍保留实测尺寸、存档格式与统计，不会根据边长反推菜单档位。',
                'This map was shared before generation settings were captured. Measured size, save format, and stats remain on the right; menu presets are not guessed.',
              )
            : ui(
                '未能从此存档中读取到种子与新建游戏设置，右侧仍保留实测尺寸、存档格式与统计。',
                'Could not read seed or New Game settings from this save. Measured size, save format, and stats remain on the right.',
              ),
        ),
      ),
    );
  } else {
    leftCol.append(
      el(
        'div',
        { class: 'dossier-legacy-box' },
        el('strong', {}, ui('正在读取地图种子与生成设置…', 'Loading seed & generation settings…')),
        el('p', {}, ui('地图数据下载完成后将在此显示可复制的种子与新建游戏参数。', 'Copyable seed and New Game parameters will appear once the map finishes loading.')),
      ),
    );
  }

  function terrainSection(estimate: ReturnType<typeof describeTerrainEstimate>) {
    const estimateHead = el(
      'div',
      { class: 'dossier-sec-head' },
      el(
        'span',
        { class: 'dossier-sec-title' },
        estimate.title,
        el('span', { class: 'dossier-estimate-tag' }, estimate.badge),
      ),
    );
    const estimateBox = el(
      'div',
      { class: `dossier-estimate-box status-${estimate.status}` },
      el('p', { class: 'dossier-terrain-note dossier-estimate-disclaimer' }, estimate.note),
    );
    if (estimate.singleAxes) {
      estimateBox.append(
        el(
          'div',
          { class: 'dossier-estimate-summary-row' },
          el('span', { class: 'dossier-estimate-summary' }, estimate.summary),
          el('span', { class: 'dossier-estimate-chip mono' }, estimate.groups[0].tuples[0]),
        ),
        el(
          'div',
          { class: 'dossier-estimate-axes' },
          ...estimate.singleAxes.map(axis =>
            el(
              'div',
              { class: 'dossier-estimate-axis' },
              el('span', { class: 'dossier-k' }, axis.label),
              el(
                'span',
                { class: 'dossier-v tnum' },
                el('span', {}, String(axis.level)),
                renderPips(axis.level),
              ),
            ),
          ),
        ),
      );
    } else if (estimate.groups.length) {
      const groupList = el(
        'div',
        { class: 'dossier-estimate-groups' },
        el('div', { class: 'dossier-estimate-axes-label' }, estimate.axes),
        ...estimate.groups.map(group =>
          el(
            'div',
            { class: 'dossier-estimate-group' },
            group.label ? el('span', { class: 'dossier-estimate-group-lbl' }, group.label) : null,
            el(
              'div',
              { class: 'dossier-estimate-chips' },
              ...group.tuples.map(tuple => el('span', { class: 'dossier-estimate-chip mono' }, tuple)),
            ),
          ),
        ),
      );
      estimateBox.append(
        el(
          'details',
          {
            class: 'dossier-estimate-details',
            open: estimate.totalCandidates <= 6 && estimate.groups.length <= 2,
          },
          el('summary', { class: 'dossier-estimate-summary' }, estimate.summary),
          groupList,
        ),
      );
    } else {
      estimateBox.append(el('p', { class: 'dossier-estimate-empty' }, estimate.summary));
    }
    return el('section', { class: 'dossier-sec dossier-estimate-sec' }, estimateHead, estimateBox);
  }

  if (map) {
    const section = terrainSection(estimate);
    leftCol.append(section);
    ctx.onTerrainReady?.(() => {
      estimate = describeTerrainEstimate(map.terrainInference);
      section.replaceWith(terrainSection(estimate));
    });
  }

  // Right Column: Save Format + 2x2 Metrics + Dedicated Scrollable Mods & DLCs + Reading Notes
  const rightCol = el('div', { class: 'dossier-col dossier-col-side' });

  if (version !== undefined) {
    rightCol.append(
      el(
        'div',
        { class: 'dossier-sec' },
        el('div', { class: 'dossier-sec-head' }, el('span', { class: 'dossier-sec-title' }, ui('存档版本', 'Save Version'))),
        el(
          'div',
          { class: 'dossier-ver-card' },
          el(
            'div',
            { class: 'dossier-ver-row' },
            el('span', { class: 'muted' }, ui('存档格式', 'Save format')),
            el('strong', { class: 'mono' }, String(version)),
          ),
          el(
            'p',
            { class: 'dossier-ver-note muted' },
            ui('存档仅记录格式号，不包含写档时的游戏 Build 号。', 'Saves record only the format number, not the game Build version.'),
          ),
        ),
      ),
    );
  }

  if (stats) {
    const pop = resolvePopulation(map);
    const fmtNum = (n: number): string => n.toLocaleString(locale);
    const lineCount = stats.lines ?? map?.routes?.lines.length ?? 0;
    const metricGrid = el(
      'div',
      { class: 'dossier-metric-grid' },
      el(
        'div',
        { class: 'dossier-metric' },
        el('span', { class: 'dossier-metric-num tnum' }, sizeKm || '—'),
        el('span', { class: 'dossier-metric-lbl' }, tilesLabel || ui('实测地图尺寸', 'Measured size')),
      ),
      el(
        'div',
        { class: 'dossier-metric' },
        el('span', { class: 'dossier-metric-num tnum' }, pop !== undefined ? `${stats.cities} / ${fmtNum(pop)}` : String(stats.cities)),
        el('span', { class: 'dossier-metric-lbl' }, pop !== undefined ? ui('城市 · 总人口', 'Cities · Population') : ui('城市', 'Cities')),
      ),
      el(
        'div',
        { class: 'dossier-metric' },
        el('span', { class: 'dossier-metric-num tnum' }, `${stats.industries} / ${stats.railStations}`),
        el('span', { class: 'dossier-metric-lbl' }, ui('产业 · 火车站', 'Industries · Stations')),
      ),
      el(
        'div',
        { class: 'dossier-metric' },
        el('span', { class: 'dossier-metric-num tnum' }, lineCount ? String(lineCount) : String(stats.airports)),
        el(
          'span',
          { class: 'dossier-metric-lbl' },
          lineCount
            ? (stats.airports ? ui(`运营线路 · ${stats.airports} 座机场`, `Lines · ${stats.airports} airports`) : ui('运营线路', 'Transport lines'))
            : ui('机场', 'Airports'),
        ),
      ),
    );
    rightCol.append(
      el(
        'div',
        { class: 'dossier-sec' },
        el('div', { class: 'dossier-sec-head' }, el('span', { class: 'dossier-sec-title' }, ui('存档概况', 'Save Overview'))),
        metricGrid,
      ),
    );
  }

  rightCol.append(buildModsModule(packages, Boolean(map), manualCopy, onToast));
  if (notes.length) rightCol.append(...notes);

  const columns = el('div', { class: 'dossier-columns' }, leftCol, rightCol);
  columns.addEventListener('click', event => {
    const target = event.target as Node | null;
    if (seedInfoWrap && closeSeedInfo && (!target || !seedInfoWrap.contains(target))) {
      closeSeedInfo();
    }
  });
  return {
    summary,
    meta: [submeta, manualCopy.box, columns],
    headActions,
    expandable: Boolean(stats || map || createdAt || author),
  };
}

export function buildSharedHeadingContext(
  record: PublicMapRecord,
  map: MapData | null,
  notes: HTMLElement[],
  deps: Pick<MapHeadingContext, 'locale' | 'fmtDate' | 'onToast' | 'onClose'>,
): MapHeadingContext {
  return {
    kind: 'shared',
    title: record.title,
    author: record.author || undefined,
    createdAt: record.createdAt,
    stats: record.stats,
    map,
    notes,
    ...deps,
  };
}
