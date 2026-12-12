'use strict';

/**
 * Python backend management: locating the converter, spawning worker
 * processes and talking to them over JSON lines (stdin/stdout).
 */

const { spawn, spawnSync, execFile } = require('child_process');
const fs = require('fs');
const path = require('path');
const readline = require('readline');
const { app } = require('electron');

const READY_TIMEOUT_MS = 120000; // first start of a packaged backend can be slow (antivirus scans)

/** Work out how to start the backend. Returns { command, args, kind, label } or null. */
function resolveBackend() {
  const exeName = process.platform === 'win32' ? 'converter.exe' : 'converter';

  // 1. Packaged app: bundled PyInstaller executable in resources/backend
  const bundled = path.join(process.resourcesPath || '', 'backend', exeName);
  if (app.isPackaged && fs.existsSync(bundled)) {
    return { command: bundled, args: ['--worker'], kind: 'bundled', label: 'Bundled converter' };
  }

  const root = path.join(__dirname, '..');

  // 2. Development: a backend built with build-backend script (build/backend/converter.exe)
  const builtExe = path.join(root, 'build', 'backend', 'converter', exeName);
  const script = path.join(root, 'python', 'converter.py');

  // 3. Development: project virtual environment
  const venvPy = process.platform === 'win32'
    ? path.join(root, 'python', '.venv', 'Scripts', 'python.exe')
    : path.join(root, 'python', '.venv', 'bin', 'python');
  if (fs.existsSync(venvPy) && fs.existsSync(script)) {
    return { command: venvPy, args: ['-u', script, '--worker'], kind: 'venv', label: 'Project virtual environment' };
  }

  if (fs.existsSync(builtExe)) {
    return { command: builtExe, args: ['--worker'], kind: 'bundled', label: 'Built converter (dev)' };
  }

  // 4. System Python: try the Windows launcher first, then python / python3
  if (fs.existsSync(script)) {
    const candidates = process.platform === 'win32'
      ? [['py', ['-3']], ['python', []], ['python3', []]]
      : [['python3', []], ['python', []]];
    for (const [cmd, pre] of candidates) {
      try {
        const r = spawnSync(cmd, [...pre, '-c', 'import sys; print(sys.version_info[0])'], {
          windowsHide: true, timeout: 15000, encoding: 'utf8',
        });
        if (r.status === 0 && String(r.stdout).trim() === '3') {
          return { command: cmd, args: [...pre, '-u', script, '--worker'], kind: 'system', label: `System Python (${cmd})` };
        }
      } catch (_) { /* try next */ }
    }
  }
  return null;
}

function killTree(child) {
  if (!child || child.exitCode !== null || child.killed) return;
  if (process.platform === 'win32' && child.pid) {
    execFile('taskkill', ['/pid', String(child.pid), '/T', '/F'], { windowsHide: true }, () => {});
  } else {
    try { child.kill('SIGKILL'); } catch (_) { /* ignore */ }
  }
}

class Worker {
  constructor(spec, onLog) {
    this.spec = spec;
    this.onLog = onLog || (() => {});
    this.pending = null; // { resolve, reject, id }
    this.ready = null;
    this.exited = false;
    this.stderrTail = [];
  }

  start() {
    this.ready = new Promise((resolve, reject) => {
      let settled = false;
      const finish = (fn, val) => { if (!settled) { settled = true; clearTimeout(timer); fn(val); } };
      const timer = setTimeout(() => {
        finish(reject, new Error('The converter did not start within the time limit.'));
        this.kill();
      }, READY_TIMEOUT_MS);

      try {
        this.child = spawn(this.spec.command, this.spec.args, {
          windowsHide: true,
          stdio: ['pipe', 'pipe', 'pipe'],
          env: { ...process.env, PYTHONIOENCODING: 'utf-8', PYTHONUTF8: '1' },
        });
      } catch (err) {
        finish(reject, err);
        return;
      }

      this.child.on('error', (err) => {
        this.exited = true;
        finish(reject, err);
        this._failPending(err);
      });
      this.child.on('exit', (code) => {
        this.exited = true;
        const tail = this.stderrTail.join('').trim().split(/\r?\n/).slice(-5).join('\n');
        const err = new Error(`Converter process exited (code ${code}).${tail ? '\n' + tail : ''}`);
        err.code = 'BACKEND_EXIT';
        finish(reject, err);
        this._failPending(err);
      });

      this.child.stderr.setEncoding('utf8');
      this.child.stderr.on('data', (chunk) => {
        this.stderrTail.push(chunk);
        if (this.stderrTail.length > 40) this.stderrTail.splice(0, this.stderrTail.length - 40);
        this.onLog(chunk);
      });

      const rl = readline.createInterface({ input: this.child.stdout });
      rl.on('line', (line) => {
        let msg;
        try { msg = JSON.parse(line); } catch (_) { this.onLog(line + '\n'); return; }
        if (msg.type === 'ready') {
          finish(resolve, msg);
        } else if (msg.type === 'result' || msg.type === 'check' || msg.type === 'error') {
          const p = this.pending;
          this.pending = null;
          if (p) p.resolve(msg);
        }
      });
    });
    return this.ready;
  }

  _failPending(err) {
    const p = this.pending;
    this.pending = null;
    if (p) p.reject(err);
  }

  request(obj) {
    if (this.exited || !this.child) return Promise.reject(new Error('Converter process is not running.'));
    if (this.pending) return Promise.reject(new Error('Worker is busy.'));
    return new Promise((resolve, reject) => {
      this.pending = { resolve, reject };
      try {
        this.child.stdin.write(JSON.stringify(obj) + '\n');
      } catch (err) {
        this.pending = null;
        reject(err);
      }
    });
  }

  kill() {
    this.exited = true;
    killTree(this.child);
  }

  quit() {
    if (this.exited || !this.child) return;
    try { this.child.stdin.write(JSON.stringify({ cmd: 'quit' }) + '\n'); this.child.stdin.end(); } catch (_) { /* ignore */ }
    setTimeout(() => this.kill(), 3000);
  }
}

/** Start one worker, ask for capabilities and shut it down. */
async function checkBackend(onLog) {
  const spec = resolveBackend();
  if (!spec) {
    return {
      ok: false,
      errorCode: 'PYTHON_MISSING',
      error: 'Python was not found and no bundled converter is available. Install Python 3.10+ from python.org, then run: pip install "markitdown[all]"',
      formats: [],
    };
  }
  const w = new Worker(spec, onLog);
  try {
    const ready = await w.start();
    return { ...ready, backend: spec.label, backendKind: spec.kind };
  } catch (err) {
    return {
      ok: false,
      errorCode: 'BACKEND_FAILED',
      error: `The converter could not be started (${spec.label}): ${err.message}`,
      backend: spec.label,
      formats: [],
    };
  } finally {
    w.quit();
  }
}

module.exports = { resolveBackend, Worker, checkBackend, killTree };
