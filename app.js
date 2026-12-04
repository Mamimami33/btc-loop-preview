'use strict';
/* BTC自己改善ループ 実現在プレビュー
   ブラウザが bitbank 公開API を直接取得し、MAクロスのペーパー売買を表示する。
   実資金は一切扱わない。ポーリングはページを開いている間だけ。 */
const API = 'https://public.bitbank.cc/btc_jpy';
const START_CASH = 100000;
const FEE = 0.0012;           // 0.12% / 回（シミュレーション前提）
const MA_FAST = 12, MA_SLOW = 48;
const DISPLAY_BARS = 160;
const SIM_BARS = 500;

const TFS = [
  { id:'1min',   label:'1分',  period:60e3,        mode:'days',  count:1 },
  { id:'5min',   label:'5分',  period:300e3,       mode:'days',  count:2 },
  { id:'15min',  label:'15分', period:900e3,       mode:'days',  count:4 },
  { id:'30min',  label:'30分', period:1800e3,      mode:'days',  count:7 },
  { id:'1hour',  label:'1時間', period:3600e3,     mode:'days',  count:14 },
  { id:'4hour',  label:'4時間', period:14400e3,    mode:'days',  count:30 },
  { id:'1day',   label:'日足', period:86400e3,     mode:'years', count:2 },
  { id:'1week',  label:'週足', period:604800e3,    mode:'years', count:3 },
  { id:'1month', label:'月足', period:2592000e3,   mode:'years', count:6 },
];

const state = {
  tf: TFS[4],                 // 既定は1時間足
  candles: [],                // {ts,o,h,l,c,v}
  ticker: null,
  sim: null,                  // {cash, btc, entryPrice, entryTs, realized, trades:[{ts,side,price,idx}]}
  knownTrades: new Set(),
  loadedOnce: false,
  loadToken: 0,
  pulse: null,                // {idx, side, start}
  disp: { equity: START_CASH, cash: START_CASH, btcVal: 0 },
};

const $ = id => document.getElementById(id);
const fmtJPY = n => '¥' + Math.round(n).toLocaleString('ja-JP');
const fmtPct = n => (n >= 0 ? '+' : '') + n.toFixed(2) + '%';
const fmtTime = ts => new Date(ts).toLocaleString('ja-JP', { timeZone:'Asia/Tokyo', month:'numeric', day:'numeric', hour:'2-digit', minute:'2-digit' });
const fmtDay = ts => new Date(ts).toLocaleString('ja-JP', { timeZone:'Asia/Tokyo', year:'numeric', month:'numeric', day:'numeric' });
const sleep = ms => new Promise(r => setTimeout(r, ms));

/* ---------- API ---------- */
async function fetchJSON(url){
  const r = await fetch(url);
  if (!r.ok) throw new Error('HTTP ' + r.status);
  const j = await r.json();
  if (j.success !== 1) throw new Error('API error');
  return j.data;
}
async function fetchTicker(){
  return fetchJSON(API + '/ticker');
}
function bucketKeys(tf, latestOnly){
  const keys = [];
  const now = Date.now();
  if (tf.mode === 'days'){
    const n = latestOnly ? 1 : tf.count;
    for (let i = n - 1; i >= 0; i--){
      const d = new Date(now - i * 86400e3);
      keys.push(String(d.getUTCFullYear()) + String(d.getUTCMonth()+1).padStart(2,'0') + String(d.getUTCDate()).padStart(2,'0'));
    }
  } else {
    const y = new Date(now).getUTCFullYear();
    const n = latestOnly ? 1 : tf.count;
    for (let i = n - 1; i >= 0; i--) keys.push(String(y - i));
  }
  return keys;
}
async function fetchCandles(tf, latestOnly){
  const out = new Map();
  for (const key of bucketKeys(tf, latestOnly)){
    try {
      const data = await fetchJSON(`${API}/candlestick/${tf.id}/${key}`);
      const cs = (data.candlestick || [])[0];
      if (cs && cs.ohlcv) for (const b of cs.ohlcv)
        out.set(b[5], { ts:b[5], o:+b[0], h:+b[1], l:+b[2], c:+b[3], v:+b[4] });
    } catch(e) { /* バケットが無い日は読み飛ばす */ }
    if (!latestOnly) await sleep(70); // 負荷配慮: 連続取得の間隔
  }
  return [...out.values()].sort((a,b) => a.ts - b.ts);
}

