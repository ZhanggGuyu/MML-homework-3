const element = id => document.getElementById(id);
const sourceNames = { eastmoney: '东方财富公告', cninfo: '巨潮资讯' };
const pageSize = 10;
const codeInput = element('stock-code');
const source = element('source');
const sort = element('sort');
const modeButtons = document.querySelectorAll('[data-view]');
const feed = element('items');
let query = codeInput.value;
let offset = 0;
let view = 'clean_content';
let items = [];
let listingRequest;
let fetching = false;

function showStatus(node, message, state = '') {
  node.textContent = message;
  node.dataset.state = state;
  node.hidden = !message;
}

function typedQuery() {
  if (!element('lookup').reportValidity()) return null;
  const value = codeInput.value.trim().toUpperCase();
  if (!/^(?:[0-9]{6}|(?:SH|SZ|BJ)[0-9]{6}|[0-9]{6}\.(?:SH|SZ|BJ))$/.test(value)) {
    showStatus(element('fetch-status'), '请输入 6 位股票代码，例如 600519 或 600519.SH。', 'error');
    codeInput.focus();
    return null;
  }
  return value.replace(/^(SH|SZ|BJ)|\.(SH|SZ|BJ)$/g, '');
}

async function api(path, options) {
  const response = await fetch(path, options);
  const data = await response.json();
  if (!response.ok) throw new Error(typeof data.detail === 'string' ? data.detail : '请求失败，请检查输入后重试。');
  return data;
}

function tag(type, className, content) {
  const node = document.createElement(type);
  node.className = className;
  node.textContent = content;
  return node;
}

function originalLink(item) {
  const title = tag('h3', 'item-title', item.title);
  try {
    const url = new URL(item.url);
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return title;
    const link = tag('a', '', item.title);
    link.href = url.href;
    link.target = '_blank';
    link.rel = 'noopener noreferrer';
    title.replaceChildren(link);
  } catch {
    // An unavailable source URL leaves the title readable as text.
  }
  return title;
}

function renderItems() {
  const expanded = new Set([...feed.querySelectorAll('details[open]')].map(node => node.dataset.id));
  feed.replaceChildren(...items.map(item => {
    const article = document.createElement('article');
    article.className = 'intel-item';
    const meta = tag('div', 'item-meta', '');
    const published = tag('time', '', item.published_at);
    published.dateTime = item.published_at.replace(' ', 'T') + '+08:00';
    meta.append(tag('span', 'source-tag', item.source), published);
    if (sort.value === 'hot') meta.append(tag('span', 'score', '热度 ' + item.score));

    const text = item[view];
    const preview = text.length > 260 ? text.slice(0, 260).trimEnd() + '…' : text;
    const excerpt = tag('p', 'excerpt', preview || '暂无正文');
    const details = document.createElement('details');
    details.dataset.id = item.id;
    details.open = expanded.has(String(item.id));
    details.append(tag('summary', '', '展开全文'), tag('pre', 'document-text', text));
    article.append(meta, originalLink(item), excerpt);
    if (text.length > 260) article.append(details);
    return article;
  }));
}

async function loadItems() {
  listingRequest?.abort();
  const controller = new AbortController();
  listingRequest = controller;
  const params = new URLSearchParams({ query, source: source.value, sort: sort.value, offset, limit: pageSize });
  items = [];
  renderItems();
  element('pagination').hidden = true;
  element('result-count').textContent = '';
  feed.setAttribute('aria-busy', 'true');
  showStatus(element('feed-status'), '正在读取已入库公告…');
  try {
    const data = await api('/api/intel?' + params, { signal: controller.signal });
    if (listingRequest !== controller) return;
    items = data.items;
    renderItems();
    element('result-count').textContent = query + ' · ' + data.total + ' 条';
    showStatus(element('feed-status'), items.length ? '' : '暂无符合条件的公告。可点击「立即抓取」获取数据。');
    element('pagination').hidden = data.total <= pageSize;
    element('previous').disabled = offset === 0;
    element('next').disabled = offset + pageSize >= data.total;
    element('page-number').textContent = (offset / pageSize + 1) + ' / ' + Math.max(1, Math.ceil(data.total / pageSize));
  } catch (error) {
    if (listingRequest === controller) showStatus(element('feed-status'), error.message, 'error');
  } finally {
    if (listingRequest === controller) feed.setAttribute('aria-busy', 'false');
  }
}

function showStats(result) {
  for (const key of ['fetched', 'inserted', 'skipped']) element(key).textContent = result[key];
  const rows = Object.entries(result.sources).map(([key, counts]) =>
    tag('li', '', sourceNames[key] + ' · ' + counts.fetched + ' 条，新增 ' + counts.inserted + ' 条'));
  for (const [key, error] of Object.entries(result.errors)) {
    rows.push(tag('li', 'failed-source', sourceNames[key] + ' · ' + error));
  }
  element('source-status').replaceChildren(...rows);
  element('fetch-stats').hidden = false;
}

