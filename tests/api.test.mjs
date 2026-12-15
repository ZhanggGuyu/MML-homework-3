import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, rmdir } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import longbridge from 'longbridge';
import { createLongbridgeLookup, QuoteError } from '../backend/quotes.mjs';
import { createApp } from '../server.mjs';

const allowedFrontendOrigin = 'http://127.0.0.1:5173';
const tradeTime = '2026-10-20T15:20:00.000Z';
const afterHoursTime = '2026-10-20T20:35:00.000Z';
const { Decimal } = longbridge;
const sampleQuote = {
  timestamp: new Date(tradeTime),
  lastDone: new Decimal('110'),
  prevClose: new Decimal('100'),
};
const records = new Map([
  ['AAPL.US', {
    ...sampleQuote,
    staticInfo: { nameEn: 'Apple Inc.', currency: 'USD', exchange: 'NASDAQ' },
  }],
  ['TSLA.US', {
    ...sampleQuote,
    postMarketQuote: {
      timestamp: new Date(afterHoursTime),
      lastDone: new Decimal('99'),
      prevClose: new Decimal('110'),
    },
    staticInfo: { nameEn: 'Tesla, Inc.', currency: 'USD', exchange: 'NASDAQ' },
  }],
  ['600519.SH', {
    ...sampleQuote,
    prevClose: new Decimal('0'),
    staticInfo: { nameCn: '贵州茅台', currency: 'CNY', exchange: 'SSE' },
  }],
  ['000001.SZ', {
    ...sampleQuote,
    staticInfo: { nameCn: '平安银行', currency: 'CNY', exchange: 'SZSE' },
  }],
]);
const quoteOverrides = new Map();
const lookupQuote = createLongbridgeLookup({
  timeoutMs: 100,
  createContext: () => ({
    async quote([symbol]) {
      const override = quoteOverrides.get(symbol);
      if (override) return override();
      if (symbol === 'TIME.US') return new Promise(() => {});
      if (symbol === 'DENY.US') throw new Error('no access (301604)');
      if (symbol === 'FAIL.US') throw new Error('private upstream error details');
      const record = records.get(symbol);
      return record ? [{ symbol, ...record }] : [];
    },
    async staticInfo([symbol]) {
      return [{ symbol, ...records.get(symbol).staticInfo }];
    },
  }),
});
const server = createApp({ allowedOrigins: [allowedFrontendOrigin], lookupQuote });

await new Promise((resolve, reject) => {
  server.once('error', reject);
  server.listen(0, '127.0.0.1', resolve);
});

const baseUrl = 'http://127.0.0.1:' + server.address().port;
let passed = 0;
let failed = 0;

async function check(label, verify) {
  try {
    await verify();
    console.log('PASS ' + label);
    passed += 1;
  } catch (error) {
    console.error('FAIL ' + label, error.stack);
    failed += 1;
  }
}

