"""Docling local PDF parsing service for AI-RAG.

Only document parsing lives here. Retrieval, permissions, chunking and citation
grouping remain in NestJS.
"""
from __future__ import annotations

import hashlib
import json
import os
import tempfile
import threading
from queue import Queue
from typing import Any

from fastapi import FastAPI, File, Form, HTTPException, UploadFile
from starlette.concurrency import run_in_threadpool
from starlette.responses import StreamingResponse

PARSER_VERSION = "docling-standard-v1"
DEFAULT_OCR_LANG = "ch"

app = FastAPI(title="AI-RAG Docling Parser")
_lock = threading.RLock()
_converters: dict[str, Any] = {}
_manifest_cache: str | None = None


def _enum_value(value: Any) -> str | None:
    value = getattr(value, "value", value)
    return value if isinstance(value, str) else None


def _nonnegative_int(value: Any) -> int | None:
    return value if isinstance(value, int) and not isinstance(value, bool) and value >= 0 else None


class _ProgressState:
    """Turn per-call Docling events into a small, monotonic UI progress snapshot."""

    def __init__(self) -> None:
        self.stage = "waiting"
        self.completed_pages = 0
        self.total_pages: int | None = None

    def snapshot(self) -> dict[str, Any]:
        return {
            "type": "progress",
            "stage": self.stage,
            "completedPages": self.completed_pages,
            "totalPages": self.total_pages,
        }

    def apply(self, event: Any) -> dict[str, Any] | None:
        kind = _enum_value(getattr(event, "kind", None))
        if kind == "document_started":
            self.stage = "initializing"
        elif kind == "phase_started":
            phase = _enum_value(getattr(event, "phase", None))
            stage = {
                "initialize": "initializing",
                "build": "parsing",
                "assemble": "assembling",
                "enrich": "enriching",
            }.get(phase)
            if stage is None:
                return None
            self.stage = stage
        elif kind == "page_completed":
            total = _nonnegative_int(getattr(event, "total_pages", None))
            completed = _nonnegative_int(getattr(event, "completed_pages", None))
            if total:
                self.total_pages = total
            if completed is not None:
                upper = self.total_pages if self.total_pages is not None else completed
                self.completed_pages = max(self.completed_pages, min(completed, upper))
            if self.stage in ("waiting", "initializing"):
                self.stage = "parsing"
        elif kind == "enrichment_progress":
            self.stage = "enriching"
        elif kind == "document_completed":
            self.stage = "finishing"
        else:
            return None
        return self.snapshot()


def _docling_version() -> str:
    try:
        import docling  # type: ignore

        return str(getattr(docling, "__version__", "unknown"))
    except Exception:
        return "missing"


def _rss_mb() -> float:
    try:
        with open("/proc/self/status", encoding="utf-8") as handle:
            for line in handle:
                if line.startswith("VmRSS:"):
                    return int(line.split()[1]) / 1024
    except OSError:
        pass
    return 0.0


def _trim_memory() -> None:
    """Return freed Python/glibc heap pages to the OS after a parse finishes."""
    try:
        import ctypes
        import gc

        gc.collect()
        before = _rss_mb()
        ctypes.CDLL("libc.so.6").malloc_trim(0)
        after = _rss_mb()
        if before - after >= 1:
            print(f"[memory] rss {before:.0f}MB -> {after:.0f}MB", flush=True)
    except Exception:
        pass


def _manifest() -> str:
    global _manifest_cache
    if _manifest_cache is None:
        payload = {
            "parserVersion": PARSER_VERSION,
            "docling": _docling_version(),
            "ocr": "rapidocr",
            "lang": DEFAULT_OCR_LANG,
            "tableStructure": "tableformer",
        }
        _manifest_cache = hashlib.sha256(
            json.dumps(payload, sort_keys=True).encode("utf-8")
        ).hexdigest()
    return _manifest_cache


def _options_key(
    ocr: bool, ocr_lang: str, table_structure: bool, formula: bool, picture: bool, ocr_mode: str
) -> str:
    return json.dumps(
        {
            "ocr": ocr,
            "ocr_lang": ocr_lang,
            "table_structure": table_structure,
            "formula": formula,
            "picture": picture,
            "ocr_mode": ocr_mode,
        },
        sort_keys=True,
    )


def _converter(
    ocr: bool, ocr_lang: str, table_structure: bool, formula: bool, picture: bool, ocr_mode: str
):
    key = _options_key(ocr, ocr_lang, table_structure, formula, picture, ocr_mode)
    with _lock:
        if key in _converters:
            return _converters[key]
        try:
            from docling.datamodel.base_models import InputFormat
            from docling.datamodel.pipeline_options import OcrMode, PdfPipelineOptions, RapidOcrOptions
            from docling.document_converter import DocumentConverter, PdfFormatOption
        except Exception as exc:  # pragma: no cover - depends on runtime install
            raise RuntimeError(f"Docling 未安装或无法加载: {exc}") from exc
        options = PdfPipelineOptions()
        options.do_ocr = bool(ocr)
        options.do_table_structure = bool(table_structure)
        if ocr:
            mode = OcrMode.FULL_PAGE if ocr_mode == "full_page" else OcrMode.DEFAULT
            options.ocr_options = RapidOcrOptions(lang=[ocr_lang], mode=mode)
        if hasattr(options, "do_formula_enrichment"):
            options.do_formula_enrichment = bool(formula)
        if hasattr(options, "do_picture_description"):
            options.do_picture_description = bool(picture)
        converter = DocumentConverter(
            format_options={
                InputFormat.PDF: PdfFormatOption(pipeline_options=options),
            }
        )
        _converters[key] = converter
        return converter


