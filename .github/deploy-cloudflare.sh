#!/usr/bin/env bash
set -euo pipefail
umask 077

build=$1
[[ ${GITHUB_REF:-} == refs/heads/main && ${GITHUB_EVENT_NAME:-} == workflow_dispatch ]]
[[ $CLOUDFLARE_RELEASE_ORIGIN =~ ^https://[a-z0-9.-]+$ ]]
domain=${CLOUDFLARE_RELEASE_ORIGIN#https://}
test -x "$WRANGLER_BIN"
test -n "$CLOUDFLARE_API_TOKEN"
test -n "$CLOUDFLARE_WORKER_CONFIG"
bash "$(dirname "$0")/check-artifacts.sh" "$GITHUB_SHA" "$build"

scratch=$(mktemp -d)
queue_result='Not attempted'
site_result='Not attempted'
queue_version=
site_version=
report_release() {
  rm -rf "$scratch"
  if [[ -n ${GITHUB_STEP_SUMMARY:-} ]]; then
    {
      printf '\n| Worker · main `%s` | Result | Version |\n' "$GITHUB_SHA"
      printf '| --- | --- | --- |\n'
      printf '| Publication queue | %s | %s |\n' "$queue_result" "${queue_version:--}"
      printf '| Site | %s | %s |\n' "$site_result" "${site_version:--}"
    } >> "$GITHUB_STEP_SUMMARY"
  fi
}
trap report_release EXIT
tar -xzf "$build/worker.tar.gz" -C "$scratch" --no-same-owner --no-same-permissions
site_config="$scratch/wrangler.json"
queue_config="$scratch/queue/wrangler.json"
mkdir "$scratch/queue"
printf '%s\n' "$CLOUDFLARE_WORKER_CONFIG" > "$site_config"
unset CLOUDFLARE_WORKER_CONFIG
export WRANGLER_SEND_METRICS=false

node --input-type=module - "$site_config" "$queue_config" <<'JS'
import { copyFileSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';

const [sitePath, queuePath] = process.argv.slice(2);
const site = JSON.parse(readFileSync(sitePath, 'utf8'));
const queue = site.durable_objects?.bindings?.find(binding => binding.name === 'PUBLISH_QUEUE');
const db = site.d1_databases?.find(binding => binding.binding === 'DB');
const maps = site.r2_buckets?.find(binding => binding.binding === 'MAPS');
if (!queue?.script_name || queue.script_name === site.name ||
    queue.class_name !== 'PublicationQueue' || !db?.database_id || !maps?.bucket_name) {
  throw new Error('The site is missing bindings for the existing publication queue, database, or bucket.');
}
// With --no-bundle, Wrangler can attach files beside the entry module automatically.
// Keep the site assets outside the queue's module directory.
copyFileSync(resolve(dirname(sitePath), site.main), resolve(dirname(queuePath), 'worker.mjs'));
writeFileSync(queuePath, JSON.stringify({
  name: queue.script_name,
  account_id: site.account_id,
  main: 'worker.mjs',
  compatibility_date: site.compatibility_date,
  compatibility_flags: site.compatibility_flags,
  // Keep queue-specific settings, including its validation memory limit.
  keep_vars: true,
  workers_dev: false,
  preview_urls: false,
  d1_databases: [db],
  r2_buckets: [maps],
  durable_objects: { bindings: [{ name: queue.name, class_name: queue.class_name }] },
}));
JS

wrangler() {
  local target=$1 phase=$2 config=$3
  shift 3
  if ! "$WRANGLER_BIN" "$@" --config "$config" >"$scratch/wrangler.log" 2>&1; then
    printf '%s %s Wrangler %s failed.\n' "$domain" "$target" "$phase" >&2
    LC_ALL=C grep -Eo '\[code: [0-9]+\]' "$scratch/wrangler.log" | sort -u >&2 || true
    return 1
  fi
}

upload_version() {
  local target=$1 config=$2 output
  output=$(mktemp "$scratch/upload.XXXXXXXX")
  WRANGLER_OUTPUT_FILE_PATH="$output" wrangler "$target" upload "$config" versions upload --no-bundle \
    --tag "main-$GITHUB_SHA" --message "main $GITHUB_SHA" || return
  node --input-type=module - "$output" "$config" <<'JS'
import { readFileSync } from 'node:fs';

const [outputPath, configPath] = process.argv.slice(2);
const { name } = JSON.parse(readFileSync(configPath, 'utf8'));
const entries = readFileSync(outputPath, 'utf8').trim().split('\n').map(line => JSON.parse(line));
const version = entries.find(entry => entry.type === 'version-upload' && entry.worker_name === name)?.version_id;
if (!/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(version ?? '')) {
  throw new Error('Wrangler did not return a version for the expected Worker.');
}
console.log(version);
JS
}

queue_result='Upload failed or unconfirmed'
queue_version=$(upload_version 'publication queue' "$queue_config")
queue_result='Uploaded'
site_result='Upload failed or unconfirmed'
site_version=$(upload_version site "$site_config")
site_result='Uploaded'

queue_result='Deployment failed or unconfirmed'
wrangler 'publication queue' deploy "$queue_config" versions deploy "$queue_version@100%" --yes --message "main $GITHUB_SHA"
queue_result='Deployed'
site_result='Deployment failed or unconfirmed'
wrangler site deploy "$site_config" versions deploy "$site_version@100%" --yes --message "main $GITHUB_SHA"
site_result='Deployed, public checks failed or unconfirmed'

curl -fsS --retry 3 --retry-all-errors --max-time 15 "$CLOUDFLARE_RELEASE_ORIGIN/healthz" |
  node -e 'if (JSON.parse(require("node:fs").readFileSync(0, "utf8")).ok !== true) process.exit(1)'
asset=$(node -e 'const html = require("node:fs").readFileSync(process.argv[1], "utf8"); const match = html.match(/<script[^>]+src="(\/bundle\/[\w.-]+\.js)"/); if (!match) process.exit(1); console.log(match[1]);' "$scratch/assets/app-shell.en.html")
curl -fsS --retry 3 --retry-all-errors --max-time 15 "$CLOUDFLARE_RELEASE_ORIGIN$asset" |
  cmp - "$scratch/assets$asset"
site_result='Deployed and verified'
