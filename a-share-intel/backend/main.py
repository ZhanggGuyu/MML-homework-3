"""FastAPI entry point for A-share announcements and daily market data."""

import asyncio
import json
import logging
from contextlib import asynccontextmanager
from pathlib import Path
from threading import Event
from typing import Literal

from fastapi import FastAPI, Header, HTTPException, Query
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import FileResponse, JSONResponse, StreamingResponse
from fastapi.staticfiles import StaticFiles
from pydantic import BaseModel, Field

from .adapter import DEFAULT_LIMIT
from .cleaner import normalize_stock_code
from .data_fetcher import KlineUnavailable, NoMarketData, get_kline
from .db import database_path, initialize, list_items
from .fetch import SOURCE_NAMES, fetch_and_store, source_key


FRONTEND = Path(__file__).resolve().parents[1] / "frontend"
SITE_HEADER = FRONTEND.parents[1] / "frontend" / "site-header.css"
ECHARTS = FRONTEND.parents[1] / "node_modules" / "echarts" / "dist" / "echarts.min.js"
LOGGER = logging.getLogger(__name__)
PROGRESS_MEDIA_TYPE = "application/x-ndjson"
ALL_SOURCES_FAILED = "未能连接所选数据源。"


class FetchRequest(BaseModel):
    query: str = Field(max_length=24)
    source: str = Field(default="all", max_length=32)
    limit: int = Field(default=DEFAULT_LIMIT, ge=1, le=30)


async def stream_fetch(path: Path, code: str, source: str, limit: int):
    loop = asyncio.get_running_loop()
    events = asyncio.Queue()
    disconnected = Event()

    def emit(event: dict) -> None:
        if not disconnected.is_set():
            loop.call_soon_threadsafe(events.put_nowait, event)

    def run_fetch() -> None:
        try:
            result = fetch_and_store(path, code, source, limit, progress=emit)
        except Exception:
            LOGGER.exception("抓取或入库失败（%s）", code)
            emit({"type": "error", "message": "抓取或入库失败，请稍后重试。"})
            return
        if result["errors"] and not result["sources"]:
            emit({"type": "error", "message": ALL_SOURCES_FAILED, "result": result})
        else:
            emit({"type": "complete", "result": result})

    sources = list(SOURCE_NAMES) if source == "all" else [source]
    yield json.dumps({"type": "start", "sources": sources, "limit": limit}) + "\n"
    loop.run_in_executor(None, run_fetch)
    try:
        while True:
            try:
                event = await asyncio.wait_for(events.get(), timeout=5)
            except asyncio.TimeoutError:
                event = {"type": "heartbeat"}
            yield json.dumps(event, ensure_ascii=False) + "\n"
            if event["type"] in {"complete", "error"}:
                break
    finally:
        disconnected.set()


def create_app(db_path: Path | None = None) -> FastAPI:
    @asynccontextmanager
    async def lifespan(_app: FastAPI):
        initialize(path)
        yield

    path = database_path() if db_path is None else db_path
    app = FastAPI(title="股况 · A 股数据", lifespan=lifespan)
    app.add_middleware(CORSMiddleware, allow_origins=["*"], allow_methods=["*"], allow_headers=["*"])
    app.mount("/intel/assets", StaticFiles(directory=FRONTEND), name="intel-assets")
    app.mount("/kline/assets", StaticFiles(directory=FRONTEND), name="kline-assets")

    @app.get("/", include_in_schema=False)
    @app.get("/intel", include_in_schema=False)
    @app.get("/intel/", include_in_schema=False)
    def frontend():
        return FileResponse(FRONTEND / "index.html")

    @app.get("/site-header.css", include_in_schema=False)
    def site_header():
        return FileResponse(SITE_HEADER, media_type="text/css")

    @app.get("/kline", include_in_schema=False)
    @app.get("/kline/", include_in_schema=False)
    def kline_page():
        return FileResponse(FRONTEND / "kline.html")

    @app.get("/kline/vendor/echarts.min.js", include_in_schema=False)
    def kline_chart_library():
        if not ECHARTS.is_file():
            raise HTTPException(status_code=503, detail="图表依赖尚未安装，请在项目根目录执行 npm ci。")
        return FileResponse(ECHARTS, media_type="text/javascript")

    @app.get("/api/kline")
    def kline(
        symbol: str = Query(max_length=24),
        period: Literal["daily"] = "daily",
        start: str | None = Query(default=None, max_length=10),
        end: str | None = Query(default=None, max_length=10),
        indicators: str = Query(default="ma,macd", max_length=32),
        anomalies: bool = False,
        sample: bool = False,
    ):
        try:
            return get_kline(symbol, start, end, indicators, anomalies, sample)
        except ValueError as error:
            raise HTTPException(status_code=422, detail=str(error)) from error
        except NoMarketData as error:
            raise HTTPException(status_code=404, detail=str(error)) from error
        except KlineUnavailable as error:
            raise HTTPException(status_code=502, detail=str(error)) from error

    @app.post("/api/intel/fetch")
    def fetch(request: FetchRequest, accept: str = Header(default="")):
        try:
            code = normalize_stock_code(request.query)
            source = source_key(request.source)
        except ValueError as error:
            raise HTTPException(status_code=422, detail=str(error)) from error
        if PROGRESS_MEDIA_TYPE in accept:
            return StreamingResponse(
                stream_fetch(path, code, source, request.limit), media_type=PROGRESS_MEDIA_TYPE,
                headers={"Cache-Control": "no-store", "X-Accel-Buffering": "no"},
            )
        result = fetch_and_store(path, code, source, request.limit)
        if result["errors"] and not result["sources"]:
            return JSONResponse(status_code=502, content={"detail": ALL_SOURCES_FAILED, **result})
        return result

    @app.get("/api/intel")
    def intel(
        query: str = Query(max_length=24),
        source: str = Query(default="all", max_length=32),
        sort: Literal["time", "hot"] = "time",
        limit: int = Query(default=20, ge=1, le=50),
        offset: int = Query(default=0, ge=0),
    ):
        try:
            code = normalize_stock_code(query)
            key = source_key(source)
        except ValueError as error:
            raise HTTPException(status_code=422, detail=str(error)) from error
        return list_items(path, code, SOURCE_NAMES.get(key), sort, limit, offset)

    return app


app = create_app()
