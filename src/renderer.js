'use strict';

/* global marked, DOMPurify */

// ==========================================================================
// State
// ==========================================================================

const state = {
  settings: null,
  caps: null,
  queue: new Map(),   // id -> item
  order: [],          // ids in display order
  selectedId: null,
  running: false,
  runId: null,
  lastRunId: null,
  history: [],
  filter: 'all',
};

const $ = (sel, root = document) => root.querySelector(sel);
const $$ = (sel, root = document) => [...root.querySelectorAll(sel)];
// `api` is the global exposed by preload.js through contextBridge (window.api).
/* global api */

const STATUS_LABEL = {
  pending: 'Pending',
  processing: 'Processing',
  completed: 'Completed',
  failed: 'Failed',
  skipped: 'Skipped',
  cancelled: 'Cancelled',
};

let idCounter = 0;
const newId = () => `f${Date.now().toString(36)}${(idCounter++).toString(36)}`;

// ==========================================================================
// Helpers
// ==========================================================================

function el(tag, attrs = {}, ...children) {
  const node = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (v === null || v === undefined || v === false) continue;
    if (k === 'class') node.className = v;
    else if (k === 'text') node.textContent = v;
    else if (k.startsWith('on')) node.addEventListener(k.slice(2), v);
    else node.setAttribute(k, v === true ? '' : v);
  }
  for (const c of children.flat()) {
    if (c === null || c === undefined || c === false) continue;
    node.append(c instanceof Node ? c : document.createTextNode(String(c)));
  }
  return node;
}

function formatSize(bytes) {
  if (!Number.isFinite(bytes)) return '';
  const units = ['B', 'KB', 'MB', 'GB'];
  let i = 0;
  let n = bytes;
  while (n >= 1024 && i < units.length - 1) { n /= 1024; i += 1; }
  return `${n.toFixed(i === 0 ? 0 : 1)} ${units[i]}`;
}

function formatDate(iso) {
  try {
    return new Date(iso).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' });
  } catch (_) { return iso; }
}

function toast(message, type = 'info', title = null, ms = 4500) {
  const t = el('div', { class: `toast ${type}` }, title ? el('strong', { text: title }) : null, message);
  $('#toasts').append(t);
  setTimeout(() => { t.style.opacity = '0'; t.style.transition = 'opacity .3s'; }, ms);
  setTimeout(() => t.remove(), ms + 350);
}

function badge(status) {
  return el('span', { class: `badge ${status}`, text: STATUS_LABEL[status] || status });
}

// ==========================================================================
// Navigation & theme
// ==========================================================================

function showView(name) {
  $$('.nav-item').forEach((b) => b.classList.toggle('active', b.dataset.view === name));
  $$('.view').forEach((v) => v.classList.toggle('active', v.id === `view-${name}`));
  if (name === 'history') renderHistory();
}

const darkQuery = window.matchMedia('(prefers-color-scheme: dark)');
function applyThemeAttr() {
  // The main process sets nativeTheme.themeSource, so prefers-color-scheme already follows the setting.
  document.documentElement.dataset.theme = darkQuery.matches ? 'dark' : 'light';
}
darkQuery.addEventListener('change', applyThemeAttr);

async function setTheme(theme) {
  state.settings = await api.setSettings({ theme });
  $$('#themeSegment button').forEach((b) => b.classList.toggle('active', b.dataset.theme === theme));
  setTimeout(applyThemeAttr, 30);
}

// ==========================================================================
// Backend status
// ==========================================================================

