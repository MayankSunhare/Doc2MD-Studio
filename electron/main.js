'use strict';

const { app, BrowserWindow, ipcMain, dialog, shell, nativeTheme, Menu } = require('electron');
const fs = require('fs');
const fsp = require('fs/promises');
const path = require('path');
const crypto = require('crypto');
const { resolveBackend, Worker, checkBackend } = require('./backend');
const pkg = require('../package.json');

// --------------------------------------------------------------------------
// Persistent storage (settings + history) in the user data folder
// --------------------------------------------------------------------------

const DEFAULT_SETTINGS = {
  theme: 'system',             // 'system' | 'light' | 'dark'
  outputMode: 'separate',      // 'same' | 'separate'
  outputDir: '',
  preserveStructure: true,
  overwrite: false,
  skipExisting: true,
  includeSubfolders: true,
  concurrency: 2,
};

const HISTORY_LIMIT = 100;

function dataFile(name) {
  return path.join(app.getPath('userData'), name);
}

function readJson(name, fallback) {
  try {
    return JSON.parse(fs.readFileSync(dataFile(name), 'utf8'));
  } catch (_) {
    return fallback;
  }
}

function writeJson(name, value) {
  const file = dataFile(name);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = file + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(value, null, 2), 'utf8');
  fs.renameSync(tmp, file);
}

let settings = { ...DEFAULT_SETTINGS };
let history = [];
let capabilities = null;
let mainWindow = null;

// Paths the renderer is allowed to open / read (outputs we produced, folders the user picked)
const allowedPaths = new Set();
const allow = (p) => { if (p) allowedPaths.add(path.resolve(p).toLowerCase()); };
const isAllowed = (p) => !!p && allowedPaths.has(path.resolve(p).toLowerCase());

// --------------------------------------------------------------------------
// Window
// --------------------------------------------------------------------------

function applyTheme() {
  nativeTheme.themeSource = ['light', 'dark'].includes(settings.theme) ? settings.theme : 'system';
}

function createWindow() {
  mainWindow = new BrowserWindow({
    width: 1280,
    height: 820,
    minWidth: 980,
    minHeight: 640,
    title: 'Doc2MD Studio',
    icon: path.join(__dirname, '..', 'assets', 'icon.ico'),
    backgroundColor: nativeTheme.shouldUseDarkColors ? '#1b1d23' : '#f3f4f8',
    show: false,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      spellcheck: false,
    },
  });

  mainWindow.once('ready-to-show', () => mainWindow.show());
  mainWindow.loadFile(path.join(__dirname, '..', 'src', 'index.html'));

  // Never navigate away or open new windows from the renderer; send web links to the browser.
  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:\/\//i.test(url)) shell.openExternal(url);
    return { action: 'deny' };
  });
  mainWindow.webContents.on('will-navigate', (e, url) => {
    e.preventDefault();
    if (/^https?:\/\//i.test(url)) shell.openExternal(url);
  });
}

function send(channel, payload) {
  if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send(channel, payload);
}

// --------------------------------------------------------------------------
// Scanning
// --------------------------------------------------------------------------

function supportedExtensions() {
  if (!capabilities || !capabilities.formats) return new Set();
  return new Set(capabilities.formats.filter((f) => f.available).map((f) => f.ext));
}

async function describeFile(filePath, baseDir) {
  const st = await fsp.stat(filePath);
  return {
    path: filePath,
    name: path.basename(filePath),
    ext: path.extname(filePath).toLowerCase(),
    size: st.size,
    baseDir: baseDir || path.dirname(filePath),
  };
}

async function scanFolder(root, recursive) {
  const exts = supportedExtensions();
  const files = [];
  let skippedUnsupported = 0;
  const errors = [];
  const SKIP_DIRS = new Set(['node_modules', '.git', '$recycle.bin', 'system volume information']);

  async function walk(dir) {
    let entries;
    try {
      entries = await fsp.readdir(dir, { withFileTypes: true });
    } catch (err) {
      errors.push({ path: dir, error: err.code === 'EPERM' || err.code === 'EACCES' ? 'Permission denied' : err.message });
      return;
    }
    entries.sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true }));
    for (const ent of entries) {
      const full = path.join(dir, ent.name);
      if (ent.isDirectory()) {
        if (recursive && !SKIP_DIRS.has(ent.name.toLowerCase())) await walk(full);
      } else if (ent.isFile()) {
        if (ent.name.startsWith('~$')) continue; // Office lock files
        const ext = path.extname(ent.name).toLowerCase();
        if (exts.has(ext)) {
          try { files.push(await describeFile(full, root)); } catch (err) { errors.push({ path: full, error: err.message }); }
        } else {
          skippedUnsupported += 1;
        }
      }
    }
  }

  await walk(root);
  return { root, files, skippedUnsupported, errors };
}

