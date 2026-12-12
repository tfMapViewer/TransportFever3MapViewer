import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';
import { parseSave } from '../dist/node/parser/parse.js';
import { decodeMap, encodeMap, PayloadError } from '../dist/node/shared/mapdata.js';
import { ByteStream } from '../server/byte-stream.js';
import { validateMapStream } from '../server/validate-map-stream.js';
import { createNodeServer } from '../server/node-adapter.js';

const ROOT = resolve(fileURLToPath(new URL('..', import.meta.url)));

const bytesSource = bytes => ({ size: bytes.length, read: async (o, n) => bytes.subarray(o, o + n) });

function u32(v) {
  const b = Buffer.alloc(4);
  b.writeUInt32LE(v >>> 0, 0);
  return b;
}

function f64(v) {
  const b = Buffer.alloc(8);
  b.writeDoubleLE(v, 0);
  return b;
}

function str(s) {
  const utf8 = Buffer.from(s, 'utf8');
  return Buffer.concat([u32(utf8.length), utf8]);
}

function luaStrPair(key, val) {
  return Buffer.concat([u32(3), str(key), u32(3), str(val)]);
}

function luaNumPair(key, val) {
  return Buffer.concat([u32(3), str(key), u32(2), f64(val)]);
}

function buildSyntheticSave({
  version = 605,
  initVersion = version,
  startYear = 1920,
  day = 2439991, // 1968-05-14
  population = 14755,
  seed = 'UXJ01HaiPX',
  climate = '::/climates/temperate/temperate.clima',
  nameList = '::/names/chinese/chinese.names',
  mapSize = 4,
  mapFormat = 2,
  townDensity = 4,
  industryDensity = 3,
  missionScope = '',
  missionName = '',
  includeSavegameInfo = false,
  shotFlag = 1,
  shotBytes = Buffer.alloc(0),
  extraConfigEntries = [],
  packages = [
    { id: 'urbangames_deluxe_upgrade_pack', provider: 'DLC', ref: 'DLC,urbangames_deluxe_upgrade_pack', title: '豪华升级', url: '' },
    { id: 'aoxiang_CRTrack_Base', provider: 'STEAM', ref: '123456', title: 'CRTrack 标准轨', url: '' },
  ],
} = {}) {
  // 36-byte binary header: magic, version, startYear, width, height, julianDay, money(i64), population(i32)
  const header = Buffer.alloc(36);
  header.writeUInt32LE(0x2a2a6674, 0);
  header.writeUInt32LE(version, 4);
  header.writeUInt32LE(startYear, 8);
  header.writeUInt32LE(10240, 12);
  header.writeUInt32LE(20480, 16);
  header.writeUInt32LE(day, 20);
  header.writeBigInt64LE(500000n, 24);
  header.writeInt32LE(population, 32);

  // Header Lua settings table at +36 (1 pair: company.level = 1)
  const headerLua = Buffer.concat([u32(1), luaNumPair('company.level', 1)]);

  // Package vector: count + rows of [id, provider, ref, title, url, u32 severityRemove]
  const pkgRows = packages.map(p => Buffer.concat([
    str(p.id), str(p.provider || ''), str(p.ref || ''), str(p.title || ''), str(p.url || ''), u32(1),
  ]));
  const pkgBlock = Buffer.concat([u32(packages.length), ...pkgRows]);

  // Native SavegameInfo block between packages and configDict (verified across formats 568..605)
  const savegameInfo = includeSavegameInfo
    ? Buffer.concat([
      Buffer.from([shotFlag]),
      u32(320),
      u32(180),
      u32(shotBytes.length),
      shotBytes,
      Buffer.alloc(92),
      u32(2), // n1
      Buffer.alloc(2 * 8),
      Buffer.alloc(88 + (version < 591 ? 8 : 0)),
      u32(2), // n2
      str('stat_a'), u32(10),
      str('stat_b'), u32(20),
      Buffer.alloc(20 + (version >= 595 ? 4 : 0)),
      u32(packages.length), // activeMods
      ...packages.map(p => str(p.id)),
    ])
    : Buffer.alloc(0);

  // Real TF3 layout:
  // configDict: u32 count + [plain str key, plain str value] * count
  const configPairs = [
    ['economy', '::/economy/temperate.eco'],
    ['climate', climate],
    ['nameList', nameList],
    ...extraConfigEntries,
  ];
  const configDict = Buffer.concat([
    u32(configPairs.length),
    ...configPairs.flatMap(([k, v]) => [str(k), str(v)]),
  ]);

  // modParams: u32 nsCount + [str ns, Lua table body (u32 pairs + tagged key/value)]
  const modParams = Buffer.concat([
    u32(2),
    str(''),
    u32(4),
    luaNumPair('map.size', mapSize),
    luaNumPair('map.format', mapFormat),
    luaNumPair('locations.towns.frequency', townDensity),
    luaNumPair('locations.industry.initialIndustryDensity', industryDensity),
    str('urbangames_preorder_pack'),
    u32(0),
  ]);

  // missionScope, missionName, u8 flag, u32 initVersion, str seed
  const tailMeta = Buffer.concat([
    str(missionScope),
    str(missionName),
    Buffer.from([0]),
    u32(initVersion),
    str(seed),
  ]);

  // Minimal 2-entry .mdl resource table
  const modelTable = Buffer.concat([
    u32(2),
    str(''), str('animal/bird_crane/bird_crane.mdl'), u32(0),
    str(''), str('animal/bird_eagle/bird_eagle.mdl'), u32(1),
  ]);

  // Minimal valid 2-tile terrain block (matching boundaries.test.js)
  const prefix = Buffer.concat([header, headerLua, pkgBlock, savegameInfo, configDict, modParams, tailMeta, modelTable]);
  const padLen = Math.max(64, ((prefix.length + 63) & ~63) - prefix.length);
  const pad = Buffer.alloc(padLen);
  const list = prefix.length + padLen;
  const q = list + 32 + 2 * 12;
  const terrainBuf = Buffer.alloc((q - list) + 2 * 8454);
  const total = Buffer.concat([prefix, pad, terrainBuf]);
  for (const at of [list - 8, list - 4, q - 28, q - 4]) total.writeUInt32LE(2, at);
  total.writeUInt32LE(1, list + 12);
  for (const at of [q, q + 8454]) total.writeUInt32LE(4225, at);
  return total;
}

