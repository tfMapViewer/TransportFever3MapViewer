import { englishReaderMessage } from '../i18n/reader.ts';
import { englishSite, ui } from '../viewer/site-language.ts';
import { sweepTempFiles } from '../parser/opfs-temp.ts';
import type { MapData, MapSnapshot, MainToWorkerMessage, WorkerToMainMessage } from '../shared/types.ts';

type SaveBenchGlobal = { __tf3SaveBench?: unknown; __tf3Bench?: unknown };

export type SaveInput = File | { modhubUrl?: string };

export interface SaveLoadCallbacks {
  onSourceName(name: string): void;
  onChoices(names: string[]): void;
  onProgress(message: string, fraction: number | null): void;
  onError(message: string): void;
  onResult(map: MapData, snapshot?: MapSnapshot, terrainPending?: boolean): void;
  onTerrain?(estimate: NonNullable<MapData['terrainInference']>): void;
}

export interface SaveLoadTask {
  choose(index: number): void;
  cancel(): void;
}

let sweeping = false, resweep = false;
function scheduleTempSweep(): void {
  resweep = true;
  if (sweeping) return;
  sweeping = true;
  void (async () => {
    try {
      while (resweep) {
        resweep = false;
        for (const wait of [250, 250, 1000]) {
          await new Promise(resolve => setTimeout(resolve, wait));
          try { if (!await sweepTempFiles()) break; }
          catch { /* Storage can become inaccessible temporarily or while shutting down. */ }
        }
      }
    } finally { sweeping = false; }
  })();
}

const WORKER_START_ERROR = ui('无法打开存档，请刷新页面重试，或使用最新版浏览器。', 'Could not open the save. Refresh the page or try an up-to-date browser.');

export function startSaveWorker(input: SaveInput, callbacks: SaveLoadCallbacks): SaveLoadTask {
  let active = true;
  let worker: Worker | null = null;
  let terrainTimeout: ReturnType<typeof setTimeout> | undefined;
  const stop = (sweep = false): void => {
    if (!active) return;
    active = false;
    clearTimeout(terrainTimeout);
    worker?.terminate();
    worker = null;
    if (sweep) scheduleTempSweep();
  };
  // Return the task before reporting startup errors so callers can track or cancel it.
  const fail = (): void => {
    if (!active) return;
    stop(true);
    if (terrainTimeout !== undefined) callbacks.onTerrain?.({ version: 1, status: 'unavailable' });
    else callbacks.onError(WORKER_START_ERROR);
  };

  try {
    worker = new Worker(new URL('../parser/worker.ts', import.meta.url), { type: 'module' });
    worker.onmessage = ({ data }: MessageEvent<WorkerToMainMessage | { bench: unknown }>) => {
      if (!active) return;
      if ('bench' in data) {
        if ((globalThis as SaveBenchGlobal).__tf3SaveBench) (globalThis as SaveBenchGlobal).__tf3Bench = data.bench;
        return;
      }
      switch (data.type) {
        case 'source': callbacks.onSourceName(data.name); break;
        case 'choices': callbacks.onChoices(data.names); break;
        case 'progress': callbacks.onProgress(englishSite ? englishReaderMessage(data.progress) : data.progress, data.fraction ?? null); break;
        case 'terrain':
          stop(data.needsSweep);
          callbacks.onTerrain?.(data.estimate);
          break;
        case 'error':
          if (terrainTimeout !== undefined) return fail();
          stop(Boolean(data.needsSweep)); callbacks.onError(englishSite ? englishReaderMessage(data.error) : data.error); break;
        case 'result':
          // Bound both a stalled download and synchronous Wasm execution.
          if (data.terrainPending) terrainTimeout = setTimeout(fail, 60_000);
          else stop(Boolean(data.needsSweep));
          callbacks.onResult(data.result, data.snapshot, data.terrainPending);
          break;
      }
    };
    worker.onerror = fail;
    worker.onmessageerror = fail;
    if (!(input instanceof File)) throw new Error('File required');
    const experiment = (globalThis as SaveBenchGlobal).__tf3SaveBench;
    const request: MainToWorkerMessage = experiment ? { type: 'parse', file: input, experiment } : { type: 'parse', file: input };
    worker.postMessage(request);
  } catch {
    queueMicrotask(fail);
  }

  return {
    choose(index: number): void {
      if (!active || !worker) return;
      try {
        worker.postMessage({ type: 'choose', index } satisfies MainToWorkerMessage);
      } catch {
        queueMicrotask(fail);
      }
    },
    cancel: () => stop(true),
  };
}