/* ---------- シミュレーション ---------- */
function sma(arr, i, n){
  if (i < n - 1) return null;
  let s = 0; for (let k = i - n + 1; k <= i; k++) s += arr[k].c;
  return s / n;
}
function runSim(candles){
  const bars = candles.slice(-SIM_BARS);
  let cash = START_CASH, btc = 0, entryPrice = null, entryTs = null, realized = 0;
  const trades = [];
  let prevDiff = null;
  for (let i = 0; i < bars.length; i++){
    const f = sma(bars, i, MA_FAST), s = sma(bars, i, MA_SLOW);
    if (f === null || s === null) continue;
    const diff = f - s;
    if (prevDiff !== null){
      if (prevDiff <= 0 && diff > 0 && btc === 0){           // ゴールデンクロス → 買い
        const p = bars[i].c;
        btc = cash * (1 - FEE) / p; entryPrice = p; entryTs = bars[i].ts;
        trades.push({ ts: bars[i].ts, side:'buy', price:p, idx: candles.length - bars.length + i });
        cash = 0;
      } else if (prevDiff >= 0 && diff < 0 && btc > 0){      // デッドクロス → 売り
        const p = bars[i].c;
        const proceeds = btc * p * (1 - FEE);
        trades.push({ ts: bars[i].ts, side:'sell', price:p, idx: candles.length - bars.length + i, proceeds });
        cash = proceeds; btc = 0; entryPrice = null; entryTs = null;
      }
    }
    prevDiff = diff;
  }
  // 実現損益は売買ペアから再計算（買いコストは直前の全額）
  realized = 0; let lastBuyCost = 0, cashTrack = START_CASH;
  for (const t of trades){
    if (t.side === 'buy'){ lastBuyCost = cashTrack; }
    else { realized += t.proceeds - lastBuyCost; cashTrack = t.proceeds; }
  }
  return { cash, btc, entryPrice, entryTs, realized, trades, bars };
}
function liveEquity(sim, last){
  if (!sim) return START_CASH;
  if (sim.btc > 0 && last) return sim.btc * last * (1 - FEE);
  return sim.cash;
}

/* ---------- 表示: ティッカー ---------- */
let lastShownPrice = null;
function renderTicker(){
  const t = state.ticker; if (!t) return;
  const last = +t.last;
  const el = $('lastPrice');
  el.textContent = fmtJPY(last);
  if (lastShownPrice !== null && last !== lastShownPrice){
    el.classList.remove('flash-up','flash-down'); void el.offsetWidth;
    el.classList.add(last > lastShownPrice ? 'flash-up' : 'flash-down');
  }
  lastShownPrice = last;
  $('priceTime') .textContent = new Date(+t.timestamp).toLocaleString('ja-JP', { timeZone:'Asia/Tokyo', hour:'2-digit', minute:'2-digit', second:'2-digit' }) + ' 時点';
  const open = +t.open, chg = (last - open) / open * 100;
  const c = $('chg24'); c.textContent = fmtPct(chg); c.className = 'tick-val ' + (chg >= 0 ? 'up' : 'down');
  $('high24').textContent = fmtJPY(+t.high);
  $('low24').textContent = fmtJPY(+t.low);
  $('vol24').textContent = (+t.vol).toLocaleString('ja-JP', { maximumFractionDigits: 2 }) + ' BTC';
  $('spread').textContent = fmtJPY(+t.sell) + ' / ' + fmtJPY(+t.buy);
}