// --------------------------------------------------------------------------
// Output planning
// --------------------------------------------------------------------------

function uniquePath(base, ext, taken) {
  let candidate = base + ext;
  let n = 1;
  while (taken.has(candidate.toLowerCase()) || fs.existsSync(candidate)) {
    candidate = `${base} (${n})${ext}`;
    n += 1;
  }
  return candidate;
}

/**
 * Decide the output path and action for every file in the queue.
 * Returns items with { output, overwrite, action: 'convert'|'skip', reason }.
 */
function planOutputs(files, opts) {
  const claimed = new Set();
  return files.map((f) => {
    let dir;
    if (opts.outputMode === 'same' || !opts.outputDir) {
      dir = path.dirname(f.path);
    } else if (opts.preserveStructure && f.baseDir) {
      const rel = path.relative(f.baseDir, path.dirname(f.path));
      dir = rel && !rel.startsWith('..') && !path.isAbsolute(rel) ? path.join(opts.outputDir, rel) : opts.outputDir;
    } else {
      dir = opts.outputDir;
    }

    const stem = path.basename(f.path, path.extname(f.path));
    let output = path.join(dir, stem + '.md');

    // Two inputs in this batch that would produce the same .md (e.g. Report.pdf and Report.docx)
    if (claimed.has(output.toLowerCase())) {
      const typed = path.join(dir, `${stem}_${f.ext.replace('.', '')}`);
      output = uniquePath(typed, '.md', claimed);
    }

    const exists = fs.existsSync(output);
    let action = 'convert';
    let overwrite = false;
    let reason = null;
    if (exists) {
      if (opts.skipExisting) {
        action = 'skip';
        reason = 'Markdown file already exists (skipped).';
      } else if (opts.overwrite) {
        overwrite = true;
      } else {
        output = uniquePath(output.slice(0, -3), '.md', claimed);
      }
    }
    claimed.add(output.toLowerCase());
    return { ...f, output, overwrite, action, reason };
  });
}

// --------------------------------------------------------------------------
// Conversion runner
// --------------------------------------------------------------------------

let run = null; // { id, cancelled, workers: [], ... }

