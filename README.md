# Transport Fever 3 Map Viewer

Open a save in your browser, explore its map and transport lines, and optionally publish a share link. The browser extracts the map locally.

## Run locally

Use Node.js 22.13 or later and npm. From the repository root:

```sh
npm ci
npm run build
HOST=127.0.0.1 PORT=8091 DATA_DIR=./data npm start
```

Open http://localhost:8091. Keep the data directory on persistent storage. It contains the SQLite database, published maps and covers.

## Self-host

- Docker: run `docker compose up -d --build`. The included Compose file mounts `./data` and listens on loopback port 8080. For HTTPS, set your own hostname in the example `deploy/Caddyfile`.
- Cloudflare: run `npm run build && npm run build:cloudflare`. The entry is `dist/cloudflare/worker.mjs`; static files are in `dist/cloudflare/assets/`. Configure Node compatibility, D1 (`DB`, initialized with `deploy/cloudflare/schema.sql`), a private R2 bucket (`MAPS`) and Static Assets (`ASSETS`). Route the application and API paths to the Worker. Async publishing also needs a SQLite Durable Object binding named `PUBLISH_QUEUE` for `PublicationQueue`. Keep credentials and deployment settings outside the repository.
- Use `ENGLISH_HOSTS` to choose English Node hostnames and `INDEXABLE_HOSTS` to allow indexing on the Cloudflare production host. Unconfigured Cloudflare hosts default to noindex.
- Set `SITE_OPERATOR` and `SITE_CONTACT_EMAIL` for the privacy page. To enable the optional support link, set `KOFI_ENABLED=1` and `KOFI_HANDLE` to your account. Review the privacy notice for your hosting arrangement.

## GitHub Actions

CI runs the type check, builds both targets, and runs tests on every branch push.

To release, open **Actions → Release production → Run workflow** and select `main`. GitHub builds both packages from the selected commit and reports **Deploy tf3map.top** and **Deploy tfmapviewer.top** separately. The production environment supplies SSH credentials for `tf3map.top` and Wrangler credentials for `tfmapviewer.top`.

The `tfmapviewer.top` job uploads the site and publication queue Workers from the same build, then deploys the queue before the site. Give `CLOUDFLARE_API_TOKEN` Editor access to both Workers. The job uses the existing queue namespace and its data bindings. The Actions summary reports the result and version of each Worker. If a deployment fails partway through, rerun the failed job to use the same commit.

To back out a release, use `git revert` on `main` and run the same workflow. Keep the live databases, map storage, and user writes in place.

## Development

Run `npm run typecheck` and `npm test`. Optional private save fixtures are supplied through `TF3_SAMPLE_NEW`, `TF3_SAMPLE_OLD` and `TF3_GAME_DIR`. Tests that require unavailable fixtures report a skip.

When changing the API, database schema, or a stored data format, add tests for the affected Node and Cloudflare paths. Check that new code reads existing data, the previous version works against the upgraded database including new writes, and existing clients can still use the API.

The routing kernel ships as a prebuilt WebAssembly module in `src/routing/tf3_routing.wasm`. Building the viewer does not require Cargo or access to the kernel source.

The project’s original source code is licensed under [CC BY-NC-SA 4.0](LICENSE).
