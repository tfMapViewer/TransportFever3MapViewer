// Regression on the private local samples; skipped when they are not present.
// Override paths with TF3_SAMPLE_NEW / TF3_SAMPLE_OLD.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { open, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { parseSave, SaveError } from '../dist/node/parser/parse.js';
import { memoryStore, StoreError } from '../dist/node/parser/raw-store.js';
import { summarize } from '../dist/node/shared/mapdata.js';

const NEW = process.env.TF3_SAMPLE_NEW;
const OLD = process.env.TF3_SAMPLE_OLD;

async function parseFile(file) {
  const fh = await open(file, 'r');
  const { size } = await fh.stat();
  try {
    return await parseSave({ size, async read(o, n) { const b = new Uint8Array(n); await fh.read(b, 0, n, o); return b; } });
  } finally { await fh.close(); }
}
const bytesSource = bytes => ({ size: bytes.length, read: async (o, n) => bytes.subarray(o, o + n) });

for (const [version, file, count] of [
  [604, process.env.TF3_CROSSINGS_604, 28],
  [605, process.env.TF3_CROSSINGS_605, 27],
]) {
  test(`format ${version}: recover all live level crossings`, { skip: !existsSync(file) && 'sample missing' }, async () => {
    const map = await parseFile(file);
    assert.equal(map.version, version);
    assert.equal(map.crossings.length, count);
  });
}

test('new sample: 48 cities, 121 industries, 239 facilities, 4787 rail segments', { skip: !existsSync(NEW) && 'sample missing' }, async () => {
  const map = await parseFile(NEW);
  const s = summarize(map);
  assert.deepEqual([s.cities, s.industries, s.facilities, s.rail], [48, 121, 239, 4787]);
  const hailar = map.cities.find(c => c.name === '海拉尔');
  assert.ok(hailar && Math.abs(hailar.x + 613.9) < 0.2 && Math.abs(hailar.y + 930.5) < 0.2);
  assert.equal(hailar.population, 2025);
  assert.equal(map.cities.reduce((sum, c) => sum + c.population, 0), 14755);
  assert.equal(map.fac.filter(f => f.name).length, 239);
  assert.ok(map.fac.some(f => f.name === '惠州 双跑道机场'));
  const headquarters = map.fac.find(f => f.path === 'landmarks/hq/headquarter.con');
  assert.equal(headquarters.name, '惠州总部');
  assert.ok(headquarters.slots.some(([slot, path]) => slot === 6432000 && path.endsWith('/hq_main.module')));
  const main = map.instances.find(([model]) => map.models[model] === 'landmarks/hq/modules/hq_main.mdl');
  assert.ok(main && Math.hypot(main[1] - headquarters.x, main[2] - headquarters.y) < .1);
  assert.deepEqual(map.warnings, []);
  assert.equal(map.townBlocks.length, 7571);
  // This industrial lot is rotated and its construction origin is at the street.
  const block = map.townBlocks.find(([x, y]) => Math.hypot(x + 3685.8, y - 14628) < .2);
  assert.deepEqual(block, [-3685.8, 14628, 10.3, -4.5, 4.5, 10.2]);
  const structures = map.edges.filter(e => e[11]);
  assert.equal(structures.length, 90);
  assert.ok(structures.some(e => !e[0] && e[11] === 'infrastructure/bridge/trestle_s.bridge'));
  assert.equal(map.crossings.length, 25); // 26 serialized crossings, one freed row
  assert.ok(map.crossings.some(([id,x,y]) => id.endsWith('/era_b_ru.rcr') && Math.hypot(x+1712.5,y+1270) < 5));
  assert.deepEqual(map.fac.find(p=>p.name==='朔州仓库').slots, [[632502500,'warehouses/wh_goods.module']]);
  assert.ok(map.fac.some(f => f.path.startsWith('stations/street/') && f.plots?.some(ring => ring.length >= 9)));
  assert.ok(map.models.some(id => id.startsWith('assets/stations/street/shelter_')));
  // placed models: one instance per placed module variant, with world matrices
  const count = id => map.instances.filter(i => map.models[i[0]] === id).length;
  assert.equal(count('stations/rail/era_a/station_1_main.mdl'), 13); // main_building_1_era_a.module x13
  assert.equal(count('stations/rail/era_a/perron_5_roof.mdl'), 94); // platform_passenger_roof_era_a.module x94
  assert.equal(count('stations/rail/era_a/perron_5.mdl') + count('stations/rail/era_a/perron_5_underpass.mdl'), 181);
  assert.equal(count('stations/air/airfield/af_hangar.mdl'), 4);
  assert.equal(count('infrastructure/signal/signal_path_a.mdl'), 467);
  assert.equal(count('assets/stations/air/signs/signal_runway_old.mdl'), 35);
  // 朔州 airfield: hangar 120 m along the airfield's -x axis and 93 m on its -y side, not rotated against it
  const af = map.fac.find(f => f.name === '朔州 双跑道机场'), [a, b, c, d] = af.axes;
  const hangar = map.instances.filter(i => map.models[i[0]] === 'stations/air/airfield/af_hangar.mdl')
    .map(([, x, y, ia, ib]) => ({ u: a * (x - af.x) + b * (y - af.y), v: c * (x - af.x) + d * (y - af.y), rot: Math.atan2(ib, ia) - Math.atan2(b, a) }))
    .find(h => Math.hypot(h.u, h.v) < 300);
  assert.ok(Math.abs(hangar.u + 120) < 1 && Math.abs(hangar.v + 93) < 1 && Math.abs(Math.sin(hangar.rot)) < 1e-3, JSON.stringify(hangar));
  assert.ok(map.edges.every(e => typeof e[10] === 'string' && e[10].endsWith('.street_template')));
});