async function checkBackend(force = false) {
  const pill = $('#backendPill');
  pill.className = 'backend-pill busy';
  $('.label', pill).textContent = 'Checking converter…';
  const caps = await api.checkBackend(force);
  state.caps = caps;

  if (caps.ok) {
    pill.className = 'backend-pill ok';
    $('.label', pill).textContent = `MarkItDown ${caps.markitdown}`;
    $('#backendBanner').classList.add('hidden');
  } else {
    pill.className = 'backend-pill bad';
    $('.label', pill).textContent = 'Converter unavailable';
    $('#backendBannerTitle').textContent = caps.errorCode === 'PYTHON_MISSING'
      ? 'Python was not found'
      : caps.errorCode === 'MARKITDOWN_MISSING' ? 'MarkItDown is not installed' : 'Converter not available';
    $('#backendBannerMsg').textContent = caps.error || 'Unknown error.';
    $('#backendBanner').classList.remove('hidden');
  }
  renderFormats();
  renderBackendInfo();
  updateControls();
}

function renderFormats() {
  const chips = $('#formatChips');
  const body = $('#formatsBody');
  chips.replaceChildren();
  body.replaceChildren();
  const formats = (state.caps && state.caps.formats) || [];
  $('#mdVersion').textContent = state.caps && state.caps.ok ? `MarkItDown ${state.caps.markitdown}` : '';
  if (!formats.length) {
    chips.append(el('span', { class: 'muted', text: 'No formats available — the converter could not be loaded.' }));
  }
  for (const f of formats) {
    chips.append(el('span', { class: `chip ${f.available ? '' : 'off'}`, title: f.note || f.label, text: f.ext }));
    body.append(el('tr', {},
      el('td', {}, el('span', { class: 'type-tag', text: f.ext })),
      el('td', { text: f.label }),
      el('td', {}, el('span', { class: `badge ${f.available ? 'yes' : 'no'}`, text: f.available ? 'Yes' : 'No' })),
      el('td', { class: 'muted small', text: f.available ? (f.note || '') : `Missing: ${f.missing.join(', ')}` }),
    ));
  }
}

function renderBackendInfo() {
  const c = state.caps || {};
  const rows = [
    ['Status', c.ok ? 'Ready' : (c.error || 'Not available')],
    ['Engine', c.backend || '—'],
    ['MarkItDown', c.markitdown || '—'],
    ['Python', c.python || '—'],
    ['Formats', c.formats ? `${c.formats.filter((f) => f.available).length} of ${c.formats.length} available` : '—'],
  ];
  const dl = $('#backendInfo');
  dl.replaceChildren(...rows.flatMap(([k, v]) => [el('dt', { text: k }), el('dd', { text: v })]));
}

// ==========================================================================
// Queue management
// ==========================================================================

function addFiles(files) {
  const known = new Set([...state.queue.values()].map((i) => i.path.toLowerCase()));
  let added = 0;
  for (const f of files) {
    const key = f.path.toLowerCase();
    if (known.has(key)) continue;
    known.add(key);
    const id = newId();
    state.queue.set(id, { ...f, id, status: 'pending', output: null, error: null, warning: null });
    state.order.push(id);
    added += 1;
  }
  renderTable();
  updateStats();
  updateControls();
  return added;
}

function removeItem(id) {
  if (state.running) return;
  state.queue.delete(id);
  state.order = state.order.filter((x) => x !== id);
  if (state.selectedId === id) state.selectedId = null;
  renderTable();
  updateStats();
  updateControls();
}

function clearQueue() {
  if (state.running) return;
  state.queue.clear();
  state.order = [];
  state.selectedId = null;
  state.lastRunId = null;
  resetProgress();
  renderTable();
  updateStats();
  updateControls();
}

async function selectFiles() {
  if (!requireBackend()) return;
  const r = await api.selectFiles();
  if (!r) return;
  const added = addFiles(r.files);
  if (r.rejected.length) {
    toast(`${r.rejected.length} file(s) were not added: ${r.rejected.slice(0, 3).map((x) => x.path.split(/[\\/]/).pop() + ' (' + x.error + ')').join(', ')}${r.rejected.length > 3 ? '…' : ''}`, 'warn', 'Some files skipped');
  }
  if (added) {
    toast(`${added} file(s) added to the queue.`, 'success');
    showView('convert');
  } else if (r.files.length) {
    toast('These files are already in the queue.', 'info');
  }
}

