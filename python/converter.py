#!/usr/bin/env python
"""
Doc2MD Studio — conversion backend (powered by Microsoft MarkItDown).
Author: Mayank Sunhare

Two modes:

1. Worker mode (used by the Electron app):
       converter.py --worker
   Reads JSON requests (one per line) from stdin and writes JSON responses
   (one per line) to stdout. Anything libraries print is redirected to stderr
   so stdout stays a clean protocol channel.

   Requests:
       {"cmd": "check"}
       {"cmd": "convert", "id": "<job id>", "input": "<path>", "output": "<path>",
        "overwrite": true|false}
       {"cmd": "quit"}

   Responses:
       {"type": "ready", ...capabilities...}            (sent once on start)
       {"type": "check", ...capabilities...}
       {"type": "result", "id": ..., "status": "completed"|"failed",
        "output": ..., "error": ..., "errorCode": ..., "chars": n, "ms": n}

2. CLI mode (handy for testing):
       converter.py --input file.pdf --output file.md [--overwrite]
       converter.py --check
"""

import argparse
import importlib
import json
import os
import sys
import time
import traceback
import zipfile

# Keep the real stdout for protocol messages; send stray prints to stderr.
_PROTOCOL_OUT = sys.stdout
sys.stdout = sys.stderr

try:
    _PROTOCOL_OUT.reconfigure(encoding="utf-8")  # type: ignore[attr-defined]
    sys.stdin.reconfigure(encoding="utf-8")  # type: ignore[attr-defined]
    sys.stderr.reconfigure(encoding="utf-8", errors="replace")  # type: ignore[attr-defined]
except Exception:
    pass


def emit(obj):
    _PROTOCOL_OUT.write(json.dumps(obj, ensure_ascii=False) + "\n")
    _PROTOCOL_OUT.flush()


# --------------------------------------------------------------------------
# Capability detection
# --------------------------------------------------------------------------

# extension -> (label, python modules that must import for it to work, note)
FORMAT_TABLE = [
    (".pdf", "PDF", ["pdfminer"], None),
    (".docx", "Word", ["mammoth"], None),
    (".pptx", "PowerPoint", ["pptx"], None),
    (".xlsx", "Excel", ["pandas", "openpyxl"], None),
    (".xls", "Excel 97-2003", ["pandas", "xlrd"], None),
    (".csv", "CSV", [], None),
    (".json", "JSON", [], None),
    (".xml", "XML", [], None),
    (".html", "HTML", ["bs4"], None),
    (".htm", "HTML", ["bs4"], None),
    (".jpg", "Image", [], "Metadata only (EXIF). Text recognition needs an LLM client."),
    (".jpeg", "Image", [], "Metadata only (EXIF). Text recognition needs an LLM client."),
    (".png", "Image", [], "Metadata only (EXIF). Text recognition needs an LLM client."),
    (".wav", "Audio", ["speech_recognition"], "Transcription uses an online speech service."),
    (".mp3", "Audio", ["speech_recognition", "pydub"], "Transcription needs ffmpeg and an online speech service."),
    (".m4a", "Audio", ["speech_recognition", "pydub"], "Transcription needs ffmpeg and an online speech service."),
    (".zip", "ZIP archive", [], "Converts each supported file inside the archive."),
    (".epub", "EPUB", ["bs4"], None),
    (".ipynb", "Jupyter Notebook", [], None),
    (".msg", "Outlook message", ["olefile"], None),
    (".txt", "Text", [], None),
]


def _module_ok(name):
    try:
        importlib.import_module(name)
        return True
    except Exception:
        return False


