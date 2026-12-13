import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { existsSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { chromium } from 'playwright-core';

const CHROMIUM = process.env.CHROMIUM || '/usr/bin/chromium';
const built = existsSync(new URL('../dist/client/index.html', import.meta.url));
const skipReason = !existsSync(CHROMIUM) ? 'chromium missing' : !built ? 'client not built' : false;

let base, server, dir, browser;

before(async () => {
  if (skipReason) return;
  dir = await mkdtemp(join(tmpdir(), 'tf3-lazy-'));
  process.env.DATA_DIR = dir;
  process.env.ENGLISH_HOSTS = 'localhost';
  process.env.KOFI_ENABLED = '1';
  process.env.KOFI_HANDLE = 'example';
  process.env.TRUST_PROXY = '1';
  ({ server } = await import('../server/server.js'));
  await new Promise(ok => server.listen(0, '127.0.0.1', ok));
  base = 'http://127.0.0.1:' + server.address().port;
  browser = await chromium.launch({ executablePath: CHROMIUM, args: ['--no-sandbox'] });
});

after(async () => {
  if (browser) await browser.close();
  if (server) server.close();
  if (dir) await rm(dir, { recursive: true, force: true });
});

function fakeSave(name) {
  return { name, mimeType: 'application/octet-stream', buffer: Buffer.alloc(32) };
}

function minimalValidSave(name) {
  const list = 256;
  const q = list + 32 + 2 * 12;
  const buffer = Buffer.alloc(q + 2 * 8454);
  buffer.writeUInt32LE(0x2a2a6674, 0);
  buffer.writeUInt32LE(604, 4);
  for (const at of [list - 8, list - 4, q - 28, q - 4]) buffer.writeUInt32LE(2, at);
  buffer.writeUInt32LE(1, list + 12);
  for (const at of [q, q + 8454]) buffer.writeUInt32LE(4225, at);
  return { name, mimeType: 'application/octet-stream', buffer };
}

test('home rollout stays in its original half until explicitly switched', { skip: skipReason }, async t => {
  for (const [byte, initial] of [[127, 'bay'], [128, 'classic']]) {
    const context = await browser.newContext({ reducedMotion: 'reduce' });
    t.after(() => context.close());
    const page = await context.newPage();
    // Reverse the random input on reload so a second draw cannot pass as sticky.
    await page.addInitScript(first => {
      const original = crypto.getRandomValues.bind(crypto);
      crypto.getRandomValues = array => {
        if (array.length !== 1) return original(array);
        return array.fill(localStorage.getItem('tf3.home.rollout-v1') ? 255 - first : first);
      };
    }, byte);
    const requests = [];
    page.on('request', req => requests.push(new URL(req.url()).pathname));
    await page.goto(base + '/community');
    assert.equal(await page.evaluate(() => localStorage.getItem('tf3.home.rollout-v1')), null);
    await page.click('.brand');
    const home = page.locator('body');
    assert.equal(await home.getAttribute('data-home'), initial);
    await page.reload();
    assert.equal(await home.getAttribute('data-home'), initial);
    assert.equal(await page.evaluate(() => localStorage.getItem('tf3.home.version')), null);
    assert.equal(requests.some(path => /\/bundle\/(night|day|steam)-/.test(path)), initial === 'bay');
    assert.ok(!requests.includes('/api/visit'));
    const other = await context.newPage();
    await other.goto(base);
    assert.equal(await other.getAttribute('body', 'data-home'), initial);
    await page.click('#home-version');
    const changed = initial === 'bay' ? 'classic' : 'bay';
    await other.waitForSelector('body[data-home=' + changed + ']');
    await page.reload();
    assert.equal(await home.getAttribute('data-home'), changed);
    assert.equal(await page.evaluate(() => localStorage.getItem('tf3.home.rollout-v1')), initial);
    await page.click('#home-version');
    await page.reload();
    assert.equal(await home.getAttribute('data-home'), initial);
    assert.equal(await page.evaluate(() => localStorage.getItem('tf3.home.version')), initial);
  }
});

test('the home page keeps its server-rendered help when the entry script fails', { skip: skipReason }, async t => {
  const page = await browser.newPage();
  t.after(() => page.close());
  await page.route('**/bundle/index-*.js', route => route.abort('failed'));
  await page.goto(base);
  assert.equal(await page.getAttribute('body', 'data-home'), null);
  assert.ok(await page.locator('#launcher-title').isVisible());
  assert.ok(await page.locator('.big-open').isVisible());
  await page.click('#save-help summary');
  assert.ok(await page.locator('.help-pop').isVisible());
  await page.click('.home-footer a.classic-only');
  await page.waitForURL(base + '/community');
});

async function chooseAppearance(page, mode) {
  await page.click('#home-theme');
  await page.click('#home-themes [data-theme=' + mode + ']');
}

test('reselecting the initial bay appearance retries a failed image', { skip: skipReason }, async t => {
  for (const [scene, colorScheme, origin] of [
    ['day', 'light', base], ['night', 'dark', base.replace('127.0.0.1', 'localhost')],
  ]) {
    const page = await browser.newPage({ colorScheme });
    t.after(() => page.close());
    await page.addInitScript(() => localStorage.setItem('tf3.home.version', 'bay'));
    let attempts = 0;
    await page.route('**/bundle/' + scene + '-*.webp', route =>
      ++attempts === 1 ? route.abort('failed') : route.continue());
    await page.goto(origin);
    assert.equal(attempts, 1);
    assert.equal(await page.getAttribute('body', 'data-scene'), scene);
    await chooseAppearance(page, scene);
    const image = page.locator('#bay-' + scene);
    await image.evaluate(el => el.decode());
    assert.equal(attempts, 2);
    assert.ok(await image.evaluate(el => el.naturalWidth > 0));
  }
});

test('bay appearance follows system changes, respects manual choices and only fetches needed scenes', { skip: skipReason }, async t => {
  const page = await browser.newPage({ colorScheme: 'light', reducedMotion: 'no-preference' });
  t.after(() => page.close());
  await page.addInitScript(() => localStorage.setItem('tf3.home.version', 'bay'));
  const pictures = [];
  page.on('request', req => {
    const name = new URL(req.url()).pathname.match(/\/bundle\/(day|night|steam)-/);
    if (name) pictures.push(name[1]);
  });
  await page.goto(base);
  assert.deepEqual(pictures, ['day']);
  assert.equal(await page.getAttribute('body', 'data-scene'), 'day');
  assert.equal(await page.getAttribute('[data-theme=system]', 'aria-pressed'), 'true');
  assert.equal(await page.locator('#home-steam').count(), 0);
  const labels = await page.locator('#home-themes button').allTextContents();
  assert.deepEqual(labels.map(label => label.trim()), ['浅色', '深色', '跟随系统']);
  await page.click('#home-theme');
  await page.keyboard.press('Escape');
  assert.ok(await page.locator('#home-themes').isHidden());
  assert.ok(await page.locator('#home-theme:focus').count());

  // Delayed night must neither blank the day panorama nor override a newer choice.
  let release;
  const hold = new Promise(resolve => { release = resolve; });
  t.after(release);
  await page.route('**/bundle/night-*.webp', async route => {
    await hold;
    await route.continue();
  });
  const requested = page.waitForRequest('**/bundle/night-*.webp');
  await page.emulateMedia({ colorScheme: 'dark' });
  await requested;
  assert.equal(await page.getAttribute('body', 'data-scene'), 'day');
  await chooseAppearance(page, 'day');
  release();
  await page.evaluate(() => document.querySelector('#bay-night').decode());
  assert.equal(await page.getAttribute('body', 'data-scene'), 'day');
  await chooseAppearance(page, 'system');
  await page.waitForSelector('body[data-scene=night]');
  assert.ok(await page.locator('#bay-night').evaluate(el => el.getAnimations().some(a => a.transitionProperty === 'opacity')));
  await page.emulateMedia({ colorScheme: 'light' });
  await page.waitForSelector('body[data-scene=day]');
  await chooseAppearance(page, 'night');
  await page.waitForSelector('body[data-scene=night]');
  await page.reload();
  assert.equal(await page.getAttribute('body', 'data-scene'), 'night');
  assert.equal(await page.getAttribute('[data-theme=night]', 'aria-pressed'), 'true');
  await page.evaluate(() => localStorage.setItem('tf3.home.scene', 'steam'));
  await page.reload();
  assert.equal(await page.getAttribute('[data-theme=day]', 'aria-pressed'), 'true');
  assert.ok(!pictures.includes('steam'));
});

test('home with storage disabled defaults to classic and allows in-page choices', { skip: skipReason }, async t => {
  const page = await browser.newPage();
  t.after(() => page.close());
  await page.addInitScript(() => {
    for (const key of ['localStorage', 'sessionStorage']) {
      Object.defineProperty(window, key, { get() { throw new DOMException('Blocked', 'SecurityError'); } });
    }
  });
  await page.goto(base);
  assert.equal(await page.getAttribute('body', 'data-home'), 'classic');
  await page.click('#home-version');
  await chooseAppearance(page, 'day');
  await page.click('.bay-community');
  await page.goBack();
  assert.equal(await page.getAttribute('body', 'data-scene'), 'day');
  await page.reload();
  assert.equal(await page.getAttribute('body', 'data-home'), 'classic');
});

test('bay home retains scenes and version across language and route changes, opens a real preview', { skip: skipReason }, async t => {
  const context = await browser.newContext({ viewport: { width: 390, height: 844 }, reducedMotion: 'reduce' });
  t.after(() => context.close());
  const page = await context.newPage();
  await page.goto(base);
  if (await page.getAttribute('body', 'data-home') === 'classic') await page.click('#home-version');
  assert.equal(await page.textContent('#home-version'), '返回旧版');
  assert.ok(await page.getByRole('heading', { name: '打开存档，查看地图' }).isVisible());
  const theme = page.locator('#home-theme');
  await theme.press('Space');
  await page.click('[data-theme=day]');
  await page.waitForSelector('body[data-scene=day]');
  await Promise.all([page.waitForNavigation(), page.selectOption('#site-language', 'en')]);
  assert.equal(await page.getAttribute('body', 'data-scene'), 'day');
  assert.equal(await page.textContent('#home-version'), 'Classic home');
  assert.equal(await theme.getAttribute('aria-label'), 'Home appearance');
  assert.equal(await theme.getAttribute('title'), 'Light');
  assert.equal(await page.locator('#bay-night').evaluate(el => getComputedStyle(el).transitionDuration), '0s');
  assert.ok(await page.getByRole('heading', { name: 'Open a save, explore your map' }).isVisible());
  for (const [width, height] of [[320, 568], [320, 640], [390, 844], [1440, 900]]) {
    await page.setViewportSize({ width, height });
    for (const selector of ['#home-version', '.big-open', '#home-theme', '.bay-community', '#stats-prompt [data-stats=deny]']) {
      assert.ok(await page.locator(selector).evaluate(el => {
        const r = el.getBoundingClientRect();
        return r.left >= 0 && r.right <= innerWidth && el.contains(document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2));
      }), selector + ' at width ' + width);
    }
  }
  await page.click('#save-help summary');
  assert.ok(await page.locator('.help-pop').isVisible());
  await page.keyboard.press('Escape');
  await chooseAppearance(page, 'night');
  await page.waitForSelector('body[data-scene=night]');
  await page.click('.bay-community');
  await page.waitForURL(base + '/community');
  assert.equal(await page.getAttribute('body', 'data-scene'), null);
  assert.ok(await page.locator('#home-version').isHidden());
  await page.goBack();
  assert.equal(await theme.getAttribute('title'), 'Dark');
  const [picker] = await Promise.all([page.waitForEvent('filechooser'), page.click('.big-open')]);
  await picker.setFiles(minimalValidSave('bay.sav'));
  await page.waitForSelector('#publish:not([hidden])');
  assert.equal(await page.getAttribute('body', 'data-home'), null);
  await page.click('.brand');
  await page.click('#home-version');
  assert.equal(await page.textContent('#home-version'), 'Try new home');
  assert.ok(await page.locator('#resume-local').isVisible());
  await page.click('#home-version');
  await page.click('#resume-local');
  await page.waitForSelector('#publish:not([hidden])');
  assert.equal(await page.textContent('#v-title'), 'bay.sav');
});

test('navigating away while viewer chunk is loading cancels pending open and stale errors', { skip: skipReason }, async () => {
  // Case 1: chunk eventually resolves after user navigated to /community
  {
    const context = await browser.newContext();
    const page = await context.newPage();
    let release;
    const held = new Promise(resolve => { release = resolve; });
    await page.route('**/bundle/viewer-page-*.js', async route => {
      await held;
      await route.continue();
    });
    await page.goto(base + '/');
    await page.setInputFiles('#file', fakeSave('first.sav'));
    await page.waitForSelector('#overlay:not([hidden])');
    assert.equal(await page.textContent('#ov-source'), 'first.sav');
    assert.equal(await page.textContent('#ov-text'), '正在准备地图查看器');
    await page.getByRole('link', { name: '社区地图' }).click();
    await page.waitForURL(base + '/community');
    release();
    await page.waitForTimeout(400);
    assert.equal(new URL(page.url()).pathname, '/community');
    assert.equal(await page.locator('#community').isVisible(), true);
    assert.equal(await page.locator('#viewer').isVisible(), false);
    await context.close();
  }

  // Case 2: chunk fails after user navigated away — no stale error overlay or toast
  {
    const context = await browser.newContext();
    const page = await context.newPage();
    let release;
    const held = new Promise(resolve => { release = resolve; });
    await page.route('**/bundle/viewer-page-*.js', async route => {
      await held;
      await route.fulfill({ status: 500, contentType: 'text/plain', body: 'boom' });
    });
    await page.goto(base + '/');
    await page.setInputFiles('#file', fakeSave('broken.sav'));
    await page.waitForSelector('#overlay:not([hidden])');
    await page.getByRole('link', { name: '社区地图' }).click();
    await page.waitForURL(base + '/community');
    release();
    await page.waitForTimeout(300);
    assert.equal(new URL(page.url()).pathname, '/community');
    assert.equal(await page.locator('#viewer').isVisible(), false);
    assert.equal(await page.locator('#toast').isVisible(), false);
    await context.close();
  }

  // Case 3: chunk fails while user waits on openFile from home — persistent error overlay with reload action
  {
    const context = await browser.newContext();
    const page = await context.newPage();
    await page.route('**/bundle/viewer-page-*.js', route => route.fulfill({ status: 500, contentType: 'text/plain', body: 'boom' }));
    await page.goto(base + '/');
    await page.setInputFiles('#file', fakeSave('offline.sav'));
    await page.waitForSelector('.ovbox.err');
    assert.equal(await page.textContent('#ov-source'), 'offline.sav');
    assert.equal(await page.textContent('#ov-retry'), '刷新页面');
    assert.equal(await page.locator('#ov-actions [data-open-save]').isVisible(), false);
    await context.close();
  }
});

