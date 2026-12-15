'use strict';

const byId = id => document.getElementById(id);
const lookup = byId('lookup');
const chartElement = byId('chart');
const market = byId('market');
const feedback = byId('feedback');
const ma = byId('ma');
const macd = byId('macd');
const spikes = byId('spikes');
const colors = { up: '#ed6682', down: '#40b88a', grid: '#3b3046', axis: '#baaac7', cursor: '#e6c589' };
const averages = [
  ['ma5', 'MA5', '#f1cb82'], ['ma10', 'MA10', '#c69bf3'],
  ['ma20', 'MA20', '#70c6ec'], ['ma60', 'MA60', '#e395c2'],
];
const macdLines = [['macd_dif', 'DIF', '#f1cb82'], ['macd_dea', 'DEA', '#c69bf3']];
const sources = { akshare_eastmoney: '东方财富', akshare_tencent: '腾讯证券' };
const stockNames = { '600519': '贵州茅台', '000001': '平安银行', '300750': '宁德时代' };
const price = new Intl.NumberFormat('zh-CN', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const shares = new Intl.NumberFormat('zh-CN');
let items = [];
let chart;
let request;

function setFeedback(message, state = '') {
  feedback.textContent = message;
  feedback.dataset.state = state;
  feedback.hidden = !message;
}

function readBar(index) {
  const bar = items[index];
  if (!bar) return;
  const previous = items[index - 1];
  const change = previous ? (bar.close / previous.close - 1) * 100 : null;
  byId('reading-date').textContent = bar.date + ' 收盘';
  for (const key of ['open', 'high', 'low', 'close']) byId(key).textContent = price.format(bar[key]);
  byId('volume').textContent = shares.format(bar.volume);
  byId('change').textContent = change === null ? '—' : (change > 0 ? '+' : '') + change.toFixed(2) + '%';
  byId('change').dataset.change = change > 0 ? 'up' : change < 0 ? 'down' : '';
}

function priceColor(bar) {
  return bar.close >= bar.open ? colors.up : colors.down;
}

function compactVolume(value) {
  if (value >= 100000000) return (value / 100000000).toFixed(1) + '亿';
  if (value >= 10000) return (value / 10000).toFixed(0) + '万';
  return shares.format(value);
}

function tooltip(entries) {
  const bar = items[entries[0]?.dataIndex];
  if (!bar) return '';
  const lines = [
    bar.date,
    '开 ' + price.format(bar.open) + '    高 ' + price.format(bar.high),
    '低 ' + price.format(bar.low) + '    收 ' + price.format(bar.close),
    '成交量 ' + shares.format(bar.volume) + ' 股',
  ];
  if (ma.checked) {
    for (const group of [averages.slice(0, 2), averages.slice(2)]) {
      const entries = group.filter(([key]) => bar[key] != null).map(([key, name]) => name + ' ' + price.format(bar[key]));
      if (entries.length) lines.push(entries.join('   '));
    }
  }
  if (macd.checked && bar.macd_bar != null) {
    lines.push('DIF ' + bar.macd_dif + '   DEA ' + bar.macd_dea + '   MACD ' + bar.macd_bar);
  }
  if (spikes.checked && bar.volume_spike) lines.push('成交量超过前 5 个交易日日均量的 2 倍');
  return lines.join('\n');
}

function lineSeries(definition, axis) {
  const [key, name, color] = definition;
  return {
    name, type: 'line', xAxisIndex: axis, yAxisIndex: axis, data: items.map(item => item[key]),
    showSymbol: false, lineStyle: { color, width: 1.2 }, itemStyle: { color },
  };
}

function renderLegend() {
  const definitions = [
    ...(ma.checked ? averages : []),
    ...(macd.checked ? macdLines : []),
    ...(spikes.checked ? [['volume_spike', '放量', '#f1cb82']] : []),
  ];
  byId('legend').replaceChildren(...definitions.map(([, name, color]) => {
    const label = document.createElement('span');
    const swatch = document.createElement('i');
    swatch.style.setProperty('--series-color', color);
    label.append(swatch, name);
    return label;
  }));
}

function renderChart(previousZoom) {
  chartElement.dataset.macd = String(macd.checked);
  chart.resize();
  renderLegend();
  const dates = items.map(item => item.date);
  const indexes = macd.checked ? [0, 1, 2] : [0, 1];
  const side = { left: chart.getWidth() < 550 ? 49 : 63, right: 19 };
  const volumeBottom = macd.checked ? 185 : 59;
  const grid = [
    { ...side, top: 27, bottom: volumeBottom + 110 },
    { ...side, height: 81, bottom: volumeBottom },
    ...(macd.checked ? [{ ...side, height: 92, bottom: 59 }] : []),
  ];
  const zoom = {
    xAxisIndex: indexes, start: previousZoom?.start ?? (100 * Math.max(0, dates.length - 96) / Math.max(1, dates.length - 1)),
    end: previousZoom?.end ?? 100,
  };
  const candlesticks = {
    name: '日 K', type: 'candlestick',
    data: items.map(({ open, close, low, high }) => [open, close, low, high]),
    itemStyle: { color: colors.up, borderColor: colors.up, color0: colors.down, borderColor0: colors.down },
  };
  if (spikes.checked) {
    candlesticks.markPoint = {
      symbol: 'pin', symbolSize: 27, symbolOffset: [0, -4], label: { show: false },
      itemStyle: { color: '#f1cb82' },
      data: items.filter(item => item.volume_spike).map(item => ({ name: '放量', coord: [item.date, item.high] })),
    };
  }
  const series = [
    candlesticks,
    ...(ma.checked ? averages.map(definition => lineSeries(definition, 0)) : []),
    {
      name: '成交量', type: 'bar', xAxisIndex: 1, yAxisIndex: 1, barMaxWidth: 12,
      data: items.map(item => ({ value: item.volume, itemStyle: { color: priceColor(item) } })),
    },
  ];
  if (macd.checked) {
    series.push({
      name: 'MACD 柱', type: 'bar', xAxisIndex: 2, yAxisIndex: 2, barMaxWidth: 12,
      data: items.map(item => item.macd_bar === null ? null : {
        value: item.macd_bar, itemStyle: { color: item.macd_bar >= 0 ? colors.up : colors.down },
      }),
    }, ...macdLines.map(definition => lineSeries(definition, 2)));
  }
  chart.setOption({
    animation: false,
    grid,
    axisPointer: { link: [{ xAxisIndex: indexes }], lineStyle: { color: colors.cursor } },
    tooltip: {
      trigger: 'axis', renderMode: 'richText', confine: true, formatter: tooltip,
      axisPointer: { type: 'cross', snap: true, crossStyle: { color: colors.cursor }, label: { backgroundColor: '#553b65' } },
      backgroundColor: '#21192b', borderColor: '#68507d', textStyle: { color: '#f6eff9', fontSize: 11 },
    },
    xAxis: indexes.map(index => ({
      type: 'category', gridIndex: index, data: dates,
      axisLabel: { show: index === indexes.at(-1), color: colors.axis, hideOverlap: true, formatter: value => value.slice(2) },
      axisLine: { lineStyle: { color: colors.grid } }, axisTick: { show: false },
      axisPointer: { label: { show: index === indexes.at(-1) } },
    })),
    yAxis: indexes.map(index => ({
      type: 'value', gridIndex: index, scale: index === 0, splitNumber: index === 0 ? 5 : 2,
      name: ['价格（元）', '成交量（股）', 'MACD'][index],
      nameTextStyle: { color: colors.axis, fontSize: 10 }, nameGap: 6,
      axisLabel: { color: colors.axis, fontSize: 10, formatter: index === 1 ? compactVolume : '{value}' },
      splitLine: { lineStyle: { color: colors.grid } },
    })),
    dataZoom: [
      { ...zoom, type: 'inside', zoomOnMouseWheel: true, moveOnMouseMove: true, moveOnMouseWheel: false },
      {
        ...zoom, type: 'slider', height: 20, bottom: 8,
        backgroundColor: '#110d19', fillerColor: '#b28ac34d', borderColor: '#59446b',
        handleStyle: { color: '#d9b4f3', borderColor: '#765689' }, textStyle: { color: colors.axis },
      },
    ],
    series,
  }, { notMerge: true });
}

function initChart() {
  chart = window.echarts.init(chartElement);
  new ResizeObserver(() => {
    if (!market.hidden) chart.resize();
  }).observe(chartElement);
  chart.on('updateAxisPointer', event => {
    const axis = event.axesInfo?.find(info => info.axisDim === 'x');
    if (axis) {
      const index = typeof axis.value === 'number' ? axis.value : items.findIndex(item => item.date === axis.value);
      readBar(index);
    }
  });
  chart.getZr().on('globalout', () => readBar(items.length - 1));
}

lookup.addEventListener('submit', async event => {
  event.preventDefault();
  const submission = Object.fromEntries(new FormData(lookup));
  if (submission.start > submission.end) {
    setFeedback('开始日期不能晚于结束日期。', 'error');
    return;
  }
  if (!window.echarts) {
    setFeedback('图表组件未加载，请确认项目依赖已安装后刷新。', 'error');
    return;
  }
  request?.abort();
  const controller = new AbortController();
  request = controller;
  const submit = byId('submit');
  submit.disabled = true;
  submit.textContent = '查询中…';
  market.hidden = true;
  setFeedback('正在获取 ' + submission.symbol + ' 的日线行情…');
  try {
    const params = new URLSearchParams({ ...submission, period: 'daily', indicators: 'ma,macd', anomalies: 'true' });
    const response = await fetch('/api/kline?' + params, { signal: controller.signal });
    const result = await response.json().catch(() => null);
    if (request !== controller) return;
    if (!response.ok) throw new Error(typeof result?.detail === 'string' ? result.detail : '行情请求未能完成，请稍后重试。');
    if (!result?.items?.length) throw new Error('没有取得可绘制的日线数据。');
    items = result.items;
    const first = items[0];
    const last = items.at(-1);
    const name = stockNames[result.symbol];
    byId('chart-title').textContent = name ? name + ' ' + result.symbol : result.symbol;
    byId('caption').textContent = first.date + ' 至 ' + last.date + ' · ' + items.length + ' 个交易日 · 前复权日线';
    const source = byId('data-source');
    source.dataset.snapshot = String(result.snapshot);
    source.textContent = (result.snapshot ? '本地行情快照 · ' : '在线数据 · ') + (sources[result.source] ?? 'AKShare');
    market.hidden = false;
    if (!chart) initChart();
    renderChart();
    readBar(items.length - 1);
    setFeedback(result.snapshot ? '在线来源暂不可用，当前展示已保存的真实日线快照。' : '');
  } catch (error) {
    if (request !== controller) return;
    market.hidden = true;
    setFeedback(error instanceof TypeError ? '无法连接行情服务，请稍后重试。' : error.message, 'error');
  } finally {
    if (request === controller) {
      submit.disabled = false;
      submit.textContent = '查询日线';
    }
  }
});

for (const button of document.querySelectorAll('[data-symbol]')) {
  button.addEventListener('click', () => {
    byId('symbol').value = button.dataset.symbol;
    lookup.requestSubmit();
  });
}
for (const control of [ma, macd, spikes]) {
  control.addEventListener('change', () => renderChart(chart.getOption().dataZoom[0]));
}
byId('full-range').addEventListener('click', () => chart.dispatchAction({ type: 'dataZoom', start: 0, end: 100 }));

const today = new Intl.DateTimeFormat('sv-SE', { timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit' })
  .format(new Date());
byId('end').value = today;
byId('start').value = new Date(Date.parse(today) - 365 * 86400000).toISOString().slice(0, 10);
lookup.requestSubmit();
