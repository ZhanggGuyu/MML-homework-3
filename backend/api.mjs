import { lookupMockQuote, mockSymbols, parseSymbol, QuoteError } from './quotes.mjs';

const stockRoute = /^\/api\/stock\/([^/]+)$/;
const fallbackErrorCodes = new Set([
  'QUOTE_NOT_CONFIGURED',
  'QUOTE_PROVIDER_ERROR',
  'QUOTE_RATE_LIMITED',
  'QUOTE_TIMEOUT',
]);

function json(response, status, data) {
  response.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
  });
  response.end(JSON.stringify(data));
}

function error(response, status, code, message) {
  json(response, status, { error: { code, message } });
}

export async function serveApi(request, response, pathname, allowedOrigins, lookupQuote) {
  const origin = request.headers.origin;
  response.setHeader('Vary', 'Origin');

  if (allowedOrigins.has(origin)) {
    response.setHeader('Access-Control-Allow-Origin', origin);
  }

  const stockMatch = stockRoute.exec(pathname);
  if (!(stockMatch || pathname === '/api/stock' || pathname === '/api/stock/' || pathname === '/api/health')) {
    return error(response, 404, 'ROUTE_NOT_FOUND', '接口不存在。');
  }

  if (request.method === 'OPTIONS') {
    response.writeHead(204, { 'Access-Control-Allow-Methods': 'GET, OPTIONS' });
    return response.end();
  }

  if (request.method !== 'GET') {
    response.setHeader('Allow', 'GET, OPTIONS');
    return error(response, 405, 'METHOD_NOT_ALLOWED', '请使用 GET 请求。');
  }

  if (pathname === '/api/health') {
    return json(response, 200, { status: 'ok' });
  }

  if (!stockMatch) {
    return error(response, 400, 'INVALID_SYMBOL', '请输入股票代码。');
  }

  let symbol;
  try {
    symbol = decodeURIComponent(stockMatch[1]).trim().toUpperCase();
  } catch {
    return error(response, 400, 'INVALID_SYMBOL', '股票代码格式不正确。');
  }

  const parsed = parseSymbol(symbol);
  if (!parsed) {
    return error(response, 400, 'INVALID_SYMBOL', '请输入美股或沪深股票代码，例如 AAPL、600519.SH 或 000001.SZ。');
  }

  let quote;
  try {
    quote = await lookupQuote(parsed);
  } catch (failure) {
    if (!(failure instanceof QuoteError)) throw failure;
    if (fallbackErrorCodes.has(failure.code)) {
      const sample = lookupMockQuote(parsed);
      if (sample) return json(response, 200, sample);

      const message = failure.message + ' 可试试模拟示例 ' + mockSymbols.join('、') + '。';
      return error(response, failure.status, failure.code, message);
    }
    return error(response, failure.status, failure.code, failure.message);
  }

  if (!quote) {
    return error(response, 404, 'SYMBOL_NOT_FOUND', `长桥未找到 ${symbol}，请核对股票代码和市场后缀。`);
  }

  return json(response, 200, quote);
}

export function serveApiError(response) {
  error(response, 500, 'INTERNAL_ERROR', '行情服务暂时不可用，请稍后重试。');
}
