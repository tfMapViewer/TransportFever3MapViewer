import { setHomeActive } from './home.ts';
import { ui } from '../viewer/site-language.ts';
import { pageVisit, statisticsChoice, setStatisticsChoice } from './traffic.ts';
import { forgetPublication, pendingPublications, publicationLabel, publicationStatus } from './publication.ts';
import {
  $,
  $$,
  api,
  fmtDate,
  h,
  mine,
  overlay,
  ownerControls,
  statLine,
  toast,
  voteButtons,
} from './api.ts';
import type { ApiError } from './api.ts';
import type { SaveInput, SaveLoadCallbacks, SaveLoadTask } from './save-loader.ts';
import type { LeaderboardResponse, PublicMapRecord } from '../shared/types.ts';
import type { ViewerController, MapHeadingOptions } from '../viewer/viewer-page.ts';

const language = $<HTMLSelectElement>('#site-language');
language.add(new Option('简体中文', 'zh-CN'));
language.add(new Option('English', 'en'));
language.value = document.documentElement.lang;
$('.site-language-control').hidden = false;
function refreshPrivacySettings(): void {
  const choice = statisticsChoice();
  $('#stats-prompt').hidden = Boolean(choice) || location.pathname === '/privacy';
  $('#stats-status').textContent = choice === 'allow'
    ? ui('当前已允许使用统计。', 'Usage statistics are on.')
    : ui('当前仅启用必要功能。', 'Only necessary features are enabled.');
}
for (const button of $$('[data-stats]')) {
  button.onclick = () => {
    setStatisticsChoice(button.dataset.stats === 'allow');
    refreshPrivacySettings();
  };
}
window.addEventListener('pageshow', refreshPrivacySettings);
let resumeAfterReload: unknown = history.state?.resumePreview ?? null;
if (resumeAfterReload) {
  const { resumePreview: _ignored, ...entry } = history.state;
  history.replaceState(entry, '');
}
function applyLanguage(lang: string): void {
  document.cookie = `tf3_lang=${lang}; Path=/; Max-Age=31536000; SameSite=Lax`;
  location.reload();
}
let viewing = 0;
let openRequest = 0;
let pendingOpenRequest: number | null = null;
let viewerModulePromise: Promise<ViewerController> | null = null;
let viewerInstance: ViewerController | null = null;
type SaveLoaderModule = typeof import('./save-loader.ts');
let saveLoaderPromise: Promise<SaveLoaderModule> | null = null;
let saveLoaderModule: SaveLoaderModule | null = null;

language.onchange = () => {
  const selected = language.value;
  language.value = document.documentElement.lang;
  if (selected === document.documentElement.lang) return;
  if (pendingOpenRequest !== null && pendingOpenRequest === openRequest) {
    toast(ui('正在打开存档，请等待读取完成后再切换语言。', 'Opening save. Wait until it finishes before switching languages.'));
    return;
  }
  const decision = viewerInstance?.prepareLanguageChange(selected);
  if (decision === 'blocked' || decision === 'deferred') return;
  if (resumeAfterReload) {
    try {
      const base = history.state && typeof history.state === 'object' ? history.state : {};
      history.replaceState({ ...base, resumePreview: resumeAfterReload }, '');
    } catch {
      toast(ui('浏览器无法保存当前预览，请稍后再切换语言。', 'Your browser could not save this preview. Try switching languages later.'));
      return;
    }
  }
  applyLanguage(selected);
};

function loadSaveLoader(): Promise<SaveLoaderModule> {
  if (saveLoaderModule) return Promise.resolve(saveLoaderModule);
  return (saveLoaderPromise ??= import('./save-loader.ts').then(mod => {
    saveLoaderModule = mod;
    return mod;
  }).catch(err => {
    saveLoaderPromise = null;
    throw err;
  }));
}

