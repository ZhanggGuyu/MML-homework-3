import json
import tempfile
import unittest
from datetime import date, timedelta
from pathlib import Path
from unittest.mock import patch

from fastapi.testclient import TestClient

from backend.data_fetcher import KlineUnavailable, SOURCE_TENCENT, get_kline
from backend.indicators import with_indicators
from backend.main import create_app


def candles(count=72):
    return [
        {"date": (date(2025, 1, 1) + timedelta(days=index)).isoformat(),
         "open": 10 + index, "high": 12 + index, "low": 9 + index, "close": 11 + index,
         "volume": 100 if index != 6 else 220}
        for index in range(count)
    ]


class KlineTests(unittest.TestCase):
    def test_indicator_warmup_and_volume_threshold(self):
        raw = candles()
        result = with_indicators(raw, {"ma", "macd"}, anomalies=True)
        self.assertIsNone(result[3]["ma5"])
        self.assertEqual(result[4]["ma5"], 13.0)
        self.assertIsNone(result[58]["ma60"])
        self.assertEqual(result[59]["ma60"], 40.5)
        self.assertIsNone(result[24]["macd_dif"])
        self.assertIsNone(result[32]["macd_bar"])
        self.assertAlmostEqual(result[33]["macd_bar"],
                               2 * (result[33]["macd_dif"] - result[33]["macd_dea"]), delta=0.0003)
        self.assertTrue(result[6]["volume_spike"])
        self.assertFalse(result[7]["volume_spike"])
        self.assertNotIn("ma5", raw[4])

    def test_api_dates_indicators_validation_and_fallback(self):
        data = {"symbol": "600519", "adjust": "qfq", "source": SOURCE_TENCENT, "items": candles()}
        with tempfile.TemporaryDirectory() as temp:
            folder = Path(temp)
            sample_path = folder / "sample_kline.json"
            with patch("backend.data_fetcher.SAMPLE_FILE", sample_path), TestClient(create_app(folder / "db.sqlite")) as client:
                params = {"symbol": "600519", "start": "20250302", "end": "20250304", "indicators": "ma"}
                with patch("backend.data_fetcher._live", return_value=data):
                    response = client.get("/api/kline", params=params, headers={"Origin": "https://example.com"})
                self.assertEqual(response.status_code, 200)
                self.assertEqual(response.headers["access-control-allow-origin"], "*")
                self.assertEqual(json.loads(sample_path.read_text(encoding="utf-8")), data)
                market = response.json()
                self.assertEqual((market["adjust"], market["snapshot"], market["volume_unit"]), ("qfq", False, "shares"))
                self.assertEqual([row["date"] for row in market["items"]], ["2025-03-02", "2025-03-03", "2025-03-04"])
                self.assertEqual(market["items"][0]["ma60"], 41.5)
                self.assertNotIn("macd_dif", market["items"][0])
                self.assertEqual(client.get("/api/kline", params={**params, "end": "20250230"}).status_code, 422)
                self.assertEqual(client.get("/api/kline", params={**params, "indicators": "bogus"}).status_code, 422)
                self.assertEqual(client.get("/api/kline", params={**params, "period": "weekly"}).status_code, 422)
                self.assertIn('id="chart"', client.get("/kline").text)

                with patch("backend.data_fetcher._live", side_effect=KlineUnavailable("offline")):
                    fallback = client.get("/api/kline", params=params).json()
                    self.assertTrue(fallback["snapshot"])
                    self.assertEqual(fallback["items"], market["items"])
                    unknown = client.get("/api/kline", params={**params, "symbol": "000001"})
                    self.assertEqual(unknown.status_code, 502)
                offline = get_kline("600519", "20250302", "20250304", "", sample=True)
                self.assertEqual(set(offline["items"][0]), {"date", "open", "high", "low", "close", "volume"})