async function startConversion(files, opts) {
  if (run) throw new Error('A conversion is already running.');
  if (!Array.isArray(files) || files.length === 0) throw new Error('No files to convert.');

  if (opts.outputMode === 'separate') {
    if (!opts.outputDir) throw new Error('Choose an output folder, or select "Save next to source files".');
    try {
      await fsp.mkdir(opts.outputDir, { recursive: true });
      await fsp.access(opts.outputDir, fs.constants.W_OK);
    } catch (err) {
      throw new Error(`The output folder cannot be written to: ${err.message}`);
    }
    allow(opts.outputDir);
  }

  const spec = resolveBackend();
  if (!spec) throw new Error('Python / MarkItDown backend not found. See Settings → Backend status.');

  const plan = planOutputs(files, opts);
  const runId = crypto.randomUUID();
  const startedAt = new Date().toISOString();
  const state = { id: runId, cancelled: false, workers: [], startedAt };
  run = state;

  const results = new Map();
  const report = (item, patch) => {
    const r = { ...results.get(item.id), ...patch };
    results.set(item.id, r);
    send('convert:progress', { runId, id: item.id, ...patch });
  };

  // Skips first
  const queue = [];
  for (const item of plan) {
    results.set(item.id, { id: item.id, name: item.name, path: item.path, type: item.ext, output: item.output, status: 'pending' });
    if (item.action === 'skip') {
      allow(item.output);
      allow(path.dirname(item.output));
      report(item, { status: 'skipped', output: item.output, error: item.reason });
    } else {
      queue.push(item);
      send('convert:progress', { runId, id: item.id, status: 'pending', output: item.output });
    }
  }

  const concurrency = Math.max(1, Math.min(4, Number(opts.concurrency) || 1, queue.length || 1));
  let next = 0;
  let backendError = null;

  const log = (chunk) => send('backend:log', chunk);

  async function lane() {
    let worker = null;
    const ensureWorker = async () => {
      if (worker && !worker.exited) return worker;
      worker = new Worker(spec, log);
      state.workers.push(worker);
      const ready = await worker.start();
      if (!ready.ok) {
        const e = new Error(ready.error || 'MarkItDown is not available.');
        e.fatal = true;
        throw e;
      }
      return worker;
    };

    while (!state.cancelled && !backendError && next < queue.length) {
      const item = queue[next++];
      report(item, { status: 'processing' });
      try {
        const w = await ensureWorker();
        const res = await w.request({ cmd: 'convert', id: item.id, input: item.path, output: item.output, overwrite: item.overwrite });
        if (state.cancelled) break;
        if (res.status === 'completed') {
          allow(res.output);
          allow(path.dirname(res.output));
          report(item, {
            status: 'completed',
            output: res.output,
            warning: res.empty ? 'MarkItDown produced no text for this file (e.g. a scanned PDF or an image without metadata).' : null,
            chars: res.chars,
            ms: res.ms,
          });
        } else {
          report(item, { status: 'failed', error: res.error || 'Conversion failed.', errorCode: res.errorCode });
        }
      } catch (err) {
        if (state.cancelled) {
          report(item, { status: 'cancelled', error: 'Cancelled by user.' });
          break;
        }
        if (err.fatal || (err.code === 'ENOENT')) {
          backendError = err;
          report(item, { status: 'failed', error: err.message, errorCode: 'BACKEND' });
          break;
        }
        // Worker crashed on this file (e.g. a native library crash): mark it failed, start a fresh worker.
        report(item, { status: 'failed', error: `The converter crashed on this file: ${err.message.split('\n')[0]}`, errorCode: 'CRASH' });
        if (worker) worker.kill();
        worker = null;
      }
    }
    if (worker) worker.quit();
  }

  // Run asynchronously; the IPC call returns immediately with the plan.
  (async () => {
    try {
      await Promise.all(Array.from({ length: concurrency }, () => lane()));
    } finally {
      for (const item of queue) {
        const r = results.get(item.id);
        if (r.status === 'pending' || r.status === 'processing') {
          const status = state.cancelled ? 'cancelled' : 'failed';
          const error = state.cancelled ? 'Cancelled by user.' : (backendError ? backendError.message : 'Not processed.');
          report(item, { status, error });
        }
        // A worker killed mid-write may leave its temporary file behind
        if (results.get(item.id).status !== 'completed') {
          fsp.rm(`${item.output}.part`, { force: true }).catch(() => {});
        }
      }
      state.workers.forEach((w) => w.kill());

      const items = [...results.values()];
      const count = (s) => items.filter((i) => i.status === s).length;
      const entry = {
        id: runId,
        startedAt,
        finishedAt: new Date().toISOString(),
        outputMode: opts.outputMode,
        outputDir: opts.outputMode === 'separate' ? opts.outputDir : null,
        total: items.length,
        completed: count('completed'),
        failed: count('failed'),
        skipped: count('skipped'),
        cancelled: count('cancelled'),
        wasCancelled: state.cancelled,
        backendError: backendError ? backendError.message : null,
        items,
      };
      history.unshift(entry);
      history = history.slice(0, HISTORY_LIMIT);
      try { writeJson('history.json', history); } catch (_) { /* non-fatal */ }
      run = null;
      send('convert:done', entry);
    }
  })();

  return { runId, items: plan.map((p) => ({ id: p.id, output: p.output, action: p.action })) };
}

function cancelConversion() {
  if (!run) return false;
  run.cancelled = true;
  run.workers.forEach((w) => w.kill());
  return true;
}

// --------------------------------------------------------------------------
// Reports
// --------------------------------------------------------------------------

