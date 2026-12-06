import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildPlaceDirectory, stationModeOf } from '../dist/node/viewer/place-directory.js';
import { computeCircleUnionLoops } from '../dist/node/viewer/circle-union.js';
import { decodeMap, encodeMap, checkRoadsideStops, PayloadError } from '../dist/node/shared/mapdata.js';
import { payloadErrorText } from '../dist/node/i18n/payload.js';
import { readStations } from '../dist/node/parser/routing/stations.js';
import { validateMapMetadata } from '../server/validate-map-metadata.js';

function rectRing(x0, y0, x1, y1, kind = 0) {
  return [kind, x0, y0, x1, y0, x1, y1, x0, y1];
}

test('stationModeOf maps station resource paths to rail, road, water, or air', () => {
  assert.equal(stationModeOf('stations/rail/modular_station/modular_station.con'), 'rail');
  assert.equal(stationModeOf('base::/stations/water/harbor_modular.con'), 'water');
  assert.equal(stationModeOf('stations/air/airport.con'), 'air');
  assert.equal(stationModeOf('stations/street/small_stops/small_new.con'), 'road');
});

test('buildPlaceDirectory attributes stations to served city, served industry, or standalone hub', () => {
  const points = [
    { x: 0, y: 0, name: '白山', city: true, buildings: 340 },
    { x: 5000, y: 0, name: '海城', city: true, buildings: 180 },
    { x: 9000, y: 0, name: '延吉', city: true, buildings: 420 }, // larger, but no stations
    { x: 2000, y: 0, name: '朔州煤矿', industry: 'coal_mine', typeName: '煤矿' },
    { x: 2000, y: 3000, name: '松原农场', industry: 'farm', typeName: '农场' },
    // City stations near 白山
    { x: 250, y: 100, name: '白山中央站', station: true, path: 'stations/rail/modular_station/modular_station.con' },
    { x: 300, y: -50, name: '白山公交站', station: true, path: 'stations/street/modular_street_station/modular_terminal.con' },
    { x: 600, y: 200, name: '白山机场', station: true, path: 'stations/air/airport.con' },
    // Industry station near 朔州煤矿 (far from cities)
    { x: 2220, y: 80, name: '煤矿装车点', station: true, path: 'stations/street/modular_street_station/modular_terminal.con' },
    // Standalone station far from both cities and industries
    { x: 3500, y: 4000, name: '青岭编组站', station: true, path: 'stations/rail/modular_station/modular_station.con' },
    // Others
    { x: 5200, y: 120, name: '海城灯塔', landmark: { id: 'lighthouse' } },
    { x: 100, y: 300, name: '白山机务段', path: 'depots/rail/depot.con' },
  ];

  const lineCounts = { '白山中央站': 5, '白山公交站': 3, '煤矿装车点': 2, '青岭编组站': 4 };
  const dir = buildPlaceDirectory(points, { lineCount: p => lineCounts[p.name] || 0 });

  // Connected cities sort first, then unconnected cities by buildings desc.
  assert.deepEqual(dir.cities.map(c => c.point.name), ['白山', '延吉', '海城']);
  assert.deepEqual(dir.cities[0].stations.map(s => [s.point.name, s.mode, s.lines]), [
    ['白山中央站', 'rail', 5],
    ['白山机场', 'air', 0],
    ['白山公交站', 'road', 3],
  ]);
  assert.equal(dir.cities[1].stations.length, 0);

  // Served industries sort before unserved industries.
  assert.deepEqual(dir.industries.map(i => i.point.name), ['朔州煤矿', '松原农场']);
  assert.deepEqual(dir.industries[0].directStations.map(l => l.station.point.name), ['煤矿装车点']);
  assert.deepEqual(dir.industries[0].transferStations, []);
  assert.deepEqual(dir.industries[0].stations.map(s => s.point.name), ['煤矿装车点']);
  assert.equal(dir.industries[1].stations.length, 0);

  // Standalone hub and others.
  assert.deepEqual(dir.standaloneStations.map(s => s.point.name), ['青岭编组站']);
  assert.deepEqual(dir.others.map(o => [o.point.name, o.kind]), [
    ['海城灯塔', 'landmark'],
    ['白山机务段', 'depot'],
  ]);
});

test('buildPlaceDirectory uses townBlocks for large-city edge stations and outlying ports/airports', () => {
  const points = [
    { x: 0, y: 0, name: '海拉尔', city: true, buildings: 680 },
    { x: 5000, y: 0, name: '朔州', city: true, buildings: 410 },
    // 1150m from 海拉尔 center (> 900m fallback), but only 150m from urban block edge
    { x: 1150, y: 0, name: '海拉尔 车站上部', station: true, path: 'stations/street/modular_street_station/modular_terminal.con' },
    // Outlying port 800m from urban block edge with city name prefix
    { x: 1800, y: 0, name: '海拉尔 港口南', station: true, path: 'stations/water/harbor_modular.con' },
    // Outlying airport 950m from 朔州 urban block edge
    { x: 6450, y: 0, name: '朔州 机场', station: true, path: 'stations/air/airport.con' },
    // Far-away standalone rail station (2000m from any urban block, no city prefix)
    { x: 3000, y: 2500, name: '远郊编组站', station: true, path: 'stations/rail/modular_station/modular_station.con' },
  ];
  const townBlocks = [
    [1000, 0, 20, 0, 0, 20],
    [5500, 0, 20, 0, 0, 20],
  ];

  const dir = buildPlaceDirectory(points, { townBlocks });
  const hailar = dir.cities.find(c => c.point.name === '海拉尔');
  const shuozhou = dir.cities.find(c => c.point.name === '朔州');
  assert.deepEqual(hailar.stations.map(s => s.point.name), ['海拉尔 港口南', '海拉尔 车站上部']);
  assert.deepEqual(shuozhou.stations.map(s => s.point.name), ['朔州 机场']);
  assert.deepEqual(dir.standaloneStations.map(s => s.point.name), ['远郊编组站']);
});

