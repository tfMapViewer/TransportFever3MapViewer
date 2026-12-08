import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { drawBuoys, drawInfraParts, drawSpanLines, indexInfrastructure, infrastructureVisible, menuAssets } from '../dist/node/viewer/infrastructure.js';

const goods = 'warehouses/wh_goods.module', liquid = 'warehouses/wh_liquid.module';
const model = 'warehouses/wh_liquid/wh_liquid.mdl';
const warehouse = { id: 'warehouses/warehouse.con', group: 'warehouse', projectedModels: [] };
const assets = Object.fromEntries([warehouse, ...[liquid, goods].map(id => ({
  id, group: 'warehouse', projectedModels: id === liquid ? [model] : [],
}))].map(a => [a.id, a]));

test('structures follow the full saved edges and disappear as overlays at overview scale', () => {
  const bridge = { id: 'stone.bridge', group: 'bridge' };
  const tunnel = { id: 'tunnel_a.tunnel', group: 'tunnel' };
  const roadBridge = [0, 0, 0, 80, -120, 80, 0, 80, 0, 0, 'road', bridge.id, 1, 2];
  const railTunnel = [1, 0, 0, 20, 50, 0, 50, 20, 50, 0, '', tunnel.id, 3, 4];
  const continuation = [1, 20, 50, 60, 90, 20, 50, 30, 30, 0, '', tunnel.id, 4, 5];
  const edges = [roadBridge, railTunnel, continuation];
  const catalog = { infrastructure: { [bridge.id]: bridge, [tunnel.id]: tunnel }, routes: { road: { width: 8 } } };
  const infra = indexInfrastructure({ fac: [], edges }, catalog);
  assert.deepEqual(infra.markers, []);
  const ctx = { save() {}, restore() {}, beginPath() {}, setLineDash() {}, stroke() {} };
  const v = { art: { infra }, isEnabled: () => true, z: .4 };
  const view = [-100, -200, 200, 100], curves = [];
  const curve = (_, edge) => curves.push(edge);
  drawSpanLines(ctx, v, view, 'bridge', curve);
  drawSpanLines(ctx, v, view, 'tunnel', curve);
  assert.deepEqual(curves, []);
  v.z = .9;
  drawSpanLines(ctx, v, view, 'bridge', curve);
  drawSpanLines(ctx, v, view, 'tunnel', curve);
  assert.deepEqual(curves, edges);
});

test('only portals at tunnel ends are visible, and crossings use the saved components', () => {
  const portal = 'tunnel_a_startportal_lft.mdl', lamp = 'tunnel_a_add_lamp_lft.mdl', gate = 'barrier_small.mdl';
  const tunnel = { id: 'tunnel_a.tunnel', group: 'tunnel', projectedModels: [portal, lamp] };
  const crossing = { id: 'era_b_ru.rcr', group: 'crossing', projectedModels: [gate], planKind: 'schematicSymbol' };
  const edges = [
    [1, 0, 0, 80, 0, 80, 0, 80, 0, 0, '', tunnel.id, 1, 2],
    [1, 80, 0, 160, 0, 80, 0, 80, 0, 0, '', tunnel.id, 2, 3],
  ];
  const map = {
    fac: [], edges, crossings: [[crossing.id, 70, 60]], models: [portal, lamp, gate],
    instances: [
      [0, 0, 2, 1, 0, 0, 1], [0, 80, 2, 1, 0, 0, 1], [1, 0, 1, 1, 0, 0, 1], [2, 70, 60, 0, 1, -1, 0],
    ],
  };
  const components = Object.fromEntries(map.models.map(id => [id, { group: id === gate ? 'crossing' : 'tunnel', bounds: [-1, -1, 1, 1] }]));
  const infra = indexInfrastructure(map, { infrastructure: { [tunnel.id]: tunnel, [crossing.id]: crossing }, routes: {}, components });
  const parts = infra.parts.flatMap(tile => tile.items);
  assert.deepEqual(parts.map(part => part.model), [portal, gate]);
  assert.deepEqual(parts[1].matrix, [0, 1, -1, 0, 70, 60]);
  const v = { art: { infra }, z: .9, isEnabled: () => true };
  assert.equal(infrastructureVisible(v, parts[1].owner), true);
  assert.equal(infrastructureVisible({ ...v, isEnabled: k => k !== 'road' }, parts[1].owner), false);
  // Crossings have no fixed diagram in the map's symbol pass.
  const view = [-100, -100, 200, 100];
  drawBuoys({}, v, view);
  drawBuoys({}, { ...v, z: .2 }, view);
  assert.equal(infra.shapes.size, 0);
});