test('selecting two saves before viewer chunk loads opens only the latest file without confirm', { skip: skipReason }, async () => {
  const context = await browser.newContext();
  const page = await context.newPage();
  let dialogs = 0;
  page.on('dialog', async d => { dialogs++; await d.dismiss(); });
  let release;
  const held = new Promise(resolve => { release = resolve; });
  await page.route('**/bundle/viewer-page-*.js', async route => {
    await held;
    await route.continue();
  });
  await page.goto(base + '/');
  await page.setInputFiles('#file', fakeSave('first.sav'));
  await page.setInputFiles('#file', fakeSave('second.sav'));
  release();
  await page.waitForURL(base + '/local');
  await page.waitForFunction(() => document.querySelector('#v-title').textContent === 'second.sav');
  await page.waitForTimeout(300);
  assert.equal(await page.textContent('#v-title'), 'second.sav');
  assert.equal(dialogs, 0);
  await context.close();
});

test('selecting a local save while a shared page viewer chunk fails exposes retry actions and keeps window clean', { skip: skipReason }, async () => {
  const context = await browser.newContext();
  const page = await context.newPage();
  let release;
  let failOnce = true;
  const held = new Promise(resolve => { release = resolve; });
  await page.route('**/bundle/viewer-page-*.js', async route => {
    if (failOnce) {
      failOnce = false;
      await held;
      await route.fulfill({ status: 500, contentType: 'text/plain', body: 'boom' });
      return;
    }
    await route.continue();
  });

  await page.goto(base + '/m/zzzzzzzzzz');
  await page.waitForSelector('#overlay:not([hidden])');
  await page.setInputFiles('#file', fakeSave('local-during-shared.sav'));
  assert.equal(await page.textContent('#ov-source'), 'local-during-shared.sav');
  assert.equal(await page.textContent('#ov-text'), '正在准备地图查看器');
  release();
  await page.waitForSelector('.ovbox.err');
  assert.equal(await page.locator('#ov-actions').isVisible(), true);
  assert.equal(await page.locator('#ov-retry').isVisible(), true);
  assert.equal(await page.textContent('#ov-retry'), '刷新页面');
  assert.equal(await page.locator('#ov-actions [data-open-save]').isVisible(), false);
  assert.equal(await page.textContent('#ov-source'), 'local-during-shared.sav');

  // Clicking retry reloads the shared route and resolves cleanly (404 invalid link page), without exposing __tf3Viewer.
  await page.click('#ov-retry');
  await page.waitForSelector('#error:not([hidden])');
  assert.equal(await page.evaluate(() => '__tf3Viewer' in window), false);
  await context.close();
});

test('shared map fetch error hides choose-save button and keeps retry label', { skip: skipReason }, async () => {
  const context = await browser.newContext();
  const page = await context.newPage();
  await page.route('**/api/maps/zzzzzzzzzz', route => route.fulfill({
    status: 500,
    contentType: 'application/json',
    body: JSON.stringify({ error: '服务暂时不可用' }),
  }));
  await page.goto(base + '/m/zzzzzzzzzz');
  await page.waitForSelector('.ovbox.err');
  assert.equal(await page.locator('#ov-actions').isVisible(), true);
  assert.equal(await page.locator('#ov-actions [data-open-save]').isVisible(), false);
  assert.equal(await page.textContent('#ov-retry'), '重试');
  await context.close();
});

test('save-loader chunk failure recovers via reload while bad-save errors keep in-place retry', { skip: skipReason }, async () => {
  const context = await browser.newContext();
  const page = await context.newPage();
  let saveLoaderRequests = 0;
  await page.route('**/bundle/save-loader-*.js', async route => {
    saveLoaderRequests++;
    if (saveLoaderRequests === 1) {
      await route.fulfill({ status: 503, contentType: 'text/plain', body: 'unavailable' });
      return;
    }
    await route.continue();
  });

  await page.goto(base + '/');
  await page.setInputFiles('#file', fakeSave('recover.sav'));
  await page.waitForSelector('.ovbox.err');
  assert.equal(saveLoaderRequests, 1);
  assert.equal(await page.textContent('#ov-source'), 'recover.sav');
  assert.equal(await page.textContent('#ov-retry'), '刷新页面');
  assert.equal(await page.locator('#ov-actions [data-open-save]').isVisible(), false);

  // Clicking reload clears the browser's failed ES-module cache and returns cleanly to home.
  await Promise.all([page.waitForLoadState('load'), page.click('#ov-retry')]);
  await page.waitForSelector('#home:not([hidden])');

  // After recovery, selecting a corrupt/too-small save fetches save-loader, runs the worker, and keeps in-place retry.
  await page.setInputFiles('#file', fakeSave('recover.sav'));
  await page.waitForSelector('.ovbox.err');
  assert.equal(saveLoaderRequests, 2);
  assert.match(await page.textContent('#ov-text'), /读取失败：/);
  assert.equal(await page.textContent('#ov-retry'), '重试');
  assert.equal(await page.locator('#ov-actions [data-open-save]').isVisible(), true);

  // Clicking in-place retry on a bad save re-runs local parsing without reloading the page.
  await page.evaluate(() => { window.__stayOnPage = true; });
  await page.click('#ov-retry');
  await page.waitForSelector('.ovbox.err');
  assert.equal(await page.evaluate(() => window.__stayOnPage), true);
  assert.equal(await page.textContent('#ov-retry'), '重试');
  await context.close();
});

test('dismissing replace confirmation after reloading /local keeps restored map interactive', { skip: skipReason }, async () => {
  const context = await browser.newContext();
  const page = await context.newPage();
  await page.goto(base + '/');
  await page.setInputFiles('#file', minimalValidSave('restored.sav'));
  await page.waitForURL(base + '/local');
  await page.waitForSelector('#overlay', { state: 'hidden' });
  await page.waitForFunction(() => Boolean(history.state?.snapshot));

  // Reload /local so viewer is restored from history.state.snapshot without loading save-loader yet.
  await page.reload();
  await page.waitForSelector('#overlay', { state: 'hidden' });
  await page.waitForFunction(() => document.querySelector('#v-title')?.textContent === 'restored.sav');

  // Selecting another save and dismissing the confirm must leave the restored map untouched and interactive.
  const dismissed = page.waitForEvent('dialog').then(async dialog => {
    assert.equal(dialog.type(), 'confirm');
    await dialog.dismiss();
  });
  await Promise.all([dismissed, page.setInputFiles('#file', minimalValidSave('other.sav'))]);
  assert.equal(await page.textContent('#v-title'), 'restored.sav');
  assert.equal(await page.locator('#overlay').isVisible(), false);
  assert.equal(await page.locator('#publish').isVisible(), true);
  assert.equal(await page.evaluate(() => document.querySelector('#viewer-controls').inert), false);
  await page.click('#export summary');
  assert.equal(await page.locator('#export-form').isVisible(), true);
  await context.close();
});

test('synchronous Worker constructor or postMessage failure surfaces actionable error without pageerror', { skip: skipReason }, async () => {
  // Case 1: Worker constructor throws SecurityError (both cold and with save-loader already cached)
  {
    const context = await browser.newContext();
    const page = await context.newPage();
    const pageErrors = [];
    page.on('pageerror', err => pageErrors.push(err));
    await page.addInitScript(() => {
      window.Worker = class BlockedWorker {
        constructor() {
          throw new DOMException('Blocked by security policy', 'SecurityError');
        }
      };
    });

    await page.goto(base + '/');
    await page.setInputFiles('#file', minimalValidSave('blocked-1.sav'));
    await page.waitForSelector('.ovbox.err');
    assert.equal(await page.textContent('#ov-source'), 'blocked-1.sav');
    assert.match(await page.textContent('#ov-text'), /读取失败：/);
    assert.equal(await page.locator('#ov-retry').isVisible(), true);
    assert.equal(await page.locator('#ov-actions [data-open-save]').isVisible(), true);

    // Second open (save-loader already cached) must also fail cleanly without uncaught pageerror.
    await page.setInputFiles('#file', minimalValidSave('blocked-2.sav'));
    await page.waitForFunction(() => document.querySelector('#ov-source')?.textContent === 'blocked-2.sav');
    await page.waitForSelector('.ovbox.err');
    assert.equal(await page.locator('#ov-retry').isVisible(), true);
    assert.equal(pageErrors.length, 0, `unexpected pageerrors: ${pageErrors.map(e => e.message).join('; ')}`);
    await context.close();
  }

  // Case 2: worker.postMessage throws synchronously and terminates the created worker
  {
    const context = await browser.newContext();
    const page = await context.newPage();
    const pageErrors = [];
    page.on('pageerror', err => pageErrors.push(err));
    await page.addInitScript(() => {
      window.__terminated = 0;
      window.Worker = class FailingPostMessageWorker {
        postMessage() { throw new Error('DataCloneError'); }
        terminate() { window.__terminated++; }
      };
    });

    await page.goto(base + '/');
    await page.setInputFiles('#file', minimalValidSave('clone-fail.sav'));
    await page.waitForSelector('.ovbox.err');
    assert.equal(await page.locator('#ov-retry').isVisible(), true);
    assert.equal(await page.evaluate(() => window.__terminated), 1);
    assert.equal(pageErrors.length, 0, `unexpected pageerrors: ${pageErrors.map(e => e.message).join('; ')}`);
    await context.close();
  }
});

test('rapid replacements coalesce main-thread temp sweeps and recover from sweep errors', { skip: skipReason }, async () => {
  const context = await browser.newContext();
  try {
    const page = await context.newPage();
    await page.addInitScript(() => {
      window.workerCount = 0;
      window.sweeps = [];
      window.failNextSweep = false;
      window.lastWorker = null;
      window.Worker = class {
        constructor() { window.workerCount++; window.lastWorker = this; }
        postMessage() {}
        terminate() {}
      };
      navigator.locks.request = (_name, cb) => cb();
      navigator.storage.getDirectory = async () => ({
        async getDirectoryHandle() {
          return {
            async *keys() {
              await new Promise((resolve, reject) => window.sweeps.push({ resolve, reject }));
            },
            async removeEntry() {},
          };
        },
      });
    });
    page.on('dialog', dialog => dialog.accept());
    await page.goto(base);
    await page.setInputFiles('#file', fakeSave('1.sav'));
    // A selection replaced before its worker starts has no temporary files to sweep.
    await page.waitForFunction(() => window.workerCount === 1);
    await page.setInputFiles('#file', fakeSave('2.sav'));
    await page.waitForFunction(() => window.sweeps.length === 1);
    await page.setInputFiles('#file', fakeSave('3.sav'));
    await page.waitForFunction(() => window.workerCount === 3);
    await page.setInputFiles('#file', fakeSave('4.sav'));
    await page.waitForTimeout(350);
    assert.equal(await page.evaluate(() => window.sweeps.length), 1);
    assert.equal(await page.evaluate(() => window.workerCount), 4);
    // Even if the active sweep throws, retries and the queued resweep must still run.
    await page.evaluate(() => window.sweeps[0].reject(new Error('storage busy')));
    await page.waitForFunction(() => window.sweeps.length === 2);
    await page.evaluate(() => window.sweeps[1].resolve());
    await page.waitForFunction(() => window.sweeps.length === 3);
    await page.evaluate(() => window.sweeps[2].resolve());
    await page.waitForTimeout(350);
    assert.equal(await page.evaluate(() => window.sweeps.length), 3);
    // Single terminal error with needsSweep retries after a transient sweep failure.
    await page.evaluate(() => window.lastWorker.onmessage({ data: { type: 'error', error: 'boom', needsSweep: true } }));
    await page.waitForFunction(() => window.sweeps.length === 4);
    await page.evaluate(() => window.sweeps[3].reject(new Error('transient error')));
    await page.waitForFunction(() => window.sweeps.length === 5);
    await page.evaluate(() => window.sweeps[4].resolve());
    await page.waitForTimeout(350);
    assert.equal(await page.evaluate(() => window.sweeps.length), 5);
    assert.equal(await page.evaluate(() => window.workerCount), 4);
    assert.equal(await page.evaluate(() => '__tf3Bench' in window), false);
  } finally { await context.close(); }
});

