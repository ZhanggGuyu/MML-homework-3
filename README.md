# 股况

股票行情查询 Web 应用。Node.js 后端通过长桥 OpenAPI 获取美股及沪深市场的最新成交报价，浏览器展示价格、涨跌幅、交易时段和最近成交时间。实时行情暂不可用时，页面可用固定模拟数据演示查询。

首页包含四只常用标的的行情速览、个股搜索、本页报价动态和最近查询。点击速览卡片或市场代码示例可直接查询。

第二版的「A 股情报」使用 Python、FastAPI 和 SQLite，提供公开公告抓取、文本清洗、去重、来源筛选与热度排序。运行方式见 [A 股情报说明](a-share-intel/README.md)。

「K 线看板」复用 FastAPI 服务，使用 ECharts 展示 A 股前复权日线、成交量、MA 和 MACD，并支持放量标记。Node 和 FastAPI 同时运行后，可从顶部导航进入看板。 [启动和验收说明](a-share-intel/README.md#k-线看板)

## 启动

要求 Node.js 18+。安装依赖后可直接启动并演示模拟行情。需要真实行情时，在[长桥开发者中心](https://open.longbridge.com/)开通 OpenAPI 行情，在用户中心的「应用凭证」获取 App Key、App Secret、Access Token。长桥的模拟账户也可以获取真实行情，凭证获取方式见[官方说明](https://open.longbridge.cn/zh-CN/docs/qa/general)。

在项目目录执行以下命令。复制配置模板只需做一次，已有 `.env` 时直接编辑现有文件。

~~~powershell
npm ci
Copy-Item .env.example .env
~~~

在 `.env` 填写 `LONGBRIDGE_APP_KEY`、`LONGBRIDGE_APP_SECRET`、`LONGBRIDGE_ACCESS_TOKEN`，然后启动服务。凭证仅由后端读取，`.env` 已加入 Git 忽略规则。环境变量优先于 `.env`。

如果默认接入点在中国大陆网络上无法连接，可在 `.env` 启用模板中的 `LONGBRIDGE_HTTP_URL` 和 `LONGBRIDGE_QUOTE_WS_URL`。美国账户使用默认接入点。 [长桥接入点说明](https://open.longbridge.cn/zh-CN/docs/getting-started#api-host)

~~~powershell
$env:HOST = '127.0.0.1'
npm start
~~~

打开[本机查询页面](http://127.0.0.1:3000/)。`/api/health` 检查 Web 进程是否在线。查询 `/api/stock/AAPL` 或 `/api/stock/600519.SH`，返回的 `source` 为 `longbridge` 时表示取到了真实行情，为 `mock` 时表示当前使用模拟数据。

## 分开启动前后端

分别在两个终端执行：

~~~bash
npm run dev:api
~~~

~~~bash
npm run dev:frontend
~~~

前端在 http://127.0.0.1:5173 提供服务，API 默认地址是 http://127.0.0.1:3001 。

PowerShell 配置其他 API 地址和 CORS 允许来源示例：

在前端终端设置 API 地址后启动前端：

~~~powershell
$env:API_ORIGIN = "http://127.0.0.1:3001"
npm run dev:frontend
~~~

在后端终端设置前端允许来源后启动 API：

~~~powershell
$env:CORS_ORIGINS = "http://127.0.0.1:5173"
npm run dev:api
~~~

生产环境通过 CORS_ORIGINS 填写实际 HTTPS 前端源。相同服务器托管前端和 API 时无需跨域配置。

## 查询与刷新

| 市场 | 示例输入 |
|---|---|
| 美股 | `AAPL`、`AAPL.US`、`TSLA` |
| 沪市 | `600519`、`600519.SH` |
| 深市 | `000001`、`000001.SZ` |

六位代码以 `60`、`68`、`00`、`30` 开头时会自动匹配沪深市场。其他六位代码请明确填写 `.SH` 或 `.SZ`。实际可查询标的取决于长桥数据覆盖和账号权限。

查询成功后，当前页面在前台时每 10 秒抓取一次最新报价。行情时间使用长桥返回的最近成交时间，以北京时间显示。休市或该标的没有新成交时，价格和成交时间可能保持不变。美股展示数据源返回的最近成交时段，支持常规、盘前和盘后，需夜盘时可启用 `LONGBRIDGE_ENABLE_OVERNIGHT=true`。涨跌幅相对于该时段的参考收盘价计算；参考价缺失时显示横线。

未配置长桥凭证，或遇到连接失败、超时、限流时，`AAPL`、`TSLA`、`600519` 和 `000001` 会显示固定模拟数据。页面将价格标为「模拟价格」，并隐藏成交时间。行情恢复后，下一次成功刷新会自动切回真实报价。其他代码遇到上游故障时会提示可用的模拟示例；代码无效、查无结果和权限不足会显示各自的错误。

## 接口与测试

~~~http
GET /api/stock/AAPL
~~~

成功响应包含 `symbol`、`qualified_symbol`、`name`、`price`、`change_percent`、`currency`、`exchange`、`last_trade_time`、`session` 和 `source`。模拟报价同样返回 HTTP 200，`source` 为 `mock`，`last_trade_time` 和 `session` 为 `null`。格式错误返回 400，权限不足返回 403，标的或成交报价不存在时返回 404，数据源异常且无可用模拟报价时返回相应的 5xx。

~~~bash
npm test
~~~

自动化测试用固定的 SDK 响应样本验证行情转换、模拟回退、恢复实时行情和错误处理，无需行情凭证。

## 部署至 Render

仓库中包含 render.yaml 部署配置。

1. 将本项目推送至 GitHub 仓库。
2. 在 Render 选择 New → Web Service 并连接代码仓库。
3. 选择 Node 运行时，构建命令 `npm ci`，启动命令 `npm start`，并在平台服务端配置长桥凭证环境变量。
4. 部署后访问服务首页与 /api/health。

服务自动读取 Render 提供的 PORT，并默认绑定 0.0.0.0。当前工作区没有 Git 远端，也没有 Render 部署权限，因此尚未发布 GitHub 仓库或公网服务。推送代码并在 Render 创建服务后即可获得公网访问地址。

## 产品文档与结构

产品设计、深度调研、用户流程、视觉方案、API 规范、实施计划和验收清单见 [产品设计与实施方案](docs/PRODUCT_DESIGN.md)。

~~~text
backend/        API 实现与长桥行情接入
frontend/       页面、样式和查询交互
tests/          HTTP API 自动化测试
server.mjs      单进程／前后端分离 HTTP 服务
render.yaml     Render 部署配置
docs/           产品研究、设计和任务规划
~~~