def capabilities():
    info = {"ok": False, "python": sys.version.split()[0], "frozen": bool(getattr(sys, "frozen", False))}
    try:
        import markitdown  # noqa: F401
        from markitdown import MarkItDown  # noqa: F401
    except Exception as exc:  # MarkItDown missing or broken
        info["error"] = "MarkItDown is not installed or failed to load: %s" % exc
        info["errorCode"] = "MARKITDOWN_MISSING"
        info["formats"] = []
        return info

    version = None
    try:
        from importlib.metadata import version as _v
        version = _v("markitdown")
    except Exception:
        version = getattr(sys.modules.get("markitdown"), "__version__", None)

    module_cache = {}
    formats = []
    for ext, label, mods, note in FORMAT_TABLE:
        missing = []
        for m in mods:
            if m not in module_cache:
                module_cache[m] = _module_ok(m)
            if not module_cache[m]:
                missing.append(m)
        formats.append({
            "ext": ext,
            "label": label,
            "available": not missing,
            "missing": missing,
            "note": note,
        })

    info.update({"ok": True, "markitdown": version or "unknown", "formats": formats})
    return info


# --------------------------------------------------------------------------
# Conversion
# --------------------------------------------------------------------------

_MD = None


def get_markitdown():
    global _MD
    if _MD is None:
        from markitdown import MarkItDown
        _MD = MarkItDown()
    return _MD


def classify_error(exc):
    """Map an exception to a short code and a user-friendly message."""
    name = type(exc).__name__
    text = str(exc) or name
    if isinstance(exc, InvalidDocument):
        return "INVALID", text
    if isinstance(exc, FileNotFoundError):
        return "NOT_FOUND", "The file could not be found: %s" % text
    if isinstance(exc, PermissionError):
        return "PERMISSION", "Permission denied. Close the file if it is open in another program, or check folder permissions. (%s)" % text
    if isinstance(exc, IsADirectoryError):
        return "INVALID", "Expected a file but got a folder."
    if isinstance(exc, MemoryError):
        return "MEMORY", "Not enough memory to convert this file."
    if "UnsupportedFormat" in name:
        return "UNSUPPORTED", "This file type is not supported by MarkItDown."
    if "MissingDependency" in name:
        return "MISSING_DEPENDENCY", "A component needed for this file type is missing: %s" % text
    if "FileConversion" in name:
        return "CORRUPTED", "The file could not be read. It may be corrupted, password-protected, or not a valid document. (%s)" % text.splitlines()[0][:300]
    lowered = text.lower()
    if any(k in lowered for k in ("password", "encrypted")):
        return "PROTECTED", "The file is password-protected or encrypted."
    if any(k in lowered for k in ("not a zip file", "bad zip", "eof", "corrupt", "invalid", "no /root", "syntax error")):
        return "CORRUPTED", "The file appears to be corrupted or is not a valid document. (%s)" % text.splitlines()[0][:300]
    return "FAILED", "%s: %s" % (name, text.splitlines()[0][:300] if text else name)


class InvalidDocument(Exception):
    """The file's content does not match its extension (corrupted or mislabelled)."""


_ZIP_BASED = {".docx", ".pptx", ".xlsx", ".zip", ".epub"}
_OLE_BASED = {".xls", ".msg"}


def validate_signature(path):
    """Check binary formats by their magic bytes. MarkItDown otherwise falls back to
    plain-text conversion for a damaged file and silently produces garbage."""
    ext = os.path.splitext(path)[1].lower()
    size = os.path.getsize(path)
    with open(path, "rb") as fh:
        head = fh.read(8)
        if ext == ".pdf":
            fh.seek(max(0, size - 2048))
            tail = fh.read()
    label = ext.lstrip(".").upper()
    if ext == ".pdf":
        if not head.startswith(b"%PDF"):
            raise InvalidDocument("This is not a valid PDF file (missing PDF header).")
        if b"%%EOF" not in tail:
            raise InvalidDocument("The PDF file is incomplete or corrupted (missing end-of-file marker).")
    elif ext in _ZIP_BASED:
        if not zipfile.is_zipfile(path):
            raise InvalidDocument("This is not a valid %s file. It may be corrupted, or saved in an older format." % label)
    elif ext in _OLE_BASED:
        if not head.startswith(b"\xd0\xcf\x11\xe0\xa1\xb1\x1a\xe1"):
            raise InvalidDocument("This is not a valid %s file. It may be corrupted." % label)
    elif ext in (".jpg", ".jpeg"):
        if not head.startswith(b"\xff\xd8"):
            raise InvalidDocument("This is not a valid JPEG image.")
    elif ext == ".png":
        if not head.startswith(b"\x89PNG"):
            raise InvalidDocument("This is not a valid PNG image.")