test('buildPlaceDirectory links industry direct, shuttle, and shared-warehouse transfer stations without long-haul leakage', () => {
  // Mirrors the real 河源 水泥厂 topology:
  // Cement plant <-> road station (direct) --shuttle--> branch road station <-> warehouse <-> rail station --long-haul--> distant terminal
  const points = [
    { x: 0, y: 0, name: '河源 水泥厂', industry: 'cement_plant', typeName: '水泥厂', plots: [rectRing(-80, -80, 80, 80)] },
    { x: 0, y: 230, name: '河源 车站西', station: true, path: 'stations/street/modular_street_station/modular_terminal.con', catchment: [[0, 230, 175]] },
    { x: 0, y: 400, name: '河源 车站分支', station: true, path: 'stations/street/modular_street_station/modular_terminal.con', catchment: [[0, 400, 175]] },
    { x: 20, y: 580, name: '河源仓库', path: 'warehouses/warehouse_modular.con', plots: [rectRing(-40, 540, 80, 620)] },
    { x: 20, y: 760, name: '河源 水泥厂', station: true, path: 'stations/rail/modular_station/modular_station.con', catchment: [[20, 760, 175]] },
    { x: 3500, y: 760, name: '远端卸载站', station: true, path: 'stations/rail/modular_station/modular_station.con', catchment: [[3500, 760, 175]] },
  ];
  const routes = {
    lines: [
      {
        id: 1,
        name: '水泥厂短驳线',
        mode: 'truck',
        stops: [
          { id: 101, name: '河源 车站西', x: 0, y: 235 },
          { id: 102, name: '河源 车站分支', x: 0, y: 405 },
        ],
      },
      {
        id: 2,
        name: '干线货运铁路',
        mode: 'rail',
        stops: [
          { id: 201, name: '河源 水泥厂', x: 20, y: 760 },
          { id: 202, name: '远端卸载站', x: 3500, y: 760 },
        ],
      },
    ],
  };

  const dir = buildPlaceDirectory(points, { routes });
  assert.equal(dir.industries.length, 1);
  const cement = dir.industries[0];
  assert.deepEqual(cement.directStations.map(l => l.station.point.name), ['河源 车站西']);
  assert.deepEqual(
    cement.transferStations.map(l => [l.station.point.name, l.station.mode, l.viaWarehouseName, !!l.viaShuttle]),
    [
      ['河源 水泥厂', 'rail', '河源仓库', true],
      ['河源 车站分支', 'road', '河源仓库', true],
    ],
  );
  // Long-haul rail destination must NOT leak into cement plant transfer stations.
  assert.deepEqual(dir.standaloneStations.map(s => s.point.name), ['远端卸载站']);
  // Warehouse records its two adjacent stations.
  assert.equal(dir.warehouses.length, 1);
  assert.deepEqual(dir.warehouses[0].stations.map(s => s.point.name), ['河源 水泥厂', '河源 车站分支']);
});

test('buildPlaceDirectory supports dual-role stations (city + industry/warehouse) and keeps duplicate station names separate', () => {
  const points = [
    { x: 0, y: 0, name: '郑州', city: true, buildings: 520 },
    { x: 800, y: 0, name: '郑州 牲畜养殖场', industry: 'livestock_farm', typeName: '牲畜养殖场', plots: [rectRing(740, -60, 860, 60)] },
    { x: 560, y: 0, name: '郑州仓库', path: 'warehouses/warehouse_modular.con', plots: [rectRing(520, -40, 600, 40)] },
    // Port sits inside 郑州 urban edge AND touches 郑州仓库 -> belongs to both 郑州 city AND 牲畜养殖场 (via warehouse)
    { x: 400, y: 0, name: '郑州 港口', station: true, path: 'stations/water/harbor_modular.con', catchment: [[400, 0, 200]] },
    // Road station touches both industry plot and warehouse
    { x: 680, y: 0, name: '郑州 车站东', station: true, path: 'stations/street/modular_street_station/modular_terminal.con', catchment: [[680, 0, 175]] },
    // Two distinct stations that happen to share the same name far apart must NOT be merged
    { x: 4000, y: 4000, name: '郑州 港口', station: true, path: 'stations/water/harbor_modular.con', catchment: [[4000, 4000, 200]] },
  ];
  const townBlocks = [
    [350, 0, 20, 0, 0, 20],
  ];

  const dir = buildPlaceDirectory(points, { townBlocks });
  const zhengzhou = dir.cities[0];
  const farm = dir.industries[0];

  // 郑州 港口 appears under 郑州 city (only the near one, NOT the duplicate at 4000,4000).
  assert.deepEqual(zhengzhou.stations.map(s => [s.point.name, s.point.x]), [['郑州 港口', 400]]);
  // Farm has direct station 郑州 车站东 and transfer station 郑州 港口 via 郑州仓库.
  assert.deepEqual(farm.directStations.map(l => l.station.point.name), ['郑州 车站东']);
  assert.deepEqual(farm.transferStations.map(l => [l.station.point.name, l.viaWarehouseName]), [['郑州 港口', '郑州仓库']]);
  // The distant duplicate stays standalone.
  assert.deepEqual(dir.standaloneStations.map(s => [s.point.name, s.point.x]), [['郑州 港口', 4000]]);
});

