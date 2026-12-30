const state = {
  releases: [],
  selectedVersion: null,
  binaries: [],
  visibleBinaries: [],
  selectedIds: new Set(),
  sortKey: null,
  sortDir: 1,
  searchQuery: '',
  jobs: [],
  liveStatusByBinaryId: {},
  binariesLoading: false,
  binariesError: null,
  // { fetchedAt, cached } for the listing on screen (server-side cache, see
  // lib/listingCache.js); listingRefreshing = a manual Refresh is in flight
  // while the current rows stay on screen.
  listingMeta: null,
  listingRefreshing: false,
  // Downloads page: item filter for running jobs, and which finished jobs
  // the user has expanded (kept across the 3s re-render).
  downloadsFilter: 'all',
  openJobIds: new Set(),
  loadSeq: 0,
  // CLI >= 9.1.1 capability (OCI artifacts). Supplemental Downloads offers
  // artifactComponents + artifactCategories as its Content dropdown.
  cliVersion: null,
  artifactsSupported: false,
  artifactCategories: [],
  artifactComponents: [],
  // 'binaries' (a release's installers/patches), 'content' (Supplemental
  // Downloads: one OCI artifact category across releases), 'esx'.
  browseMode: 'binaries',
  contentKey: null, // 'category=X' | 'component=X'
  contentLabel: '',
};

// Numeric-segment version compare, mirrors the server's cliVersion.js.
function cmpVersion(a, b) {
  const ka = String(a).split('.').map((n) => parseInt(n, 10) || 0);
  const kb = String(b).split('.').map((n) => parseInt(n, 10) || 0);
  for (let i = 0; i < Math.max(ka.length, kb.length); i++) {
    const diff = (ka[i] || 0) - (kb[i] || 0);
    if (diff !== 0) return diff;
  }
  return 0;
}

function capitalise(s) {
  return String(s).charAt(0).toUpperCase() + String(s).slice(1);
}

function anyJobRunning() {
  return state.jobs.some((j) => j.status === 'running');
}

const $ = (id) => document.getElementById(id);

// ---------- Custom dropdown ----------
// The native <select> popup is mispositioned by Chromium when this app runs
// inside the vcf-lab-toolkit iframe (offset cross-origin frame). Wrap each
// <select> in a DOM-owned dropdown that anchors to its own trigger; the real
// <select> stays as the value source of truth (hidden), so every existing
// `.value` / `.selectedOptions` / 'change' path is untouched. After code
// mutates a select's options or value programmatically, call
// `select._cs.sync()` to repaint.
let csOpenInstance = null;

function enhanceSelect(select) {
  if (!select || select._cs) return;
  select.classList.add('cs-native');
  select.tabIndex = -1;

  const wrap = document.createElement('div');
  wrap.className = 'cs';
  const trigger = document.createElement('button');
  trigger.type = 'button';
  trigger.className = 'cs-trigger';
  trigger.setAttribute('aria-haspopup', 'listbox');
  trigger.setAttribute('aria-expanded', 'false');
  const label = document.createElement('span');
  label.className = 'cs-trigger-label';
  trigger.appendChild(label);
  const panel = document.createElement('div');
  panel.className = 'cs-panel';
  panel.setAttribute('role', 'listbox');
  panel.hidden = true;

  select.parentNode.insertBefore(wrap, select);
  wrap.appendChild(select);
  wrap.appendChild(trigger);
  wrap.appendChild(panel);

  // The <select> sits inside a <label>, so a click on any non-interactive
  // element in the panel (an option <div>) is forwarded by the browser to the
  // label's control - the hidden native <select> - and opens its native
  // popup on top of ours (unthemed, never closes). Cancel that default.
  panel.addEventListener('click', (e) => e.preventDefault());

  const optionEls = () => [...select.querySelectorAll('option')];

  const close = () => {
    if (panel.hidden) return;
    panel.hidden = true;
    wrap.classList.remove('open');
    trigger.setAttribute('aria-expanded', 'false');
    if (csOpenInstance === api) csOpenInstance = null;
  };

  const open = () => {
    if (!panel.hidden) return;
    if (csOpenInstance) csOpenInstance.close();
    buildPanel();
    panel.hidden = false;
    wrap.classList.add('open');
    trigger.setAttribute('aria-expanded', 'true');
    csOpenInstance = api;
    const sel = panel.querySelector('.cs-opt.selected');
    if (sel) sel.scrollIntoView({ block: 'nearest' });
  };

  const pick = (value) => {
    if (select.value !== value) {
      select.value = value;
      select.dispatchEvent(new Event('change', { bubbles: true }));
    }
    syncLabel();
    close();
    trigger.focus();
  };

  const syncLabel = () => {
    const opt = select.selectedOptions[0];
    label.textContent = opt ? opt.textContent : '';
  };

  function buildPanel() {
    panel.innerHTML = '';
    for (const node of select.children) {
      if (node.tagName === 'OPTGROUP') {
        const gl = document.createElement('div');
        gl.className = 'cs-group-label';
        gl.textContent = node.label;
        panel.appendChild(gl);
        for (const opt of node.children) panel.appendChild(makeOpt(opt));
      } else if (node.tagName === 'OPTION') {
        panel.appendChild(makeOpt(node));
      }
    }
  }

  function makeOpt(opt) {
    const el = document.createElement('div');
    el.className = 'cs-opt' + (opt.value === select.value ? ' selected' : '');
    el.setAttribute('role', 'option');
    el.textContent = opt.textContent;
    el.addEventListener('click', () => pick(opt.value));
    return el;
  }

  const moveSelection = (dir) => {
    const opts = optionEls();
    const i = opts.findIndex((o) => o.value === select.value);
    const next = opts[Math.max(0, Math.min(opts.length - 1, i + dir))];
    if (next) pick(next.value);
  };

  trigger.addEventListener('click', () => (panel.hidden ? open() : close()));
  trigger.addEventListener('keydown', (e) => {
    if (e.key === 'ArrowDown') { e.preventDefault(); panel.hidden ? open() : moveSelection(1); }
    else if (e.key === 'ArrowUp') { e.preventDefault(); panel.hidden ? open() : moveSelection(-1); }
    else if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); panel.hidden ? open() : close(); }
    else if (e.key === 'Escape') { close(); }
  });

  const api = { close, sync: syncLabel };
  select._cs = api;
  syncLabel();
}

// One document-level dismiss for whichever custom dropdown is open.
document.addEventListener('click', (e) => {
  if (csOpenInstance && !e.target.closest('.cs')) csOpenInstance.close();
});
document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape' && csOpenInstance) csOpenInstance.close();
});

// ---------- Content-pane view switching (Browse / Downloads / Settings) ----------
// These three panes live in the content column as siblings, not overlays -
// only one is ever visible at a time. Leaving Settings stops its stats poll.
const VIEWS = { browse: 'browse-view', downloads: 'downloads-view', settings: 'settings-view', logs: 'logs-view' };

// Page location in the top bar (Releases / Supplemental Downloads / Downloads / Settings / Logs). The dropdowns in the bar
// belong to the browse view only, so they hide on the other views.
function updatePageTitle() {
  const view = state.view || 'browse';
  $('page-title').textContent = view === 'browse'
    ? (isSupplemental() ? 'Supplemental Downloads' : 'Releases')
    : { downloads: 'Downloads', settings: 'Settings', logs: 'Logs' }[view];
  $('topbar-slot').classList.toggle('hidden', view !== 'browse');
}

function switchView(view) {
  state.view = view;
  updatePageTitle();
  Object.entries(VIEWS).forEach(([key, id]) => $(id).classList.toggle('hidden', key !== view));
  $('downloads-nav-btn').classList.toggle('active', view === 'downloads');
  $('settings-nav-btn').classList.toggle('active', view === 'settings');
  $('logs-nav-btn').classList.toggle('active', view === 'logs');
  $('supp-nav-btn').classList.toggle('active', view === 'browse' && isSupplemental());
  if (view !== 'settings') stopSettingsPolling();
}

function toast(message, isError = false) {
  const el = $('toast');
  el.textContent = message;
  el.className = `toast ${isError ? 'error' : ''}`;
  clearTimeout(toast._t);
  toast._t = setTimeout(() => el.classList.add('hidden'), 5000);
}

