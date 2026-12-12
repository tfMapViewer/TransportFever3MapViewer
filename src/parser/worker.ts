// Dedicated local-save worker. One parse per worker.
import { collectSave, computeCollectedRoutes, RawSizeError, SaveError, type PagedParseOptions } from './parse.ts';
import { pagedFileStore, StoreError, type RawStore } from './raw-store.ts';
import { canCreateTemp, createTempSaveFile, sweepTempFiles, type TempSaveFile } from './opfs-temp.ts';
import { snapshotMap } from '../shared/local-preview.ts';
import type { MainToWorkerMessage, MapSnapshot, WorkerToMainMessage } from '../shared/types.ts';

const scope = globalThis as unknown as {
  onmessage: (event: MessageEvent<MainToWorkerMessage>) => void;
  postMessage(message: WorkerToMainMessage, transfer?: Transferable[]): void;
};
const DISK_LIMIT = 4 * 2 ** 30;
let choice: ((index: number) => void) | undefined;
let started = false;

scope.onmessage = ({ data }) => {
  if (data.type === 'choose') { choice?.(data.index); choice = undefined; return; }
  if (started) return;
  started = true;
  void open(data);
};

function errorMessage(err: unknown): string {
  if (err instanceof StoreError) return err.operation === 'write'
    ? '临时存储写入失败，空间可能不足。请释放磁盘空间，再用桌面浏览器的普通窗口重试。'
    : '临时存储读取失败。请用桌面浏览器的普通窗口重新打开原存档。';
  if (err instanceof RawSizeError && err.limit === 2 ** 31) {
    return '解压后超过 2 GiB，当前环境无法使用大存档临时存储。请在桌面浏览器的普通 HTTPS 窗口重试。';
  }
  if (err instanceof SaveError) return err.message;
  const message = err instanceof Error ? err.message : String(err);
  if (err instanceof RangeError || /memory|allocation/i.test(message)) {
    return '浏览器内存不足，请关闭其他标签页后重试';
  }
  return '无法打开这份存档，请重试。';
}

async function loadTerrainModule() {
  const response = await fetch('/assets/terrain-inference/v1.wasm');
  if (!response.ok) throw new Error('Terrain module unavailable');
  const type = response.headers.get('content-type') || '';
  if (typeof WebAssembly.compileStreaming === 'function' && type.includes('application/wasm')) {
    return WebAssembly.compileStreaming(response);
  }
  return WebAssembly.compile(await response.arrayBuffer());
}

async function open(request: Extract<MainToWorkerMessage, { type: 'parse' }>) {
  let file = request.file;
  let diagnostics: ReturnType<typeof import('./worker-benchmark.ts').benchmark> | undefined;
  const backing: { temp?: TempSaveFile; store?: RawStore } = {};
  const report = (progress: string, fraction?: number | null) => {
    if (diagnostics && fraction != null && fraction >= .5) diagnostics.stage(progress, backing.store);
    scope.postMessage({type: 'progress', progress, fraction});
  };
  let needsSweep = false;
  const dispose = async () => {
    if (!backing.temp) return;
    if (!await backing.temp.dispose()) needsSweep = true;
    delete backing.temp;
    delete backing.store;
  };
  const openDisk = async () => {
    if (!canCreateTemp()) return undefined;
    try { backing.temp = await createTempSaveFile(); }
    catch {
      needsSweep = true;
      return undefined; // No data has left the resident store.
    }
    return backing.store = pagedFileStore(backing.temp.handle, diagnostics?.cachePages);
  };
  try {
    if (request.experiment) {
      diagnostics = (await import('./worker-benchmark.ts')).benchmark(request);
    }
    await sweepTempFiles().catch(() => {}); // Recover a previous crash; ordinary files can open without OPFS.
    if (/\.zip$/i.test(file.name)) {
      const { saveFromArchive } = await import('./modhub.ts');
      file = await saveFromArchive(file, names => new Promise(resolve => {
        choice = resolve;
        scope.postMessage({ type: 'choices', names });
      }), report);
    }
    scope.postMessage({ type: 'source', name: file.name });
    let terrainStore: RawStore | undefined;
    const options: PagedParseOptions = {
      onAllocation: diagnostics?.allocation,
      deferTerrain(store) { terrainStore = store; },
    };
    if (diagnostics?.mode === 'opfs') {
      options.store = await openDisk();
      if (!options.store) throw new SaveError('临时存储不可用。请用桌面浏览器的普通 HTTPS 窗口重试。');
      options.maxRawBytes = DISK_LIMIT;
    } else if (diagnostics?.mode !== 'memory' && canCreateTemp()) {
      options.spill = { threshold: 256 * 2 ** 20, open: openDisk, discard: dispose, maxRawBytes: DISK_LIMIT };
    }
    diagnostics?.start();
    const map = await collectSave({
      size: file.size,
      read: async (offset, length) => new Uint8Array(await file.slice(offset, offset + length).arrayBuffer()),
    }, report, options);

    const stats = diagnostics && backing.store?.stats();
    const estimate = diagnostics && stats && await navigator.storage.estimate?.().then(e => e.usage).catch(() => undefined);
    const tempBytes = diagnostics && backing.temp?.handle.getSize();
    delete options.store;
    if (!terrainStore) await dispose();
    await computeCollectedRoutes(map, report);
    const calculated = performance.now();
    let snapshot: MapSnapshot | undefined;
    report('正在保存本地预览', .99);
    try { snapshot = snapshotMap(map); } catch { /* A snapshot is optional once extraction has succeeded. */ }
    diagnostics?.stage('本地预览快照完成');
    await diagnostics?.complete(map, calculated, stats, tempBytes, estimate);
    const buffers: ArrayBuffer[] = [map.terrain.pixels.buffer as ArrayBuffer];
    if (map.terrain.depthDm) buffers.push(map.terrain.depthDm.buffer as ArrayBuffer);
    if (map.terrain.shore4) buffers.push(map.terrain.shore4.buffer as ArrayBuffer);
    scope.postMessage({ type: 'result', result: map, snapshot, needsSweep, terrainPending: !!terrainStore }, buffers);
    if (terrainStore) {
      // Keep the existing decompressed pages only until this optional pass finishes.
      const { inferTerrain } = await import('./terrain-inference.ts');
      const estimate = await inferTerrain(terrainStore, loadTerrainModule);
      await dispose();
      scope.postMessage({ type: 'terrain', estimate, needsSweep });
    }
  } catch (err) {
    await dispose().catch(() => { needsSweep = true; });
    diagnostics?.error(err);
    scope.postMessage({ type: 'error', error: errorMessage(err), needsSweep });
  }
}