test('buildPlaceDirectory honors saved station catchment circles and mapdata round-trips stationCatchments', async () => {
  const points = [
    { x: 0, y: 0, name: '南山铁矿', industry: 'iron_mine', typeName: '铁矿', plots: [rectRing(-40, -40, 40, 40)] },
    // Center is 290m away (> 220m plot fallback), but one of its saved catchment circles sits at (140, 0) with radius 150m -> reaches plot!
    {
      x: 290,
      y: 0,
      name: '南山长站台',
      station: true,
      path: 'stations/rail/modular_station/modular_station.con',
      catchment: [[290, 0, 150], [140, 0, 150]],
    },
    // Center is 210m away (<= 220m plot fallback), but its saved catchment radius is tiny (60m) -> does NOT reach plot!
    {
      x: -210,
      y: 0,
      name: '南山小站',
      station: true,
      path: 'stations/street/modular_street_station/modular_terminal.con',
      catchment: [[-210, 0, 60]],
    },
  ];
  const dir = buildPlaceDirectory(points);
  assert.deepEqual(dir.industries[0].directStations.map(l => l.station.point.name), ['南山长站台']);
  assert.deepEqual(dir.standaloneStations.map(s => s.point.name), ['南山小站']);

  // Verify encodeMap/decodeMap round-trip of stationCatchments.
  const map = {
    version: 604,
    date: '1970-01-01',
    terrain: { w: 4, h: 4, left: 0, top: 32, pixels: new Uint8Array(16).fill(10) },
    edges: [],
    cities: [],
    fac: [
      {
        path: 'stations/rail/modular_station/modular_station.con',
        x: 290,
        y: 0,
        axes: [1, 0, 0, 1],
        slots: [],
        name: '南山长站台',
        catchment: [[290.14, -0.06, 150], [140, 0, 175.25]],
      },
    ],
    models: [],
    instances: [],
    warnings: [],
  };
  const encoded = await encodeMap(map);
  const decoded = await decodeMap(encoded);
  assert.deepEqual(decoded.fac[0].catchment, [[290.1, -0.1, 150], [140, 0, 175.3]]);
  await assert.rejects(
    () => decodeMap(encoded.slice(0, 10)),
    PayloadError,
  );
});

test('Huizhou 4-way warehouse regression: exchange stays disconnected, transfer reaches only warehouse 298986, and legacy maps mark nearby separately', () => {
  // Exact geometry from the Huizhou engine check (huizhou-both.engine.txt):
  // - Two identically named warehouses: 惠州仓库 (298986, near 车站转移) and 惠州仓库 (326024, further east)
  // - 惠州 车站转移 (278836): ~52m from 298986 plot edge -> reaches 298986, NOT 326024
  // - 惠州 车站交换 (384266): catchment center (692, 7481) r=175m, ~193m from 298986 plot edge (anchor ~178m) -> reaches NEITHER
  // - Both stations sit on the same truck line 「惠州 - 水泥」; connection must NOT propagate across the line or duplicate name.
  const wh298986Plot = rectRing(875, 7312, 935, 7360);
  const wh326024Plot = rectRing(1165, 7460, 1225, 7516);
  const routes = {
    lines: [
      {
        id: 77,
        name: '惠州 - 水泥',
        mode: 'truck',
        stops: [
          { id: 397440, name: '惠州 车站交换', x: 706, y: 7476 },
          { id: 283516, name: '惠州 车站转移', x: 870, y: 7260 },
        ],
      },
    ],
  };

  // Case 1: Save with real Station catchment circles (must NOT inflate plot edge by +35m).
  const withCatchment = buildPlaceDirectory([
    { x: 904, y: 7333, name: '惠州仓库', entityId: 298985, path: 'warehouses/warehouse.con', plots: [wh298986Plot] },
    { x: 1194, y: 7488, name: '惠州仓库', entityId: 326169, path: 'warehouses/warehouse.con', plots: [wh326024Plot] },
    {
      x: 706,
      y: 7476,
      name: '惠州 车站交换',
      entityId: 384266,
      station: true,
      path: 'stations/street/modular_street_station/modular_terminal.con',
      catchment: [[692, 7481, 175]],
    },
    {
      x: 870,
      y: 7260,
      name: '惠州 车站转移',
      entityId: 278836,
      station: true,
      path: 'stations/street/modular_street_station/modular_terminal.con',
      catchment: [[870, 7260, 175]],
    },
  ], { routes });

  const wh1 = withCatchment.warehouses.find(w => w.point.entityId === 298985);
  const wh2 = withCatchment.warehouses.find(w => w.point.entityId === 326169);
  const exchange = withCatchment.standaloneStations.find(s => s.point.entityId === 384266);
  const transfer = withCatchment.standaloneStations.find(s => s.point.entityId === 278836);

  assert.deepEqual(exchange.warehouseIndices, []);
  assert.deepEqual(exchange.nearbyWarehouseIndices, []);
  assert.deepEqual(transfer.warehouseIndices, [wh1.index]);
  assert.deepEqual(transfer.nearbyWarehouseIndices, []);
  assert.deepEqual(wh1.directStations.map(s => s.point.entityId), [278836]);
  assert.deepEqual(wh1.nearbyStations, []);
  assert.deepEqual(wh2.directStations, []);
  assert.deepEqual(wh2.nearbyStations, []);

  // Case 2: Legacy published map without saved catchment circles.
  const legacy = buildPlaceDirectory([
    { x: 904, y: 7333, name: '惠州仓库', entityId: 298985, path: 'warehouses/warehouse.con', plots: [wh298986Plot] },
    { x: 1194, y: 7488, name: '惠州仓库', entityId: 326169, path: 'warehouses/warehouse.con', plots: [wh326024Plot] },
    {
      x: 706,
      y: 7476,
      name: '惠州 车站交换',
      entityId: 384266,
      station: true,
      path: 'stations/street/modular_street_station/modular_terminal.con',
    },
    {
      x: 870,
      y: 7260,
      name: '惠州 车站转移',
      entityId: 278836,
      station: true,
      path: 'stations/street/modular_street_station/modular_terminal.con',
    },
  ], { routes });

  const lWh1 = legacy.warehouses.find(w => w.point.entityId === 298985);
  const lWh2 = legacy.warehouses.find(w => w.point.entityId === 326169);
  const lExchange = legacy.standaloneStations.find(s => s.point.entityId === 384266);
  const lTransfer = legacy.standaloneStations.find(s => s.point.entityId === 278836);

  // Neither station gets an authoritative catchment link on a legacy map.
  assert.deepEqual(lExchange.warehouseIndices, []);
  assert.deepEqual(lExchange.nearbyWarehouseIndices, []);
  assert.deepEqual(lTransfer.warehouseIndices, []);
  assert.deepEqual(lTransfer.nearbyWarehouseIndices, [lWh1.index]);
  assert.deepEqual(lWh1.directStations, []);
  assert.deepEqual(lWh1.nearbyStations.map(s => s.point.entityId), [278836]);
  assert.deepEqual(lWh2.stations, []);
});

