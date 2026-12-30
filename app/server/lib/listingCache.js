const fs = require('fs');
const { LISTING_CACHE_FILE } = require('./config');

// Persisted cache of per-release CLI listings (`binaries list` /
// `artifacts list`), keyed by everything that changes the CLI's answer.
//
// Why: the CLI is single-flight (cliRunner.js's global lock), so while a
// download runs every listing queues behind it - picking a release mid-
// download used to blank the table for hours. What Broadcom publishes for a
// release changes rarely, so a listing is served from here until a manual
// Refresh or the scheduled refresh replaces it. Only *catalog* data is
// cached: whether a row is downloaded/incomplete/partial is still worked
// out live from the depot on every request (depotIndex/artifactsIndex -
// filesystem only, never the CLI).
//
// Entries never expire on their own. A miss (first time a release/type is
// viewed) runs the CLI as before; errors are never cached.

let entries = load(); // { [key]: { kind, params, fetchedAt, data } }
const inflight = new Map(); // key -> Promise<entry>, de-dupes concurrent misses

function load() {
  try {
    const parsed = JSON.parse(fs.readFileSync(LISTING_CACHE_FILE, 'utf8'));
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch (err) {
    return {};
  }
}

function persist() {
  try {
    fs.writeFileSync(LISTING_CACHE_FILE, JSON.stringify(entries));
  } catch (err) {
    // best-effort - an unwritable cache only costs a re-list after restart
  }
}

function keyFor(kind, params) {
  const sorted = Object.keys(params)
    .sort()
    .filter((k) => params[k] !== undefined && params[k] !== null && params[k] !== '')
    .map((k) => `${k}=${params[k]}`);
  return `${kind}|${sorted.join('&')}`;
}

// kind: 'binaries' | 'artifacts'; params: the listing query; fetcher: runs
// the CLI and resolves the listing. Resolves { data, fetchedAt, cached }.
async function get(kind, params, fetcher, { forceRefresh = false } = {}) {
  const key = keyFor(kind, params);
  const hit = entries[key];
  if (hit && !forceRefresh) {
    return { data: hit.data, fetchedAt: hit.fetchedAt, cached: true };
  }

  if (!inflight.has(key)) {
    inflight.set(
      key,
      Promise.resolve()
        .then(fetcher)
        .then((data) => {
          entries[key] = { kind, params, fetchedAt: Date.now(), data };
          persist();
          return entries[key];
        })
        .finally(() => inflight.delete(key))
    );
  }

  const entry = await inflight.get(key);
  return { data: entry.data, fetchedAt: entry.fetchedAt, cached: false };
}

// Dropped when the answer may have changed for reasons the cache can't see:
// a new CLI (different listing semantics, e.g. 9.1.1's --latest default) or
// a new activation code (different entitlements).
function clear() {
  entries = {};
  persist();
}

function has(kind, params) {
  return !!entries[keyFor(kind, params)];
}

// Every cached entry of one kind, as { params, fetchedAt, data } - lets a view
// combine listings across releases without ever calling the CLI.
function list(kind) {
  return Object.values(entries).filter((e) => e.kind === kind);
}

module.exports = { get, has, clear, list };