def _pages(document: dict[str, Any]) -> list[dict[str, Any]]:
    raw = document.get("pages") or {}
    result: list[dict[str, Any]] = []
    items = raw.values() if isinstance(raw, dict) else raw
    for page in items:
        if not isinstance(page, dict):
            continue
        size = page.get("size") or {}
        result.append(
            {
                "page": int(page.get("page_no") or len(result) + 1),
                "width": float(size.get("width") or 0),
                "height": float(size.get("height") or 0),
            }
        )
    return sorted(result, key=lambda item: item["page"])


@app.get("/health")
def health() -> dict[str, Any]:
    return {
        "ready": True,
        "manifest": _manifest(),
        "parserVersion": PARSER_VERSION,
        "doclingVersion": _docling_version(),
    }


async def _read_pdf(file: UploadFile) -> bytes:
    if not file.filename or not file.filename.lower().endswith(".pdf"):
        raise HTTPException(status_code=400, detail="只支持 PDF 文件")
    data = await file.read()
    if not data:
        raise HTTPException(status_code=400, detail="PDF 文件为空")
    return data


def _parse_pdf_bytes(
    data: bytes,
    *,
    ocr: bool,
    ocr_lang: str,
    table_structure: bool,
    formula_enrichment: bool,
    picture_description: bool,
    ocr_mode: str,
    page_start: int | None = None,
    page_end: int | None = None,
    progress_callback: Any = None,
    on_locked: Any = None,
) -> dict[str, Any]:
    suffix = ".pdf"
    temporary = tempfile.NamedTemporaryFile(prefix="docling-parse-", suffix=suffix, delete=False)
    temporary.write(data)
    temporary.close()
    try:
        with _lock:
            if on_locked is not None:
                on_locked()
            converter = _converter(
                ocr, ocr_lang, table_structure, formula_enrichment, picture_description, ocr_mode
            )
            # Docling converter is shared across requests; serialize inference to
            # avoid model state races on CPU-only deployments.
            kwargs: dict[str, Any] = {}
            if page_start and page_end:
                kwargs["page_range"] = (page_start, page_end)
            if progress_callback is not None:
                kwargs["progress_callback"] = progress_callback
            result = converter.convert(temporary.name, **kwargs)
        document = result.document.export_to_dict()
        return {
            "manifest": _manifest(),
            "parserVersion": PARSER_VERSION,
            "pages": _pages(document),
            "document": document,
        }
    finally:
        try:
            os.unlink(temporary.name)
        except OSError:
            pass


@app.post("/v1/parse")
async def parse_pdf(
    file: UploadFile = File(...),
    ocr: bool = Form(True),
    ocr_lang: str = Form(DEFAULT_OCR_LANG),
    table_structure: bool = Form(True),
    formula_enrichment: bool = Form(False),
    picture_description: bool = Form(False),
    ocr_mode: str = Form("full_page"),
    page_start: int | None = Form(None),
    page_end: int | None = Form(None),
) -> dict[str, Any]:
    data = await _read_pdf(file)
    try:
        result = await run_in_threadpool(
            lambda: _parse_pdf_bytes(
                data,
                ocr=ocr,
                ocr_lang=ocr_lang,
                table_structure=table_structure,
                formula_enrichment=formula_enrichment,
                picture_description=picture_description,
                ocr_mode=ocr_mode,
                page_start=page_start,
                page_end=page_end,
            )
        )
        return result
    except HTTPException:
        raise
    except Exception as exc:
        raise HTTPException(status_code=500, detail=f"Docling 解析失败: {exc}") from exc
    finally:
        _trim_memory()


@app.post("/v1/parse/stream")
async def parse_pdf_stream(
    file: UploadFile = File(...),
    ocr: bool = Form(True),
    ocr_lang: str = Form(DEFAULT_OCR_LANG),
    table_structure: bool = Form(True),
    formula_enrichment: bool = Form(False),
    picture_description: bool = Form(False),
    ocr_mode: str = Form("full_page"),
    page_start: int | None = Form(None),
    page_end: int | None = Form(None),
) -> StreamingResponse:
    data = await _read_pdf(file)
    events: Queue[dict[str, Any] | None] = Queue()

    def work() -> None:
        state = _ProgressState()
        events.put(state.snapshot())

        def on_locked() -> None:
            state.stage = "initializing"
            events.put(state.snapshot())

        def on_event(event: Any) -> None:
            snapshot = state.apply(event)
            if snapshot is not None:
                events.put(snapshot)

        try:
            result = _parse_pdf_bytes(
                data,
                ocr=ocr,
                ocr_lang=ocr_lang,
                table_structure=table_structure,
                formula_enrichment=formula_enrichment,
                picture_description=picture_description,
                ocr_mode=ocr_mode,
                page_start=page_start,
                page_end=page_end,
                progress_callback=on_event,
                on_locked=on_locked,
            )
            events.put({"type": "result", "result": result})
        except HTTPException as exc:
            events.put({"type": "error", "status": exc.status_code, "detail": str(exc.detail)})
        except Exception as exc:
            events.put({"type": "error", "status": 500, "detail": f"Docling 解析失败: {exc}"})
        finally:
            events.put(None)

    def lines():
        threading.Thread(target=work, name="docling-parse-stream", daemon=True).start()
        try:
            while True:
                item = events.get()
                if item is None:
                    break
                yield json.dumps(item, ensure_ascii=False, separators=(",", ":")) + "\n"
        finally:
            _trim_memory()

    return StreamingResponse(
        lines(),
        media_type="application/x-ndjson",
        headers={"Cache-Control": "no-cache", "X-Accel-Buffering": "no"},
    )