async function api(path, opts) {
  const res = await fetch(`/api${path}`, {
    headers: opts && opts.body ? { 'Content-Type': 'application/json' } : undefined,
    ...opts,
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    throw new Error(data.error || `Request failed (${res.status})`);
  }
  return data;
}

// ---------- App version ----------
// Fetched independently from the CLI version below - this one must always
// be instant, so it can't be allowed to wait on a slow/stuck CLI spawn.
async function loadVersion() {
  try {
    const { version } = await api('/version');
    $('app-version').textContent = `v${version}`;
  } catch (err) {
    $('app-version').textContent = '';
  }
}

// Separate, can be slow (spawns the CLI) or fail outright if it's not
// mounted - neither should hold up anything else on the page.
async function loadCliVersion() {
  try {
    const data = await api('/cli-version');
    $('cli-version').textContent = data.cliVersion ? `CLI ${data.cliVersion}` : '';
    state.cliVersion = data.cliVersion || null;
    state.artifactsSupported = !!data.artifactsSupported;
    state.artifactCategories = data.artifactCategories || [];
    state.artifactComponents = data.artifactComponents || [];
  } catch (err) {
    $('cli-version').textContent = '';
    state.cliVersion = null;
    state.artifactsSupported = false;
    state.artifactCategories = [];
    state.artifactComponents = [];
  }
  applyCliCapabilities();
}

// Rebuilds the Type dropdown and the Supplemental Downloads Content dropdown
// from the installed CLI's capabilities.
//   Type, CLI < 9.1.1:  Install + Upgrade (default) / Install / Upgrade
//   Type, CLI >= 9.1.1: Install (default) / Patch  ("Both" is dropped)
//   Content: "OCI artifacts" optgroup (CLI 9.1.1+ only: VKR + the --category
//            buckets) and an "ESX" optgroup (always).
// Preserves the current selections where they still exist.
function applyCliCapabilities() {
  const select = $('type-select');
  const previous = select.value;
  select.innerHTML = '';

  const addOption = (parent, value, label, dataset) => {
    const opt = document.createElement('option');
    opt.value = value;
    opt.textContent = label;
    Object.entries(dataset || {}).forEach(([k, v]) => (opt.dataset[k] = v));
    parent.appendChild(opt);
  };

  if (!state.artifactsSupported) {
    addOption(select, 'BOTH', 'Install + Upgrade');
    addOption(select, 'INSTALL', 'Install');
    addOption(select, 'UPGRADE', 'Upgrade');
  } else {
    addOption(select, 'INSTALL', 'Install');
    addOption(select, 'UPGRADE', 'Patch');
  }
  const stillThere = previous && [...select.options].some((o) => o.value === previous);
  select.value = stillThere ? previous : (state.artifactsSupported ? 'INSTALL' : 'BOTH');
  if (select._cs) select._cs.sync();

  const supp = $('supp-select');
  const prevSupp = supp.value;
  supp.innerHTML = '';
  if (state.artifactsSupported) {
    const group = document.createElement('optgroup');
    group.label = 'OCI Artifacts (CLI 9.1.1+)';
    for (const c of state.artifactComponents) addOption(group, `component=${c.key}`, c.label);
    for (const c of state.artifactCategories) addOption(group, `category=${c.key}`, c.label);
    supp.appendChild(group);
  }
  // ESX depot download - not version-gated (esx predates 9.1.1's artifacts
  // command). One option: it has no per-item selection to expand.
  const esxGroup = document.createElement('optgroup');
  esxGroup.label = 'ESX';
  addOption(esxGroup, 'esx', 'Vendor Add-Ons & Images');
  supp.appendChild(esxGroup);
  const keep = prevSupp && [...supp.options].some((o) => o.value === prevSupp);
  supp.value = keep ? prevSupp : supp.options[0].value;
  if (supp._cs) supp._cs.sync();

  // If the effective Type changed (e.g. CLI version resolved after the user
  // had already picked a release and the default moved from Both to
  // Install), re-list against the new filter.
  if (previous && select.value !== previous && state.browseMode === 'binaries' && state.selectedVersion) {
    loadBinaries();
  }
}

const isSupplemental = () => state.browseMode === 'content' || state.browseMode === 'esx';

// Swaps the binaries/artifacts table for the ESX depot panel (and back)
// depending on browseMode - esx download has no release/version concept at
// all, so it doesn't belong in the same table as everything else.
function updateBrowsePanels() {
  const isEsx = state.browseMode === 'esx';
  const isContent = state.browseMode === 'content';
  // Supplemental Downloads swaps SKU + Type for Content (+ Compatible With).
  $('sku-label').classList.toggle('hidden', isEsx || isContent);
  $('type-label').classList.toggle('hidden', isEsx || isContent);
  $('supp-label').classList.toggle('hidden', !(isEsx || isContent));
  $('th-type').textContent = isContent ? 'Listed For Release' : 'Type';
  $('table-panel').classList.toggle('hidden', isEsx);
  $('esx-panel').classList.toggle('hidden', !isEsx);
  $('current-version').textContent = isEsx
    ? 'No Release Needed'
    : isContent ? state.contentLabel : (state.selectedVersion || 'No Version Selected');
  updatePageTitle();
  if (isEsx) loadEsxConfig();
}

// ---------- Storage ----------
async function loadStorage() {
  try {
    const data = await api('/storage');
    const wrap = $('storage-bar-wrap');
    if (data.unavailable) {
      wrap.classList.add('hidden');
      return;
    }
    wrap.classList.remove('hidden');
    $('storage-bar-fill').style.width = `${data.usedPercent}%`;
    $('storage-bar-fill').classList.toggle('progress-bar-fill-warn', data.usedPercent >= 85);
    $('storage-bar-label').textContent = `${formatSize(data.usedBytes)} / ${formatSize(data.totalBytes)} (${data.usedPercent}%)`;
    wrap.title = `Depot Store: ${formatSize(data.freeBytes)} Free`;
  } catch (err) {
    $('storage-bar-wrap').classList.add('hidden');
  }
}

// ---------- Resource Usage (this container's own CPU/mem/disk) ----------
function setStatBar(prefix, percent, detailText) {
  const percentEl = $(`stat-${prefix}-percent`);
  const fillEl = $(`stat-${prefix}-fill`);
  const detailEl = $(`stat-${prefix}-detail`);

  if (percent == null) {
    percentEl.textContent = '–';
    fillEl.style.width = '0%';
    fillEl.classList.remove('progress-bar-fill-warn');
  } else {
    percentEl.textContent = `${percent}%`;
    fillEl.style.width = `${Math.min(percent, 100)}%`;
    fillEl.classList.toggle('progress-bar-fill-warn', percent >= 85);
  }
  detailEl.textContent = detailText;
}

async function loadSystemStats() {
  let stats;
  try {
    stats = await api('/system-stats');
  } catch (err) {
    return;
  }

  const cpu = stats.cpu;
  setStatBar('cpu', cpu ? cpu.percent : null, !cpu
    ? 'Unavailable'
    : cpu.limitCores
      ? `Of ${cpu.limitCores} Core${cpu.limitCores === 1 ? '' : 's'} Limit`
      : 'Of Host Cores (No Limit Set)');

  const mem = stats.memory;
  setStatBar('mem', mem ? mem.usedPercent : null, !mem
    ? 'Unavailable'
    : mem.limitBytes
      ? `${formatSize(mem.usedBytes)} / ${formatSize(mem.limitBytes)}`
      : `${formatSize(mem.usedBytes)} (No Limit Set)`);

  // Two disk cards side by side - depot store and the data volume
  // (token/CLI/job history). Indexed by position; either can be missing.
  const disks = stats.disk || [];
  [0, 1].forEach((i) => {
    const disk = disks[i];
    $(`stat-disk${i}-label`).textContent = disk && disk.label ? disk.label : (i === 0 ? 'Depot' : 'Data');
    setStatBar(`disk${i}`, disk ? disk.usedPercent : null,
      disk ? `${formatSize(disk.usedBytes)} / ${formatSize(disk.totalBytes)}` : 'Unavailable');
  });
}

// ---------- Upload CLI ----------
async function refreshUploadCliStatus() {
  try {
    const status = await api('/cli/status');
    $('upload-cli-status').textContent = status.installed
      ? `Installed — Updated ${fmtDateTime(status.installedAt)}`
      : 'No CLI installed yet — upload the tar.gz you downloaded from the Broadcom portal.';
  } catch (err) {
    $('upload-cli-status').textContent = '';
  }
}

$('upload-cli-submit-btn').addEventListener('click', () => {
  const input = $('upload-cli-input');
  const file = input.files[0];
  if (!file) {
    toast('Choose a tar.gz file first.', true);
    return;
  }

  const formData = new FormData();
  formData.append('archive', file);

  const progressWrap = $('upload-cli-progress-wrap');
  const progressFill = $('upload-cli-progress-fill');
  const progressLabel = $('upload-cli-progress-label');
  progressWrap.classList.remove('hidden');
  progressFill.style.width = '0%';
  progressLabel.textContent = 'Uploading…';
  $('upload-cli-submit-btn').disabled = true;

  const xhr = new XMLHttpRequest();
  xhr.open('POST', '/api/cli/install');
  xhr.upload.addEventListener('progress', (e) => {
    if (!e.lengthComputable) return;
    const percent = Math.round((e.loaded / e.total) * 100);
    progressFill.style.width = `${percent}%`;
    progressLabel.textContent = percent < 100 ? `Uploading… ${percent}%` : 'Extracting And Validating…';
  });
  xhr.onload = () => {
    $('upload-cli-submit-btn').disabled = false;
    progressWrap.classList.add('hidden');
    let data = {};
    try {
      data = JSON.parse(xhr.responseText);
    } catch (err) {
      // ignore - fall through to generic error text below
    }
    if (xhr.status >= 200 && xhr.status < 300) {
      toast('CLI installed.');
      input.value = '';
      refreshUploadCliStatus();
      loadCliVersion();
    } else {
      toast(data.error || `Upload failed (${xhr.status})`, true);
    }
  };
  xhr.onerror = () => {
    $('upload-cli-submit-btn').disabled = false;
    progressWrap.classList.add('hidden');
    toast('Upload failed - connection error.', true);
  };
  xhr.send(formData);
});

// ---------- Colors ----------
const COLOR_STORAGE_KEY = 'vcf-gui-colors';
const COLOR_FIELDS = [
  { key: 'bg', varName: '--bg', inputId: 'color-bg-input', default: '#000000' },
  { key: 'panel', varName: '--panel', inputId: 'color-panel-input', default: '#121212' },
  { key: 'border', varName: '--border', inputId: 'color-border-input', default: '#2c343d' },
  { key: 'text', varName: '--text', inputId: 'color-text-input', default: '#e7ecf1' },
  { key: 'textDim', varName: '--text-dim', inputId: 'color-textdim-input', default: '#9aa7b4' },
  { key: 'accent', varName: '--accent', inputId: 'color-accent-input', default: '#9b51e0' },
  { key: 'danger', varName: '--danger', inputId: 'color-danger-input', default: '#c0392b' },
];

function loadStoredColors() {
  try {
    return JSON.parse(localStorage.getItem(COLOR_STORAGE_KEY)) || {};
  } catch (err) {
    return {};
  }
}

function applyColors(colors) {
  const root = document.documentElement;
  COLOR_FIELDS.forEach(({ key, varName }) => {
    if (colors[key]) root.style.setProperty(varName, colors[key]);
  });
  if (colors.accent) root.style.setProperty('--accent-dim', `${colors.accent}22`);
}

function setStoredColor(key, value) {
  const colors = { ...loadStoredColors(), [key]: value };
  localStorage.setItem(COLOR_STORAGE_KEY, JSON.stringify(colors));
  applyColors(colors);
}

function initColorInputs() {
  const stored = loadStoredColors();
  COLOR_FIELDS.forEach(({ key, inputId, default: def }) => {
    $(inputId).value = stored[key] || def;
  });
}

COLOR_FIELDS.forEach(({ key, inputId }) => {
  $(inputId).addEventListener('input', (e) => setStoredColor(key, e.target.value));
});

$('color-reset-btn').addEventListener('click', () => {
  localStorage.removeItem(COLOR_STORAGE_KEY);
  const root = document.documentElement;
  COLOR_FIELDS.forEach(({ varName }) => root.style.removeProperty(varName));
  root.style.removeProperty('--accent-dim');
  initColorInputs();
  toast('Colors reset to default.');
});

// ---------- Token / settings ----------
async function refreshTokenStatus() {
  const status = await api('/token');
  $('token-status').textContent = status.saved
    ? `Saved (${status.preview}) — Updated ${fmtDateTime(status.savedAt)}`
    : 'No activation code saved yet.';
}

async function refreshDepotIdStatus() {
  const status = await api('/depot-id');
  $('depot-id-status').textContent = status.set
    ? `Current ID: ${status.id}`
    : 'No software depot ID set yet — generate one or paste an existing one below.';
}

// ---------- Scheduled refresh ----------
function updateScheduleDaysVisibility() {
  $('schedule-days-wrap').classList.toggle('hidden', $('schedule-mode-input').value !== 'weekly');
}

async function refreshScheduleStatus() {
  const data = await api('/schedule');
  $('schedule-enabled-input').checked = !!data.enabled;
  $('schedule-mode-input').value = data.mode || 'daily';
  if ($('schedule-mode-input')._cs) $('schedule-mode-input')._cs.sync();
  $('schedule-time-input').value = data.time || '03:00';
  document.querySelectorAll('.schedule-day-input').forEach((cb) => {
    cb.checked = (data.days || []).includes(Number(cb.value));
  });
  updateScheduleDaysVisibility();

  $('schedule-server-time').textContent = data.serverTime
    ? `${fmtDateTime(data.serverTime)}, ${data.serverTimeZone || 'Unknown Timezone'}`
    : '–';
  $('schedule-status').textContent = data.lastRunAt
    ? `Last Scheduled Scan: ${fmtDateTime(data.lastRunAt)}`
    : 'No scheduled scan has run yet.';
}

$('schedule-mode-input').addEventListener('change', updateScheduleDaysVisibility);

$('schedule-save-btn').addEventListener('click', async () => {
  const enabled = $('schedule-enabled-input').checked;
  const mode = $('schedule-mode-input').value;
  const time = $('schedule-time-input').value;
  const days = [...document.querySelectorAll('.schedule-day-input:checked')].map((cb) => Number(cb.value));

  try {
    await api('/schedule', { method: 'POST', body: JSON.stringify({ enabled, mode, time, days }) });
    toast('Schedule saved.');
    await refreshScheduleStatus();
  } catch (err) {
    toast(err.message, true);
  }
});

// ---------- Which releases the cache fill covers ----------
async function renderCacheReleases() {
  const wrap = $('cache-releases');
  const buckets = (state.releases || []).flatMap((f) => f.groups.map((g) => ({ family: f.label, bucket: g.bucket, label: g.label })));
  if (buckets.length === 0) { wrap.textContent = 'Releases not loaded yet.'; return; }
  let settings;
  try {
    settings = await api(`/cache/settings?known=${encodeURIComponent(buckets.map((b) => b.bucket).join(','))}`);
  } catch (err) { wrap.textContent = err.message; return; }
  const off = new Set(settings.disabled);
  wrap.innerHTML = '';
  const byFamily = new Map();
  for (const b of buckets) byFamily.set(b.family, [...(byFamily.get(b.family) || []), b]);
  for (const [family, list] of byFamily) {
    const row = document.createElement('div');
    row.className = 'cache-family';
    row.innerHTML = `<span class="cache-family-label">${escapeHtml(family)}</span>`;
    for (const b of list) {
      const label = document.createElement('label');
      label.className = 'checkbox-row';
      label.innerHTML = `<input type="checkbox" class="cache-release-input" value="${escapeHtml(b.bucket)}" ${off.has(b.bucket) ? '' : 'checked'} /> ${escapeHtml(b.bucket)}`;
      row.appendChild(label);
    }
    wrap.appendChild(row);
  }
}
$('cache-releases-save-btn').addEventListener('click', async () => {
  const disabled = [...document.querySelectorAll('.cache-release-input:not(:checked)')].map((cb) => cb.value);
  try {
    await api('/cache/settings', { method: 'POST', body: JSON.stringify({ disabled }) });
    toast('Saved. Applies to the next cache fill.');
  } catch (err) {
    toast(err.message, true);
  }
});

// ---------- Cache fill (boot / Refresh / schedule / Full refresh now) ----------
let cacheTimer = null;
function renderCacheStatus(st) {
  const bar = $('cache-progress');
  const btn = $('cache-refresh-btn');
  if (st.running) {
    const what = st.phase === 'releases' ? 'Scanning Releases…' : `Caching Lists… ${st.done} Of ${st.total}`;
    bar.textContent = `${what}${st.current ? ` (${st.current})` : ''}`;
    bar.classList.remove('hidden');
    btn.disabled = true;
    $('cache-status').textContent = `${st.mode === 'full' ? 'Full Refresh' : 'Filling Missing Lists'} Running: ${what}`;
  } else {
    bar.classList.add('hidden');
    btn.disabled = false;
    $('cache-status').textContent = st.finishedAt
      ? `Last Cache Run Finished ${fmtDateTime(st.finishedAt)}${st.failed ? ` - ${st.failed} List(s) Failed And Kept Their Old Data` : ''}${st.error ? ` - ${st.error}` : ''}`
      : '';
  }
}
async function pollCacheStatus() {
  try {
    const st = await api('/cache/status');
    renderCacheStatus(st);
    clearTimeout(cacheTimer);
    cacheTimer = setTimeout(pollCacheStatus, st.running ? 3000 : 20000);
  } catch (err) {
    clearTimeout(cacheTimer);
    cacheTimer = setTimeout(pollCacheStatus, 20000);
  }
}
$('cache-refresh-btn').addEventListener('click', async () => {
  try {
    await api('/cache/refresh', { method: 'POST' });
    toast('Full refresh started.');
  } catch (err) {
    toast(err.message, true);
  }
  pollCacheStatus();
});
pollCacheStatus();

// Only refreshes the Resource Usage cards - never touches Colors/Token/
// Depot ID fields, so it's safe to keep running while the user is mid-edit
// on anything else in this view. Polling only runs while the view is
// showing, not in the background.
let systemStatsInterval = null;

function stopSettingsPolling() {
  clearInterval(systemStatsInterval);
  systemStatsInterval = null;
}

$('settings-nav-btn').addEventListener('click', () => {
  switchView('settings');
  refreshUploadCliStatus();
  refreshTokenStatus().catch((err) => toast(err.message, true));
  refreshDepotIdStatus().catch((err) => toast(err.message, true));
  refreshScheduleStatus().catch((err) => toast(err.message, true));
  renderCacheReleases();
  initColorInputs();
  loadSystemStats();
  clearInterval(systemStatsInterval);
  systemStatsInterval = setInterval(loadSystemStats, 5000);
});

$('token-save-btn').addEventListener('click', async () => {
  const token = $('token-input').value;
  try {
    await api('/token', { method: 'POST', body: JSON.stringify({ token }) });
    $('token-input').value = '';
    toast('Activation code saved.');
    await refreshTokenStatus();
    loadReleases(true);
  } catch (err) {
    toast(err.message, true);
  }
});

$('token-clear-btn').addEventListener('click', async () => {
  try {
    await api('/token', { method: 'DELETE' });
    toast('Activation code cleared.');
    await refreshTokenStatus();
  } catch (err) {
    toast(err.message, true);
  }
});

$('depot-id-save-btn').addEventListener('click', async () => {
  const id = $('depot-id-input').value.trim();
  if (!id) {
    toast('Enter a software depot ID first.', true);
    return;
  }
  try {
    await api('/depot-id', { method: 'POST', body: JSON.stringify({ id }) });
    $('depot-id-input').value = '';
    toast('Software depot ID saved.');
    await refreshDepotIdStatus();
  } catch (err) {
    toast(err.message, true);
  }
});

$('depot-id-generate-btn').addEventListener('click', async () => {
  try {
    const result = await api('/depot-id/generate', { method: 'POST' });
    toast('New software depot ID generated — register it on the Broadcom portal.');
    await refreshDepotIdStatus();
    if (result.registerUrl) {
      $('depot-id-status').innerHTML += `<br/><a href="${result.registerUrl}" target="_blank" rel="noopener">Register This ID On The Broadcom Portal</a>`;
    }
  } catch (err) {
    toast(err.message, true);
  }
});

// ---------- Releases ----------
async function loadReleases(forceRefresh = false) {
  const list = $('releases-list');
  list.innerHTML = '<div class="hint">Scanning Depot For Releases…</div>';
  try {
    const data = await api(`/releases${forceRefresh ? '?refresh=true' : ''}`);
    state.releases = data.releases;
    renderReleases();
    $('releases-meta').textContent = `Last Scanned ${formatWhen(data.fetchedAt)}`;
  } catch (err) {
    list.innerHTML = `<div class="hint">Could not load releases: ${escapeHtml(err.message)}</div>`;
  }
}

function renderVersionItem(v) {
  const item = document.createElement('div');
  item.className = 'release-version-item';
  item.dataset.version = v.vcfVersion;
  item.innerHTML = `<span>${escapeHtml(v.vcfVersion)}</span><span class="date">${escapeHtml(v.releaseDate || '')}</span>`;
  item.addEventListener('click', () => selectVersion(v.vcfVersion, item));
  return item;
}

// Bucket groups are usually a.b.c with several a.b.c.d builds inside
// (rendered as their own collapsible sub-group), except the legacy 5.x line
// where the depot only exposes the bare a.b version itself with nothing
// further to drill into - those render as a plain leaf right under the
// family instead of a pointless single-child expand step.
function renderBucketGroup(group) {
  if (group.versions.length === 1 && group.versions[0].vcfVersion === group.bucket) {
    return renderVersionItem(group.versions[0]);
  }

  const groupEl = document.createElement('div');
  groupEl.className = 'release-group';

  const header = document.createElement('div');
  header.className = 'release-group-header';
  header.innerHTML = `<span><span class="caret">▸</span> ${escapeHtml(group.label)}</span><span class="meta">${group.versions.length}</span>`;
  header.addEventListener('click', () => groupEl.classList.toggle('open'));
  groupEl.appendChild(header);

  const versionsEl = document.createElement('div');
  versionsEl.className = 'release-versions';
  for (const v of group.versions) versionsEl.appendChild(renderVersionItem(v));
  groupEl.appendChild(versionsEl);

  return groupEl;
}

function renderReleases() {
  const list = $('releases-list');
  list.innerHTML = '';
  if (state.releases.length === 0) {
    list.innerHTML = '<div class="hint">No releases found.</div>';
    return;
  }

  for (const family of state.releases) {
    const familyEl = document.createElement('div');
    familyEl.className = 'release-family';

    const totalVersions = family.groups.reduce((n, g) => n + g.versions.length, 0);
    const header = document.createElement('div');
    header.className = 'release-family-header';
    header.innerHTML = `<span><span class="caret">▸</span> ${escapeHtml(family.label)}</span><span class="meta">${totalVersions}</span>`;
    header.addEventListener('click', () => familyEl.classList.toggle('open'));
    familyEl.appendChild(header);

    const groupsEl = document.createElement('div');
    groupsEl.className = 'release-family-groups';
    for (const group of family.groups) groupsEl.appendChild(renderBucketGroup(group));
    familyEl.appendChild(groupsEl);

    list.appendChild(familyEl);
  }
}

function selectVersion(version, el) {
  document.querySelectorAll('.release-version-item.active').forEach((n) => n.classList.remove('active'));
  if (el) el.classList.add('active');
  state.selectedVersion = version;
  // Picking a release leaves Supplemental Downloads (content / ESX).
  if (isSupplemental()) {
    state.browseMode = 'binaries';
    updateBrowsePanels();
  }
  switchView('browse');
  $('current-version').textContent = version;
  loadBinaries();
}

$('refresh-releases-btn').addEventListener('click', () => loadReleases(true));
$('releases-nav-header').addEventListener('click', () => switchView('browse'));

// ---------- Binaries ----------
$('sku-select').addEventListener('change', () => state.selectedVersion && loadBinaries());
$('type-select').addEventListener('change', () => {
  if (state.browseMode === 'binaries' && state.selectedVersion) loadBinaries();
});
$('search-input').addEventListener('input', (e) => {
  state.searchQuery = e.target.value;
  renderBinaries();
});

// Listings come from the server's persisted cache (lib/listingCache.js), so
// this is normally instant even while a download holds the CLI. Only a
// release/type never listed before - or `refresh` - runs the CLI.
//   refresh:  re-run the CLI; current rows stay on screen until it answers
//   keepRows: quiet re-read (e.g. a job just finished) - rows and selection kept
async function loadBinaries({ refresh = false, keepRows = false } = {}) {
  const mySeq = ++state.loadSeq;
  const inPlace = (refresh || keepRows) && state.binaries.length > 0;
  state.binariesError = null;
  if (inPlace) {
    state.listingRefreshing = refresh;
  } else {
    state.binariesLoading = true;
    state.binaries = [];
    state.selectedIds.clear();
    state.listingMeta = null;
    state.listingRefreshing = false;
  }
  renderBinaries();
  renderListingMeta();
  updateSelectionUi();

  try {
    const params = new URLSearchParams({
      version: state.selectedVersion,
      sku: $('sku-select').value,
      type: $('type-select').value,
      ...(refresh ? { refresh: 'true' } : {}),
    });
    const data = await api(`/binaries?${params}`);
    if (mySeq !== state.loadSeq) return; // a newer load started while this was in flight
    state.binaries = data.binaries;
    if (inPlace) {
      const ids = new Set(data.binaries.map((b) => b.id));
      for (const id of [...state.selectedIds]) if (!ids.has(id)) state.selectedIds.delete(id);
    }
    state.listingMeta = { fetchedAt: data.fetchedAt, cached: data.cached };
    applySort();
    if (refresh) toast('List refreshed from Broadcom.');
    if (data.fellBackToFamily && !inPlace) {
      toast(`No binaries pinned to exactly ${state.selectedVersion}; showing the full ${data.queriedVersion}.x family instead.`);
    }
  } catch (err) {
    if (mySeq !== state.loadSeq) return;
    if (inPlace) toast(err.message, true);
    else state.binariesError = err.message;
  } finally {
    if (mySeq === state.loadSeq) {
      state.binariesLoading = false;
      state.listingRefreshing = false;
      renderBinaries();
      renderListingMeta();
    }
  }
}

// Every time in the GUI is 24-hour, whatever the browser's locale.
const TIME_24H = { hour: '2-digit', minute: '2-digit', hourCycle: 'h23' };
function fmtTime(ts) {
  return new Date(ts).toLocaleTimeString([], TIME_24H);
}
function fmtDateTime(ts) {
  return new Date(ts).toLocaleString([], { ...TIME_24H, day: 'numeric', month: 'short', year: 'numeric' });
}

// "today 03:00" / "21 Nov, 03:00" - short enough for a one-line strip.
function formatWhen(ts) {
  if (!ts) return '';
  const d = new Date(ts);
  const time = fmtTime(ts);
  if (d.toDateString() === new Date().toDateString()) return `Today ${time}`;
  return `${d.toLocaleDateString([], { day: 'numeric', month: 'short' })}, ${time}`;
}

function renderListingMeta() {
  const strip = $('listing-meta');
  const meta = state.listingMeta;
  if (!meta && !state.listingRefreshing) {
    strip.classList.add('hidden');
    return;
  }
  strip.classList.remove('hidden');
  const btn = $('refresh-listing-btn');
  btn.disabled = state.listingRefreshing;
  if (state.listingRefreshing) {
    $('listing-meta-pill').textContent = 'Refreshing';
    $('listing-meta-pill').className = 'listing-pill listing-pill-busy';
    $('listing-meta-text').textContent = anyJobRunning()
      ? 'Queued behind the current download - this list stays usable meanwhile.'
      : 'Asking Broadcom for the latest list…';
    return;
  }
  $('listing-meta-pill').textContent = meta.cached ? 'Cached' : 'Fresh';
  $('listing-meta-pill').className = 'listing-pill';
  $('listing-meta-text').textContent = `Listed ${formatWhen(meta.fetchedAt)}. Download status is live from the depot.`;
}

$('refresh-listing-btn').addEventListener('click', () => {
  if (state.browseMode === 'content') loadContent({ refresh: true });
  else if (state.selectedVersion && state.browseMode === 'binaries') loadBinaries({ refresh: true });
});

function renderBinariesPlaceholder(text) {
  $('binaries-tbody').innerHTML = `<tr><td colspan="7" class="hint">${escapeHtml(text)}</td></tr>`;
  state.visibleBinaries = [];
  updateSelectionUi();
}

function renderBinaries() {
  const tbody = $('binaries-tbody');

  // The job poll calls this every few seconds while a download runs. Never
  // let it overwrite an in-flight load with a misleading "nothing here" -
  // a `binaries list` queues behind a running download on the single CLI
  // lock (see server cliRunner.js), so the request is still coming.
  if (state.binariesLoading) {
    renderBinariesPlaceholder(
      anyJobRunning()
        ? 'Waiting for the current download to finish before this release can be listed…'
        : 'Loading…'
    );
    return;
  }
  if (state.binariesError) {
    renderBinariesPlaceholder(state.binariesError);
    return;
  }
  if (!state.selectedVersion && state.browseMode !== 'content') {
    renderBinariesPlaceholder('Pick a version from the left to list its binaries.');
    return;
  }

  tbody.innerHTML = '';

  if (state.binaries.length === 0) {
    state.visibleBinaries = [];
    tbody.innerHTML = '<tr><td colspan="7" class="hint">No binaries found for this version/filter combination.</td></tr>';
    updateSelectionUi();
    return;
  }

  const query = state.searchQuery.trim().toLowerCase();
  const visible = state.binaries.filter(
    (b) =>
      !query || (b.component_full_name || '').toLowerCase().includes(query)
  );
  state.visibleBinaries = visible;

  if (visible.length === 0) {
    tbody.innerHTML = '<tr><td colspan="7" class="hint">No binaries match your search.</td></tr>';
    updateSelectionUi();
    return;
  }

  // Supplemental Downloads: group rows under their component (default order
  // only - sorting by a column shows a flat list).
  const inContent = state.browseMode === 'content';
  let lastName = null;
  for (const b of visible) {
    if (inContent && !state.sortKey && b.component_full_name !== lastName) {
      lastName = b.component_full_name;
      const n = visible.filter((x) => x.component_full_name === lastName).length;
      const g = document.createElement('tr');
      g.className = 'grp-row';
      g.innerHTML = `<td colspan="7">${escapeHtml(lastName)}<span class="meta">${n} Version${n === 1 ? '' : 's'}</span></td>`;
      tbody.appendChild(g);
    }
    const tr = document.createElement('tr');
    const live = state.liveStatusByBinaryId[b.id];
    if ((live && live.status === 'done') || (!live && b.downloaded)) tr.classList.add('row-downloaded');

    tr.innerHTML = `
      <td><input type="checkbox" class="row-check" data-id="${escapeHtml(b.id)}" ${state.selectedIds.has(b.id) ? 'checked' : ''} /></td>
      <td>${escapeHtml(b.component_full_name || '')}</td>
      <td>${escapeHtml(b.version || '')}</td>
      <td>${inContent ? (b.releases || []).map((r) => `<span class="rel-chip">${escapeHtml(r)}</span>`).join('') : escapeHtml(b.type || '')}</td>
      <td>${escapeHtml(b.release_date || '')}</td>
      <td>${escapeHtml(b.size || '')}</td>
      <td>${downloadedCellHtml(b, live)}</td>
    `;
    tbody.appendChild(tr);
  }

  tbody.querySelectorAll('.row-check').forEach((cb) => {
    cb.addEventListener('change', () => {
      if (cb.checked) state.selectedIds.add(cb.dataset.id);
      else state.selectedIds.delete(cb.dataset.id);
      updateSelectionUi();
    });
  });

  updateSelectionUi();
}

function downloadedCellHtml(b, live) {
  if (live) {
    if (live.status === 'pending') return '<span class="pending-badge">Pending</span>';
    if (live.status === 'downloading') {
      return `<div class="progress-cell"><div class="progress-bar"><div class="progress-bar-fill" style="width:${live.percent}%"></div></div><span class="progress-bar-label">${live.percent}%</span></div>`;
    }
    if (live.status === 'done') return '<span class="downloaded-badge">✓ Downloaded</span>';
    if (live.status === 'failed' || live.status === 'cancelled') {
      return `<span class="failed-badge">${live.status === 'failed' ? 'Failed' : 'Cancelled'}</span>`;
    }
  }
  if (b.downloaded) return '<span class="downloaded-badge">✓ Downloaded</span>';
  if (b.incomplete) return '<span class="failed-badge" title="A file for this row is on disk but its size differs from Broadcom\'s published size - likely truncated. Select it and use Verify, then Delete and re-download.">Incomplete</span>';
  if (b.partial) return '<span class="partial-badge" title="Some files present but the OCI image pull is incomplete">Partial</span>';
  return '';
}

// ---------- Sorting ----------
function parseDate(str) {
  const m = /^(\d{1,2})\/(\d{1,2})\/(\d{4})$/.exec((str || '').trim());
  if (!m) return 0;
  return new Date(Number(m[3]), Number(m[1]) - 1, Number(m[2])).getTime();
}

// Versions compare numerically per part (9.1.10 after 9.1.2), whatever else is in the tag ("v1.31.1+vmware.1" -> 1.31.1.1).
const normVer = (v) => String(v || '').replace(/[^0-9.]/g, '.').replace(/\.+/g, '.').replace(/^\./, '');
// The newest release a row is listed for (Supplemental Downloads' "Listed for release" column).
const newestRelease = (b) => (b.releases || []).map(normVer).sort(cmpVersion).pop() || '';

const SORT_ACCESSORS = {
  component_full_name: (b) => (b.component_full_name || '').toLowerCase(),
  version: (b) => normVer(b.version),
  type: (b) => (b.type || '').toLowerCase(),   // the column is "Type" for releases, "Listed for release" for Supplemental Downloads
  release_date: (b) => parseDate(b.release_date),
  size: (b) => parseSize(b.size),
  downloaded: (b) => (b.downloaded ? 2 : b.partial || b.incomplete ? 1 : 0),
};
// Columns that need more than "string or number": Version is a dotted number, "Listed for release" is a list.
const SORT_COMPARE = {
  version: (a, b) => cmpVersion(normVer(a.version), normVer(b.version)),
  type: (a, b) => (state.browseMode === 'content'
    ? cmpVersion(newestRelease(a), newestRelease(b)) || (a.releases || []).length - (b.releases || []).length
    : (a.type || '').localeCompare(b.type || '')),
};

function applySort() {
  if (!state.sortKey) return;
  const accessor = SORT_ACCESSORS[state.sortKey];
  const dir = state.sortDir;
  const custom = SORT_COMPARE[state.sortKey];
  state.binaries.sort((a, b) => {
    if (custom) return custom(a, b) * dir;
    const av = accessor(a);
    const bv = accessor(b);
    return typeof av === 'string' ? av.localeCompare(bv) * dir : (av - bv) * dir;
  });
}

function updateSortIndicators() {
  for (const key of Object.keys(SORT_ACCESSORS)) {
    const indicator = document.querySelector(`#sort-${key} .sort-indicator`);
    indicator.textContent = key === state.sortKey ? (state.sortDir === 1 ? '▲' : '▼') : '';
  }
}

function setSort(key) {
  if (state.sortKey === key) {
    state.sortDir *= -1;
  } else {
    state.sortKey = key;
    state.sortDir = 1;
  }
  applySort();
  renderBinaries();
  updateSortIndicators();
}

for (const key of Object.keys(SORT_ACCESSORS)) {
  $(`sort-${key}`).addEventListener('click', () => setSort(key));
}

$('select-all').addEventListener('change', (e) => {
  const checked = e.target.checked;
  document.querySelectorAll('.row-check').forEach((cb) => {
    cb.checked = checked;
    if (checked) state.selectedIds.add(cb.dataset.id);
    else state.selectedIds.delete(cb.dataset.id);
  });
  updateSelectionUi();
});

function parseSize(str) {
  const m = /^([\d.]+)\s*(KiB|MiB|GiB|TiB|B)$/i.exec((str || '').trim());
  if (!m) return 0;
  const val = parseFloat(m[1]);
  const mult = { B: 1, KiB: 1024, MiB: 1024 ** 2, GiB: 1024 ** 3, TiB: 1024 ** 4 }[m[2]];
  return val * mult;
}

function formatSize(bytes) {
  if (bytes === 0) return '0 B';
  const units = ['B', 'KiB', 'MiB', 'GiB', 'TiB'];
  let i = 0;
  while (bytes >= 1024 && i < units.length - 1) {
    bytes /= 1024;
    i++;
  }
  return `${bytes.toFixed(1)} ${units[i]}`;
}

function updateSelectionUi() {
  const selected = state.binaries.filter((b) => state.selectedIds.has(b.id));
  const count = selected.length;
  const totalBytes = selected.reduce((sum, b) => sum + parseSize(b.size), 0);
  // Deletable = anything on disk. For artifacts that includes "partial"
  // rows (interrupted OCI pulls) so a half-download can be cleared out.
  const downloadedCount = selected.filter(
    (b) => b.downloaded || b.incomplete || (state.browseMode === 'content' && b.partial)
  ).length;

  $('selection-summary').textContent = count > 0 ? `${count} Selected — ${formatSize(totalBytes)}` : '';
  $('download-btn').disabled = count === 0;
  $('delete-btn').disabled = downloadedCount === 0;
  $('verify-btn').disabled = state.browseMode === 'content' || downloadedCount === 0;
  $('delete-btn').textContent = downloadedCount > 0 ? `Delete Selected (${downloadedCount})` : 'Delete Selected';

  const visibleSelected = state.visibleBinaries.filter((b) => state.selectedIds.has(b.id)).length;
  $('select-all').checked = state.visibleBinaries.length > 0 && visibleSelected === state.visibleBinaries.length;
}

// ---------- Downloads: jobs, history, live per-row status ----------
let jobPollTimer = null;

async function refreshJobs() {
  try {
    const data = await api('/downloads');
    if (data.serverNow) state.serverSkew = data.serverNow - Date.now();
    const wasRunning = new Set(state.jobs.filter((j) => j.status === 'running').map((j) => j.id));
    state.jobs = data.jobs;
    updateLiveStatusMap();
    // A job just finished: re-read the table so its rows pick up the depot's
    // Downloaded/Incomplete state (cheap - the listing comes from the cache).
    const justFinished = state.jobs.some((j) => wasRunning.has(j.id) && j.status !== 'running');
    if (justFinished && !state.binariesLoading) {
      if (state.browseMode === 'content') loadContent({ keepRows: true });
      else if (state.selectedVersion && state.browseMode === 'binaries') loadBinaries({ keepRows: true });
    }
    renderBinaries();
    if (state.listingRefreshing) renderListingMeta();
    if (!$('downloads-view').classList.contains('hidden')) renderDownloadsList();

    const anyRunning = state.jobs.some((j) => j.status === 'running');
    if (anyRunning) loadStorage();
    if (anyRunning && !jobPollTimer) {
      jobPollTimer = setInterval(refreshJobs, 3000);
    } else if (!anyRunning && jobPollTimer) {
      clearInterval(jobPollTimer);
      jobPollTimer = null;
    }
  } catch (err) {
    // Silent - a failed poll shouldn't spam toasts every few seconds.
  }
}

function updateLiveStatusMap() {
  const map = {};
  for (const job of state.jobs) {
    if (job.status !== 'running') continue;
    for (const b of job.binaries) {
      map[b.id] = { status: b.status, percent: b.percent };
    }
  }
  state.liveStatusByBinaryId = map;
}

function jobBinaryStatusHtml(b) {
  const percent = Math.max(0, Math.min(100, b.percent || 0));
  switch (b.status) {
    case 'downloading':
      return `<div class="progress-cell"><div class="progress-bar"><div class="progress-bar-fill" style="width:${percent}%"></div></div><span class="progress-bar-label">${percent}%</span></div>`;
    case 'done':
      return '<span class="downloaded-badge">✓ Downloaded</span>';
    case 'failed':
      return '<span class="failed-badge">Failed</span>';
    case 'cancelled':
      return '<span class="failed-badge">Cancelled</span>';
    default:
      return '<span class="pending-badge">Pending</span>';
  }
}

const JOB_ICON = { done: '✓', failed: '!', cancelled: '!' };

// One item row: status icon, name + version, size, status/progress, plus a
// timing line (rate/ETA while downloading, estimate while pending, duration
// once done) when there's anything to say.
function jobItemHtml(b, timing = '') {
  const status = b.status || 'pending';
  return `
    <div class="job-item${status === 'downloading' ? ' job-item-now' : ''}">
      <span class="job-icon job-icon-${escapeHtml(status)}">${JOB_ICON[status] || ''}</span>
      <span class="job-item-name">
        <span class="job-item-title">${escapeHtml(b.fullName || b.component || '')}</span>
        ${b.version ? `<span class="job-item-version">${escapeHtml(b.version)}</span>` : ''}
      </span>
      <span class="job-item-size">${escapeHtml(b.size || '')}</span>
      <span class="job-item-status">${jobBinaryStatusHtml(b)}${timing ? `<span class="job-item-timing">${timing}</span>` : ''}</span>
    </div>`;
}

// Bytes done / total across a job, from each item's listed size and percent.
function jobTotals(job) {
  let total = 0;
  let done = 0;
  for (const b of job.binaries || []) {
    const size = parseSize(b.size);
    total += size;
    done += b.status === 'done' ? size : (size * Math.max(0, Math.min(100, b.percent || 0))) / 100;
  }
  return { total, done };
}

// Older jobs (pre-1.5.2.1) have no label: fall back to the first item's
// VCF version (a.b.c.d from a.b.c.d.build).
function jobTitle(job) {
  // History saved before 1.6.1 holds the old capitalisation of this one.
  if (job.label) return job.label.replace('VCF CLI & plugins', 'VCF CLI & Plugins');
  if (job.mode === 'verify') return 'Verify';
  const v = (job.binaries || []).map((b) => b.version).find(Boolean);
  return v ? String(v).split('.').slice(0, 4).join('.') : 'Download';
}

function formatRange(job) {
  const start = formatWhen(job.startedAt);
  if (!job.finishedAt) return `Started ${start}`;
  const sameDay = new Date(job.startedAt).toDateString() === new Date(job.finishedAt).toDateString();
  const end = sameDay
    ? fmtTime(job.finishedAt)
    : formatWhen(job.finishedAt);
  return `${start} – ${end}`;
}

// ---------- Timing: rate / ETA / durations (Downloads page only) ----------
// The server tracks each item's bytes, first/last progress time and a
// smoothed rate (jobStore.trackBytes). A rate older than this is ignored -
// that item has stopped reporting (finished, or the CLI moved on).
// The CLI's progress lines are NOT once a second: they back off (2s, 4s, 8s,
// 16s, 32s) and settle at one per ~60s, so a fixed 6s threshold called every
// healthy long download "stalled". Stale = quiet for well over the longest
// gap this item has shown (server-tracked maxGapMs), floor 6s, cap 10 min.
const RATE_STALE_MIN_MS = 6000;
function staleMs(x) {
  return Math.min(Math.max(RATE_STALE_MIN_MS, 2.5 * (x.maxGapMs || 0)), 10 * 60 * 1000);
}

function serverNow() {
  return Date.now() + (state.serverSkew || 0);
}

function formatDuration(ms) {
  const total = Math.max(0, Math.round(ms / 1000));
  if (total < 60) return `${total}s`;
  const m = Math.floor(total / 60);
  if (m < 60) return `${m}m ${String(total % 60).padStart(2, '0')}s`;
  const h = Math.floor(m / 60);
  if (h < 24) return `${h}h ${String(m % 60).padStart(2, '0')}m`;
  return `${Math.floor(h / 24)}d ${h % 24}h`;
}

function formatClock(ts) {
  return formatWhen(ts).replace(/^Today /, '');
}

function formatRate(bps) {
  return `${formatSize(bps)}/s`;
}

function liveRate(b) {
  if (b.status !== 'downloading' || !b.rateBps || !b.lastAt) return 0;
  return serverNow() - b.lastAt < staleMs(b) ? b.rateBps : 0;
}

function bytesLeft(b) {
  if (b.status === 'done' || b.status === 'failed' || b.status === 'cancelled') return 0;
  return Math.max(0, parseSize(b.size) - (b.bytesDone || 0));
}

// Whole-job estimate plus a per-item breakdown. Items download in the order
// they were requested (the CLI works through its --id list), so a pending
// item's start is everything ahead of it at the current overall rate.
function jobTiming(job) {
  const items = job.binaries || [];
  const jobFresh = job.status === 'running' && job.rateBps && job.lastAt && serverNow() - job.lastAt < staleMs(job);
  const rate = jobFresh ? job.rateBps : 0;
  const now = serverNow();
  const perItem = new Map();
  let queued = 0; // bytes ahead of the next item, in request order

  const ordered = [
    ...items.filter((b) => b.status === 'downloading'),
    ...items.filter((b) => b.status !== 'downloading'),
  ];
  for (const b of ordered) {
    const left = bytesLeft(b);
    if (b.status === 'downloading') {
      const parts = [];
      if (liveRate(b)) {
        parts.push(formatRate(liveRate(b)));
        if (left) parts.push(`${formatDuration((left / liveRate(b)) * 1000)} Left`);
        if (b.startedAt) parts.push(`${formatDuration(now - b.startedAt)} So Far`);
      } else if (b.lastAt) {
        // The CLI only reports completion for the whole batch, so an item
        // it has moved past sits here until the job ends - say so plainly
        // rather than counting up a misleading "so far".
        parts.push(`No Progress For ${formatDuration(now - b.lastAt)}`);
      } else {
        parts.push('Starting…');
      }
      perItem.set(b.id, parts.join(' · '));
    } else if (left && rate) {
      const startsIn = (queued / rate) * 1000;
      perItem.set(b.id, `~${formatDuration((left / rate) * 1000)} · From ≈ ${formatClock(now + startsIn)}`);
    } else if (b.status === 'done' && b.startedAt && b.lastAt > b.startedAt) {
      const took = b.lastAt - b.startedAt;
      const size = parseSize(b.size);
      perItem.set(b.id, `In ${formatDuration(took)}${size ? ` · Avg ${formatRate(size / (took / 1000))}` : ''}`);
    }
    queued += left;
  }

  const remaining = items.reduce((sum, b) => sum + bytesLeft(b), 0);
  return {
    rate,
    elapsed: (job.finishedAt || now) - job.startedAt,
    etaMs: rate && remaining ? (remaining / rate) * 1000 : null,
    perItem,
  };
}

const ITEM_ORDER = { downloading: 0, pending: 1, failed: 2, cancelled: 2, done: 3 };
const DOWNLOAD_FILTERS = [
  ['all', 'All', () => true],
  ['active', 'In Progress / Pending', (b) => b.status === 'downloading' || b.status === 'pending' || !b.status],
  ['done', 'Done', (b) => b.status === 'done'],
  ['failed', 'Failed', (b) => b.status === 'failed' || b.status === 'cancelled'],
];

// A running job: summary bar, filter chips, and every item with the one
// downloading now pinned on top.
function runningJobHtml(job) {
  const items = job.binaries || [];
  const { total, done } = jobTotals(job);
  const pct = total > 0 ? Math.floor((done / total) * 100) : 0;
  const doneCount = items.filter((b) => b.status === 'done').length;
  // The item the CLI reported on most recently - earlier ones can linger as
  // "downloading" until the batch ends (see jobTiming).
  const now = items
    .filter((b) => b.status === 'downloading')
    .sort((a, b) => (b.lastAt || 0) - (a.lastAt || 0))[0];
  const timing = jobTiming(job);
  const filter = DOWNLOAD_FILTERS.find(([key]) => key === state.downloadsFilter) || DOWNLOAD_FILTERS[0];
  const shown = items
    .filter(filter[2])
    .slice()
    .sort((a, b) => (ITEM_ORDER[a.status] ?? 1) - (ITEM_ORDER[b.status] ?? 1) || (a === now ? -1 : b === now ? 1 : 0));

  const chips = DOWNLOAD_FILTERS.map(
    ([key, label, fn]) =>
      `<button type="button" class="job-chip" data-filter="${key}" aria-pressed="${key === filter[0]}">${label} <span>${items.filter(fn).length}</span></button>`
  ).join('');

  return `
    <section class="job-card job-card-running" data-job-id="${escapeHtml(job.id)}">
      <div class="job-card-head">
        <div class="job-card-title">
          <span class="job-status-badge job-status-running">Running</span>
          <span class="job-card-label">${escapeHtml(jobTitle(job))}</span>
          <span class="meta">${escapeHtml(formatRange(job))} · ${items.length} Item${items.length === 1 ? '' : 's'}</span>
        </div>
        <button type="button" class="btn btn-ghost btn-small job-log-btn">View Log</button>
      </div>
      <div class="job-overall">
        <div class="progress-bar job-overall-bar"><div class="progress-bar-fill" style="width:${total > 0 ? ((done / total) * 100).toFixed(1) : 0}%"></div></div>
        <div class="job-overall-stats">
          <span><b>${pct}%</b> Overall</span>
          ${total > 0 ? `<span><b>${formatSize(done)}</b> Of ${formatSize(total)}</span>` : ''}
          <span><b>${doneCount}</b> Of ${items.length} Done</span>
          ${timing.rate ? `<span><b>${formatRate(timing.rate)}</b></span>` : ''}
          <span>Elapsed <b>${formatDuration(timing.elapsed)}</b></span>
          <span>ETA <b>${timing.etaMs != null ? `${formatDuration(timing.etaMs)}` : '—'}</b>${timing.etaMs != null ? ` · Done ≈ ${escapeHtml(formatClock(serverNow() + timing.etaMs))}` : timing.rate ? '' : ' (Measuring…)'}</span>
          ${now ? `<span>Now: <b>${escapeHtml(now.fullName || now.component || '')}</b></span>` : ''}
        </div>
      </div>
      ${items.length > 1 ? `<div class="job-chips">${chips}</div>` : ''}
      <div class="job-items">${shown.map((b) => jobItemHtml(b, timing.perItem.get(b.id) || '')).join('') || '<div class="job-item-empty">Nothing in this filter.</div>'}</div>
    </section>`;
}

// A finished job: one summary line, expandable to the item list.
function finishedJobHtml(job) {
  const items = job.binaries || [];
  const failed = items.filter((b) => b.status === 'failed' || b.status === 'cancelled').length;
  const { total } = jobTotals(job);
  const timing = jobTiming(job);
  const took = job.finishedAt ? job.finishedAt - job.startedAt : 0;
  const avg = job.mode !== 'verify' && total && took ? ` · Avg ${formatRate(total / (took / 1000))}` : '';
  const open = state.openJobIds.has(job.id);
  const badge = job.status === 'complete' ? 'complete' : 'error';
  return `
    <details class="job-card job-card-finished" data-job-id="${escapeHtml(job.id)}"${open ? ' open' : ''}>
      <summary>
        <span class="job-status-badge job-status-${badge}">${escapeHtml(capitalise(job.status))}</span>
        <span class="job-summary-text"><b>${escapeHtml(jobTitle(job))}</b> · ${items.length} Item${items.length === 1 ? '' : 's'}${failed ? `, ${failed} Failed` : ''} · ${escapeHtml(formatRange(job))}${took ? ` · Took ${formatDuration(took)}${avg}` : ''}</span>
        <span class="job-summary-size">${job.mode === 'verify' || !total ? '' : formatSize(total)}</span>
        <span class="job-chevron" aria-hidden="true">›</span>
      </summary>
      <div class="job-items">${items.map((b) => jobItemHtml(b, timing.perItem.get(b.id) || '')).join('')}</div>
      <div class="job-card-foot"><button type="button" class="btn btn-ghost btn-small job-log-btn">View Log</button></div>
    </details>`;
}

function renderDownloadsList() {
  const list = $('downloads-list');
  const running = state.jobs.filter((j) => j.status === 'running');
  const finished = state.jobs.filter((j) => j.status !== 'running');
  $('downloads-summary').textContent = state.jobs.length
    ? `${running.length} Running · ${finished.length} Finished`
    : '';

  if (state.jobs.length === 0) {
    list.innerHTML = '<div class="hint">No downloads yet. Pick a release, tick what you need and press Download Selected.</div>';
    return;
  }

  // Re-rendered every 3s while a job runs - keep the reader's place.
  const scrollTop = list.scrollTop;
  list.innerHTML = `
    ${running.map(runningJobHtml).join('')}
    ${finished.length ? `<div class="downloads-section-label">History</div>${finished.map(finishedJobHtml).join('')}` : ''}`;
  list.scrollTop = scrollTop;

  list.querySelectorAll('.job-card').forEach((card) => {
    const jobId = card.dataset.jobId;
    card.querySelectorAll('.job-log-btn').forEach((btn) =>
      btn.addEventListener('click', (e) => {
        e.preventDefault();
        openDownloadLog(jobId);
      })
    );
    if (card.tagName === 'DETAILS') {
      card.addEventListener('toggle', () => {
        if (card.open) state.openJobIds.add(jobId);
        else state.openJobIds.delete(jobId);
      });
    }
  });
  list.querySelectorAll('.job-chip').forEach((chip) =>
    chip.addEventListener('click', () => {
      state.downloadsFilter = chip.dataset.filter;
      renderDownloadsList();
    })
  );
}

$('downloads-nav-btn').addEventListener('click', () => {
  switchView('downloads');
  renderDownloadsList();
  refreshJobs();
});

// ---------- Download ----------
function openDownloadLog(jobId) {
  $('download-modal').classList.remove('hidden');
  $('download-log').textContent = '';
  if (jobId) streamDownload(jobId);
}

$('download-btn').addEventListener('click', async () => {
  const ids = [...state.selectedIds];
  if (ids.length === 0) return;
  const binaries = state.binaries.filter((b) => state.selectedIds.has(b.id));

  const typeLabel = $('type-select').selectedOptions[0] ? $('type-select').selectedOptions[0].textContent : '';
  const payload = { ids, binaries, label: [state.selectedVersion, typeLabel].filter(Boolean).join(' · ') };
  if (state.browseMode === 'content') {
    // Each row carries the release it is downloaded against (queryVersion =
    // its newest) and its category/component filter.
    payload.mode = 'artifacts';
    payload.sku = 'VCF';
    payload.label = `Supplemental · ${state.contentLabel}`;
  }

  openDownloadLog(null);

  try {
    const { jobId } = await api('/download', { method: 'POST', body: JSON.stringify(payload) });
    streamDownload(jobId);
    refreshJobs();
  } catch (err) {
    appendLog(`Error: ${err.message}`);
  }
});

// Re-checks already-downloaded binaries against the size + SHA-256 Broadcom
// publishes in the depot's own product version catalog (server-side job, no
// CLI involved). Binaries mode only - OCI artifacts carry their own .sha256
// sidecars and are judged complete by artifactsIndex.
$('verify-btn').addEventListener('click', async () => {
  const binaries = state.binaries.filter(
    (b) => state.selectedIds.has(b.id) && (b.downloaded || b.incomplete)
  );
  if (binaries.length === 0) return;
  openDownloadLog(null);
  try {
    const { jobId } = await api('/download', {
      method: 'POST',
      body: JSON.stringify({
        mode: 'verify',
        ids: binaries.map((b) => b.id),
        binaries,
        label: `${state.selectedVersion || ''} · Verify`,
      }),
    });
    streamDownload(jobId);
    refreshJobs();
  } catch (err) {
    appendLog(`Error: ${err.message}`);
  }
});

// App-themed replacement for window.confirm() (the browser's own dialog
// ignores the theme and is labelled "An embedded page at ..." inside the
// vcf-lab-toolkit iframe). Resolves true/false. Destructive confirms focus
// Cancel so a stray Enter can't delete anything; Esc / backdrop click cancel.
function confirmDialog({ title, message, confirmLabel = 'OK', danger = false }) {
  return new Promise((resolve) => {
    const modal = $('confirm-modal');
    const ok = $('confirm-ok-btn');
    const cancel = $('confirm-cancel-btn');
    const previousFocus = document.activeElement;
    $('confirm-title').textContent = title;
    $('confirm-message').textContent = message;
    ok.textContent = confirmLabel;
    ok.className = `btn ${danger ? 'btn-danger' : 'btn-primary'}`;
    modal.classList.remove('hidden');
    (danger ? cancel : ok).focus();

    function done(result) {
      modal.classList.add('hidden');
      ok.removeEventListener('click', onOk);
      cancel.removeEventListener('click', onCancel);
      modal.removeEventListener('mousedown', onBackdrop);
      document.removeEventListener('keydown', onKey, true);
      if (previousFocus && previousFocus.focus) previousFocus.focus();
      resolve(result);
    }
    const onOk = () => done(true);
    const onCancel = () => done(false);
    const onBackdrop = (e) => { if (e.target === modal) done(false); };
    const onKey = (e) => {
      if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); done(false); }
      else if (e.key === 'Tab') { // keep focus inside the dialog
        e.preventDefault();
        (document.activeElement === ok ? cancel : ok).focus();
      }
    };
    ok.addEventListener('click', onOk);
    cancel.addEventListener('click', onCancel);
    modal.addEventListener('mousedown', onBackdrop);
    document.addEventListener('keydown', onKey, true);
  });
}