test('parseSave walks native SavegameInfo sequentially without string search across format branches (<591 and >=595)', async () => {
  // Decoy climate pair embedded inside screenshot bytes: a string scanner would hit this first,
  // whereas the native sequential walk skips nBytes cleanly and lands directly on configDict.
  const decoyShot = Buffer.concat([str('climate'), str('::/climates/dry/dry.clima'), Buffer.alloc(64, 0xaa)]);

  const legacy585 = buildSyntheticSave({
    version: 585,
    initVersion: 568,
    includeSavegameInfo: true,
    shotFlag: 1,
    shotBytes: decoyShot,
    seed: 'OldCampSeed585',
    climate: '::/climates/subarctic/subarctic.clima',
    nameList: '::/names/europe/europe.names',
    extraConfigEntries: [['environment', '::/env/campaign.env']],
    missionScope: 'base',
    missionName: 'campaign_01',
    mapSize: 3,
    mapFormat: 1,
    townDensity: 2,
    industryDensity: 4,
  });
  const m585 = await parseSave(bytesSource(legacy585));
  assert.deepEqual(m585.generation, {
    startYear: 1920,
    seed: 'OldCampSeed585',
    climate: 'climates/subarctic/subarctic.clima',
    nameList: 'names/europe/europe.names',
    mapSize: 3,
    mapFormat: 1,
    townDensity: 2,
    industryDensity: 4,
  });

  // Format >= 595 with shotFlag = 0 still carries screenshot bytes before stats.
  const modern605 = buildSyntheticSave({
    version: 605,
    initVersion: 604,
    includeSavegameInfo: true,
    shotFlag: 0,
    shotBytes: decoyShot,
    seed: '3g40H3L29a',
    climate: '::/climates/tropical/tropical.clima',
    nameList: '::/names/chinese/chinese.names',
    mapSize: 5,
    mapFormat: 3,
    townDensity: 5,
    industryDensity: 1,
  });
  const m605 = await parseSave(bytesSource(modern605));
  assert.deepEqual(m605.generation, {
    startYear: 1920,
    seed: '3g40H3L29a',
    climate: 'climates/tropical/tropical.clima',
    nameList: 'names/chinese/chinese.names',
    mapSize: 5,
    mapFormat: 3,
    townDensity: 5,
    industryDensity: 1,
  });
});

test('parseSave extracts seed, New Game generation settings, world population, and package titles', async () => {
  const raw = buildSyntheticSave();
  const map = await parseSave(bytesSource(raw));

  assert.equal(map.version, 605);
  assert.equal(map.population, 14755);
  assert.deepEqual(map.generation, {
    startYear: 1920,
    seed: 'UXJ01HaiPX',
    climate: 'climates/temperate/temperate.clima',
    nameList: 'names/chinese/chinese.names',
    mapSize: 4,
    mapFormat: 2,
    townDensity: 4,
    industryDensity: 3,
  });
  assert.deepEqual(map.packages, ['urbangames_deluxe_upgrade_pack', 'aoxiang_CRTrack_Base']);
  assert.deepEqual(map.packageDetails, [
    { id: 'urbangames_deluxe_upgrade_pack', title: '豪华升级', provider: 'DLC' },
    { id: 'aoxiang_CRTrack_Base', title: 'CRTrack 标准轨', provider: 'STEAM' },
  ]);
});

test('parseSave supports custom-length UTF-8 seeds and upgraded saves where initVersion < format', async () => {
  const raw = buildSyntheticSave({ version: 604, initVersion: 601, seed: '环海湾-2026-Custom' });
  const map = await parseSave(bytesSource(raw));
  assert.equal(map.generation?.seed, '环海湾-2026-Custom');
  assert.equal(map.generation?.mapSize, 4);
  assert.equal(map.generation?.climate, 'climates/temperate/temperate.clima');
});