/* ---------- 表示: ポジション（数値アニメーション） ---------- */
let tween = null;
function tweenNumbers(targets){
  const from = { ...state.disp }, start = performance.now(), dur = 650;
  if (tween) cancelAnimationFrame(tween);
  const step = now => {
    const k = Math.min(1, (now - start) / dur), e = 1 - Math.pow(1 - k, 3);
    for (const key of Object.keys(targets)) state.disp[key] = from[key] + (targets[key] - from[key]) * e;
    paintNumbers();
    if (k < 1) tween = requestAnimationFrame(step);
  };
  tween = requestAnimationFrame(step);
}
function paintNumbers(){
  $('equity').textContent = fmtJPY(state.disp.equity);
  $('cashVal').textContent = fmtJPY(state.disp.cash);
  $('btcVal').textContent = fmtJPY(state.disp.btcVal);
}
function renderPosition(animate){
  const sim = state.sim, last = state.ticker ? +state.ticker.last : (state.candles.length ? state.candles[state.candles.length-1].c : null);
  if (!sim || !last) return;
  const holding = sim.btc > 0;
  const btcVal = holding ? sim.btc * last * (1 - FEE) : 0;
  const equity = holding ? btcVal : sim.cash;
  const targets = { equity, cash: sim.cash, btcVal };
  if (animate) tweenNumbers(targets); else { state.disp = targets; paintNumbers(); }
  const chg = (equity - START_CASH) / START_CASH * 100;
  const ec = $('equityChg');
  ec.textContent = '開始資金 ¥100,000 から ' + fmtJPY(equity - START_CASH) + '（' + fmtPct(chg) + '）';
  ec.className = 'equity-chg ' + (equity >= START_CASH ? 'up' : 'down');
  const pill = $('posStatus');
  pill.textContent = holding ? '買い保有中（ロング）' : 'ノーポジション';
  pill.className = 'status-pill ' + (holding ? 'long' : 'flat');
  $('posSince').textContent = holding && sim.entryTs ? fmtTime(sim.entryTs) + ' から保有' : '';
  $('posTf').textContent = '・' + state.tf.label + '足';
  $('btcAmt').textContent = holding ? sim.btc.toFixed(6) + ' BTC' : '0.000000';
  $('entryVal').textContent = holding ? fmtJPY(sim.entryPrice) : '—';
  const upnl = $('upnlVal');
  if (holding){
    const cost = sim.btc * sim.entryPrice / (1 - FEE);
    const u = btcVal - cost, up = u / cost * 100;
    upnl.textContent = fmtJPY(u) + '（' + fmtPct(up) + '）';
    upnl.className = 'pos-v ' + (u >= 0 ? 'up' : 'down');
  } else { upnl.textContent = '—'; upnl.className = 'pos-v'; }
  const rp = $('rpnlVal');
  rp.textContent = fmtJPY(sim.realized);
  rp.className = 'pos-v ' + (sim.realized >= 0 ? 'up' : 'down');
}

/* ---------- 表示: 売買ログ & トースト ---------- */
function renderLog(newKeys){
  const sim = state.sim; if (!sim) return;
  const ul = $('tradeLog');
  const items = sim.trades.slice(-30).reverse();
  if (!items.length){ ul.innerHTML = '<li class="dim">まだ売買はありません</li>'; return; }
  ul.innerHTML = items.map(t => {
    const key = t.ts + ':' + t.side;
    const isNew = newKeys && newKeys.has(key);
    return `<li class="${t.side} ${isNew ? 'new-entry' : ''}"><span class="t-side ${t.side === 'buy' ? 'up' : 'down'}">${t.side === 'buy' ? '買い' : '売り'}</span> ${fmtJPY(t.price)} <span class="t-time">${fmtTime(t.ts)}・${state.tf.label}足</span></li>`;
  }).join('');
}
function toast(side, price){
  const box = $('toasts');
  const d = document.createElement('div');
  d.className = 'toast ' + side;
  d.innerHTML = `<div class="tt">${side === 'buy' ? '▲ 買いシグナル（ペーパー）' : '▼ 売りシグナル（ペーパー）'}</div><div class="td">${state.tf.label}足 MAクロス ・ ${fmtJPY(price)} ・ ${fmtTime(Date.now())}</div>`;
  box.appendChild(d);
  setTimeout(() => { d.classList.add('out'); setTimeout(() => d.remove(), 450); }, 4200);
}
function onNewTrade(t){
  toast(t.side, t.price);
  const panel = $('posPanel');
  panel.classList.remove('trade-flash-buy','trade-flash-sell'); void panel.offsetWidth;
  panel.classList.add(t.side === 'buy' ? 'trade-flash-buy' : 'trade-flash-sell');
  setTimeout(() => panel.classList.remove('trade-flash-buy','trade-flash-sell'), 1900);
  state.pulse = { idx: t.idx, side: t.side, start: performance.now() };
  requestAnimationFrame(drawChart);
}

