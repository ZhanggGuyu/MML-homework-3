import { apiOrigin } from '/config.js';

const byId = id => document.getElementById(id);
const form = byId('lookup');
const input = byId('symbol');
const submit = byId('submit');
const panel = byId('result-panel');
const marketCards = new Map([...document.querySelectorAll('.market-card')].map(card => [card.dataset.symbol, card]));
const fields = {
  symbol: byId('stock-symbol'),
  name: byId('stock-name'),
  price: byId('stock-price'),
  priceLabel: byId('stock-price-label'),
  currency: byId('stock-currency'),
  change: byId('stock-change'),
  direction: byId('stock-direction'),
  source: byId('quote-source'),
  session: byId('quote-session'),
  tradeTime: byId('quote-trade-time'),
  time: byId('quote-time'),
  updates: byId('quote-updates'),
};
const sessions = { regular: '常规时段', pre: '盘前', post: '盘后', overnight: '夜盘' };
const priceFormat = new Intl.NumberFormat('zh-CN', { minimumFractionDigits: 2, maximumFractionDigits: 4 });
const tradeTimeFormat = new Intl.DateTimeFormat('zh-CN', {
  dateStyle: 'short', timeStyle: 'medium', timeZone: 'Asia/Shanghai',
});
const activityTimeFormat = new Intl.DateTimeFormat('zh-CN', {
  hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23', timeZone: 'Asia/Shanghai',
});

const recentQuotes = new Map();
let displayedSymbol;
let displayedQuote;
let refreshTimer;
let request;
let manualPending = false;

function setChange(element, change) {
  element.textContent = change === null ? '—' : (change > 0 ? '+' : '') + change.toFixed(2) + '%';
  element.dataset.direction = change > 0 ? 'gain' : change < 0 ? 'loss' : 'flat';
}

function sourceLabel(data) {
  return data.source === 'mock' ? '模拟数据 · 非实时' : '长桥行情';
}

async function fetchQuote(symbol, signal) {
  const response = await fetch(apiOrigin + '/api/stock/' + encodeURIComponent(symbol), {
    headers: { Accept: 'application/json' },
    signal,
  });
  const data = await response.json();
  if (!response.ok) throw new Error(data?.error?.message || '暂时无法查询该代码，请稍后重试。');

  const live = data?.source === 'longbridge'
    && Number.isFinite(Date.parse(data.last_trade_time)) && Object.hasOwn(sessions, data.session);
  const mock = data?.source === 'mock' && data.last_trade_time === null && data.session === null;
  const valid = typeof data?.symbol === 'string' && typeof data.qualified_symbol === 'string'
    && typeof data.name === 'string' && Number.isFinite(data.price) && data.price > 0
    && (data.change_percent === null || Number.isFinite(data.change_percent))
    && typeof data.currency === 'string' && typeof data.exchange === 'string' && (live || mock);
  if (!valid) throw new Error('行情服务返回了无法识别的数据，请稍后重试。');
  return data;
}

function updateMarketCard(card, data, requestStarted) {
  if (!card || Number(card.dataset.requestStarted || 0) > requestStarted) return;
  card.dataset.requestStarted = requestStarted;
  card.dataset.quoteSource = data.source;
  card.querySelector('[data-price]').textContent = priceFormat.format(data.price);
  setChange(card.querySelector('[data-change]'), data.change_percent);
  card.querySelector('[data-source]').textContent = sourceLabel(data);
}

async function refreshMarket(skipSymbol) {
  const button = byId('refresh-market');
  if (button.disabled) return;
  button.disabled = true;
  byId('market-refresh-label').textContent = '刷新中';
  try {
    for (const [symbol, card] of marketCards) {
      if (symbol === skipSymbol) continue;
      const label = card.querySelector('[data-source]');
      if (!card.dataset.quoteSource) label.textContent = '加载中';
      const requestStarted = performance.now();
      try {
        const data = await fetchQuote(symbol, AbortSignal.timeout(9000));
        updateMarketCard(card, data, requestStarted);
      } catch {
        if (Number(card.dataset.requestStarted || 0) <= requestStarted) {
          label.textContent = card.dataset.quoteSource ? '更新失败 · ' + label.textContent.replace(/^更新失败 · /, '') : '暂不可用';
        }
      }
    }
  } finally {
    button.disabled = false;
    byId('market-refresh-label').textContent = '刷新';
  }
}