test('encodeMap / decodeMap / validateMapStream preserve generation settings, packageDetails, and population', async () => {
  const map = {
    version: 605,
    date: '1968-05-14',
    sourceSha256: 'a'.repeat(64),
    terrainInference: {version: 1, status: 'unresolved', climate: 'subarctic', groups: [[[1,2,3], [1,3,3]], [[4,2,2]]]},
    population: 14755,
    packages: ['urbangames_deluxe_upgrade_pack', 'aoxiang_CRTrack_Base'],
    packageDetails: [
      { id: 'urbangames_deluxe_upgrade_pack', title: '豪华升级', provider: 'DLC' },
      { id: 'aoxiang_CRTrack_Base', title: 'CRTrack 标准轨', provider: 'STEAM' },
    ],
    generation: {
      seed: 'UXJ01HaiPX',
      climate: 'climates/temperate/temperate.clima',
      nameList: 'names/chinese/chinese.names',
      mapSize: 4,
      mapFormat: 2,
      townDensity: 4,
      industryDensity: 3,
      startYear: 1920,
    },
    terrain: { w: 16, h: 16, left: 0, top: 128, pixels: new Uint8Array(256).fill(20) },
    edges: [],
    cities: [{ name: '北港市', x: 10, y: 20, buildings: 12, population: 1200 }],
    fac: [],
  };
  const encoded = await encodeMap(map);
  const decoded = await decodeMap(encoded);
  assert.deepEqual(decoded.generation, map.generation);
  assert.deepEqual(decoded.terrainInference, map.terrainInference);
  assert.deepEqual(decoded.packageDetails, map.packageDetails);
  assert.equal(decoded.population, 14755);

  const gunzipped = new Uint8Array(await new Response(new Blob([encoded]).stream().pipeThrough(new DecompressionStream('gzip'))).arrayBuffer());
  const stats = await validateMapStream(new ByteStream(new Blob([gunzipped]).stream(), 8 * 1024 * 1024, () => new Error('too big')));
  assert.equal(stats.game, 605);
  assert.equal(stats.cities, 1);
});

test('decodeMap and validateMapStream reject corrupt generation settings or packageDetails', async () => {
  const { packMapBytes } = await import('../dist/node/shared/map-compression.js');
  async function wrapMeta(extra) {
    const meta = {
      format: 1,
      game: 605,
      date: '1968-05-14',
      sourceSha256: 'a'.repeat(64),
      edgeCount: 0,
      terrain: { w: 4, h: 4, left: 0, top: 32 },
      cities: [],
      fac: [],
      ...extra,
    };
    const json = new TextEncoder().encode(JSON.stringify(meta));
    const jsonPad = (json.length + 3) & ~3;
    const buf = new Uint8Array(12 + jsonPad + 16);
    const dv = new DataView(buf.buffer);
    dv.setUint32(0, 0x4d334654, true);
    dv.setUint32(4, 1, true);
    dv.setUint32(8, json.length, true);
    buf.set(json, 12);
    buf.fill(20, 12 + jsonPad);
    return packMapBytes(buf);
  }

  for (const bad of [
    { generation: { mapSize: 9 } },
    { generation: { mapFormat: 0 } },
    { generation: { seed: 'bad\nseed' } },
    { generation: { unknownKey: 1 } },
    { packageDetails: [['', 'empty id']] },
    { population: -5 },
    { terrainInference: {version: 1, status: 'oneCandidate', climate: 'dry', groups: [[[1,3,1]], [[2,1,2]]]} },
    { terrainInference: {version: 1, status: 'equivalentTerrain', climate: 'dry', groups: [[[2,6,1], [2,1,2]]]} },
    { terrainInference: {version: 1, status: 'unresolved', climate: 'dry', groups: [[[2,1,1]], [[2,1,1]]]} },
    { terrainInference: {version: 1, status: 'unsupported', extra: true} },
    { terrainInference: {version: 1, status: 'oneCandidate', climate: 'temperate', groups: [[[1,2,3]]], extra: 1} },
    { terrainInference: [] },
  ]) {
    const packed = await wrapMeta(bad);
    await assert.rejects(decodeMap(packed), PayloadError);
    await assert.rejects(
      validateMapStream(new ByteStream(new Blob([packed]).stream(), 1024 * 1024, () => new Error('too big'))),
      PayloadError,
    );
  }
});

const CHROMIUM = process.env.CHROMIUM || '/usr/bin/chromium';
const skipBrowser = !existsSync(CHROMIUM) && 'Chromium not installed';

