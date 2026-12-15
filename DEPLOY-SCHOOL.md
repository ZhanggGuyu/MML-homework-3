# 股况第四版 · 学校服务器部署

## 上传哪些文件

用 Xftp 上传 `stock-lookup-hw4-single-port.zip`，登录服务器后解压。也可以直接上传解压后的 `stock-lookup-hw4-single-port` 整个文件夹，保留目录结构。建议与旧版放在不同目录，便于检查和切换。

| 文件或目录 | 用途 |
| --- | --- |
| `server.mjs`、`package.json`、`package-lock.json` | Node 网页入口、请求转发、依赖安装。ECharts 由 `npm ci` 安装。 |
| `frontend/` | 行情查询主页、公共导航和样式。 |
| `backend/` | 原有行情 API 与 `python backend/data_fetcher.py 600519` 命令行入口。 |
| `a-share-intel/backend/` | FastAPI、公告功能、日线获取和 MA / MACD 计算。 |
| `a-share-intel/frontend/` | A 股情报页与 K 线看板的 HTML、CSS 和 JavaScript。 |
| `a-share-intel/requirements.txt` | FastAPI、AkShare 等 Python 依赖。 |
| `a-share-intel/sample_kline.json`、`a-share-intel/sample_raw.json` | 真实贵州茅台日线快照、公告接口样本。日线快照可用于离线验证。 |
| `tests/`、`a-share-intel/tests/`、各 README、`.env.example` | 自动化测试、说明、长桥配置模板。 |

如果学校要求只上传代码和依赖清单，表中前六行是运行所需文件。建议一并上传 `sample_kline.json`，这样即使学校网络暂时无法访问行情源，也能验收 `600519` 的图表。服务器会自己安装 `node_modules/` 和创建 `.venv/`，SQLite 也会在首次启动时自动建库。真实 `.env` 中可能有密钥，请在服务器端单独配置。

### 从上一版本增量更新

以下清单以服务器上已有完整的第三版（含 A 股情报）为前提。学校服务器如果仍是更早的 Node 单服务版，请上传完整新版。

- 新增 `backend/data_fetcher.py`、`a-share-intel/backend/data_fetcher.py`、`a-share-intel/backend/indicators.py`。
- 新增 `a-share-intel/frontend/kline.html`、`a-share-intel/frontend/kline.css`、`a-share-intel/frontend/kline.js` 和 `a-share-intel/sample_kline.json`。
- 更新 `server.mjs`、`package.json`、`package-lock.json`、`frontend/index.html`、`a-share-intel/backend/main.py`、`a-share-intel/frontend/index.html`、`a-share-intel/requirements.txt`。
- 如需在服务器上运行新功能的自动化测试，一并上传 `a-share-intel/tests/test_kline.py`。上传后重新安装 Node 和 Python 依赖，再重启两个服务。

如果服务器已装好第四版，只需替换 `server.mjs`，再按本说明重新启动两个服务。单端口方式使用 Node 自带的 HTTP 模块，无需新增依赖。

## 在学校 Linux 服务器启动

整站只监听学校分配的 TCP 端口 `21775`。Node 在该端口提供三个页面，FastAPI 使用学校服务器上的 Unix Socket 文件接收 Node 转发的请求。

### 1. 解压并安装依赖

在 Xshell 或 SSH 终端中进入上传目录。若已通过 Xftp 上传整个解压目录，从 `cd` 开始执行。

```bash
unzip stock-lookup-hw4-single-port.zip
cd stock-lookup-hw4-single-port
node --version
npm --version
python3 --version

npm ci
python3 -m venv .venv
.venv/bin/python -m pip install -r a-share-intel/requirements.txt
```

要求 Node.js 18+ 和 Python 3.11+。如果默认的 `python3` 偏旧，请用学校可用的较新解释器创建虚拟环境，例如 `python3.11 -m venv .venv`。

K 线请求通过 AKShare，无需长桥凭证。若希望旧版股票行情主页也显示长桥实时行情，可在新版根目录创建 `.env` 并配置自己的长桥凭证。没有凭证时，主页的预设股票会继续使用标注为模拟行情的数据。

### 2. 确认端口，启动两个服务