test('old sample: 668 rail segments, cities from this save', { skip: !existsSync(OLD) && 'sample missing' }, async () => {
  const map = await parseFile(OLD);
  const s = summarize(map);
  assert.equal(s.rail, 668);
  assert.equal(map.cities.find(c => c.name === '海拉尔').population, 438);
  assert.equal(s.cities, 48);
  assert.equal(map.cities.find(c => c.name === '白山').buildings, 63);
});

const depotSave = new URL('../data/promo-saves/na266951.sav', import.meta.url);
test('scoped EMU depot retains its name, paved yard and distinct placed models', { skip: !existsSync(depotSave) && 'sample missing' }, async () => {
  const map = await parseFile(depotSave);
  const depot = map.fac.find(f => f.name === '安阳 EMU Depot');
  const folder = 'hugedragonyk_uep3_b04_crh_emu_depot_1::/depots/road/road_depot/';
  assert.equal(depot.path, folder + 'uep3_b04_crh_emu_depot.con');
  const [ring] = depot.plots;
  assert.equal(ring.length, 9);
  assert.ok(Math.hypot(ring[1] + 1792.47, ring[2] - 110.73) < .02);
  assert.ok(Math.abs(Math.hypot(ring[3] - ring[5], ring[4] - ring[6]) - 333.5) < .1);
  const model = map.models.indexOf(folder + 'uep3_b04_crh_emu_depot_330m.mdl');
  assert.ok(map.instances.some(([index, x, y]) => index === model && Math.hypot(x - depot.x, y - depot.y) < 300));
});

test('Yulin airport preserves its grass strip, module ground and placed paving', { skip: !existsSync(depotSave) && 'sample missing' }, async () => {
  const map = await parseFile(depotSave);
  const airport = map.fac.find(p => p.name === '榆林 双跑道机场');
  const grass = airport.plots.filter(r => r[0] === 1);
  assert.equal(grass.length, 1);
  assert.equal(airport.plots.filter(r => r[0] === 0 && r.length === 9).length, 16);
  const [, x, y, x2, y2, x3, y3] = grass[0];
  const sides = [Math.hypot(x2 - x, y2 - y), Math.hypot(x3 - x2, y3 - y2)];
  assert.deepEqual(sides.map(Math.round).sort((a, b) => a - b), [239, 580]);

  const local = (x, y) => Math.abs(x - airport.x) < 450 && Math.abs(y - airport.y) < 550;
  const catalog = JSON.parse(await readFile(new URL('../public/assets/catalog.json', import.meta.url), 'utf8'));
  const aprons = map.instances.filter(([i, x, y]) => local(x, y) &&
    catalog.footprints[map.models[i]]?.style === 'apron');
  assert.equal(aprons.length, 14);
  const lanes = map.edges.filter(e => e[9] && local(e[1], e[2]));
  const widths = lanes.map(e => catalog.routes[e[10]].width);
  assert.equal(widths.filter(w => w === 36).length, 10);
  assert.equal(widths.filter(w => w === 26).length, 34);
});