async function selectFolder() {
  if (!requireBackend()) return;
  const recursive = $('#optSubfolders').checked;
  const r = await api.selectFolder(recursive);
  if (!r) return;
  const added = addFiles(r.files);
  const parts = [`${r.files.length} supported file(s) found`];
  if (r.skippedUnsupported) parts.push(`${r.skippedUnsupported} unsupported ignored`);
  if (r.errors.length) parts.push(`${r.errors.length} location(s) could not be read`);
  toast(parts.join(' · ') + (added !== r.files.length ? ` · ${r.files.length - added} already queued` : ''),
    r.files.length ? 'success' : 'warn', r.root.split(/[\\/]/).pop() || r.root);
  if (r.files.length) showView('convert');
}

function requireBackend() {
  if (state.caps && state.caps.ok) return true;
  toast(state.caps ? state.caps.error : 'The converter is still starting. Please wait a moment.', 'error', 'Converter not available', 7000);
  return false;
}

// ==========================================================================
// Results table
// ==========================================================================

const rowEls = new Map();

function buildRow(item) {
  const tr = el('tr', { 'data-id': item.id });
  tr.addEventListener('click', () => selectRow(item.id));
  tr.addEventListener('dblclick', () => { selectRow(item.id); if (item.status === 'completed' || item.status === 'skipped') previewMarkdown(item.output); });
  fillRow(tr, item);
  return tr;
}

function fillRow(tr, item) {
  const outCell = el('td');
  if (item.error) {
    if (item.output && item.status === 'skipped') outCell.append(el('div', { class: 'cell-out', title: item.output, text: item.output }));
    outCell.append(el('div', { class: item.status === 'skipped' ? 'cell-warn' : 'cell-err', text: item.error }));
  } else if (item.output) {
    outCell.append(el('div', { class: 'cell-out', title: item.output, text: item.output }));
    if (item.warning) outCell.append(el('div', { class: 'cell-warn', text: item.warning }));
  } else {
    outCell.append(el('span', { class: 'muted small', text: formatSize(item.size) }));
  }

  tr.replaceChildren(
    el('td', {}, el('div', { class: 'cell-name' },
      el('span', { class: 'n', title: item.name, text: item.name }),
      el('span', { class: 'p', title: item.path, text: item.path }))),
    el('td', {}, el('span', { class: 'type-tag', text: item.ext.replace('.', '') })),
    el('td', {}, badge(item.status)),
    outCell,
    el('td', {}, state.running ? null : el('button', {
      class: 'icon-btn row-remove', title: 'Remove from queue', text: '✕',
      onclick: (e) => { e.stopPropagation(); removeItem(item.id); },
    })),
  );
  tr.classList.toggle('selected', state.selectedId === item.id);
  tr.classList.toggle('hidden', state.filter !== 'all' && item.status !== state.filter);
}

function renderTable() {
  const body = $('#resultsBody');
  rowEls.clear();
  const frag = document.createDocumentFragment();
  for (const id of state.order) {
    const tr = buildRow(state.queue.get(id));
    rowEls.set(id, tr);
    frag.append(tr);
  }
  body.replaceChildren(frag);
  $('#resultsEmpty').classList.toggle('hidden', state.order.length > 0);
}

function updateRow(id) {
  const tr = rowEls.get(id);
  const item = state.queue.get(id);
  if (tr && item) fillRow(tr, item);
}

function selectRow(id) {
  const prev = state.selectedId;
  state.selectedId = id;
  if (prev && rowEls.get(prev)) rowEls.get(prev).classList.remove('selected');
  if (rowEls.get(id)) rowEls.get(id).classList.add('selected');
  updateControls();
}

function selectedItem() {
  return state.selectedId ? state.queue.get(state.selectedId) : null;
}

// ==========================================================================
// Stats & controls
// ==========================================================================

