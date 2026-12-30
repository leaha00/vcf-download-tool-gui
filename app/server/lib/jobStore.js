const fs = require('fs');
const crypto = require('crypto');
const { JOB_HISTORY_FILE } = require('./config');

const MAX_HISTORY = 50; // finished jobs kept on disk; running jobs are always kept
const MAX_IN_MEMORY = 200; // generous safety cap so a long-lived process can't grow unbounded

function loadFromDisk() {
  let parsed;
  try {
    parsed = JSON.parse(fs.readFileSync(JOB_HISTORY_FILE, 'utf8'));
  } catch (err) {
    return [];
  }

  // Any job still "running" belonged to a previous process instance - that
  // CLI process is definitely gone now, so it can never finish on its own.
  for (const job of parsed) {
    if (job.status === 'running') {
      job.status = 'error';
      job.finishedAt = job.finishedAt || Date.now();
      job.exitCode = job.exitCode ?? -1;
      for (const b of job.binaries) {
        if (b.status === 'pending' || b.status === 'downloading') b.status = 'failed';
      }
    }
  }
  return parsed;
}

let jobs = loadFromDisk();

function persist() {
  try {
    const running = jobs.filter((j) => j.status === 'running');
    const finished = jobs.filter((j) => j.status !== 'running').slice(0, MAX_HISTORY);
    fs.writeFileSync(JOB_HISTORY_FILE, JSON.stringify([...running, ...finished], null, 2));
  } catch (err) {
    // Best-effort - history persistence shouldn't take a download down with it.
  }
}

// meta.mode / meta.label are display-only (the Downloads page's job title,
// e.g. "9.1.2 · Patch"); jobs from before 1.5.2.1 simply don't have them.
function createJob(binaries, meta = {}) {
  const job = {
    id: crypto.randomUUID(),
    mode: meta.mode || 'binaries',
    label: meta.label || '',
    status: 'running',
    exitCode: null,
    startedAt: Date.now(),
    finishedAt: null,
    binaries: binaries.map((b) => ({
      id: b.id,
      component: b.component,
      fullName: b.component_full_name || b.fullName || '',
      version: b.version,
      size: b.size,
      status: 'pending',
      percent: 0,
    })),
  };

  jobs.unshift(job);
  if (jobs.length > MAX_IN_MEMORY) jobs.length = MAX_IN_MEMORY;
  persist();
  return job;
}

function getJob(id) {
  return jobs.find((j) => j.id === id);
}

function listJobs() {
  return jobs;
}

// Timing for the Downloads page's rate/ETA/duration readouts. `bytes` is the
// item's cumulative bytes so far (from the CLI's progress lines):
//   startedAt - first progress line; lastAt - latest one (≈ finish time for
//   a done item, since the CLI only reports "done" for the whole batch)
//   bytesDone, rateBps - smoothed transfer rate (EMA), bytes/second
const RATE_SMOOTHING = 0.3; // weight of the newest sample
// Used for both an item (its own bytes) and the whole job (sum of its
// items' bytes) - the job's rate is measured from its total, so it's right
// whether the CLI fetches files one at a time or several at once.
function trackBytes(binary, bytes) {
  const now = Date.now();
  if (!binary.startedAt) binary.startedAt = now;
  if (binary.lastAt) {
    // The CLI's progress lines back off (2s, 4s ... settling at ~60s), so the
    // UI needs the longest gap seen to tell "quiet" from "stalled".
    binary.maxGapMs = Math.max(binary.maxGapMs || 0, now - binary.lastAt);
    const seconds = (now - binary.lastAt) / 1000;
    if (seconds < 0.5) return; // too close to the last sample to measure - keep accumulating
    // A stall (no new bytes) is a zero sample, so the rate decays instead of
    // freezing at its last good value.
    const sample = Math.max(0, bytes - (binary.bytesDone || 0)) / seconds;
    binary.rateBps = binary.rateBps ? binary.rateBps * (1 - RATE_SMOOTHING) + sample * RATE_SMOOTHING : sample;
  }
  binary.bytesDone = Math.max(bytes, binary.bytesDone || 0);
  binary.lastAt = now;
}

function updateBinaryStatus(jobId, binaryId, { status, percent, bytes }) {
  const job = getJob(jobId);
  if (!job) return;
  const binary = job.binaries.find((b) => b.id === binaryId);
  if (!binary) return;

  const statusChanged = status !== undefined && status !== binary.status;
  if (status !== undefined) binary.status = status;
  if (percent !== undefined) binary.percent = percent;
  if (bytes !== undefined) {
    trackBytes(binary, bytes);
    trackBytes(job, job.binaries.reduce((sum, b) => sum + (b.bytesDone || 0), 0));
  }

  // Persist on status transitions only - percent ticks stay in-memory-only
  // to avoid hammering disk every second during a long download.
  if (statusChanged) persist();
}

function finishJob(jobId, { status, exitCode }) {
  const job = getJob(jobId);
  if (!job) return;
  job.status = status;
  job.exitCode = exitCode;
  job.finishedAt = Date.now();
  persist();
}

module.exports = { createJob, getJob, listJobs, updateBinaryStatus, finishJob };