for (const english of [false, true]) {
  const label = (zh, en) => english ? en : zh;
  test('save help and community navigation without JavaScript in ' + label('Chinese', 'English'), { skip: skipReason }, async () => {
    const origin = english ? base.replace('127.0.0.1', 'localhost') : base;
    const context = await browser.newContext({ javaScriptEnabled: false });
    const db = new DatabaseSync(join(dir, 'app.db'));
    try {
      db.prepare('INSERT INTO maps (id, title, owner_hash, created_at, bytes, stats) VALUES (?, ?, ?, 1, 0, ?)').run(
        'NoJsMap123', '山城铁路', '', JSON.stringify({ cities: 2, industries: 4 }),
      );
      const page = await context.newPage();
      await page.goto(origin);
      assert.equal(await page.locator('link[rel=canonical]').getAttribute('href'), origin + '/');
      assert.match(await page.locator('meta[name=description]').getAttribute('content'), english ? /Transport Fever 3/ : /狂热运输3/);
      assert.ok(await page.getByRole('heading', { name: label('打开存档，查看整张地图', 'Explore your save on an interactive map') }).isVisible());
      await page.getByText(label('在哪里找存档？', 'Where are my saves?'), { exact: true }).click();
      assert.ok(await page.getByText(label('userdata/账号编号/3493540/local/save', 'userdata/account-ID/3493540/local/save'), { exact: true }).isVisible());
      await page.getByRole('link', { name: label('社区地图', 'Community maps'), exact: true }).click();
      assert.ok(await page.getByRole('heading', { name: label('社区地图', 'Community maps') }).isVisible());
      await page.getByRole('link', { name: '山城铁路' }).click();
      assert.ok(await page.getByRole('heading', { name: '山城铁路' }).isVisible());
      assert.ok(await page.getByText(label('山城铁路有 2 座城市、4 处产业。', '山城铁路 — 2 cities and 4 industries.')).isVisible());
    } finally {
      db.prepare('DELETE FROM maps WHERE id = ?').run('NoJsMap123');
      db.close();
      await context.close();
    }
  });

  test('community pagination after startup and refresh in ' + label('Chinese', 'English'), { skip: skipReason }, async () => {
    const origin = english ? base.replace('127.0.0.1', 'localhost') : base;
    const context = await browser.newContext();
    const db = new DatabaseSync(join(dir, 'app.db'));
    try {
      const insert = db.prepare('INSERT INTO maps (id, title, owner_hash, created_at, up, bytes, stats) VALUES (?, ?, ?, ?, ?, 0, ?)');
      for (let i = 0; i < 25; i++) {
        insert.run('Paging' + String(i).padStart(4, '0'), '分页 ' + i, '', Date.now() - 100000 + i, 25 - i, '{}');
      }
      const page = await context.newPage();
      for (const value of ['abc', '9999999999']) {
        const response = await page.goto(origin + '/community?page=' + value);
        assert.equal(response.status(), 404);
        await page.locator('#error:not([hidden])').waitFor();
        assert.equal(await page.locator('#community').isVisible(), false);
      }
      await page.goto(origin + '/community?page=2');
      await page.locator('#board .card').first().waitFor();
      assert.equal(await page.locator('#board h3').first().textContent(), '分页 0');
      await page.getByRole('link', { name: label('上一页', 'Previous page') }).click();
      await page.waitForURL(origin + '/community');
      await page.locator('#board-more').scrollIntoViewIfNeeded();
      await page.waitForFunction(() => document.querySelectorAll('#board .card').length === 25);
      assert.equal(await page.locator('#board h3').last().textContent(), '分页 0');
      await page.getByRole('button', { name: label('热门', 'Trending') }).click();
      await page.waitForURL(origin + '/community?sort=hot');
      await page.reload();
      await page.locator('#board .card').first().waitFor();
      assert.equal(await page.locator('#board h3').first().textContent(), '分页 0');
      assert.equal(await page.title(), label('社区地图 · 热门 · 狂热运输3存档查看器', 'Community maps · Trending · Transport Fever 3 Save Viewer'));
      assert.equal(await page.getByRole('button', { name: label('热门', 'Trending') }).getAttribute('aria-pressed'), 'true');
      await page.goto(origin + '/community?sort=hot&page=2');
      await page.reload();
      assert.equal(await page.locator('link[rel=canonical]').getAttribute('href'), origin + '/community?sort=hot&page=2');
      await page.locator('#board .card').first().waitFor();
      assert.equal(await page.title(), label('社区地图 · 热门 · 第2页 · 狂热运输3存档查看器', 'Community maps · Trending · Page 2 · Transport Fever 3 Save Viewer'));
      assert.equal(await page.locator('#board h3').first().textContent(), '分页 24');
      assert.equal(await page.getByRole('link', { name: label('上一页', 'Previous page') }).getAttribute('href'), '/community?sort=hot');
    } finally {
      db.prepare("DELETE FROM maps WHERE id GLOB 'Paging[0-9][0-9][0-9][0-9]'").run();
      db.close();
      await context.close();
    }
  });
}

test('middle drag rotates the local preview and releases outside the canvas', { skip: skipReason }, async () => {
  const page = await browser.newPage();
  try {
    await page.addInitScript(() => { window.__tf3EnableBench = true; });
    await page.goto(base);
    await page.setInputFiles('#file', minimalValidSave('rotation.sav'));
    await page.waitForFunction(() => window.__tf3Viewer?.view.map && document.querySelector('#overlay').hidden);
    const canvas = await page.locator('#map').boundingBox();
    const x = Math.floor(canvas.x + canvas.width / 2), y = Math.floor(canvas.y + canvas.height / 2);
    const camera = () => page.evaluate(() => {
      const { view } = window.__tf3Viewer;
      return [view.cx, view.cy, view.z, view.angle];
    });
    await page.evaluate(() => {
      window.rotationPicks = 0;
      window.__tf3Viewer.view.onInfo = () => { window.rotationPicks++; };
    });
    const initial = await camera();
    await page.mouse.move(x, y);
    await page.mouse.down({ button: 'middle' });
    assert.deepEqual(await camera(), initial);
    await page.mouse.move(x + 74, y, { steps: 6 });
    const rotated = [...initial.slice(0, 3), 37];
    assert.deepEqual(await camera(), rotated);
    await page.mouse.move(x + 74, canvas.y - 2);
    await page.mouse.up({ button: 'middle' });
    await page.mouse.move(x, y);
    assert.deepEqual(await camera(), rotated);
    assert.equal(await page.evaluate(() => window.rotationPicks), 0);
    await page.evaluate(() => {
      document.addEventListener('contextmenu', e => { window.menuPrevented = e.defaultPrevented; }, { once: true });
    });
    await page.mouse.click(x, y, { button: 'right' });
    assert.equal(await page.evaluate(() => window.menuPrevented), true);
    assert.equal(await page.evaluate(() => window.rotationPicks), 0);
    await page.mouse.down({ button: 'right' });
    await page.mouse.move(x - 40, y - 20);
    await page.mouse.up({ button: 'right' });
    const right = await camera();
    assert.notEqual(right[0], rotated[0]);
    assert.deepEqual(right.slice(2), rotated.slice(2));
    await page.mouse.down({ button: 'left' });
    await page.mouse.move(x, y);
    const afterOppositeDrags = await camera();
    assert.ok(Math.hypot(afterOppositeDrags[0] - rotated[0], afterOppositeDrags[1] - rotated[1]) < 1e-6);
    await page.mouse.up({ button: 'left' });
    await page.mouse.down({ button: 'left' });
    await page.mouse.move(x + 40, y + 20);
    await page.mouse.up({ button: 'left' });
    const panned = await camera();
    const radians = 37 * Math.PI / 180, a = Math.cos(radians), b = Math.sin(radians);
    assert.ok(Math.abs(panned[0] - (rotated[0] - (40 * a + 20 * b) / rotated[2])) < 1e-6);
    assert.ok(Math.abs(panned[1] - (rotated[1] - (40 * b - 20 * a) / rotated[2])) < 1e-6);
    await page.mouse.wheel(0, -100);
    await page.waitForFunction(old => window.__tf3Viewer.view.z > old, panned[2]);
    const zoomed = await camera();
    const dx = x + 40 - (canvas.x + canvas.width / 2), dy = y + 20 - (canvas.y + canvas.height / 2);
    const delta = 1 / panned[2] - 1 / zoomed[2];
    assert.ok(Math.abs(zoomed[0] - panned[0] - (dx * a + dy * b) * delta) < 1e-6);
    assert.ok(Math.abs(zoomed[1] - panned[1] - (dx * b - dy * a) * delta) < 1e-6);
    assert.equal(zoomed[3], 37);
    await page.click('#north');
    await page.waitForFunction(() => window.__tf3Viewer.view.angle === 0);
    assert.deepEqual(await camera(), [...zoomed.slice(0, 3), 0]);
  } finally {
    await page.close();
  }
});

test('camera buttons ease, accept interruption, and respect reduced motion', { skip: skipReason }, async () => {
  const page = await browser.newPage();
  try {
    await page.addInitScript(() => { window.__tf3EnableBench = true; });
    await page.goto(base);
    await page.setInputFiles('#file', minimalValidSave('motion.sav'));
    await page.waitForFunction(() => window.__tf3Viewer?.view.map && document.querySelector('#overlay').hidden);
    // Advance the viewer's animation clock independently of host rendering speed.
    await page.clock.install();
    const state = () => page.evaluate(() => {
      const { cx, cy, z, angle, framing } = window.__tf3Viewer.view;
      return { cx, cy, z, angle, framing };
    });
    const click = id => page.locator(id).evaluate(button => button.click());
    await page.clock.pauseAt(new Date(Date.now() + 1000));
    await page.evaluate(() => window.__tf3Viewer.view.setCamera(20, 30, .2, 350));
    await click('#north');
    await page.clock.runFor(96);
    const mid = await state();
    assert.ok(mid.angle > 350 && mid.angle < 360);
    assert.deepEqual([mid.cx, mid.cy, mid.z], [20, 30, .2]);
    await page.clock.runFor(300);
    assert.equal((await state()).angle, 0);

    await click('#rotate');
    await click('#rotate');
    await page.clock.runFor(600);
    assert.equal((await state()).angle, 180);

    await click('#rotate');
    await page.clock.runFor(80);
    await page.mouse.move(450, 300);
    await page.mouse.down();
    const stopped = await state();
    assert.ok(stopped.angle > 180 && stopped.angle < 270);
    await page.clock.runFor(600);
    assert.deepEqual(await state(), stopped);
    await page.mouse.up();

    await click('#plus');
    await page.clock.runFor(112);
    assert.ok((await state()).z > .2 && (await state()).z < .32);
    await page.clock.runFor(250);
    assert.equal((await state()).z, .2 * 1.6);
    await click('#fit');
    await page.clock.runFor(550);
    assert.equal((await state()).framing, 'contain');

    await page.evaluate(() => window.__tf3Viewer.view.focus({ x: 10, y: 20, city: true }));
    await page.clock.runFor(240);
    const flight = await state();
    assert.notEqual(flight.cx, 10);
    assert.notEqual(flight.z, .24);
    await page.clock.runFor(400);
    assert.deepEqual(await state(), { cx: 10, cy: 20, z: .24, angle: stopped.angle, framing: null });

    await page.emulateMedia({ reducedMotion: 'reduce' });
    await click('#north');
    assert.equal((await state()).angle, 0);
    await click('#fill');
    assert.equal((await state()).framing, 'cover');
  } finally {
    await page.close();
  }
});

test('published camera survives framing, resize and reload while default links stay adaptive', { skip: skipReason }, async () => {
  const page = await browser.newPage({ viewport: { width: 1280, height: 800 }, reducedMotion: 'reduce' });
  try {
    await page.addInitScript(() => {
      window.__tf3EnableBench = true;
      window.cameraWrites = [];
      const replace = history.replaceState.bind(history);
      history.replaceState = (state, title, url) => {
        if (url && new URL(url, location.href).pathname.startsWith('/m/')) window.cameraWrites.push(String(url));
        replace(state, title, url);
      };
    });
    const ready = () => page.waitForFunction(() => window.__tf3Viewer?.view.map && document.querySelector('#overlay').hidden);
    const openSave = async name => {
      await page.goto(base);
      await page.setInputFiles('#file', minimalValidSave(name));
      await ready();
    };
    const publish = async (cover = 'whole') => {
      await page.click('#publish summary');
      await page.selectOption('#publish-form [name=coverSource]', cover);
      assert.equal(await page.isChecked('#publish-form [name=defaultCamera]'), false);
      await page.click('#publish-form button[type=submit]');
      await page.waitForURL(url => url.pathname.startsWith('/m/'));
    };
    const camera = () => page.evaluate(() => {
      const { cx, cy, z, angle } = window.__tf3Viewer.view;
      return [Number(cx.toFixed(1)), Number(cy.toFixed(1)), Number(z.toFixed(6)), angle];
    });
    const hashCamera = () => new URL(page.url()).hash.slice(2).split(',').map(Number);

    await openSave('default.sav');
    await publish();
    const defaultUrl = page.url();
    assert.equal(new URL(defaultUrl).hash, '');
    await page.setViewportSize({ width: 390, height: 840 });
    await page.waitForFunction(() => window.__tf3Viewer.view.cv.width === Math.round(390 * devicePixelRatio));
    assert.equal(new URL(page.url()).hash, '');
    assert.equal(await page.evaluate(() => window.cameraWrites.length), 1);

    await page.setViewportSize({ width: 1280, height: 800 });
    await openSave('chosen.sav');
    await page.mouse.move(500, 350);
    await page.mouse.down({ button: 'middle' });
    await page.mouse.move(574, 350);
    await page.mouse.up({ button: 'middle' });
    await page.click('#fit');
    const chosen = await camera();
    assert.equal(chosen[3], 37);
    await publish('view');
    assert.deepEqual(hashCamera(), chosen);
    assert.equal(await page.evaluate(() => window.cameraWrites.length), 1);

    await page.reload();
    await ready();
    assert.deepEqual(await camera(), chosen);
    await page.click('#fit');
    await page.setViewportSize({ width: 390, height: 840 });
    await page.waitForFunction(old => {
      const zoom = window.__tf3Viewer.view.z.toFixed(6);
      return Number(zoom) !== old && location.hash.split(',')[2] === zoom;
    }, chosen[2]);
    const resized = await camera();
    assert.deepEqual(hashCamera(), resized);
    assert.equal(await page.inputValue('#share-url'), page.url());
    await page.reload();
    await ready();
    assert.deepEqual(await camera(), resized);
    await page.goto(page.url().split('#')[0]);
    await page.waitForFunction(() => window.__tf3Viewer.view.map && window.__tf3Viewer.view.framing === 'initial');

    // Navigate through the SPA while the previous map has a pending camera write.
    await page.evaluate(url => {
      document.querySelector('#plus').click();
      const link = document.createElement('a');
      link.href = url;
      link.dataset.link = '';
      document.body.append(link);
      link.click();
    }, defaultUrl);
    await page.waitForURL(defaultUrl);
    await ready();
    await page.waitForTimeout(160);
    assert.equal(page.url(), defaultUrl);
    assert.equal(await page.evaluate(() => window.__tf3Viewer.view.framing), 'initial');
  } finally {
    await page.close();
  }
});

test('author default opens from the community and bare links, with explicit views taking priority', { skip: skipReason }, async () => {
  const page = await browser.newPage({ viewport: { width: 1280, height: 800 }, reducedMotion: 'reduce' });
  try {
    await page.addInitScript(() => { window.__tf3EnableBench = true; });
    const ready = () => page.waitForFunction(() => window.__tf3Viewer?.view.map && document.querySelector('#overlay').hidden);
    const camera = () => page.evaluate(() => {
      const { cx, cy, z, angle } = window.__tf3Viewer.view;
      return [cx, cy, z, angle];
    });
    const checkbox = page.locator('#publish-form [name=defaultCamera]');
    const chosen = [-27.125, 19.375, 2.1875, 37.125];

    await page.goto(base);
    await page.setInputFiles('#file', minimalValidSave('author-view.sav'));
    await ready();
    await page.click('#publish summary');
    await page.getByText('以发布时的视角打开地图', { exact: true }).waitFor();
    assert.equal(await checkbox.isChecked(), false);
    await checkbox.check();
    await Promise.all([page.waitForEvent('load'), page.selectOption('#site-language', 'en')]);
    await page.getByText('Open the map at the view shown when I publish', { exact: true }).waitFor();
    assert.equal(await checkbox.isChecked(), true);
    assert.equal(await page.inputValue('#publish-form [name=coverSource]'), 'whole');
    await page.waitForSelector('#cover-preview:not([hidden])');
    const cover = await page.locator('#cover-preview').getAttribute('src');
    await page.evaluate(pose => window.__tf3Viewer.view.setCamera(...pose), chosen.slice(0, 3).concat(0));
    assert.equal(await page.locator('#cover-preview').getAttribute('src'), cover);
    await page.evaluate(pose => window.__tf3Viewer.view.setCamera(...pose), chosen);
    await page.fill('#publish-form [name=title]', 'Author opening view');
    await page.click('#publish-form button[type=submit]');
    await page.waitForURL('**/m/*');
    const bare = page.url();
    assert.equal(new URL(bare).hash, '');
    assert.deepEqual(await camera(), chosen);
    await page.uncheck('#share-camera');
    assert.equal(await page.inputValue('#share-url'), bare);

    await page.getByRole('link', { name: 'Community maps', exact: true }).click();
    await page.getByRole('link', { name: 'Author opening view', exact: true }).click();
    await ready();
    assert.equal(page.url(), bare);
    assert.deepEqual(await camera(), chosen);

    await page.setViewportSize({ width: 390, height: 840 });
    await page.reload();
    await ready();
    assert.equal(page.url(), bare);
    assert.deepEqual(await camera(), chosen);
    await Promise.all([page.waitForEvent('load'), page.selectOption('#site-language', 'zh-CN')]);
    await ready();
    assert.equal(page.url(), bare);
    assert.deepEqual(await camera(), chosen);

    const explicit = [3, -7, 1.5, 90];
    await page.goto(bare + '#@' + explicit.join(','));
    await ready();
    assert.deepEqual(await camera(), explicit);
  } finally {
    await page.close();
  }
});