$('delete-btn').addEventListener('click', async () => {
  const artifacts = state.browseMode === 'content';
  const toDelete = state.binaries.filter(
    (b) => state.selectedIds.has(b.id) && (b.downloaded || b.incomplete || (artifacts && b.partial))
  );
  if (toDelete.length === 0) return;

  const noun = artifacts ? 'Artifact' : 'Binary';
  const count = `${toDelete.length} ${toDelete.length === 1 ? noun : artifacts ? 'Artifacts' : 'Binaries'}`;
  const confirmed = await confirmDialog({
    title: `Delete ${count}?`,
    message: "This removes the files from the depot store on disk and can't be undone.",
    confirmLabel: 'Delete',
    danger: true,
  });
  if (!confirmed) return;

  try {
    const result = await api('/delete', {
      method: 'POST',
      body: JSON.stringify({
        ...(artifacts ? { mode: 'artifacts' } : {}),
        binaries: toDelete.map((b) => ({ component: b.component, version: b.version, type: b.type })),
      }),
    });
    // Update in place rather than re-running loadBinaries(): a fresh
    // `binaries list` would queue behind any in-progress download on the
    // CLI lock, and the server has already invalidated its depot index.
    for (const b of toDelete) {
      b.downloaded = false;
      b.partial = false;
      b.incomplete = false;
    }
    state.selectedIds.clear();
    applySort();
    renderBinaries();
    updateSelectionUi();

    const fileCount = (result.removed || []).length;
    toast(
      fileCount > 0
        ? `Deleted ${fileCount} file${fileCount === 1 ? '' : 's'} from the depot store.`
        : 'Nothing left on disk for the selected binaries.'
    );
  } catch (err) {
    toast(err.message, true);
  }
});

