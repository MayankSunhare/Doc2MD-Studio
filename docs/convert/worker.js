/* Doc2MD Studio online converter: Web Worker that runs MarkItDown in Pyodide.
 * Keeps the page responsive while the Python engine loads and converts files.
 * Must be started as a module worker: new Worker('worker.js', { type: 'module' }). */

const PYODIDE_VERSION = '314.0.8';
const PYODIDE_URL = `https://cdn.jsdelivr.net/pyodide/v${PYODIDE_VERSION}/full/`;

// Built into Pyodide (compiled for WebAssembly)
const PYODIDE_PACKAGES = [
  'micropip', 'lxml', 'pandas', 'pillow', 'cryptography', 'beautifulsoup4',
  'charset-normalizer', 'requests', 'xlrd', 'typing-extensions', 'six', 'certifi',
];

// Pure-Python packages from PyPI, installed without their (native) dependencies.
// Versions are pinned to the ones this page was tested with.
const PYPI_PACKAGES = [
  'markitdown==0.1.10', 'markdownify==1.2.4', 'defusedxml==0.7.1', 'pdfminer.six==20260107',
  'pdfplumber==0.11.11', 'openpyxl==3.1.5', 'et-xmlfile==2.0.0', 'python-pptx==1.0.2',
  'xlsxwriter==3.3.5', 'mammoth==1.13.1', 'cobble==0.1.4', 'olefile==0.47',
];

let pyodide = null;
let convertFn = null;

function status(text, pct) {
  postMessage({ type: 'status', text, pct });
}

async function init() {
  try {
    status('Downloading the Python engine…', 5);
    const { loadPyodide } = await import(`${PYODIDE_URL}pyodide.mjs`);
    pyodide = await loadPyodide({ indexURL: PYODIDE_URL });

    status('Loading document libraries…', 30);
    await pyodide.loadPackage(PYODIDE_PACKAGES);

    status('Installing MarkItDown…', 70);
    const micropip = pyodide.pyimport('micropip');
    await micropip.install.callKwargs(PYPI_PACKAGES, { deps: false });

    status('Starting the converter…', 90);
    const engineSrc = await (await fetch('engine.py', { cache: 'no-cache' })).text();
    pyodide.FS.writeFile('/home/pyodide/engine.py', engineSrc);
    pyodide.runPython('import sys; sys.path.insert(0, "/home/pyodide")');
    const engine = pyodide.pyimport('engine');
    convertFn = engine.convert;
    const info = engine.info().toJs({ dict_converter: Object.fromEntries });
    postMessage({ type: 'ready', info });
  } catch (err) {
    postMessage({ type: 'fatal', error: String(err && err.message ? err.message : err) });
  }
}

const ready = init();

onmessage = async (e) => {
  const msg = e.data;
  if (msg.type !== 'convert') return;
  await ready;
  if (!convertFn) {
    postMessage({ type: 'result', id: msg.id, ok: false, error: 'The converter could not be loaded.' });
    return;
  }
  const started = performance.now();
  let pyData = null;
  let res = null;
  try {
    pyData = pyodide.toPy(new Uint8Array(msg.buffer));
    res = convertFn(msg.name, pyData);
    const out = res.toJs({ dict_converter: Object.fromEntries });
    postMessage({ type: 'result', id: msg.id, ms: Math.round(performance.now() - started), ...out });
  } catch (err) {
    postMessage({ type: 'result', id: msg.id, ok: false, error: String(err && err.message ? err.message : err).split('\n').slice(-2).join(' ') });
  } finally {
    if (res && res.destroy) res.destroy();
    if (pyData && pyData.destroy) pyData.destroy();
  }
};
