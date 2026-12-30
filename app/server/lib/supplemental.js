const listingCache = require('./listingCache');
const releaseCache = require('./releaseCache');
const { listArtifacts, CATEGORY_KEYS, COMPONENT_KEYS } = require('./artifacts');

// "Supplemental Downloads" (1.5.2.10): the OCI artifacts (VKR, Supervisor,
// VKS, services, ...) are not really per-release content - the same artifact
// (same id) is listed under several VCF releases - so the GUI lists them once
// per category with the releases each one is listed for.
//
// Built purely from the per-release `artifacts list` results that
// lib/listingCache.js already holds (the cache warmer fills them), so a normal
// click makes no CLI call. A release/category that was never listed is listed
// on demand, like picking an uncached release always was; `refresh` re-lists
// every release for this category.
const SKU = 'VCF'; // VVF's lists are a subset of VCF's

function parseKey(key) {
  const [k, v] = String(key || '').split('=');
  if (k === 'category' && CATEGORY_KEYS.has(v)) return { category: v };
  if (k === 'component' && COMPONENT_KEYS.has(v)) return { component: v };
  throw new Error(`Unknown content type: ${key}`);
}

function cmpVer(a, b) {
  const ka = String(a).split('.').map((n) => parseInt(n, 10) || 0);
  const kb = String(b).split('.').map((n) => parseInt(n, 10) || 0);
  for (let i = 0; i < Math.max(ka.length, kb.length); i++) {
    const d = (ka[i] || 0) - (kb[i] || 0);
    if (d) return d;
  }
  return 0;
}

// Releases that have artifact listings: whatever the cache holds, else every
// 9.1.1+ release of the scanned tree (artifacts need CLI/release 9.1.1+).
async function artifactReleases() {
  const seen = new Set(
    listingCache
      .list('artifacts')
      .filter((e) => e.params.sku === SKU && e.params.version)
      .map((e) => e.params.version)
  );
  if (seen.size === 0) {
    const { releases } = await releaseCache.getReleases();
    for (const fam of releases) {
      for (const g of fam.groups) {
        for (const v of g.versions) if (cmpVer(v.vcfVersion, '9.1.1') >= 0) seen.add(v.vcfVersion);
      }
    }
  }
  return [...seen].sort((a, b) => cmpVer(b, a)); // newest first
}

// -> { rows, fetchedAt, cached, errors }
// row: the artifact row + { releases: [newest first], queryVersion, filter }
async function listContent(key, { refresh = false } = {}) {
  const filter = parseKey(key);
  const versions = await artifactReleases();
  const byId = new Map();
  const errors = [];
  let fetchedAt = null;
  let cached = true;

  for (const version of versions) {
    try {
      const listing = await listingCache.get(
        'artifacts',
        { version, sku: SKU, category: filter.category, component: filter.component },
        () => listArtifacts({ version, sku: SKU, ...filter }),
        { forceRefresh: refresh }
      );
      cached = cached && listing.cached;
      fetchedAt = fetchedAt === null ? listing.fetchedAt : Math.min(fetchedAt, listing.fetchedAt);
      for (const a of listing.data.artifacts) {
        const row = byId.get(a.id) || { ...a, releases: [], filter };
        row.releases.push(version);
        byId.set(a.id, row);
      }
    } catch (err) {
      errors.push({ version, error: err.message });
    }
  }

  const rows = [...byId.values()];
  for (const r of rows) {
    r.releases.sort((a, b) => cmpVer(b, a));
    r.queryVersion = r.releases[0]; // the release `artifacts download` is run against
  }
  return { rows, versions, fetchedAt: fetchedAt || Date.now(), cached, errors };
}

module.exports = { listContent, parseKey };