// ---------- ESX depot ----------
// No list/select-rows step here (the CLI has no `esx list` and `esx
// download` takes no per-item selection) - just a host-platform scoping
// checklist, synced via /api/esx/host-versions, then one unscoped
// `esx download` job streamed through the same modal as everything else.
let esxHostVersions = []; // [{key, label, enabled}]

async function loadEsxConfig() {
  const wrap = $('esx-host-versions');
  wrap.innerHTML = '<div class="hint">Loading…</div>';
  try {
    const data = await api('/esx/config');
    esxHostVersions = data.hostPlatforms || [];
    renderEsxHostVersions();
  } catch (err) {
    wrap.innerHTML = `<div class="hint">Could not load ESX configuration: ${escapeHtml(err.message)}</div>`;
  }
}

function renderEsxHostVersions() {
  const wrap = $('esx-host-versions');
  wrap.innerHTML = '';
  if (esxHostVersions.length === 0) {
    wrap.innerHTML = '<div class="hint">No ESXi platform lines available.</div>';
    return;
  }
  for (const h of esxHostVersions) {
    const label = document.createElement('label');
    label.className = 'checkbox-row';
    label.innerHTML = `<input type="checkbox" class="esx-host-check" data-key="${escapeHtml(h.key)}" ${h.enabled ? 'checked' : ''} /> ${escapeHtml(h.label)}`;
    wrap.appendChild(label);
  }
}