try {
  const expectedQuotes = [
    { symbol: 'AAPL', qualified_symbol: 'AAPL.US', name: 'Apple Inc.', price: 110, change_percent: 10, currency: 'USD', exchange: 'NASDAQ', session: 'regular', last_trade_time: tradeTime },
    { symbol: 'TSLA.US', qualified_symbol: 'TSLA.US', name: 'Tesla, Inc.', price: 99, change_percent: -10, currency: 'USD', exchange: 'NASDAQ', session: 'post', last_trade_time: afterHoursTime },
    { symbol: '600519', qualified_symbol: '600519.SH', name: '贵州茅台', price: 110, change_percent: null, currency: 'CNY', exchange: 'SSE', session: 'regular', last_trade_time: tradeTime },
    { symbol: '600519.SH', qualified_symbol: '600519.SH', name: '贵州茅台', currency: 'CNY', exchange: 'SSE' },
    { symbol: '000001', qualified_symbol: '000001.SZ', name: '平安银行', currency: 'CNY', exchange: 'SZSE' },
    { symbol: '000001.SZ', qualified_symbol: '000001.SZ', name: '平安银行', currency: 'CNY', exchange: 'SZSE' },
  ];

  for (const expected of expectedQuotes) {
    await check('normalizes upstream quote ' + expected.symbol, async () => {
      const response = await fetch(baseUrl + '/api/stock/' + expected.symbol);
      const actual = await response.json();

      assert.equal(response.status, 200);
      for (const [key, value] of Object.entries(expected)) {
        assert.equal(actual[key], value);
      }
      assert.equal(actual.source, 'longbridge');
      assert.equal(response.headers.get('cache-control'), 'no-store');
      assert.match(response.headers.get('content-type'), /^application\/json/);
    });
  }

  await check('lowercase code and URL-encoded whitespace', async () => {
    const response = await fetch(baseUrl + '/api/stock/%20aapl%20');
    const result = await response.json();

    assert.equal(response.status, 200);
    assert.equal(result.symbol, 'AAPL');
  });

  await check('unknown quote returns helpful error', async () => {
    const response = await fetch(baseUrl + '/api/stock/ZZZZZ');
    const result = await response.json();

    assert.equal(response.status, 404);
    assert.equal(result.error.code, 'SYMBOL_NOT_FOUND');
    assert.match(result.error.message, /ZZZZZ/);
  });

  await check('invalid symbol returns HTTP 400', async () => {
    const response = await fetch(baseUrl + '/api/stock/%24%3Cscript%3E');
    const result = await response.json();

    assert.equal(response.status, 400);
    assert.equal(result.error.code, 'INVALID_SYMBOL');
    assert.ok(result.error.message);
  });

  await check('does not guess the market for an ambiguous six-digit code', async () => {
    const response = await fetch(baseUrl + '/api/stock/399001');
    assert.equal(response.status, 400);
  });

  for (const [symbol, status, code] of [
    ['DENY', 403, 'QUOTE_PERMISSION_DENIED'],
    ['FAIL', 502, 'QUOTE_PROVIDER_ERROR'],
    ['TIME', 504, 'QUOTE_TIMEOUT'],
  ]) {
    await check('handles upstream error ' + code, async () => {
      const response = await fetch(baseUrl + '/api/stock/' + symbol);
      assert.equal(response.status, status);
      const result = await response.json();
      assert.equal(result.error.code, code);
      assert.doesNotMatch(result.error.message, /private upstream/);
    });
  }

  for (const [symbol, qualified, price, override] of [
    ['AAPL', 'AAPL.US', 189.84, () => { throw new Error('connection reset'); }],
    ['TSLA.US', 'TSLA.US', 175.34, () => new Promise(() => {})],
    ['600519.SH', '600519.SH', 1456.8, () => { throw new QuoteError(503, 'QUOTE_NOT_CONFIGURED', 'missing configuration'); }],
    ['000001', '000001.SZ', 10.68, () => { throw new Error('rate limited (301606)'); }],
  ]) {
    await check('returns marked mock fallback for ' + symbol, async () => {
      quoteOverrides.set(qualified, override);
      try {
        const response = await fetch(baseUrl + '/api/stock/' + symbol);
        assert.equal(response.status, 200);
        assert.equal(response.headers.get('cache-control'), 'no-store');
        const result = await response.json();
        assert.equal(result.symbol, symbol);
        assert.equal(result.qualified_symbol, qualified);
        assert.equal(result.price, price);
        assert.equal(result.source, 'mock');
        assert.equal(result.last_trade_time, null);
        assert.equal(result.session, null);
      } finally {
        quoteOverrides.delete(qualified);
      }
    });
  }

  await check('uses live prices again when the provider recovers', async () => {
    const response = await fetch(baseUrl + '/api/stock/AAPL');
    assert.equal(response.status, 200);
    const result = await response.json();
    assert.equal(result.source, 'longbridge');
    assert.equal(result.price, 110);
  });

  await check('keeps a provider permission error for a fallback symbol', async () => {
    quoteOverrides.set('AAPL.US', () => { throw new Error('no access (301604)'); });
    try {
      const response = await fetch(baseUrl + '/api/stock/AAPL');
      assert.equal(response.status, 403);
      assert.equal((await response.json()).error.code, 'QUOTE_PERMISSION_DENIED');
    } finally {
      quoteOverrides.delete('AAPL.US');
    }
  });

  await check('lists mock samples when the unavailable symbol has no mock data', async () => {
    const response = await fetch(baseUrl + '/api/stock/FAIL');
    assert.equal(response.status, 502);
    const result = await response.json();
    assert.equal(result.error.code, 'QUOTE_PROVIDER_ERROR');
    assert.match(result.error.message, /模拟示例 AAPL、TSLA、600519、000001/);
  });

  await check('unsupported method returns 405 and supported-method header', async () => {
    const response = await fetch(baseUrl + '/api/stock/AAPL', { method: 'POST' });
    const result = await response.json();

    assert.equal(response.status, 405);
    assert.equal(response.headers.get('allow'), 'GET, OPTIONS');
    assert.equal(result.error.code, 'METHOD_NOT_ALLOWED');
  });

  await check('health check and frontend resources load', async () => {
    const routes = [
      ['/api/health', /"status":"ok"/],
      ['/', /股票行情/],
      ['/styles.css', /color-scheme:\s*dark/],
      ['/app.js', /api\/stock/],
      ['/config.js', /export const apiOrigin/],
    ];

    for (const [path, expectedContent] of routes) {
      const response = await fetch(baseUrl + path);
      assert.equal(response.status, 200, path);
      assert.match(await response.text(), expectedContent, path);
    }
  });

  await check('CORS allows the explicitly configured frontend origin', async () => {
    const response = await fetch(baseUrl + '/api/stock/AAPL', {
      headers: { Origin: allowedFrontendOrigin },
    });

    assert.equal(response.status, 200);
    assert.equal(
      response.headers.get('access-control-allow-origin'),
      allowedFrontendOrigin,
    );
    assert.equal(response.headers.get('vary'), 'Origin');
  });

  await check('CORS preflight permits the GET method', async () => {
    const response = await fetch(baseUrl + '/api/stock/AAPL', {
      method: 'OPTIONS',
      headers: {
        Origin: allowedFrontendOrigin,
        'Access-Control-Request-Method': 'GET',
      },
    });

    assert.equal(response.status, 204);
    assert.equal(
      response.headers.get('access-control-allow-origin'),
      allowedFrontendOrigin,
    );
    assert.match(response.headers.get('access-control-allow-methods'), /GET/);
  });

  await check('forwards K-line and streamed announcements over a local socket', async () => {
    const windows = process.platform === 'win32';
    const directory = windows ? undefined : await mkdtemp(join(tmpdir(), 'stock-test-'));
    const socket = windows ? '\\\\.\\pipe\\stock-lookup-' + randomUUID() : join(directory, 'backend.sock');
    let releaseStream;
    const finishStream = new Promise(resolve => { releaseStream = resolve; });
    const upstream = createServer(async (request, response) => {
      if (request.method === 'GET') {
        response.writeHead(200, { 'Content-Type': 'application/json' });
        response.end(JSON.stringify({ path: request.url }));
        return;
      }
      let body = '';
      for await (const chunk of request.setEncoding('utf8')) body += chunk;
      response.writeHead(200, { 'Content-Type': 'application/x-ndjson', 'Access-Control-Allow-Origin': '*' });
      response.write(JSON.stringify({ accept: request.headers.accept, body }) + '\n');
      await finishStream;
      response.end('{"type":"complete"}\n');
    });
    const proxy = createApp({ intelSocket: socket, lookupQuote });
    const close = instance => new Promise(resolve => {
      instance.close(resolve);
      instance.closeAllConnections();
    });
    try {
      await once(upstream.listen(socket), 'listening');
      await once(proxy.listen(0, '127.0.0.1'), 'listening');
      const origin = 'http://127.0.0.1:' + proxy.address().port;
      const line = await fetch(origin + '/api/kline?symbol=600519');
      assert.deepEqual(await line.json(), { path: '/api/kline?symbol=600519' });

      const requestBody = '{"query":"600519"}';
      const intel = await fetch(origin + '/api/intel/fetch', {
        method: 'POST', body: requestBody, signal: AbortSignal.timeout(5000),
        headers: { Accept: 'application/x-ndjson', 'Content-Type': 'application/json' },
      });
      assert.equal(intel.headers.get('content-type'), 'application/x-ndjson');
      assert.equal(intel.headers.get('access-control-allow-origin'), '*');
      const reader = intel.body.getReader();
      const decoder = new TextDecoder();
      const first = await reader.read();
      assert.equal(first.done, false);
      assert.deepEqual(JSON.parse(decoder.decode(first.value)), {
        accept: 'application/x-ndjson', body: requestBody,
      });
      releaseStream();
      const last = await reader.read();
      assert.deepEqual(JSON.parse(decoder.decode(last.value)), { type: 'complete' });
      assert.equal((await reader.read()).done, true);

      await close(upstream);
      const unavailable = await fetch(origin + '/api/kline?symbol=600519');
      assert.equal(unavailable.status, 503);
      await unavailable.json();
    } finally {
      releaseStream();
      if (proxy.listening) await close(proxy);
      if (upstream.listening) await close(upstream);
      if (directory) await rmdir(directory);
    }
  });
} finally {
  await new Promise((resolve) => server.close(resolve));
  console.log('\n' + passed + ' passed, ' + failed + ' failed');
}

if (failed > 0) process.exitCode = 1;
