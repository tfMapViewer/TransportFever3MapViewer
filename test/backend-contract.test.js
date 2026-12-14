// Dual-runtime HTTP contract tests verifying identical business rules on both
// Node (node:http + node:sqlite + disk) and Cloudflare Workers (workerd + D1 + R2 + Static Assets).
import { describe, test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { cp, mkdtemp, open, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { gunzipSync, gzipSync } from 'node:zlib';
import { DatabaseSync } from 'node:sqlite';
import { Miniflare, convertV4MiniflareOptions } from 'miniflare';
import { encodeMap, decodeMap, summarize } from '../dist/node/shared/mapdata.js';
import { unpackMapBytes } from '../dist/node/shared/map-compression.js';
import { LaneWriter } from '../dist/node/shared/network-facts.js';
import { packShoreTile } from '../dist/node/shared/shore4.js';
import { validatePublicationStream } from '../server/app.js';
import { createNodeBlobs, createNodeServer } from '../server/node-adapter.js';

const ROOT = resolve(fileURLToPath(new URL('..', import.meta.url)));
const ADMIN_TOKEN = 'test-admin-secret-token-987654';
const WEBP_1X1 = Buffer.from('UklGRiQAAABXRUJQVlA4IBgAAAAwAQCdASoBAAEAAUAmJaQAA3AA/v02aAA=', 'base64');
const sha256 = value => createHash('sha256').update(value).digest('hex');

function fakeMap(rails = 2, overrides = {}) {
  const w = 32, h = 32;
  const pixels = new Uint8Array(w * h).map((_, i) => (i % w) > 10 ? 25 : 0);
  const edges = Array.from({ length: rails + 2 }, (_, i) => [i < rails ? 1 : 0, i, i * 2, i + 10, i * 2 + 10, 3, 4, 5, 6, 0]);
  return {
    sourceSha256: 'ab'.repeat(32),
    version: 604,
    date: '1938-10-03',
    warnings: [],
    terrain: { pixels, w, h, left: -128, top: 256 },
    edges,
    cities: [
      { name: '海拉尔', x: -50, y: -60, buildings: 220, population: 800 },
      { name: '信阳', x: 10, y: 120, buildings: 140 },
    ],
    fac: [
      { path: 'industries/farm/farm.con', x: 10, y: 20, axes: [1, 0, 0, 1], slots: [], name: '晋城 作物农场' },
    ],
    ...overrides,
  };
}

function buildPublishBody(meta, thumb, payload) {
  const metaBytes = Buffer.from(JSON.stringify(meta));
  const thumbBytes = thumb ? Buffer.from(thumb) : Buffer.alloc(0);
  const payloadBytes = Buffer.from(payload);
  const u32 = n => { const b = Buffer.alloc(4); b.writeUInt32LE(n, 0); return b; };
  return Buffer.concat([u32(metaBytes.length), metaBytes, u32(thumbBytes.length), thumbBytes, payloadBytes]);
}

async function makePublishRequest(base, map, meta, opts = {}) {
  const payload = opts.rawPayload ?? await encodeMap(map, { sourceName: meta.sourceName });
  const thumb = opts.thumb === undefined ? WEBP_1X1 : opts.thumb;
  const body = buildPublishBody(meta, thumb, payload);
  return fetch(base + '/api/maps', {
    method: 'POST',
    headers: { 'Content-Type': 'application/octet-stream', ...opts.headers },
    body,
  });
}

function parseSqlStatements(schemaSql) {
  const stmts = [];
  let cur = '';
  let inTrigger = false;
  for (const line of schemaSql.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('--')) continue;
    cur += (cur ? '\n' : '') + line;
    if (/^CREATE\s+TRIGGER\b/i.test(trimmed)) inTrigger = true;
    if (inTrigger) {
      if (/^END\s*;$/i.test(trimmed)) {
        stmts.push(cur);
        cur = '';
        inTrigger = false;
      }
    } else if (trimmed.endsWith(';')) {
      stmts.push(cur);
      cur = '';
    }
  }
  if (cur.trim()) stmts.push(cur);
  return stmts;
}

// ---- Shared HTTP contract suite run verbatim against both Node and workerd ----
function defineContractSuite(name, createRuntime) {
  describe(`shared HTTP contract (${name})`, () => {
    let rt;

    before(async () => {
      rt = await createRuntime();
    });

    after(async () => {
      if (rt) await rt.close();
    });

    const jsonReq = (path, opts = {}) => fetch(rt.base + path, {
      ...opts,
      headers: { 'Content-Type': 'application/json', ...opts.headers },
      body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
    });

    test('publishing and voting have independent site-wide limits regardless of IP headers', async () => {
      const isolated = await createRuntime({ publishPerHour: 1, votesPerHour: 1, trustProxy: true });
      const network = ip => ({ 'cf-connecting-ip': ip, 'x-forwarded-for': ip });
      try {
        const created = await makePublishRequest(isolated.base, fakeMap(), { title: 'First map' }, {
          headers: network('192.0.2.1'),
        });
        assert.equal(created.status, 201);
        const { id } = await created.json();
        const second = await makePublishRequest(isolated.base, fakeMap(), { title: 'Second map' }, {
          headers: network('192.0.2.2'),
        });
        assert.equal(second.status, 429);
        const vote = ip => fetch(isolated.base + '/api/maps/' + id + '/vote', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', ...network(ip) },
          body: JSON.stringify({ value: 1 }),
        });
        assert.equal((await vote('192.0.2.3')).status, 200);
        assert.equal((await vote('192.0.2.4')).status, 429);
        if (isolated.readRateKeys) assert.deepEqual(await isolated.readRateKeys(), ['publish', 'vote']);
      } finally {
        await isolated.close();
      }
    });

    test('healthz, publish validation, round-trip, and permissions (owner + admin)', async () => {
      const hz = await fetch(rt.base + '/healthz');
      assert.equal(hz.status, 200);
      assert.equal(hz.headers.get('x-robots-tag'), 'noindex');
      assert.deepEqual(await hz.json(), { ok: true });

      // Publish validation errors
      const badGzip = await makePublishRequest(rt.base, fakeMap(), { title: 'Bad' }, {
        rawPayload: new Uint8Array([1, 2, 3, 4]),
        headers: { cookie: 'tf3_lang=en' },
      });
      assert.equal(badGzip.status, 400);
      assert.equal((await badGzip.json()).error, 'Map data could not be decompressed or is corrupt.');

      const nestedGzip = await makePublishRequest(rt.base, fakeMap(), { title: 'Nested data' }, {
        rawPayload: gzipSync(await encodeMap(fakeMap())),
      });
      assert.equal(nestedGzip.status, 400);

      const badVersion = await makePublishRequest(rt.base, fakeMap(1, { version: 590 }), { sourceName: 'old.sav' }, {
        headers: { cookie: 'tf3_lang=zh-CN' },
      });
      assert.equal(badVersion.status, 400);
      assert.equal((await badVersion.json()).error, '查看器暂不支持这份存档，请选择其他存档。');

      const noFingerprintMap = fakeMap(1);
      delete noFingerprintMap.sourceSha256;
      assert.equal((await makePublishRequest(rt.base, noFingerprintMap, { sourceName: 'nf.sav' })).status, 400);

      const badThumb = await makePublishRequest(rt.base, fakeMap(1), { title: 'Bad thumb' }, {
        thumb: Buffer.from('not-an-image-bytes'),
      });
      assert.equal(badThumb.status, 400);

      const crossOrigin = await makePublishRequest(rt.base, fakeMap(1), { title: 'Evil' }, {
        headers: { origin: 'https://evil.example' },
      });
      assert.equal(crossOrigin.status, 403);

      const crossSite = await makePublishRequest(rt.base, fakeMap(1), { title: 'Evil2' }, {
        headers: { 'sec-fetch-site': 'cross-site' },
      });
      assert.equal(crossSite.status, 403);

      // Inflated decompression limit (33 MiB all-zero gzip compresses to ~33 KiB)
      const bomb = gzipSync(Buffer.alloc(rt.inflatedLimitBytes + 1024 * 1024));
      const inflated = await makePublishRequest(rt.base, fakeMap(1), { title: 'Bomb' }, {
        rawPayload: bomb,
        headers: { cookie: 'tf3_lang=en' },
      });
      assert.equal(inflated.status, 413);
      assert.match((await inflated.json()).error, /decompressed map exceeds/i);

      const defaultCamera = { cx: -27.125, cy: 126.75, z: 0.625, angle: 37.5 };
      const badCamera = await makePublishRequest(rt.base, fakeMap(), {
        defaultCamera: { ...defaultCamera, z: 0 },
      }, { headers: { cookie: 'tf3_lang=en' } });
      assert.equal(badCamera.status, 400);
      assert.deepEqual(await badCamera.json(), { error: 'Invalid map details.' });

      // Valid publish & decode round-trip
      const pubRes = await makePublishRequest(rt.base, fakeMap(5), {
        title: '合同测试地图',
        author: '作者甲',
        sourceName: 'contract.sav',
        defaultCamera,
      });
      assert.equal(pubRes.status, 201);
      const created = await pubRes.json();
      assert.match(created.id, /^[A-Za-z0-9]{10}$/);
      assert.equal(created.title, '合同测试地图');
      assert.equal(created.author, '作者甲');
      assert.equal(created.stats.rail, 5);
      assert.deepEqual(created.defaultCamera, defaultCamera);
      assert.equal(created.stats.defaultCamera, undefined);
      assert.equal(created.url, '/m/' + created.id);
      assert.ok(created.ownerToken);

      const details = await (await fetch(`${rt.base}/api/maps/${created.id}`)).json();
      assert.deepEqual(details.defaultCamera, defaultCamera);
      const community = await (await fetch(rt.base + '/api/maps')).json();
      assert.deepEqual(community.maps.find(m => m.id === created.id).defaultCamera, defaultCamera);

      const dataRes = await fetch(`${rt.base}/api/maps/${created.id}/data`);
      assert.equal(dataRes.status, 200);
      const decoded = await decodeMap(new Uint8Array(await dataRes.arrayBuffer()));
      assert.equal(decoded.edges.filter(e => e[0]).length, 5);

      // Permissions: wrong token, owner PATCH (including empty title keep & empty author clear), admin DELETE
      assert.equal((await jsonReq(`/api/maps/${created.id}`, {
        method: 'PATCH',
        headers: { authorization: 'Bearer wrong-token' },
        body: { title: 'Hijack' },
      })).status, 403);

      const patchRes = await jsonReq(`/api/maps/${created.id}`, {
        method: 'PATCH',
        headers: { authorization: 'Bearer ' + created.ownerToken },
        body: { title: '   ', author: '' },
      });
      assert.equal(patchRes.status, 200);
      const patched = await patchRes.json();
      assert.equal(patched.title, '合同测试地图', 'blank title keeps previous title');
      assert.equal(patched.author, '', 'empty author clears author');

      // Admin token can unlist and delete another user's map
      const adminUnlist = await jsonReq(`/api/maps/${created.id}`, {
        method: 'PATCH',
        headers: { authorization: 'Bearer ' + ADMIN_TOKEN },
        body: { listed: false },
      });
      assert.equal(adminUnlist.status, 200);
      assert.equal((await adminUnlist.json()).listed, false);

      const adminDelete = await jsonReq(`/api/maps/${created.id}`, {
        method: 'DELETE',
        headers: { authorization: 'Bearer ' + ADMIN_TOKEN },
      });
      assert.equal(adminDelete.status, 200);
      assert.equal((await fetch(`${rt.base}/api/maps/${created.id}`)).status, 404);
      assert.equal((await fetch(`${rt.base}/api/maps/${created.id}/data`)).status, 404);
      assert.equal((await fetch(`${rt.base}/api/maps/${created.id}/thumb`)).status, 404);
    });

    test('concurrent voting, unlist race, and shared ranking (new / hot / top / legacy recommended)', async () => {
      const m1 = await (await makePublishRequest(rt.base, fakeMap(2), { title: 'Map One' })).json();
      assert.equal(m1.defaultCamera, undefined);
      const m2 = await (await makePublishRequest(rt.base, fakeMap(3), { title: 'Map Two' })).json();

      // 16 concurrent votes from distinct voters: 12 upvotes + 4 downvotes -> up=12, down=4, score=8
      const voters = Array.from({ length: 16 }, (_, i) => 'tf3v=concurrent_voter_' + String(i).padStart(8, '0'));
      const results = await Promise.all(voters.map((cookie, i) => jsonReq(`/api/maps/${m1.id}/vote`, {
        method: 'POST',
        headers: { cookie },
        body: { value: i < 12 ? 1 : -1 },
      })));
      for (const r of results) assert.equal(r.status, 200);

      // Concurrent toggle by two voters (one switches +1 -> -1, one clears -1 -> 0) -> up=11, down=4, score=7
      const [rSwitch, rClear] = await Promise.all([
        jsonReq(`/api/maps/${m1.id}/vote`, { method: 'POST', headers: { cookie: voters[0] }, body: { value: -1 } }),
        jsonReq(`/api/maps/${m1.id}/vote`, { method: 'POST', headers: { cookie: voters[12] }, body: { value: 0 } }),
      ]);
      assert.equal(rSwitch.status, 200);
      assert.equal(rClear.status, 200);

      const afterVotes = await (await fetch(`${rt.base}/api/maps/${m1.id}`, { headers: { cookie: voters[0] } })).json();
      assert.deepEqual([afterVotes.up, afterVotes.down, afterVotes.score, afterVotes.myVote], [11, 4, 7, -1]);

      // Verify ranking across top, hot, new, recommended and single-query myVote inclusion
      const top = await (await fetch(rt.base + '/api/maps?sort=top', { headers: { cookie: voters[1] } })).json();
      assert.equal(top.maps[0].id, m1.id);
      assert.equal(top.maps[0].myVote, 1);

      const hot = await (await fetch(rt.base + '/api/maps?sort=hot')).json();
      assert.equal(hot.maps[0].id, m1.id);

      const rec = await (await fetch(rt.base + '/api/maps?sort=recommended')).json();
      const newest = await (await fetch(rt.base + '/api/maps?sort=new')).json();
      assert.deepEqual(rec.maps.map(m => m.id), newest.maps.map(m => m.id));

      // Concurrent vote + unlist race on m2
      const raceVoters = Array.from({ length: 6 }, (_, i) => 'tf3v=race_voter_id_' + String(i).padStart(10, '0'));
      const raceResponses = await Promise.all([
        ...raceVoters.map(cookie => jsonReq(`/api/maps/${m2.id}/vote`, {
          method: 'POST',
          headers: { cookie },
          body: { value: 1 },
        })),
        jsonReq(`/api/maps/${m2.id}`, {
          method: 'PATCH',
          headers: { authorization: 'Bearer ' + m2.ownerToken },
          body: { listed: false },
        }),
      ]);
      const unlistRes = raceResponses.at(-1);
      assert.equal(unlistRes.status, 200);
      for (const r of raceResponses.slice(0, -1)) {
        assert.ok(r.status === 200 || r.status === 400, `unexpected race vote status ${r.status}`);
      }
      // After unlisting, any further vote or unvote must fail with 400 and DB tally stays consistent
      assert.equal((await jsonReq(`/api/maps/${m2.id}/vote`, {
        method: 'POST',
        headers: { cookie: raceVoters[0] },
        body: { value: 1 },
      })).status, 400);
      const finalM2 = await (await fetch(`${rt.base}/api/maps/${m2.id}`)).json();
      const dbVoteCount = await rt.countVotes(m2.id);
      assert.equal(finalM2.up, dbVoteCount.up);
      assert.equal(finalM2.down, dbVoteCount.down);
    });

    test('legacy data compatibility (no fingerprint, old owner hash, empty hash, missing thumb, historical traffic)', async () => {
      const legacyId = 'Legacy0001';
      const legacyToken = 'legacy-owner-token-123456';
      const emptyHashId = 'Legacy0002';
      const legacyMap = fakeMap(3);
      delete legacyMap.sourceSha256;
      const legacyPayload = await encodeMap(legacyMap, { sourceName: 'legacy.sav' });

      await rt.seedLegacy({
        maps: [
          {
            id: legacyId,
            title: 'Legacy Map',
            author: 'Old Player',
            source_name: 'legacy.sav',
            owner_hash: sha256(legacyToken),
            listed: 1,
            created_at: 1700000000000,
            bytes: legacyPayload.length,
            stats: JSON.stringify({ cities: 2, industries: 1, rail: 3, road: 2, game: 604 }),
            up: 0,
            down: 0,
          },
          {
            id: emptyHashId,
            title: 'No Owner Hash',
            author: '',
            source_name: 'anon.sav',
            owner_hash: '',
            listed: 1,
            created_at: 1700000001000,
            bytes: legacyPayload.length,
            stats: JSON.stringify({ cities: 2, industries: 1, rail: 3, road: 2, game: 604 }),
            up: 0,
            down: 0,
          },
        ],
        blobs: [{ id: legacyId, payload: legacyPayload }],
        trafficDaily: [
          { day: '2026-11-20', map_id: legacyId, visitors: 5, views: 12, last_seen: 1700000000000 },
        ],
      });

      // Legacy map without sourceSha256 opens and decodes cleanly; missing thumb returns 404
      const metaRes = await fetch(`${rt.base}/api/maps/${legacyId}`);
      assert.equal(metaRes.status, 200);
      assert.equal((await metaRes.json()).title, 'Legacy Map');
      const dataRes = await fetch(`${rt.base}/api/maps/${legacyId}/data`);
      assert.equal(dataRes.status, 200);
      const decoded = await decodeMap(new Uint8Array(await dataRes.arrayBuffer()));
      assert.equal(decoded.sourceSha256, undefined);
      assert.equal((await fetch(`${rt.base}/api/maps/${legacyId}/thumb`)).status, 404);

      // Empty owner_hash must reject arbitrary Bearer token with 403 (never 500 timingSafeEqual crash)
      assert.equal((await jsonReq(`/api/maps/${emptyHashId}`, {
        method: 'PATCH',
        headers: { authorization: 'Bearer some-token' },
        body: { title: 'Nope' },
      })).status, 403);
      // Admin token can still manage empty owner_hash map
      assert.equal((await jsonReq(`/api/maps/${emptyHashId}`, {
        method: 'DELETE',
        headers: { authorization: 'Bearer ' + ADMIN_TOKEN },
      })).status, 200);

      // Legacy owner token works on PATCH
      const renamed = await jsonReq(`/api/maps/${legacyId}`, {
        method: 'PATCH',
        headers: { authorization: 'Bearer ' + legacyToken },
        body: { title: 'Legacy Renamed' },
      });
      assert.equal(renamed.status, 200);
      assert.equal((await renamed.json()).title, 'Legacy Renamed');

      // Legacy and typed visit analytics preserve historical rows and deduplicate properly
      const visitor = 'a'.repeat(32);
      const sha = 'cd'.repeat(32);
      for (const body of [
        { visitor, map: '' },
        { visitor, map: legacyId },
        { visitor, map: legacyId },
        { visitor, type: 'community_open' },
        { visitor, type: 'local_open', sourceSha256: sha },
        { visitor, type: 'local_open', sourceSha256: sha },
      ]) {
        assert.equal((await jsonReq('/api/visit', { method: 'POST', body })).status, 204);
      }
      const traffic = await rt.readTraffic();
      const hist = traffic.find(r => r.day === '2026-11-20' && r.map_id === legacyId);
      assert.deepEqual([hist?.visitors, hist?.views], [5, 12], 'historical traffic preserved');
      const todayMap = traffic.find(r => r.day !== '2026-11-20' && r.map_id === legacyId);
      assert.deepEqual([todayMap?.visitors, todayMap?.views], [1, 2]);
      const todaySave = traffic.find(r => r.map_id === '@sav:' + sha);
      assert.deepEqual([todaySave?.visitors, todaySave?.views], [1, 2]);
    });

    test('caching headers, conditional ETag 304, HEAD requests, and static asset cache policies', async () => {
      const m = await (await makePublishRequest(rt.base, fakeMap(2), { title: 'Cache Map' })).json();

      for (const [suffix, expectedCache] of [['/data', 'private, no-cache'], ['/thumb', 'public, no-cache']]) {
        const first = await fetch(`${rt.base}/api/maps/${m.id}${suffix}`);
        assert.equal(first.status, 200);
        assert.equal(first.headers.get('cache-control'), expectedCache);
        assert.equal(first.headers.get('x-robots-tag'), 'noindex');
        const etag = first.headers.get('etag');
        assert.ok(etag, `missing ETag for ${suffix}`);
        const bytes = await first.arrayBuffer();
        assert.ok(bytes.byteLength > 0);

        const hit = await fetch(`${rt.base}/api/maps/${m.id}${suffix}`, {
          headers: { 'If-None-Match': `"stale", ${etag}` },
        });
        assert.equal(hit.status, 304);
        assert.equal(await hit.text(), '');

        const head = await fetch(`${rt.base}/api/maps/${m.id}${suffix}`, { method: 'HEAD' });
        assert.equal(head.status, 200);
        assert.equal(Number(head.headers.get('content-length')), bytes.byteLength);
        assert.equal(await head.text(), '');
      }

      // Static SVG and catalog cache rules + immutable bundle
      const svg = await fetch(rt.base + '/assets/landscape/svg/lighthouse.svg');
      assert.equal(svg.status, 200);
      assert.equal(svg.headers.get('cache-control'), 'public, max-age=3600');

      const catalog = await fetch(rt.base + '/assets/catalog.json');
      assert.equal(catalog.status, 200);
      assert.equal(catalog.headers.get('cache-control'), 'no-cache');

      const homeHtml = await (await fetch(rt.base + '/')).text();
      assert.doesNotMatch(homeHtml, /<link\b[^>]*rel="icon"[^>]*\.svg/i);
      assert.match(homeHtml, /rel="icon" href="\/favicon\.ico" type="image\/x-icon" sizes="16x16 32x32"/);
      assert.match(homeHtml, /rel="icon" href="\/favicon\.png" type="image\/png" sizes="96x96"/);
      for (const [file, mime] of [
        ['logo.svg', /^image\/svg\+xml/],
        ['favicon.png', /^image\/png/],
        ['favicon.ico', /^image\/(x-icon|vnd\.microsoft\.icon)/],
      ]) {
        const icon = await fetch(rt.base + '/' + file);
        assert.equal(icon.status, 200, file);
        assert.match(icon.headers.get('content-type'), mime, file);
        await icon.arrayBuffer();
      }
      const bundleMatch = homeHtml.match(/src="(\/bundle\/[^"]+\.js)"/);
      assert.ok(bundleMatch, 'built bundle script should be referenced in home HTML');
      const bundle = await fetch(rt.base + bundleMatch[1]);
      assert.equal(bundle.status, 200);
      assert.equal(bundle.headers.get('cache-control'), 'public, max-age=31536000, immutable');

      // Internal app-shell paths redirect 308 to /
      const shellRedirect = await fetch(rt.base + '/app-shell.html', { redirect: 'manual' });
      assert.equal(shellRedirect.status, 308);
      assert.equal(shellRedirect.headers.get('location'), rt.base + '/');
    });

    test('bilingual HTML shells, OG/SEO metadata, localized errors, robots, and sitemap', async () => {
      const m = await (await makePublishRequest(rt.base, fakeMap(2), {
        title: '双语测试地图',
        author: 'Bob',
      })).json();

      // Chinese via cookie
      const zhHome = await fetch(rt.base + '/', { headers: { cookie: 'tf3_lang=zh-CN' } });
      assert.equal(zhHome.status, 200);
      assert.equal(zhHome.headers.get('vary'), 'Cookie');
      assert.match(await zhHome.text(), /<html lang="zh-CN">[\s\S]*<title>狂热运输3存档查看器<\/title>/);

      const zhShare = await (await fetch(`${rt.base}/m/${m.id}`, { headers: { cookie: 'tf3_lang=zh-CN' } })).text();
      assert.match(zhShare, /og:locale" content="zh_CN"/);
      assert.match(zhShare, /2 座城市/);

      const zhErr = await jsonReq(`/api/maps/${m.id}/vote`, {
        method: 'POST',
        headers: { cookie: 'tf3_lang=zh-CN' },
        body: { value: 99 },
      });
      assert.equal(zhErr.status, 400);
      assert.equal((await zhErr.json()).error, '投票值无效');

      // English via cookie
      const enHome = await fetch(rt.base + '/', { headers: { cookie: 'tf3_lang=en' } });
      assert.equal(enHome.status, 200);
      assert.equal(enHome.headers.get('vary'), 'Cookie');
      assert.match(await enHome.text(), /<html lang="en">[\s\S]*<title>Transport Fever 3 Save Viewer<\/title>/);

      const enShare = await (await fetch(`${rt.base}/m/${m.id}`, { headers: { cookie: 'tf3_lang=en' } })).text();
      assert.match(enShare, /og:locale" content="en_US"/);
      assert.match(enShare, /2 cities and 1 industry\. By Bob\./);

      const enErr = await jsonReq(`/api/maps/${m.id}/vote`, {
        method: 'POST',
        headers: { cookie: 'tf3_lang=en' },
        body: { value: 99 },
      });
      assert.equal(enErr.status, 400);
      assert.equal((await enErr.json()).error, 'Invalid vote.');

      // Robots & sitemap honor request host and ignore x-forwarded-host
      const robots = await (await fetch(rt.base + '/robots.txt', {
        headers: { 'x-forwarded-host': 'spoofed.invalid' },
      })).text();
      assert.ok(robots.includes('Sitemap: ' + rt.base + '/sitemap.xml'));
      assert.ok(!robots.includes('spoofed.invalid'));

      const sitemap = await (await fetch(rt.base + '/sitemap.xml')).text();
      assert.ok(sitemap.includes(`<loc>${rt.base}/m/${m.id}</loc>`));
    });
  });
}

// ---- 1. Node runtime harness ----
defineContractSuite('Node SQLite + disk', async (limits = {}) => {
  const dir = await mkdtemp(join(tmpdir(), 'tf3-contract-node-'));
  const server = createNodeServer({
    rootDir: ROOT,
    dataDir: dir,
    adminToken: ADMIN_TOKEN,
    maxUploadBytes: 16 * 1048576,
    maxInflatedBytes: 32 * 1048576,
    englishHosts: 'localhost',
    indexableHosts: '*',
    ...limits,
  });
  await new Promise(ok => server.listen(0, '127.0.0.1', ok));
  const base = 'http://127.0.0.1:' + server.address().port;

  return {
    base,
    inflatedLimitBytes: 32 * 1048576,
    async seedLegacy({ maps, blobs, trafficDaily }) {
      const db = new DatabaseSync(join(dir, 'app.db'));
      try {
        const insMap = db.prepare(`INSERT INTO maps (id, title, author, source_name, owner_hash, listed, created_at, bytes, stats, up, down)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
        for (const m of maps) {
          insMap.run(m.id, m.title, m.author, m.source_name, m.owner_hash, m.listed, m.created_at, m.bytes, m.stats, m.up, m.down);
        }
        const insTraffic = db.prepare('INSERT INTO traffic_daily VALUES (?, ?, ?, ?, ?)');
        for (const t of trafficDaily) insTraffic.run(t.day, t.map_id, t.visitors, t.views, t.last_seen);
      } finally {
        db.close();
      }
      for (const b of blobs) {
        await writeFile(join(dir, 'maps', b.id + '.tf3map'), b.payload);
      }
    },
    async countVotes(id) {
      const db = new DatabaseSync(join(dir, 'app.db'), { readOnly: true });
      try {
        const up = db.prepare('SELECT count(*) AS n FROM votes WHERE map_id = ? AND value = 1').get(id).n;
        const down = db.prepare('SELECT count(*) AS n FROM votes WHERE map_id = ? AND value = -1').get(id).n;
        return { up, down };
      } finally {
        db.close();
      }
    },
    async readTraffic() {
      const db = new DatabaseSync(join(dir, 'app.db'), { readOnly: true });
      try {
        return db.prepare('SELECT day, map_id, visitors, views FROM traffic_daily').all();
      } finally {
        db.close();
      }
    },
    async close() {
      await new Promise(ok => server.close(ok));
      await rm(dir, { recursive: true, force: true });
    },
  };
});

// ---- 2. Node partial write failure & atomic exclusive blob tests ----
describe('partial write failures and atomic create-only blobs (Node SQLite + disk)', () => {
  test('createNodeBlobs installs atomically only when absent and survives concurrent same-ID writes', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'tf3-blobs-node-'));
    try {
      const blobs = createNodeBlobs(dir);
      const bytesA = Buffer.from('payload-A');
      const bytesB = Buffer.from('payload-B-longer');
      assert.equal(await blobs.putMap('SameId0001', bytesA), true);
      assert.equal(await blobs.putMap('SameId0001', bytesB), false, 'second putMap for same ID must not overwrite');
      assert.deepEqual(await readFile(join(dir, 'maps', 'SameId0001.tf3map')), bytesA);

      const thumbA = Buffer.from('RIFF1111WEBPaaaa');
      const thumbB = Buffer.from('RIFF2222WEBPbbbb');
      assert.equal(await blobs.putThumb('SameId0001', thumbA, 'image/webp'), true);
      assert.equal(await blobs.putThumb('SameId0001', thumbB, 'image/webp'), false, 'second putThumb for same ID must not overwrite');
      assert.deepEqual(await readFile(join(dir, 'maps', 'SameId0001.webp')), thumbA);

      // Concurrent writes for the same ID: exactly one wins, file matches winner, no leftover .tmp files
      const cA = Buffer.from('concurrent-winner-A'.repeat(256));
      const cB = Buffer.from('concurrent-winner-B'.repeat(256));
      const results = await Promise.all([blobs.putMap('RaceId0001', cA), blobs.putMap('RaceId0001', cB)]);
      assert.deepEqual(results.slice().sort(), [false, true]);
      const installed = await readFile(join(dir, 'maps', 'RaceId0001.tf3map'));
      assert.ok(installed.equals(results[0] ? cA : cB));
      assert.deepEqual(readdirSync(join(dir, 'maps')).filter(f => f.includes('.tmp.')), []);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test('ENOTSUP hard-link fallback cleans partial file on ENOSPC for both map and thumb, succeeds on retry, and preserves existing file on EEXIST', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'tf3-blobs-fallback-'));
    try {
      let failEnospc = true;
      const blobs = createNodeBlobs(dir, {
        async link() {
          const err = new Error('operation not supported on socket');
          err.code = 'ENOTSUP';
          throw err;
        },
        async open(path, flags) {
          const fh = await open(path, flags);
          if (!failEnospc || flags !== 'wx') return fh;
          return {
            async writeFile(bytes) {
              // Simulate partial 2-byte write followed by ENOSPC.
              await fh.write(bytes, 0, Math.min(2, bytes.length), 0);
              const err = new Error('no space left on device');
              err.code = 'ENOSPC';
              throw err;
            },
            close: () => fh.close(),
          };
        },
      });

      const cases = [
        { kind: 'map', id: 'EnospcMp01', file: 'EnospcMp01.tf3map', bytes: Buffer.from('full-map-payload'), put: (id, b) => blobs.putMap(id, b) },
        { kind: 'thumb', id: 'EnospcTh01', file: 'EnospcTh01.webp', bytes: Buffer.from('RIFF1234WEBPfull'), put: (id, b) => blobs.putThumb(id, b, 'image/webp') },
      ];

      for (const c of cases) {
        const target = join(dir, 'maps', c.file);
        // 1. Partial 2-byte write throws ENOSPC -> rejects and removes our partial file
        failEnospc = true;
        await assert.rejects(() => c.put(c.id, c.bytes), err => err?.code === 'ENOSPC');
        assert.equal(existsSync(target), false, `${c.kind} partial file must be removed after ENOSPC`);

        // 2. Space recovers -> retry for the same ID succeeds and installs full bytes
        failEnospc = false;
        assert.equal(await c.put(c.id, c.bytes), true, `${c.kind} retry must succeed after recovery`);
        assert.deepEqual(await readFile(target), c.bytes);

        // 3. Subsequent write for the same ID hits EEXIST -> returns false and preserves original bytes
        failEnospc = true;
        assert.equal(await c.put(c.id, Buffer.from('overwrite-attempt')), false, `${c.kind} EEXIST must return false`);
        assert.deepEqual(await readFile(target), c.bytes, `${c.kind} original file must stay intact on EEXIST`);
      }

      assert.deepEqual(readdirSync(join(dir, 'maps')).filter(f => f.includes('.tmp.')), []);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test('rolls back staged blobs on failure, recovers 201+ownerToken after committed timeout, rejects same-ID collision from another owner, and protects concurrent/orphan files', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'tf3-fault-node-'));
    let fault = null;
    let forcedId = null;
    let lastId = null;
    let skipExistsForId = null;

    const server = createNodeServer({
      rootDir: ROOT,
      dataDir: dir,
      adminToken: ADMIN_TOKEN,
      generateId() {
        const id = forcedId || ('Fault' + String(Math.floor(Math.random() * 1e5)).padStart(5, '0'));
        lastId = id;
        return id;
      },
      wrapBlobs(base) {
        return {
          ...base,
          async putThumb(id, thumb, type) {
            if (fault === 'fail-thumb') throw new Error('injected thumb disk failure');
            return base.putThumb(id, thumb, type);
          },
        };
      },
      wrapStore(base, db) {
        return {
          ...base,
          mapExists(id) {
            if (skipExistsForId && id === skipExistsForId) return false;
            return base.mapExists(id);
          },
          insertMap(item) {
            if (fault === 'fail-db-insert') throw new Error('injected sqlite insert failure');
            if (fault === 'fail-db-after-commit') {
              base.insertMap(item);
              throw new Error('simulated post-commit timeout');
            }
            return base.insertMap(item);
          },
          castVote(id, voter, value, now) {
            if (fault === 'fail-vote-tally') {
              db.exec('BEGIN IMMEDIATE');
              try {
                db.prepare(`INSERT INTO votes (map_id, voter, value, created_at) VALUES (?, ?, ?, ?)
                  ON CONFLICT(map_id, voter) DO UPDATE SET value = excluded.value, created_at = excluded.created_at`).run(id, voter, value, now);
                throw new Error('injected tally failure');
              } catch (err) {
                db.exec('ROLLBACK');
                throw err;
              }
            }
            return base.castVote(id, voter, value, now);
          },
        };
      },
    });
    await new Promise(ok => server.listen(0, '127.0.0.1', ok));
    const base = 'http://127.0.0.1:' + server.address().port;

    try {
      // A: Thumb write fails -> map blob must be cleaned up
      fault = 'fail-thumb';
      assert.equal((await makePublishRequest(base, fakeMap(1), { title: 'Thumb Fail' })).status, 500);
      assert.equal(existsSync(join(dir, 'maps', lastId + '.tf3map')), false, 'staged map file cleaned up');
      assert.equal(existsSync(join(dir, 'maps', lastId + '.webp')), false);

      // B: DB insert fails before commit -> both map and thumb blobs must be cleaned up
      fault = 'fail-db-insert';
      assert.equal((await makePublishRequest(base, fakeMap(1), { title: 'DB Fail' })).status, 500);
      assert.equal(existsSync(join(dir, 'maps', lastId + '.tf3map')), false, 'map file cleaned up on DB failure');
      assert.equal(existsSync(join(dir, 'maps', lastId + '.webp')), false, 'thumb file cleaned up on DB failure');

      // C1: DB insert throws AFTER committing OUR row -> recovers 201 with valid ownerToken and zero duplicates
      fault = 'fail-db-after-commit';
      const recoveredRes = await makePublishRequest(base, fakeMap(2), { title: 'DB Timeout Committed' });
      assert.equal(recoveredRes.status, 201, 'committed insert error should recover 201 with ownerToken');
      const recovered = await recoveredRes.json();
      assert.equal(recovered.id, lastId);
      assert.ok(recovered.ownerToken);
      assert.equal(existsSync(join(dir, 'maps', recovered.id + '.tf3map')), true, 'committed map blob preserved');
      assert.equal(existsSync(join(dir, 'maps', recovered.id + '.webp')), true, 'committed thumb blob preserved');
      assert.equal((await fetch(`${base}/api/maps/${recovered.id}/data`)).status, 200);

      // Verify returned ownerToken can edit/unlist and delete, and DB has no duplicate rows
      fault = null;
      const editRes = await fetch(`${base}/api/maps/${recovered.id}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json', authorization: 'Bearer ' + recovered.ownerToken },
        body: JSON.stringify({ title: 'Recovered & Edited', listed: false }),
      });
      assert.equal(editRes.status, 200);
      const edited = await editRes.json();
      assert.equal(edited.title, 'Recovered & Edited');
      assert.equal(edited.listed, false);
      {
        const db = new DatabaseSync(join(dir, 'app.db'), { readOnly: true });
        try {
          assert.equal(db.prepare('SELECT count(*) AS n FROM maps WHERE id = ?').get(recovered.id).n, 1);
          assert.equal(db.prepare('SELECT count(*) AS n FROM maps').get().n, 1);
        } finally { db.close(); }
      }
      assert.equal((await fetch(`${base}/api/maps/${recovered.id}`, {
        method: 'DELETE',
        headers: { authorization: 'Bearer ' + recovered.ownerToken },
      })).status, 200);

      // C2: DB insert collides with ANOTHER owner's existing row for the same ID -> must NOT return 201!
      const otherOwnerId = 'OtherOwn01';
      {
        const db = new DatabaseSync(join(dir, 'app.db'));
        try {
          db.prepare(`INSERT INTO maps (id, title, author, source_name, owner_hash, listed, created_at, bytes, stats)
            VALUES (?, ?, ?, ?, ?, 1, ?, 123, '{}')`).run(
            otherOwnerId, 'Original Owner Map', 'Alice', 'orig.sav', sha256('original-owner-secret'), 1700000000000,
          );
        } finally { db.close(); }
      }
      forcedId = otherOwnerId;
      skipExistsForId = otherOwnerId;
      const collideRes = await makePublishRequest(base, fakeMap(1), { title: 'Colliding Publish' });
      forcedId = null;
      skipExistsForId = null;
      assert.equal(collideRes.status, 500, 'same ID owned by different owner must never return 201');
      const collideJson = await collideRes.json();
      assert.equal(collideJson.ownerToken, undefined);
      assert.equal(existsSync(join(dir, 'maps', otherOwnerId + '.tf3map')), false, 'staged map file cleaned up');
      assert.equal(existsSync(join(dir, 'maps', otherOwnerId + '.webp')), false, 'staged thumb file cleaned up');
      const origCheck = await (await fetch(`${base}/api/maps/${otherOwnerId}`)).json();
      assert.equal(origCheck.title, 'Original Owner Map', 'original DB row remains intact');

      // D: Concurrent same-ID HTTP publishes -> 1 succeeds (201), 1 rejects (503), winner's files untouched
      forcedId = 'RaceHttp01';
      const [r1, r2] = await Promise.all([
        makePublishRequest(base, fakeMap(3), { title: 'Concurrent A' }),
        makePublishRequest(base, fakeMap(7), { title: 'Concurrent B' }),
      ]);
      forcedId = null;
      assert.deepEqual([r1.status, r2.status].sort((a, b) => a - b), [201, 503]);
      const winner = await (r1.status === 201 ? r1 : r2).json();
      const winnerRails = winner.title === 'Concurrent A' ? 3 : 7;
      const winnerDecoded = await decodeMap(new Uint8Array(await (await fetch(`${base}/api/maps/${winner.id}/data`)).arrayBuffer()));
      assert.equal(winnerDecoded.edges.filter(e => e[0]).length, winnerRails, 'winner map file not overwritten or deleted');
      assert.equal((await fetch(`${base}/api/maps/${winner.id}/thumb`)).status, 200, 'winner thumb file intact');

      // E: Pre-existing orphan files on disk must neither be overwritten nor deleted on collision
      const orphanMapBytes = Buffer.from('legacy-orphan-map-bytes');
      await writeFile(join(dir, 'maps', 'OrphanMp01.tf3map'), orphanMapBytes);
      forcedId = 'OrphanMp01';
      assert.equal((await makePublishRequest(base, fakeMap(1), { title: 'Collide Orphan Map' })).status, 503);
      forcedId = null;
      assert.deepEqual(await readFile(join(dir, 'maps', 'OrphanMp01.tf3map')), orphanMapBytes, 'orphan map untouched');

      const orphanThumbBytes = Buffer.from('RIFF1234WEBPorphan');
      await writeFile(join(dir, 'maps', 'OrphanTh01.webp'), orphanThumbBytes);
      forcedId = 'OrphanTh01';
      assert.equal((await makePublishRequest(base, fakeMap(1), { title: 'Collide Orphan Thumb' })).status, 503);
      forcedId = null;
      assert.equal(existsSync(join(dir, 'maps', 'OrphanTh01.tf3map')), false, 'newly staged map rolled back');
      assert.deepEqual(await readFile(join(dir, 'maps', 'OrphanTh01.webp')), orphanThumbBytes, 'orphan thumb untouched');

      // F: Vote failure mid-transaction rolls back votes table cleanly
      const live = await (await makePublishRequest(base, fakeMap(1), { title: 'Vote Rollback' })).json();
      fault = 'fail-vote-tally';
      assert.equal((await fetch(`${base}/api/maps/${live.id}/vote`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', cookie: 'tf3v=rollback_voter_aaaaaaaaaaa' },
        body: JSON.stringify({ value: 1 }),
      })).status, 500);
      fault = null;
      const check = await (await fetch(`${base}/api/maps/${live.id}`, {
        headers: { cookie: 'tf3v=rollback_voter_aaaaaaaaaaa' },
      })).json();
      assert.deepEqual([check.up, check.down, check.myVote], [0, 0, 0]);
    } finally {
      await new Promise(ok => server.close(ok));
      await rm(dir, { recursive: true, force: true });
    }
  });
});

