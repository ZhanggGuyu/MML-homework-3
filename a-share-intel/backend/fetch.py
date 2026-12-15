"""Fetch disclosures into SQLite from the command line or HTTP service."""

import argparse
import json
import logging
import sys
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

import httpx

from .adapter import ADAPTERS, DEFAULT_LIMIT, Progress, RawIntelItem
from .cleaner import normalize_stock_code
from .db import database_path, initialize, insert_items


LOGGER = logging.getLogger(__name__)
SOURCE_NAMES = {key: adapter.source for key, adapter in ADAPTERS.items()}


def source_key(value: str) -> str:
    if value == "all" or value in ADAPTERS:
        return value
    for key, name in SOURCE_NAMES.items():
        if value == name:
            return key
    raise ValueError("来源必须为 all、eastmoney 或 cninfo。")


def fetch_and_store(
    path: Path, query: str, source: str = "all", limit: int = DEFAULT_LIMIT, *, progress: Progress | None = None,
) -> dict:
    code = normalize_stock_code(query)
    source = source_key(source)
    keys = list(ADAPTERS) if source == "all" else [source]
    result = {"fetched": 0, "inserted": 0, "skipped": 0, "sources": {}, "errors": {}}

    def report(key: str, event: dict) -> None:
        if progress:
            progress({"type": "source", "source": key, **event})

    def collect(key: str) -> list[RawIntelItem]:
        report(key, {"stage": "connecting"})
        try:
            items = ADAPTERS[key]().fetch(code, limit, progress=lambda event: report(key, event))
        except (httpx.HTTPError, ValueError, OSError):
            report(key, {"stage": "failed"})
            raise
        report(key, {"stage": "downloaded", "fetched": len(items)})
        return items

    with ThreadPoolExecutor(max_workers=len(keys)) as pool:
        jobs = {key: pool.submit(collect, key) for key in keys}
        for key, job in jobs.items():
            try:
                items = job.result()
            except (httpx.HTTPError, ValueError, OSError) as error:
                LOGGER.warning("%s抓取失败（%s）", SOURCE_NAMES[key], error)
                result["errors"][key] = "来源暂不可用，请稍后重试。"
                continue
            report(key, {"stage": "writing", "fetched": len(items)})
            counts = insert_items(path, items)
            report(key, {"stage": "done", **counts})
            result["sources"][key] = counts
            for field in ("fetched", "inserted", "skipped"):
                result[field] += counts[field]
    return result


def main() -> int:
    parser = argparse.ArgumentParser(description="抓取公开 A 股公告并写入 SQLite")
    parser.add_argument("query")
    parser.add_argument("--source", choices=("all", *ADAPTERS), default="all")
    parser.add_argument("--limit", type=int, choices=range(1, 31), default=DEFAULT_LIMIT)
    parser.add_argument("--db", type=Path, default=database_path())
    args = parser.parse_args()

    try:
        initialize(args.db)
        result = fetch_and_store(args.db, args.query, args.source, args.limit)
    except ValueError as error:
        print(error, file=sys.stderr)
        return 2
    print(json.dumps(result, ensure_ascii=not sys.stdout.isatty()))
    return 1 if result["errors"] and not result["sources"] else 0


if __name__ == "__main__":
    sys.stdout.reconfigure(encoding="utf-8")
    sys.stderr.reconfigure(encoding="utf-8")
    raise SystemExit(main())
