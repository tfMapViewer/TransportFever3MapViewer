#!/usr/bin/env node
// Usage: node tools/parse-save.js SAVE.sav [OUT.tf3map]
// Parses a save with the same code the browser runs and prints a summary; optionally writes the publish payload.
import { open, readFile, writeFile } from 'node:fs/promises';
import { parseSave } from '../dist/node/parser/parse.js';
import { encodeMap, summarize } from '../dist/node/shared/mapdata.js';

const [file, out] = process.argv.slice(2);
if (!file) { console.error('usage: parse-save.js SAVE.sav [OUT.tf3map]'); process.exit(2); }
const fh = await open(file, 'r');
const { size } = await fh.stat();
const t0 = Date.now();
let last = '';
const map = await parseSave({
  size,
  async read(offset, length) { const buf = new Uint8Array(length); await fh.read(buf, 0, length, offset); return buf; },
}, msg => { if (msg !== last) { last = msg; process.stderr.write(`[${((Date.now() - t0) / 1000).toFixed(1)}s] ${msg}\n`); } }, {
  maxRawBytes: 4 * 2 ** 30,
  loadTerrainModule: async () => WebAssembly.compile(await readFile(new URL('../public/assets/terrain-inference/v1.wasm', import.meta.url))),
});
await fh.close();
const s = summarize(map);
console.log(JSON.stringify({ ...s, warnings: map.warnings, seconds: (Date.now() - t0) / 1000 }, null, 1));
const named = map.fac.filter(f => f.name);
console.log('named facilities:', named.length, named.slice(0, 12).map(f => f.name).join(' | '));
console.log('cities:', map.cities.map(c => `${c.name}(${c.x},${c.y})`).join(' '));
if (out) {
  const payload = await encodeMap(map, { sourceName: file.split('/').pop() });
  await writeFile(out, payload);
  console.log('payload bytes', payload.length);
}
