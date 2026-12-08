import { checkTerrainInference, type TerrainInference } from '../shared/terrain-inference.ts';
import { PAGE, type RawStore } from './raw-store.ts';

interface TerrainAPI {
  memory: WebAssembly.Memory;
  terrain_abi_version(): number;
  terrain_analyze_raw(size: number): number;
  terrain_result(): number;
}

const READ_ERROR = 0xffffffff;
const UNSUPPORTED_STATUSES = new Set(['unsupportedGenerator', 'unsupportedTerrainFormat', 'unsupportedMapArea']);
const UNAVAILABLE_STATUSES = new Set(['missingTerrain', 'missingTerrainLayers', 'missingHeightTiles', 'assetsUnavailable', 'error']);

export async function inferTerrain(store: RawStore, load: () => Promise<WebAssembly.Module>): Promise<TerrainInference> {
  try {
    let api: TerrainAPI;
    function read(offset: number, ptr: number, length: number): number {
      try {
        if (!Number.isSafeInteger(offset) || offset < 0) return READ_ERROR;
        ptr >>>= 0;
        length >>>= 0;
        const count = Math.min(length, store.size - offset);
        if (count <= 0) return 0;
        const buffer = api.memory.buffer;
        if (ptr + count > buffer.byteLength) return READ_ERROR;
        const dest = new Uint8Array(buffer, ptr, count);
        for (let done = 0; done < count;) {
          const at = offset + done;
          const page = store.page(Math.floor(at / PAGE));
          if (!page) return READ_ERROR;
          const n = Math.min(count - done, PAGE - at % PAGE);
          dest.set(page.subarray(at % PAGE, at % PAGE + n), done);
          done += n;
        }
        return count;
      } catch {
        return READ_ERROR;
      }
    }
    const instance = await WebAssembly.instantiate(await load(), {env: {terrain_read: read}});
    api = instance.exports as unknown as TerrainAPI;
    if (api.terrain_abi_version() !== 1) throw new Error('Unsupported terrain ABI');
    const n = api.terrain_analyze_raw(store.size) >>> 0;
    if (!n || n > 2 ** 20) throw new Error('Invalid terrain result length');
    const resultPtr = api.terrain_result() >>> 0;
    if (resultPtr + n > api.memory.buffer.byteLength) throw new Error('Invalid terrain result pointer');
    const bytes = new Uint8Array(api.memory.buffer, resultPtr, n);
    const report = JSON.parse(new TextDecoder().decode(bytes));
    if (!report || typeof report !== 'object' || report.v !== 1) throw new Error('Invalid terrain report version');
    const status = report.status;
    if (status === 'noCandidate') return {version: 1, status};
    if (typeof status === 'string' && UNSUPPORTED_STATUSES.has(status)) {
      return {version: 1, status: 'unsupported'};
    }
    if (typeof status === 'string' && UNAVAILABLE_STATUSES.has(status)) {
      return {version: 1, status: 'unavailable'};
    }
    return checkTerrainInference({version: 1, status, climate: report.climate, groups: report.groups})!;
  } catch {
    return {version: 1, status: 'unavailable'};
  }
}
