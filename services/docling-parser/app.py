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
from typing import Any

from fastapi import FastAPI, File, Form, HTTPException, UploadFile

PARSER_VERSION = "docling-standard-v1"
DEFAULT_OCR_LANG = "ch"

app = FastAPI(title="AI-RAG Docling Parser")
_lock = threading.RLock()
_converters: dict[str, Any] = {}
_manifest_cache: str | None = None


def _docling_version() -> str:
    try:
        import docling  # type: ignore

        return str(getattr(docling, "__version__", "unknown"))
    except Exception:
        return "missing"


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
    if not file.filename or not file.filename.lower().endswith(".pdf"):
        raise HTTPException(status_code=400, detail="只支持 PDF 文件")
    data = await file.read()
    if not data:
        raise HTTPException(status_code=400, detail="PDF 文件为空")
    suffix = ".pdf"
    temporary = tempfile.NamedTemporaryFile(prefix="docling-parse-", suffix=suffix, delete=False)
    temporary.write(data)
    temporary.close()
    try:
        with _lock:
            converter = _converter(
                ocr, ocr_lang, table_structure, formula_enrichment, picture_description, ocr_mode
            )
            # Docling converter is shared across requests; serialize inference to
            # avoid model state races on CPU-only deployments.
            if page_start and page_end:
                result = converter.convert(temporary.name, page_range=(page_start, page_end))
            else:
                result = converter.convert(temporary.name)
        document = result.document.export_to_dict()
        return {
            "manifest": _manifest(),
            "parserVersion": PARSER_VERSION,
            "pages": _pages(document),
            "document": document,
        }
    except HTTPException:
        raise
    except Exception as exc:
        raise HTTPException(status_code=500, detail=f"Docling 解析失败: {exc}") from exc
    finally:
        try:
            os.unlink(temporary.name)
        except OSError:
            pass