test('Option A2 header card renders minimal summary, expands two-column dossier, copies seed, and scrolls/filters 40 mods', { skip: skipBrowser }, async t => {
  const dir = await mkdtemp(join(tmpdir(), 'tf3-a2-ui-'));
  const server = createNodeServer({ rootDir: ROOT, dataDir: dir, englishHosts: 'localhost' });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const base = `http://127.0.0.1:${port}`;
  let browser;
  try {
    browser = await chromium.launch({ executablePath: CHROMIUM, args: ['--no-sandbox'] });
  } catch (err) {
    server.close();
    await rm(dir, { recursive: true, force: true });
    t.skip('Chromium unavailable in this environment: ' + err.message.split('\n')[0]);
    return;
  }
  t.after(async () => {
    await browser?.close();
    await new Promise(resolve => server.close(resolve));
    await rm(dir, { recursive: true, force: true });
  });

  const manyMods = Array.from({ length: 40 }, (_, i) => ({
    id: i === 0 ? 'urbangames_deluxe_upgrade_pack' : `community_rail_pack_${String(i).padStart(2, '0')}`,
    title: i === 0 ? '豪华升级' : `铁路扩展模组 #${i}`,
    provider: i === 0 ? 'DLC' : 'STEAM',
  }));
  const payload = await encodeMap({
    version: 605,
    date: '1968-05-14',
    sourceSha256: 'b'.repeat(64),
    population: 14755,
    packages: manyMods.map(m => m.id),
    packageDetails: manyMods,
    generation: {
      seed: 'UXJ01HaiPX',
      climate: 'climates/temperate/temperate.clima',
      nameList: 'names/chinese/chinese.names',
      mapSize: 4,
      mapFormat: 2,
      townDensity: 4,
      industryDensity: 3,
      startYear: 1900,
    },
    terrain: { w: 32, h: 32, left: 0, top: 256, pixels: new Uint8Array(1024).fill(25) },
    edges: [],
    cities: [{ name: '北港市', x: 64, y: 128, buildings: 14, population: 2100 }],
    fac: [],
  });
  const thumb = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64');
  const meta = Buffer.from(JSON.stringify({ title: '环海湾测试图', author: '铁道玩家', listed: true, sourceName: 'bay.sav' }));
  const body = Buffer.concat([u32(meta.length), meta, u32(thumb.length), thumb, Buffer.from(payload)]);
  const publishRes = await fetch(base + '/api/maps', { method: 'POST', body });
  assert.equal(publishRes.status, 201);
  const created = await publishRes.json();

  const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
  await page.goto(base + '/m/' + created.id);
  await page.waitForSelector('#overlay', { state: 'hidden' });

  // Collapsed header shows only title, year, and published date (no author or stats clutter)
  assert.equal(await page.textContent('#v-title'), '环海湾测试图');
  const summaryText = await page.textContent('#v-summary');
  assert.match(summaryText, /1968年/);
  assert.match(summaryText, /发布/);
  assert.doesNotMatch(summaryText, /铁道玩家|座城市/);
  assert.equal(await page.locator('#map-details').isVisible(), false);

  // Expand A2 two-column dossier
  await page.click('#meta-toggle');
  assert.equal(await page.locator('#map-details').isVisible(), true);
  assert.equal(await page.textContent('.dossier-seed-value'), 'UXJ01HaiPX');
  assert.equal(await page.locator('.dossier-info-tip').isVisible(), false);
  await page.click('.dossier-info-btn');
  assert.equal(await page.locator('.dossier-info-tip').isVisible(), true);
  assert.match(await page.textContent('.dossier-info-tip'), /仅输入种子不保证完全复现地图/);
  assert.equal(await page.locator('.dossier-size-pips i').count(), 8);
  assert.equal(await page.locator('.dossier-size-pips i.on').count(), 4);
  assert.equal(await page.textContent('.dossier-pips-ratio'), '4/8');
  assert.match(await page.textContent('#v-meta'), /作者 铁道玩家/);
  assert.match(await page.textContent('#v-meta'), /605/);

  // 40-mod list uses dedicated bounded scrolling and inline search filtering
  const scrollMetrics = await page.locator('.dossier-mods-scroll').evaluate(el => ({
    clientHeight: el.clientHeight,
    scrollHeight: el.scrollHeight,
    count: el.querySelectorAll('.dossier-mod-row').length,
  }));
  assert.equal(scrollMetrics.count, 40);
  assert.ok(scrollMetrics.clientHeight <= 190 && scrollMetrics.scrollHeight > scrollMetrics.clientHeight + 100);

  await page.fill('.dossier-mod-search', '豪华');
  assert.equal(await page.locator('.dossier-mod-row').count(), 1);
  assert.match(await page.textContent('.dossier-mod-match'), /1\/40/);

  await page.click('.dossier-mod-clear');
  assert.equal(await page.locator('.dossier-mod-row').count(), 40);

  // Close button works
  await page.click('#v-head-actions .icon-only');
  assert.equal(await page.locator('#map-details').isVisible(), false);

  // English host renders official English New Game labels
  await page.goto(`http://localhost:${port}/m/${created.id}`);
  await page.waitForSelector('#overlay', { state: 'hidden' });
  await page.click('#meta-toggle');
  const enMeta = await page.textContent('#v-meta');
  assert.match(enMeta, /By 铁道玩家/);
  assert.match(enMeta, /Copy seed/);
  assert.match(enMeta, /Temperate/);
  assert.match(enMeta, /Large/);
  assert.match(enMeta, /1 : 2/);
  assert.match(enMeta, /Chinese/);
  assert.match(enMeta, /Save format\s*605/);

  // Legacy share without generation settings falls back cleanly without inventing presets
  const legacyPayload = await encodeMap({
    version: 604,
    date: '1920-01-01',
    sourceSha256: 'c'.repeat(64),
    terrain: { w: 32, h: 32, left: 0, top: 256, pixels: new Uint8Array(1024).fill(25) },
    edges: [],
    cities: [],
    fac: [],
  });
  const legacyMeta = Buffer.from(JSON.stringify({ title: '早期分享图', author: '老玩家', listed: false, sourceName: 'old.sav' }));
  const legacyBody = Buffer.concat([u32(legacyMeta.length), legacyMeta, u32(thumb.length), thumb, Buffer.from(legacyPayload)]);
  const legacyRes = await fetch(base + '/api/maps', { method: 'POST', body: legacyBody });
  assert.equal(legacyRes.status, 201);
  const legacy = await legacyRes.json();

  await page.goto(`${base}/m/${legacy.id}`);
  await page.waitForSelector('#overlay', { state: 'hidden' });
  await page.click('#meta-toggle');
  assert.equal(await page.locator('.dossier-seed-value').count(), 0);
  assert.match(await page.textContent('#v-meta'), /未记录地图种子与新建游戏设置/);
});