function openSave(input: SaveInput, callbacks: SaveLoadCallbacks): SaveLoadTask {
  if (saveLoaderModule) return saveLoaderModule.startSaveWorker(input, callbacks);
  let cancelled = false;
  let task: SaveLoadTask | null = null;
  let pendingChoice: number | null = null;
  void loadSaveLoader()
    .then(mod => {
      if (cancelled) return;
      task = mod.startSaveWorker(input, callbacks);
      if (pendingChoice !== null) {
        task.choose(pendingChoice);
        pendingChoice = null;
      }
    })
    .catch(() => {
      if (!cancelled) {
        overlay(undefined, ui('加载失败：存档解析组件未能加载，请刷新页面重试。', 'Could not load the save reader. Refresh the page to try again.'), null, true, chunkFailOpts);
      }
    });
  return {
    choose(index: number): void {
      if (cancelled) return;
      if (task) task.choose(index);
      else pendingChoice = index;
    },
    cancel(): void {
      cancelled = true;
      task?.cancel();
      task = null;
    },
  };
}

function loadViewer(): Promise<ViewerController> {
  if (viewerInstance) return Promise.resolve(viewerInstance);
  return (viewerModulePromise ??= import('../viewer/viewer-page.ts').then(mod => {
    viewerInstance = mod.createViewerController({
      showPage,
      setMapHeading,
      closeMapDetails: () => changeHeaderDisclosure($('#meta-toggle'), false),
      showError,
      navigate,
      route,
      getViewingTicket: () => viewing,
      openSave,
      applyLanguage,
      onMapPublished: () => kofiNudge.onMapPublished(),
    });
    return viewerInstance;
  }).catch(err => {
    viewerModulePromise = null;
    throw err;
  }));
}

for (const input of $$<HTMLInputElement>('input[name=title]')) {
  input.addEventListener('input', () => input.setCustomValidity(''));
}

$('#ov-retry').onclick = () => {
  if ($('#ov-retry').dataset.action === 'reload') {
    location.reload();
    return;
  }
  if (location.pathname === '/local' && viewerInstance?.retryLocal()) return;
  route();
};
$('#cancel-edit').onclick = () => $<HTMLDialogElement>('#edit-dialog').close();
$('#edit-dialog').addEventListener('cancel', e => {
  if ($<HTMLButtonElement>('#cancel-edit').disabled) e.preventDefault();
});
const headerDisclosures = [
  { button: $('#home-theme'), panel: $('#home-themes') },
  { button: $('#meta-toggle'), panel: $('#map-details') },
  { button: $('#nav-toggle'), panel: $('#site-destinations') },
];
function closeHeaderDisclosures(): void {
  for (const { button } of headerDisclosures) button.setAttribute('aria-expanded', 'false');
}
function changeHeaderDisclosure(button: HTMLElement, expanded: boolean): void {
  if (button.getAttribute('aria-expanded') === String(expanded)) return;
  button.setAttribute('aria-expanded', String(expanded));
  button.dispatchEvent(new Event('change'));
}
for (const { button, panel } of headerDisclosures) {
  button.onclick = () => {
    if ((button as HTMLButtonElement).disabled) return;
    changeHeaderDisclosure(button, button.getAttribute('aria-expanded') !== 'true');
  };
  document.addEventListener('click', e => {
    const target = e.target as Node;
    if (target !== language && !button.contains(target) && !panel.contains(target)) changeHeaderDisclosure(button, false);
  });
}
document.addEventListener('keydown', e => {
  if (e.key !== 'Escape' || document.querySelector('dialog[open]')) return;
  const disclosure = headerDisclosures.find(({ button }) => button.offsetWidth && button.getAttribute('aria-expanded') === 'true');
  if (!disclosure) return;
  changeHeaderDisclosure(disclosure.button, false);
  disclosure.button.focus();
  e.preventDefault();
});

