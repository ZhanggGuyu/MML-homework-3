"""SQLite storage and ranking for A-share intelligence."""

import os
import sqlite3
from contextlib import contextmanager
from datetime import datetime
from pathlib import Path

from .adapter import RawIntelItem
from .cleaner import BEIJING, clean_text, make_hash, normalize_published_at, normalize_stock_code


DEFAULT_DB = Path(__file__).resolve().parents[1] / "data" / "stock_intel.sqlite3"
KEYWORDS = ("分红", "利润分配", "业绩", "预告", "回购", "增持", "减持", "重组", "停牌", "异常波动", "重大", "报告")
ORDER_BY = {"time": "published_at DESC, id DESC", "hot": "score DESC, published_at DESC, id DESC"}


def database_path() -> Path:
    return Path(os.environ.get("INTEL_DB_PATH") or DEFAULT_DB)


@contextmanager
def connection(path: Path):
    db = sqlite3.connect(path, timeout=10)
    db.row_factory = sqlite3.Row
    try:
        with db:
            yield db
    finally:
        db.close()


def initialize(path: Path) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    with connection(path) as db:
        db.executescript("""
            CREATE TABLE IF NOT EXISTS stock_intel (
                id INTEGER PRIMARY KEY,
                stock_code TEXT NOT NULL,
                source TEXT NOT NULL,
                title TEXT NOT NULL,
                raw_content TEXT NOT NULL,
                clean_content TEXT NOT NULL,
                url TEXT NOT NULL,
                content_hash TEXT NOT NULL UNIQUE,
                published_at TEXT NOT NULL,
                fetched_at TEXT NOT NULL
            );
            CREATE INDEX IF NOT EXISTS idx_stock_intel_lookup
                ON stock_intel(stock_code, published_at DESC);
        """)


def insert_items(path: Path, items: list[RawIntelItem]) -> dict:
    counts = {"fetched": len(items), "inserted": 0, "skipped": 0}
    fetched_at = datetime.now(BEIJING).strftime("%Y-%m-%d %H:%M")
    prepared = []
    for item in items:
        try:
            code = normalize_stock_code(item.stock_code)
            published_at = normalize_published_at(item.published_at)
        except ValueError:
            continue
        title = " ".join(clean_text(item.title).split())
        cleaned = clean_text(item.raw_content)
        if not title or not cleaned:
            continue
        prepared.append((code, item.source, title, item.raw_content, cleaned, item.url,
                         make_hash(code, title, published_at), published_at, fetched_at))

    with connection(path) as db:
        for row in prepared:
            cursor = db.execute("""
                INSERT OR IGNORE INTO stock_intel
                    (stock_code, source, title, raw_content, clean_content, url,
                     content_hash, published_at, fetched_at)
                VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
            """, row)
            counts["inserted"] += cursor.rowcount
    counts["skipped"] = counts["fetched"] - counts["inserted"]
    return counts


def hot_score(title: str, published_at: str, now: datetime) -> float:
    keyword_hits = sum(keyword in title for keyword in KEYWORDS)
    published = datetime.fromisoformat(published_at).replace(tzinfo=BEIJING)
    age_hours = max(0, (now - published).total_seconds() / 3600)
    freshness = max(0, 1 - age_hours / 24)
    # The public announcement feeds do not expose reads or comments.
    return round(5 * keyword_hits + 3 * freshness, 2)


def list_items(path: Path, code: str, source: str | None, sort: str, limit: int, offset: int) -> dict:
    conditions = "stock_code = ?"
    params = [code]
    if source is not None:
        conditions += " AND source = ?"
        params.append(source)
    now = datetime.now(BEIJING)

    with connection(path) as db:
        db.execute("BEGIN")
        db.create_function("hot_score", 2, lambda title, published: hot_score(title, published, now))
        total = db.execute(f"SELECT COUNT(*) FROM stock_intel WHERE {conditions}", params).fetchone()[0]
        rows = db.execute(f"""
            SELECT *, hot_score(title, published_at) AS score
            FROM stock_intel WHERE {conditions}
            ORDER BY {ORDER_BY[sort]} LIMIT ? OFFSET ?
        """, [*params, limit, offset]).fetchall()
    return {"total": total, "items": [dict(row) for row in rows]}
