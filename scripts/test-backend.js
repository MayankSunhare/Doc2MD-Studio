#!/usr/bin/env node
/**
 * End-to-end test of the Python worker protocol, without Electron.
 * Creates sample files in build/test-samples, converts them through
 * converter.py --worker (or the packaged converter.exe with --exe) and checks results.
 *
 *   npm run test:backend
 *   node scripts/test-backend.js --exe     (tests build/backend/converter/converter.exe)
 */
'use strict';

const { spawn, spawnSync } = require('child_process');
const fs = require('fs');
const path = require('path');
const readline = require('readline');

const root = path.join(__dirname, '..');
const samples = path.join(root, 'build', 'test-samples');
const out = path.join(samples, 'out');
const venvPy = path.join(root, 'python', '.venv', 'Scripts', 'python.exe');
const useExe = process.argv.includes('--exe');

fs.rmSync(samples, { recursive: true, force: true });
fs.mkdirSync(path.join(samples, 'sub'), { recursive: true });

// --- create sample documents with the venv's Python libraries ---
const gen = `
import os, json, sys
d = sys.argv[1]
open(os.path.join(d, 'table.csv'), 'w', encoding='utf-8').write('Name,Score\\nAsha,91\\nRavi,84\\n')
json.dump({'project': 'MarkItDown', 'ok': True}, open(os.path.join(d, 'data.json'), 'w'))
open(os.path.join(d, 'page.html'), 'w', encoding='utf-8').write('<html><body><h1>Hello</h1><p>From <b>HTML</b></p></body></html>')
open(os.path.join(d, 'notes.xml'), 'w', encoding='utf-8').write('<?xml version="1.0"?><notes><note>One</note></notes>')
import openpyxl
wb = openpyxl.Workbook(); ws = wb.active; ws.append(['Month', 'Units']); ws.append(['Jan', 10]); wb.save(os.path.join(d, 'sub', 'Data.xlsx'))
from pptx import Presentation
p = Presentation(); s = p.slides.add_slide(p.slide_layouts[1]); s.shapes.title.text = 'Slide title'; s.placeholders[1].text = 'Bullet text'; p.save(os.path.join(d, 'Presentation.pptx'))
try:
    import docx
    doc = docx.Document(); doc.add_heading('Chapter 1', 1); doc.add_paragraph('Body text.'); doc.save(os.path.join(d, 'sub', 'Chapter_1.docx'))
except ImportError:
    pass
def make_pdf(path, text):
    stream = ('BT /F1 18 Tf 72 720 Td (%s) Tj ET' % text).encode()
    objs = [b'<< /Type /Catalog /Pages 2 0 R >>', b'<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
            b'<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>',
            b'<< /Length %d >>\\nstream\\n' % len(stream) + stream + b'\\nendstream',
            b'<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>']
    out = b'%PDF-1.4\\n'; offs = []
    for i, o in enumerate(objs, 1):
        offs.append(len(out)); out += b'%d 0 obj\\n' % i + o + b'\\nendobj\\n'
    x = len(out)
    out += b'xref\\n0 %d\\n0000000000 65535 f \\n' % (len(objs) + 1) + b''.join(b'%010d 00000 n \\n' % o for o in offs)
    out += b'trailer\\n<< /Size %d /Root 1 0 R >>\\nstartxref\\n%d\\n%%%%EOF\\n' % (len(objs) + 1, x)
    open(path, 'wb').write(out)
make_pdf(os.path.join(d, 'Research_Paper.pdf'), 'Hello from a real PDF')
open(os.path.join(d, 'broken.pdf'), 'wb').write(b'%PDF-1.4 this is not really a pdf')
open(os.path.join(d, 'empty.docx'), 'wb').write(b'')
open(os.path.join(d, 'fake.xlsx'), 'wb').write(b'not a zip file at all')
`;
const g = spawnSync(venvPy, ['-c', gen, samples], { encoding: 'utf8' });
if (g.status !== 0) { console.error(g.stderr); process.exit(1); }

const files = [];
(function walk(dir) {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) { if (p !== out) walk(p); } else files.push(p);
  }
}(samples));

// --- start worker ---
const cmd = useExe ? path.join(root, 'build', 'backend', 'converter', 'converter.exe') : venvPy;
const args = useExe ? ['--worker'] : ['-u', path.join(root, 'python', 'converter.py'), '--worker'];
console.log(`Backend: ${cmd}`);
const child = spawn(cmd, args, { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
child.stderr.on('data', () => {});
const rl = readline.createInterface({ input: child.stdout });
const waiting = [];
rl.on('line', (l) => { const w = waiting.shift(); if (w) w(JSON.parse(l)); });
const next = () => new Promise((r) => waiting.push(r));
const send = (o) => child.stdin.write(JSON.stringify(o) + '\n');

const expectFail = new Set(['broken.pdf', 'empty.docx', 'fake.xlsx']);

(async () => {
  const t0 = Date.now();
  const ready = await next();
  console.log(`Ready in ${Date.now() - t0} ms: ok=${ready.ok} markitdown=${ready.markitdown} python=${ready.python}`);
  if (!ready.ok) process.exit(1);

  let failures = 0;
  for (const f of files) {
    const rel = path.relative(samples, f);
    const target = path.join(out, rel.replace(/\.[^.\\/]+$/, '.md'));
    send({ cmd: 'convert', id: rel, input: f, output: target, overwrite: true });
    const res = await next();
    const name = path.basename(f);
    const shouldFail = expectFail.has(name);
    const good = shouldFail ? res.status === 'failed' : res.status === 'completed' && fs.existsSync(target);
    if (!good) failures += 1;
    console.log(`${good ? 'PASS' : 'FAIL'}  ${rel.padEnd(26)} ${res.status.padEnd(10)} ${res.status === 'completed' ? `${res.chars} chars, ${res.ms} ms` : `[${res.errorCode}] ${res.error}`}`);
  }

  // existing-output protection
  const first = files.find((f) => f.endsWith('table.csv'));
  send({ cmd: 'convert', id: 'exists', input: first, output: path.join(out, 'table.md'), overwrite: false });
  const ex = await next();
  const exGood = ex.status === 'failed' && ex.errorCode === 'EXISTS';
  if (!exGood) failures += 1;
  console.log(`${exGood ? 'PASS' : 'FAIL'}  existing output refused     ${ex.errorCode}`);

  send({ cmd: 'quit' });
  child.stdin.end();
  console.log(failures ? `\n${failures} check(s) failed.` : '\nAll backend checks passed.');
  process.exitCode = failures ? 1 : 0;
})();
