import { checkTerrainInference } from '../dist/node/shared/terrain-inference.js';
import { PayloadError } from '../dist/node/shared/map-compression.js';
import {
  checkGenerationMetadata, checkMapMetadataHeader, checkPackageDetails, checkPlots, checkPopulation,
  checkRoadMetadata, checkStructure, countFacility, readFacilityRef, validCrossing, validTownBlock,
} from '../dist/node/shared/mapdata.js';
import { NETWORK_FACT_TABLES, networkFactsValidator } from '../dist/node/shared/network-facts.js';
import { packedRouteValidator } from '../dist/node/shared/route-data.js';
import { JsonRecordReader } from './json-record-reader.js';

const corrupt = () => new PayloadError('地图数据损坏');
const badNetwork = () => new PayloadError('地图路网数据损坏');
const badRoute = () => new PayloadError('地图线路数据损坏');
const badRoadNodes = () => new PayloadError('道路节点数据损坏');
const badFacility = () => new PayloadError('地图设施标识损坏');
const badModels = () => new PayloadError('地图模型数据损坏');

function uniqueField(fields, field) {
  if (fields.size >= 128 || fields.has(field)) throw corrupt();
  fields.add(field);
}

function* readLanes(json, validator) {
  // Base64 quartets and the transposed lane blocks can both span input chunks.
  let pending = '', padded = false;
  const write = text => {
    if (padded || !/^[A-Za-z0-9+/=]+$/.test(text)) throw badNetwork();
    let decoded;
    try { decoded = atob(text); } catch { throw badNetwork(); }
    padded = text.endsWith('=');
    const bytes = new Uint8Array(decoded.length);
    for (let i = 0; i < bytes.length; i++) bytes[i] = decoded.charCodeAt(i);
    validator.laneBytes(bytes);
  };

  yield* json.string(chunk => {
    pending += chunk;
    if (pending.length < 32 * 1024) return;
    const end = pending.length - pending.length % 4;
    write(pending.slice(0, end));
    pending = pending.slice(end);
  }, badNetwork);
  if (pending.length % 4) throw badNetwork();
  if (pending) write(pending);
  validator.endLanes();
}

function* readNetwork(json) {
  const validator = networkFactsValidator(true);
  const fields = new Set();
  yield* json.object(function* (field) {
    uniqueField(fields, field);
    if (field === 'lanes') yield* readLanes(json, validator);
    else if (NETWORK_FACT_TABLES.includes(field)) yield* json.array(row => validator.row(field, row), badNetwork);
    else {
      const value = yield* json.value();
      if (field === 'v' && value !== 1) throw badNetwork();
    }
  });
  if (!fields.has('v') || !fields.has('lanes') || !NETWORK_FACT_TABLES.every(field => fields.has(field))) throw badNetwork();
  validator.finish();
}

function* readRoutes(json) {
  const validator = packedRouteValidator();
  const fields = new Set(), header = {};
  yield* json.object(function* (field) {
    uniqueField(fields, field);
    switch (field) {
      case 'stops': yield* json.array(validator.stop, badRoute); break;
      case 'polys': yield* json.array(validator.polyline, badRoute); break;
      case 'lines': yield* json.array(validator.line, badRoute); break;
      default: {
        const value = yield* json.value();
        if (['v', 'hash', 'date', 'version', 'warnings'].includes(field)) header[field] = value;
      }
    }
  });
  if (!['stops', 'polys', 'lines'].every(field => fields.has(field))) throw badRoute();
  return validator.finish(header);
}