test('computeCircleUnionLoops merges Huizhou 10 overlapping circles into one closed outer contour and keeps disjoint islands separate', () => {
  // Exact 10 catchment circles from Huizhou rail station (112637) in 1111_industry_4.sav:
  const huizhouCircles = [
    [960, 7278.6, 50],
    [959.3, 7288.6, 50],
    [958.3, 7303.5, 150],
    [957.3, 7318.5, 50],
    [956.6, 7328.5, 50],
    [1047.5, 7390, 175],
    [962.5, 7243.7, 150],
    [1053.1, 7310.2, 175],
    [1051.7, 7330.1, 60],
    [1054.5, 7290.2, 60],
  ];
  const loops = computeCircleUnionLoops(huizhouCircles);
  assert.equal(loops.length, 1, 'Huizhou 10 overlapping circles should merge into 1 outer contour');
  const outer = loops[0];
  assert.ok(outer.length >= 4, `expected >= 4 outer arcs, got ${outer.length}`);
  // None of the 50m/60m inner circles should survive into the outer boundary.
  assert.ok(outer.every(arc => arc.r >= 150), 'inner 50m/60m circles must be pruned');
  // Verify the loop is geometrically closed head-to-tail.
  for (let i = 0; i < outer.length; i++) {
    const a = outer[i];
    const b = outer[(i + 1) % outer.length];
    const ax = a.cx + a.r * Math.cos(a.end);
    const ay = a.cy + a.r * Math.sin(a.end);
    const bx = b.cx + b.r * Math.cos(b.start);
    const by = b.cy + b.r * Math.sin(b.start);
    assert.ok(Math.hypot(ax - bx, ay - by) < 0.05, `arc ${i} does not join cleanly to arc ${(i + 1) % outer.length}`);
  }

  // Disjoint islands remain separate full circles; contained circles are pruned.
  const islands = computeCircleUnionLoops([
    [0, 0, 100],
    [10, 5, 40], // fully inside first
    [500, 0, 80], // disjoint island
    [500, 0, 80], // exact duplicate
  ]);
  assert.equal(islands.length, 2);
  assert.equal(islands[0].length, 1);
  assert.equal(islands[0][0].full, true);
  assert.equal(islands[1].length, 1);
  assert.equal(islands[1][0].full, true);
});

