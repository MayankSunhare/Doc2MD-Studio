"""Doc2MD Studio online engine: MarkItDown running in the browser via Pyodide.

Loaded by worker.js. Everything runs locally in the visitor's browser; no file is uploaded.
"""
import io
import os
import sys
import types
import zipfile


# ---------------------------------------------------------------------------
# Stubs for native packages that are not available in WebAssembly
# ---------------------------------------------------------------------------

def _install_stubs():
    # Magika (content-based file type detection) needs onnxruntime, which has no
    # WebAssembly build. MarkItDown then relies on the file extension instead,
    # which is what we want here anyway.
    magika = types.ModuleType("magika")

    class _Result:
        status = "unavailable"
        prediction = None

    class Magika:
        def identify_stream(self, stream):
            return _Result()

        def identify_bytes(self, data):
            return _Result()

    magika.Magika = Magika
    sys.modules["magika"] = magika

    # pdfplumber imports pypdfium2 only for rendering page images, which
    # MarkItDown does not use. Provide an empty placeholder if it is missing.
    try:
        import pypdfium2  # noqa: F401
    except Exception:
        sys.modules["pypdfium2"] = types.ModuleType("pypdfium2")


_install_stubs()

from markitdown import MarkItDown, StreamInfo  # noqa: E402

_MD = MarkItDown()

SUPPORTED = {
    ".pdf": "PDF", ".docx": "Word", ".pptx": "PowerPoint", ".xlsx": "Excel", ".xls": "Excel 97-2003",
    ".csv": "CSV", ".json": "JSON", ".xml": "XML", ".html": "HTML", ".htm": "HTML",
    ".epub": "EPUB", ".ipynb": "Jupyter Notebook", ".msg": "Outlook message", ".zip": "ZIP archive",
    ".txt": "Text", ".md": "Markdown",
}

_ZIP_BASED = {".docx", ".pptx", ".xlsx", ".zip", ".epub"}
_OLE_BASED = {".xls", ".msg"}


class InvalidDocument(Exception):
    pass


def _validate(name, data):
    """Reject files whose content does not match their extension."""
    ext = os.path.splitext(name)[1].lower()
    label = ext.lstrip(".").upper()
    if len(data) == 0:
        raise InvalidDocument("The file is empty (0 bytes).")
    if ext == ".pdf":
        if not data.startswith(b"%PDF"):
            raise InvalidDocument("This is not a valid PDF file (missing PDF header).")
        if b"%%EOF" not in data[-2048:]:
            raise InvalidDocument("The PDF file is incomplete or corrupted (missing end-of-file marker).")
    elif ext in _ZIP_BASED:
        if not zipfile.is_zipfile(io.BytesIO(data)):
            raise InvalidDocument("This is not a valid %s file. It may be corrupted, or saved in an older format." % label)
    elif ext in _OLE_BASED:
        if not data.startswith(b"\xd0\xcf\x11\xe0\xa1\xb1\x1a\xe1"):
            raise InvalidDocument("This is not a valid %s file. It may be corrupted." % label)


def _friendly(exc):
    name = type(exc).__name__
    text = (str(exc) or name).strip()
    first = text.splitlines()[0][:300] if text else name
    if isinstance(exc, InvalidDocument):
        return text
    if "UnsupportedFormat" in name:
        return "This file type is not supported."
    if "FileConversion" in name:
        # MarkItDown lists each failed converter; show the underlying cause.
        lines = [l.strip() for l in text.splitlines() if "threw" in l]
        cause = lines[0] if lines else first
        low = cause.lower()
        if "password" in low or "encrypt" in low:
            return "The file is password-protected or encrypted."
        return "The file could not be read. It may be corrupted or password-protected. (%s)" % cause[:250]
    low = text.lower()
    if "password" in low or "encrypt" in low:
        return "The file is password-protected or encrypted."
    return "%s: %s" % (name, first)


def convert(name, data):
    """Convert one file. `data` is bytes (or a JS Uint8Array converted by Pyodide)."""
    if not isinstance(data, (bytes, bytearray)):
        data = bytes(data)
    ext = os.path.splitext(name)[1].lower()
    if ext not in SUPPORTED:
        return {"ok": False, "error": "Unsupported file type (%s)." % (ext or "no extension")}
    try:
        _validate(name, data)
        result = _MD.convert_stream(io.BytesIO(data), stream_info=StreamInfo(extension=ext, filename=name))
        text = result.text_content or ""
        warning = None
        if not text.strip():
            warning = "No text was found (for example a scanned PDF that contains only images)."
        return {"ok": True, "markdown": text, "warning": warning}
    except Exception as exc:  # report, never crash the worker
        return {"ok": False, "error": _friendly(exc)}


def info():
    from importlib.metadata import version
    return {"markitdown": version("markitdown"), "python": sys.version.split()[0], "formats": sorted(SUPPORTED)}