const handong = new URL('../data/promo-saves/handong-province-china.sav', import.meta.url);
test('water industries use installed slots and their rotated world bounds', { skip: !existsSync(handong) && 'sample missing' }, async () => {
  const map = await parseFile(handong);
  for (const [name, count, firstX, firstY] of [
    ['滨江区（京州市） 渔场南', 11, -2195.46, -17576.12],
    ['林城区（林城市） 采油平台', 7, 1042.90, -10590.76],
    ['三明 挖砂船', 3, -2755.61, 2540.18],
  ]) {
    const plots = map.fac.find(p => p.name === name).plots;
    assert.equal(plots.length, count);
    assert.ok(plots.every(r => r[0] === 1 && r.length === 9));
    assert.ok(Math.hypot(plots[0][1] - firstX, plots[0][2] - firstY) < .02);
  }
});

// A removed construction leaves a row behind. A multiline sign shares the German
// save's name table with cities and stations. Check names against their actual sites.
for (const [slug, cityCount, facilityCount, station, x, y, city] of [
  ['flabaliki-lets-play', 16, 213, 'Brisbane Station Central', 2128.8, 2461.1, 'Coffs Harbour'],
  ['checkoplays-map-staffel-1', 26, 141, 'Limburg Station Umstieg', 410.3, -7187.3, 'Lüneburg'],
]) {
  const file = new URL('../data/promo-saves/' + slug + '.sav', import.meta.url);
  test('city and facility names: ' + slug, { skip: !existsSync(file) && 'sample missing' }, async () => {
    const map = await parseFile(file);
    assert.deepEqual(map.warnings, []);
    assert.equal(map.cities.length, cityCount);
    assert.ok(map.cities.some(c => c.name === city));
    assert.equal(map.fac.length, facilityCount);
    if (slug === 'flabaliki-lets-play') {
      for (const [path, surface] of [['stations/rail/', 'gravel'], ['stations/water/', 'quay'],
        ['warehouses/', 'warehouse'], ['depots/water/', 'slipway'], ['industries/quarry/', 'stone']]) {
        assert.ok(map.fac.some(f => f.path.startsWith(path) && Object.values(f.plotSurfaces || {}).includes(surface)), path);
      }
      const refinery = map.fac.find(f => f.name === 'Canberra Oil Refinery');
      assert.deepEqual(refinery.plots.map(r => [r[0], (r.length - 1) / 2]), [[0, 14]]);
      const farm = map.fac.find(f => f.name === 'Coffs Harbour Crop Farm');
      assert.equal(farm.plots.filter(r => r[0] === 1 && r.length === 9).length, 11);
      assert.equal(farm.plots.filter(r => r[0] === 0).length, 1);
    }
    if (slug === 'checkoplays-map-staffel-1') {
      const scoped = map.fac.filter(f => f.path.includes('::/'));
      assert.equal(scoped.length, 18);
      assert.ok(scoped.some(f => f.name === 'Freifeld Zugdepot' && f.path.startsWith('maikc_depot_modern::/depots/')));
    }
    assert.ok(map.fac.every(f => f.name));
    assert.ok(map.fac.some(f => f.name === station && f.path.startsWith('stations/rail/') &&
      Math.hypot(f.x - x, f.y - y) < .1));
  });
}

const halifaxSave = process.env.TF3_SAMPLE_HALIFAX || new URL('../data/promo-saves/autosave-map-1-2003-10-13.sav', import.meta.url);
test('format 568 alternate component layout retains the Halifax roundhouse apron and farm fields', { skip: !existsSync(halifaxSave) && 'sample missing' }, async () => {
  const map = await parseFile(halifaxSave);
  const depot = map.fac.find(f => f.name === 'Halifax Train Depot');
  assert.equal(map.version, 568);
  assert.equal(depot.plots.length, 8);
  assert.deepEqual(Object.values(depot.plotSurfaces), ['asphalt', ...Array(7).fill('depot')]);
  assert.ok(map.fac.some(f => f.path.includes('/livestock_farm/') && f.plots.some(ring => ring[0] === 1)));
});

const germanSave = new URL('../data/promo-saves/spiel-3-europa.sav', import.meta.url);
test('format 568: terrain and transport network', { skip: !existsSync(germanSave) && 'sample missing' }, async () => {
  const map = await parseFile(germanSave);
  const stats = summarize(map);
  assert.equal(stats.game, 568);
  assert.equal(stats.cities, 17);
  for (const [name, x, y] of [['Cochem', -3556, -6212], ['Gutach', -3984, -308]]) {
    const city = map.cities.find(c => c.name === name);
    assert.deepEqual([city.x, city.y], [x, y]);
    assert.ok(city.buildings > 0);
  }
  assert.deepEqual(map.warnings, []);
  assert.equal(stats.heightKm, 20.5);
  assert.equal(stats.industries, 56);
  assert.equal(stats.rail, 105);
  assert.equal(stats.road, 5964);
});

