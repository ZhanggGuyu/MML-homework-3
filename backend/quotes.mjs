import longbridge from 'longbridge';

const { Config, QuoteContext } = longbridge;
const upstreamTimeoutMs = 7000;
const mockQuotes = new Map([
  ['AAPL.US', { name: '苹果', price: 189.84, change_percent: 1.25, currency: 'USD', exchange: 'NASDAQ' }],
  ['TSLA.US', { name: '特斯拉', price: 175.34, change_percent: -2.18, currency: 'USD', exchange: 'NASDAQ' }],
  ['600519.SH', { name: '贵州茅台', price: 1456.8, change_percent: 0, currency: 'CNY', exchange: 'SSE' }],
  ['000001.SZ', { name: '平安银行', price: 10.68, change_percent: 0.75, currency: 'CNY', exchange: 'SZSE' }],
]);

export const mockSymbols = [...mockQuotes.keys()].map(qualified => qualified.split('.')[0]);

export function lookupMockQuote({ symbol, qualified }) {
  const quote = mockQuotes.get(qualified);
  if (!quote) return null;

  return {
    symbol,
    qualified_symbol: qualified,
    ...quote,
    last_trade_time: null,
    session: null,
    source: 'mock',
  };
}

export class QuoteError extends Error {
  constructor(status, code, message) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

export function parseSymbol(symbol) {
  const us = /^([A-Z]{1,5}(?:[.-][A-Z])?)(?:\.US)?$/.exec(symbol);
  if (us) return { symbol, qualified: us[1] + '.US', market: 'US' };

  const cn = /^(\d{6})(?:\.(SH|SZ))?$/.exec(symbol);
  if (!cn) return null;

  const [, ticker, explicitMarket] = cn;
  const prefix = ticker.slice(0, 2);
  const inferredMarket = { '60': 'SH', '68': 'SH', '00': 'SZ', '30': 'SZ' };
  const market = explicitMarket ?? inferredMarket[prefix];
  return market ? { symbol, qualified: ticker + '.' + market, market } : null;
}

function openQuoteContext() {
  const key = process.env.LONGBRIDGE_APP_KEY?.trim();
  const secret = process.env.LONGBRIDGE_APP_SECRET?.trim();
  const token = process.env.LONGBRIDGE_ACCESS_TOKEN?.trim();
  if (!(key && secret && token)) {
    throw new QuoteError(503, 'QUOTE_NOT_CONFIGURED', '实时行情尚未启用，请配置长桥 OpenAPI 凭证并重启服务。');
  }

  const config = Config.fromApikey(key, secret, token, {
    httpUrl: process.env.LONGBRIDGE_HTTP_URL?.trim() || undefined,
    quoteWsUrl: process.env.LONGBRIDGE_QUOTE_WS_URL?.trim() || undefined,
    enablePrintQuotePackages: false,
    enableOvernight: process.env.LONGBRIDGE_ENABLE_OVERNIGHT === 'true',
  });
  return QuoteContext.new(config);
}

function providerError(error) {
  if (error instanceof QuoteError) return error;

  const detail = String(error?.message ?? '');
  const code = String(error?.code ?? '');
  if (code === '301604' || /\b301604\b/.test(detail)) {
    return new QuoteError(403, 'QUOTE_PERMISSION_DENIED', '长桥账号没有该标的的行情权限。');
  }
  if (code === '301606' || /\b301606\b/.test(detail)) {
    return new QuoteError(503, 'QUOTE_RATE_LIMITED', '行情请求过于频繁，请稍后重试。');
  }
  if (code === '301603' || /\b301603\b/.test(detail)) {
    return new QuoteError(404, 'QUOTE_UNAVAILABLE', '长桥暂未提供该标的的成交报价。');
  }
  if (/\b301600\b/.test(detail) && /symbol.*not found|标的不存在/i.test(detail)) {
    return new QuoteError(404, 'SYMBOL_NOT_FOUND', '长桥未找到该代码，请核对股票代码和市场后缀。');
  }
  return new QuoteError(502, 'QUOTE_PROVIDER_ERROR', '暂时无法获取长桥行情，请检查服务端凭证、权限或网络后重试。');
}

function buildQuote(symbol, quote, info) {
  const candidates = [['regular', quote]];
  if (symbol.market === 'US') {
    candidates.push(
      ['pre', quote.preMarketQuote],
      ['post', quote.postMarketQuote],
      ['overnight', quote.overnightQuote],
    );
  }

  let latest;
  for (const [session, snapshot] of candidates) {
    if (!snapshot) continue;
    const timestamp = snapshot.timestamp?.getTime();
    const price = snapshot.lastDone?.toNumber();
    if (!(timestamp > 0 && Number.isFinite(price) && price > 0)) continue;
    if (!latest || timestamp > latest.timestamp) {
      latest = { session, timestamp, price, previousClose: snapshot.prevClose?.toNumber() };
    }
  }

  if (!latest) {
    throw new QuoteError(404, 'QUOTE_UNAVAILABLE', '长桥暂未提供该标的的成交报价。');
  }
  if (!(info?.currency && info.exchange)) {
    throw new QuoteError(502, 'QUOTE_PROVIDER_ERROR', '长桥返回的标的信息不完整，请稍后重试。');
  }

  const { session, timestamp, price, previousClose } = latest;
  const change = previousClose > 0 ? ((price - previousClose) / previousClose) * 100 : null;
  return {
    symbol: symbol.symbol,
    qualified_symbol: symbol.qualified,
    name: info.nameCn || info.nameEn || symbol.qualified,
    price,
    change_percent: Number.isFinite(change) ? change : null,
    currency: info.currency,
    exchange: info.exchange,
    last_trade_time: new Date(timestamp).toISOString(),
    session,
    source: 'longbridge',
  };
}

export function createLongbridgeLookup({ createContext = openQuoteContext, timeoutMs = upstreamTimeoutMs } = {}) {
  let context;

  async function fetchQuote(symbol) {
    context ??= createContext();
    const quotes = await context.quote([symbol.qualified]);
    const quote = quotes.find(item => item.symbol === symbol.qualified);
    if (!quote) return null;

    const securities = await context.staticInfo([symbol.qualified]);
    const info = securities.find(item => item.symbol === symbol.qualified);
    return buildQuote(symbol, quote, info);
  }

  return async function lookupQuote(symbol) {
    let timer;
    const deadline = new Promise((_, reject) => {
      timer = setTimeout(() => reject(new QuoteError(504, 'QUOTE_TIMEOUT', '长桥行情查询超时，请稍后重试。')), timeoutMs);
    });

    try {
      return await Promise.race([fetchQuote(symbol), deadline]);
    } catch (error) {
      throw providerError(error);
    } finally {
      clearTimeout(timer);
    }
  };
}
