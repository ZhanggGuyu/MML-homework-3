"""Collect public A-share disclosures and extract their original text."""

import argparse
import json
import logging
import re
import sys
from abc import ABC, abstractmethod
from collections.abc import Callable
from concurrent.futures import ThreadPoolExecutor, as_completed
from dataclasses import asdict, dataclass
from functools import partial
from io import BytesIO
from itertools import islice
from pathlib import Path
from urllib.parse import urlsplit

import httpx
from pypdf import PdfReader
from pypdf.errors import PyPdfError

if __package__:
    from .cleaner import normalize_stock_code
else:
    from cleaner import normalize_stock_code


DEFAULT_LIMIT = 15
SAMPLE_PATH = Path(__file__).resolve().parents[1] / "sample_raw.json"
LOGGER = logging.getLogger(__name__)
USER_AGENT = (
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) "
    "AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36"
)
NETWORK_ERRORS = (httpx.ConnectError, httpx.TimeoutException, httpx.RemoteProtocolError)
Progress = Callable[[dict], None]


def request(client: httpx.Client, method: str, url: str, **kwargs) -> httpx.Response:
    try:
        response = client.request(method, url, **kwargs)
    except NETWORK_ERRORS:
        response = client.request(method, url, **kwargs)
    response.raise_for_status()
    return response


def read_pdf(client: httpx.Client, url: str) -> str:
    response = request(client, "GET", url)
    if response.status_code != 200 or not response.content.startswith(b"%PDF-"):
        raise ValueError("公告原文未返回完整 PDF。")
    document = PdfReader(BytesIO(response.content))
    content = "\n".join(page.extract_text() for page in document.pages)
    if not content.strip():
        raise ValueError("公告原文没有可提取文本。")
    return content


def save_sample(body: bytes) -> None:
    try:
        with SAMPLE_PATH.open("xb") as sample:
            sample.write(body)
    except FileExistsError:
        pass


@dataclass(frozen=True, slots=True)
class RawIntelItem:
    stock_code: str
    source: str
    title: str
    raw_content: str
    url: str
    published_at: str


def fetch_page(
    pool: ThreadPoolExecutor, rows: list[dict], read_notice: Callable[[dict], RawIntelItem | None],
    items: list[RawIntelItem], limit: int, workers: int, page: int,
    progress: Progress | None,
) -> None:
    pending = iter(rows)
    checked = 0
    fetched = len(items)

    def report() -> None:
        if progress:
            progress({"stage": "reading", "page": page, "checked": checked,
                      "candidates": len(rows), "fetched": fetched})

    report()
    while batch := list(islice(pending, min(workers, limit - len(items)))):
        futures = {pool.submit(read_notice, row): index for index, row in enumerate(batch)}
        results = [None] * len(batch)
        for future in as_completed(futures):
            item = future.result()
            results[futures[future]] = item
            checked += 1
            if item is not None:
                fetched += 1
            report()
        items.extend(item for item in results if item is not None)


class BaseStockAdapter(ABC):
    key: str
    source: str

    @abstractmethod
    def fetch(self, query: str, limit: int = DEFAULT_LIMIT, *, progress: Progress | None = None) -> list[RawIntelItem]:
        """Return up to limit items with raw source text."""