在新版根目录执行以下命令。如果 `21775` 仍由自己之前启动的旧版占用，先在旧终端用 `Ctrl+C` 停止，或确认进程的用户和命令后，用 `kill -TERM` 停止该旧进程。共享服务器上其他人的进程请交由管理员处理。

```bash
ss -ltnp 'sport = :21775'

mkdir -p logs
socket_dir=$(mktemp -d /tmp/stock-lookup.XXXXXX)
fastapi_socket="$socket_dir/fastapi.sock"

nohup .venv/bin/python -m uvicorn backend.main:app --app-dir a-share-intel \
  --uds "$fastapi_socket" > logs/fastapi.log 2>&1 &
echo $! > logs/fastapi.pid
printf '%s\n' "$fastapi_socket" > logs/fastapi.socket-path

nohup env HOST=0.0.0.0 PORT=21775 INTEL_SOCKET="$fastapi_socket" \
  node server.mjs > logs/node.log 2>&1 &
echo $! > logs/node.pid
```

如需沿用旧版已经入库的 A 股公告，可在启动 FastAPI 前设置 `INTEL_DB_PATH` 为服务器上原有 SQLite 文件的绝对路径。默认在新版目录下新建 `a-share-intel/data/stock_intel.sqlite3`。

### 3. 先在服务器上验收

```bash
curl --noproxy '*' -fsS http://127.0.0.1:21775/api/health
curl --noproxy '*' -fsS -o /dev/null -w 'K 线页面 HTTP %{http_code}\n' http://127.0.0.1:21775/kline
curl --noproxy '*' -fsS -o /dev/null -w 'ECharts HTTP %{http_code}\n' http://127.0.0.1:21775/kline/vendor/echarts.min.js
curl --noproxy '*' -fsS 'http://127.0.0.1:21775/api/kline?symbol=600519&start=20251215&end=20261215&sample=true' \
  | .venv/bin/python -c 'import json,sys; d=json.load(sys.stdin); print(d["symbol"], d["source"], "snapshot=", d["snapshot"], "rows=", len(d["items"]))'
```

两个 HTTP 检查应返回 `200`。最后一条使用固定日期读取真实快照，预期 `snapshot=True`，条数大于 60。若要验证学校服务器能直接访问上游，移除 URL 中的 `&sample=true` 再执行一次。`snapshot=False` 表示在线获取，`snapshot=True` 表示使用了本地行情快照。

在自己的电脑连上校园网或学校允许的 VPN 后，把浏览器地址填为 `http://学校正式提供的网页访问主机:21775/`，也可加 `/kline` 直接打开看板。提交整站时用根地址。主机名或 IP 以老师或机房给出的 **HTTP 访问地址** 为准，尤其是 SSH 经过入口或转发时。如果服务器本机返回 `200`，但电脑无法访问学校分配的 HTTP 地址，请核对校园网或 VPN，以及学校是否开放 `21775` 给校园网访问。

### 4. 常见故障

| 现象 | 检查 |
| --- | --- |
| `EADDRINUSE` | 用 `ss -ltnp` 查看报错端口的监听者。若是自己的旧版，先停旧版。 |
| 首页能打开，`/kline` 返回 `503` | `tail -n 60 logs/fastapi.log`，检查 FastAPI 是否启动，并用 `ls -l "$(cat logs/fastapi.socket-path)"` 查看 Socket 文件。两个启动命令需要用同一个 Socket 路径。 |
| `/kline` 打开，图表库返回 `503` | 在新版根目录执行 `npm ci`，确认 `node_modules/echarts/dist/echarts.min.js` 存在。 |
| 快照可读，在线查询失败 | `tail -n 60 logs/fastapi.log`，检查学校服务器访问行情源的网络。 |
| 数据接口返回 `404` | 检查股票代码和所选日期是否有可查询的交易日。 |

再次启动前，可以先检查 `logs/node.pid` 和 `logs/fastapi.pid` 记录的进程。确认 `ps -p "$(cat logs/node.pid)" -o user,pid,args` 和 FastAPI 对应命令显示的确实是本项目自己的进程，再用 `kill -TERM` 停止它们，随后重复启动命令。
