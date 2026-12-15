"""Retrieve and normalize real A-share daily candles through AKShare."""

import argparse
import json
import logging
import math
import re
import sys
from datetime import date, datetime, timedelta
from functools import lru_cache
from pathlib import Path
from threading import Lock
from time import monotonic, sleep

from .cleaner import BEIJING, normalize_stock_code
from .indicators import parse_indicators, with_indicators


ADJUST = "qfq"
SAMPLE_FILE = Path(__file__).resolve().parents[1] / "sample_kline.json"
SOURCE_EASTMONEY = "akshare_eastmoney"
SOURCE_TENCENT = "akshare_tencent"
FIELDS = {"日期": "date", "开盘": "open", "最高": "high", "最低": "low", "收盘": "close", "成交量": "volume"}
PRICE_FIELDS = ("open", "high", "low", "close")
LOGGER = logging.getLogger(__name__)
_request_lock = Lock()
_next_request = 0.0


class KlineUnavailable(Exception):
    pass


class NoMarketData(Exception):
    pass


def market_symbol(value: str) -> tuple[str, str]:
    code = normalize_stock_code(value)
    if code.startswith(("600", "601", "603", "605", "688", "689")):
        return code, "sh" + code
    if code.startswith(("000", "001", "002", "003", "300", "301", "302")):
        return code, "sz" + code
    if code.startswith(("43", "44", "83", "87", "88", "92")):
        return code, "bj" + code
    raise ValueError("请输入有效的沪、深或北交所 A 股代码。");


def date_range(start: str | None, end: str | None) -> tuple[date, date]:
    def parse_date(value: str) -> date:
        if not re.fullmatch(r"[0-9]{8}|[0-9]{4}-[0-9]{2}-[0-9]{2}", value):
            raise ValueError
        return date.fromisoformat(value)

    try:
        last = parse_date(end) if end is not None else datetime.now(BEIJING).date()
        first = parse_date(start) if start is not None else last - timedelta(days=365)
    except (ValueError, OverflowError):
        raise ValueError("日期应为真实日期，格式为 YYYYMMDD 或 YYYY-MM-DD。") from None
    if first < date(1990, 1, 1) or first > last:
        raise ValueError("起始日期应在 1990-01-01 之后，且不能晚于结束日期。")
    return first, last


def _request(fetch, **kwargs):
    global _next_request
    with _request_lock:
        delay = _next_request - monotonic()
        if delay > 0:
            sleep(delay)
        try:
            return fetch(**kwargs)
        finally:
            _next_request = monotonic() + 0.65


def _normalize(frame, volume_multiplier: int, start: date, end: date) -> list[dict]:
    if frame.empty:
        return []
    rows = frame.rename(columns=FIELDS)[list(FIELDS.values())].to_dict("records")
    by_date = {}
    for row in rows:
        try:
            day = date.fromisoformat(str(row["date"])[:10])
            prices = {key: float(row[key]) for key in PRICE_FIELDS}
            volume = round(float(row["volume"]) * volume_multiplier)
        except (TypeError, ValueError, OverflowError):
            continue
        if not (start <= day <= end and all(math.isfinite(n) and n > 0 for n in (*prices.values(), volume))):
            continue
        if prices["low"] <= min(prices["open"], prices["close"]) <= max(prices["open"], prices["close"]) <= prices["high"]:
            by_date[day] = {"date": day.isoformat(), **prices, "volume": volume}
    return [by_date[day] for day in sorted(by_date)]


@lru_cache(maxsize=48)
def _live(code: str, ticker: str, first: date, last: date, _cache_window: int):
    try:
        import akshare as ak
    except ImportError as error:
        raise KlineUnavailable("请先安装行情服务的 Python 依赖。") from error

    ak.set_timeout(6)
    start = first - timedelta(days=150)
    params = {"start_date": start.strftime("%Y%m%d"), "end_date": last.strftime("%Y%m%d"), "adjust": ADJUST}
    providers = (
        (SOURCE_EASTMONEY, ak.stock_zh_a_hist_em, {"symbol": code, "period": "daily"}, 100),
        (SOURCE_TENCENT, ak.stock_zh_a_hist_tx, {"symbol": ticker}, 1),
    )
    had_response = False
    for source, fetch, arguments, multiplier in providers:
        try:
            rows = _normalize(_request(fetch, **params, **arguments), multiplier, start, last)
        except Exception as error:
            LOGGER.warning("%s %s 日线请求失败（%s）", source, code, error)
            continue
        if rows and rows[-1]["date"] >= first.isoformat():
            return {"symbol": code, "adjust": ADJUST, "source": source, "items": rows}
        had_response = True
    if had_response:
        raise NoMarketData("所选股票和日期范围内没有可用的日线行情。")
    raise KlineUnavailable("行情数据源暂不可用，请稍后重试。")


def _save_sample(data: dict) -> None:
    if data["symbol"] != "600519" or len(data["items"]) < 60:
        return
    try:
        with SAMPLE_FILE.open("x", encoding="utf-8") as file:
            file.write(json.dumps(data, ensure_ascii=False, separators=(",", ":")) + "\n")
    except FileExistsError:
        pass
    except OSError as error:
        LOGGER.warning("无法保存日线快照（%s）", error)


def _snapshot(code: str) -> dict | None:
    try:
        data = json.loads(SAMPLE_FILE.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return None
    if isinstance(data, dict) and data.get("symbol") == code and data.get("adjust") == ADJUST and data.get("items"):
        return data
    return None


def get_kline(symbol: str, start: str | None = None, end: str | None = None,
              indicators: str = "ma,macd", anomalies: bool = False, sample: bool = False) -> dict:
    code, ticker = market_symbol(symbol)
    first, last = date_range(start, end)
    requested = parse_indicators(indicators)
    lower, upper = first.isoformat(), last.isoformat()
    snapshot = sample
    if sample:
        data = _snapshot(code)
        if not data:
            raise NoMarketData("本地快照没有这只股票的数据。")
    else:
        try:
            data = _live(code, ticker, first, last, int(monotonic() // 300))
        except KlineUnavailable:
            data = _snapshot(code)
            if not data or not any(lower <= item["date"] <= upper for item in data["items"]):
                raise
            snapshot = True
        if not snapshot:
            _save_sample(data)
    rows = with_indicators([item for item in data["items"] if item["date"] <= upper], requested, anomalies)
    visible = [item for item in rows if item["date"] >= lower]
    if not visible:
        raise NoMarketData("所选股票和日期范围内没有可用的日线行情。")
    return {"symbol": code, "period": "daily", "adjust": ADJUST, "source": data["source"],
            "snapshot": snapshot, "volume_unit": "shares", "items": visible}


def main() -> int:
    parser = argparse.ArgumentParser(description="获取真实 A 股日线并输出指标")
    parser.add_argument("symbol")
    parser.add_argument("--start")
    parser.add_argument("--end")
    parser.add_argument("--indicators", default="ma,macd")
    parser.add_argument("--sample", action="store_true", help="离线读取已保存的真实行情快照")
    args = parser.parse_args()
    try:
        result = get_kline(args.symbol, args.start, args.end, args.indicators, sample=args.sample)
    except (ValueError, KlineUnavailable, NoMarketData) as error:
        print(error, file=sys.stderr)
        return 1
    for item in result["items"]:
        print(json.dumps(item, ensure_ascii=False))
    mode = "本地真实快照" if result["snapshot"] else "在线行情"
    print(f"{result['symbol']} · {mode} · {result['source']} · 前复权 · {len(result['items'])} 条", file=sys.stderr)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
