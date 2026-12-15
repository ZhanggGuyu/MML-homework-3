"""Calculate daily indicators from ascending, forward-adjusted candles."""

from statistics import fmean


MA_PERIODS = (5, 10, 20, 60)
INDICATORS = {"ma", "macd"}


def parse_indicators(value: str) -> set[str]:
    requested = {name.strip().lower() for name in value.split(",") if name.strip()}
    if requested - INDICATORS:
        raise ValueError("indicators 支持 ma、macd，可用逗号分隔。")
    return requested


def with_indicators(items: list[dict], requested: set[str], anomalies: bool = False) -> list[dict]:
    result = [item.copy() for item in items]
    closes = [item["close"] for item in items]
    volumes = [item["volume"] for item in items]

    if "ma" in requested:
        for period in MA_PERIODS:
            for end, item in enumerate(result, start=1):
                item[f"ma{period}"] = round(fmean(closes[end - period:end]), 4) if end >= period else None

    if "macd" in requested and closes:
        ema12 = ema26 = closes[0]
        dea = 0.0
        for index, (close, item) in enumerate(zip(closes, result)):
            ema12 += (close - ema12) * (2 / 13)
            ema26 += (close - ema26) * (2 / 27)
            dif = ema12 - ema26
            dea += (dif - dea) * (2 / 10)
            item["macd_dif"] = round(dif, 4) if index >= 25 else None
            item["macd_dea"] = round(dea, 4) if index >= 33 else None
            item["macd_bar"] = round(2 * (dif - dea), 4) if index >= 33 else None

    if anomalies:
        for index, item in enumerate(result):
            item["volume_spike"] = index >= 5 and volumes[index] > 2 * fmean(volumes[index - 5:index])
    return result