$('esx-download-btn').addEventListener('click', async () => {
  const enabled = [...document.querySelectorAll('.esx-host-check:checked')].map((cb) => cb.dataset.key);
  if (enabled.length === 0) {
    toast('Pick at least one ESXi platform line first.', true);
    return;
  }

  const btn = $('esx-download-btn');
  const originalLabel = btn.textContent;
  btn.disabled = true;
  try {
    // Persist the checked lines to the CLI's own config before downloading
    // - esx download has no way to scope itself per-invocation. This is a
    // real CLI invocation (JVM startup + compatibility-data fetch), so it
    // routinely takes 10-30s - without an interim label the button just
    // sits greyed out that whole time with nothing else on screen, which
    // reads as stuck even though it's working.
    btn.textContent = 'Syncing ESXi Platform Selection…';
    const synced = await api('/esx/host-versions', { method: 'POST', body: JSON.stringify({ enabled }) });
    esxHostVersions = synced.hostPlatforms || esxHostVersions;
    renderEsxHostVersions();

    const binaries = [
      {
        id: 'esx-depot',
        component: 'ESX',
        component_full_name: 'ESX depot (base images, IOVP drivers, vendor add-ons, VMware Tools)',
        version: '',
        size: '',
      },
    ];

    btn.textContent = 'Starting Download…';
    openDownloadLog(null);
    const { jobId } = await api('/download', {
      method: 'POST',
      body: JSON.stringify({ mode: 'esx', ids: ['esx-depot'], binaries, label: 'ESX Depot' }),
    });
    streamDownload(jobId);
    refreshJobs();
  } catch (err) {
    toast(err.message, true);
  } finally {
    btn.disabled = false;
    btn.textContent = originalLabel;
  }
});