class EastmoneyAnnouncementAdapter(BaseStockAdapter):
    key = "eastmoney"
    source = "东方财富公告"
    list_url = "https://np-anotice-stock.eastmoney.com/api/security/ann"
    detail_urls = (
        "https://np-cnotice-pc.eastmoney.com/api/content/ann/rich",
        "https://np-cnotice-stock.eastmoney.com/api/content/ann",
    )
    attachment_base = "https://pdf.dfcfw.com/pdf"
    workers = 3

    def fetch(self, query: str, limit: int = DEFAULT_LIMIT, *, progress: Progress | None = None) -> list[RawIntelItem]:
        stock_code = normalize_stock_code(query)
        if limit < 1:
            raise ValueError("抓取数量必须至少为 1。")

        headers = {
            "User-Agent": USER_AGENT,
            "Referer": f"https://data.eastmoney.com/notices/stock/{stock_code}.html",
            "Accept": "application/json",
        }
        items: list[RawIntelItem] = []
        seen: set[str] = set()
        page_index = 1
        page_size = min(limit, 20)

        with (
            httpx.Client(headers=headers, timeout=10) as client,
            ThreadPoolExecutor(max_workers=self.workers) as pool,
        ):
            fetch_notice = partial(self._fetch_notice, client, stock_code)
            while len(items) < limit and page_index <= 3:
                if progress:
                    progress({"stage": "listing", "page": page_index, "fetched": len(items)})
                response = request(client, "GET", self.list_url, params={
                    "sr": -1,
                    "page_size": page_size,
                    "page_index": page_index,
                    "ann_type": "A",
                    "client_source": "web",
                    "stock_list": stock_code,
                    "f_node": 0,
                    "s_node": 0,
                })
                listing = self._get_data(response)
                rows = listing.get("list")
                if not isinstance(rows, list):
                    raise ValueError("东方财富返回的公告列表格式异常。")
                if page_index == 1:
                    save_sample(response.content)
                if not rows:
                    break

                pending = []
                for row in rows:
                    if not isinstance(row, dict):
                        continue
                    code = row.get("art_code")
                    if isinstance(code, str) and re.fullmatch(r"AN[0-9]+", code) and code not in seen:
                        seen.add(code)
                        pending.append(row)
                if not pending:
                    break

                fetch_page(pool, pending, fetch_notice, items, limit, self.workers, page_index, progress)

                if page_index == 1 and not items:
                    raise ValueError("东方财富公告列表已取得，但正文暂不可用。")
                total = listing.get("total_hits")
                reached_end = isinstance(total, int) and page_index * page_size >= total
                if len(rows) < page_size or reached_end:
                    break
                page_index += 1

        return items

    @staticmethod
    def _get_data(response: httpx.Response) -> dict:
        payload = response.json()
        data = payload.get("data") if isinstance(payload, dict) else None
        if not isinstance(data, dict) or payload.get("success") != 1:
            raise ValueError("东方财富没有返回有效的公告数据。")
        return data

    def _fetch_notice(self, client: httpx.Client, stock_code: str, row: dict) -> RawIntelItem | None:
        code = row["art_code"]
        try:
            title = row.get("title_ch") or row.get("title")
            published_at = row.get("display_time") or row.get("notice_date")
            if not all(isinstance(value, str) and value.strip() for value in (title, published_at)):
                raise ValueError("缺少标题或发布时间。")

            original_url = f"https://data.eastmoney.com/notices/detail/{stock_code}/{code}.html"
            content = self._read_notice(client, code)
            return RawIntelItem(stock_code, self.source, title, content, original_url, published_at)
        except (httpx.HTTPError, PyPdfError, ValueError) as error:
            LOGGER.warning("跳过公告 %s（%s）", code, error)
            return None

    def _read_notice(self, client: httpx.Client, code: str) -> str:
        for endpoint in self.detail_urls:
            try:
                return self._read_detail(client, endpoint, code)
            except (httpx.HTTPError, ValueError):
                continue
        return read_pdf(client, f"{self.attachment_base}/H2_{code}_1.pdf")

    def _read_detail(self, client: httpx.Client, endpoint: str, code: str) -> str:
        def detail(page: int) -> dict:
            response = request(client, "GET", endpoint, params={
                "art_code": code, "client_source": "web", "page_index": page,
            })
            return self._get_data(response)

        first = detail(1)
        body = first.get("notice_content")
        total_pages = first.get("total_page") or first.get("page_size_ch") or first.get("page_size") or 1
        if isinstance(total_pages, str) and total_pages.isdecimal():
            total_pages = int(total_pages)
        if isinstance(body, str) and body.strip() and isinstance(total_pages, int) and 1 <= total_pages <= 10:
            pages = [body]
            for index in range(2, total_pages + 1):
                part = detail(index).get("notice_content")
                if not isinstance(part, str) or not part.strip():
                    raise ValueError("东方财富返回的公告正文缺页。")
                pages.append(part)
            return "\n".join(pages)

        for key in ("attach_url", "attach_url_web"):
            url = first.get(key)
            if isinstance(url, str):
                parsed = urlsplit(url)
                if parsed.scheme == "https" and parsed.hostname == "pdf.dfcfw.com":
                    return read_pdf(client, url)
        raise ValueError("东方财富公告详情没有可提取的正文。")