test('one build opens ZIP saves, exports and shares maps across both site languages', { skip: skipReason }, async t => {
  const { BlobReader, BlobWriter, ZipWriter } = await import('@zip.js/zip.js/index-native.min.js');
  const zip = new ZipWriter(new BlobWriter(), { useWebWorkers: false });
  const save = minimalValidSave('玩家地图.sav');
  for (const name of ['another.sav', save.name]) await zip.add(name, new BlobReader(new Blob([save.buffer])));
  const archive = Buffer.from(await (await zip.close()).arrayBuffer());
  const englishBase = base.replace('127.0.0.1', 'localhost');
  for (const [origin, english] of [[englishBase, true], [base, false]]) {
    const page = await browser.newPage({
      locale: english ? 'zh-CN' : 'en-US',
      viewport: english ? { width: 1280, height: 800 } : { width: 390, height: 844 },
      hasTouch: !english,
      isMobile: !english,
    });
    t.after(() => page.close());
    await page.setExtraHTTPHeaders({ 'X-Forwarded-Host': english ? '127.0.0.1' : 'localhost' });
    const requested = [];
    page.on('request', req => requested.push(new URL(req.url()).pathname));
    await page.goto(origin);
    assert.equal(await page.locator('html').getAttribute('lang'), english ? 'en' : 'zh-CN');
    assert.equal(await page.textContent('#open-file'), english ? 'Open save' : '打开存档');
    assert.ok(!requested.some(path => /viewer-page-|save-loader-|worker-|\/(en|zh_CN)-/.test(path)));
    const missing = await page.request.get(origin + '/api/maps/0000000000');
    assert.equal(missing.status(), 404);
    assert.equal((await missing.json()).error, english ? 'Map not found. The author may have deleted it.' : '地图不存在或已被作者删除');
    await page.setInputFiles('#file', fakeSave('broken.sav'));
    await page.waitForSelector('.ovbox.err');
    assert.match(await page.textContent('#ov-text'), english ? /too small/ : /文件太小/);
    await page.setInputFiles('#file', { name: 'archive.zip', mimeType: 'application/zip', buffer: archive });
    await page.waitForSelector('#ov-choices');
    assert.equal(await page.textContent('#ov-text'), english ? 'Choose a save to preview' : '请选择要预览的存档');
    await page.selectOption('#ov-choices', { label: save.name });
    await page.waitForSelector('#publish:not([hidden])');
    assert.equal(await page.textContent('.top #v-title'), save.name);
    assert.equal(await page.locator('#map-details').isVisible(), false);
    await page.click('#meta-toggle');
    assert.match(await page.textContent('#v-meta'), english ? /Local preview/ : /本地预览/);
    assert.equal(await page.locator('#map-details').isVisible(), true);
    await page.keyboard.press('Escape');
    assert.equal(await page.locator('#map-details').isVisible(), false);
    assert.ok(requested.some(path => path.includes(english ? '/en-' : '/zh_CN-')));
    await page.click('#export summary');
    const downloaded = page.waitForEvent('download');
    await page.locator('#export-form button[type=submit]').first().click();
    assert.equal((await downloaded).suggestedFilename(), '玩家地图.png');

    const title = '社区地图 $& <' + (english ? 'EN' : 'ZH') + '> Leawood–Portland Commuter Rail and Freight';
    await page.click('#publish summary');
    await page.fill('#publish-form [name=title]', title);
    await page.fill('#publish-form [name=author]', '作者');
    await page.click('#publish-form button[type=submit]');
    await page.waitForSelector('#share-url');
    const link = new URL(await page.inputValue('#share-url'));
    assert.equal(link.origin, origin);
    await page.goto(origin + '/mine');
    assert.equal(await page.locator('#mine h3').first().textContent(), title);
    await page.getByRole('button', { name: english ? 'Edit' : '编辑', exact: true }).click();
    assert.equal(await page.inputValue('#edit-map [name=title]'), title);
    await page.click('#cancel-edit');

    const otherOrigin = english ? base : englishBase;
    const response = await page.goto(otherOrigin + link.pathname + '#@0,0,1');
    const preview = await response.text();
    assert.ok(preview.includes(`property="og:url" content="${otherOrigin}${link.pathname}"`));
    assert.ok(preview.includes(`property="og:image" content="${otherOrigin}/api/maps/`));
    assert.match(preview, /社区地图 \$&amp; &lt;/);
    assert.ok(preview.includes(english ? '作者：作者。' : 'By 作者.'));
    await page.waitForSelector('#overlay', { state: 'hidden' });
    assert.equal(await page.textContent('.top #v-title'), title);
    if (!english) await page.setViewportSize({ width: 320, height: 720 });
    const heading = await page.locator('#viewer-heading').boundingBox();
    const viewport = page.viewportSize();
    assert.ok(Math.abs(heading.x + heading.width / 2 - viewport.width / 2) < 2);
    for (const selector of ['#open-file', '#site-language', '.kofi-link']) {
      const box = await page.locator(selector).boundingBox();
      assert.ok(box.x >= 0 && box.x + box.width <= viewport.width, selector);
    }
    const language = page.getByRole('combobox', { name: english ? '界面语言' : 'Interface language' });
    assert.equal(await language.locator('option:checked').textContent(), english ? '简体中文' : 'English');
    assert.ok(await language.evaluate(select => {
      const { x, y, width, height } = select.getBoundingClientRect();
      return width === height && width <= 44 && document.elementFromPoint(x + width / 2, y + height / 2) === select;
    }));
    if (!english) {
      assert.equal((await page.locator('.kofi-link').boundingBox()).y, (await page.locator('#open-file').boundingBox()).y);
    }
    await page.click('#meta-toggle');
    assert.equal(await page.textContent('#v-full-title'), title);
    assert.match(await page.textContent('#v-meta'), english ? /作者 作者/ : /By 作者/);
    assert.ok((await page.title()).endsWith(english ? '狂热运输3存档查看器' : 'Transport Fever 3 Save Viewer'));
    if (!english) await page.click('#nav-toggle');
    await page.locator('.top a[href="/community"]').click();
    await page.waitForURL(otherOrigin + '/community');
    assert.equal(await page.locator('#viewer-heading').isVisible(), false);
    assert.equal(await page.locator('#nav-toggle').isVisible(), false);
    assert.equal(await page.locator('.top a[href="/community"]').isVisible(), true);
    await page.getByRole('link', { name: title, exact: true }).first().waitFor();
  }
});

test('the header language selector remembers a choice on the current host and route', { skip: skipReason }, async () => {
  const context = await browser.newContext();
  try {
    const page = await context.newPage();
    const url = base + '/community?sort=hot#maps';
    await page.goto(url);
    for (const lang of ['en', 'zh-CN']) {
      await Promise.all([page.waitForNavigation(), page.selectOption('#site-language', lang)]);
      assert.equal(page.url(), url);
      assert.equal(await page.locator('html').getAttribute('lang'), lang);
      assert.equal(await page.inputValue('#site-language'), lang);
      const response = await page.request.get(base + '/api/maps/0000000000');
      assert.match((await response.json()).error, lang === 'en' ? /Map not found/ : /地图不存在/);
      await page.reload();
      assert.equal(await page.inputValue('#site-language'), lang);
    }
    await page.goto(base.replace('127.0.0.1', 'localhost'));
    assert.equal(await page.inputValue('#site-language'), 'en');
  } finally { await context.close(); }
});

test('switching language during a hanging publish POST defers reload until ownerToken is saved without duplicate upload', { skip: skipReason }, async () => {
  const context = await browser.newContext();
  try {
    const page = await context.newPage();
    await page.addInitScript(() => { window.__tf3EnableBench = true; });
    await page.goto(base);
    await page.setInputFiles('#file', minimalValidSave('pending-publish.sav'));
    await page.waitForSelector('#publish:not([hidden])');

    // Customize layer & publish form before uploading.
    await page.click('#layer-menu summary');
    await page.uncheck('input[data-layer=annotations]');
    await page.click('#publish summary');
    await page.fill('#publish-form [name=title]', '挂起发布地图');
    await page.fill('#publish-form [name=author]', '测试作者');
    await page.waitForFunction(() => !document.querySelector('#publish-form button[type=submit]').disabled);

    let postCount = 0;
    let releasePost;
    const postStarted = new Promise(resolve => {
      page.route('**/api/maps', async route => {
        if (route.request().method() !== 'POST') return route.continue();
        postCount++;
        resolve();
        await new Promise(done => { releasePost = done; });
        await route.continue();
      });
    });

    await page.click('#publish-form button[type=submit]');
    await postStarted;
    assert.equal(postCount, 1);

    // Switch language while the publish POST is still in-flight.
    await page.selectOption('#site-language', 'en');
    await page.waitForTimeout(150);
    assert.equal(await page.locator('html').getAttribute('lang'), 'zh-CN');
    assert.equal(await page.inputValue('#site-language'), 'zh-CN');
    assert.doesNotMatch(await page.evaluate(() => document.cookie), /tf3_lang=en/);
    assert.equal(new URL(page.url()).pathname, '/local');
    assert.equal(postCount, 1);

    // Release POST: client must persist ownerToken, navigate to /m/:id, and then reload into English.
    await Promise.all([
      page.waitForEvent('load'),
      Promise.resolve().then(() => releasePost()),
    ]);
    await page.waitForSelector('#overlay', { state: 'hidden' });
    assert.equal(postCount, 1);
    assert.equal(await page.locator('html').getAttribute('lang'), 'en');
    assert.equal(await page.inputValue('#site-language'), 'en');
    assert.match(await page.evaluate(() => document.cookie), /tf3_lang=en/);
    const mapPath = new URL(page.url()).pathname;
    assert.match(mapPath, /^\/m\/[A-Za-z0-9]{10}$/);
    const mapId = mapPath.slice(3);
    const saved = await page.evaluate(id => JSON.parse(localStorage.getItem('tf3.myMaps') || '[]').find(m => m.id === id), mapId);
    assert.ok(saved?.ownerToken, 'ownerToken must be persisted before reloading into the new language');
    assert.equal(await page.textContent('#v-title'), '挂起发布地图');
    assert.ok(await page.getByRole('button', { name: 'Edit', exact: true }).isVisible());
    assert.ok(await page.getByRole('button', { name: 'Delete', exact: true }).isVisible());
    assert.equal(await page.evaluate(() => document.querySelector('#share').open), true);
    assert.equal(await page.isChecked('input[data-layer=annotations]'), false);
  } finally { await context.close(); }

  // Also verify failed POST clears deferred language switch and leaves cookie/UI consistent.
  const failContext = await browser.newContext();
  try {
    const page = await failContext.newPage();
    await page.goto(base);
    await page.setInputFiles('#file', minimalValidSave('failed-publish.sav'));
    await page.waitForSelector('#publish:not([hidden])');
    await page.click('#publish summary');
    await page.fill('#publish-form [name=title]', '失败发布地图');
    await page.waitForFunction(() => !document.querySelector('#publish-form button[type=submit]').disabled);

    let releaseFail;
    const failStarted = new Promise(resolve => {
      page.route('**/api/maps', async route => {
        if (route.request().method() !== 'POST') return route.continue();
        resolve();
        await new Promise(done => { releaseFail = done; });
        await route.fulfill({ status: 500, contentType: 'application/json', body: JSON.stringify({ error: '服务器内部错误' }) });
      });
    });

    await page.click('#publish-form button[type=submit]');
    await failStarted;
    await page.selectOption('#site-language', 'en');
    releaseFail();
    await page.waitForFunction(() => document.querySelector('#publish-note')?.textContent?.includes('发布失败'));
    await page.waitForTimeout(150);
    assert.equal(new URL(page.url()).pathname, '/local');
    assert.equal(await page.locator('html').getAttribute('lang'), 'zh-CN');
    assert.equal(await page.inputValue('#site-language'), 'zh-CN');
    assert.doesNotMatch(await page.evaluate(() => document.cookie), /tf3_lang=en/);
  } finally { await failContext.close(); }
});