function setMapHeading(title: string, options?: string | MapHeadingOptions, notes: HTMLElement[] = []): void {
  const titleEl = $('#v-title');
  titleEl.textContent = title;
  titleEl.title = title;
  $('#v-full-title').textContent = title;
  const toggle = $<HTMLButtonElement>('#meta-toggle');
  if (!options || typeof options === 'string') {
    const summary = options || '';
    $('#v-summary').textContent = summary;
    $('#v-head-actions').replaceChildren();
    $('#v-meta').replaceChildren(summary, ...notes);
    toggle.disabled = !summary;
    if (!summary) changeHeaderDisclosure(toggle, false);
    return;
  }
  const { summary = [], meta = [], headActions = [], expandable = true } = options;
  $('#v-summary').replaceChildren(...summary);
  $('#v-head-actions').replaceChildren(...headActions);
  $('#v-meta').replaceChildren(...meta);
  toggle.disabled = !expandable;
  if (!expandable) changeHeaderDisclosure(toggle, false);
}

// ---- leaderboard
const boardPageSize = 24;

function card(m: PublicMapRecord, rank?: number): HTMLElement {
  const size = `${m.stats.widthKm}×${m.stats.heightKm} km`;
  const thumb = h('img', { src: `/api/maps/${m.id}/thumb?v=2`, alt: '', loading: 'lazy' });
  return h(
    'article',
    { class: 'card' },
    h(
      'a',
      { class: 'thumb', href: '/m/' + m.id, 'data-link': true, 'aria-label': ui('查看 ', 'View ') + m.title },
      thumb,
      rank ? h('span', { class: 'rank' }, '#' + rank) : null,
      h('span', { class: 'size' }, size),
    ),
    h(
      'div',
      { class: 'body' },
      h('h3', {}, h('a', { href: '/m/' + m.id, 'data-link': true }, m.title)),
      h('div', { class: 'muted stats' }, (m.author ? m.author + ' · ' : '') + fmtDate(m.createdAt)),
      h('div', { class: 'stats' }, statLine(m.stats)),
      h('div', { class: 'row' }, voteButtons(m)),
    ),
  );
}

function communityRoute() {
  const query = new URLSearchParams(location.search);
  const requested = query.get('sort');
  const sort = requested === 'hot' || requested === 'top' ? requested : 'new';
  return { page: Number(query.get('page') ?? 1), sort };
}

function communityPath(page: number, sort: string): string {
  const query = new URLSearchParams();
  if (sort !== 'new') query.set('sort', sort);
  if (page > 1) query.set('page', String(page));
  return '/community' + (query.size ? '?' + query : '');
}

const previewCommunityAd = document.querySelector('meta[name="tf3-community-ad"]')?.getAttribute('content') === 'preview';
let boardObserver: IntersectionObserver | undefined;
function loadBoard(): void {
  const ticket = viewing;
  const { page, sort } = communityRoute();
  const start = (page - 1) * boardPageSize;
  let offset = start, loading = false, finished = false;
  const seen = new Set<string>();
  const board = $('#board'), pages = $('#board-pages'), more = $('#board-more');
  const scroller = $('#community');
  board.replaceChildren();
  pages.replaceChildren();
  if (page > 1) {
    pages.append(h('a', { class: 'btn', href: communityPath(page - 1, sort), 'data-link': true }, ui('上一页', 'Previous page')));
  }
  scroller.scrollTop = 0;
  $$('.tabs button').forEach(b => b.setAttribute('aria-pressed', String(b.dataset.sort === sort)));

  async function append(): Promise<void> {
    if (loading || finished || viewing !== ticket) return;
    loading = true;
    boardObserver?.unobserve(more);
    more.hidden = true;
    $('#board-status').hidden = false;
    $('#board-error').hidden = $('#board-empty').hidden = true;
    try {
      const { total, maps } = await api<LeaderboardResponse>(`/api/maps?sort=${sort}&offset=${offset}&limit=${boardPageSize}`);
      if (ticket !== viewing) return;
      if (offset === start && page > 1 && offset >= total) {
        showError(ui('页面不存在', 'Page not found'), ui('这个社区地图分页已不存在。', 'This community maps page does not exist.'));
        return;
      }
      for (const [index, map] of maps.entries()) {
        if (seen.has(map.id)) continue;
        seen.add(map.id);
        board.append(card(map, sort === 'new' ? 0 : offset + index + 1));
      }
      if (previewCommunityAd && offset === start && seen.size >= 4) {
        const after = board.children[3];
        void import('./adsense-preview.ts').then(({ communityAdPreview }) => {
          if (ticket === viewing && after.isConnected) after.after(communityAdPreview());
        }).catch(() => { /* A blocked preview must not interrupt the board. */ });
      }
      offset += maps.length;
      finished = maps.length === 0 || offset >= total;
      $('#board-empty').hidden = seen.size > 0;
      more.hidden = finished;
      if (!finished) boardObserver?.observe(more);
    } catch {
      if (ticket === viewing) $('#board-error').hidden = false;
    } finally {
      loading = false;
      if (ticket === viewing) $('#board-status').hidden = true;
    }
  }
  more.onclick = append;
  $('#board-retry').onclick = append;
  if ('IntersectionObserver' in window) {
    boardObserver = new IntersectionObserver(entries => {
      if (entries.some(entry => entry.isIntersecting) && !more.hidden) void append();
    }, { root: scroller, rootMargin: '0px 0px 160px 0px' });
  }
  void append();
}