function counts() {
  const c = { total: 0, pending: 0, processing: 0, completed: 0, failed: 0, skipped: 0, cancelled: 0 };
  for (const item of state.queue.values()) { c.total += 1; c[item.status] += 1; }
  return c;
}

function updateStats() {
  const c = counts();
  $('#statTotal').textContent = c.total;
  $('#statDone').textContent = c.completed;
  $('#statFailed').textContent = c.failed;
  $('#statPending').textContent = c.pending + c.processing;

  const badgeEl = $('#navQueueBadge');
  badgeEl.textContent = c.total;
  badgeEl.classList.toggle('hidden', c.total === 0);

  const summary = $('#queueSummary');
  if (!c.total) {
    summary.textContent = 'No files in the queue.';
  } else {
    const size = [...state.queue.values()].reduce((s, i) => s + (i.size || 0), 0);
    const byType = {};
    for (const i of state.queue.values()) byType[i.ext] = (byType[i.ext] || 0) + 1;
    const types = Object.entries(byType).sort((a, b) => b[1] - a[1]).map(([e, n]) => `${n} ${e.slice(1).toUpperCase()}`).join(', ');
    summary.replaceChildren(el('b', { text: `${c.total} file(s)` }), ` · ${formatSize(size)}`, el('br'), types);
  }
}

function convertibleIds() {
  return state.order.filter((id) => {
    const s = state.queue.get(id).status;
    return s === 'pending' || s === 'failed' || s === 'cancelled';
  });
}

function updateControls() {
  const ready = !!(state.caps && state.caps.ok);
  const s = state.settings || {};
  const separate = s.outputMode === 'separate';
  const convertible = convertibleIds().length;
  const outputOk = !separate || !!s.outputDir;

  const btn = $('#btnConvert');
  btn.disabled = state.running || !ready || convertible === 0 || !outputOk;
  btn.title = !ready ? 'The converter is not available.'
    : !convertible ? (state.queue.size ? 'All files in the queue have been processed. Add more files or clear the queue.' : 'Add files first.')
      : !outputOk ? 'Choose an output folder first.' : '';

  $('#btnCancel').classList.toggle('hidden', !state.running);
  $('#btnClearQueue').disabled = state.running || state.queue.size === 0;
  $$('[data-action="select-files"], [data-action="select-folder"]').forEach((b) => { b.disabled = state.running; });

  // Output settings
  $$('input[name="outputMode"]').forEach((r) => { r.checked = r.value === s.outputMode; r.disabled = state.running; });
  $('#outputPicker').classList.toggle('disabled', !separate || state.running);
  const label = $('#outputDirLabel');
  label.textContent = s.outputDir || 'No folder selected';
  label.title = s.outputDir || '';
  label.classList.toggle('set', !!s.outputDir);
  $('#rowPreserve').classList.toggle('disabled', !separate);
  $('#optPreserve').disabled = !separate || state.running;
  $('#optSubfolders').checked = !!s.includeSubfolders;
  $('#optPreserve').checked = !!s.preserveStructure;
  $('#optSkip').checked = !!s.skipExisting;
  $('#optOverwrite').checked = !!s.overwrite;
  $('#optSkip').disabled = state.running;
  $('#optOverwrite').disabled = state.running || !!s.skipExisting;
  $('#rowOverwrite').classList.toggle('disabled', !!s.skipExisting);
  $('#existingHint').textContent = s.skipExisting
    ? 'Files whose .md already exists are skipped.'
    : s.overwrite ? 'Existing .md files will be replaced.' : 'Existing .md files are kept; new ones get a numbered name, e.g. "Report (1).md".';

  // Result actions
  const item = selectedItem();
  const hasOutput = item && (item.status === 'completed' || item.status === 'skipped') && item.output;
  const anyOutput = [...state.queue.values()].some((i) => i.status === 'completed' || i.status === 'skipped');
  $('#btnPreview').disabled = !hasOutput;
  $('#btnOpenMd').disabled = !hasOutput;
  $('#btnOpenOutput').disabled = !anyOutput;
  $('#btnExport').disabled = !state.lastRunId || state.running;
}

