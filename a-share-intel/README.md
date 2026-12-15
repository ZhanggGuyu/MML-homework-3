# 股况 二版 · A 股情报

通过东方财富公告和巨潮资讯获取上市公司公开披露，提取公告原文，清洗后写入 SQLite。前端支持按股票代码、来源和排序浏览，并切换原始未清洗文本与清洗后文本。

## 运行

需要 Python 3.11+。以下命令在本目录执行。

```bash
python -m pip install -r requirements.txt
python -m uvicorn backend.main:app --host 127.0.0.1 --port 8000
```

独立运行访问 [A 股情报](http://127.0.0.1:8000/intel)。同时运行原有 Node 服务时，也可从原主页顶部「A 股情报」进入。Node 默认将 `/intel` 和 `/api/intel` 转发至 `http://127.0.0.1:8000`，可通过 `INTEL_ORIGIN` 指定不同的后端地址。

SQLite 默认写入本目录下的 `data/stock_intel.sqlite3`，启动自动建表。可通过 `INTEL_DB_PATH` 指定可写的持久化路径。两处公告源均使用公开接口，抓取公告无需配置长桥凭证。

Linux 单端口部署时，FastAPI 可用 `uvicorn --uds` 监听 Unix Socket，并通过 Node 的 `INTEL_SOCKET` 指定相同路径。 [学校服务器部署](../DEPLOY-SCHOOL.md)

## K 线看板

在项目根目录运行 `npm ci` 安装本地 ECharts，然后按上文启动 FastAPI。单独运行 FastAPI 时可打开 [K 线看板](http://127.0.0.1:8000/kline)。同时在项目根目录运行 `npm start` 时，可从 [股况首页](http://127.0.0.1:3000/) 顶部进入行情查询、K 线看板或 A 股情报。

在项目根目录执行以下验收命令。在线查询优先访问 AKShare 的东方财富接口，失败时尝试腾讯证券。首次取得至少 60 条 `600519` 日线时写入 `a-share-intel/sample_kline.json`。在线来源不可用时，看板会标明同一股票的快照回退。

```bash
python backend/data_fetcher.py 600519
python backend/data_fetcher.py 600519 --sample
curl 'http://127.0.0.1:8000/api/kline?symbol=600519&period=daily&start=20250101&end=20261231&indicators=ma,macd'
```

`GET /api/kline` 默认返回最近一年日线，日期支持 `YYYY-MM-DD` 和 `YYYYMMDD`。成交量统一为股，交易日按日期升序。`indicators=ma` 返回四条均线，`indicators=macd` 返回 DIF、DEA 和 MACD 柱，空字符串仅返回基础数据。接口最多向前取 150 天计算指标，并将结果裁到所选范围。历史太短时，指标值返回 `null`。`anomalies=true` 标出成交量超过此前五个交易日日均量两倍的位置。

## 命令行验收

```bash
python backend/adapter.py 600519
python backend/adapter.py 600519 --source cninfo
python -m backend.fetch 600519
python -m backend.fetch 600519
python -m unittest discover -s tests -v
```

- CP1 默认优先抓取东方财富，条数不足时尝试巨潮资讯。最多打印 15 条记录，每行 JSON 含标题、发布时间、原文链接和提取正文。首次取得有效公告列表时保存原始响应为 `sample_raw.json`，现有样本来自东方财富。
- CP2 两次抓取之间若公告没有变化，第二次的 `inserted` 为 0。数据库同时保留原始正文和清洗后正文。哈希按规范化股票代码、清洗后标题、北京时间发布日计算。
- CP3 在网页输入 `600519` 点击「立即抓取」，切换两种正文字段，再试来源筛选、热度排序和原文链接。部分来源失败时会保留另一来源的抓取结果，也能继续查看既有入库记录。

## 接口

| 接口 | 输入与结果 |
| --- | --- |
| `POST /api/intel/fetch` | JSON `{"query":"600519"}`，可选 `source` 和每源 `limit`。返回 `fetched`、`inserted`、`skipped`、分来源统计及错误。 |
| `GET /api/intel?query=600519&source=all&sort=time` | 返回 `total` 和 `items`。支持 `source=eastmoney`、`source=cninfo`、`sort=hot`，以及 `limit`、`offset` 分页。 |

热度按命中的不同标题关键词数 × 5 加上 24 小时内线性衰减的新鲜度 × 3。两处公告源没有阅读或评论量，该项权重为 0。两个来源披露的相同标题、股票和日期会合并入库，保留先入库的来源。

数据源见 [东方财富个股公告](https://data.eastmoney.com/notices/stock/600519.html) 和 [巨潮资讯个股披露](https://www.cninfo.com.cn/new/disclosure/stock?orgId=gssh0600519&stockCode=600519&tabName=data)。