$('.tabs').onkeydown = e => {
  if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(e.key)) return;
  e.preventDefault();
  const buttons = $$<HTMLButtonElement>('.tabs button'), i = buttons.indexOf(e.target as HTMLButtonElement);
  const next = e.key === 'Home' ? 0 : e.key === 'End' ? buttons.length - 1 : (i + (e.key === 'ArrowRight' ? 1 : -1) + buttons.length) % buttons.length;
  buttons[next].focus();
  buttons[next].click();
};
$$<HTMLButtonElement>('.tabs button').forEach(b => {
  b.onclick = () => navigate(communityPath(1, b.dataset.sort || 'new'));
});

let mineRender = 0;
let mineRefreshTimer: ReturnType<typeof setTimeout> | undefined;

async function renderMine(): Promise<void> {
  clearTimeout(mineRefreshTimer);
  const render = ++mineRender;
  showPage('mine');
  const box = $('#mine-list'), jobs = pendingPublications();
  const ticket = viewing;
  let stillPending = false;
  $('#mine-empty').hidden = mine.all().length > 0 || jobs.length > 0;
  $('#mine-status').hidden = !mine.all().length && !jobs.length;
  const pendingCards = await Promise.all(jobs.map(async job => {
    let label: string;
    let dismiss = false;
    try {
      const state = await publicationStatus(job);
      if (state.state === 'published') return null;
      label = state.state === 'failed' ? state.error : publicationLabel(state.state);
      dismiss = state.state === 'failed';
    } catch (e) {
      const missing = (e as ApiError)?.status === 404;
      const unconfirmed = (job.unconfirmedUntil || 0) > Date.now();
      dismiss = missing && !unconfirmed;
      label = dismiss ? ui('发布任务已过期或上传未完成。', 'The publication expired or the upload did not finish.')
        : missing ? ui('正在确认是否已上传…', 'Checking whether the upload finished…')
        : ui('暂时无法获取进度。', 'Could not check progress.');
    }
    stillPending ||= !dismiss;
    const button = dismiss ? h('button', { type: 'button' }, ui('移除', 'Dismiss')) : null;
    if (button) button.onclick = () => {
      forgetPublication(job.id);
      if (ticket === viewing && render === mineRender) renderMine();
    };
    return h('article', { class: 'card' }, h('div', { class: 'body' },
      h('h3', {}, job.title), h('div', { class: 'muted' }, label), button));
  }));
  if (ticket !== viewing || render !== mineRender) return;
  const list = mine.all();
  const cards = await Promise.all(list.map(async entry => {
    try {
      const m = await api<PublicMapRecord>('/api/maps/' + entry.id);
      const makeCard = (): HTMLElement => {
        const c = card(m);
        c.querySelector('.row')!.append(...ownerControls(m, () => c.replaceWith(makeCard()), navigate));
        return c;
      };
      return makeCard();
    } catch (e: unknown) {
      if ((e as ApiError)?.status === 404) { mine.remove(entry.id); return null; }
      return h('article', { class: 'card' }, h('div', { class: 'body' }, h('h3', {}, entry.title), h('div', { class: 'muted' }, e instanceof Error ? e.message : ui('加载失败', 'Could not load'))));
    }
  }));
  if (ticket !== viewing || render !== mineRender) return;
  $('#mine-status').hidden = true;
  box.replaceChildren(...pendingCards.filter(c => c !== null), ...cards.filter(c => c !== null));
  if (stillPending) mineRefreshTimer = setTimeout(() => { if (ticket === viewing && render === mineRender) renderMine(); }, 3000);
  $('#mine-empty').hidden = box.children.length > 0;
}

