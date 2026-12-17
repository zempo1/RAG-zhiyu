import json
import unittest
from types import SimpleNamespace
from unittest import mock

import app as service
from starlette.testclient import TestClient


def event(kind, **fields):
    return SimpleNamespace(kind=kind, **fields)


class FakeDocument:
    def export_to_dict(self):
        return {
            "pages": {"1": {"page_no": 1, "size": {"width": 100, "height": 200}}},
            "body": {"children": []},
        }


class RecordingConverter:
    def __init__(self, error=None, progress_events=()):
        self.error = error
        self.progress_events = progress_events
        self.convert_kwargs = None

    def convert(self, path, **kwargs):
        self.convert_kwargs = kwargs
        callback = kwargs.get("progress_callback")
        if callback:
            for item in self.progress_events:
                callback(item)
        if self.error:
            raise self.error
        return SimpleNamespace(document=FakeDocument())


class ProgressStateTests(unittest.TestCase):
    def test_initial_snapshot_waits_for_docling(self):
        self.assertEqual(
            service._ProgressState().snapshot(),
            {"type": "progress", "stage": "waiting", "completedPages": 0, "totalPages": None},
        )

    def test_maps_docling_lifecycle_and_accumulates_pages(self):
        state = service._ProgressState()
        self.assertEqual(state.apply(event("document_started"))["stage"], "initializing")
        self.assertEqual(state.apply(event("phase_started", phase="initialize"))["stage"], "initializing")
        self.assertEqual(state.apply(event("phase_started", phase="build"))["stage"], "parsing")
        self.assertEqual(
            state.apply(
                event("page_completed", page_no=2, success=True, completed_pages=1, total_pages=3)
            ),
            {"type": "progress", "stage": "parsing", "completedPages": 1, "totalPages": 3},
        )
        self.assertEqual(
            state.apply(
                event("page_completed", page_no=1, success=True, completed_pages=2, total_pages=3)
            )["completedPages"],
            2,
        )
        self.assertEqual(state.apply(event("phase_started", phase="assemble"))["stage"], "assembling")
        self.assertEqual(state.apply(event("phase_started", phase="enrich"))["stage"], "enriching")
        self.assertEqual(
            state.apply(event("enrichment_progress", completed_items=1, total_items=2))["stage"],
            "enriching",
        )
        self.assertEqual(state.apply(event("document_completed", status="success"))["stage"], "finishing")

    def test_page_counts_never_regress_or_exceed_total(self):
        state = service._ProgressState()
        state.apply(event("page_completed", completed_pages=2, total_pages=3))
        self.assertEqual(
            state.apply(event("page_completed", completed_pages=1, total_pages=3))["completedPages"],
            2,
        )
        self.assertEqual(
            state.apply(event("page_completed", completed_pages=9, total_pages=3))["completedPages"],
            3,
        )
        self.assertEqual(
            state.apply(event("page_completed", completed_pages=-1, total_pages=3))["completedPages"],
            3,
        )
        self.assertEqual(
            state.apply(event("page_completed", completed_pages=4, total_pages=None))["totalPages"],
            3,
        )

    def test_ignores_unknown_events(self):
        state = service._ProgressState()
        self.assertIsNone(state.apply(event("something_else")))
        self.assertEqual(state.stage, "waiting")


class ParseStreamTests(unittest.TestCase):
    def post_stream(self, converter):
        with mock.patch.object(service, "_converter", return_value=converter):
            with TestClient(service.app) as client:
                response = client.post(
                    "/v1/parse/stream",
                    files={"file": ("sample.pdf", b"%PDF-1.4", "application/pdf")},
                )
        self.assertEqual(response.status_code, 200)
        self.assertIn("application/x-ndjson", response.headers["content-type"])
        return [json.loads(line) for line in response.text.splitlines() if line.strip()]

    def test_stream_emits_progress_before_final_result(self):
        converter = RecordingConverter(
            progress_events=[
                event("phase_started", phase="build"),
                event("page_completed", completed_pages=1, total_pages=2),
                event("document_completed", status="success"),
            ]
        )
        messages = self.post_stream(converter)
        self.assertEqual(
            [item["type"] for item in messages],
            ["progress", "progress", "progress", "progress", "progress", "result"],
        )
        self.assertEqual(messages[0]["stage"], "waiting")
        self.assertEqual(messages[1]["stage"], "initializing")
        self.assertIn(
            {"type": "progress", "stage": "parsing", "completedPages": 1, "totalPages": 2},
            messages,
        )
        self.assertIn(
            {"type": "progress", "stage": "finishing", "completedPages": 1, "totalPages": 2},
            messages,
        )
        self.assertIsNotNone(converter.convert_kwargs.get("progress_callback"))
        result = messages[-1]["result"]
        self.assertEqual(result["pages"], [{"page": 1, "width": 100.0, "height": 200.0}])
        self.assertEqual(result["document"], FakeDocument().export_to_dict())

    def test_stream_reports_conversion_failure_as_error_event(self):
        messages = self.post_stream(RecordingConverter(error=RuntimeError("boom")))
        self.assertEqual(messages[-1]["type"], "error")
        self.assertIn("boom", messages[-1]["detail"])
        self.assertNotIn("result", [item["type"] for item in messages])

    def test_legacy_parse_still_returns_json(self):
        converter = RecordingConverter()
        with mock.patch.object(service, "_converter", return_value=converter):
            with TestClient(service.app) as client:
                response = client.post(
                    "/v1/parse",
                    files={"file": ("sample.pdf", b"%PDF-1.4", "application/pdf")},
                )
        self.assertEqual(response.status_code, 200)
        payload = response.json()
        self.assertNotIn("type", payload)
        self.assertEqual(payload["document"], FakeDocument().export_to_dict())


if __name__ == "__main__":
    unittest.main()