async function saveSetting(patch) {
  state.settings = await api.setSettings(patch);
  updateControls();
}

// ==========================================================================
// Conversion
// ==========================================================================

function resetProgress() {
  $('#progressBar').style.width = '0%';
  $('#progressPercent').textContent = '0%';
  $('#progressLabel').textContent = 'Ready';
  $('#currentFile').innerHTML = '&nbsp;';
  $('#pDone').textContent = '0';
  $('#pFailed').textContent = '0';
  $('#pSkipped').textContent = '0';
  $('#pLeft').textContent = '0';
  $('.progress').classList.remove('running');
}

let runIds = new Set();

function updateProgress() {
  let done = 0; let failed = 0; let skipped = 0; let left = 0; let processing = [];
  for (const id of runIds) {
    const i = state.queue.get(id);
    if (!i) continue;
    if (i.status === 'completed') done += 1;
    else if (i.status === 'failed' || i.status === 'cancelled') failed += 1;
    else if (i.status === 'skipped') skipped += 1;
    else { left += 1; if (i.status === 'processing') processing.push(i.name); }
  }
  const total = runIds.size || 1;
  const pct = Math.round(((done + failed + skipped) / total) * 100);
  $('#progressBar').style.width = `${pct}%`;
  $('#progressPercent').textContent = `${pct}%`;
  $('#pDone').textContent = done;
  $('#pFailed').textContent = failed;
  $('#pSkipped').textContent = skipped;
  $('#pLeft').textContent = left;
  if (state.running) {
    $('#progressLabel').textContent = `Converting ${done + failed + skipped} of ${runIds.size}`;
    $('#currentFile').textContent = processing.length ? `Processing: ${processing.join(', ')}` : 'Starting converter…';
  }
}

async function startConversion() {
  if (state.running || !requireBackend()) return;
  const ids = convertibleIds();
  if (!ids.length) return;
  const s = state.settings;
  if (s.outputMode === 'separate' && !s.outputDir) {
    toast('Choose an output folder first.', 'warn');
    return;
  }

  for (const id of ids) {
    const item = state.queue.get(id);
    Object.assign(item, { status: 'pending', error: null, warning: null, output: null });
  }
  runIds = new Set(ids);
  state.running = true;
  renderTable();
  updateControls();
  $('.progress').classList.add('running');
  updateProgress();

  const files = ids.map((id) => {
    const i = state.queue.get(id);
    return { id: i.id, path: i.path, name: i.name, ext: i.ext, size: i.size, baseDir: i.baseDir };
  });
  try {
    const r = await api.startConversion(files, {
      outputMode: s.outputMode,
      outputDir: s.outputDir,
      preserveStructure: s.preserveStructure,
      overwrite: s.overwrite,
      skipExisting: s.skipExisting,
      concurrency: s.concurrency,
    });
    state.runId = r.runId;
  } catch (err) {
    state.running = false;
    $('.progress').classList.remove('running');
    for (const id of ids) state.queue.get(id).status = 'pending';
    renderTable();
    updateControls();
    toast(cleanError(err), 'error', 'Could not start conversion', 7000);
  }
}

function cleanError(err) {
  return String(err && err.message ? err.message : err).replace(/^Error invoking remote method '[^']+': (Error: )?/, '');
}

async function cancelConversion() {
  if (!state.running) return;
  $('#progressLabel').textContent = 'Cancelling…';
  await api.cancelConversion();
}

api.onProgress((p) => {
  const item = state.queue.get(p.id);
  if (!item) return;
  if (p.status) item.status = p.status;
  if ('output' in p && p.output) item.output = p.output;
  if ('error' in p) item.error = p.error || null;
  if ('warning' in p) item.warning = p.warning || null;
  updateRow(p.id);
  updateProgress();
  updateStats();
});