// ---- routing
function setupKofiNudge(): { onPageChange(id: string): void; onMapPublished(): void } {
  const kofi = document.querySelector<HTMLAnchorElement>('.kofi-link');
  if (!kofi) return { onPageChange() {}, onMapPublished() {} };

  const TIMED_MS = 5 * 60 * 1000;
  const EXPAND_DURATION_MS = 6500;
  const PUBLISH_DELAY_MS = 650;
  const VIEWER_SETTLE_MS = 1200;
  const TIMED_KEY = 'tf3.kofi.timedShown';
  const CLICKED_KEY = 'tf3.kofi.clicked';

  const readFlag = (key: string): boolean => {
    try { return sessionStorage.getItem(key) === '1'; } catch { return false; }
  };
  const writeFlag = (key: string): void => {
    try { sessionStorage.setItem(key, '1'); } catch {}
  };

  const kofiPages = new Set(['home', 'community', 'viewer']);
  let clicked = readFlag(CLICKED_KEY);
  let timedDone = readFlag(TIMED_KEY);
  let pendingTimed = false;
  let kofiVisible = false;
  let onViewer = false;
  let hovering = false;
  let focused = false;
  let collapseOnLeave = false;

  let elapsedMs = 0;
  let visibleSince: number | null = document.hidden ? null : Date.now();
  let timedTimer: number | null = null;
  let triggerTimer: number | null = null;
  let collapseTimer: number | null = null;

  const clearTimer = (id: number | null): null => {
    if (id !== null) window.clearTimeout(id);
    return null;
  };

  const collapseNow = (): void => {
    collapseTimer = clearTimer(collapseTimer);
    collapseOnLeave = false;
    kofi.classList.remove('kofi-expanded');
  };

  const scheduleCollapse = (delay: number): void => {
    collapseTimer = clearTimer(collapseTimer);
    collapseTimer = window.setTimeout(() => {
      collapseTimer = null;
      if (hovering || focused) {
        collapseOnLeave = true;
        return;
      }
      collapseNow();
    }, delay);
  };

  const expand = (): void => {
    if (!kofiVisible || clicked || document.hidden) return;
    collapseOnLeave = false;
    kofi.classList.add('kofi-expanded');
    scheduleCollapse(EXPAND_DURATION_MS);
  };

  const fireTimedIfReady = (): void => {
    if (timedDone || clicked) return;
    if (kofiVisible && !document.hidden) {
      timedDone = true;
      pendingTimed = false;
      writeFlag(TIMED_KEY);
      expand();
    } else {
      pendingTimed = true;
    }
  };

  const scheduleTimed = (): void => {
    timedTimer = clearTimer(timedTimer);
    if (timedDone || clicked || pendingTimed || visibleSince === null) return;
    const remaining = Math.max(0, TIMED_MS - elapsedMs);
    timedTimer = window.setTimeout(() => {
      timedTimer = null;
      elapsedMs = TIMED_MS;
      fireTimedIfReady();
    }, remaining);
  };

  const maybeCollapseAfterLeave = (): void => {
    if (collapseOnLeave && !hovering && !focused) {
      collapseOnLeave = false;
      scheduleCollapse(800);
    }
  };

  kofi.addEventListener('pointerenter', () => { hovering = true; });
  kofi.addEventListener('pointerleave', () => { hovering = false; maybeCollapseAfterLeave(); });
  kofi.addEventListener('focusin', () => { focused = true; });
  kofi.addEventListener('focusout', () => { focused = false; maybeCollapseAfterLeave(); });
  kofi.addEventListener('click', () => {
    clicked = true;
    writeFlag(CLICKED_KEY);
    timedTimer = clearTimer(timedTimer);
    triggerTimer = clearTimer(triggerTimer);
    pendingTimed = false;
  });

  document.addEventListener('visibilitychange', () => {
    if (document.hidden) {
      if (visibleSince !== null) {
        elapsedMs += Date.now() - visibleSince;
        visibleSince = null;
      }
      timedTimer = clearTimer(timedTimer);
    } else {
      visibleSince = Date.now();
      if (pendingTimed && kofiVisible && !timedDone && !clicked) {
        triggerTimer = clearTimer(triggerTimer);
        triggerTimer = window.setTimeout(() => {
          triggerTimer = null;
          fireTimedIfReady();
        }, VIEWER_SETTLE_MS);
      } else {
        scheduleTimed();
      }
    }
  });

  scheduleTimed();

  return {
    onPageChange(id: string): void {
      kofiVisible = kofiPages.has(id);
      onViewer = id === 'viewer';
      triggerTimer = clearTimer(triggerTimer);
      collapseNow();
      if (kofiVisible && pendingTimed && !timedDone && !clicked && !document.hidden) {
        triggerTimer = window.setTimeout(() => {
          triggerTimer = null;
          fireTimedIfReady();
        }, VIEWER_SETTLE_MS);
      }
    },
    onMapPublished(): void {
      if (clicked || !onViewer) return;
      triggerTimer = clearTimer(triggerTimer);
      triggerTimer = window.setTimeout(() => {
        triggerTimer = null;
        expand();
      }, PUBLISH_DELAY_MS);
    },
  };
}

