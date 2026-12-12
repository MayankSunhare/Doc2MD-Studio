/* Doc2MD Studio online converter: page logic. */
'use strict';

/* global marked, DOMPurify */

const MAX_BYTES = 50 * 1024 * 1024;
const SUPPORTED = new Set(['.pdf', '.docx', '.pptx', '.xlsx', '.xls', '.csv', '.json', '.xml', '.html', '.htm',
  '.epub', '.ipynb', '.msg', '.zip', '.txt']);

const $ = (id) => document.getElementById(id);
const items = [];            // { id, file, path, ext, status, markdown, error, warning, li }
const queue = [];
let busy = false;
let engineReady = false;
let engineFailed = false;
let nextId = 1;
let modalItem = null;

// ---------------------------------------------------------------------------
// Engine (Web Worker running MarkItDown in Pyodide)
// ---------------------------------------------------------------------------

const worker = new Worker('worker.js', { type: 'module' });
const pending = new Map();

worker.onmessage = (e) => {
  const m = e.data;
  if (m.type === 'status') {
    $('engineText').innerHTML = '';
    $('engineText').append(Object.assign(document.createElement('b'), { textContent: m.text }),
      ' First visit downloads about 30 MB, after that it\'s cached.');
    $('engineBar').style.width = `${m.pct}%`;
  } else if (m.type === 'ready') {
    engineReady = true;
    $('engine').classList.add('ready');
    $('engineText').innerHTML = '';
    $('engineText').append(Object.assign(document.createElement('b'), { textContent: 'Converter ready.' }),
      ' Add files to convert them.');
    $('engineVersion').textContent = ` · MarkItDown ${m.info.markitdown}`;
    pump();
  } else if (m.type === 'fatal') {
    engineFailed = true;
    $('engine').classList.add('error');
    $('engineText').innerHTML = '';
    $('engineText').append(Object.assign(document.createElement('b'), { textContent: 'The converter could not start.' }),
      ' Check your internet connection and reload the page, or use the desktop app. ',
      Object.assign(document.createElement('small'), { textContent: `(${m.error.split('\n').slice(-2).join(' ').slice(0, 200)})` }));
    for (const it of items) if (it.status === 'waiting') setStatus(it, 'failed', { error: 'The converter is not available.' });
  } else if (m.type === 'result') {
    const done = pending.get(m.id);
    if (done) { pending.delete(m.id); done(m); }
  }
};
worker.onerror = (e) => {
  worker.onmessage({ data: { type: 'fatal', error: e.message || 'Your browser could not start the converter.' } });
};

function convertInWorker(item) {
  return new Promise((resolve) => {
    item.file.arrayBuffer().then((buf) => {
      pending.set(item.id, resolve);
      worker.postMessage({ type: 'convert', id: item.id, name: item.file.name, buffer: buf }, [buf]);
    }).catch((err) => resolve({ ok: false, error: `Could not read the file: ${err.message}` }));
  });
}

async function pump() {
  if (busy || !engineReady) return;
  busy = true;
  while (queue.length) {
    const item = queue.shift();
    if (!items.includes(item)) continue; // removed by Clear
    setStatus(item, 'converting');
    const r = await convertInWorker(item);
    if (r.ok) setStatus(item, 'done', { markdown: r.markdown, warning: r.warning || null });
    else setStatus(item, 'failed', { error: r.error || 'Conversion failed.' });
  }
  busy = false;
}

// ---------------------------------------------------------------------------
// Files
// ---------------------------------------------------------------------------

function extOf(name) {
  const i = name.lastIndexOf('.');
  return i >= 0 ? name.slice(i).toLowerCase() : '';
}