api.onDone((entry) => {
  state.running = false;
  state.lastRunId = entry.id;
  state.history.unshift(entry);
  $('.progress').classList.remove('running');
  updateProgress();
  $('#progressLabel').textContent = entry.wasCancelled ? 'Cancelled' : 'Finished';
  $('#currentFile').textContent = `${entry.completed} converted · ${entry.failed} failed · ${entry.skipped} skipped${entry.cancelled ? ` · ${entry.cancelled} cancelled` : ''}`;
  renderTable();
  updateControls();
  updateStats();
  renderRecent();

  if (entry.backendError) toast(entry.backendError, 'error', 'Converter error', 9000);
  else if (entry.wasCancelled) toast('Conversion was cancelled.', 'warn');
  else if (entry.failed) toast(`${entry.completed} converted, ${entry.failed} failed. See the results table for details.`, 'warn', 'Conversion finished');
  else toast(`${entry.completed} file(s) converted${entry.skipped ? `, ${entry.skipped} skipped` : ''}.`, 'success', 'Conversion finished');
});

// ==========================================================================
// Result actions
// ==========================================================================

async function previewMarkdown(filePath) {
  if (!filePath) return;
  try {
    const r = await api.readMarkdown(filePath);
    const name = filePath.split(/[\\/]/).pop();
    $('#previewTitle').textContent = name;
    $('#previewPath').textContent = filePath + (r.truncated ? ' (showing first 5 MB)' : '');
    $('#previewRaw').textContent = r.content || '(empty file)';
    const html = r.content ? marked.parse(r.content, { gfm: true }) : '<p><em>This Markdown file is empty.</em></p>';
    $('#previewRendered').innerHTML = DOMPurify.sanitize(html, { USE_PROFILES: { html: true } });
    $('#previewModal').dataset.path = filePath;
    setPreviewMode('rendered');
    $('#previewModal').classList.remove('hidden');
  } catch (err) {
    toast(cleanError(err), 'error', 'Cannot preview file');
  }
}

function setPreviewMode(mode) {
  $$('#previewMode button').forEach((b) => b.classList.toggle('active', b.dataset.mode === mode));
  $('#previewRendered').classList.toggle('hidden', mode !== 'rendered');
  $('#previewRaw').classList.toggle('hidden', mode !== 'raw');
}

async function openPath(p) {
  const err = await api.openPath(p);
  if (err) toast(err, 'error', 'Could not open');
}

async function openOutputFolder() {
  const s = state.settings;
  if (s.outputMode === 'separate' && s.outputDir) return openPath(s.outputDir);
  const item = selectedItem();
  const target = item && item.output ? item : [...state.queue.values()].find((i) => i.output && (i.status === 'completed' || i.status === 'skipped'));
  if (target) {
    const err = await api.openFolderOf(target.output);
    if (err) toast(err, 'error', 'Could not open');
  }
}

async function exportReport(runId) {
  try {
    const file = await api.exportReport(runId);
    if (file) toast(file, 'success', 'Report saved');
  } catch (err) {
    toast(cleanError(err), 'error', 'Export failed');
  }
}

// ==========================================================================
// History
// ==========================================================================

function countBadges(h) {
  const out = [];
  if (h.completed) out.push(el('span', { class: 'badge completed', text: `${h.completed} completed` }));
  if (h.failed) out.push(el('span', { class: 'badge failed', text: `${h.failed} failed` }));
  if (h.skipped) out.push(el('span', { class: 'badge skipped', text: `${h.skipped} skipped` }));
  if (h.cancelled) out.push(el('span', { class: 'badge cancelled', text: `${h.cancelled} cancelled` }));
  if (!out.length) out.push(el('span', { class: 'badge pending', text: 'No files' }));
  return out;
}