const kofiNudge = setupKofiNudge();

const resumeHosts: Record<string, string> = {
  home: '#home .secondary',
  mine: '#mine .board-head',
  community: '#community .board-head',
};

function showPage(id: string): void {
  setHomeActive(id === 'home');
  if (id !== 'community') document.querySelector('.community-ad')?.remove();
  if (id === 'community' || id === 'mine') {
    const { page, sort } = communityRoute();
    const sortLabel = sort === 'hot' ? ui(' · 热门', ' · Trending') : sort === 'top' ? ui(' · 净赞最多', ' · Top rated') : '';
    const pageLabel = page > 1 ? ui(` · 第${page}页`, ` · Page ${page}`) : '';
    const label = id === 'mine' ? ui('我的发布', 'My maps') : ui('社区地图', 'Community maps') + sortLabel + pageLabel;
    document.title = label + ui(' · 狂热运输3存档查看器', ' · Transport Fever 3 Save Viewer');
  }
  const resumeHost = resumeHosts[id];
  const resume = $('#resume-local');
  resume.hidden = !resumeHost || !(resumeAfterReload || viewerInstance?.canResumeLocal());
  if (resumeHost) $(resumeHost).after(resume);
  $$('.page').forEach(p => { p.hidden = p.id !== id; });
  $('#viewer-heading').hidden = id !== 'viewer';
  if (id !== 'viewer') closeHeaderDisclosures();
  kofiNudge.onPageChange(id);
  for (const link of $$('.top a[data-link]')) {
    if (link.getAttribute('href') === location.pathname) link.setAttribute('aria-current', 'page');
    else link.removeAttribute('aria-current');
  }
}

function showError(title: string, text: string): void {
  showPage('error');
  $('#error-title').textContent = title;
  $('#error-text').textContent = text;
  document.title = title + ui(' · 狂热运输3存档查看器', ' · Transport Fever 3 Save Viewer');
}

function navigate(path: string, replace = false, state: unknown = null): void {
  if (path === '/privacy' && !replace) {
    if (location.pathname === path) return;
    state = { openedPrivacyInApp: true };
  }
  history[replace ? 'replaceState' : 'pushState'](state, '', path);
  route();
}