function csvCell(v) {
  const s = v === null || v === undefined ? '' : String(v);
  return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

function buildReport(entry, format) {
  const items = entry.items || [];
  if (format === 'json') return JSON.stringify(entry, null, 2);
  if (format === 'csv') {
    const rows = [['File Name', 'File Type', 'Status', 'Source Path', 'Output File', 'Error']];
    items.forEach((i) => rows.push([i.name, i.type, i.status, i.path, i.status === 'completed' || i.status === 'skipped' ? i.output : '', i.error || '']));
    return '﻿' + rows.map((r) => r.map(csvCell).join(',')).join('\r\n');
  }
  // markdown
  const esc = (s) => String(s || '').replace(/\|/g, '\\|').replace(/\r?\n/g, ' ');
  const lines = [
    '# MarkItDown Conversion Report',
    '',
    `- Started: ${entry.startedAt}`,
    `- Finished: ${entry.finishedAt}`,
    `- Total: ${entry.total} · Completed: ${entry.completed} · Failed: ${entry.failed} · Skipped: ${entry.skipped} · Cancelled: ${entry.cancelled}`,
    '',
    '| File Name | File Type | Status | Output File | Error |',
    '|-----------|-----------|--------|-------------|-------|',
  ];
  items.forEach((i) => lines.push(`| ${esc(i.name)} | ${esc(i.type)} | ${esc(i.status)} | ${esc(i.status === 'completed' || i.status === 'skipped' ? i.output : '')} | ${esc(i.error)} |`));
  return lines.join('\n') + '\n';
}

// --------------------------------------------------------------------------
// IPC
// --------------------------------------------------------------------------

function registerIpc() {
  ipcMain.handle('app:info', () => ({
    name: app.getName(),
    productName: 'Doc2MD Studio',
    author: 'Mayank Sunhare',
    homepage: pkg.homepage || null,
    copyright: (pkg.build && pkg.build.copyright) || null,
    version: app.getVersion(),
    electron: process.versions.electron,
    chrome: process.versions.chrome,
    node: process.versions.node,
    platform: `${process.platform} ${process.arch}`,
    userData: app.getPath('userData'),
    packaged: app.isPackaged,
  }));

  ipcMain.handle('settings:get', () => settings);
  ipcMain.handle('settings:set', (_e, patch) => {
    const clean = {};
    for (const key of Object.keys(DEFAULT_SETTINGS)) {
      if (patch && Object.prototype.hasOwnProperty.call(patch, key)) clean[key] = patch[key];
    }
    settings = { ...settings, ...clean };
    settings.concurrency = Math.max(1, Math.min(4, Number(settings.concurrency) || 1));
    writeJson('settings.json', settings);
    if ('theme' in clean) applyTheme();
    if (settings.outputDir) allow(settings.outputDir);
    return settings;
  });

  ipcMain.handle('backend:check', async (_e, force) => {
    if (!capabilities || force) {
      capabilities = await checkBackend();
    }
    return capabilities;
  });

  ipcMain.handle('dialog:selectFiles', async () => {
    const exts = [...supportedExtensions()].map((e) => e.slice(1));
    const filters = exts.length
      ? [{ name: 'Supported documents', extensions: exts }, { name: 'All files', extensions: ['*'] }]
      : [{ name: 'All files', extensions: ['*'] }];
    const r = await dialog.showOpenDialog(mainWindow, {
      title: 'Select files to convert',
      properties: ['openFile', 'multiSelections'],
      filters,
    });
    if (r.canceled) return { files: [], rejected: [] };
    const supported = supportedExtensions();
    const files = [];
    const rejected = [];
    for (const p of r.filePaths) {
      const ext = path.extname(p).toLowerCase();
      if (!supported.has(ext)) { rejected.push({ path: p, error: 'Unsupported file type' }); continue; }
      try { files.push(await describeFile(p)); } catch (err) { rejected.push({ path: p, error: err.message }); }
    }
    return { files, rejected };
  });

  ipcMain.handle('dialog:selectFolder', async (_e, recursive) => {
    const r = await dialog.showOpenDialog(mainWindow, {
      title: 'Select a folder to convert',
      properties: ['openDirectory'],
    });
    if (r.canceled || !r.filePaths[0]) return null;
    allow(r.filePaths[0]);
    return scanFolder(r.filePaths[0], recursive !== false);
  });

  ipcMain.handle('dialog:selectOutput', async () => {
    const r = await dialog.showOpenDialog(mainWindow, {
      title: 'Select output folder',
      properties: ['openDirectory', 'createDirectory', 'promptToCreate'],
    });
    if (r.canceled || !r.filePaths[0]) return null;
    allow(r.filePaths[0]);
    return r.filePaths[0];
  });

  ipcMain.handle('convert:start', async (_e, files, opts) => startConversion(files, { ...settings, ...opts }));
  ipcMain.handle('convert:cancel', () => cancelConversion());

  ipcMain.handle('shell:openPath', async (_e, p) => {
    if (!isAllowed(p)) return 'This path is not available.';
    return shell.openPath(p);
  });
  ipcMain.handle('shell:showItem', (_e, p) => {
    if (!isAllowed(p)) return false;
    shell.showItemInFolder(p);
    return true;
  });
  ipcMain.handle('shell:openFolderOf', async (_e, p) => {
    if (!isAllowed(p)) return 'This path is not available.';
    const dir = fs.existsSync(p) && fs.statSync(p).isDirectory() ? p : path.dirname(p);
    return shell.openPath(dir);
  });

  ipcMain.handle('file:readMarkdown', async (_e, p) => {
    if (!isAllowed(p) || path.extname(p).toLowerCase() !== '.md') throw new Error('This file is not available.');
    const st = await fsp.stat(p);
    const LIMIT = 5 * 1024 * 1024;
    const fh = await fsp.open(p, 'r');
    try {
      const buf = Buffer.alloc(Math.min(st.size, LIMIT));
      await fh.read(buf, 0, buf.length, 0);
      return { path: p, size: st.size, truncated: st.size > LIMIT, content: buf.toString('utf8') };
    } finally {
      await fh.close();
    }
  });

  ipcMain.handle('history:get', () => history);
  ipcMain.handle('history:clear', () => {
    history = [];
    writeJson('history.json', history);
    return history;
  });

  ipcMain.handle('report:export', async (_e, runId) => {
    const entry = history.find((h) => h.id === runId);
    if (!entry) throw new Error('No report found for this conversion.');
    const stamp = entry.startedAt.replace(/[:T]/g, '-').slice(0, 19);
    const r = await dialog.showSaveDialog(mainWindow, {
      title: 'Export conversion report',
      defaultPath: path.join(entry.outputDir || app.getPath('documents'), `conversion-report-${stamp}.csv`),
      filters: [
        { name: 'CSV (Excel)', extensions: ['csv'] },
        { name: 'Markdown', extensions: ['md'] },
        { name: 'JSON', extensions: ['json'] },
      ],
    });
    if (r.canceled || !r.filePath) return null;
    const ext = path.extname(r.filePath).toLowerCase();
    const format = ext === '.json' ? 'json' : ext === '.md' ? 'markdown' : 'csv';
    await fsp.writeFile(r.filePath, buildReport(entry, format), 'utf8');
    allow(r.filePath);
    return r.filePath;
  });
}

// --------------------------------------------------------------------------
// App lifecycle
// --------------------------------------------------------------------------

const gotLock = app.requestSingleInstanceLock();
if (!gotLock) {
  app.quit();
} else {
  app.on('second-instance', () => {
    if (mainWindow) {
      if (mainWindow.isMinimized()) mainWindow.restore();
      mainWindow.focus();
    }
  });

  app.whenReady().then(() => {
    app.setAppUserModelId('com.mayanksunhare.doc2mdstudio');
    settings = { ...DEFAULT_SETTINGS, ...readJson('settings.json', {}) };
    history = readJson('history.json', []);
    if (!Array.isArray(history)) history = [];
    // Previously produced outputs stay openable from the history view
    for (const h of history) {
      if (h.outputDir) allow(h.outputDir);
      for (const i of h.items || []) {
        if (i.output && (i.status === 'completed' || i.status === 'skipped')) { allow(i.output); allow(path.dirname(i.output)); }
      }
    }
    if (settings.outputDir) allow(settings.outputDir);
    applyTheme();
    if (app.isPackaged) Menu.setApplicationMenu(null);
    registerIpc();
    createWindow();
  });

  app.on('before-quit', () => cancelConversion());
  app.on('window-all-closed', () => app.quit());
}
