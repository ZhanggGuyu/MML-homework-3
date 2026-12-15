import hashlib
import json
import tempfile
import unittest
from datetime import datetime
from pathlib import Path
from unittest.mock import patch

import httpx
from fastapi.testclient import TestClient

from backend.adapter import ADAPTERS, CninfoAnnouncementAdapter, EastmoneyAnnouncementAdapter, RawIntelItem
from backend.cleaner import BEIJING, clean_text, make_hash, normalize_published_at, normalize_stock_code
from backend.db import connection, hot_score, initialize, insert_items
from backend.main import create_app


class CleaningTests(unittest.TestCase):
    def test_strips_markup_and_noise_without_losing_main_text(self):
        raw = """<p>第一　　段<em>重点</em>（文章来源：东方财富）</p>
        <script>alert(1)</script><p>第二\t段</p>
        <div>免责声明：仅供参考。</div>
        <div>点击查看原文：原站地址</div>"""
        self.assertEqual(clean_text(raw), "第一 段重点\n\n第二 段")

    def test_normalizes_codes_and_beijing_time(self):
        self.assertEqual(normalize_stock_code(" sh600519 "), "600519")
        self.assertEqual(normalize_stock_code("600519.SH"), "600519")
        with self.assertRaises(ValueError):
            normalize_stock_code("600519.BAD")
        self.assertEqual(normalize_published_at("2026-12-08T02:01:59Z"), "2026-12-08 10:01")
        self.assertEqual(normalize_published_at("2026年1月8日 09:05:59"), "2026-01-08 09:05")
        self.assertEqual(normalize_published_at(1795795200000), "2026-11-28 00:00")

    def test_hash_and_recency(self):
        expected = hashlib.sha256("600519|分红公告|2026-12-08".encode()).hexdigest()
        self.assertEqual(make_hash("600519", "分红公告", "2026-12-08 09:05"), expected)
        now = datetime(2026, 12, 8, 12, tzinfo=BEIJING)
        self.assertEqual(hot_score("分红公告", "2026-12-08 12:00", now), 8)
        self.assertEqual(hot_score("分红公告", "2026-12-01 12:00", now), 5)

    def test_removes_pdf_page_numbers_before_disclosure_headers(self):
        raw = "1 / 12\n证券代码：600519\n股数\n1\n合计"
        self.assertEqual(clean_text(raw), "证券代码：600519\n股数\n1\n合计")