test('switching language during ZIP member choice or active save reading keeps choices and cookie consistent', { skip: skipReason }, async () => {
  const { BlobReader, BlobWriter, ZipWriter } = await import('@zip.js/zip.js/index-native.min.js');
  const zip = new ZipWriter(new BlobWriter(), { useWebWorkers: false });
  const save = minimalValidSave('second.sav');
  for (const name of ['first.sav', save.name]) await zip.add(name, new BlobReader(new Blob([save.buffer])));
  const archive = Buffer.from(await (await zip.close()).arrayBuffer());

  const context = await browser.newContext();
  try {
    const page = await context.newPage();
    await page.goto(base);
    await page.setInputFiles('#file', { name: 'multi.zip', mimeType: 'application/zip', buffer: archive });
    await page.waitForSelector('#ov-choices:not([hidden])');
    assert.equal(new URL(page.url()).pathname, '/local');

    // Attempt language switch while waiting for ZIP member selection.
    await page.selectOption('#site-language', 'en');
    await page.waitForTimeout(150);
    assert.equal(new URL(page.url()).pathname, '/local');
    assert.equal(await page.locator('html').getAttribute('lang'), 'zh-CN');
    assert.equal(await page.inputValue('#site-language'), 'zh-CN');
    assert.doesNotMatch(await page.evaluate(() => document.cookie), /tf3_lang=en/);
    assert.equal(await page.locator('#ov-choices').isVisible(), true);
    assert.deepEqual(
      await page.locator('#ov-choices option').allTextContents(),
      ['选择存档…', 'first.sav', 'second.sav'],
    );

    // Choosing a member still opens the save, and switching language afterwards works.
    await page.selectOption('#ov-choices', { label: 'second.sav' });
    await page.waitForSelector('#publish:not([hidden])');
    assert.equal(await page.textContent('#v-title'), 'second.sav');
    await Promise.all([page.waitForEvent('load'), page.selectOption('#site-language', 'en')]);
    await page.waitForSelector('#publish:not([hidden])');
    assert.equal(await page.locator('html').getAttribute('lang'), 'en');
    assert.equal(await page.textContent('#v-title'), 'second.sav');
  } finally { await context.close(); }

  // Also verify switching language while a local save is actively being parsed does not interrupt reading.
  const readingContext = await browser.newContext();
  try {
    const page = await readingContext.newPage();
    await page.addInitScript(() => {
      window.__workerStarted = false;
      window.Worker = class PendingWorker {
        postMessage() { window.__workerStarted = true; }
        terminate() { window.__workerTerminated = true; }
      };
    });
    await page.goto(base);
    await page.setInputFiles('#file', minimalValidSave('slow-read.sav'));
    await page.waitForFunction(() => window.__workerStarted === true);
    await page.selectOption('#site-language', 'en');
    await page.waitForTimeout(150);
    assert.equal(new URL(page.url()).pathname, '/local');
    assert.equal(await page.locator('html').getAttribute('lang'), 'zh-CN');
    assert.equal(await page.inputValue('#site-language'), 'zh-CN');
    assert.doesNotMatch(await page.evaluate(() => document.cookie), /tf3_lang=en/);
    assert.equal(await page.evaluate(() => Boolean(window.__workerTerminated)), false);
  } finally { await readingContext.close(); }
});

test('switching language on community preserves Resume local preview and its draft', { skip: skipReason }, async () => {
  const context = await browser.newContext();
  try {
    const page = await context.newPage();
    await page.addInitScript(() => { window.__tf3EnableBench = true; });
    await page.goto(base);
    await page.setInputFiles('#file', minimalValidSave('resume-draft.sav'));
    await page.waitForSelector('#publish:not([hidden])');
    await page.evaluate(() => window.__tf3Viewer.view.setCamera(18, -24, 0.35, 45));
    await page.click('#layer-menu summary');
    await page.uncheck('input[data-layer=annotations]');
    await page.click('#publish summary');
    await page.fill('#publish-form [name=title]', '社区往返草稿');
    await page.fill('#publish-form [name=author]', '作者甲');

    await page.getByRole('link', { name: '社区地图' }).click();
    await page.waitForURL(base + '/community');
    assert.equal(await page.locator('#resume-local').isVisible(), true);

    // Switch language on /community (twice) and verify the resume button survives.
    await Promise.all([page.waitForEvent('load'), page.selectOption('#site-language', 'en')]);
    assert.equal(new URL(page.url()).pathname, '/community');
    assert.equal(await page.locator('html').getAttribute('lang'), 'en');
    assert.equal(await page.locator('#resume-local').isVisible(), true);
    assert.equal(await page.textContent('#resume-local'), 'Resume local preview');

    await Promise.all([page.waitForEvent('load'), page.selectOption('#site-language', 'zh-CN')]);
    assert.equal(await page.locator('html').getAttribute('lang'), 'zh-CN');
    assert.equal(await page.locator('#resume-local').isVisible(), true);
    await Promise.all([page.waitForEvent('load'), page.selectOption('#site-language', 'en')]);
    assert.equal(await page.locator('html').getAttribute('lang'), 'en');
    assert.equal(await page.locator('#resume-local').isVisible(), true);

    await page.click('#resume-local');
    await page.waitForURL(base + '/local');
    await page.waitForSelector('#publish:not([hidden])');
    assert.equal(await page.textContent('#v-title'), 'resume-draft.sav');
    assert.equal(await page.isChecked('input[data-layer=annotations]'), false);
    assert.equal(await page.isDisabled('#city-icon'), true);
    assert.equal(await page.isDisabled('#city-name'), true);
    const cam = await page.evaluate(() => {
      const { cx, cy, z, angle } = window.__tf3Viewer.view;
      return [Number(cx.toFixed(1)), Number(cy.toFixed(1)), Number(z.toFixed(2)), angle];
    });
    assert.deepEqual(cam, [18, -24, 0.35, 45]);
    await page.click('#publish summary');
    assert.equal(await page.inputValue('#publish-form [name=title]'), '社区往返草稿');
    assert.equal(await page.inputValue('#publish-form [name=author]'), '作者甲');
  } finally { await context.close(); }
});

test('switching language preserves viewer layers, filters, open panel, uploaded cover and shared view options', { skip: skipReason }, async () => {
  const png1x1 = Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
    'base64',
  );
  const context = await browser.newContext();
  try {
    const page = await context.newPage();
    await page.addInitScript(() => { window.__tf3EnableBench = true; });
    await page.goto(base);
    await page.setInputFiles('#file', minimalValidSave('berlin-state.sav'));
    await page.waitForSelector('#publish:not([hidden])');

    // Modify layers, palette, industry style, camera, publish draft, and uploaded cover.
    await page.evaluate(() => window.__tf3Viewer.view.setCamera(12.5, -16.5, 0.42, 30));
    await page.click('#layer-menu summary');
    await page.uncheck('input[data-layer=annotations]');
    await page.uncheck('input[data-layer=contours]');
    await page.selectOption('#climate', 'tropical');
    await page.selectOption('#industry-style', 'late');
    await page.click('#publish summary');
    await page.fill('#publish-form [name=title]', 'Berlin-Brandenburg 草稿');
    await page.fill('#publish-form [name=author]', 'Player1');
    await page.uncheck('#publish-form [name=listed]');
    await page.selectOption('#publish-form [name=coverSource]', 'upload');
    await page.setInputFiles('#cover-file', { name: 'cover.png', mimeType: 'image/png', buffer: png1x1 });
    await page.waitForSelector('#cover-preview:not([hidden])');
    await page.waitForFunction(() => !document.querySelector('#publish-form button[type=submit]').disabled);

    // Switch language while #publish is open.
    await Promise.all([page.waitForEvent('load'), page.selectOption('#site-language', 'en')]);
    await page.waitForSelector('#publish:not([hidden])');
    await page.waitForSelector('#cover-preview:not([hidden])');
    assert.equal(await page.locator('html').getAttribute('lang'), 'en');
    assert.equal(await page.isChecked('input[data-layer=annotations]'), false);
    assert.equal(await page.isDisabled('#city-icon'), true);
    assert.equal(await page.isDisabled('#city-name'), true);
    assert.equal(await page.evaluate(() => document.querySelector('#marker-options').disabled), true);
    assert.equal(await page.isChecked('input[data-layer=contours]'), false);
    assert.equal(await page.inputValue('#climate'), 'tropical');
    assert.equal(await page.inputValue('#industry-style'), 'late');
    assert.equal(await page.evaluate(() => document.querySelector('#publish').open), true);
    assert.equal(await page.inputValue('#publish-form [name=title]'), 'Berlin-Brandenburg 草稿');
    assert.equal(await page.inputValue('#publish-form [name=author]'), 'Player1');
    assert.equal(await page.isChecked('#publish-form [name=listed]'), false);
    assert.equal(await page.inputValue('#publish-form [name=coverSource]'), 'upload');
    await page.waitForFunction(() => !document.querySelector('#publish-form button[type=submit]').disabled);
    const localCam = await page.evaluate(() => {
      const { cx, cy, z, angle } = window.__tf3Viewer.view;
      return [Number(cx.toFixed(1)), Number(cy.toFixed(1)), Number(z.toFixed(2)), angle];
    });
    assert.deepEqual(localCam, [12.5, -16.5, 0.42, 30]);

    // Edit draft & camera after language switch, close #publish, then do a normal reload:
    // latest edits in sessionStorage must win over the one-shot language handoff, and closed panel must stay closed.
    await page.fill('#publish-form [name=title]', 'Berlin-Brandenburg B');
    await page.evaluate(() => window.__tf3Viewer.view.setCamera(-22.5, 19.5, 0.55, 60));
    await page.click('#layer-menu summary');
    await page.check('input[data-layer=contours]');
    await page.click('#layer-menu summary');
    assert.equal(await page.evaluate(() => document.querySelector('#publish').open), false);
    const sessionBeforeReload = await page.evaluate(() => {
      const key = Object.keys(sessionStorage).find(k => k.startsWith('tf3.view.'));
      return key ? JSON.parse(sessionStorage.getItem(key)) : null;
    });
    assert.equal(sessionBeforeReload?.title, 'Berlin-Brandenburg B');
    assert.equal(await page.evaluate(() => 'draft' in (history.state || {})), false);

    await page.reload();
    await page.waitForSelector('#publish:not([hidden])');
    assert.equal(await page.evaluate(() => document.querySelector('#publish').open), false);
    assert.equal(await page.isChecked('input[data-layer=annotations]'), false);
    assert.equal(await page.isChecked('input[data-layer=contours]'), true);
    const reloadedCam = await page.evaluate(() => {
      const { cx, cy, z, angle } = window.__tf3Viewer.view;
      return [Number(cx.toFixed(1)), Number(cy.toFixed(1)), Number(z.toFixed(2)), angle];
    });
    assert.deepEqual(reloadedCam, [-22.5, 19.5, 0.55, 60]);
    const sessionAfterReload = await page.evaluate(() => {
      const key = Object.keys(sessionStorage).find(k => k.startsWith('tf3.view.'));
      return key ? JSON.parse(sessionStorage.getItem(key)) : null;
    });
    assert.equal(sessionAfterReload?.title, 'Berlin-Brandenburg B');
    await page.click('#publish summary');
    await page.waitForSelector('#cover-preview:not([hidden])');
    assert.equal(await page.inputValue('#publish-form [name=title]'), 'Berlin-Brandenburg B');
    assert.equal(await page.inputValue('#publish-form [name=coverSource]'), 'upload');
    await page.waitForFunction(() => !document.querySelector('#publish-form button[type=submit]').disabled);

    // Publish with the restored uploaded cover and verify shared-page state across language switch.
    await page.click('#publish-form button[type=submit]');
    await page.waitForURL(url => url.pathname.startsWith('/m/'));
    await page.waitForSelector('#share-url');
    const sharedHash = new URL(page.url()).hash;
    assert.ok(sharedHash.startsWith('#@-22.5,19.5,'), `expected preserved camera hash, got ${sharedHash}`);

    // Uncheck "Include current view", keep #share open, then switch back to Chinese.
    await page.uncheck('#share-camera');
    assert.equal(new URL(await page.inputValue('#share-url')).hash, '');
    await Promise.all([page.waitForEvent('load'), page.selectOption('#site-language', 'zh-CN')]);
    await page.waitForSelector('#overlay', { state: 'hidden' });
    assert.equal(await page.locator('html').getAttribute('lang'), 'zh-CN');
    assert.equal(new URL(page.url()).hash, sharedHash);
    assert.equal(await page.isChecked('input[data-layer=annotations]'), false);
    assert.equal(await page.isChecked('input[data-layer=contours]'), true);
    assert.equal(await page.inputValue('#climate'), 'tropical');
    assert.equal(await page.evaluate(() => document.querySelector('#share').open), true);
    assert.equal(await page.isChecked('#share-camera'), false);
    assert.equal(new URL(await page.inputValue('#share-url')).hash, '');

    // Re-check "Include current view" and verify a recipient on the English host opens at the same camera in English.
    await page.check('#share-camera');
    const recipientUrl = (await page.inputValue('#share-url')).replace('127.0.0.1', 'localhost');
    assert.ok(recipientUrl.includes('#@-22.5,19.5,'));
    const recipientContext = await browser.newContext();
    try {
      const recipientPage = await recipientContext.newPage();
      await recipientPage.addInitScript(() => { window.__tf3EnableBench = true; });
      await recipientPage.goto(recipientUrl);
      await recipientPage.waitForSelector('#overlay', { state: 'hidden' });
      assert.equal(await recipientPage.locator('html').getAttribute('lang'), 'en');
      const recipientCam = await recipientPage.evaluate(() => {
        const { cx, cy, z, angle } = window.__tf3Viewer.view;
        return [Number(cx.toFixed(1)), Number(cy.toFixed(1)), Number(z.toFixed(2)), angle];
      });
      assert.deepEqual(recipientCam, [-22.5, 19.5, 0.55, 60]);
    } finally { await recipientContext.close(); }
  } finally { await context.close(); }
});

async function enableAsyncPublication(context) {
  await context.route(base + '/', async route => {
    const response = await route.fetch();
    const html = (await response.text()).replace('</head>', '<meta name="tf3-async-publish" content="1"></head>');
    await route.fulfill({ response, body: html });
  });
}

test('an accepted publication resumes from My maps after closing the page', { skip: skipReason }, async () => {
  const context = await browser.newContext();
  await enableAsyncPublication(context);
  let map, job, token, release = false;
  await context.route('**/api/maps', async route => {
    if (route.request().method() !== 'POST') return route.continue();
    token = route.request().headers()['x-tf3-publish-token'];
    assert.match(token, /^[0-9a-f]{48}$/);
    // The Node test server writes a real map; only the async response envelope is simulated.
    const result = await route.fetch();
    assert.equal(result.status(), 201);
    map = await result.json();
    job = createHash('sha256').update(token).digest('hex');
    await route.fulfill({ status: 202, json: { id: job } });
  });
  await context.route('**/api/publish/*', async route => {
    assert.ok(route.request().url().endsWith('/' + job));
    assert.equal(route.request().headers().authorization, 'Bearer ' + token);
    await route.fulfill({ json: release ? { state: 'published', map } : { state: 'running' } });
  });
  try {
    const page = await context.newPage();
    await page.goto(base + '/');
    await page.setInputFiles('#file', minimalValidSave('async-test.sav'));
    await page.waitForSelector('#publish:not([hidden])');
    await page.click('#publish summary');
    await page.fill('#publish-form [name=title]', '异步发布地图');
    await page.click('#publish-form button[type=submit]');
    await page.waitForFunction(() => document.querySelector('#publish-note').textContent === '正在校验地图…');
    assert.equal(await page.evaluate(id => !!localStorage.getItem('tf3.publish.' + id), job), true);
    await page.close();

    const restored = await context.newPage();
    await restored.goto(base + '/mine');
    await restored.getByText('正在校验地图…').waitFor();
    release = true;
    await restored.locator(`#mine-list a[href="/m/${map.id}"]`).first().waitFor();
    assert.equal(await restored.evaluate(id => localStorage.getItem('tf3.publish.' + id), job), null);
    const entries = await restored.evaluate(() => JSON.parse(localStorage.getItem('tf3.myMaps')));
    assert.deepEqual(entries.filter(entry => entry.id === map.id).map(entry => entry.ownerToken), [map.ownerToken]);
  } finally {
    await context.close();
  }
});