$('#close-privacy').onclick = () => {
  if (history.state?.openedPrivacyInApp) history.back();
  else navigate('/', true);
};

$('#resume-local').onclick = () => {
  if (resumeAfterReload) {
    const entry = resumeAfterReload;
    resumeAfterReload = null;
    navigate('/local', false, entry);
  } else viewerInstance?.resumeLocal();
};

function showViewerShell(title: string, source: string, status: string): void {
  showPage('viewer');
  $('#publish').hidden = true;
  $('#share').hidden = true;
  $('#v-actions').replaceChildren();
  setMapHeading(title);
  overlay(source, status, null);
}

const chunkFailOpts = { canChooseSave: false, retryLabel: ui('刷新页面', 'Refresh page'), reload: true } as const;

function openFile(file: File | undefined): void {
  if (!file) return;
  if (!/\.(sav|zip)$/i.test(file.name)) {
    toast(ui('请选择 .sav 存档或含存档的 .zip 文件', 'Choose a .sav file or a .zip containing a save.'));
    return;
  }
  const confirmed = Boolean(viewerInstance);
  const hasResumablePreview = Boolean(resumeAfterReload) && !(viewerInstance?.canResumeLocal() ?? false);
  if (viewerInstance && !viewerInstance.confirmReplaceLocal()) return;
  if (hasResumablePreview && !confirm(ui('打开其他存档会替换当前未发布的预览。继续吗？', 'Replace the current unpublished preview with another save?'))) return;
  resumeAfterReload = null;
  const request = ++openRequest;
  if (viewerInstance && saveLoaderModule) {
    viewerInstance.startPreview(file, file.name, { confirmed });
    return;
  }
  // Supersede any in-flight route load waiting on the same viewer module promise.
  viewing++;
  pendingOpenRequest = request;
  showViewerShell(file.name, file.name, ui('正在准备地图查看器', 'Preparing map viewer'));
  Promise.all([loadViewer(), loadSaveLoader()])
    .then(([viewer]) => {
      if (request !== openRequest) return;
      viewer.startPreview(file, file.name, { confirmed });
    })
    .catch(() => {
      if (request !== openRequest) return;
      const text = viewerInstance
        ? ui('加载失败：存档解析组件未能加载，请刷新页面重试。', 'Could not load the save reader. Refresh the page to try again.')
        : ui('加载失败：查看器组件未能加载，请刷新页面重试。', 'Could not load the viewer. Refresh the page to try again.');
      overlay(file.name, text, null, true, chunkFailOpts);
    })
    .finally(() => {
      if (pendingOpenRequest === request) pendingOpenRequest = null;
    });
}