function renderRecent() {
  const list = $('#recentList');
  list.replaceChildren();
  if (!state.history.length) {
    list.append(el('p', { class: 'muted', text: 'No conversions yet.' }));
    return;
  }
  for (const h of state.history.slice(0, 5)) {
    list.append(el('div', { class: 'recent-item' },
      el('span', { class: 'when', text: formatDate(h.startedAt) }),
      el('span', { class: 'muted small', text: `${h.total} file(s)` }),
      el('span', { class: 'counts' }, countBadges(h)),
      el('button', { class: 'btn btn-ghost btn-sm', text: 'Report', onclick: () => exportReport(h.id) }),
    ));
  }
}

function renderHistory() {
  const list = $('#historyList');
  list.replaceChildren();
  if (!state.history.length) {
    list.append(el('div', { class: 'card' }, el('div', { class: 'empty' }, el('p', { text: 'No conversion history yet.' }))));
    return;
  }
  for (const h of state.history) {
    const item = el('div', { class: 'history-item' });
    const head = el('div', { class: 'history-head' },
      el('span', { class: 'chev', text: '›' }),
      el('span', { class: 'when', text: formatDate(h.startedAt) }),
      el('span', { class: 'muted small', text: `${h.total} file(s)` }),
      el('span', { class: 'counts' }, countBadges(h)),
      el('span', { class: 'muted small', text: h.outputDir ? `→ ${h.outputDir}` : 'Saved next to sources' }),
    );
    head.addEventListener('click', () => item.classList.toggle('open'));

    const tbody = el('tbody');
    for (const i of h.items || []) {
      const tr = el('tr', {},
        el('td', {}, el('div', { class: 'cell-name' }, el('span', { class: 'n', text: i.name, title: i.name }), el('span', { class: 'p', text: i.path, title: i.path }))),
        el('td', {}, el('span', { class: 'type-tag', text: (i.type || '').replace('.', '') })),
        el('td', {}, badge(i.status)),
        el('td', {},
          i.output && (i.status === 'completed' || i.status === 'skipped') ? el('div', { class: 'cell-out', text: i.output, title: i.output }) : null,
          i.error ? el('div', { class: i.status === 'skipped' ? 'cell-warn' : 'cell-err', text: i.error }) : null),
      );
      if (i.status === 'completed' || i.status === 'skipped') {
        tr.addEventListener('dblclick', () => previewMarkdown(i.output));
        tr.title = 'Double-click to preview';
      }
      tbody.append(tr);
    }

    const body = el('div', { class: 'history-body' },
      el('div', { class: 'history-actions' },
        el('button', { class: 'btn btn-secondary btn-sm', text: 'Export report', onclick: () => exportReport(h.id) }),
        h.outputDir ? el('button', { class: 'btn btn-secondary btn-sm', text: 'Open output folder', onclick: () => openPath(h.outputDir) }) : null,
        el('span', { class: 'muted small', text: `Finished ${formatDate(h.finishedAt)}` }),
      ),
      el('div', { class: 'table-wrap' },
        el('table', { class: 'results compact' },
          el('thead', {}, el('tr', {},
            el('th', { style: 'width:36%', text: 'File Name' }), el('th', { style: 'width:10%', text: 'File Type' }),
            el('th', { style: 'width:14%', text: 'Status' }), el('th', { text: 'Output File' }))),
          tbody)),
    );
    item.append(head, body);
    list.append(item);
  }
}

// ==========================================================================
// Wiring
// ==========================================================================