test('roadside stops are peer stations in place-directory calculation and round-trip in mapdata without altering facility count', async () => {
  const points = [
    { x: 0, y: 0, name: '白山', city: true, buildings: 300 },
    { x: 2000, y: 0, name: '海拉尔 渔场', industry: 'fishery', typeName: '渔场', plots: [rectRing(1960, -40, 2040, 40)] },
    // Roadside bus stop in city (mode = 'stop', peer of rail/road stations)
    {
      x: 120,
      y: 40,
      name: '红旗路',
      entityId: 50001,
      station: true,
      roadsideStop: true,
      path: 'stations/street/roadside_stop.con',
      catchment: [[120, 40, 160]],
    },
    // Roadside stop directly serving an industry via its 160 m catchment circle
    {
      x: 1860,
      y: 0,
      name: '渔场路边站',
      entityId: 50002,
      station: true,
      roadsideStop: true,
      path: 'stations/street/roadside_stop.con',
      catchment: [[1860, 0, 160]],
    },
  ];
  const dir = buildPlaceDirectory(points);
  assert.deepEqual(dir.cities[0].stations.map(s => [s.point.name, s.mode]), [['红旗路', 'stop']]);
  assert.deepEqual(dir.industries[0].directStations.map(l => [l.station.point.name, l.station.mode, l.evidence]), [
    ['渔场路边站', 'stop', 'catchment'],
  ]);

  // Verify encodeMap/decodeMap round-trip of roadsideStops.
  const map = {
    version: 604,
    date: '1970-01-01',
    terrain: { w: 4, h: 4, left: 0, top: 32, pixels: new Uint8Array(16).fill(10) },
    edges: [],
    cities: [],
    fac: [],
    roadsideStops: [
      { id: 50001, name: '红旗路', x: 120.24, y: 40.06, catchment: [[120.24, 40.06, 160], [120, 40, 0.04], [120, 40, 6000]] },
    ],
    models: [],
    instances: [],
    warnings: [],
  };
  const encoded = await encodeMap(map);
  const decoded = await decodeMap(encoded);
  assert.equal(decoded.fac.length, 0);
  assert.deepEqual(decoded.roadsideStops, [
    { id: 50001, name: '红旗路', x: 120.2, y: 40.1, catchment: [[120.2, 40.1, 160]] },
  ]);

  // Legacy maps without catchment circles do NOT propagate guessed warehouse transfers,
  // while real shuttle routes still propagate.
  const legacyNoGuess = buildPlaceDirectory([
    { x: 0, y: 0, name: '旧图水泥厂', industry: 'cement_plant', typeName: '水泥厂', plots: [rectRing(-40, -40, 40, 40)] },
    { x: 0, y: 150, name: '旧图装车站', station: true, path: 'stations/street/modular_street_station/modular_terminal.con' },
    { x: 0, y: 310, name: '旧图短驳站', station: true, path: 'stations/street/modular_street_station/modular_terminal.con' },
    { x: 0, y: 450, name: '旧图仓库', path: 'warehouses/warehouse.con', plots: [rectRing(-40, 420, 40, 480)] },
    { x: 0, y: 600, name: '旧图铁路站', station: true, path: 'stations/rail/modular_station/modular_station.con' },
  ], {
    routes: {
      lines: [{
        id: 88,
        name: '真实短驳线',
        stops: [
          { id: 801, name: '旧图装车站', x: 0, y: 150 },
          { id: 802, name: '旧图短驳站', x: 0, y: 310 },
        ],
      }],
    },
  });
  // Only the real shuttle neighbor propagates; the rail station beyond the guessed warehouse does NOT.
  assert.deepEqual(legacyNoGuess.industries[0].transferStations.map(l => [l.station.point.name, !!l.viaShuttle]), [
    ['旧图短驳站', true],
  ]);

  // Unnamed warehouse transfer falls back to localized typeName rather than empty string.
  const unnamedWhDir = buildPlaceDirectory([
    { x: 0, y: 0, name: 'Iron Mine', industry: 'iron_mine', typeName: 'Iron Mine', plots: [rectRing(-40, -40, 40, 40)] },
    { x: 0, y: 120, name: 'Mine Truck Stop', station: true, path: 'stations/street/modular_street_station/modular_terminal.con', catchment: [[0, 120, 150]] },
    { x: 0, y: 240, name: '', typeName: 'Warehouse', path: 'warehouses/warehouse.con', plots: [rectRing(-40, 210, 40, 270)] },
    { x: 0, y: 360, name: 'Mine Rail Yard', station: true, path: 'stations/rail/modular_station/modular_station.con', catchment: [[0, 360, 150]] },
  ], { locale: 'en' });
  assert.equal(unnamedWhDir.industries[0].transferStations[0]?.viaWarehouseName, 'Warehouse');

  // New payload validation errors have English translations.
  for (const zh of ['车站覆盖范围数据损坏', '路边站牌数据损坏', '路边站牌覆盖范围数据损坏', '地图模型数据损坏']) {
    const en = payloadErrorText(zh, true);
    assert.notEqual(en, zh, `missing English translation for ${zh}`);
    assert.doesNotMatch(en, /[\u4e00-\u9fff]/);
  }
});