/* ---------- 表示: チャート ---------- */
function drawChart(){
  const cv = $('chart'), ctx = cv.getContext('2d');
  const W = cv.clientWidth, H = cv.clientHeight;
  if (!W) return;
  const dpr = window.devicePixelRatio || 1;
  if (cv.width !== W * dpr){ cv.width = W * dpr; cv.height = H * dpr; }
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.clearRect(0, 0, W, H);
  const bars = state.candles.slice(-DISPLAY_BARS);
  if (!bars.length) return;
  const axisW = 86, volH = 52, priceH = H - volH - 18;
  let hi = -Infinity, lo = Infinity, vmax = 0;
  for (const b of bars){ hi = Math.max(hi, b.h); lo = Math.min(lo, b.l); vmax = Math.max(vmax, b.v); }
  const pad = (hi - lo) * 0.06 || 1; hi += pad; lo -= pad;
  const X = i => (i + 0.5) * (W - axisW) / bars.length;
  const Y = p => 8 + (hi - p) / (hi - lo) * (priceH - 16);
  const bw = Math.max(1, (W - axisW) / bars.length * 0.68);
  // グリッドと価格軸
  ctx.font = '11px sans-serif'; ctx.textBaseline = 'middle';
  for (let g = 0; g <= 4; g++){
    const p = lo + (hi - lo) * g / 4, y = Y(p);
    ctx.strokeStyle = '#1b212b'; ctx.beginPath(); ctx.moveTo(0, y); ctx.lineTo(W - axisW, y); ctx.stroke();
    ctx.fillStyle = '#8a94a3'; ctx.fillText('¥' + Math.round(p).toLocaleString('ja-JP'), W - axisW + 6, y);
  }
  // 出来高
  for (let i = 0; i < bars.length; i++){
    const b = bars[i], vh = vmax ? b.v / vmax * (volH - 8) : 0;
    ctx.fillStyle = b.c >= b.o ? 'rgba(38,166,154,.45)' : 'rgba(239,83,80,.45)';
    ctx.fillRect(X(i) - bw/2, H - 14 - vh, bw, vh);
  }
  // ローソク
  for (let i = 0; i < bars.length; i++){
    const b = bars[i], up = b.c >= b.o, col = up ? '#26a69a' : '#ef5350';
    ctx.strokeStyle = col; ctx.fillStyle = col;
    ctx.beginPath(); ctx.moveTo(X(i), Y(b.h)); ctx.lineTo(X(i), Y(b.l)); ctx.stroke();
    const y1 = Y(Math.max(b.o, b.c)), y2 = Y(Math.min(b.o, b.c));
    ctx.fillRect(X(i) - bw/2, y1, bw, Math.max(1, y2 - y1));
  }
  // MAライン
  const closes = state.candles;
  const drawMA = (n, color) => {
    ctx.strokeStyle = color; ctx.lineWidth = 1.4; ctx.beginPath(); let started = false;
    for (let i = 0; i < bars.length; i++){
      const gi = closes.length - bars.length + i;
      const v = sma(closes, gi, n);
      if (v === null) continue;
      const x = X(i), y = Y(v);
      if (!started){ ctx.moveTo(x, y); started = true; } else ctx.lineTo(x, y);
    }
    ctx.stroke(); ctx.lineWidth = 1;
  };
  drawMA(MA_FAST, '#ff9800'); drawMA(MA_SLOW, '#42a5f5');
  // 現在値ライン
  if (state.ticker){
    const last = +state.ticker.last, y = Y(last);
    if (y > 0 && y < priceH){
      ctx.strokeStyle = '#f0b90b'; ctx.setLineDash([5, 4]);
      ctx.beginPath(); ctx.moveTo(0, y); ctx.lineTo(W - axisW, y); ctx.stroke(); ctx.setLineDash([]);
      ctx.fillStyle = '#f0b90b'; ctx.fillRect(W - axisW + 2, y - 9, 80, 18);
      ctx.fillStyle = '#111'; ctx.fillText(fmtJPY(last), W - axisW + 7, y);
    }
  }
  // 売買マーカー
  if (state.sim){
    const base = closes.length - bars.length;
    for (const t of state.sim.trades){
      const i = t.idx - base; if (i < 0 || i >= bars.length) continue;
      const b = bars[i], x = X(i);
      ctx.fillStyle = t.side === 'buy' ? '#26a69a' : '#ef5350';
      ctx.beginPath();
      if (t.side === 'buy'){ const y = Y(b.l) + 8; ctx.moveTo(x, y); ctx.lineTo(x - 5, y + 8); ctx.lineTo(x + 5, y + 8); }
      else { const y = Y(b.h) - 8; ctx.moveTo(x, y); ctx.lineTo(x - 5, y - 8); ctx.lineTo(x + 5, y - 8); }
      ctx.closePath(); ctx.fill();
    }
    // 新規売買のパルス
    if (state.pulse){
      const i = state.pulse.idx - base;
      if (i >= 0 && i < bars.length){
        const age = performance.now() - state.pulse.start;
        if (age < 2600){
          const b = bars[i], x = X(i), y = state.pulse.side === 'buy' ? Y(b.l) + 12 : Y(b.h) - 12;
          const r = 6 + (age / 2600) * 26;
          ctx.strokeStyle = state.pulse.side === 'buy' ? `rgba(38,166,154,${1 - age/2600})` : `rgba(239,83,80,${1 - age/2600})`;
          ctx.lineWidth = 2; ctx.beginPath(); ctx.arc(x, y, r, 0, Math.PI * 2); ctx.stroke(); ctx.lineWidth = 1;
          requestAnimationFrame(drawChart);
        } else state.pulse = null;
      }
    }
  }
  // 時刻軸
  ctx.fillStyle = '#8a94a3';
  const stepN = Math.ceil(bars.length / 5);
  for (let i = 0; i < bars.length; i += stepN){
    const b = bars[i];
    ctx.fillText(state.tf.period >= 86400e3 ? fmtDay(b.ts) : fmtTime(b.ts), Math.max(2, X(i) - 24), H - 6 + 4);
  }
  $('chartRange').textContent = bars.length ? fmtTime(bars[0].ts) + ' 〜 ' + fmtTime(bars[bars.length-1].ts) + '（' + bars.length + '本）' : '';
}