class IntelTests(unittest.TestCase):
    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.path = Path(folder.name) / "intel.sqlite3"
        self.first = RawIntelItem(
            "SH600519", "东方财富公告", "重大分红公告", "<p>公司正文</p>（文章来源：原站）",
            "https://data.eastmoney.com/", "2026-12-07 09:00",
        )
        self.second = RawIntelItem(
            "600519.SH", "巨潮资讯", "公司会议通知", "<p>会议正文</p>",
            "https://www.cninfo.com.cn/", "2026-12-08 10:00",
        )

    def test_db_retains_raw_and_clean_and_ignores_cross_source_duplicate(self):
        initialize(self.path)
        self.assertEqual(insert_items(self.path, [self.first])["inserted"], 1)
        duplicate = RawIntelItem(
            "600519.SH", "巨潮资讯", self.first.title, "不同正文", self.second.url, "2026-12-07 15:00",
        )
        self.assertEqual(insert_items(self.path, [duplicate]), {"fetched": 1, "inserted": 0, "skipped": 1})
        with connection(self.path) as db:
            stored = db.execute("SELECT stock_code, raw_content, clean_content FROM stock_intel").fetchone()
        self.assertEqual(tuple(stored), ("600519", self.first.raw_content, "公司正文"))

    def test_cninfo_keeps_original_link_and_published_time(self):
        events = []
        listing = {"hasMore": False, "announcements": [{
            "secCode": "600519", "announcementTitle": "董事会决议公告",
            "adjunctUrl": "finalpage/2026-11-28/1225692814.PDF",
            "announcementTime": 1795795200000,
        }]}
        with (
            patch("backend.adapter.request", side_effect=[
                httpx.Response(200, json=[{"code": "600519", "orgId": "gssh0600519", "type": "shj"}]),
                httpx.Response(200, json=listing),
            ]),
            patch("backend.adapter.read_pdf", return_value="公告正文"),
        ):
            item, = CninfoAnnouncementAdapter().fetch("SH600519", 1, progress=events.append)
        self.assertEqual(item.raw_content, "公告正文")
        self.assertEqual(item.url, "https://static.cninfo.com.cn/finalpage/2026-11-28/1225692814.PDF")
        self.assertEqual(normalize_published_at(item.published_at), "2026-11-28 00:00")
        self.assertEqual([event["stage"] for event in events], ["resolving", "listing", "reading", "reading"])
        self.assertEqual((events[-1]["checked"], events[-1]["fetched"]), (1, 1))

    def test_eastmoney_joins_the_original_text_pages(self):
        pages = [httpx.Response(200, json={"success": 1, "data": {
            "notice_content": f"<p>第 {page} 页</p>", "total_page": 2,
        }}) for page in (1, 2)]
        row = {"art_code": "AN202611271832113732", "title_ch": "董事会决议公告", "notice_date": "2026-11-28"}
        with patch("backend.adapter.request", side_effect=pages) as request:
            item = EastmoneyAnnouncementAdapter()._fetch_notice(None, "600519", row)
        self.assertEqual(item.raw_content, "<p>第 1 页</p>\n<p>第 2 页</p>")
        self.assertEqual(item.url, "https://data.eastmoney.com/notices/detail/600519/AN202611271832113732.html")
        self.assertEqual([call.kwargs["params"]["page_index"] for call in request.call_args_list], [1, 2])

    def test_fetch_list_filters_sort_and_cors(self):
        with (
            patch.object(ADAPTERS["eastmoney"], "fetch", return_value=[self.first]),
            patch.object(ADAPTERS["cninfo"], "fetch", return_value=[self.second]),
            TestClient(create_app(self.path)) as client,
        ):
            first = client.post("/api/intel/fetch", json={"query": "600519.SH"})
            self.assertEqual(first.status_code, 200)
            self.assertEqual(first.json()["inserted"], 2)
            followup = client.post("/api/intel/fetch", json={"query": "SH600519"})
            self.assertEqual(followup.json()["inserted"], 0)
            result = client.get("/api/intel", params={"query": "600519", "sort": "time", "limit": 1}).json()
            self.assertEqual((result["total"], result["items"][0]["title"]), (2, self.second.title))
            filtered = client.get("/api/intel", params={"query": "600519", "source": "cninfo"}).json()
            self.assertEqual((filtered["total"], filtered["items"][0]["source"]), (1, "巨潮资讯"))
            hot = client.get("/api/intel", params={"query": "600519", "sort": "hot"}).json()
            self.assertEqual(hot["items"][0]["title"], self.first.title)
            self.assertEqual(client.get("/api/intel", params={"query": "bad"}).status_code, 422)
            preflight = client.options("/api/intel/fetch", headers={
                "Origin": "https://example.com", "Access-Control-Request-Method": "POST",
                "Access-Control-Request-Headers": "Content-Type",
            })
            self.assertEqual(preflight.headers["access-control-allow-origin"], "*")
            self.assertEqual(client.get("/intel").status_code, 200)

    def test_partial_unavailability_preserves_second_source(self):
        with (
            patch.object(ADAPTERS["eastmoney"], "fetch", side_effect=ValueError("invalid upstream payload")),
            patch.object(ADAPTERS["cninfo"], "fetch", return_value=[self.second]),
            TestClient(create_app(self.path)) as client,
        ):
            partial = client.post("/api/intel/fetch", json={"query": "600519"})
            self.assertEqual(partial.status_code, 200)
            self.assertEqual(partial.json()["inserted"], 1)
            self.assertIn("eastmoney", partial.json()["errors"])
            failed = client.post("/api/intel/fetch", json={"query": "600519", "source": "eastmoney"})
            self.assertEqual(failed.status_code, 502)

    def test_stream_reports_source_stages_and_persisted_result(self):
        def collect(_query, _limit, *, progress):
            progress({"stage": "reading", "page": 1, "checked": 1, "candidates": 1, "fetched": 1})
            return [self.first]

        headers = {"Accept": "application/x-ndjson"}
        with (
            patch.object(ADAPTERS["eastmoney"], "fetch", side_effect=collect),
            patch.object(ADAPTERS["cninfo"], "fetch", side_effect=httpx.ConnectError("unavailable")),
            TestClient(create_app(self.path)) as client,
        ):
            request = client.post("/api/intel/fetch", json={"query": "600519.SH"}, headers=headers)
            self.assertEqual(request.status_code, 200)
            self.assertIn("application/x-ndjson", request.headers["content-type"])
            events = [json.loads(line) for line in request.iter_lines()]
            self.assertEqual(events[0], {"type": "start", "sources": ["eastmoney", "cninfo"], "limit": 15})
            self.assertEqual([event["stage"] for event in events if event.get("source") == "eastmoney"],
                             ["connecting", "reading", "downloaded", "writing", "done"])
            self.assertIn({"type": "source", "source": "cninfo", "stage": "failed"}, events)
            self.assertEqual(events[-1]["type"], "complete")
            self.assertEqual(events[-1]["result"]["inserted"], 1)
            self.assertEqual(client.get("/api/intel", params={"query": "600519"}).json()["total"], 1)

            failed = client.post("/api/intel/fetch", json={"query": "600519", "source": "cninfo"}, headers=headers)
            self.assertEqual(json.loads(failed.text.splitlines()[-1])["type"], "error")
            self.assertEqual(client.post("/api/intel/fetch", json={"query": "bad"}, headers=headers).status_code, 422)


if __name__ == "__main__":
    unittest.main()