for (const [slug, count, missing] of [
  ['deutschland-ready-to-play', 60, { Magdeburg: [1404, 1948], Ingolstadt: [1384, -4808], Ulm: [-592, -5452], Koblenz: [-3516, -1624], Trier: [-4804, -2752] }],
  ['nederland-ready-to-play', 45, { Arnhem: [2032, -772], Deventer: [2892, 532], Venlo: [2708, -3968], Katwijk: [-2584, 600], Roermond: [2052, -4848] }],
]) {
  const file = new URL('../data/promo-saves/' + slug + '.sav', import.meta.url);
  test('locates empty towns by their own component slots in ' + slug, { skip: !existsSync(file) && 'sample missing' }, async () => {
    const map = await parseFile(file);
    assert.equal(map.cities.length, count);
    assert.deepEqual(Object.fromEntries(map.cities.filter(c => !c.buildings).map(c => [c.name, [c.x, c.y]])), missing);
    assert.deepEqual(map.warnings, []);
  });
}

const testTrack = new URL('../data/promo-saves/na265553.sav', import.meta.url);
test('a read failure during route extraction rejects the whole save', { skip: !existsSync(testTrack) && 'sample missing' }, async () => {
  const store = memoryStore();
  const page = store.page.bind(store);
  const failure = new StoreError('read');
  let readingRoutes = false;
  store.page = index => {
    if (readingRoutes) throw failure;
    return page(index);
  };
  const source = bytesSource(await readFile(testTrack));
  await assert.rejects(parseSave(source, progress => {
    if (progress === '正在采集站台、线路和车辆记录') readingRoutes = true;
  }, {store}), error => error === failure);
});

test('test track has five named facilities and no town entities', { skip: !existsSync(testTrack) && 'sample missing' }, async () => {
  const map = await parseFile(testTrack);
  assert.deepEqual(map.cities, []);
  assert.equal(map.edges.filter(e => e[10].includes('::/')).length, 1364);
  assert.ok(map.edges.some(e => e[10] === 'aoxiang_CRTrack_Base::/infrastructure/track/aoxiang/standard/standard_120kph.street_template'));
  assert.deepEqual(map.fac.map(f => f.name).sort(), ['青岛 车站', '大连 EMU Depot', '铜仁 Station', '济宁 Station', '聊城 Station'].sort());
  assert.deepEqual(map.warnings, []);
});

const tutorial585 = process.env.TF3_SAMPLE_585 || new URL('../data/promo-saves/tutorial.sav', import.meta.url);
test('format 585 Tutorial retains its towns, terrain and network', { skip: !existsSync(tutorial585) && 'sample missing' }, async () => {
  const map = await parseFile(tutorial585);
  assert.equal(map.version, 585);
  assert.deepEqual([map.terrain.w, map.terrain.h], [1408, 1408]);
  assert.deepEqual([map.cities.length, map.fac.length, map.edges.length], [10, 28, 1010]);
  assert.ok(map.cities.some(c => c.name === 'Gosport' && Number.isFinite(c.x) && Number.isFinite(c.y)));
  assert.deepEqual(map.warnings, []);
});

const frenchSave = new URL('../data/promo-saves/france-expansion-partie-complte-tpf3.sav', import.meta.url);
test('format 601: French cities, stations and rail network', { skip: !existsSync(frenchSave) && 'sample missing' }, async () => {
  const map = await parseFile(frenchSave);
  const stats = summarize(map);
  assert.equal(stats.game, 601);
  assert.equal(stats.cities, 10);
  assert.equal(stats.railStations, 16);
  assert.equal(stats.rail, 2508);
  assert.ok(map.cities.some(c => c.name === 'Nancy'));
  assert.deepEqual(map.warnings, []);
});

test('rejects files that are not saves, corrupt, or another format', async () => {
  await assert.rejects(parseSave(bytesSource(new TextEncoder().encode('hello world, definitely not a save file at all......................'))), SaveError);
  const corrupt = new Uint8Array(4096); corrupt.set([0x28, 0xb5, 0x2f, 0xfd, 0xff, 0xff, 0xff]);
  await assert.rejects(parseSave(bytesSource(corrupt)), SaveError);
  const other = new Uint8Array(4096); new DataView(other.buffer).setUint32(0, 0x2a2a6674, true); new DataView(other.buffer).setUint32(4, 590, true);
  await assert.rejects(parseSave(bytesSource(other)), { message: '查看器暂不支持这份存档，请选择其他存档。' });
});