test('A2 interactions: honest clipboard fallback, 360px tooltip dismiss/hit-test (keyboard + touch), and empty-mods copy wording (zh & en)', { skip: skipBrowser }, async t => {
  const dir = await mkdtemp(join(tmpdir(), 'tf3-a2-review-'));
  const server = createNodeServer({ rootDir: ROOT, dataDir: dir, englishHosts: 'localhost' });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const zhBase = `http://127.0.0.1:${port}`;
  const enBase = `http://localhost:${port}`;
  let browser;
  try {
    browser = await chromium.launch({ executablePath: CHROMIUM, args: ['--no-sandbox'] });
  } catch (err) {
    server.close();
    await rm(dir, { recursive: true, force: true });
    t.skip('Chromium unavailable in this environment: ' + err.message.split('\n')[0]);
    return;
  }
  t.after(async () => {
    await browser?.close();
    await new Promise(resolve => server.close(resolve));
    await rm(dir, { recursive: true, force: true });
  });

  const thumb = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64');
  async function publishMap(title, mapData) {
    const payload = await encodeMap(mapData);
    const meta = Buffer.from(JSON.stringify({ title, author: '测试作者', listed: false, sourceName: 'test.sav' }));
    const body = Buffer.concat([u32(meta.length), meta, u32(thumb.length), thumb, Buffer.from(payload)]);
    const res = await fetch(zhBase + '/api/maps', { method: 'POST', body });
    assert.equal(res.status, 201);
    return (await res.json()).id;
  }

  const withModsId = await publishMap('有模组测试图', {
    version: 605,
    date: '1985-04-01',
    sourceSha256: 'd'.repeat(64),
    packages: ['urbangames_deluxe_upgrade_pack', 'demo_mod_01'],
    packageDetails: [
      { id: 'urbangames_deluxe_upgrade_pack', title: '豪华升级', provider: 'DLC' },
      { id: 'demo_mod_01', title: '测试模组', provider: 'STEAM' },
    ],
    generation: {
      seed: 'UXJ01HaiPX',
      climate: 'climates/temperate/temperate.clima',
      nameList: 'names/chinese/chinese.names',
      mapSize: 7,
      mapFormat: 4,
      townDensity: 3,
      industryDensity: 4,
      startYear: 1900,
    },
    terrain: { w: 32, h: 32, left: 0, top: 256, pixels: new Uint8Array(1024).fill(25) },
    edges: [],
    cities: [],
    fac: [],
  });

  const noModsId = await publishMap('无模组测试图', {
    version: 605,
    date: '1985-04-01',
    sourceSha256: 'e'.repeat(64),
    terrainInference: {version: 1, status: 'equivalentTerrain', climate: 'dry', groups: [[[3,2,4], [3,3,4]]]},
    generation: {
      seed: 'SeedNoMods99',
      climate: 'climates/dry/dry.clima',
      mapSize: 4,
      mapFormat: 2,
    },
    terrain: { w: 32, h: 32, left: 0, top: 256, pixels: new Uint8Array(1024).fill(25) },
    edges: [],
    cities: [],
    fac: [],
  });

  // 1. Clipboard failure fallback across all 3 buttons (seed, setup, mods list) in zh & en
  for (const [origin, isEn, execThrows] of [[zhBase, false, false], [enBase, true, true]]) {
    const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
    t.after(() => page.close());
    await page.addInitScript(throws => {
      Object.defineProperty(navigator, 'clipboard', {
        configurable: true,
        value: { writeText: () => Promise.reject(new Error('denied')) },
      });
      document.execCommand = () => {
        if (throws) throw new Error('execCommand blocked');
        return false;
      };
    }, execThrows);

    await page.goto(`${origin}/m/${withModsId}`);
    await page.waitForSelector('#overlay', { state: 'hidden' });
    await page.click('#meta-toggle');

    const cases = [
      { selector: '.dossier-seed-row button', expectCopied: isEn ? 'Copied ✓' : '已复制 ✓', expectText: /UXJ01HaiPX/ },
      { selector: '#v-head-actions button:first-child', expectCopied: isEn ? 'Copied ✓' : '已复制 ✓', expectText: isEn ? /Seed: UXJ01HaiPX/ : /种子 \(Seed\)：UXJ01HaiPX/ },
      { selector: '.dossier-mods-sec .dossier-sec-head button', expectCopied: isEn ? 'Copied ✓' : '已复制 ✓', expectText: /urbangames_deluxe_upgrade_pack/ },
    ];
    for (const c of cases) {
      const btn = page.locator(c.selector);
      await btn.click();
      assert.notEqual(await btn.textContent(), c.expectCopied);
      assert.equal(await btn.evaluate(el => el.classList.contains('copied')), false);
      assert.equal(await page.locator('.dossier-manual-copy').isVisible(), true);
      const fallback = await page.locator('.dossier-manual-copy-text').evaluate(el => ({
        value: el.value,
        selected: el.selectionStart === 0 && el.selectionEnd === el.value.length && el.value.length > 0,
      }));
      assert.match(fallback.value, c.expectText);
      assert.equal(fallback.selected, true);
    }

    // Once clipboard succeeds, manual copy box hides and button shows Copied ✓
    await page.evaluate(() => {
      window.__copied = [];
      Object.defineProperty(navigator, 'clipboard', {
        configurable: true,
        value: { writeText: async text => { window.__copied.push(text); } },
      });
    });
    const seedBtn = page.locator('.dossier-seed-row button');
    await seedBtn.click();
    assert.equal(await seedBtn.textContent(), isEn ? 'Copied ✓' : '已复制 ✓');
    assert.equal(await page.locator('.dossier-manual-copy').isVisible(), false);
    assert.deepEqual(await page.evaluate(() => window.__copied), ['UXJ01HaiPX']);
  }

  // 2. 360px keyboard Enter toggle twice + hover does NOT keep tooltip visible or intercept Copy seed
  {
    const page = await browser.newPage({ viewport: { width: 360, height: 780 } });
    t.after(() => page.close());
    await page.addInitScript(() => {
      window.__copied = [];
      Object.defineProperty(navigator, 'clipboard', {
        configurable: true,
        value: { writeText: async text => { window.__copied.push(text); } },
      });
    });
    await page.goto(`${zhBase}/m/${withModsId}`);
    await page.waitForSelector('#overlay', { state: 'hidden' });
    await page.click('#meta-toggle');

    const infoBtn = page.locator('.dossier-info-btn');
    const infoTip = page.locator('.dossier-info-tip');
    await infoBtn.focus();
    await page.keyboard.press('Enter');
    assert.equal(await infoBtn.getAttribute('aria-expanded'), 'true');
    assert.equal(await infoTip.isVisible(), true);

    await page.keyboard.press('Enter');
    assert.equal(await infoBtn.getAttribute('aria-expanded'), 'false');
    assert.equal(await infoTip.isVisible(), false);

    // Hit-test Copy seed button directly — must NOT be intercepted by hidden tooltip
    const seedBtn = page.locator('.dossier-seed-row button');
    const hitMatchesBtn = await seedBtn.evaluate(el => {
      const r = el.getBoundingClientRect();
      const top = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
      return top === el || el.contains(top);
    });
    assert.equal(hitMatchesBtn, true);
    await seedBtn.click();
    assert.deepEqual(await page.evaluate(() => window.__copied), ['UXJ01HaiPX']);
  }

  // 2b. 360px touch tap toggle + Copy seed tap
  {
    const context = await browser.newContext({ viewport: { width: 360, height: 780 }, hasTouch: true, isMobile: true });
    const page = await context.newPage();
    t.after(() => context.close());
    await page.addInitScript(() => {
      window.__copied = [];
      Object.defineProperty(navigator, 'clipboard', {
        configurable: true,
        value: { writeText: async text => { window.__copied.push(text); } },
      });
    });
    await page.goto(`${zhBase}/m/${withModsId}`);
    await page.waitForSelector('#overlay', { state: 'hidden' });
    await page.locator('#meta-toggle').tap();

    const infoBtn = page.locator('.dossier-info-btn');
    const infoTip = page.locator('.dossier-info-tip');
    await infoBtn.tap();
    assert.equal(await infoBtn.getAttribute('aria-expanded'), 'true');
    assert.equal(await infoTip.isVisible(), true);

    await infoBtn.tap();
    assert.equal(await infoBtn.getAttribute('aria-expanded'), 'false');
    assert.equal(await infoTip.isVisible(), false);

    await page.locator('.dossier-seed-row button').tap();
    assert.deepEqual(await page.evaluate(() => window.__copied), ['UXJ01HaiPX']);
  }

  // 3. Empty-mods copied setup text matches panel uncertainty wording in both zh & en
  for (const [origin, expected] of [
    [zhBase, '仅基础游戏（或未记录额外模组）'],
    [enBase, 'Base game only (or none recorded)'],
  ]) {
    const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
    t.after(() => page.close());
    await page.addInitScript(() => {
      window.__copied = [];
      Object.defineProperty(navigator, 'clipboard', {
        configurable: true,
        value: { writeText: async text => { window.__copied.push(text); } },
      });
    });
    await page.goto(`${origin}/m/${noModsId}`);
    await page.waitForSelector('#overlay', { state: 'hidden' });
    await page.click('#meta-toggle');
    assert.equal(await page.textContent('.dossier-empty-note'), expected);
    await page.click('#v-head-actions button:first-child');
    const copied = await page.evaluate(() => window.__copied[0] || '');
    const disclaimer = origin === zhBase ? '根据地图数据推测，不一定能完全还原原始设置。' : 'Inferred from map data. The original settings may not be fully recoverable.';
    assert.ok((await page.textContent('#v-meta')).includes(disclaimer));
    assert.ok(copied.includes(disclaimer));
    assert.match(copied, /3 \/ 2 \/ 4/);
    assert.match(copied, /3 \/ 3 \/ 4/);
    assert.ok(copied.includes(expected), `expected "${expected}" in copied setup:\n${copied}`);
  }
});