class CninfoAnnouncementAdapter(BaseStockAdapter):
    key = "cninfo"
    source = "巨潮资讯"
    base_url = "https://www.cninfo.com.cn"

    def fetch(self, query: str, limit: int = DEFAULT_LIMIT, *, progress: Progress | None = None) -> list[RawIntelItem]:
        stock_code = normalize_stock_code(query)
        if limit < 1:
            raise ValueError("抓取数量必须至少为 1。")

        with httpx.Client(headers={
            "User-Agent": USER_AGENT,
            "Referer": self.base_url + "/new/disclosure",
            "Accept": "application/json, */*",
        }, timeout=10) as client:
            if progress:
                progress({"stage": "resolving"})
            matches = request(client, "POST", self.base_url + "/new/information/topSearch/query",
                              data={"keyWord": stock_code, "maxSecNum": 10, "maxListNum": 0}).json()
            if not isinstance(matches, list):
                raise ValueError("巨潮资讯返回的证券列表格式异常。")
            stock = next((item for item in matches if isinstance(item, dict) and item.get("code") == stock_code), None)
            if stock is None:
                return []
            org_id = stock.get("orgId")
            if not isinstance(org_id, str) or not re.fullmatch(r"[A-Za-z0-9]+", org_id):
                raise ValueError("巨潮资讯返回的机构代码无效。")

            items = []
            workers = 3
            with ThreadPoolExecutor(max_workers=workers) as pool:
                for page in range(1, 4):
                    if progress:
                        progress({"stage": "listing", "page": page, "fetched": len(items)})
                    response = request(client, "POST", self.base_url + "/new/hisAnnouncement/query", data={
                        "stock": f"{stock_code},{org_id}",
                        "pageNum": page,
                        "pageSize": min(limit, 20),
                        "column": "sse" if stock.get("type") == "shj" else "szse",
                        "tabName": "fulltext",
                        "isHLtitle": "false",
                    })
                    listing = response.json()
                    if not isinstance(listing, dict) or "announcements" not in listing:
                        raise ValueError("巨潮资讯返回的公告列表格式异常。")
                    rows = listing["announcements"]
                    if not rows:
                        break
                    if not isinstance(rows, list):
                        raise ValueError("巨潮资讯返回的公告列表格式异常。")
                    if page == 1:
                        save_sample(response.content)
                    fetch_notice = partial(self._fetch_notice, client, stock_code)
                    fetch_page(pool, rows, fetch_notice, items, limit, workers, page, progress)
                    if len(items) >= limit or not listing.get("hasMore"):
                        break
        return items

    def _fetch_notice(self, client: httpx.Client, stock_code: str, row: dict) -> RawIntelItem | None:
        if not isinstance(row, dict) or row.get("secCode") != stock_code:
            return None
        path = row.get("adjunctUrl")
        title = row.get("announcementTitle")
        published_at = row.get("announcementTime")
        if (not isinstance(path, str) or not re.fullmatch(r"finalpage/\d{4}-\d{2}-\d{2}/\d+\.pdf", path, re.I)
                or not isinstance(title, str) or not title.strip() or not isinstance(published_at, int)):
            return None
        url = "https://static.cninfo.com.cn/" + path
        try:
            return RawIntelItem(stock_code, self.source, title, read_pdf(client, url), url, str(published_at))
        except (httpx.HTTPError, PyPdfError, ValueError) as error:
            LOGGER.warning("跳过巨潮公告 %s（%s）", path, error)
            return None


ADAPTERS = {adapter.key: adapter for adapter in (EastmoneyAnnouncementAdapter, CninfoAnnouncementAdapter)}


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="从东方财富抓取个股公告原文")
    parser.add_argument("query", help="6 位股票代码")
    parser.add_argument("--limit", type=int, default=DEFAULT_LIMIT, help="最多抓取条数，默认 15")
    parser.add_argument("--source", choices=("auto", *ADAPTERS), default="auto")
    args = parser.parse_args(argv)

    items = []
    failures = []
    sources = ADAPTERS if args.source == "auto" else [args.source]
    for source in sources:
        try:
            found = ADAPTERS[source]().fetch(args.query, args.limit)
        except (httpx.HTTPError, OSError, ValueError) as error:
            failures.append(f"{source}：{error}")
            continue
        if len(found) > len(items):
            items = found
        if len(items) >= args.limit:
            break
    if not items and failures:
        print("抓取失败：" + "；".join(failures), file=sys.stderr)

    # Keep redirected JSON Lines readable by shells that decode native output with a legacy code page.
    escape_non_ascii = not sys.stdout.isatty()
    for item in items:
        print(json.dumps(asdict(item), ensure_ascii=escape_non_ascii))
    print(f"共抓取 {len(items)} 条真实公告。", file=sys.stderr)
    return 0 if items else 1


if __name__ == "__main__":
    sys.stdout.reconfigure(encoding="utf-8")
    sys.stderr.reconfigure(encoding="utf-8")
    raise SystemExit(main())