for (const recovery of ['direct', 'mine', 'retransmit']) {
  const accepted = recovery !== 'retransmit';
  const title = {
    direct: 'clicking Publish after losing an accepted response recovers the original map',
    mine: 'returning from My maps after recovery opens the original share without publishing twice',
    retransmit: 'an interrupted upload checks opening-view changes and retransmits unchanged bytes',
  }[recovery];
  test(title, { skip: skipReason }, async () => {
    const context = await browser.newContext();
    await enableAsyncPublication(context);
    let posts = 0, polls = 0, job, token, map, initialBody;
    await context.route('**/api/maps', async route => {
      if (route.request().method() !== 'POST') return route.continue();
      posts++;
      const sentToken = route.request().headers()['x-tf3-publish-token'];
      const sentBody = route.request().postDataBuffer();
      if (posts === 1) {
        token = sentToken;
        initialBody = sentBody;
        assert.match(token, /^[0-9a-f]{48}$/);
        job = createHash('sha256').update(token).digest('hex');
        if (!accepted) return route.abort('failed');
      } else {
        assert.equal(accepted, false);
        assert.equal(posts, 2);
        assert.equal(sentToken, token);
        assert.deepEqual(sentBody, initialBody);
      }
      const response = await route.fetch();
      assert.equal(response.status(), 201);
      map = await response.json();
      if (accepted) await route.abort('failed');
      else await route.fulfill({ status: 202, json: { id: job } });
    });
    await context.route('**/api/publish/*', async route => {
      polls++;
      assert.ok(route.request().url().endsWith('/' + job));
      assert.equal(route.request().headers().authorization, 'Bearer ' + token);
      if (!map) await route.fulfill({ status: 404, json: { error: 'Unknown job' } });
      else await route.fulfill({ json: { state: 'published', map } });
    });
    try {
      const page = await context.newPage();
      await page.addInitScript(() => { window.__tf3EnableBench = true; });
      await page.goto(base + '/');
      await page.setInputFiles('#file', minimalValidSave('interrupted-publish.sav'));
      await page.waitForSelector('#publish:not([hidden])');
      const chosen = { cx: -15.25, cy: 30.75, z: 1.5, angle: 0 };
      await page.evaluate(({ cx, cy, z, angle }) => window.__tf3Viewer.view.setCamera(cx, cy, z, angle), chosen);
      await page.click('#publish summary');
      await page.fill('#publish-form [name=title]', '单次发布');
      const defaultCamera = page.locator('#publish-form [name=defaultCamera]');
      await defaultCamera.check();
      await page.click('#publish-form button[type=submit]');
      await page.locator('#publish-note').getByText('连接中断', { exact: false }).waitFor();
      if (accepted) {
        await defaultCamera.uncheck();
        await page.evaluate(() => window.__tf3Viewer.view.setCamera(0, 0, 1, 0));
      }
      if (recovery === 'mine') {
        await page.getByRole('link', { name: '我的发布' }).click();
        await page.locator(`#mine-list a[href="/m/${map.id}"]`).first().waitFor();
        await page.locator('#resume-local').click();
      }
      if (!accepted) {
        await defaultCamera.uncheck();
        await page.click('#publish-form button[type=submit]');
        await page.locator('#publish-note').getByText('上次上传结果还未确认', { exact: false }).waitFor();
        assert.equal(posts, 1);
        await defaultCamera.check();
      }
      if (recovery !== 'mine') await page.click('#publish-form button[type=submit]');
      await page.waitForURL('**/m/*');
      assert.equal(new URL(page.url()).pathname, '/m/' + map.id);
      assert.equal(new URL(page.url()).hash, '');
      assert.deepEqual(map.defaultCamera, chosen);
      await page.waitForFunction(() => window.__tf3Viewer.view.map && document.querySelector('#overlay').hidden);
      assert.deepEqual(await page.evaluate(() => {
        const { cx, cy, z, angle } = window.__tf3Viewer.view;
        return { cx, cy, z, angle };
      }), chosen);
      assert.equal(posts, accepted ? 1 : 2);
      assert.equal(polls, accepted ? 1 : 3);
      assert.equal(await page.evaluate(id => localStorage.getItem('tf3.publish.' + id), job), null);
      assert.equal(await page.evaluate(id => JSON.parse(localStorage.getItem('tf3.myMaps')).find(m => m.id === id).ownerToken, map.id), map.ownerToken);
      if (recovery === 'mine') {
        await page.getByRole('link', { name: '我的发布' }).click();
        await page.waitForURL('**/mine');
        assert.equal(await page.locator('#resume-local').isHidden(), true);
        let dialogs = 0;
        page.on('dialog', async dialog => { dialogs++; await dialog.dismiss(); });
        await page.setInputFiles('#file', minimalValidSave('next-after-recovery.sav'));
        await page.waitForSelector('#publish:not([hidden])');
        assert.equal(dialogs, 0);
      }
    } finally { await context.close(); }
  });
}

test('async publishing stops before sending if the browser cannot save credentials', { skip: skipReason }, async () => {
  const context = await browser.newContext();
  await enableAsyncPublication(context);
  let posts = 0;
  await context.route('**/api/maps', async route => {
    if (route.request().method() === 'POST') posts++;
    await route.continue();
  });
  try {
    const page = await context.newPage();
    await page.addInitScript(() => {
      const setItem = Storage.prototype.setItem;
      Storage.prototype.setItem = function(key, value) {
        if (key.startsWith('tf3.publish.')) throw new DOMException('Storage full', 'QuotaExceededError');
        return setItem.call(this, key, value);
      };
    });
    await page.goto(base + '/');
    await page.setInputFiles('#file', minimalValidSave('storage-publish.sav'));
    await page.waitForSelector('#publish:not([hidden])');
    await page.click('#publish summary');
    await page.fill('#publish-form [name=title]', '凭据保护');
    await page.click('#publish-form button[type=submit]');
    await page.locator('#publish-note').getByText('无法保存发布凭据', { exact: false }).waitFor();
    assert.equal(posts, 0);
  } finally { await context.close(); }
});

test('AdSense community preview stays local and a blocked placement allows opening and sharing a save', { skip: skipReason }, async t => {
  const { createNodeServer } = await import('../server/node-adapter.js');
  const preview = createNodeServer({ dataDir: join(dir, 'ad-preview'), adsenseMode: 'preview' });
  await new Promise(resolve => preview.listen(0, '127.0.0.1', resolve));
  t.after(() => preview.close());
  const titles = ['Alpine Valley', 'Harbour Line', 'East Junction', 'Lake District', 'West Coast', 'Summit Railway'];
  const maps = titles.map((title, index) => ({
    id: 'Preview00' + index, title, author: 'Demo', createdAt: Date.UTC(2026, 9, 1),
    stats: { widthKm: 16, heightKm: 12, cities: 5, industries: 12 },
    up: 0, down: 0, score: 0, myVote: 0,
  }));
  for (const mode of ['off', 'preview', 'blocked']) {
    const origin = mode === 'off' ? base : 'http://127.0.0.1:' + preview.address().port;
    const context = await browser.newContext();
    try {
      const page = await context.newPage();
      const external = [], adRequests = [];
      await context.route('**/*', async route => {
        const url = new URL(route.request().url());
        if (url.protocol === 'blob:' || url.protocol === 'data:') return route.continue();
        if (url.origin !== origin) {
          external.push(url.origin);
          return route.abort();
        }
        if (url.pathname.includes('/adsense-preview-')) {
          adRequests.push(url.pathname);
          if (mode === 'blocked') return route.abort('blockedbyclient');
        }
        if (url.pathname === '/api/maps' && route.request().method() === 'GET') {
          return route.fulfill({ json: { maps, total: maps.length } });
        }
        if (/^\/api\/maps\/Preview\d+\/thumb$/.test(url.pathname)) {
          return route.fulfill({ path: 'public/home-terrain.webp', contentType: 'image/webp' });
        }
        return route.continue();
      });
      await page.goto(origin);
      await page.click('.top a[href="/community"]');
      await page.waitForSelector('#board .card');
      if (mode === 'preview') {
        for (const lang of ['zh-CN', 'en']) {
          if (lang === 'en') await page.selectOption('#site-language', lang);
          const ad = page.getByRole('complementary', { name: lang === 'en' ? 'Advertisements' : '广告', exact: true });
          await ad.waitFor();
          assert.equal(await page.locator('#board > :nth-child(5)').getAttribute('class'), 'community-ad');
          for (const width of [1280, 390]) {
            await page.setViewportSize({ width, height: width === 390 ? 844 : 800 });
            await ad.evaluate(el => el.scrollIntoView({ block: 'center' }));
            const bounds = await ad.boundingBox();
            assert.ok(bounds.x >= 0 && bounds.x + bounds.width <= width);
            if (process.env.AD_PREVIEW_SCREENSHOTS) {
              await page.screenshot({ path: join(process.env.AD_PREVIEW_SCREENSHOTS, lang + '-' + width + '.png') });
            }
          }
        }
      } else {
        if (mode === 'blocked') await page.waitForLoadState('networkidle');
        assert.equal(await page.locator('.community-ad').count(), 0);
      }
      assert.equal(adRequests.length > 0, mode !== 'off');
      await page.setInputFiles('#file', minimalValidSave('community-test.sav'));
      await page.waitForSelector('#publish:not([hidden])');
      assert.equal(new URL(page.url()).pathname, '/local');
      assert.equal(await page.locator('.community-ad').count(), 0);
      await page.click('#publish summary');
      await page.fill('#publish-form [name=title]', 'Community preview test');
      await page.uncheck('#publish-form [name=listed]');
      await page.click('#publish-form button[type=submit]');
      await page.waitForSelector('#share-url');
      const share = await page.inputValue('#share-url');
      await page.goto(share);
      await page.waitForSelector('#viewer:not([hidden]) #map');
      assert.equal(await page.locator('.community-ad').count(), 0);
      assert.deepEqual(external, []);
    } finally {
      await context.close();
    }
  }
});

test('optional statistics require permission and stop after withdrawal', { skip: skipReason }, async () => {
  const context = await browser.newContext();
  try {
    const page = await context.newPage();
    const events = [];
    await page.route('**/api/visit', route => {
      events.push(route.request().postDataJSON());
      return route.fulfill({ status: 204 });
    });
    await page.goto(base + '/community');
    await page.waitForSelector('#stats-prompt');
    await page.click('#stats-prompt [data-stats=deny]');
    await page.goto(base + '/community', { waitUntil: 'networkidle' });
    assert.equal(await page.locator('#stats-prompt').isVisible(), false);
    assert.equal(events.length, 0);
    assert.equal((await context.cookies()).some(cookie => cookie.name === 'tf3v'), false);
    await page.click('.site-footer a[href="/privacy"]');
    await page.click('#privacy [data-stats=allow]');
    await page.click('.top a[href="/community"]');
    await page.waitForLoadState('networkidle');
    assert.ok(events.some(event => event.type === 'community_open'));
    const save = minimalValidSave('private-statistics.sav');
    const report = page.waitForRequest(req => req.url().endsWith('/api/visit') && req.postDataJSON()?.type === 'local_open');
    await page.setInputFiles('#file', save);
    const event = (await report).postDataJSON();
    assert.deepEqual(Object.keys(event).sort(), ['sourceSha256', 'type', 'visitor']);
    assert.equal(event.sourceSha256, createHash('sha256').update(save.buffer).digest('hex'));
    await page.goto(base + '/community');
    await page.click('.site-footer a[href="/privacy"]');
    await page.click('#privacy [data-stats=deny]');
    assert.equal(await page.evaluate(() => localStorage.getItem('tf3.daily-visit')), null);
    await page.click('#close-privacy');
    await page.waitForURL(base + '/community');
    await page.goto(base + '/privacy');
    await page.click('#close-privacy');
    await page.waitForURL(base + '/');
    const count = events.length;
    await page.goto(base + '/community', { waitUntil: 'networkidle' });
    assert.equal(events.length, count);
    const html = await (await context.request.get(base.replace('127.0.0.1', 'localhost') + '/privacy')).text();
    assert.match(html, /<section id="privacy" class="page scroll-page">/);
    assert.match(html, /Optional usage statistics/);
  } finally {
    await context.close();
  }
});

test('rapid first votes on two cards reuse one voter and toggle in click order', { skip: skipReason }, async () => {
  const db = new DatabaseSync(join(dir, 'app.db'));
  const context = await browser.newContext();
  const ids = ['FirstVoteA', 'FirstVoteB'];
  const hold = Promise.withResolvers();
  try {
    for (const id of ids) db.prepare('INSERT INTO maps (id,title,owner_hash,created_at,bytes,stats) VALUES (?,?,?, ?,0,?)').run(id,id,'',Date.now(),'{}');
    const page = await context.newPage();
    const first = Promise.withResolvers();
    const requests = [];
    await page.route('**/api/maps/*/vote', async route => {
      requests.push(route.request().postDataJSON().value);
      if (requests.length === 1) {
        first.resolve();
        await hold.promise;
      }
      await route.continue();
    });
    await page.goto(base + '/community');
    const up = id => page.locator('#board article').filter({ has: page.getByRole('heading', { name: id }) }).locator('.vote.up');
    await up(ids[0]).click();
    await first.promise;
    await up(ids[1]).click();
    await up(ids[0]).click();
    const toggleBack = page.waitForResponse(r => r.url().endsWith('/' + ids[0] + '/vote') && r.request().postDataJSON().value === 0);
    hold.resolve();
    await toggleBack;
    await up(ids[0]).filter({ hasText: '▲ 0' }).waitFor();
    assert.deepEqual(requests, [1, 1, 0]);
    assert.deepEqual(await Promise.all(ids.map(id => up(id).textContent())), ['▲ 0', '▲ 1']);
    const cookie = (await context.cookies()).find(c => c.name === 'tf3v');
    for (const [i, id] of ids.entries()) {
      const response = await context.request.get(base + '/api/maps/' + id);
      const map = await response.json();
      assert.deepEqual([map.up, map.myVote], [i, i]);
    }
    await up(ids[1]).click();
    await up(ids[1]).filter({ hasText: '▲ 0' }).waitFor();
    assert.equal(db.prepare('SELECT count(*) AS n FROM votes WHERE map_id IN (?,?)').get(...ids).n, 0);
    assert.ok(cookie?.value);
    assert.equal((await context.cookies()).find(c => c.name === 'tf3v')?.value, cookie.value);
  } finally {
    hold.resolve();
    await context.close();
    db.prepare('DELETE FROM maps WHERE id IN (?,?)').run(...ids);
    db.close();
  }
});