test('terrain inference fault isolation: module error degrades to unavailable and old format skips WASM', async () => {
  const raw605 = buildSyntheticSave({ version: 605, seed: 'FaultIso605' });
  const mapUnavailable = await parseSave(bytesSource(raw605), () => {}, {
    loadTerrainModule: async () => { throw new Error('404 not found'); },
  });
  assert.equal(mapUnavailable.generation?.seed, 'FaultIso605');
  assert.deepEqual(mapUnavailable.terrainInference, { version: 1, status: 'unavailable' });

  let loaderCalled = false;
  const raw603 = buildSyntheticSave({ version: 603, seed: 'OldFmt603' });
  const mapOld = await parseSave(bytesSource(raw603), () => {}, {
    loadTerrainModule: async () => {
      loaderCalled = true;
      throw new Error('should not load WASM for format 603');
    },
  });
  assert.equal(loaderCalled, false);
  assert.deepEqual(mapOld.terrainInference, { version: 1, status: 'unsupported' });
});

test('terrain estimate UI renders oneCandidate, unresolved groups, legacy empty state, and never loads WASM on shared maps', { skip: skipBrowser }, async t => {
  const dir = await mkdtemp(join(tmpdir(), 'tf3-terrain-ui-'));
  const server = createNodeServer({ rootDir: ROOT, dataDir: dir, englishHosts: 'localhost' });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const zhBase = `http://127.0.0.1:${port}`;
  const enBase = `http://localhost:${port}`;
  let browser;
  try {
    browser = await chromium.launch({ executablePath: CHROMIUM, args: ['--no-sandbox'] });
  } catch (err) {
    server.close();
    await rm(dir, { recursive: true, force: true });
    t.skip('Chromium unavailable in this environment: ' + err.message.split('\n')[0]);
    return;
  }
  t.after(async () => {
    await browser.close();
    server.close();
    await rm(dir, { recursive: true, force: true });
  });

  const thumb = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64');
  async function publishMap(title, mapData) {
    const payload = await encodeMap(mapData);
    const meta = Buffer.from(JSON.stringify({ title, author: 'tester', listed: false, sourceName: 'test.sav' }));
    const body = Buffer.concat([u32(meta.length), meta, u32(thumb.length), thumb, Buffer.from(payload)]);
    const res = await fetch(`${zhBase}/api/maps`, { method: 'POST', body });
    assert.equal(res.status, 201);
    return (await res.json()).id;
  }

  const baseTerrain = { w: 32, h: 32, left: 0, top: 256, pixels: new Uint8Array(1024).fill(25) };
  const oneId = await publishMap('唯一候选测试', {
    version: 605,
    date: '1970-01-01',
    sourceSha256: '1'.repeat(64),
    terrainInference: { version: 1, status: 'oneCandidate', climate: 'subarctic', groups: [[[4, 2, 2]]] },
    generation: { seed: 'Subarctic422', climate: 'climates/subarctic/subarctic.clima', mapSize: 4, mapFormat: 2 },
    terrain: baseTerrain,
    edges: [],
    cities: [],
    fac: [],
  });
  const unresolvedId = await publishMap('多分组候选测试', {
    version: 605,
    date: '1970-01-01',
    sourceSha256: '2'.repeat(64),
    terrainInference: { version: 1, status: 'unresolved', climate: 'temperate', groups: [[[1, 2, 3], [1, 3, 3]], [[4, 2, 2]]] },
    generation: { seed: 'TempMulti', climate: 'climates/temperate/temperate.clima', mapSize: 4, mapFormat: 2 },
    terrain: baseTerrain,
    edges: [],
    cities: [],
    fac: [],
  });
  const legacyId = await publishMap('旧版分享无推测', {
    version: 604,
    date: '1965-01-01',
    sourceSha256: '3'.repeat(64),
    terrain: baseTerrain,
    edges: [],
    cities: [],
    fac: [],
  });

  for (const [origin, isEn] of [[zhBase, false], [enBase, true]]) {
    const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
    t.after(() => page.close());
    const fetchedUrls = [];
    page.on('request', req => fetchedUrls.push(req.url()));
    await page.addInitScript(() => {
      window.__copied = [];
      Object.defineProperty(navigator, 'clipboard', {
        configurable: true,
        value: { writeText: async text => { window.__copied.push(text); } },
      });
    });

    const disclaimer = isEn
      ? 'Inferred from map data. The original settings may not be fully recoverable.'
      : '根据地图数据推测，不一定能完全还原原始设置。';

    // 1. oneCandidate keeps disclaimer, renders 3 axis cards + 4 / 2 / 2, and copies both
    await page.goto(`${origin}/m/${oneId}`);
    await page.waitForSelector('#overlay', { state: 'hidden' });
    await page.click('#meta-toggle');
    const oneText = await page.textContent('.dossier-estimate-sec');
    assert.ok(oneText.includes(disclaimer));
    assert.ok(oneText.includes('4 / 2 / 2'));
    assert.equal(await page.locator('.dossier-estimate-axis').count(), 3);
    await page.click('#v-head-actions button:first-child');
    const copiedOne = await page.evaluate(() => window.__copied.at(-1) || '');
    assert.ok(copiedOne.includes(disclaimer));
    assert.match(copiedOne, /4 \/ 2 \/ 2/);

    // 2. unresolved renders distinct groups and never displays as unique
    await page.goto(`${origin}/m/${unresolvedId}`);
    await page.waitForSelector('#overlay', { state: 'hidden' });
    await page.click('#meta-toggle');
    const unresText = await page.textContent('.dossier-estimate-sec');
    assert.ok(unresText.includes(disclaimer));
    assert.equal(await page.locator('.dossier-estimate-group').count(), 2);
    assert.ok(unresText.includes(isEn ? 'Group 1' : '组 1'));
    assert.ok(unresText.includes(isEn ? 'Group 2' : '组 2'));
    assert.ok(!unresText.includes(isEn ? 'One matching candidate' : '唯一匹配的候选组合'));
    await page.click('#v-head-actions button:first-child');
    const copiedUnres = await page.evaluate(() => window.__copied.at(-1) || '');
    assert.ok(copiedUnres.includes(disclaimer));
    assert.ok(copiedUnres.includes(isEn ? 'Group 1' : '组 1'));
    assert.ok(copiedUnres.includes(isEn ? 'Group 2' : '组 2'));

    // 3. legacy shared map shows clean empty state + disclaimer
    await page.goto(`${origin}/m/${legacyId}`);
    await page.waitForSelector('#overlay', { state: 'hidden' });
    await page.click('#meta-toggle');
    const legacyText = await page.textContent('.dossier-estimate-sec');
    assert.ok(legacyText.includes(disclaimer));
    assert.ok(legacyText.includes(isEn ? 'No terrain estimate was saved for this map.' : '这张地图未保存地形推测结果。'));

    // Shared pages must never fetch terrain WASM or save parser chunks
    assert.equal(fetchedUrls.some(u => u.includes('terrain-inference') || u.includes('save-parser') || u.includes('save-loader')), false);
  }
});