function createTextElement(tag, className, content) {
  const element = document.createElement(tag);
  element.className = className;
  element.textContent = content;
  return element;
}

function rememberQuery(data) {
  recentQuotes.delete(data.qualified_symbol);
  recentQuotes.set(data.qualified_symbol, data);
  if (recentQuotes.size > 5) recentQuotes.delete(recentQuotes.keys().next().value);

  const list = byId('recents-list');
  const active = list.contains(document.activeElement) ? document.activeElement.dataset.symbol : undefined;
  list.replaceChildren(...[...recentQuotes.values()].reverse().map(entry => {
    const row = document.createElement('li');
    const button = document.createElement('button');
    button.type = 'button';
    button.dataset.symbol = entry.qualified_symbol;
    button.append(
      createTextElement('span', 'recent-name', entry.name),
      createTextElement('span', 'recent-symbol', entry.qualified_symbol),
    );
    row.append(button);
    return row;
  }));
  if (active) [...list.querySelectorAll('button')].find(button => button.dataset.symbol === active)?.focus({ preventScroll: true });
  byId('recents-empty').hidden = true;
}

function recordActivity(data) {
  const time = new Date();
  const timeElement = createTextElement('time', 'activity-time', activityTimeFormat.format(time));
  timeElement.dateTime = time.toISOString();
  const name = createTextElement('span', 'activity-name', data.name);
  name.append(createTextElement('span', 'activity-symbol', data.qualified_symbol));
  const price = createTextElement('span', 'activity-price', priceFormat.format(data.price) + ' ' + data.currency);
  const change = createTextElement('span', 'change-chip', '');
  setChange(change, data.change_percent);
  const source = createTextElement('span', 'activity-source', sourceLabel(data));
  source.dataset.quoteSource = data.source;
  const row = document.createElement('li');
  row.append(timeElement, name, price, change, source);
  const list = byId('activity-list');
  list.prepend(row);
  if (list.children.length > 6) list.lastElementChild.remove();
  byId('activity-empty').hidden = true;
}

function showQuote(data, refresh, requestStarted) {
  const previous = displayedQuote;
  const mock = data.source === 'mock';
  const change = data.change_percent;
  const direction = change === null ? '暂无参考收盘价' : change > 0 ? '上涨' : change < 0 ? '下跌' : '持平';
  fields.symbol.textContent = data.qualified_symbol;
  fields.name.textContent = data.name;
  fields.price.textContent = priceFormat.format(data.price);
  fields.priceLabel.textContent = mock ? '模拟价格' : '最新成交价';
  fields.currency.textContent = data.currency;
  setChange(fields.change, change);
  fields.direction.textContent = direction;
  fields.source.textContent = sourceLabel(data);
  fields.source.dataset.quoteSource = data.source;
  fields.source.hidden = false;
  fields.session.textContent = mock ? data.exchange : data.exchange + ' · ' + sessions[data.session];
  fields.tradeTime.hidden = mock;
  if (mock) {
    fields.time.removeAttribute('datetime');
    fields.time.textContent = '';
  } else {
    fields.time.dateTime = data.last_trade_time;
    fields.time.textContent = tradeTimeFormat.format(Date.parse(data.last_trade_time));
  }
  fields.updates.textContent = mock ? '长桥恢复后自动切回' : '每 10 秒自动更新';
  byId('quote').hidden = false;
  panel.dataset.state = 'success';

  const marketSymbol = data.qualified_symbol.replace(/\.(US|SH|SZ)$/, '');
  for (const [symbol, card] of marketCards) card.setAttribute('aria-pressed', String(symbol === marketSymbol));
  updateMarketCard(marketCards.get(marketSymbol), data, requestStarted);
  if (!refresh) rememberQuery(data);
  if (!refresh || previous?.source !== data.source || previous.price !== data.price
    || previous.change_percent !== change || previous.last_trade_time !== data.last_trade_time) {
    recordActivity(data);
  }
  if (!refresh || previous?.source !== data.source) {
    byId('query-status').textContent = sourceLabel(data) + '。' + data.name + '，' + fields.price.textContent + '，' + direction + '。';
  }
  displayedQuote = data;
}