/* ---------- 表示: 直近バー表 ---------- */
function renderBars(){
  const rows = state.candles.slice(-8).reverse();
  $('barsBody').innerHTML = rows.map(b => {
    const chg = (b.c - b.o) / b.o * 100;
    return `<tr><td>${state.tf.period >= 86400e3 ? fmtDay(b.ts) : fmtTime(b.ts)}</td><td>${fmtJPY(b.o)}</td><td>${fmtJPY(b.h)}</td><td>${fmtJPY(b.l)}</td><td>${fmtJPY(b.c)}</td><td class="${chg >= 0 ? 'up' : 'down'}">${fmtPct(chg)}</td><td>${b.v.toFixed(3)}</td></tr>`;
  }).join('');
}

/* ---------- 売買の再計算と新規検出 ---------- */
function refreshSim(isInitial){
  const prev = state.sim;
  state.sim = runSim(state.candles);
  const newKeys = new Set();
  for (const t of state.sim.trades){
    const key = t.ts + ':' + t.side;
    if (!state.knownTrades.has(key)){
      state.knownTrades.add(key);
      if (!isInitial && state.loadedOnce){ newKeys.add(key); onNewTrade(t); }
    }
  }
  renderLog(newKeys.size ? newKeys : null);
  renderPosition(!isInitial);
  drawChart();
  return prev;
}

/* ---------- ロード / ポーリング ---------- */
async function loadTF(tf){
  const token = ++state.loadToken;
  state.tf = tf;
  document.querySelectorAll('.tf-tab').forEach(el => el.classList.toggle('active', el.dataset.tf === tf.id));
  $('chartLoading').classList.remove('hidden');
  state.loadedOnce = false; state.knownTrades = new Set();
  try {
    const candles = await fetchCandles(tf, false);
    if (token !== state.loadToken) return;
    state.candles = candles;
    refreshSim(true);
    renderBars();
    state.loadedOnce = true;
  } catch(e) { setConn(false, '取得エラー'); }
  $('chartLoading').classList.add('hidden');
}
async function refreshLatest(){
  if (document.hidden) return;
  const token = state.loadToken, tf = state.tf;
  try {
    const latest = await fetchCandles(tf, true);
    if (token !== state.loadToken || !latest.length) return;
    const map = new Map(state.candles.map(c => [c.ts, c]));
    for (const c of latest) map.set(c.ts, c);
    state.candles = [...map.values()].sort((a,b) => a.ts - b.ts);
    refreshSim(false);
    renderBars();
  } catch(e) { /* 次回に再試行 */ }
}
function setConn(ok, msg){
  $('connDot').className = 'dot ' + (ok ? 'dot-ok' : 'dot-err');
  $('connText').textContent = msg;
}
async function pollTicker(){
  if (document.hidden) return;
  try {
    state.ticker = await fetchTicker();
    setConn(true, 'bitbank 公開API 接続中');
    renderTicker();
    // ティッカーで形成中バーをなめらかに更新
    if (state.candles.length && state.ticker){
      const last = state.candles[state.candles.length - 1], p = +state.ticker.last, now = Date.now();
      if (now < last.ts + state.tf.period){
        last.c = p; last.h = Math.max(last.h, p); last.l = Math.min(last.l, p);
        renderPosition(true);
        drawChart();
      }
    }
  } catch(e) { setConn(false, '接続エラー（再試行中）'); }
}

/* ---------- 初期化 ---------- */
const tabsEl = $('tfTabs');
for (const tf of TFS){
  const b = document.createElement('button');
  b.className = 'tf-tab' + (tf === state.tf ? ' active' : '');
  b.textContent = tf.label; b.dataset.tf = tf.id;
  b.onclick = () => loadTF(tf);
  tabsEl.appendChild(b);
}
window.addEventListener('resize', drawChart);
(async () => {
  await pollTicker();
  await loadTF(state.tf);
  setInterval(pollTicker, 5000);      // 現在値: 5秒ごと
  setInterval(refreshLatest, 15000);  // 足の更新: 15秒ごと（最新バケットのみ）
})();