for (const lang of ['en', 'zh-CN']) for (const mobile of [false, true]) {
  test('undecided statistics prompt leaves map controls usable: ' + lang + (mobile ? ' touch' : ' desktop'), { skip: skipReason }, async () => {
    const context = await browser.newContext({
      viewport: mobile ? { width: 390, height: 844 } : { width: 1280, height: 800 },
      isMobile: mobile, hasTouch: mobile, reducedMotion: 'reduce',
    });
    try {
      const page = await context.newPage();
      const origin = lang === 'en' ? base.replace('127.0.0.1', 'localhost') : base;
      await page.goto(origin);
      await page.setInputFiles('#file', minimalValidSave('controls.sav'));
      await page.waitForSelector('#publish:not([hidden])');
      await page.waitForSelector('#stats-prompt');
      const press = async selector => {
        const locator = page.locator(selector);
        const { x, y, width, height } = await locator.boundingBox();
        const point = { x: x + width / 2, y: y + height / 2 };
        assert.ok(await locator.evaluate((el, p) => el.contains(document.elementFromPoint(p.x, p.y)), point), selector);
        if (mobile) await page.touchscreen.tap(point.x, point.y);
        else await page.mouse.click(point.x, point.y);
      };
      await press('#places');
      await page.keyboard.press('Escape');
      await press('#layer-menu summary');
      assert.equal(await page.locator('#layer-menu').evaluate(el => el.open), true);
      await press('#layer-menu summary');
      for (const id of ['rotate', 'north', 'fit']) await press('#' + id);
      await press('#stats-prompt a');
      await page.waitForURL(origin + '/privacy');
      await page.goto(origin);
      for (const choice of ['deny', 'allow']) {
        await press('#stats-prompt [data-stats=' + choice + ']');
        assert.equal((await context.cookies()).find(c => c.name === 'tf3_stats')?.value, choice);
        await context.clearCookies();
        await page.reload();
        await page.waitForSelector('#stats-prompt');
      }
    } finally { await context.close(); }
  });
}

test('annotation visibility controls support independent icon/name modes, master toggle, map switching, legacy migration, and exports', { skip: skipReason }, async () => {
  const context = await browser.newContext({ viewport: { width: 1280, height: 800 }, reducedMotion: 'reduce' });
  try {
    const page = await context.newPage();
    await page.addInitScript(() => { window.__tf3EnableBench = true; });
    await page.goto(base);
    await page.setInputFiles('#file', minimalValidSave('annotations-a.sav'));
    await page.waitForSelector('#publish:not([hidden])');

    // Populate the loaded map with a city, industry, station, and depot so every group is exercised.
    await page.evaluate(() => {
      const view = window.__tf3Viewer.view;
      const baseMap = view.map;
      view.setMap({
        ...baseMap,
        cities: [{ x: 0, y: 0, name: 'TestCity', buildings: 42 }],
        fac: [
          { x: 0, y: -40, name: 'TestCoal', path: 'industries/coal_mine/coal_mine.con', axes: [1, 0, 0, 1], slots: [] },
          { x: -40, y: 0, name: 'TestStation', path: 'stations/rail/passenger_station.con', axes: [1, 0, 0, 1], slots: [] },
          { x: 0, y: 40, name: 'TestDepot', path: 'depots/rail/depot.con', axes: [1, 0, 0, 1], slots: [] },
        ],
      });
      view.setCamera(0, 0, view.openingZoom, 0);
      view.paint();
    });

    // Open layer menu and verify default values.
    await page.click('#layer-menu summary');
    assert.equal(await page.inputValue('#city-icon'), 'always');
    assert.equal(await page.inputValue('#city-name'), 'always');
    for (const id of ['#industry-icon', '#industry-name', '#station-icon', '#station-name', '#other-icon', '#other-name']) {
      assert.equal(await page.inputValue(id), 'auto');
    }

    // At overview zoom, defaults show only city icon and city name.
    const hitSummary = () => page.evaluate(() => ({
      icons: window.__tf3Viewer.view.iconHits.map(h => h.p.name).sort(),
      labels: window.__tf3Viewer.view.labelHits.map(h => h.p.name).sort(),
    }));
    assert.deepEqual(await hitSummary(), { icons: ['TestCity'], labels: ['TestCity'] });

    // Verify independent icon-only and name-only modes across groups at overview zoom.
    await page.selectOption('#city-icon', 'hidden');
    await page.selectOption('#city-name', 'always');
    await page.selectOption('#industry-icon', 'hidden');
    await page.selectOption('#industry-name', 'always');
    await page.selectOption('#station-icon', 'always');
    await page.selectOption('#station-name', 'hidden');
    await page.selectOption('#other-icon', 'always');
    await page.selectOption('#other-name', 'hidden');
    await page.evaluate(() => window.__tf3Viewer.view.paint());
    assert.deepEqual(await hitSummary(), {
      icons: ['TestDepot', 'TestStation'],
      labels: ['TestCity', 'TestCoal'],
    });

    // Zoom in close: auto modes reveal, hidden stays hidden, always stays visible.
    await page.selectOption('#city-icon', 'auto');
    await page.selectOption('#city-name', 'hidden');
    await page.selectOption('#other-icon', 'hidden');
    await page.selectOption('#other-name', 'auto');
    await page.evaluate(() => {
      const view = window.__tf3Viewer.view;
      view.setCamera(0, 0, view.openingZoom * 2, 0);
      view.paint();
    });
    assert.deepEqual(await hitSummary(), {
      icons: ['TestCity', 'TestStation'],
      labels: ['TestCoal', 'TestDepot'],
    });

    // Zoom back out to overview: auto hides again while always remains visible.
    await page.evaluate(() => {
      const view = window.__tf3Viewer.view;
      view.setCamera(0, 0, view.openingZoom, 0);
      view.paint();
    });
    assert.deepEqual(await hitSummary(), {
      icons: ['TestStation'],
      labels: ['TestCoal'],
    });

    // Master toggle hides all annotations and restores prior selections on re-enable.
    await page.uncheck('input[data-layer=annotations]');
    await page.evaluate(() => window.__tf3Viewer.view.paint());
    assert.equal(await page.isDisabled('#city-icon'), true);
    assert.deepEqual(await hitSummary(), { icons: [], labels: [] });

    // Whole-map and current-view exports succeed with master toggle off and on.
    const exportSizes = await page.evaluate(async () => {
      const wholeOff = await window.__tf3Viewer.view.exportImage('png', true, 16);
      const currentOff = await window.__tf3Viewer.view.exportImage('png', false);
      return [wholeOff.size, currentOff.size];
    });
    assert.ok(exportSizes[0] > 0 && exportSizes[1] > 0);

    await page.check('input[data-layer=annotations]');
    await page.evaluate(() => window.__tf3Viewer.view.paint());
    assert.equal(await page.isDisabled('#city-icon'), false);
    assert.equal(await page.inputValue('#city-icon'), 'auto');
    assert.equal(await page.inputValue('#city-name'), 'hidden');
    assert.equal(await page.inputValue('#industry-name'), 'always');
    assert.equal(await page.inputValue('#station-icon'), 'always');
    assert.deepEqual(await hitSummary(), {
      icons: ['TestStation'],
      labels: ['TestCoal'],
    });

    // Switching to another map preserves annotation preferences and resets #industryKind.
    page.once('dialog', d => d.accept());
    await page.setInputFiles('#file', minimalValidSave('annotations-b.sav'));
    await page.waitForFunction(() => (
      document.querySelector('#v-title')?.textContent?.includes('annotations-b')
      && !document.querySelector('#publish')?.hidden
      && Boolean(sessionStorage.getItem('tf3.view.' + history.state?.id))
    ));
    assert.equal(await page.inputValue('#city-icon'), 'auto');
    assert.equal(await page.inputValue('#city-name'), 'hidden');
    assert.equal(await page.inputValue('#industry-name'), 'always');
    assert.equal(await page.inputValue('#station-icon'), 'always');
    assert.equal(await page.inputValue('#industryKind'), '');

    // Legacy saved controls in sessionStorage migrate cleanly on reload.
    await page.evaluate(() => {
      const key = 'tf3.view.' + history.state.id;
      const saved = JSON.parse(sessionStorage.getItem(key));
      saved.controls = {
        annotations: true,
        city: false,
        cityNames: true,
        'industry-markers': 'overview',
        'station-markers': 'hidden',
        'other-markers': 'auto',
      };
      sessionStorage.setItem(key, JSON.stringify(saved));
    });
    await page.reload();
    await page.waitForSelector('#publish:not([hidden])');
    assert.equal(await page.inputValue('#city-icon'), 'hidden');
    assert.equal(await page.inputValue('#city-name'), 'always');
    assert.equal(await page.inputValue('#industry-icon'), 'always');
    assert.equal(await page.inputValue('#industry-name'), 'auto');
    assert.equal(await page.inputValue('#station-icon'), 'hidden');
    assert.equal(await page.inputValue('#station-name'), 'hidden');
    assert.equal(await page.inputValue('#other-icon'), 'auto');
    assert.equal(await page.inputValue('#other-name'), 'auto');

    // Narrow mobile layout check in both Chinese and English: no horizontal overflow in layer panel.
    for (const [origin, lang] of [[base, 'zh-CN'], [base.replace('127.0.0.1', 'localhost'), 'en']]) {
      await page.setViewportSize({ width: 360, height: 740 });
      await page.goto(origin);
      await page.setInputFiles('#file', minimalValidSave('mobile-layout.sav'));
      await page.waitForSelector('#publish:not([hidden])');
      await page.click('#layer-menu summary');
      const layout = await page.evaluate(() => {
        const panel = document.querySelector('#layer-menu .layer-panel');
        const rect = panel.getBoundingClientRect();
        return {
          lang: document.documentElement.lang,
          scrollWidth: panel.scrollWidth,
          clientWidth: panel.clientWidth,
          right: rect.right,
          vw: window.innerWidth,
        };
      });
      assert.equal(layout.lang, lang);
      assert.ok(layout.scrollWidth <= layout.clientWidth + 1, `${lang} panel overflow: ${layout.scrollWidth} > ${layout.clientWidth}`);
      assert.ok(layout.right <= layout.vw + 1, `${lang} panel outside viewport: ${layout.right} > ${layout.vw}`);
    }
  } finally { await context.close(); }
});