let documentRoute = location.pathname + location.search;
function route(): void {
  boardObserver?.disconnect();
  if (location.pathname + location.search !== documentRoute) {
    document.querySelectorAll('link[rel="canonical"], meta[name="description"], meta[property^="og:"]').forEach(node => node.remove());
    delete $('main').dataset.status;
    documentRoute = location.pathname + location.search;
  }
  const path = location.pathname;
  refreshPrivacySettings();
  pageVisit(path);
  document.title = ui('狂热运输3存档查看器', 'Transport Fever 3 Save Viewer');
  openRequest++;
  pendingOpenRequest = null;
  const ticket = ++viewing;
  viewerInstance?.onRouteChange(path);
  closeHeaderDisclosures();
  saveHelp.open = false;
  let m: RegExpMatchArray | null;
  if (['/', '/index.html', '/index.en.html'].includes(path)) showPage('home');
  else if (path === '/community') {
    const { page } = communityRoute();
    if ($('main').dataset.status === '404' || !Number.isSafeInteger(page) || page < 1) {
      showError(ui('页面不存在', 'Page not found'), ui('请检查社区地图分页地址。', 'Check the page number in the URL.'));
    } else {
      showPage('community');
      loadBoard();
    }
  }
  else if (path === '/privacy') {
    showPage('privacy');
    document.title = ui('隐私与 Cookie', 'Privacy & cookies');
  }
  else if (path === '/mine') renderMine();
  else if (path === '/local') {
    if (viewerInstance) {
      viewerInstance.renderLocal();
    } else {
      showViewerShell(ui('本地预览', 'Local preview'), ui('本地预览', 'Local preview'), ui('正在准备地图查看器', 'Preparing map viewer'));
      loadViewer()
        .then(viewer => { if (ticket === viewing) viewer.renderLocal(); })
        .catch(() => {
          if (ticket === viewing) overlay(ui('本地预览', 'Local preview'), ui('加载失败：查看器组件未能加载，请刷新页面重试。', 'Could not load the viewer. Refresh the page to try again.'), null, true, chunkFailOpts);
        });
    }
  } else if ((m = path.match(/^\/m\/([A-Za-z0-9]+)$/))) {
    const id = m[1];
    showViewerShell(ui('正在加载…', 'Loading…'), ui('分享地图', 'Shared map'), ui('正在获取地图信息', 'Loading map details'));
    // Start metadata fetch and viewer bundle load concurrently to eliminate waterfall latency.
    const metaPromise = api<PublicMapRecord>('/api/maps/' + id);
    metaPromise.catch(() => {});
    loadViewer()
      .then(viewer => { if (ticket === viewing) viewer.renderShared(id, ticket, metaPromise); })
      .catch(() => {
        if (ticket === viewing) overlay(ui('分享地图', 'Shared map'), ui('加载失败：查看器组件未能加载，请刷新页面重试。', 'Could not load the viewer. Refresh the page to try again.'), null, true, chunkFailOpts);
      });
  } else {
    showError(ui('页面不存在', 'Page not found'), ui('请检查链接是否完整。', 'Check that the link is complete.'));
  }
}

document.addEventListener('click', e => {
  const a = (e.target as Element | null)?.closest('a[data-link]') as HTMLAnchorElement | null;
  if (!a || e.ctrlKey || e.metaKey || e.shiftKey || e.button !== 0) return;
  e.preventDefault();
  navigate(a.pathname + a.search + a.hash);
});
window.addEventListener('popstate', route);

for (const input of $$<HTMLInputElement>('[data-file]')) {
  input.onchange = e => {
    const el = e.target as HTMLInputElement;
    openFile(el.files?.[0]);
    el.value = '';
  };
}

const saveHelp = $<HTMLDetailsElement>('#save-help');
document.addEventListener('click', e => {
  if (!(e.target as Element | null)?.closest('#save-help')) saveHelp.open = false;
});
saveHelp.onkeydown = e => {
  if (e.key === 'Escape' && saveHelp.open) {
    saveHelp.open = false;
    $('#save-help summary').focus();
  }
};
saveHelp.ontoggle = () => {
  if (saveHelp.open) $('#save-help .help-pop').scrollIntoView({ block: 'nearest' });
};

for (const button of $$('[data-open-save]')) {
  button.onclick = () => $<HTMLInputElement>('[data-file]').click();
}

const coverDrop = (): boolean => viewerInstance?.isCoverDropTarget() ?? false;
const endDrag = (): void => document.body.classList.remove('dragging');
window.addEventListener('blur', endDrag);
document.addEventListener('dragend', endDrag);
document.addEventListener('dragover', e => {
  if (!e.dataTransfer?.types.includes('Files')) return;
  e.preventDefault();
  $('.drag-veil').textContent = coverDrop() ? ui('松开即可设为地图封面', 'Drop to set map cover') : ui('松开即可打开存档', 'Drop to open save');
  document.body.classList.add('dragging');
});
document.addEventListener('dragleave', e => { if (!e.relatedTarget) endDrag(); });
document.addEventListener('drop', e => {
  endDrag();
  if (!e.dataTransfer?.files.length) return;
  e.preventDefault();
  if (coverDrop()) viewerInstance?.handleCoverDrop(e.dataTransfer.files[0]);
  else openFile(e.dataTransfer.files[0]);
});

route();