function fmtSize(n) {
  if (n < 1024) return `${n} B`;
  if (n < 1048576) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / 1048576).toFixed(1)} MB`;
}

function mdName(path) {
  const i = path.lastIndexOf('.');
  return (i > 0 ? path.slice(0, i) : path) + '.md';
}

function addFiles(fileList) {
  let added = 0;
  let skipped = 0;
  for (const file of fileList) {
    const ext = extOf(file.name);
    if (!SUPPORTED.has(ext) || file.name.startsWith('~$')) { skipped += 1; continue; }
    const path = file.webkitRelativePath || file.name;
    const item = { id: nextId++, file, path, ext, status: 'waiting', markdown: null, error: null, warning: null };
    if (file.size > MAX_BYTES) {
      item.status = 'failed';
      item.error = 'File is larger than 50 MB. Use the desktop app for very large files.';
    }
    items.push(item);
    renderItem(item);
    if (item.status === 'waiting') {
      if (engineFailed) setStatus(item, 'failed', { error: 'The converter is not available.' });
      else queue.push(item);
    }
    added += 1;
  }
  if (skipped) toast(`${skipped} unsupported file${skipped > 1 ? 's were' : ' was'} skipped.`);
  if (added) $('results').classList.remove('hidden');
  updateCounts();
  pump();
}

function renderItem(item) {
  const li = document.createElement('li');
  item.li = li;
  fillItem(item);
  $('fileList').append(li);
}

function button(label, cls, onClick) {
  const b = document.createElement('button');
  b.className = `btn btn-sm ${cls}`;
  b.textContent = label;
  b.addEventListener('click', onClick);
  return b;
}

function fillItem(item) {
  const li = item.li;
  li.replaceChildren();
  const name = document.createElement('div');
  name.className = 'fname';
  const n = document.createElement('div');
  n.className = 'n';
  n.textContent = item.path;
  n.title = item.path;
  const meta = document.createElement('div');
  meta.className = 'm';
  meta.textContent = `${item.ext.slice(1).toUpperCase()} · ${fmtSize(item.file.size)}`;
  name.append(n, meta);
  if (item.error) name.append(Object.assign(document.createElement('div'), { className: 'err', textContent: item.error }));
  if (item.warning) name.append(Object.assign(document.createElement('div'), { className: 'warn', textContent: item.warning }));

  const labels = { waiting: 'Waiting', converting: 'Converting', done: 'Done', failed: 'Failed' };
  const badge = Object.assign(document.createElement('span'), { className: `badge ${item.status}`, textContent: labels[item.status] });

  const actions = document.createElement('div');
  actions.className = 'actions';
  if (item.status === 'done') {
    actions.append(
      button('Preview', 'btn-secondary', () => openModal(item)),
      button('Copy', 'btn-secondary', () => copyText(item.markdown)),
      button('Download', 'btn-primary', () => downloadBlob(new Blob([item.markdown], { type: 'text/markdown' }), baseName(mdName(item.path)))),
    );
  }
  li.append(name, badge, actions);
}

function baseName(p) {
  return p.split('/').pop();
}

function setStatus(item, status, extra = {}) {
  Object.assign(item, { status }, extra);
  fillItem(item);
  updateCounts();
}

function updateCounts() {
  const c = { waiting: 0, converting: 0, done: 0, failed: 0 };
  for (const it of items) c[it.status] += 1;
  const parts = [`${c.done} done`];
  if (c.failed) parts.push(`${c.failed} failed`);
  if (c.waiting + c.converting) parts.push(`${c.waiting + c.converting} in progress`);
  $('counts').textContent = parts.join(' · ');
  $('downloadAll').disabled = c.done === 0;
}

// ---------------------------------------------------------------------------
// Downloads (single file and a ZIP of all results)
// ---------------------------------------------------------------------------

function downloadBlob(blob, filename) {
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = filename;
  document.body.append(a);
  a.click();
  setTimeout(() => { URL.revokeObjectURL(a.href); a.remove(); }, 1000);
}

const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xEDB88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();

function crc32(bytes) {
  let c = 0xFFFFFFFF;
  for (let i = 0; i < bytes.length; i++) c = CRC_TABLE[(c ^ bytes[i]) & 0xFF] ^ (c >>> 8);
  return (c ^ 0xFFFFFFFF) >>> 0;
}

/** Minimal ZIP writer (stored, no compression) with UTF-8 file names. */
function makeZip(entries) {
  const enc = new TextEncoder();
  const chunks = [];
  const central = [];
  let offset = 0;
  const now = new Date();
  const dosTime = (now.getHours() << 11) | (now.getMinutes() << 5) | (now.getSeconds() >> 1);
  const dosDate = ((now.getFullYear() - 1980) << 9) | ((now.getMonth() + 1) << 5) | now.getDate();
  for (const { name, data } of entries) {
    const nameBytes = enc.encode(name);
    const crc = crc32(data);
    const local = new DataView(new ArrayBuffer(30));
    local.setUint32(0, 0x04034b50, true);
    local.setUint16(4, 20, true);
    local.setUint16(6, 0x0800, true); // UTF-8 names
    local.setUint16(8, 0, true);      // stored
    local.setUint16(10, dosTime, true);
    local.setUint16(12, dosDate, true);
    local.setUint32(14, crc, true);
    local.setUint32(18, data.length, true);
    local.setUint32(22, data.length, true);
    local.setUint16(26, nameBytes.length, true);
    local.setUint16(28, 0, true);
    chunks.push(local, nameBytes, data);

    const cen = new DataView(new ArrayBuffer(46));
    cen.setUint32(0, 0x02014b50, true);
    cen.setUint16(4, 20, true);
    cen.setUint16(6, 20, true);
    cen.setUint16(8, 0x0800, true);
    cen.setUint16(10, 0, true);
    cen.setUint16(12, dosTime, true);
    cen.setUint16(14, dosDate, true);
    cen.setUint32(16, crc, true);
    cen.setUint32(20, data.length, true);
    cen.setUint32(24, data.length, true);
    cen.setUint16(28, nameBytes.length, true);
    cen.setUint32(42, offset, true);
    central.push(cen, nameBytes);
    offset += 30 + nameBytes.length + data.length;
  }
  const cenSize = central.reduce((s, c) => s + c.byteLength, 0);
  const end = new DataView(new ArrayBuffer(22));
  end.setUint32(0, 0x06054b50, true);
  end.setUint16(8, entries.length, true);
  end.setUint16(10, entries.length, true);
  end.setUint32(12, cenSize, true);
  end.setUint32(16, offset, true);
  return new Blob([...chunks, ...central, end], { type: 'application/zip' });
}

function downloadAll() {
  const enc = new TextEncoder();
  const used = new Set();
  const entries = [];
  for (const it of items) {
    if (it.status !== 'done') continue;
    let name = mdName(it.path);
    if (used.has(name.toLowerCase())) {
      const stem = name.slice(0, -3);
      let n = 2;
      while (used.has(`${stem}_${it.ext.slice(1)}${n > 2 ? ` (${n})` : ''}.md`.toLowerCase())) n += 1;
      name = `${stem}_${it.ext.slice(1)}${n > 2 ? ` (${n})` : ''}.md`;
    }
    used.add(name.toLowerCase());
    entries.push({ name, data: enc.encode(it.markdown) });
  }
  if (entries.length) downloadBlob(makeZip(entries), 'markdown-files.zip');
}

// ---------------------------------------------------------------------------
// Preview modal, copy, toast
// ---------------------------------------------------------------------------

function openModal(item) {
  modalItem = item;
  $('modalTitle').textContent = mdName(baseName(item.path));
  $('modalRaw').textContent = item.markdown || '(empty)';
  const html = item.markdown ? marked.parse(item.markdown, { gfm: true }) : '<p><em>No text was found in this file.</em></p>';
  $('modalRendered').innerHTML = DOMPurify.sanitize(html, { USE_PROFILES: { html: true } });
  setMode('rendered');
  $('modal').classList.remove('hidden');
  $('modalClose').focus();
}

function closeModal() {
  $('modal').classList.add('hidden');
  modalItem = null;
}

function setMode(mode) {
  for (const b of $('modeSeg').querySelectorAll('button')) b.classList.toggle('active', b.dataset.mode === mode);
  $('modalRendered').classList.toggle('hidden', mode !== 'rendered');
  $('modalRaw').classList.toggle('hidden', mode !== 'raw');
}

async function copyText(text) {
  try {
    await navigator.clipboard.writeText(text);
    toast('Markdown copied to clipboard.');
  } catch (_) {
    toast('Could not copy. Use Download instead.');
  }
}

let toastTimer = null;
function toast(msg) {
  let t = document.querySelector('.toast');
  if (!t) { t = document.createElement('div'); t.className = 'toast'; t.setAttribute('role', 'status'); document.body.append(t); }
  t.textContent = msg;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => t.remove(), 3000);
}

// ---------------------------------------------------------------------------
// Wiring
// ---------------------------------------------------------------------------

$('pickFiles').addEventListener('click', () => $('fileInput').click());
$('pickFolder').addEventListener('click', () => $('folderInput').click());
$('fileInput').addEventListener('change', (e) => { addFiles([...e.target.files]); e.target.value = ''; });
$('folderInput').addEventListener('change', (e) => { addFiles([...e.target.files]); e.target.value = ''; });

const drop = $('drop');
['dragenter', 'dragover'].forEach((ev) => drop.addEventListener(ev, (e) => { e.preventDefault(); drop.classList.add('over'); }));
['dragleave', 'drop'].forEach((ev) => drop.addEventListener(ev, (e) => { e.preventDefault(); drop.classList.remove('over'); }));
// Allow dropping anywhere on the page without the browser opening the file
window.addEventListener('dragover', (e) => e.preventDefault());
window.addEventListener('drop', (e) => e.preventDefault());

async function readEntry(entry, prefix, out) {
  if (entry.isFile) {
    const file = await new Promise((res, rej) => entry.file(res, rej));
    Object.defineProperty(file, 'webkitRelativePath', { value: prefix + file.name });
    out.push(file);
  } else if (entry.isDirectory) {
    const reader = entry.createReader();
    let batch;
    do {
      batch = await new Promise((res, rej) => reader.readEntries(res, rej));
      for (const child of batch) await readEntry(child, `${prefix}${entry.name}/`, out);
    } while (batch.length);
  }
}

drop.addEventListener('drop', async (e) => {
  const dt = e.dataTransfer;
  const entries = [...(dt.items || [])].map((i) => (i.webkitGetAsEntry ? i.webkitGetAsEntry() : null)).filter(Boolean);
  if (entries.some((en) => en.isDirectory)) {
    const files = [];
    for (const en of entries) await readEntry(en, '', files);
    addFiles(files);
  } else {
    addFiles([...dt.files]);
  }
});

$('downloadAll').addEventListener('click', downloadAll);
$('clearAll').addEventListener('click', () => {
  items.length = 0;
  queue.length = 0;
  $('fileList').replaceChildren();
  $('results').classList.add('hidden');
  updateCounts();
});

for (const b of $('modeSeg').querySelectorAll('button')) b.addEventListener('click', () => setMode(b.dataset.mode));
$('modalClose').addEventListener('click', closeModal);
$('modal').addEventListener('click', (e) => { if (e.target.id === 'modal') closeModal(); });
document.addEventListener('keydown', (e) => { if (e.key === 'Escape') closeModal(); });
$('modalCopy').addEventListener('click', () => modalItem && copyText(modalItem.markdown));
$('modalDownload').addEventListener('click', () => modalItem && downloadBlob(
  new Blob([modalItem.markdown], { type: 'text/markdown' }), baseName(mdName(modalItem.path))));