test('warehouse modules follow the saved slot and axes; only placed projected components are used', () => {
  const data = {
    fac: [{ path: warehouse.id, x: 100, y: 100, axes: [0,1,-1,0], slots: [[632502500,goods],[642502500,liquid]] }],
    models: [model], instances: [[0,44,100,0,1,-1,0,3]], edges: [],
  };
  const catalog = { infrastructure: assets, components: { [model]: { group: 'warehouse', bounds: [-10,-10,10,10] } } };
  const result = indexInfrastructure(data, catalog);
  assert.deepEqual(result.warehouses.get(data.fac[0]), { x: 60, y: 100, hasPlan: true });
  assert.deepEqual(result.lots.map(s=>[s.asset.id,s.x,s.y]), [[goods,76,100],[liquid,44,100]]);
  assert.deepEqual(result.parts[0].items[0].matrix, [0,1,-1,0,44,100]);
  assert.equal(result.parts[0].items[0].owner.asset.id, liquid);
  assert.ok(result.markers.every(spot => !infrastructureVisible({ z: .4, isEnabled: () => true }, spot)));
  drawBuoys({}, { art: { infra: result }, z: .4, isEnabled: () => true }, [0, 0, 200, 200]);
  data.fac[0].plots = [[0, 65, 90, 85, 90, 85, 110, 65, 110]];
  assert.deepEqual(indexInfrastructure(data, catalog).lots.map(s => s.asset.id), [liquid]);
  data.fac[0].slots.pop();
  const noModels = indexInfrastructure(data, catalog);
  assert.equal(noModels.parts.length, 0);
  assert.deepEqual(noModels.warehouses.get(data.fac[0]), { x: 76, y: 100, hasPlan: false });
  assert.ok(noModels.markers.every(spot => !infrastructureVisible({ z: 2, isEnabled: () => true }, spot)));
  data.fac[0].slots.length = 0;
  const legacy = indexInfrastructure(data, catalog);
  assert.deepEqual(legacy.warehouses.get(data.fac[0]), { x: 100, y: 100, hasPlan: false });
});

test('menu eligibility uses each resource family’s dates and never dates buoy generations', () => {
  const item = (id, group, yearFrom, yearTo, extra={}) => ({ id, group, yearFrom, yearTo, carriers: [], ...extra });
  const assets = [
    item('whA','warehouse',1900,1940,{ initialModule: goods, era:'A' }), item('whB','warehouse',1940,1980,{ initialModule: goods, era:'B' }),
    item('whC','warehouse',1980,0,{ initialModule: goods, era:'C' }),item('crossA','crossing',1850,1925,{region:'ru',era:'A'}),
    item('crossB','crossing',1925,1975,{region:'ru',era:'B'}),item('bridge','bridge',1940,0,{carriers:['RAIL']}),
    item('hidden','tunnel',-1,-1,{hidden:true}),item('buoy','buoy',1800,1800,{era:'C'}),
  ];
  const ids = filters => menuAssets(assets, filters).map(a=>a.id);
  assert.deepEqual(ids({group:'warehouse',year:1940}), ['whB']);
  assert.deepEqual(ids({group:'warehouse',year:1980}), ['whC']);
  assert.deepEqual(ids({group:'crossing',year:1925,region:'ru'}), ['crossB']);
  assert.deepEqual(ids({group:'crossing',year:1975,region:'ru'}), []);
  assert.deepEqual(ids({group:'bridge',year:1950,carrier:'ROAD'}), []);
  assert.deepEqual(ids({group:'tunnel'}), []);
  assert.deepEqual(ids({group:'buoy',era:'C',year:2020}), ['buoy']);
});