test('a stalled terrain module lets the user preview and publish without an estimate', { skip: skipBrowser }, async t => {
  const dir = await mkdtemp(join(tmpdir(), 'tf3-terrain-background-'));
  const server = createNodeServer({ rootDir: ROOT, dataDir: dir });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(async () => {
    server.close();
    await rm(dir, { recursive: true, force: true });
  });
  const browser = await chromium.launch({ executablePath: CHROMIUM, args: ['--no-sandbox'] });
  t.after(() => browser.close());
  const page = await browser.newPage();
  const pending = Promise.withResolvers();
  const requested = page.waitForRequest('**/terrain-inference/v1.wasm', { timeout: 10000 });
  await page.route('**/terrain-inference/v1.wasm', async route => {
    await pending.promise;
    await route.abort().catch(() => {});
  });
  try {
    await page.goto('http://127.0.0.1:' + server.address().port);
    await page.setInputFiles('#file', {
      name: 'background.sav', mimeType: 'application/octet-stream', buffer: buildSyntheticSave(),
    });
    await page.locator('#publish').waitFor({ timeout: 10000 });
    await requested;
    await page.click('#meta-toggle');
    assert.match(await page.innerText('#map-details'), /正在后台推测/);
    await page.click('#meta-toggle');
    await page.click('#publish summary');
    await page.fill('#publish-form [name=title]', 'Background');
    await page.click('#publish-form button[type=submit]');
    await page.waitForURL('**/m/*', { timeout: 10000 });
    await page.reload();
    await page.click('#meta-toggle');
    await page.getByText('这张地图未保存地形推测结果。').waitFor({ timeout: 5000 });
  } finally {
    pending.resolve();
  }
});