test('saved catchment circles enforce exact radius for inside, boundary, and outside (with and without plots)', () => {
  // Without plots: center distance <= r is catchment, r < dist <= r + 35 is nearby, > r + 35 is excluded.
  const noPlotsDir = buildPlaceDirectory([
    { x: 0, y: 0, name: 'NoPlot Quarry', industry: 'quarry', typeName: 'Quarry' },
    { x: 90, y: 0, name: 'Inside 90m', station: true, path: 'stations/street/modular_street_station/modular_terminal.con', catchment: [[90, 0, 100]] },
    { x: 0, y: 100, name: 'Boundary 100m', station: true, path: 'stations/street/modular_street_station/modular_terminal.con', catchment: [[0, 100, 100]] },
    { x: -130, y: 0, name: 'Outer 130m', station: true, path: 'stations/street/modular_street_station/modular_terminal.con', catchment: [[-130, 0, 100]] },
    { x: 0, y: -136, name: 'Far 136m', station: true, path: 'stations/street/modular_street_station/modular_terminal.con', catchment: [[0, -136, 100]] },
  ], { locale: 'en' });
  const noPlotLinks = noPlotsDir.industries[0].directStations
    .map(l => [l.station.point.name, l.evidence])
    .sort((a, b) => a[0].localeCompare(b[0]));
  assert.deepEqual(noPlotLinks, [
    ['Boundary 100m', 'catchment'],
    ['Inside 90m', 'catchment'],
    ['Outer 130m', 'nearby'],
  ]);

  // With plots ([-40, -40]..[40, 40]): exact plot-edge intersection only (no 35m slack).
  const withPlotsDir = buildPlaceDirectory([
    { x: 0, y: 0, name: 'Plot Quarry', industry: 'quarry', typeName: 'Quarry', plots: [rectRing(-40, -40, 40, 40)] },
    { x: 130, y: 0, name: 'Plot Inside 90m', station: true, path: 'stations/street/modular_street_station/modular_terminal.con', catchment: [[130, 0, 100]] },
    { x: 0, y: 140, name: 'Plot Boundary 100m', station: true, path: 'stations/street/modular_street_station/modular_terminal.con', catchment: [[0, 140, 100]] },
    { x: -141, y: 0, name: 'Plot Outside 101m', station: true, path: 'stations/street/modular_street_station/modular_terminal.con', catchment: [[-141, 0, 100]] },
  ], { locale: 'en' });
  const withPlotLinks = withPlotsDir.industries[0].directStations
    .map(l => [l.station.point.name, l.evidence])
    .sort((a, b) => a[0].localeCompare(b[0]));
  assert.deepEqual(withPlotLinks, [
    ['Plot Boundary 100m', 'catchment'],
    ['Plot Inside 90m', 'catchment'],
  ]);
});

test('acceptsCargo gates direct/transfer cargo links for passenger-only stations while preserving unload-only, mixed, and legacy unknown stations', async () => {
  const dir = buildPlaceDirectory([
    { x: 0, y: 0, name: 'Harbor City', city: true, buildings: 120 },
    { x: 180, y: 0, name: 'Urban Factory', industry: 'goods_factory', typeName: 'Goods Factory', plots: [rectRing(150, -30, 210, 30)] },
    { x: 260, y: 0, name: 'City Warehouse', path: 'warehouses/warehouse.con', plots: [rectRing(240, -25, 280, 25)] },
    // Pure passenger station right next to warehouse (42m) & factory (100m), connected by bus route to cargo station:
    { x: 220, y: 30, name: 'Passenger Bus Hub', station: true, entityId: 7001, path: 'stations/street/modular_street_station/modular_terminal.con', catchment: [[220, 30, 175]], acceptsCargo: false },
    // Mixed passenger+cargo rail station inside urban area & factory catchment:
    { x: 120, y: 0, name: 'Mixed Rail Station', station: true, entityId: 7002, path: 'stations/rail/modular_station/modular_station.con', catchment: [[120, 0, 175]], acceptsCargo: true },
    // Unload-only roadside stop touching warehouse:
    { x: 290, y: 0, name: 'Roadside Unload Stop', station: true, roadsideStop: true, entityId: 7003, path: 'stations/street/roadside_stop.con', catchment: [[290, 0, 160]], acceptsCargo: true },
    // Legacy station with unknown acceptsCargo (undefined):
    { x: 310, y: 10, name: 'Legacy Cargo Stop', station: true, entityId: 7004, path: 'stations/street/modular_street_station/modular_terminal.con', catchment: [[310, 10, 175]] },
    // Rural standalone rail hub far from townBlocks (must remain in standaloneStations, townIndex === null, inferredTownIndex === 0):
    { x: 2200, y: 0, name: 'Rural Junction', station: true, entityId: 7005, path: 'stations/rail/modular_station/modular_station.con', acceptsCargo: true },
  ], {
    locale: 'en',
    townBlocks: [[0, 0, 20, 0, 0, 20]],
    routes: {
      lines: [{
        id: 501,
        name: 'Shuttle 1',
        stops: [
          { id: 7002, name: 'Mixed Rail Station', x: 120, y: 0 },
          { id: 7001, name: 'Passenger Bus Hub', x: 220, y: 30 },
        ],
      }],
    },
  });

  const allStations = new Map();
  for (const c of dir.cities) for (const s of c.stations) allStations.set(s.point.name, s);
  for (const i of dir.industries) for (const s of i.stations) allStations.set(s.point.name, s);
  for (const w of dir.warehouses) for (const s of w.stations) allStations.set(s.point.name, s);
  for (const s of dir.standaloneStations) allStations.set(s.point.name, s);

  // 1. Pure passenger station has NO warehouse, NO direct industry, and NO shuttle/warehouse transfer industry.
  const passBus = allStations.get('Passenger Bus Hub');
  assert.deepEqual(passBus.warehouseIndices, []);
  assert.deepEqual(passBus.nearbyWarehouseIndices, []);
  assert.deepEqual(passBus.directIndustryIndices, []);
  assert.deepEqual(passBus.transferIndustryIndices, []);
  assert.equal(passBus.townIndex, 0);

  // 2. Mixed rail station coexists as BOTH urban city station AND direct industry + warehouse station.
  const mixedRail = allStations.get('Mixed Rail Station');
  assert.equal(mixedRail.townIndex, 0);
  assert.equal(mixedRail.inferredTownIndex, 0);
  assert.equal(mixedRail.directIndustryIndices.length, 1);
  assert.equal(mixedRail.warehouseIndices.length, 1);

  // 3. Unload-only roadside stop and legacy unknown station still match warehouse & transfer.
  assert.equal(allStations.get('Roadside Unload Stop').warehouseIndices.length, 1);
  assert.equal(allStations.get('Legacy Cargo Stop').warehouseIndices.length, 1);
  assert.ok(!dir.industries[0].transferStations.some(l => l.station.point.name === 'Passenger Bus Hub'));

  // 4. Rural standalone junction keeps townIndex === null (stays in standaloneStations), while inferredTownIndex points to nearest city.
  const rural = allStations.get('Rural Junction');
  assert.equal(rural.townIndex, null);
  assert.equal(rural.inferredTownIndex, 0);
  assert.deepEqual(dir.standaloneStations.map(s => s.point.name), ['Rural Junction']);

  // 5. Codec round-trips acceptsCargo (true/false/undefined) on facilities and roadsideStops, and translates new PayloadError.
  const encoded = await encodeMap({
    version: 605,
    date: '1983-11-08',
    warnings: [],
    terrain: { w: 1, h: 1, left: 0, top: 0, pixels: new Uint8Array([10]) },
    edges: [],
    cities: [{ name: 'Harbor City', x: 0, y: 0, buildings: 10 }],
    fac: [
      { path: 'stations/street/modular_street_station/modular_terminal.con', x: 220, y: 30, axes: [1, 0, 0, 1], slots: [], name: 'Passenger Bus Hub', acceptsCargo: false },
      { path: 'stations/rail/modular_station/modular_station.con', x: 120, y: 0, axes: [1, 0, 0, 1], slots: [], name: 'Mixed Rail Station', acceptsCargo: true },
      { path: 'stations/rail/modular_station/modular_station.con', x: 500, y: 0, axes: [1, 0, 0, 1], slots: [], name: 'Unknown Station' },
    ],
    roadsideStops: [
      { id: 7003, name: 'Roadside Unload Stop', x: 290, y: 0, acceptsCargo: true },
      { id: 7009, name: 'Roadside Unknown', x: 300, y: 0 },
    ],
    models: [],
    instances: [],
  });
  const decoded = await decodeMap(encoded);
  assert.equal(decoded.fac[0].acceptsCargo, false);
  assert.equal(decoded.fac[1].acceptsCargo, true);
  assert.equal(decoded.fac[2].acceptsCargo, undefined);
  assert.equal(decoded.roadsideStops[0].acceptsCargo, true);
  assert.equal(decoded.roadsideStops[1].acceptsCargo, undefined);
  assert.equal(payloadErrorText('车站货运能力数据损坏', true), 'Station cargo capability data is corrupt.');
});