test('menuAssets handles nullable catalog dates, eras and regions across warehouses, tunnels and buoys', () => {
  const catalog = JSON.parse(readFileSync(new URL('../public/assets/catalog.json', import.meta.url), 'utf8'));
  const infra = catalog.infrastructure;
  assert.equal(infra['warehouses/warehouse.con'].yearFrom, null);
  assert.equal(infra['warehouses/warehouse.con'].yearTo, null);
  assert.equal(infra['infrastructure/tunnel/tunnel_a.tunnel'].yearFrom, null);
  assert.equal(infra['infrastructure/tunnel/tunnel_a.tunnel'].yearTo, null);
  assert.equal(infra['assets/waterway/buoys/era_a_buoy.mdl'].region, null);

  const ids = filters => menuAssets(infra, filters).map(a => a.id);
  // Warehouses without initialModule (including warehouse.con with null dates) stay out of the menu;
  // region-agnostic warehouses (region: null) remain selectable when a region filter is set.
  const wh1950 = ids({ group: 'warehouse', year: 1950, region: 'eu' });
  assert.ok(!wh1950.includes('warehouses/warehouse.con'));
  assert.ok(wh1950.includes('warehouses/warehouse_era_b_goods.metacon'));
  assert.ok(!wh1950.includes('warehouses/warehouse_era_a_goods.metacon'));

  // Tunnels with null yearFrom/yearTo stay open-ended across years; null yearTo stays open-ended after yearFrom.
  assert.deepEqual(ids({ group: 'tunnel', year: 1850, carrier: 'RAIL' }), ['infrastructure/tunnel/tunnel_a.tunnel']);
  assert.deepEqual(ids({ group: 'tunnel', year: 1850, carrier: 'ROAD' }), []);
  assert.deepEqual(ids({ group: 'tunnel', year: 1950, carrier: 'ROAD' }), ['infrastructure/tunnel/tunnel_a_car.tunnel']);
  assert.deepEqual(ids({ group: 'tunnel', year: 2020, carrier: 'RAIL' }).sort(), [
    'infrastructure/tunnel/tunnel_a.tunnel',
    'infrastructure/tunnel/tunnel_b.tunnel',
  ]);

  // Buoys ignore year filtering and accept region filters while region is null.
  assert.equal(ids({ group: 'buoy', year: 2025, region: 'us', era: 'C' }).length, 4);
  assert.deepEqual(ids({ group: 'buoy', year: 2025, era: 'A' }), ['assets/waterway/buoys/era_a_buoy.mdl']);

  // Crossings with null yearTo remain available past 1975 and respect non-null regions.
  assert.deepEqual(ids({ group: 'crossing', year: 2025, region: 'eu' }), ['infrastructure/railroad_crossing/era_c_eu/era_c_eu.rcr']);
});

test('trackside art follows placed parts, layer switches and visible tiles at close zoom', () => {
  const model = 'assets/stations/air/signs/sign_a_right.mdl';
  const catalog = JSON.parse(readFileSync(new URL('../public/assets/catalog.json', import.meta.url)));
  const map = { fac: [], edges: [], models: [model, 'custom::/' + model], instances: [
    [0, 1200, 300, 0, 1, -1, 0, 50], [1, 1200, 300, 0, 1, -1, 0, 50],
  ] };
  const infra = indexInfrastructure(map, catalog);
  assert.equal(infra.markers.length, 0);
  assert.equal(infra.parts[0].items.length, 1);
  const view = [1225, 299, 1227, 301]; // rotated sign, 26 m from the saved origin
  const shape = {}, transforms = [];
  infra.shapes.set(catalog.components[model].svg, shape);
  const ctx = { save() {}, restore() {}, transform(...m) { transforms.push(m); } };
  const v = { art: { infra }, isEnabled: () => true, z: .05 };
  const draw = (bounds = view) => drawInfraParts(ctx, v, bounds, false, (_, s) => assert.equal(s, shape));
  draw();
  v.z = 2;
  draw([0, 0, 100, 100]);
  v.isEnabled = k => k !== 'fac';
  draw();
  assert.deepEqual(transforms, []);
  v.isEnabled = k => k === 'fac';
  draw();
  assert.deepEqual(transforms, [[0, 1, -1, 0, 1200, 300]]);
  assert.equal(indexInfrastructure({ fac: [], edges: [] }, catalog).parts.length, 0);
});

test('rail signals, traffic lights and airport signs follow only their own layer', () => {
  const catalog = JSON.parse(readFileSync(new URL('../public/assets/catalog.json', import.meta.url)));
  const models = [
    'infrastructure/signal/signal_path_a.mdl',
    'infrastructure/traffic_light/traffic_light_c/pole.mdl',
    'assets/stations/air/signs/sign_a_right.mdl',
    'assets/waterway/buoys/era_a_buoy.mdl',
  ];
  const layers = ['rail', 'road', 'fac', 'infra'];
  const instances = models.map((_, i) => [i, 0, 0, 1, 0, 0, 1, i]);
  const infra = indexInfrastructure({ fac: [], edges: [], models, instances }, catalog);
  for (const model of models) infra.shapes.set(catalog.components[model].svg, model);
  const ctx = { save() {}, restore() {}, transform() {} };
  for (let mask = 0; mask < 16; mask++) {
    const enabled = new Set(layers.filter((_, i) => mask & (1 << i)));
    const v = { art: { infra }, isEnabled: layer => enabled.has(layer), z: 2 };
    const drawn = [];
    drawInfraParts(ctx, v, [-50, -50, 50, 50], false, (_, model) => drawn.push(model));
    assert.deepEqual(drawn, models.filter((_, i) => enabled.has(layers[i])), [...enabled].join(','));
  }
});
