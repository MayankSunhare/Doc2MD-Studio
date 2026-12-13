#!/usr/bin/env node
/**
 * Packages python/converter.py into a standalone folder (build/backend/converter/)
 * using PyInstaller from the project virtual environment, then smoke-tests it.
 *
 *   npm run build:backend
 */
'use strict';

const { spawnSync } = require('child_process');
const fs = require('fs');
const path = require('path');

const root = path.join(__dirname, '..');
const isWin = process.platform === 'win32';
const venvPy = path.join(root, 'python', '.venv', isWin ? 'Scripts/python.exe' : 'bin/python');
const python = fs.existsSync(venvPy) ? venvPy : (isWin ? 'py' : 'python3');

function run(cmd, args, opts = {}) {
  console.log(`\n> ${cmd} ${args.join(' ')}\n`);
  const r = spawnSync(cmd, args, { stdio: 'inherit', cwd: root, ...opts });
  if (r.status !== 0) {
    console.error(`\nCommand failed with exit code ${r.status}.`);
    process.exit(r.status || 1);
  }
}

if (!fs.existsSync(venvPy)) {
  console.warn('No python/.venv found; using system Python. Run "npm run setup:python" first for a reproducible build.');
}

const distPath = path.join(root, 'build', 'backend');
fs.rmSync(path.join(distPath, 'converter'), { recursive: true, force: true });

const collectAll = ['markitdown', 'magika', 'speech_recognition', 'winrt'];
const collectData = ['pdfminer', 'pptx', 'mammoth', 'onnxruntime'];
const hiddenImports = ['olefile', 'xlrd', 'openpyxl', 'pydub', 'pdfplumber'];
const excludes = ['tkinter', 'matplotlib', 'IPython', 'pytest', 'docx'];

// Windows file properties (Details tab) for converter.exe
const pkg = require(path.join(root, 'package.json'));
const v = (pkg.version.split('.').map((n) => parseInt(n, 10) || 0).concat([0, 0, 0, 0])).slice(0, 4);
const author = (pkg.author && pkg.author.name) || pkg.author || '';
const versionFile = path.join(root, 'build', 'pyinstaller', 'version_info.txt');
fs.mkdirSync(path.dirname(versionFile), { recursive: true });
const sv = (k, val) => `StringStruct(${JSON.stringify(k)}, ${JSON.stringify(val)})`;
fs.writeFileSync(versionFile, `VSVersionInfo(
  ffi=FixedFileInfo(filevers=(${v.join(', ')}), prodvers=(${v.join(', ')}), mask=0x3f, flags=0x0, OS=0x40004, fileType=0x1, subtype=0x0, date=(0, 0)),
  kids=[
    StringFileInfo([StringTable('040904B0', [
      ${sv('CompanyName', author)},
      ${sv('FileDescription', `${pkg.productName} conversion engine`)},
      ${sv('FileVersion', pkg.version)},
      ${sv('InternalName', 'converter')},
      ${sv('LegalCopyright', (pkg.build && pkg.build.copyright) || '')},
      ${sv('OriginalFilename', 'converter.exe')},
      ${sv('ProductName', pkg.productName)},
      ${sv('ProductVersion', pkg.version)}])]),
    VarFileInfo([VarStruct('Translation', [1033, 1200])])
  ]
)
`, 'utf8');

const args = [
  '-m', 'PyInstaller',
  '--noconfirm', '--clean', '--onedir', '--console',
  '--name', 'converter',
  '--distpath', distPath,
  '--workpath', path.join(root, 'build', 'pyinstaller'),
  '--specpath', path.join(root, 'build', 'pyinstaller'),
  '--icon', path.join(root, 'assets', 'icon.ico'),
  '--version-file', versionFile,
  ...collectAll.flatMap((m) => ['--collect-all', m]),
  ...collectData.flatMap((m) => ['--collect-data', m]),
  ...hiddenImports.flatMap((m) => ['--hidden-import', m]),
  ...excludes.flatMap((m) => ['--exclude-module', m]),
  path.join(root, 'python', 'converter.py'),
];

run(python, args);

// Smoke test: the frozen converter must report MarkItDown as available.
const exe = path.join(distPath, 'converter', isWin ? 'converter.exe' : 'converter');
console.log(`\nSmoke test: ${exe} --check`);
const check = spawnSync(exe, ['--check'], { encoding: 'utf8', timeout: 180000 });
let caps = null;
try { caps = JSON.parse(check.stdout); } catch (_) { /* handled below */ }
if (!caps || !caps.ok) {
  console.error('The packaged converter failed its self-check.');
  console.error(check.stdout || '', check.stderr || '');
  process.exit(1);
}
const available = caps.formats.filter((f) => f.available).map((f) => f.ext);
console.log(`OK: MarkItDown ${caps.markitdown}, Python ${caps.python}, ${available.length} formats: ${available.join(' ')}`);
