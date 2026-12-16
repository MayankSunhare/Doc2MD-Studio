<p align="center">
  <img src="assets/icon.png" width="96" alt="Doc2MD Studio logo" />
</p>

<h1 align="center">Doc2MD Studio</h1>

<p align="center">
  Convert PDF, Word, PowerPoint, Excel, web pages and data files into clean Markdown,
  one file or a whole folder at a time.<br/>
  <b>Designed &amp; developed by Mayank Sunhare</b>
</p>

<p align="center">
  <a href="https://apps.microsoft.com/detail/9P4XQ43CBTN5?mode=direct"><img src="https://get.microsoft.com/images/en-us%20dark.svg" width="200" alt="Download from the Microsoft Store" /></a>
</p>

<p align="center">
  <a href="https://github.com/MayankSunhare/Doc2MD-Studio/releases/latest"><b>⬇ Download installer</b></a> &nbsp;·&nbsp; <a href="https://mayanksunhare.github.io/Doc2MD-Studio/convert/"><b>🌐 Convert online (no install)</b></a>
</p>

<p align="center">
  <img src="docs/screenshots/convert.png" width="860" alt="Doc2MD Studio converting a folder of documents to Markdown" />
</p>

---

## Install (for users)

**Recommended: [get it from the Microsoft Store](https://apps.microsoft.com/detail/9P4XQ43CBTN5?mode=direct).** It installs in one click with no security
warnings, and updates automatically.

**Or use the installer:**

1. Open the [**Releases**](https://github.com/MayankSunhare/Doc2MD-Studio/releases/latest) page and download `Doc2MD-Studio-Setup-<version>.exe`.
2. Run the installer and follow the steps (no admin rights needed).
3. Start **Doc2MD Studio** from the Start Menu or the desktop shortcut.

Prefer not to install anything? Use the [online converter](https://mayanksunhare.github.io/Doc2MD-Studio/convert/): it runs MarkItDown inside your browser and your files are never uploaded.

Everything is included in the installer: you do **not** need to install Python, Node.js or anything else.
Requires Windows 10 or 11 (64-bit).

### Security warnings during install

These apply only to the installer from GitHub; the Microsoft Store version has none. Doc2MD Studio is a new, free
app without a paid code-signing certificate, so you may see two caution messages. This is expected:

1. **In your browser (Edge or Chrome):** *"Doc2MD-Studio-Setup-1.0.1.exe isn't commonly downloaded"*.
   In the Downloads panel click **⋯ → Keep → Show more → Keep anyway**.
2. **When you run the installer:** *"Windows protected your PC"*.
   Click **More info → Run anyway** (it shows *Publisher: Unknown publisher*, which is normal for unsigned apps).

Only download from the [Releases page](https://github.com/MayankSunhare/Doc2MD-Studio/releases/latest) or the
[official website](https://mayanksunhare.github.io/Doc2MD-Studio/). To verify your download, run this in PowerShell:

```powershell
Get-FileHash .\Doc2MD-Studio-Setup-1.0.1.exe
```

For version 1.0.1 the SHA-256 should be `FE76461D3AC9C1B4543F4E552655AC6B0883E25B01C56E4D93CEF63E0F8190F2`.

### How to use

1. Click **Select Files** or **Select Folder** (turn on *Include subfolders* to scan everything inside).
2. Choose where to save: next to the original files, or in one output folder (optionally keeping the folder structure).
3. Click **CONVERT TO MARKDOWN**. Follow the progress, then preview or open the `.md` files, or export a report.

## Screenshots

| Dashboard | Markdown preview |
|---|---|
| ![Dashboard with conversion summary and supported formats](docs/screenshots/dashboard.png) | ![Rendered preview of a converted Word document](docs/screenshots/preview.png) |
| **Conversion history (dark theme)** | **About** |
| ![Conversion history in dark theme](docs/screenshots/dark.png) | ![About page](docs/screenshots/about.png) |

## Features

- **Select Files** (multi-select) or **Select Folder** (optionally recursive). Unsupported files are ignored.
- **Output options**: save next to the sources or to one output folder, optionally preserving the
  original folder structure. You can also skip already-converted files or overwrite existing `.md` files.
- **Batch conversion** in background worker processes (1–4 at a time), so the UI never blocks.
  Includes a progress bar, the current file, counts and a **Cancel** button.
- **Results table** with Pending / Processing / Completed / Failed / Skipped / Cancelled status.
  From there you can preview the Markdown (rendered or raw), open the `.md`, open the output folder,
  or export a report (CSV, Markdown or JSON).
- **Conversion history** that persists between sessions.
- **Error handling**: detects a missing Python or MarkItDown, invalid or corrupted files (signature
  check), permission errors and password-protected files. It also handles duplicate output names
  (`Report.pdf` + `Report.docx` → `Report.md`, `Report_docx.md`) and existing outputs. If the converter
  crashes on a file, a fresh worker continues with the rest.
- Light and dark themes, a Windows 11 style layout, and a sidebar with Dashboard, Convert Files,
  Conversion History, Settings and About.
- Security: `contextIsolation: true`, `nodeIntegration: false`, sandboxed renderer, a strict CSP,
  sanitised Markdown preview, and the main process only opens paths the app itself produced.

## Supported formats

The app asks the backend what is actually available (Settings → Format support). With
`markitdown[all]` this is:

| Formats | Notes |
|---|---|
| `.pdf` `.docx` `.pptx` `.xlsx` `.xls` | Text, headings and tables. Scanned PDFs (images only) produce no text. |
| `.html` `.htm` `.csv` `.json` `.xml` `.txt` | |
| `.epub` `.ipynb` `.msg` | |
| `.zip` | Converts each supported file inside the archive. |
| `.jpg` `.jpeg` `.png` | Text is recognised offline with the OCR engine built into Windows (Windows 10 or later). Works best on clear printed text; handwriting and stylised fonts may come out with mistakes. |
| `.wav` `.mp3` `.m4a` | Speech transcription uses an online Google speech service. `.mp3` and `.m4a` also need `ffmpeg`. |

## For developers

### Project structure

```
Doc2MD-Studio/
├── electron/
│   ├── main.js          # window, IPC, scanning, output planning, conversion runner, history
│   ├── backend.js       # finds/spawns the Python worker, JSON-lines protocol
│   └── preload.js       # secure API exposed to the UI (contextBridge)
├── src/
│   ├── index.html       # UI
│   ├── style.css        # light/dark Windows 11 style theme
│   └── renderer.js      # UI logic
├── python/
│   ├── converter.py     # MarkItDown worker (also usable from the command line)
│   ├── requirements.txt
│   └── requirements-dev.txt
├── scripts/
│   ├── build-backend.js # PyInstaller build + self-check
│   ├── test-backend.js  # end-to-end backend test with generated sample files
│   └── make-icon.py     # regenerates assets/icon.ico
├── assets/              # icon.ico, icon.png, logo.svg
├── build/               # generated: packaged backend, test samples (not in git)
├── dist/                # generated: installer
└── package.json
```

### Development setup

Requirements: Windows 10/11 x64, Node.js 18+, Python **3.10–3.13**. MarkItDown 0.1.x depends on
`onnxruntime`, which has no Python 3.14+/3.15 builds yet. With the Python install manager you can
add 3.13 using `py install 3.13`.

```powershell
npm install
npm run setup:python       # creates python\.venv with MarkItDown + PyInstaller
npm start                  # runs the app
```

Test the backend without the UI:

```powershell
python\.venv\Scripts\python.exe -m pip install -r python\requirements-dev.txt
npm run test:backend
```

Convert a single file from the command line:

```powershell
python\.venv\Scripts\python.exe python\converter.py --input "C:\docs\report.pdf" --output "C:\docs\report.md"
```

#### How the app finds the converter

1. Installed app: `resources\backend\converter.exe` (bundled).
2. Development: `python\.venv\Scripts\python.exe python\converter.py`.
3. Development: `build\backend\converter\converter.exe` (after `npm run build:backend`).
4. Fallback: system Python (`py -3`, `python`, `python3`) with MarkItDown installed.

### Building the Windows installer

```powershell
npm run dist
```

This runs two steps:

1. `npm run build:backend` packages `converter.py` with PyInstaller (one-folder mode, for a fast
   start) into `build\backend\converter\` and checks that the frozen converter loads MarkItDown.
2. `electron-builder --win` builds the NSIS installer
   `dist\Doc2MD-Studio-Setup-<version>.exe`, with the converter copied to `resources\backend`.

### Building the Microsoft Store package

```powershell
npm run dist:store
```

This builds `dist\Doc2MD-Studio-<version>-Store.appx` for upload to Partner Center (the Store signs it).
See [STORE.md](STORE.md) for the full publishing guide and ready-to-paste listing text.

The installer runs per user (no admin rights needed), lets the user choose the install folder, and
creates desktop and Start Menu shortcuts. The target PC doesn't need Python or Node.js.

To test the packaged backend on its own: `node scripts/test-backend.js --exe`.
To try the unpacked app without building an installer: `npm run pack`, then run
`dist\win-unpacked\Doc2MD Studio.exe`.

The app version comes from `package.json` → `version`.

### Data locations

Settings and history are stored in `%APPDATA%\Doc2MD Studio\` (`settings.json`, `history.json`).
Clearing history never deletes converted files.

### Troubleshooting

| Problem | Fix |
|---|---|
| "Python was not found" banner (development) | Run `npm run setup:python`, or install Python 3.13 and `pip install "markitdown[all]"`. |
| pip installs MarkItDown 0.0.x | Your Python is too new for `onnxruntime`. Use Python 3.13. |
| A PDF converts to an empty file | It is a scanned (image-only) PDF. MarkItDown has no OCR without an LLM or Azure Document Intelligence. |
| "Permission denied" | Close the file in Word or Excel, or choose an output folder you can write to. |
| Browser or SmartScreen warns about the installer | The installer is unsigned. See [Security warnings during install](#security-warnings-during-install). |

## Credits & license

**Doc2MD Studio** is designed and developed by **Mayank Sunhare** and released under the [MIT License](LICENSE). See [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md) for bundled components.

The conversion engine is [Microsoft MarkItDown](https://github.com/microsoft/markitdown) (MIT License).
Doc2MD Studio is an independent project and is not affiliated with or endorsed by Microsoft.