function scheduleRefresh() {
  clearTimeout(refreshTimer);
  if (displayedSymbol && !document.hidden && !request) {
    refreshTimer = setTimeout(() => query(displayedSymbol, true), 10000);
  }
}

function errorMessage(error) {
  if (error.name === 'TimeoutError') return '查询超时，请稍后重试。';
  if (error instanceof SyntaxError) return '行情服务返回的数据格式异常，请稍后重试。';
  if (error.name === 'TypeError') return '暂时无法连接行情服务，请确认服务已启动后重试。';
  return error.message || '查询失败，请稍后重试。';
}

async function query(symbol, refresh = false) {
  clearTimeout(refreshTimer);
  request?.abort();
  const controller = new AbortController();
  request = controller;
  const requestStarted = performance.now();
  const timeout = setTimeout(() => controller.abort(new DOMException('查询超时', 'TimeoutError')), 9000);
  if (!refresh) {
    manualPending = true;
    displayedSymbol = undefined;
    panel.dataset.state = 'loading';
    for (const card of marketCards.values()) card.setAttribute('aria-pressed', 'false');
    byId('quote').hidden = true;
    byId('result-error').hidden = true;
    byId('result-loading').hidden = false;
    fields.source.hidden = true;
    submit.disabled = true;
    submit.textContent = '查询中';
    byId('query-status').textContent = '正在查询股票行情。';
  }

  try {
    const data = await fetchQuote(symbol, controller.signal);
    if (request !== controller) return;
    showQuote(data, refresh, requestStarted);
    displayedSymbol = symbol;
  } catch (error) {
    if (request !== controller) return;
    if (refresh) {
      panel.dataset.state = 'stale';
      fields.updates.textContent = '自动更新失败，显示上次成功结果';
    } else {
      const message = errorMessage(error);
      panel.dataset.state = 'error';
      byId('result-error').hidden = false;
      byId('error-text').textContent = message;
      byId('query-status').textContent = message;
      const card = marketCards.get(symbol);
      if (card && !card.dataset.quoteSource) card.querySelector('[data-source]').textContent = '暂不可用';
    }
  } finally {
    clearTimeout(timeout);
    if (request === controller) {
      request = undefined;
      manualPending = false;
      submit.disabled = false;
      submit.textContent = '查询';
      byId('result-loading').hidden = true;
      scheduleRefresh();
    }
  }
}

function clearInputError() {
  input.removeAttribute('aria-invalid');
  byId('input-error').textContent = '';
}

form.addEventListener('submit', event => {
  event.preventDefault();
  if (manualPending) return;
  const symbol = input.value.trim().toUpperCase();
  if (!symbol) {
    input.setAttribute('aria-invalid', 'true');
    byId('input-error').textContent = '请输入股票代码。';
    byId('query-status').textContent = '请输入股票代码。';
    input.focus();
    return;
  }
  clearInputError();
  query(symbol);
});

input.addEventListener('input', () => {
  if (input.value.trim()) clearInputError();
});

document.addEventListener('click', event => {
  const button = event.target.closest('button[data-symbol]');
  if (!button || manualPending) return;
  input.value = button.dataset.symbol;
  form.requestSubmit();
  const heading = byId('lookup-title');
  const rect = heading.getBoundingClientRect();
  if (rect.top < 0 || rect.bottom + 96 > window.innerHeight) heading.scrollIntoView({ block: 'start' });
});

byId('refresh-market').addEventListener('click', () => refreshMarket());
document.addEventListener('visibilitychange', scheduleRefresh);

const defaultSymbol = marketCards.keys().next().value;
marketCards.get(defaultSymbol).querySelector('[data-source]').textContent = '加载中';
input.value = defaultSymbol;
query(defaultSymbol);
refreshMarket(defaultSymbol);