test('readStations parser classifies cargo flags/sets strictly, degrades long strings to unknown without dropping table, and gates historical flag formats', () => {
  function buildBinaryCase(version, stationsSpec) {
    // Build minimal byte buffer with group table (type 41) + station table (type 38).
    const parts = [];
    const pushU32 = v => { const b = Buffer.alloc(4); b.writeUInt32LE(v, 0); parts.push(b); };
    const pushF32 = v => { const b = Buffer.alloc(4); b.writeFloatLE(v, 0); parts.push(b); };
    const pushBytes = arr => parts.push(Buffer.from(arr));
    const pushStr = s => { const buf = Buffer.from(s, 'ascii'); pushU32(buf.length); parts.push(buf); };

    const groupStart = 0;
    const groupCount = stationsSpec.length;
    for (let i = 0; i < groupCount; i++) {
      pushU32(1); // 1 member station per group
      pushU32(200 + i); // station entity id
    }
    const stationStart = parts.reduce((n, b) => n + b.length, 0);
    for (const st of stationsSpec) {
      pushU32(st.terms.length);
      for (const term of st.terms) {
        pushU32(10); pushU32(0); // network node (entity=10, index=0)
        pushU32(0); pushU32(0); pushU32(0); // 3 empty vectors
        pushBytes(new Array(version === 568 ? 4 : 8).fill(0));
        pushBytes([0]); // b0 = 0
        const flagBytes = version === 568 ? (term.flags || [0, 0]).slice(0, 2) : (term.flags || [0, 1, 0, 1]);
        pushBytes(flagBytes);
        pushU32(term.sets.length);
        for (const set of term.sets) {
          pushBytes(new Array(8).fill(0));
          pushU32(set.inc.length);
          for (const s of set.inc) pushStr(s);
          pushU32(set.exc.length);
          for (const s of set.exc) pushStr(s);
          pushBytes(new Array(8).fill(0));
        }
        pushBytes(new Array(version === 568 ? 4 : 8).fill(0));
      }
      pushBytes([0]); // optional station tag = none
      pushU32(0); pushU32(0); // pool edges, cap
      pushU32(1); pushF32(100); pushF32(200); pushF32(0); pushF32(150); // 1 catchment circle
    }
    const raw = Buffer.concat(parts);
    const dv = new DataView(raw.buffer, raw.byteOffset, raw.byteLength);
    const groupBySlot = new Map(stationsSpec.map((_, i) => [i, 100 + i]));
    const stationBySlot = new Map(stationsSpec.map((_, i) => [i, 200 + i]));
    const ents = {
      n: 400,
      live: id => id === 10 || (id >= 100 && id < 100 + groupCount) || (id >= 200 && id < 200 + groupCount),
      types: id => (id >= 100 && id < 100 + groupCount) ? [41] : (id >= 200 && id < 200 + groupCount) ? [38] : [3],
      get: (id, t) => {
        if (id === 10 && t === 3) return 0;
        if (t === 41 && id >= 100 && id < 100 + groupCount) return id - 100;
        if (t === 38 && id >= 200 && id < 200 + groupCount) return id - 200;
        return undefined;
      },
    };
    return readStations(
      [{ stops: [{ id: 100, station: 0, terminal: 0 }] }],
      {
        version,
        size: raw.length,
        names: { type: 22 },
        ents,
        counts: new Map([[41, groupCount], [38, groupCount]]),
        tables: type => type === 41 ? [[groupStart, groupCount]] : type === 38 ? [[stationStart, groupCount]] : [],
        idSlots: type => type === 41 ? groupBySlot : stationBySlot,
        U: o => dv.getUint32(o, true),
        F: o => dv.getFloat32(o, true),
        B: o => raw[o],
      },
    );
  }

  // Format 605: verified 4-byte flags + separate included/excluded + long string (>4096 bytes) degradation.
  const longCargo = 'X'.repeat(5000);
  const res605 = buildBinaryCase(605, [
    { terms: [{ flags: [0, 1, 0, 1], sets: [{ inc: ['PASSENGERS'], exc: [] }] }] }, // 200: passenger-only -> false
    { terms: [{ flags: [0, 1, 1, 1], sets: [{ inc: ['PASSENGERS', 'UNIVERSAL'], exc: [] }] }] }, // 201: unload-only -> true
    { terms: [{ flags: [0, 1, 0, 1], sets: [{ inc: ['PASSENGERS'], exc: [] }] }, { flags: [1, 0, 1, 0], sets: [{ inc: ['GOODS'], exc: [] }] }] }, // 202: mixed -> true
    { terms: [{ flags: [1, 0, 1, 0], sets: [{ inc: ['GOODS'], exc: ['GOODS'] }] }] }, // 203: excluded cancels included -> conflicts with cargo flag -> unknown
    { terms: [{ flags: [0, 1, 0, 1], sets: [{ inc: [], exc: ['PASSENGERS'] }] }] }, // 204: exclude-only wildcard -> never passenger-only -> unknown
    { terms: [{ flags: [1, 0, 1, 0], sets: [{ inc: [longCargo], exc: [] }] }] }, // 205: >4096 byte valid string -> table survives, cargo degrades to unknown
  ]);
  assert.ok(res605, 'valid station table with >4096-byte cargo string must not be dropped');
  assert.equal(res605.terminals.size, 6);
  assert.equal(res605.catchments.get(205)?.length, 1);
  assert.equal(res605.cargoCapable.get(200), false);
  assert.equal(res605.cargoCapable.get(201), true);
  assert.equal(res605.cargoCapable.get(202), true);
  assert.equal(res605.cargoCapable.get(203), undefined);
  assert.equal(res605.cargoCapable.get(204), undefined);
  assert.equal(res605.cargoCapable.get(205), undefined);

  // Format 603 (unverified flag layout): does not trust [0,1,0,1] blindly; still accepts positive included\excluded cargo.
  const res603 = buildBinaryCase(603, [
    { terms: [{ flags: [0, 1, 0, 1], sets: [{ inc: ['PASSENGERS'], exc: [] }] }] }, // 200: unknown on <604
    { terms: [{ flags: [1, 0, 1, 0], sets: [{ inc: ['BULK'], exc: [] }] }] }, // 201: positive cargo set -> true
  ]);
  assert.equal(res603.cargoCapable.get(200), undefined);
  assert.equal(res603.cargoCapable.get(201), true);
});