function startProgress(code) {
  const rows = new Map();
  const list = element('progress-sources');
  const summary = element('progress-summary');
  const time = element('progress-time');
  const started = performance.now();
  const updateTime = () => { time.textContent = '已用 ' + Math.floor((performance.now() - started) / 1000) + ' 秒'; };
  const timer = setInterval(updateTime, 1000);
  updateTime();
  list.replaceChildren();
  summary.textContent = code + ' · 正在连接抓取服务…';
  element('fetch-progress').hidden = false;

  function update(event) {
    if (event.type === 'start') {
      for (const key of event.sources) {
        const name = sourceNames[key];
        const row = tag('li', '', '');
        const detail = tag('p', 'progress-detail', '等待连接…');
        const bar = document.createElement('progress');
        bar.setAttribute('aria-label', name + '公告正文获取进度');
        bar.setAttribute('aria-describedby', 'progress-detail-' + key);
        detail.id = 'progress-detail-' + key;
        bar.max = event.limit;
        bar.value = 0;
        row.append(tag('span', '', name), bar, detail);
        list.append(row);
        rows.set(key, { row, detail, bar, settled: false });
      }
      summary.textContent = code + ' · 已结束 0/' + rows.size + ' 个来源';
      return;
    }
    if (event.type !== 'source' || !rows.has(event.source)) return;
    const entry = rows.get(event.source);
    const { row, bar, detail } = entry;
    if (Number.isInteger(event.fetched)) bar.value = event.fetched;
    switch (event.stage) {
      case 'connecting':
        detail.textContent = '正在连接…';
        bar.removeAttribute('value');
        break;
      case 'resolving':
        detail.textContent = '正在查询股票代码…';
        break;
      case 'listing':
        detail.textContent = `正在获取第 ${event.page} 页列表 · 正文 ${event.fetched}/${bar.max} 条`;
        break;
      case 'reading':
        detail.textContent = `第 ${event.page} 页已检查 ${event.checked}/${event.candidates} 条 · 正文 ${event.fetched}/${bar.max} 条`;
        break;
      case 'downloaded':
        detail.textContent = `已取得 ${event.fetched} 条正文 · 等待入库`;
        break;
      case 'writing':
        detail.textContent = `正在清洗并入库 ${event.fetched} 条公告…`;
        break;
      case 'done':
        detail.textContent = `完成 · 新增 ${event.inserted} 条，跳过 ${event.skipped} 条`;
        entry.settled = true;
        break;
      case 'failed':
        detail.textContent = '来源暂不可用';
        row.dataset.state = 'error';
        if (!bar.hasAttribute('value')) bar.value = 0;
        entry.settled = true;
        break;
      default:
        return;
    }

    if (entry.settled) {
      const ended = [...rows.values()].filter(item => item.settled).length;
      summary.textContent = code + ' · 已结束 ' + ended + '/' + rows.size + ' 个来源';
    }
  }

  return {
    update,
    stop() {
      clearInterval(timer);
      updateTime();
      for (const { bar } of rows.values()) {
        if (!bar.hasAttribute('value')) bar.value = 0;
      }
      if (rows.size === 0) summary.textContent = code;
    },
  };
}

async function fetchAnnouncements(query, onProgress) {
  const response = await fetch('/api/intel/fetch', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'application/x-ndjson' },
    body: JSON.stringify({ query }),
  });
  if (!response.headers.get('content-type')?.includes('application/x-ndjson')) {
    const data = await response.json().catch(() => null);
    if (!response.ok || !data) throw new Error(data?.detail || data?.error?.message || '抓取请求失败，请稍后重试。');
    element('fetch-progress').hidden = true;
    return data;
  }

  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let pending = '';
  try {
    while (true) {
      const { value, done } = await reader.read();
      pending += decoder.decode(value, { stream: !done });
      const lines = pending.split('\n');
      pending = done ? '' : lines.pop();
      for (const line of lines) {
        if (!line.trim()) continue;
        const event = JSON.parse(line);
        if (event.type === 'complete') return event.result;
        if (event.type === 'error') {
          if (event.result) showStats(event.result);
          throw new Error(event.message);
        }
        onProgress(event);
      }
      if (done) throw new Error('抓取进度连接已断开。');
    }
  } finally {
    reader.releaseLock();
  }
}

element('lookup').addEventListener('submit', async event => {
  event.preventDefault();
  if (fetching) return;
  const selected = typedQuery();
  if (!selected) return;
  const button = element('fetch-button');
  fetching = true;
  button.disabled = true;
  button.textContent = '正在抓取…';
  element('fetch-stats').hidden = true;
  showStatus(element('fetch-status'), '');
  const progress = startProgress(selected);
  try {
    const result = await fetchAnnouncements(selected, progress.update);
    showStats(result);
    const message = Object.keys(result.errors).length ? '部分来源抓取完成' : '抓取完成';
    showStatus(element('fetch-status'), message + ' · ' + selected);
  } catch (error) {
    const message = error instanceof TypeError ? '与抓取服务的连接中断。' : error.message;
    showStatus(element('fetch-status'), message + ' 可继续查看已入库结果。', 'error');
  } finally {
    progress.stop();
    fetching = false;
    button.disabled = false;
    button.textContent = '立即抓取';
    // Preserve a different stock explicitly opened while the fetch was pending.
    if (typedInputStillSelects(selected)) selectQuery(selected);
  }
});

function typedInputStillSelects(code) {
  return codeInput.value.trim().toUpperCase().replace(/^(SH|SZ|BJ)|\.(SH|SZ|BJ)$/g, '') === code;
}

function selectQuery(selected) {
  query = selected;
  offset = 0;
  loadItems();
}

element('stored-button').addEventListener('click', () => {
  const selected = typedQuery();
  if (selected) selectQuery(selected);
});
document.querySelectorAll('[data-code]').forEach(button => {
  button.addEventListener('click', () => {
    codeInput.value = button.dataset.code;
    selectQuery(button.dataset.code);
  });
});
for (const control of [source, sort]) {
  control.addEventListener('change', () => selectQuery(query));
}
for (const button of modeButtons) {
  button.addEventListener('click', () => {
    view = button.dataset.view;
    for (const option of modeButtons) option.setAttribute('aria-pressed', String(option === button));
    renderItems();
  });
}
element('previous').addEventListener('click', () => {
  offset = Math.max(0, offset - pageSize);
  loadItems();
});
element('next').addEventListener('click', () => {
  offset += pageSize;
  loadItems();
});
loadItems();