function appendLog(line) {
  const log = $('download-log');
  log.textContent += `${line}\n`;
  log.scrollTop = log.scrollHeight;
}

function streamDownload(jobId) {
  const es = new EventSource(`/api/download/${jobId}/stream`);
  es.onmessage = (e) => appendLog(e.data);
  es.addEventListener('done', (e) => {
    appendLog(`--- finished (exit code ${e.data}) ---`);
    es.close();
  });
  es.onerror = () => {
    appendLog('--- connection lost ---');
    es.close();
  };
}

$('download-close-btn').addEventListener('click', () => $('download-modal').classList.add('hidden'));

function escapeHtml(str) {
  return String(str).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

// ---------- Logs: the CLI's own log directory (cli/log), not our per-job
// download logs above ----------
let selectedLogName = null;

async function loadCliLogs() {
  const list = $('logs-list');
  try {
    const data = await api('/cli-logs');
    if (!data.exists || data.entries.length === 0) {
      list.innerHTML = '<div class="hint">No CLI logs yet — they appear here once the CLI has run at least once.</div>';
      return;
    }

    list.innerHTML = '';
    for (const entry of data.entries) {
      const row = document.createElement('div');
      row.className = 'download-job';
      const viewable = !entry.isDir && entry.kind !== 'other';
      row.innerHTML = `
        <div class="download-job-header">
          <span class="job-status-badge job-status-${entry.kind === 'text' ? 'running' : 'complete'}">${entry.kind === 'text' ? 'Current' : entry.kind === 'archive' ? 'Archived' : 'Other'}</span>
          <span class="meta">${escapeHtml(fmtDateTime(entry.mtimeMs))} — ${formatSize(entry.size)}</span>
        </div>
        <div class="download-job-binaries">${escapeHtml(entry.name)}</div>
      `;
      if (viewable) {
        const viewBtn = document.createElement('button');
        viewBtn.className = 'btn btn-ghost btn-small';
        viewBtn.textContent = 'View';
        viewBtn.addEventListener('click', () => viewCliLog(entry.name));
        row.appendChild(viewBtn);
      }
      list.appendChild(row);
    }
  } catch (err) {
    list.innerHTML = `<div class="hint">Failed to load logs: ${escapeHtml(err.message)}</div>`;
  }
}

function logContentBanner(text) {
  const banner = $('log-content-banner');
  if (!text) {
    banner.classList.add('hidden');
    banner.textContent = '';
    return;
  }
  banner.textContent = text;
  banner.classList.remove('hidden');
}

async function viewCliLog(name, { full = false } = {}) {
  selectedLogName = name;
  $('log-content-wrap').classList.remove('hidden');
  $('log-content-name').textContent = name;
  $('log-content-meta').textContent = 'Loading…';
  $('log-content').textContent = '';
  logContentBanner(null);
  $('log-load-full-btn').classList.add('hidden');

  try {
    const data = await api(`/cli-logs/${encodeURIComponent(name)}${full ? '?full=true' : ''}`);
    if (data.unsupported) {
      $('log-content-meta').textContent = formatSize(data.size);
      logContentBanner('Preview not available for this file type.');
      return;
    }

    $('log-content-meta').textContent = data.totalBytes !== undefined ? formatSize(data.totalBytes) : '';
    $('log-content').textContent = data.content;

    if (data.multipleEntries) {
      logContentBanner('This archive contains multiple files — showing their concatenated content.');
    } else if (data.truncated) {
      logContentBanner(
        data.kind === 'text' ? 'Showing the end of the file only.' : 'Content truncated — the archive is larger than the preview limit.'
      );
    }

    if (data.kind === 'text' && data.truncated && !full) {
      $('log-load-full-btn').classList.remove('hidden');
    }
  } catch (err) {
    $('log-content-meta').textContent = '';
    logContentBanner(`Failed to load: ${err.message}`);
  }
}

$('logs-nav-btn').addEventListener('click', () => {
  switchView('logs');
  loadCliLogs();
});

$('refresh-logs-btn').addEventListener('click', () => loadCliLogs());

$('log-load-full-btn').addEventListener('click', () => {
  if (selectedLogName) viewCliLog(selectedLogName, { full: true });
});

// ---------- Supplemental Downloads (1.5.2.10): OCI artifacts + ESX, not tied to one release ----------
// The artifacts are listed once per category with the releases each is listed
// for (GET /api/content merges the per-release listings the server caches).
function cmpVer(x, y) {
  const n = (v) => String(v).replace(/[^0-9.]/g, '.').replace(/\.+/g, '.');
  return cmpVersion(n(y), n(x)); // newest first
}

function selectSupplemental() {
  document.querySelectorAll('.release-version-item.active').forEach((n) => n.classList.remove('active'));
  state.selectedVersion = null;
  applySupplemental();
  switchView('browse');
}

function applySupplemental() {
  const sel = $('supp-select');
  if (!sel.selectedOptions[0]) return;
  state.contentKey = sel.value;
  state.contentLabel = sel.selectedOptions[0].textContent;
  state.browseMode = sel.value === 'esx' ? 'esx' : 'content';
  state.loadSeq++; // drop any release listing still in flight
  state.binariesLoading = false;
  updateBrowsePanels();
  $('supp-nav-btn').classList.add('active');
  if (state.browseMode === 'content') loadContent();
}

async function loadContent({ refresh = false, keepRows = false } = {}) {
  const mySeq = ++state.loadSeq;
  const inPlace = (refresh || keepRows) && state.binaries.length > 0;
  state.binariesError = null;
  if (inPlace) {
    state.listingRefreshing = refresh;
  } else {
    state.binariesLoading = true;
    state.binaries = [];
    state.selectedIds.clear();
    state.listingMeta = null;
    state.listingRefreshing = false;
  }
  renderBinaries();
  renderListingMeta();
  updateSelectionUi();

  try {
    const params = new URLSearchParams({ key: state.contentKey, ...(refresh ? { refresh: 'true' } : {}) });
    const data = await api(`/content?${params}`);
    if (mySeq !== state.loadSeq) return;
    // Default order: component A-Z, newest version first within each.
    state.binaries = data.binaries.sort(
      (x, y) => x.component_full_name.localeCompare(y.component_full_name) || cmpVer(x.version, y.version)
    );
    if (inPlace) {
      const ids = new Set(data.binaries.map((b) => b.id));
      for (const id of [...state.selectedIds]) if (!ids.has(id)) state.selectedIds.delete(id);
    }
    state.listingMeta = { fetchedAt: data.fetchedAt, cached: data.cached };
    applySort();
    if (refresh) toast('List refreshed from Broadcom.');
    if (data.errors && data.errors.length) {
      toast(`Could not list ${data.errors.map((e) => e.version).join(', ')}: ${data.errors[0].error}`, true);
    }
  } catch (err) {
    if (mySeq !== state.loadSeq) return;
    if (inPlace) toast(err.message, true);
    else state.binariesError = err.message;
  } finally {
    if (mySeq === state.loadSeq) {
      state.binariesLoading = false;
      state.listingRefreshing = false;
      renderBinaries();
      renderListingMeta();
      updateSelectionUi();
    }
  }
}

$('supp-nav-btn').addEventListener('click', selectSupplemental);
$('supp-select').addEventListener('change', applySupplemental);

// ---------- Init ----------
['sku-select', 'type-select', 'supp-select', 'schedule-mode-input'].forEach((id) => enhanceSelect($(id)));
loadVersion();
loadCliVersion();
loadReleases();
refreshTokenStatus().catch(() => {});
refreshJobs();
loadStorage();
setInterval(loadStorage, 30000);