def convert_file(input_path, output_path, overwrite=False):
    started = time.time()
    if not input_path or not os.path.isfile(input_path):
        raise FileNotFoundError(input_path)
    if os.path.getsize(input_path) == 0:
        raise InvalidDocument("The file is empty (0 bytes).")
    validate_signature(input_path)
    if os.path.exists(output_path) and not overwrite:
        raise FileExistsError("Output file already exists: %s" % output_path)

    result = get_markitdown().convert(input_path)
    text = result.text_content if result is not None else ""
    if text is None:
        text = ""

    out_dir = os.path.dirname(os.path.abspath(output_path))
    os.makedirs(out_dir, exist_ok=True)

    # Write to a temp file first so a failure never leaves a half-written .md
    tmp_path = output_path + ".part"
    with open(tmp_path, "w", encoding="utf-8", newline="\n") as fh:
        fh.write(text)
    os.replace(tmp_path, output_path)

    return {
        "chars": len(text),
        "empty": len(text.strip()) == 0,
        "ms": int((time.time() - started) * 1000),
    }


def handle_convert(req):
    job_id = req.get("id")
    inp = req.get("input")
    out = req.get("output")
    try:
        info = convert_file(inp, out, bool(req.get("overwrite")))
        emit({"type": "result", "id": job_id, "status": "completed", "output": out, **info})
    except FileExistsError as exc:
        emit({"type": "result", "id": job_id, "status": "failed", "output": out,
              "errorCode": "EXISTS", "error": str(exc)})
    except Exception as exc:
        code, message = classify_error(exc)
        # clean up a partial temp file if it exists
        try:
            if out and os.path.exists(out + ".part"):
                os.remove(out + ".part")
        except Exception:
            pass
        sys.stderr.write(traceback.format_exc())
        emit({"type": "result", "id": job_id, "status": "failed", "output": out,
              "errorCode": code, "error": message})


def worker_loop():
    emit({"type": "ready", **capabilities()})
    for raw in sys.stdin:
        raw = raw.strip()
        if not raw:
            continue
        try:
            req = json.loads(raw)
        except json.JSONDecodeError as exc:
            emit({"type": "error", "error": "Bad request: %s" % exc})
            continue
        cmd = req.get("cmd")
        if cmd == "convert":
            handle_convert(req)
        elif cmd == "check":
            emit({"type": "check", **capabilities()})
        elif cmd == "quit":
            break
        else:
            emit({"type": "error", "error": "Unknown command: %r" % cmd})


def main():
    parser = argparse.ArgumentParser(description="Convert documents to Markdown with MarkItDown.")
    parser.add_argument("--worker", action="store_true", help="Run as a JSON-lines worker for the desktop app.")
    parser.add_argument("--check", action="store_true", help="Print capabilities as JSON and exit.")
    parser.add_argument("--input", "-i", help="Input file path.")
    parser.add_argument("--output", "-o", help="Output .md path (default: next to input).")
    parser.add_argument("--overwrite", action="store_true", help="Overwrite an existing output file.")
    args = parser.parse_args()

    if args.worker:
        worker_loop()
        return 0
    if args.check:
        emit(capabilities())
        return 0
    if args.input:
        out = args.output or os.path.splitext(args.input)[0] + ".md"
        handle_convert({"id": "cli", "input": args.input, "output": out, "overwrite": args.overwrite})
        return 0
    parser.print_help(sys.stderr)
    return 2


if __name__ == "__main__":
    sys.exit(main())