// ---- 3. Cloudflare workerd runtime harness (locked miniflare + real built dist/cloudflare/worker.mjs) ----
const builtWorker = join(ROOT, 'dist/cloudflare/worker.mjs');
const builtAssets = join(ROOT, 'dist/cloudflare/assets');
const schemaPath = join(ROOT, 'deploy/cloudflare/schema.sql');

assert.ok(existsSync(builtWorker), 'Missing dist/cloudflare/worker.mjs — run `npm run build && npm run build:cloudflare` first');
assert.ok(existsSync(builtAssets), 'Missing dist/cloudflare/assets — run `npm run build && npm run build:cloudflare` first');

const toMiniflareOpts = opts => (convertV4MiniflareOptions ? convertV4MiniflareOptions(opts) : opts);
const schemaStatements = parseSqlStatements(readFileSync(schemaPath, 'utf8'));

async function initD1(d1) {
  for (const stmt of schemaStatements) {
    await d1.prepare(stmt).run();
  }
}

defineContractSuite('Cloudflare workerd + D1 + R2 + Static Assets', async (limits = {}) => {
  const mf = new Miniflare(toMiniflareOpts({
    modules: true,
    scriptPath: builtWorker,
    compatibilityDate: '2026-11-28',
    compatibilityFlags: ['nodejs_compat'],
    d1Databases: { DB: 'tf3-contract-d1' },
    r2Buckets: { MAPS: 'tf3-contract-r2' },
    assets: {
      directory: builtAssets,
      binding: 'ASSETS',
      routerConfig: {
        has_user_worker: true,
      },
      run_worker_first: [
        '/', '/api/*', '/healthz', '/m/*', '/local', '/mine', '/community',
        '/robots.txt', '/sitemap*', '/app-shell*', '/index*',
      ],
      assetConfig: {
        html_handling: 'none',
        not_found_handling: 'none',
      },
    },
    bindings: {
      ADMIN_TOKEN,
      INDEXABLE_HOSTS: '*',
      DEFAULT_LANGUAGE: 'en',
      PUBLISH_PER_HOUR: String(limits.publishPerHour ?? ''),
      VOTES_PER_HOUR: String(limits.votesPerHour ?? ''),
    },
  }));
  const url = await mf.ready;
  const d1 = await mf.getD1Database('DB');
  const r2 = await mf.getR2Bucket('MAPS');
  await initD1(d1);

  return {
    base: url.origin,
    inflatedLimitBytes: 32 * 1048576,
    async seedLegacy({ maps, blobs, trafficDaily }) {
      for (const m of maps) {
        await d1.prepare(`INSERT INTO maps (id, title, author, source_name, owner_hash, listed, created_at, bytes, stats, up, down)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).bind(
          m.id, m.title, m.author, m.source_name, m.owner_hash, m.listed, m.created_at, m.bytes, m.stats, m.up, m.down,
        ).run();
      }
      for (const t of trafficDaily) {
        await d1.prepare('INSERT INTO traffic_daily VALUES (?, ?, ?, ?, ?)').bind(
          t.day, t.map_id, t.visitors, t.views, t.last_seen,
        ).run();
      }
      for (const b of blobs) {
        await r2.put('maps/' + b.id + '.tf3map', b.payload, { httpMetadata: { contentType: 'application/octet-stream' } });
      }
    },
    async countVotes(id) {
      const up = (await d1.prepare('SELECT count(*) AS n FROM votes WHERE map_id = ? AND value = 1').bind(id).first()).n;
      const down = (await d1.prepare('SELECT count(*) AS n FROM votes WHERE map_id = ? AND value = -1').bind(id).first()).n;
      return { up, down };
    },
    async readTraffic() {
      return (await d1.prepare('SELECT day, map_id, visitors, views FROM traffic_daily').all()).results;
    },
    async readRateKeys() {
      const { results } = await d1.prepare('SELECT key FROM rate_limits ORDER BY key').all();
      return results.map(row => row.key);
    },
    async close() {
      await mf.dispose();
    },
  };
});

// ---- 4. workerd partial write failure, post-commit recovery, deferred R2 cron cleanup, preview host & ads.txt protection ----
describe('Cloudflare workerd partial failures, cron GC, preview noindex & ads.txt protection', () => {
  test('handles R2/D1 partial failures, 201 recovery on post-commit timeout, same-ID collision rejection, scheduled() removed_maps cleanup, preview host noindex, and /ads.txt passthrough', async () => {
    const scratch = await mkdtemp(join(tmpdir(), 'tf3-workerd-fault-'));
    const assetsCopy = join(scratch, 'assets');
    await cp(builtAssets, assetsCopy, { recursive: true });
    const adsLine = 'google.com, pub-0000000000000000, DIRECT, f08c47fec0942fa0\n';
    await writeFile(join(assetsCopy, 'ads.txt'), adsLine);

    const workerCode = await readFile(builtWorker, 'utf8');
    const harnessCode = `
      import worker, { createWorkerApp, createD1Store, createR2Blobs } from './worker.mjs';
      export default {
        async fetch(request, env) {
          const url = new URL(request.url);
          if (url.pathname === '/__test__/scheduled') {
            const failedQueue = { getByName() { throw new Error('simulated queue wake failure'); } };
            await worker.scheduled({}, { ...env, PUBLISH_QUEUE: failedQueue });
            return Response.json({ ok: true });
          }
          const fault = request.headers.get('x-test-fault');
          const forcedId = request.headers.get('x-test-id');
          const skipExists = request.headers.get('x-test-skip-exists') === '1';
          if (!fault && !forcedId) return worker.fetch(request, env);

          const baseStore = createD1Store(env.DB);
          const baseBlobs = createR2Blobs(env.MAPS);
          const store = {
            ...baseStore,
            async mapExists(id) {
              if (skipExists && id === forcedId) return false;
              return baseStore.mapExists(id);
            },
            async insertMap(item) {
              if (fault === 'fail-db-insert') throw new Error('injected D1 insert failure');
              if (fault === 'fail-db-after-commit') {
                await baseStore.insertMap(item);
                throw new Error('simulated D1 timeout after commit');
              }
              return baseStore.insertMap(item);
            },
            async castVote(id, voter, value, now) {
              if (fault === 'fail-vote-batch') {
                // Invalid second statement in D1 batch forces atomic rollback of the whole batch.
                await env.DB.batch([
                  env.DB.prepare('INSERT INTO votes (map_id, voter, value, created_at) VALUES (?, ?, ?, ?) ON CONFLICT(map_id, voter) DO UPDATE SET value = excluded.value, created_at = excluded.created_at').bind(id, voter, value, now),
                  env.DB.prepare('UPDATE nonexistent_table_force_rollback SET x = 1'),
                ]);
              }
              return baseStore.castVote(id, voter, value, now);
            },
          };
          const blobs = {
            ...baseBlobs,
            async putThumb(id, thumb, type) {
              if (fault === 'fail-thumb') throw new Error('injected R2 thumb failure');
              return baseBlobs.putThumb(id, thumb, type);
            },
            async delete(id, kinds) {
              if (fault === 'fail-r2-delete') throw new Error('injected R2 delete failure');
              return baseBlobs.delete(id, kinds);
            },
          };
          const app = createWorkerApp(env, {
            store,
            blobs,
            appOptions: forcedId ? { generateId: () => forcedId } : {},
          });
          return app.fetch(request);
        },
      };
    `;

    const mf = new Miniflare(toMiniflareOpts({
      modulesRoot: scratch,
      modules: [
        { type: 'ESModule', path: join(scratch, 'harness.mjs'), contents: harnessCode },
        { type: 'ESModule', path: join(scratch, 'worker.mjs'), contents: workerCode },
      ],
      compatibilityDate: '2026-11-28',
      compatibilityFlags: ['nodejs_compat'],
      d1Databases: { DB: 'tf3-fault-d1' },
      r2Buckets: { MAPS: 'tf3-fault-r2' },
      assets: {
        directory: assetsCopy,
        binding: 'ASSETS',
        routerConfig: {
          has_user_worker: true,
        },
        run_worker_first: [
          '/', '/api/*', '/healthz', '/m/*', '/local', '/mine', '/community',
          '/robots.txt', '/sitemap*', '/app-shell*', '/index*',
        ],
        assetConfig: { html_handling: 'none', not_found_handling: 'none' },
      },
      bindings: {
        ADMIN_TOKEN,
        INDEXABLE_HOSTS: 'maps.example.com',
      },
    }));

    try {
      const readyUrl = await mf.ready;
      const d1 = await mf.getD1Database('DB');
      const r2 = await mf.getR2Bucket('MAPS');
      await initD1(d1);

      // 1. Preview host vs production host (maps.example.com) & ads.txt protection
      const previewRobots = await mf.dispatchFetch('https://tfmapviewer-en-preview.workers.dev/robots.txt');
      assert.equal(await previewRobots.text(), 'User-agent: *\nDisallow: /\n');
      const previewHome = await mf.dispatchFetch('https://tfmapviewer-en-preview.workers.dev/');
      assert.equal(previewHome.headers.get('x-robots-tag'), 'noindex');
      assert.equal((await mf.dispatchFetch('https://tfmapviewer-en-preview.workers.dev/sitemap.xml')).status, 404);

      const prodRobots = await mf.dispatchFetch('https://maps.example.com/robots.txt');
      assert.equal(await prodRobots.text(), 'User-agent: *\nAllow: /\nSitemap: https://maps.example.com/sitemap.xml\n');
      const prodHome = await mf.dispatchFetch('https://maps.example.com/');
      assert.equal(prodHome.headers.get('x-robots-tag'), null);
      assert.match(await prodHome.text(), /<html lang="en">/);

      // /ads.txt is served unmodified (outside run_worker_first and never blocked by Worker)
      const ads = await fetch(readyUrl.origin + '/ads.txt');
      assert.equal(ads.status, 200);
      assert.match(ads.headers.get('content-type') || '', /text\/plain/);
      assert.equal(await ads.text(), adsLine);

      // 2. Partial write failure A: R2 thumb put fails -> map R2 object rolled back
      const payload = await encodeMap(fakeMap(1), { sourceName: 'w.sav' });
      const body = buildPublishBody({ title: 'W Fault' }, WEBP_1X1, payload);
      const failThumb = await fetch(readyUrl.origin + '/api/maps', {
        method: 'POST',
        headers: { 'x-test-fault': 'fail-thumb', 'x-test-id': 'WFault0001' },
        body,
      });
      assert.equal(failThumb.status, 500);
      assert.equal(await r2.head('maps/WFault0001.tf3map'), null, 'R2 map object rolled back on thumb failure');
      assert.equal(await r2.head('maps/WFault0001.webp'), null);

      // 3. Partial write failure B: D1 insert fails -> both R2 objects rolled back
      const failDb = await fetch(readyUrl.origin + '/api/maps', {
        method: 'POST',
        headers: { 'x-test-fault': 'fail-db-insert', 'x-test-id': 'WFault0002' },
        body,
      });
      assert.equal(failDb.status, 500);
      assert.equal(await r2.head('maps/WFault0002.tf3map'), null, 'R2 map object rolled back on D1 failure');
      assert.equal(await r2.head('maps/WFault0002.webp'), null, 'R2 thumb object rolled back on D1 failure');

      // 4. Partial write failure C1: D1 throws AFTER committing OUR row -> recovers 201 with usable ownerToken and no duplicate
      const recoveredRes = await fetch(readyUrl.origin + '/api/maps', {
        method: 'POST',
        headers: { 'x-test-fault': 'fail-db-after-commit', 'x-test-id': 'WFault0003' },
        body,
      });
      assert.equal(recoveredRes.status, 201, 'D1 post-commit timeout should recover 201 with ownerToken');
      const recovered = await recoveredRes.json();
      assert.equal(recovered.id, 'WFault0003');
      assert.ok(recovered.ownerToken);
      assert.ok(await r2.head('maps/WFault0003.tf3map'), 'committed map object preserved');
      assert.ok(await r2.head('maps/WFault0003.webp'), 'committed thumb object preserved');
      assert.equal((await fetch(readyUrl.origin + '/api/maps/WFault0003/data')).status, 200);
      assert.equal((await d1.prepare('SELECT count(*) AS n FROM maps WHERE id = ?').bind('WFault0003').first()).n, 1);

      // Returned ownerToken works for PATCH (edit + toggle listed)
      const editRecovered = await fetch(readyUrl.origin + '/api/maps/WFault0003', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json', authorization: 'Bearer ' + recovered.ownerToken },
        body: JSON.stringify({ title: 'W Recovered', listed: false }),
      });
      assert.equal(editRecovered.status, 200);
      assert.equal((await editRecovered.json()).title, 'W Recovered');
      // Re-list for vote rollback check below
      assert.equal((await fetch(readyUrl.origin + '/api/maps/WFault0003', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json', authorization: 'Bearer ' + recovered.ownerToken },
        body: JSON.stringify({ listed: true }),
      })).status, 200);

      // 5. Partial write failure C2: D1 PK collision with ANOTHER owner's row -> must NOT return 201
      await d1.prepare(`INSERT INTO maps (id, title, author, source_name, owner_hash, listed, created_at, bytes, stats)
        VALUES (?, ?, ?, ?, ?, 1, ?, 123, '{}')`).bind(
        'WOther0001', 'Other Owner D1', 'Bob', 'other.sav', sha256('other-d1-owner-token'), 1700000000000,
      ).run();
      const collideD1 = await fetch(readyUrl.origin + '/api/maps', {
        method: 'POST',
        headers: { 'x-test-id': 'WOther0001', 'x-test-skip-exists': '1' },
        body,
      });
      assert.equal(collideD1.status, 500, 'same ID owned by different owner must never return 201');
      assert.equal((await collideD1.json()).ownerToken, undefined);
      assert.equal(await r2.head('maps/WOther0001.tf3map'), null, 'staged R2 map object cleaned up');
      assert.equal(await r2.head('maps/WOther0001.webp'), null, 'staged R2 thumb object cleaned up');
      assert.equal((await (await fetch(readyUrl.origin + '/api/maps/WOther0001')).json()).title, 'Other Owner D1');

      // 6. Partial write failure D: D1 batch failure in vote rolls back atomically
      const voteFail = await fetch(readyUrl.origin + '/api/maps/WFault0003/vote', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          cookie: 'tf3v=workerd_rollback_voter_1111',
          'x-test-fault': 'fail-vote-batch',
        },
        body: JSON.stringify({ value: 1 }),
      });
      assert.equal(voteFail.status, 500);
      const afterRollback = await (await fetch(readyUrl.origin + '/api/maps/WFault0003', {
        headers: { cookie: 'tf3v=workerd_rollback_voter_1111' },
      })).json();
      assert.deepEqual([afterRollback.up, afterRollback.down, afterRollback.myVote], [0, 0, 0]);

      // 7. Partial write failure E: DELETE (using recovered ownerToken!) with R2 delete error queues removed_maps, scheduled() cleans up
      const delFail = await fetch(readyUrl.origin + '/api/maps/WFault0003', {
        method: 'DELETE',
        headers: {
          authorization: 'Bearer ' + recovered.ownerToken,
          'x-test-fault': 'fail-r2-delete',
        },
      });
      assert.equal(delFail.status, 500);
      assert.equal((await fetch(readyUrl.origin + '/api/maps/WFault0003')).status, 404, 'map removed from D1');
      assert.ok(await d1.prepare('SELECT id FROM removed_maps WHERE id = ?').bind('WFault0003').first(), 'queued in removed_maps');
      assert.ok(await r2.head('maps/WFault0003.tf3map'), 'R2 object still present before cron');

      const expiredKey = 'publish:' + sha256('192.0.2.5');
      await d1.prepare('INSERT INTO rate_limits VALUES (?, 1, ?)').bind(expiredKey, Date.now() - 1000).run();
      const cron = await fetch(readyUrl.origin + '/__test__/scheduled');
      assert.equal(cron.status, 200);
      assert.equal(await d1.prepare('SELECT key FROM rate_limits WHERE key = ?').bind(expiredKey).first(), null);
      assert.ok(await d1.prepare("SELECT key FROM rate_limits WHERE key = 'publish'").first());
      assert.equal(await r2.head('maps/WFault0003.tf3map'), null, 'cron removed R2 map object');
      assert.equal(await r2.head('maps/WFault0003.webp'), null, 'cron removed R2 thumb object');
      assert.equal(await d1.prepare('SELECT id FROM removed_maps WHERE id = ?').bind('WFault0003').first(), null, 'cron cleared removed_maps');
    } finally {
      await mf.dispose();
      await rm(scratch, { recursive: true, force: true });
    }
  });
});

test('streamed validation matches v1–v4 stats across chunk boundaries and rejects incomplete payloads', async () => {
  const map = fakeMap();
  const coast = packShoreTile(0, new Float32Array(65 * 65).map((_, i) => i % 65), 32.5);
  const depths = new Uint16Array(map.terrain.pixels.length).map((_, i) => 100 + i);
  const limit = 42 * 1048576;
  const read = (payload, cap = limit) => {
    const body = buildPublishBody({ title: '海岸' }, WEBP_1X1, payload);
    let offset = 0;
    const stream = new ReadableStream({
      pull(controller) {
        if (offset === body.length) controller.close();
        else {
          controller.enqueue(body.subarray(offset, offset + 3));
          offset = Math.min(body.length, offset + 3);
        }
      },
    });
    return validatePublicationStream(stream, body.length, cap);
  };
  for (const terrain of [
    map.terrain,
    { ...map.terrain, shore4: coast },
    { ...map.terrain, shore4: coast, depthDm: depths },
  ]) {
    const packed = await encodeMap({ ...map, terrain });
    const raw = gunzipSync(packed);
    const old = gzipSync(unpackMapBytes(raw));
    const expected = summarize(await decodeMap(packed));
    for (const payload of [packed, old]) {
      const result = await read(payload, raw.length);
      assert.deepEqual(result.stats, expected);
      assert.equal(result.payloadLength, payload.length);
      assert.deepEqual(Buffer.from(result.thumb), WEBP_1X1);
    }
    await assert.rejects(read(packed, raw.length - 1), { status: 413 });
  }

  const packed = await encodeMap({ ...map, terrain: { ...map.terrain, shore4: coast, depthDm: depths } });
  const badChecksum = Buffer.from(packed);
  badChecksum[badChecksum.length - 8] ^= 1;
  for (const invalid of [packed.subarray(0, -1), badChecksum, gzipSync(packed)]) {
    await assert.rejects(read(invalid), { status: 400 });
  }
  const raw = gunzipSync(packed);
  const shoreAt = raw.length - coast.length;
  raw.writeUInt16LE(1, shoreAt); // A 32 × 32 raster has just one tile (ID 0).
  await assert.rejects(read(gzipSync(raw)), { status: 400, message: '地图岸线数据损坏' });
});

test('metadata can stream out-of-order routes and lane references without expanding the whole map', async () => {
  const lane = new LaneWriter();
  lane.write({
    entity: 2, index: 0, from: 0, to: 1, modes: 384, len: 10, limit: 1, curve: 0,
    opposite: -1, kind: 0, forwardOnly: false, shape: [0, 0, 10, 0],
  });
  const source = fakeMap();
  source.cities[0].name = '海拉尔 "河"';
  const raw = gunzipSync(await encodeMap(source));
  const oldLength = raw.readUInt32LE(8);
  const meta = JSON.parse(raw.subarray(12, 12 + oldLength));
  const tail = raw.subarray(12 + Math.ceil(oldLength / 4) * 4);
  const stop = { id: 1, name: '出发站', station: 0, terminal: 0 };
  const routeDoc = {
    lines: [[1, '线路', '#123456', 384, [0], [{ f: 0, t: 0, o: {e: 'full', p: 0} }]]],
    polys: [[0, 0, 100, 0]], stops: [stop], v: 1,
  };
  const routingFacts = {
    journeys: [[1, 0, false, [131073]]], strips: [[0, 0, 0, [131073]]],
    labels: [], groups: [], terminals: [], positions: [], streets: [], signals: [],
    lines: [{id: 1, name: '线路', color: '#123456', modes: 384, stops: [stop]}],
    v: 1, lanes: lane.finish(),
  };
  function compress(metadata) {
    const bytes = Buffer.from(metadata);
    const header = Buffer.alloc(12 + Math.ceil(bytes.length / 4) * 4);
    raw.copy(header, 0, 0, 12);
    header.writeUInt32LE(bytes.length, 8);
    bytes.copy(header, 12);
    return gzipSync(Buffer.concat([header, tail]));
  }
  const validate = payload => {
    const body = buildPublishBody({}, null, payload);
    return validatePublicationStream(new Blob([body]).stream(), body.length, 42 * 1048576);
  };
  const escapeLanes = (name, initial) => name + '\\u' + initial.charCodeAt(0).toString(16).padStart(4, '0');
  const packet = JSON.stringify({ routeDoc, routingFacts, ...meta }).replace(/("lanes":")([A-Za-z0-9+/])/, (_, key, ch) => escapeLanes(key, ch));
  const payload = compress(packet);
  assert.deepEqual((await validate(payload)).stats, summarize(await decodeMap(payload, { verifyNetwork: true })));
  for (const bad of [
    packet.replace('[131073]', '[131074]'),
    packet.replace('"p":0', '"p":1'),
    packet.replace('"format":1', '"format":1,"format":1'),
    packet.replace('"edgeCount":4', '"edgeCount":04'),
    packet.slice(0, -1),
  ]) {
    assert.notEqual(bad, packet);
    await assert.rejects(validate(compress(bad)), { status: 400 });
  }
});

test('async Cloudflare publication is private, retryable and exactly-once', async () => {
  const scratch = await mkdtemp(join(tmpdir(), 'tf3-publication-receipts-'));
  const mf = new Miniflare(toMiniflareOpts({
    modulesRoot: scratch,
    modules: [
      {
        type: 'ESModule', path: join(scratch, 'harness.mjs'), contents: `
          import worker, { PublicationQueue } from './worker.mjs';
          export default worker;
          export class TestPublicationQueue extends PublicationQueue {
            savedPlan(id) {
              const row = this.sql.exec('SELECT plan FROM jobs WHERE id=?', id).one();
              return JSON.parse(row.plan);
            }
          }`,
      },
      { type: 'ESModule', path: join(scratch, 'worker.mjs'), contents: await readFile(builtWorker, 'utf8') },
    ],
    compatibilityDate: '2026-11-28',
    compatibilityFlags: ['nodejs_compat'],
    d1Databases: { DB: 'tf3-async-d1' },
    r2Buckets: { MAPS: 'tf3-async-r2' },
    durableObjects: { PUBLISH_QUEUE: { className: 'TestPublicationQueue', useSQLite: true } },
    bindings: { DEFAULT_LANGUAGE: 'en' },
  }));
  try {
    const base = (await mf.ready).origin;
    const d1 = await mf.getD1Database('DB');
    const bucket = await mf.getR2Bucket('MAPS');
    await initD1(d1);
    await d1.prepare(`CREATE TRIGGER reject_publish_receipt BEFORE INSERT ON publish_receipts
      BEGIN SELECT RAISE(ABORT, 'temporary receipt failure'); END`).run();
    const submit = (token, body) => fetch(base + '/api/maps', {
      method: 'POST', body,
      headers: { 'Content-Type': 'application/octet-stream', 'X-TF3-Publish-Token': token },
    });
    const poll = (id, token) => fetch(base + '/api/publish/' + id, { headers: { Authorization: 'Bearer ' + token } });
    const until = async predicate => {
      const deadline = Date.now() + 10000;
      for (;;) {
        const found = await predicate();
        if (found) return found;
        assert.ok(Date.now() < deadline, 'timed out waiting for the Alarm');
        await new Promise(resolve => setTimeout(resolve, 70));
      }
    };
    const payload = await encodeMap(fakeMap(3));
    const title = 'Deferred map';
    const defaultCamera = { cx: -7.125, cy: 126.75, z: 0.875, angle: 37.125 };
    const body = buildPublishBody({ title, author: 'Tester', listed: true, defaultCamera }, WEBP_1X1, payload);
    const token = '12'.repeat(24);
    const response = await submit(token, body);
    assert.equal(response.status, 202, await response.clone().text());
    const { id } = await response.json();
    assert.equal(id, sha256(token));
    assert.equal(response.headers.get('cache-control'), 'no-store');
    assert.equal((await poll(id, 'ab'.repeat(24))).status, 404);
    assert.equal((await fetch(base + '/api/publish/' + id)).status, 404);
    await until(async () => (await bucket.list({ prefix: 'maps/' })).objects.length === 2);
    assert.equal((await d1.prepare('SELECT count(*) AS n FROM maps').first()).n, 0);
    assert.equal((await d1.prepare('SELECT count(*) AS n FROM publish_receipts').first()).n, 0);
    await d1.prepare('DROP TRIGGER reject_publish_receipt').run();

    const { map } = await until(async () => {
      const status = await (await poll(id, token)).json();
      assert.notEqual(status.state, 'failed');
      return status.state === 'published' ? status : null;
    });
    assert.equal(map.title, title);
    assert.ok(map.ownerToken);
    assert.equal(map.stats.rail, 3);
    assert.deepEqual(map.defaultCamera, defaultCamera);
    assert.deepEqual((await (await fetch(base + '/api/maps/' + map.id)).json()).defaultCamera, defaultCamera);
    assert.deepEqual(Buffer.from(await (await fetch(base + '/api/maps/' + map.id + '/data')).arrayBuffer()), Buffer.from(payload));
    assert.deepEqual(Buffer.from(await (await fetch(base + '/api/maps/' + map.id + '/thumb')).arrayBuffer()), WEBP_1X1);
    await until(async () => !(await bucket.head('pending-publications/' + id)));
    assert.equal((await submit(token, body)).status, 202);
    const retry = (await (await poll(id, token)).json()).map;
    assert.equal(retry.id, map.id);
    assert.deepEqual(retry.defaultCamera, defaultCamera);
    assert.equal((await d1.prepare('SELECT count(*) AS n FROM maps').first()).n, 1);
    assert.equal((await d1.prepare('SELECT count(*) AS n FROM publish_receipts').first()).n, 1);
    assert.equal((await fetch(base + '/api/maps/' + map.id, {
      method: 'DELETE', headers: { Authorization: 'Bearer ' + map.ownerToken },
    })).status, 200);
    assert.equal((await submit(token, body)).status, 202);
    assert.equal((await fetch(base + '/api/maps/' + map.id)).status, 404);

    const receipt = await d1.prepare('SELECT map_id FROM publish_receipts WHERE job_id = ?').bind(id).first();
    assert.equal(receipt.map_id, map.id);

    // The DO result has expired, but D1 still has the committed map association.
    const expiredToken = '9a'.repeat(24), expiredId = sha256(expiredToken);
    await d1.prepare('INSERT INTO publish_receipts (job_id, created_at, map_id) VALUES (?, ?, ?)')
      .bind(expiredId, Date.now() - 9 * 86400000, map.id).run();
    assert.deepEqual(await (await poll(expiredId, expiredToken)).json(), {
      state: 'failed', status: 410, error: 'This publication has expired.',
    });
    assert.equal((await submit(expiredToken, body)).status, 410);
    assert.equal(await bucket.head('pending-publications/' + expiredId), null);
    assert.equal((await bucket.list({ prefix: 'maps/' })).objects.length, 0);

    // A different map in the committed receipt must never acknowledge a saved local plan.
    const conflictToken = 'bc'.repeat(24), conflictId = sha256(conflictToken);
    await d1.prepare(`CREATE TRIGGER reject_publish_receipt BEFORE INSERT ON publish_receipts
      WHEN NEW.map_id != '${map.id}'
      BEGIN SELECT RAISE(ABORT, 'temporary receipt failure'); END`).run();
    assert.equal((await submit(conflictToken, body)).status, 202);
    await until(async () => (await bucket.list({ prefix: 'maps/' })).objects.length === 2);
    await d1.prepare('INSERT INTO publish_receipts (job_id, created_at, map_id) VALUES (?, ?, ?)')
      .bind(conflictId, Date.now(), map.id).run();
    const conflict = await until(async () => {
      const result = await (await poll(conflictId, conflictToken)).json();
      return result.state === 'failed' ? result : null;
    });
    assert.equal(conflict.status, 410);
    assert.equal((await bucket.list({ prefix: 'maps/' })).objects.length, 0);
    await d1.prepare('DROP TRIGGER reject_publish_receipt').run();

    // A pre-migration commit has a map row and a legacy receipt, but
    // the DO was interrupted before it recorded the successful result.
    const legacyToken = 'ab'.repeat(24), legacyId = sha256(legacyToken);
    await d1.prepare(`CREATE TRIGGER reject_publish_receipt BEFORE INSERT ON publish_receipts
      WHEN NEW.map_id IS NOT NULL
      BEGIN SELECT RAISE(ABORT, 'temporary receipt failure'); END`).run();
    assert.equal((await submit(legacyToken, body)).status, 202);
    await until(async () => (await bucket.list({ prefix: 'maps/' })).objects.length === 2);
    const queue = await mf.getDurableObjectNamespace('PUBLISH_QUEUE');
    const saved = await queue.getByName('map-publications').savedPlan(legacyId);
    assert.ok(saved?.item?.owner_hash);
    const item = saved.item;
    await d1.batch([
      d1.prepare(`INSERT INTO maps (id, title, author, source_name, owner_hash, listed, created_at, bytes, stats)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`)
        .bind(item.id, item.title, item.author, item.source_name, item.owner_hash, item.listed, item.created_at, item.bytes, item.stats),
      d1.prepare('INSERT INTO publish_receipts (job_id, created_at) VALUES (?, ?)').bind(legacyId, Date.now()),
    ]);
    const migrated = await until(async () => {
      const result = await (await poll(legacyId, legacyToken)).json();
      assert.notEqual(result.state, 'failed');
      return result.state === 'published' ? result.map : null;
    });
    assert.equal(migrated.id, item.id);
    assert.equal(migrated.ownerToken, saved.token);
    assert.equal((await d1.prepare('SELECT map_id FROM publish_receipts WHERE job_id=?').bind(legacyId).first()).map_id, item.id);
    assert.equal((await fetch(base + '/api/maps/' + item.id + '/data')).status, 200);
    assert.equal((await fetch(base + '/api/maps/' + item.id + '/thumb')).status, 200);
    assert.equal((await fetch(base + '/api/maps/' + item.id, {
      method: 'DELETE', headers: { Authorization: 'Bearer ' + saved.token },
    })).status, 200);
    await d1.prepare('DROP TRIGGER reject_publish_receipt').run();

    const badCrcToken = '56'.repeat(24);
    const badCrc = Buffer.from(payload);
    badCrc[badCrc.length - 8] ^= 1;
    assert.equal((await submit(badCrcToken, buildPublishBody({ title: 'Corrupt' }, null, badCrc))).status, 202);
    const corrupt = await until(async () => {
      const result = await (await poll(sha256(badCrcToken), badCrcToken)).json();
      return result.state === 'failed' ? result : null;
    });
    assert.equal(corrupt.status, 400);

    const oversizedUpload = await submit('78'.repeat(24), Buffer.alloc(16 * 1048576 + 1));
    assert.equal(oversizedUpload.status, 413);

    const invalidToken = '34'.repeat(24);
    const w = 8192, h = 12289;
    const overLimit = await encodeMap(fakeMap(0, { terrain: { pixels: new Uint8Array(w * h), w, h, left: 0, top: 0 } }));
    const invalid = await submit(invalidToken, buildPublishBody({ title: 'Oversized' }, null, overLimit));
    assert.equal(invalid.status, 202);
    const failure = await until(async () => {
      const result = await (await poll(sha256(invalidToken), invalidToken)).json();
      return result.state === 'failed' ? result : null;
    });
    assert.equal(failure.status, 413);
    assert.match(failure.error, /96 MiB/);
    assert.equal((await d1.prepare('SELECT count(*) AS n FROM maps').first()).n, 0);
    const nextToken = 'de'.repeat(24);
    assert.equal((await submit(nextToken, body)).status, 202);
    await until(async () => (await (await poll(sha256(nextToken), nextToken)).json()).state === 'published');
    assert.equal((await d1.prepare('SELECT count(*) AS n FROM maps').first()).n, 1);
  } finally {
    await mf.dispose();
    await rm(scratch, { recursive: true, force: true });
  }
});