const gameDir = process.env.TF3_GAME_DIR;
const missionSave = number => gameDir && join(gameDir, 'mods', 'release', 'urbangames_campaign_mission_' + number, 'savegames', 'savegame.sav');
const deluxeSave = name => gameDir && join(gameDir, 'dlcs', 'urbangames_deluxe_upgrade_pack', 'maps', name + '.sav');
const mission04 = missionSave('04');
test('campaign pharmacy retains its saved name and verified mission identity', { skip: !existsSync(mission04) && 'sample missing' }, async () => {
  const map = await parseFile(mission04);
  assert.ok(map.packages.includes('urbangames_campaign_mission_04'));
  const pharmacy = map.fac.find(f => f.entityId === 22626);
  assert.equal(pharmacy?.path, 'urbangames_campaign_mission_04::/industries/pharmacy/pharmacy.con');
  assert.equal(pharmacy.name, 'Rehlingen pharmacy');
});

const officialSaves = [
  { file: missionSave('05'), name: 'Mission 05', version: 596, raster: [1024, 1024], counts: [6, 26, 403, 236],
    city: ['Løding', 2073.7, 205.9], facility: ['Løding Station', 1736.6, -12.2] },
  { file: missionSave('06'), name: 'Mission 06', version: 596, raster: [1280, 2560], counts: [9, 31, 919, 14],
    city: ['Cebu', -98.3, -1234], facility: ['Cebu Harbor', 625.2, -1281.4] },
  { file: missionSave('08'), name: 'Mission 08', version: 596, raster: [1792, 1792], counts: [11, 25, 1118, 14],
    city: ['Kagoshima', -5407.8, 5096.9], facility: ['Kyoto Flughafen', -388.9, -4469.2] },
  { file: missionSave('07'), name: 'Mission 07', version: 598, raster: [1408, 1408], counts: [12, 44, 1585, 1292],
    city: ['Gawler', 1884.7, 1861.7], facility: ['Pocatello Station', -789.0, 148.9] },
  { file: deluxeSave('Emerald Shores'), name: 'Emerald Shores', version: 602, raster: [1024, 3072], counts: [22, 17, 1070, 0],
    city: ['Aroba', -2437.1, 11034.5], facility: ['Fogi Crop Farm', 1358.4, -11422.3] },
  { file: deluxeSave('Redrock Bends'), name: 'Redrock Bends', version: 602, raster: [1792, 1792], counts: [17, 15, 1070, 0],
    city: ['Sedona', 3978.6, 5262.8], facility: ['Sedona Saw Mill', 4304.0, 5125.6] },
  { file: deluxeSave('Northern Gates'), name: 'Northern Gates', version: 602, raster: [1280, 2560], counts: [14, 18, 771, 0],
    city: ['Selfors', -436.3, 7817.2], facility: ['Selfors Saw Mill', -712.7, 8103.3] },
  { file: missionSave('02'), name: 'Mission 02', version: 603, raster: [1408, 1408], counts: [11, 32, 1372, 728],
    city: ['Brig', -1272.9, 2883.5], facility: ['Milano Station', 5059.3, -4807.3, 38556] },
];
for (const sample of officialSaves) {
  test(`format ${sample.version}: ${sample.name} displays the saved map`, { skip: !existsSync(sample.file) && 'official sample missing' }, async () => {
    const map = await parseFile(sample.file);
    assert.equal(map.version, sample.version);
    const { w, h, pixels, shore4 } = map.terrain;
    assert.deepEqual([w, h], sample.raster);
    assert.ok(shore4?.length && pixels.includes(0) && pixels.some(p => p > 1));
    const { cities, facilities, road, rail } = summarize(map);
    assert.deepEqual([cities, facilities, road, rail], sample.counts);
    for (const [places, [name, x, y, entityId]] of [[map.cities, sample.city], [map.fac, sample.facility]]) {
      const p = places.find(p => p.name === name && Math.hypot(p.x - x, p.y - y) < .1);
      assert.ok(p, name);
      if (entityId !== undefined) assert.equal(p.entityId, entityId);
    }
    assert.ok(map.fac.every(p => p.name));
    assert.deepEqual(map.warnings, []);
  });
}
