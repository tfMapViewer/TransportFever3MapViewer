import type { MapData, MapSnapshot, TerrainData } from './types.ts';

function toBlobPart(view: Uint8Array | Uint16Array): ArrayBuffer {
  const bytes = new Uint8Array(view.byteLength);
  bytes.set(new Uint8Array(view.buffer, view.byteOffset, view.byteLength));
  return bytes.buffer;
}

// Local history snapshots retain parser coordinates and terrain arrays at their native precision.
// Blob-backed fields keep large rasters out of the history entry's inline data.
export function snapshotMap(map: MapData): MapSnapshot {
  const { terrain, ...features } = map;
  const { pixels, depthDm, shore4, ...bounds } = terrain;
  return {
    features: new Blob([JSON.stringify(features)]),
    bounds,
    pixels: new Blob([toBlobPart(pixels)]),
    depthDm: depthDm && new Blob([toBlobPart(depthDm)]),
    shore4: shore4 && new Blob([toBlobPart(shore4)]),
  };
}

export async function readSnapshot(snapshot: MapSnapshot): Promise<MapData> {
  const map = JSON.parse(await snapshot.features.text()) as Omit<MapData, 'terrain'>;
  if (snapshot.terrainInference) map.terrainInference = snapshot.terrainInference;
  const terrain: TerrainData = {
    ...snapshot.bounds,
    pixels: new Uint8Array(await snapshot.pixels.arrayBuffer()),
  };
  if (snapshot.depthDm) terrain.depthDm = new Uint16Array(await snapshot.depthDm.arrayBuffer());
  if (snapshot.shore4) terrain.shore4 = new Uint8Array(await snapshot.shore4.arrayBuffer());
  return { ...map, terrain };
}