function wire() {
  $$('.nav-item').forEach((b) => b.addEventListener('click', () => showView(b.dataset.view)));
  $$('[data-goto]').forEach((b) => b.addEventListener('click', () => showView(b.dataset.goto)));
  $$('[data-action="select-files"]').forEach((b) => b.addEventListener('click', selectFiles));
  $$('[data-action="select-folder"]').forEach((b) => b.addEventListener('click', selectFolder));

  $('#btnClearQueue').addEventListener('click', clearQueue);
  $('#btnConvert').addEventListener('click', startConversion);
  $('#btnCancel').addEventListener('click', cancelConversion);

  $$('input[name="outputMode"]').forEach((r) => r.addEventListener('change', () => saveSetting({ outputMode: r.value })));
  $('#btnSelectOutput').addEventListener('click', async () => {
    const dir = await api.selectOutputFolder();
    if (dir) saveSetting({ outputDir: dir, outputMode: 'separate' });
  });
  $$('input[data-setting]').forEach((c) => c.addEventListener('change', () => saveSetting({ [c.dataset.setting]: c.checked })));

  $('#statusFilter').addEventListener('change', (e) => {
    state.filter = e.target.value;
    for (const id of state.order) updateRow(id);
  });
  $('#btnOpenOutput').addEventListener('click', openOutputFolder);
  $('#btnPreview').addEventListener('click', () => { const i = selectedItem(); if (i) previewMarkdown(i.output); });
  $('#btnOpenMd').addEventListener('click', () => { const i = selectedItem(); if (i) openPath(i.output); });
  $('#btnExport').addEventListener('click', () => state.lastRunId && exportReport(state.lastRunId));

  $('#btnClearHistory').addEventListener('click', async () => {
    if (!state.history.length) return;
    if (!window.confirm('Clear the conversion history? Converted Markdown files are not deleted.')) return;
    state.history = await api.clearHistory();
    renderHistory();
    renderRecent();
  });

  $$('#themeSegment button').forEach((b) => b.addEventListener('click', () => setTheme(b.dataset.theme)));
  $('#themeToggle').addEventListener('click', () => setTheme(darkQuery.matches ? 'light' : 'dark'));
  $('#optConcurrency').addEventListener('change', (e) => saveSetting({ concurrency: Number(e.target.value) }));

  $('#btnRecheck').addEventListener('click', () => checkBackend(true));
  $('#bannerRecheck').addEventListener('click', () => checkBackend(true));
  $('#btnClearLog').addEventListener('click', () => { $('#backendLog').textContent = ''; });

  $$('#previewMode button').forEach((b) => b.addEventListener('click', () => setPreviewMode(b.dataset.mode)));
  $('#previewClose').addEventListener('click', () => $('#previewModal').classList.add('hidden'));
  $('#previewOpen').addEventListener('click', () => openPath($('#previewModal').dataset.path));
  $('#previewModal').addEventListener('click', (e) => { if (e.target.id === 'previewModal') $('#previewModal').classList.add('hidden'); });
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') $('#previewModal').classList.add('hidden');
  });

  // Keep the last ~200 KB of converter log output
  api.onBackendLog((chunk) => {
    const log = $('#backendLog');
    let text = log.textContent + chunk;
    if (text.length > 200000) text = text.slice(-200000);
    log.textContent = text;
  });
}

async function init() {
  applyThemeAttr();
  wire();

  const [settings, info, history] = await Promise.all([api.getSettings(), api.appInfo(), api.getHistory()]);
  state.settings = settings;
  state.history = history || [];
  $$('#themeSegment button').forEach((b) => b.classList.toggle('active', b.dataset.theme === settings.theme));
  $('#optConcurrency').value = String(settings.concurrency);

  $('#aboutVersion').textContent = info.version;
  $('#aboutCopyright').textContent = info.copyright || '';
  if (info.homepage && /^https:\/\//.test(info.homepage)) {
    $('#repoLink').href = info.homepage;
    $('#repoLink').classList.remove('hidden');
  }
  $('#aboutInfo').replaceChildren(...[
    ['Electron', info.electron], ['Chromium', info.chrome], ['Node.js', info.node],
    ['Platform', info.platform], ['Settings folder', info.userData],
  ].flatMap(([k, v]) => [el('dt', { text: k }), el('dd', { text: v })]));

  renderTable();
  renderRecent();
  updateStats();
  updateControls();
  await checkBackend(false);
}

init().catch((err) => toast(cleanError(err), 'error', 'Startup error', 10000));