test('master-detail place picker groups stations under cities and industries, supports quick filters, transfer links, keyboard nav, and fits desktop/mobile in zh & en', { skip: skipReason }, async () => {
  const context = await browser.newContext({ viewport: { width: 1280, height: 800 }, reducedMotion: 'reduce' });
  try {
    const page = await context.newPage();
    await page.addInitScript(() => { window.__tf3EnableBench = true; });
    await page.goto(base);
    await page.setInputFiles('#file', minimalValidSave('places-demo.sav'));
    await page.waitForSelector('#publish:not([hidden])');

    // Inject cities, industries (direct + warehouse/shuttle transfer), warehouses, standalone hub, landmark, depot, catchment circles, and routes:
    await page.evaluate(() => {
      const view = window.__tf3Viewer.view;
      view.setMap({
        ...view.map,
        cities: [
          { x: 0, y: 0, name: '白山', buildings: 340 },
          { x: 5000, y: 0, name: '海城', buildings: 220 },
          { x: 8000, y: 0, name: '延吉', buildings: 180 },
        ],
        fac: [
          { x: 200, y: 80, name: '白山中央车站', path: 'stations/rail/modular_station/modular_station.con', axes: [1, 0, 0, 1], slots: [] },
          { x: 5200, y: 120, name: '海城港口', path: 'stations/water/harbor_modular.con', axes: [1, 0, 0, 1], slots: [], catchment: [[5200, 120, 175]] },
          { x: 2200, y: 0, name: '朔州煤矿', path: 'industries/coal_mine/coal_mine.con', axes: [1, 0, 0, 1], slots: [] },
          { x: 2360, y: 0, name: '煤矿装车点', path: 'stations/street/modular_street_station/modular_terminal.con', axes: [1, 0, 0, 1], slots: [], catchment: [[2360, 0, 175]] },
          { x: 2200, y: 130, name: '煤矿外围站', path: 'stations/street/modular_street_station/modular_terminal.con', axes: [1, 0, 0, 1], slots: [], catchment: [[2200, 130, 100]] },
          { x: 2510, y: 0, name: '煤矿仓库', path: 'warehouses/warehouse_modular.con', axes: [1, 0, 0, 1], slots: [] },
          { x: 2650, y: 0, name: '煤矿铁路站', path: 'stations/rail/modular_station/modular_station.con', axes: [1, 0, 0, 1], slots: [], catchment: [[2650, 0, 150]] },
          { x: 2200, y: 2600, name: '松原农场', path: 'industries/farm/farm.con', axes: [1, 0, 0, 1], slots: [] },
          { x: 3500, y: 3800, name: '青岭编组站', path: 'stations/rail/modular_station/modular_station.con', axes: [1, 0, 0, 1], slots: [] },
          { x: 5400, y: 300, name: '海城灯塔', path: 'landmarks/lighthouse/lighthouse.con', axes: [1, 0, 0, 1], slots: [] },
          { x: 100, y: 300, name: '白山机务段', path: 'depots/rail/depot.con', axes: [1, 0, 0, 1], slots: [] },
        ],
      });
      window.__tf3Viewer.setRoutes?.({
        v: 1,
        edges: [],
        lines: [
          {
            id: 11,
            name: '海城航线',
            color: [0.2, 0.7, 0.9],
            modes: 1 << 4,
            stops: [
              { id: 901, name: '海城港口', x: 5200, y: 120 },
              { id: 902, name: '外海码头', x: 6500, y: 800 },
            ],
            legs: [],
          },
          {
            id: 12,
            name: '煤矿短驳线',
            color: [0.3, 0.8, 0.5],
            modes: 1 << 1,
            stops: [
              { id: 903, name: '煤矿装车点', x: 2360, y: 0 },
              { id: 904, name: '煤矿外场', x: 2450, y: 350 },
            ],
            legs: [],
          },
          {
            id: 13,
            name: '煤炭干线',
            color: [0.2, 0.5, 0.9],
            modes: 1 << 3,
            stops: [
              { id: 905, name: '煤矿铁路站', x: 2650, y: 0 },
              { id: 906, name: '青岭编组站', x: 3500, y: 3800 },
            ],
            legs: [],
          },
        ],
      });
    });

    await page.click('#places');
    await page.waitForSelector('#places-menu[open] .places-panel');

    // Desktop opens with search focused (after <details> async toggle task).
    await page.waitForFunction(() => document.activeElement?.id === 'places-search');

    // Cities tab: 白山 selected first, right pane shows 白山中央车站.
    assert.match(await page.textContent('#places-master'), /白山/);
    assert.match(await page.textContent('#places-detail'), /白山中央车站/);

    // Quick filters on Cities tab: 已通车 requires >= 1 line (excludes 白山 with 0-line station and 延吉 with no station).
    await page.locator('#places-filters .places-chip').filter({ hasText: '已通车' }).click();
    assert.equal(await page.locator('#places-master .places-master-item').count(), 1);
    assert.match(await page.textContent('#places-master'), /海城/);
    assert.doesNotMatch(await page.textContent('#places-master'), /白山/);
    await page.locator('#places-filters .places-chip').filter({ hasText: '水运' }).click();
    assert.equal(await page.locator('#places-master .places-master-item').count(), 1);
    assert.match(await page.textContent('#places-master'), /海城/);
    assert.match(await page.textContent('#places-detail'), /海城港口/);
    await page.locator('#places-filters .places-chip').filter({ hasText: '全部' }).click();
    assert.equal(await page.locator('#places-master .places-master-item').count(), 3);

    // Keyboard ArrowDown and clicking left master item browse detail pane WITHOUT moving map camera yet.
    const infoBeforeBrowse = await page.textContent('#info');
    await page.focus('#places-search');
    await page.keyboard.press('ArrowDown');
    assert.match(await page.textContent('#places-detail'), /海城港口/);
    assert.equal(await page.textContent('#info'), infoBeforeBrowse);

    // Double-clicking an unselected city in the left master list focuses immediately on the first dblclick.
    await page.locator('#places-master .places-master-item').filter({ hasText: '延吉' }).dblclick();
    assert.match(await page.textContent('#info'), /延吉/);

    // Single-clicking back to 海城 keeps focus on the master item without moving camera, then Focus button focuses it.
    await page.locator('#places-master .places-master-item').filter({ hasText: '海城' }).click();
    assert.equal(await page.evaluate(() => document.activeElement?.classList.contains('places-master-item')), true);
    await page.locator('#places-detail .places-detail-head button').filter({ hasText: '定位城心' }).click();
    assert.match(await page.textContent('#info'), /海城/);
    assert.match(await page.textContent('#info'), /1 座车站/);
    assert.match(await page.textContent('#info'), /相关线路（1）/);

    // Clicking 海城港口 focuses the station, populates catchment overlay + 属 海城 chip in #info.
    await page.locator('#places-detail .places-row').filter({ hasText: '海城港口' }).click();
    assert.match(await page.textContent('#info'), /海城港口/);
    assert.match(await page.textContent('#info'), /属 海城/);
    const portOverlay = await page.evaluate(() => window.__tf3Viewer.view.relationOverlay);
    assert.equal(portOverlay?.catchments?.length, 1);

    // Industries tab: 朔州煤矿 shows direct station 煤矿装车点 AND warehouse transfer station 煤矿铁路站.
    await page.click('[data-places-tab="industry"]');
    assert.match(await page.textContent('#places-master'), /已接站/);
    assert.match(await page.textContent('#places-master'), /待接站/);
    const indDetail = await page.textContent('#places-detail');
    assert.match(indDetail, /覆盖范围内（1）/);
    assert.match(indDetail, /煤矿装车点/);
    assert.match(indDetail, /附近车站（1）/);
    assert.match(indDetail, /煤矿外围站/);
    assert.match(indDetail, /经仓库 \/ 线路中转/);
    assert.match(indDetail, /煤矿铁路站/);
    assert.match(indDetail, /经煤矿仓库/);
    assert.match(indDetail, /线路（2）/);

    // Focusing 朔州煤矿 sets direct link ONLY for catchment station (not outer-ring nearby station) & transfer link.
    await page.locator('#places-detail .places-detail-head button').filter({ hasText: '定位产业' }).click();
    const coalOverlay = await page.evaluate(() => window.__tf3Viewer.view.relationOverlay);
    assert.equal(coalOverlay?.links.filter(l => l.kind === 'direct').length, 1, 'expected exactly 1 direct relation link on canvas');
    assert.ok(coalOverlay?.links.some(l => l.kind === 'transfer'), 'expected transfer relation link on canvas');
    assert.match(await page.textContent('#info'), /覆盖 煤矿装车点/);
    assert.match(await page.textContent('#info'), /附近 煤矿外围站/);
    assert.match(await page.textContent('#info'), /全部 3 站/);

    // Clicking an #info relation chip jumps directly to the station and shows back-links to industry & warehouse.
    await page.locator('#info .info-chip').filter({ hasText: '覆盖 煤矿装车点' }).click();
    assert.match(await page.textContent('#info'), /服务 朔州煤矿/);
    assert.match(await page.textContent('#info'), /覆盖 煤矿仓库/);

    // Clicking 线路（2） in industry detail header opens #line-drawer filtered to both industry lines (Touchpoint 4).
    await page.locator('#places-detail .places-lines-btn').click();
    await page.waitForSelector('#line-drawer:not([hidden])');
    assert.match(await page.textContent('#line-station-filter-text'), /相关线路：朔州煤矿/);
    assert.equal(await page.locator('#line-list .line-row').count(), 2);
    await page.click('#line-station-filter-clear');
    assert.equal(await page.locator('#line-list .line-row').count(), 3);

    // Re-open places panel to continue testing quick filters and extra buckets.
    await page.click('#places');
    await page.waitForSelector('#places-menu[open] .places-panel');
    await page.click('[data-places-tab="industry"]');

    // Quick filters on Industries tab: 待接站 narrows to 松原农场; type select filters by category.
    await page.locator('#places-filters .places-chip').filter({ hasText: '待接站' }).click();
    assert.equal(await page.locator('#places-master .places-master-item').count(), 1);
    assert.match(await page.textContent('#places-master'), /松原农场/);
    await page.locator('#places-filters .places-chip').filter({ hasText: '全部' }).click();
    const firstTypeVal = await page.locator('#places-filters .places-type-select option').nth(1).getAttribute('value');
    await page.selectOption('#places-filters .places-type-select', firstTypeVal);
    assert.equal(await page.locator('#places-master .places-master-item').count(), 1);
    await page.selectOption('#places-filters .places-type-select', '');
    assert.equal(await page.locator('#places-master .places-master-item').count(), 2);

    // Hubs & other tab: shows standalone hubs (with inferred nearest city label), warehouses, landmarks, and depots.
    await page.click('[data-places-tab="extra"]');
    const hubDetail = await page.textContent('#places-detail');
    assert.match(hubDetail, /青岭编组站/);
    assert.match(hubDetail, /最近城市：海城（推测）/);
    await page.locator('#places-detail .places-row').filter({ hasText: '青岭编组站' }).click();
    const hubInfo = await page.textContent('#info');
    assert.match(hubInfo, /最近城市：海城（推测）/);
    assert.doesNotMatch(hubInfo, /属 海城/);
    await page.locator('#places-master .places-master-item').filter({ hasText: '仓库' }).click();
    const whDetail = await page.textContent('#places-detail');
    assert.match(whDetail, /煤矿仓库/);
    assert.match(whDetail, /2 站/);
    await page.locator('#places-master .places-master-item').filter({ hasText: '地标' }).click();
    assert.match(await page.textContent('#places-detail'), /海城灯塔/);
    await page.locator('#places-master .places-master-item').filter({ hasText: '维护与其他设施' }).click();
    assert.match(await page.textContent('#places-detail'), /白山机务段/);

    // Search filters by station name across tabs, Escape clears search first, second Escape closes popover.
    await page.click('[data-places-tab="city"]');
    await page.fill('#places-search', '港口');
    assert.equal(await page.locator('#places-master .places-master-item').count(), 1);
    assert.match(await page.textContent('#places-detail'), /海城港口/);
    await page.keyboard.press('Escape');
    assert.equal(await page.inputValue('#places-search'), '');
    assert.equal(await page.locator('#places-menu').evaluate(el => el.open), true);
    assert.equal(await page.locator('#places-master .places-master-item').count(), 3);
    await page.keyboard.press('Escape');
    assert.equal(await page.locator('#places-menu').evaluate(el => el.open), false);

    // Narrow mobile layout check in both zh-CN and en: no horizontal overflow, plus English UI labels check.
    for (const [origin, lang] of [[base, 'zh-CN'], [base.replace('127.0.0.1', 'localhost'), 'en']]) {
      await page.setViewportSize({ width: 360, height: 740 });
      await page.goto(origin);
      await page.setInputFiles('#file', minimalValidSave('places-mobile.sav'));
      await page.waitForSelector('#publish:not([hidden])');
      if (lang === 'en') {
        await page.evaluate(() => {
          const view = window.__tf3Viewer.view;
          view.setMap({
            ...view.map,
            cities: [
              { x: 0, y: 0, name: 'Harborview', buildings: 1 },
              { x: 5000, y: 0, name: 'Idleburg', buildings: 10 },
            ],
            fac: [
              { x: 150, y: 0, name: 'Harborview Rail', path: 'stations/rail/modular_station/modular_station.con', axes: [1, 0, 0, 1], slots: [], catchment: [[150, 0, 175]] },
              { x: 5100, y: 0, name: 'Idleburg Bus', path: 'stations/street/modular_street_station/modular_terminal.con', axes: [1, 0, 0, 1], slots: [] },
              { x: 2000, y: 0, name: 'North Coal Mine', path: 'industries/coal_mine/coal_mine.con', axes: [1, 0, 0, 1], slots: [] },
              { x: 2090, y: 0, name: 'Mine Truck Bay', path: 'stations/street/modular_street_station/modular_terminal.con', axes: [1, 0, 0, 1], slots: [], catchment: [[2090, 0, 100]] },
              { x: 2000, y: 130, name: 'Mine Outer Stop', path: 'stations/street/modular_street_station/modular_terminal.con', axes: [1, 0, 0, 1], slots: [], catchment: [[2000, 130, 100]] },
              { x: 3800, y: 2000, name: 'Outback Junction', path: 'stations/rail/modular_station/modular_station.con', axes: [1, 0, 0, 1], slots: [] },
            ],
          });
          window.__tf3Viewer.setRoutes?.({
            v: 1,
            edges: [],
            lines: [{
              id: 21,
              name: 'Coal Express',
              color: [0.2, 0.5, 0.9],
              modes: 1 << 3,
              stops: [
                { id: 951, name: 'Harborview Rail', x: 150, y: 0 },
                { id: 952, name: 'Mine Truck Bay', x: 2090, y: 0 },
              ],
              legs: [],
            }],
          });
        });
      }
      await page.click('#places');
      await page.waitForSelector('#places-menu[open] .places-panel');
      if (lang === 'en') {
        const panelText = await page.textContent('#places-menu .places-panel');
        assert.match(panelText, /Cities 2/);
        assert.match(panelText, /Industries 1/);
        assert.doesNotMatch(panelText, /[\u4e00-\u9fff]/);
        // Served filter excludes Idleburg (station with 0 lines) and keeps Harborview (1 line).
        await page.locator('#places-filters .places-chip').filter({ hasText: 'Served' }).click();
        assert.equal(await page.locator('#places-master .places-master-item').count(), 1);
        assert.match(await page.textContent('#places-master'), /Harborview/);
        assert.match(await page.textContent('#places-detail'), /1 building · 1 station/);
        assert.match(await page.textContent('#places-detail'), /Focus city/);
        await page.locator('#places-detail .places-detail-head button').filter({ hasText: 'Focus city' }).click();
        const infoText = await page.textContent('#info');
        assert.match(infoText, /1 station/);
        assert.match(infoText, /Lines \(1\)/);
        assert.doesNotMatch(infoText, /[\u4e00-\u9fff]/);
        // Industries tab: inside 90m/100m is In catchment, outer 130m/100m is Nearby stations.
        await page.click('[data-places-tab="industry"]');
        const enIndDetail = await page.textContent('#places-detail');
        assert.match(enIndDetail, /In catchment \(1\)/);
        assert.match(enIndDetail, /Mine Truck Bay/);
        assert.match(enIndDetail, /Nearby stations \(1\)/);
        assert.match(enIndDetail, /Mine Outer Stop/);
        assert.doesNotMatch(enIndDetail, /[\u4e00-\u9fff]/);
        await page.locator('#places-detail .places-detail-head button').filter({ hasText: 'Focus' }).click();
        const enIndInfo = await page.textContent('#info');
        assert.match(enIndInfo, /In range: Mine Truck Bay/);
        assert.match(enIndInfo, /Nearby: Mine Outer Stop/);
        assert.doesNotMatch(enIndInfo, /[\u4e00-\u9fff]/);
        const enIndOverlay = await page.evaluate(() => window.__tf3Viewer.view.relationOverlay);
        assert.equal(enIndOverlay?.links.filter(l => l.kind === 'direct').length, 1);
        // Hubs & other tab: standalone hub shows explicit estimated nearest city in list and #info.
        await page.click('[data-places-tab="extra"]');
        const enHubDetail = await page.textContent('#places-detail');
        assert.match(enHubDetail, /Outback Junction/);
        assert.match(enHubDetail, /Nearest city: Idleburg \(est\.\)/);
        assert.doesNotMatch(enHubDetail, /[\u4e00-\u9fff]/);
        await page.locator('#places-detail .places-row').filter({ hasText: 'Outback Junction' }).click();
        const enHubInfo = await page.textContent('#info');
        assert.match(enHubInfo, /Nearest city: Idleburg \(est\.\)/);
        assert.doesNotMatch(enHubInfo, /In Idleburg/);
        assert.doesNotMatch(enHubInfo, /[\u4e00-\u9fff]/);
      }
      const box = await page.evaluate(() => {
        const panel = document.querySelector('#places-menu .places-panel');
        const rect = panel.getBoundingClientRect();
        return {
          lang: document.documentElement.lang,
          scrollWidth: panel.scrollWidth,
          clientWidth: panel.clientWidth,
          right: rect.right,
          vw: window.innerWidth,
        };
      });
      assert.equal(box.lang, lang);
      assert.ok(box.scrollWidth <= box.clientWidth + 1, `${lang} places panel overflow: ${box.scrollWidth} > ${box.clientWidth}`);
      assert.ok(box.right <= box.vw + 1, `${lang} places panel outside viewport: ${box.right} > ${box.vw}`);
    }
  } finally { await context.close(); }
});