export async function validateMapMetadata(reader, length) {
  const result = {
    header: {}, facilities: { facilities: 0, industries: 0, railStations: 0, airports: 0 },
    cities: 0, roadNodes: undefined, lines: undefined,
  };
  const fields = new Set(), structures = new Set(), facilityRefs = new Set(), catchmentRefs = new Set(), stationCargoRefs = new Set(), roadsideStopIds = new Set(), roadsideStopCargoIds = new Set();
  let maxStructure = -1, maxFacilityRef = -1, maxCatchmentRef = -1, maxStationCargoRef = -1, maxModelRef = -1, models = 0, templateCount = 0, maxTemplateRef = -1;
  const json = new JsonRecordReader(function* (json) {
    yield* json.object(function* (field) {
      uniqueField(fields, field);
      switch (field) {
        case 'routingFacts':
          yield* readNetwork(json);
          break;
        case 'routeDoc':
          result.lines = yield* readRoutes(json);
          break;
        case 'cities':
          result.cities = yield* json.array(row => {
            if (!Array.isArray(row) || typeof row[0] !== 'string' || !Number.isFinite(row[1]) || !Number.isFinite(row[2])) throw corrupt();
          });
          break;
        case 'fac':
          yield* json.array(row => {
            if (!Array.isArray(row) || typeof row[0] !== 'string' || !Number.isFinite(row[1]) || !Number.isFinite(row[2])) throw badFacility();
            checkPlots(row[7], row[8]);
            countFacility(result.facilities, row[0]);
          });
          break;
        case 'facilityRefs':
          yield* json.array(row => {
            const [i] = readFacilityRef(row);
            if (facilityRefs.has(i)) throw badFacility();
            facilityRefs.add(i);
            maxFacilityRef = Math.max(maxFacilityRef, i);
          }, badFacility, true);
          break;
        case 'townBlocks':
          yield* json.array(row => {
            if (!validTownBlock(row)) throw new PayloadError('城市建筑数据损坏');
          }, undefined, true);
          break;
        case 'crossings':
          yield* json.array(row => {
            if (!validCrossing(row)) throw new PayloadError('地图道口数据损坏');
          }, undefined, true);
          break;
        case 'roadNodes':
          result.roadNodes = yield* json.array(id => {
            if (!Number.isSafeInteger(id) || id <= 0) throw badRoadNodes();
          }, badRoadNodes);
          break;
        case 'structures':
          yield* json.array(row => {
            checkStructure(row, Number.MAX_SAFE_INTEGER, structures);
            maxStructure = Math.max(maxStructure, row[0]);
          }, undefined, true);
          break;
        case 'models':
          models = yield* json.array(id => {
            if (typeof id !== 'string' || id.length > 4096) throw badModels();
          }, badModels, true);
          break;
        case 'instances':
          yield* json.array((row, index) => {
            if (index >= 1048576 || !Array.isArray(row) || (row.length !== 7 && row.length !== 8) ||
                !Number.isSafeInteger(row[0]) || row[0] < 0 || !row.every(Number.isFinite)) throw badModels();
            // Keep world positions and transformed asset bounds within the viewer's usable range.
            if (Math.abs(row[1]) > 2 ** 26 || Math.abs(row[2]) > 2 ** 26 ||
                Math.max(Math.abs(row[3]), Math.abs(row[4]), Math.abs(row[5]), Math.abs(row[6])) > 64) throw badModels();
            maxModelRef = Math.max(maxModelRef, row[0]);
          }, badModels, true);
          break;
        case 'edgeTemplates':
          templateCount = yield* json.array(row => {
            if (typeof row !== 'string' || row.length > 4096) throw corrupt();
          }, undefined, true);
          break;
        case 'edgeTemplateIndex':
          yield* json.array(index => {
            if (!Number.isSafeInteger(index) || index < 0) throw corrupt();
            maxTemplateRef = Math.max(maxTemplateRef, index);
          }, undefined, true);
          break;
        case 'warnings':
          yield* json.array(row => {
            if (typeof row !== 'string') throw corrupt();
          }, undefined, true);
          break;
        case 'stationCatchments':
          yield* json.array(row => {
            if (!Array.isArray(row) || row.length < 2 || row.length > 257) throw new PayloadError('车站覆盖范围数据损坏');
            const [index, ...circles] = row;
            if (!Number.isInteger(index) || index < 0 || catchmentRefs.has(index)) throw new PayloadError('车站覆盖范围数据损坏');
            for (const c of circles) {
              if (!Array.isArray(c) || c.length !== 3 || !c.every(v => typeof v === 'number' && Number.isFinite(v)) || c[2] <= 0 || c[2] > 5000) {
                throw new PayloadError('车站覆盖范围数据损坏');
              }
            }
            catchmentRefs.add(index);
            maxCatchmentRef = Math.max(maxCatchmentRef, index);
          }, () => new PayloadError('车站覆盖范围数据损坏'), true);
          break;
        case 'stationCargo':
          yield* json.array(row => {
            if (!Array.isArray(row) || row.length !== 2) throw new PayloadError('车站货运能力数据损坏');
            const [index, flag] = row;
            if (!Number.isInteger(index) || index < 0 || stationCargoRefs.has(index) || (flag !== 0 && flag !== 1)) {
              throw new PayloadError('车站货运能力数据损坏');
            }
            stationCargoRefs.add(index);
            maxStationCargoRef = Math.max(maxStationCargoRef, index);
          }, () => new PayloadError('车站货运能力数据损坏'), true);
          break;
        case 'roadsideStopCargo':
          yield* json.array(row => {
            if (!Array.isArray(row) || row.length !== 2) throw new PayloadError('车站货运能力数据损坏');
            const [id, flag] = row;
            if (!Number.isSafeInteger(id) || id < 0 || roadsideStopCargoIds.has(id) || (flag !== 0 && flag !== 1)) {
              throw new PayloadError('车站货运能力数据损坏');
            }
            roadsideStopCargoIds.add(id);
          }, () => new PayloadError('车站货运能力数据损坏'), true);
          break;
        case 'roadsideStops':
          yield* json.array(row => {
            if (!Array.isArray(row) || row.length < 4 || row.length > 260) throw new PayloadError('路边站牌数据损坏');
            const [id, name, x, y, ...circles] = row;
            if (!Number.isSafeInteger(id) || id < 0 || roadsideStopIds.has(id)
                || typeof name !== 'string' || typeof x !== 'number' || !Number.isFinite(x)
                || typeof y !== 'number' || !Number.isFinite(y)) throw new PayloadError('路边站牌数据损坏');
            for (const c of circles) {
              if (!Array.isArray(c) || c.length !== 3 || !c.every(v => typeof v === 'number' && Number.isFinite(v)) || c[2] <= 0 || c[2] > 5000) {
                throw new PayloadError('路边站牌覆盖范围数据损坏');
              }
            }
            roadsideStopIds.add(id);
          }, () => new PayloadError('路边站牌数据损坏'), true);
          break;
        default: {
          const value = yield* json.value();
          if (['format', 'game', 'date', 'sourceSha256', 'routeCacheVersion', 'edgeCount', 'terrain'].includes(field)) {
            result.header[field] = value;
          } else if (field === 'packages') {
            checkRoadMetadata({ packages: value }, 0);
          } else if (field === 'packageDetails') {
            checkPackageDetails(value);
          } else if (field === 'terrainInference') {
            checkTerrainInference(value);
          } else if (field === 'generation') {
            checkGenerationMetadata(value);
          } else if (field === 'population') {
            checkPopulation(value);
          }
        }
      }
    });
  });
  const chunkSize = 64 * 1024;
  await reader.consume(length, corrupt, chunk => {
    for (let at = 0; at < chunk.length; at += chunkSize) json.write(chunk.subarray(at, at + chunkSize));
  });
  json.finish();
  if (!fields.has('cities') || !fields.has('fac') || maxFacilityRef >= result.facilities.facilities) throw badFacility();
  if (maxCatchmentRef >= result.facilities.facilities) throw new PayloadError('车站覆盖范围数据损坏');
  if (maxStationCargoRef >= result.facilities.facilities) throw new PayloadError('车站货运能力数据损坏');
  for (const id of roadsideStopCargoIds) {
    if (!roadsideStopIds.has(id)) throw new PayloadError('车站货运能力数据损坏');
  }
  if (maxModelRef >= models) throw badModels();
  if (maxTemplateRef >= templateCount) throw corrupt();
  if (maxStructure >= result.header.edgeCount) throw new PayloadError('地图桥隧数据损坏');
  checkMapMetadataHeader(result.header, true);
  const { date, terrain } = result.header;
  if ((date != null && typeof date !== 'string') || !terrain || !Number.isFinite(terrain.left) || !Number.isFinite(terrain.top)) throw corrupt();
  return result;
}
