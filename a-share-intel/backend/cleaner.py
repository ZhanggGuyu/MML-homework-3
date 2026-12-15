"""Normalize the text and identifiers used by the intelligence store."""

import hashlib
import re
from datetime import datetime, timedelta, timezone

from bs4 import BeautifulSoup


BEIJING = timezone(timedelta(hours=8), "Asia/Shanghai")
STOCK_CODE = re.compile(r"(?:[0-9]{6}|(?:SH|SZ|BJ)[0-9]{6}|[0-9]{6}\.(?:SH|SZ|BJ))")
INLINE_SOURCE = re.compile(r"[（(]\s*文章来源\s*[：:][^）)\n]*[）)]")
NOISE_LINE = re.compile(
    r"^\s*[（(【]?\s*(?:文章来源\s*[：:]|免责声明\s*[：:]|点击\s*(?:查看|阅读)\s*原文)[^\n]*$",
    re.MULTILINE,
)
HORIZONTAL_SPACE = re.compile(r"[^\S\n]+")
FLEXIBLE_DATE = re.compile(r"^(\d{4})[-/年](\d{1,2})[-/月](\d{1,2})日?")
PAGE_NUMBER_BEFORE_HEADER = re.compile(
    r"^[ \t]*[0-9]+(?:[ \t]*/[ \t]*[0-9]+)?[ \t]*\n"
    r"(?=[ \t]*(?:证券简称|证券代码|公告编号)[ \t]*[：:])",
    re.MULTILINE,
)


def clean_text(raw: str) -> str:
    raw = raw.replace("\r\n", "\n").replace("\r", "\n").replace("\u200b", "")
    soup = BeautifulSoup(raw, "html.parser")
    for element in soup.find_all(["script", "style", "template", "noscript"]):
        element.decompose()
    for element in soup.find_all(["p", "div", "br", "li", "tr", "section", "article", "h1", "h2", "h3"]):
        element.insert_before("\n")
        if element.name != "br":
            element.append("\n")
    text = PAGE_NUMBER_BEFORE_HEADER.sub("", soup.get_text())
    text = INLINE_SOURCE.sub("", text)
    text = NOISE_LINE.sub("", text)
    lines = [HORIZONTAL_SPACE.sub(" ", line).strip() for line in text.split("\n")]
    return re.sub(r"\n{3,}", "\n\n", "\n".join(lines)).strip()


def normalize_stock_code(value: str) -> str:
    compact = value.strip().upper()
    if not STOCK_CODE.fullmatch(compact):
        raise ValueError("请输入 6 位 A 股股票代码，例如 600519、SH600519 或 600519.SH。")
    return re.search(r"[0-9]{6}", compact).group()


def normalize_published_at(value: str | int) -> str:
    text = str(value).strip()
    try:
        if re.fullmatch(r"[0-9]{10}|[0-9]{13}", text):
            seconds = int(text) / (1000 if len(text) == 13 else 1)
            parsed = datetime.fromtimestamp(seconds, BEIJING)
        else:
            text = FLEXIBLE_DATE.sub(
                lambda match: f"{match[1]}-{int(match[2]):02d}-{int(match[3]):02d}", text,
            )
            parsed = datetime.fromisoformat(text.strip().replace("Z", "+00:00"))
            if parsed.tzinfo is None:
                parsed = parsed.replace(tzinfo=BEIJING)
    except (ValueError, OverflowError, OSError):
        raise ValueError(f"无法识别的发布时间：{value}") from None
    return parsed.astimezone(BEIJING).strftime("%Y-%m-%d %H:%M")


def make_hash(stock_code: str, title: str, pub_date: str) -> str:
    return hashlib.sha256(f"{stock_code}|{title}|{pub_date[:10]}".encode("utf-8")).hexdigest()