test('shared mapdata and Cloudflare streaming validator both reject dangling roadsideStopCargo IDs regardless of JSON field order', async () => {
  async function runStreamValidator(metaObj) {
    const buf = Buffer.from(JSON.stringify(metaObj));
    let pos = 0;
    const reader = {
      async consume(len, _err, onChunk) {
        onChunk(buf.subarray(pos, pos + len));
        pos += len;
      },
    };
    return validateMapMetadata(reader, buf.length);
  }
  const baseMeta = {
    format: 4,
    game: 605,
    date: '1983-11-08',
    edgeCount: 0,
    terrain: { w: 1, h: 1, left: 0, top: 0, shore4Bytes: 0 },
    cities: [['C', 0, 0, 1]],
    fac: [],
  };

  // Positive: normal field order & reversed field order both pass shared + streaming validators.
  const validNormal = { ...baseMeta, roadsideStops: [[1, 'X', 0, 0]], roadsideStopCargo: [[1, 1]] };
  const validReversed = { ...baseMeta, roadsideStopCargo: [[1, 1]], roadsideStops: [[1, 'X', 0, 0]] };
  assert.equal(checkRoadsideStops(validNormal)[0].acceptsCargo, true);
  assert.equal(checkRoadsideStops(validReversed)[0].acceptsCargo, true);
  await runStreamValidator(validNormal);
  await runStreamValidator(validReversed);

  // Negative: dangling ID [2, 1] when only stop 1 exists (both field orders) + cargo without roadsideStops.
  const badCases = [
    { ...baseMeta, roadsideStops: [[1, 'X', 0, 0]], roadsideStopCargo: [[2, 1]] },
    { ...baseMeta, roadsideStopCargo: [[2, 1]], roadsideStops: [[1, 'X', 0, 0]] },
    { ...baseMeta, roadsideStopCargo: [[1, 1]] },
  ];
  for (const bad of badCases) {
    assert.throws(() => checkRoadsideStops(bad), /车站货运能力数据损坏/);
    await assert.rejects(() => runStreamValidator(bad), /车站货运能力数据损坏/);
  }
});
