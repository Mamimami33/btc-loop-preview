'use strict';
/* BTC自己改善ループ 実現在プレビュー
   ブラウザが bitbank 公開API を直接取得し、MAクロスのペーパー売買を表示する。
   口座は2つ: 現物ロング（ロングのみ）/ 信用・先物（ロング+ショート、レバレッジ1〜3倍、
   ロスカットは元本全損・借金なしモデル）。実資金は一切扱わない。 */
const API = 'https://public.bitbank.cc/btc_jpy';
const START_CASH = 100000;
const FEE = 0.0012;           // 0.12% / 回（シミュレーション前提）
const MA_FAST = 12, MA_SLOW = 48;
const DISPLAY_BARS = 160;
const SIM_BARS = 500;

const TFS = [
  { id:'1min',   label:'1分',  period:60e3,        mode:'days',  count:1,  ovCount:1 },
  { id:'5min',   label:'5分',  period:300e3,       mode:'days',  count:2,  ovCount:1 },
  { id:'15min',  label:'15分', period:900e3,       mode:'days',  count:4,  ovCount:2 },
  { id:'30min',  label:'30分', period:1800e3,      mode:'days',  count:7,  ovCount:3 },
  { id:'1hour',  label:'1時間', period:3600e3,     mode:'days',  count:14, ovCount:6 },
  { id:'4hour',  label:'4時間', period:14400e3,    mode:'days',  count:30, ovCount:23 },
  { id:'1day',   label:'日足', period:86400e3,     mode:'years', count:2,  ovCount:1 },
  { id:'1week',  label:'週足', period:604800e3,    mode:'years', count:3,  ovCount:3 },
  { id:'1month', label:'月足', period:2592000e3,   mode:'years', count:6,  ovCount:6 },
];
const tfById = id => TFS.find(t => t.id === id);

/* ペーパー口座のリセット起点: この時刻より前の売買は口座・ポジション・実現損益に含めない。
   既定は本体スペース側で全リセットした基準バー（2026-12-04 12:00 JST）に合わせる。 */
const DEFAULT_RESET_TS = Date.UTC(2026, 11, 4, 3, 0, 0); // 2026-12-04T03:00:00Z
const RESET_KEY = 'btcPreviewResetTs';
function loadResetTs(){
  try {
    const v = +localStorage.getItem(RESET_KEY);
    if (v > 0) return v;
  } catch(e) { /* localStorage が使えない環境では既定値 */ }
  return DEFAULT_RESET_TS;
}

const state = {
  resetTs: loadResetTs(),     // ペーパー売買の再生起点
  tf: TFS[4],                 // 既定は1時間足
  acct: 'spot',               // 'spot' | 'margin'
  lev: 2,                     // 信用レバレッジ
  candles: [],                // 表示中TFの足 {ts,o,h,l,c,v}
  cache: {},                  // tfId -> 足（足ごとポジション表示用）
  ticker: null,
  sim: null,                  // 表示中 口座×TF のシミュレーション結果
  ovSims: { spot:{}, margin:{} }, // tfId -> 各口座のシミュレーション結果（概要用）
  knownTrades: new Set(),
  loadedOnce: false,
  loadToken: 0,
  pulse: null,                // {idx, kind, start}
  disp: { equity: START_CASH, cash: START_CASH, btcVal: 0 },
};

const $ = id => document.getElementById(id);
const fmtJPY = n => '¥' + Math.round(n).toLocaleString('ja-JP');
const fmtPct = n => (n >= 0 ? '+' : '') + n.toFixed(2) + '%';
const fmtTime = ts => new Date(ts).toLocaleString('ja-JP', { timeZone:'Asia/Tokyo', month:'numeric', day:'numeric', hour:'2-digit', minute:'2-digit' });
const fmtDay = ts => new Date(ts).toLocaleString('ja-JP', { timeZone:'Asia/Tokyo', year:'numeric', month:'numeric', day:'numeric' });
const sleep = ms => new Promise(r => setTimeout(r, ms));
const acctName = a => a === 'spot' ? '現物ロング口座' : '信用・先物口座';

/* ---------- API ---------- */
async function fetchJSON(url){
  const r = await fetch(url);
  if (!r.ok) throw new Error('HTTP ' + r.status);
  const j = await r.json();
  if (j.success !== 1) throw new Error('API error');
  return j.data;
}
async function fetchTicker(){ return fetchJSON(API + '/ticker'); }
function bucketKeys(tf, latestOnly, countOverride){
  const keys = [];
  const now = Date.now();
  const n = latestOnly ? 1 : (countOverride || tf.count);
  if (tf.mode === 'days'){
    for (let i = n - 1; i >= 0; i--){
      const d = new Date(now - i * 86400e3);
      keys.push(String(d.getUTCFullYear()) + String(d.getUTCMonth()+1).padStart(2,'0') + String(d.getUTCDate()).padStart(2,'0'));
    }
  } else {
    const y = new Date(now).getUTCFullYear();
    for (let i = n - 1; i >= 0; i--) keys.push(String(y - i));
  }
  return keys;
}
async function fetchCandles(tf, latestOnly, countOverride){
  const out = new Map();
  for (const key of bucketKeys(tf, latestOnly, countOverride)){
    try {
      const data = await fetchJSON(`${API}/candlestick/${tf.id}/${key}`);
      const cs = (data.candlestick || [])[0];
      if (cs && cs.ohlcv) for (const b of cs.ohlcv)
        out.set(b[5], { ts:b[5], o:+b[0], h:+b[1], l:+b[2], c:+b[3], v:+b[4] });
    } catch(e) { /* バケットが無い日は読み飛ばす */ }
    if (!latestOnly) await sleep(80); // 負荷配慮: 連続取得の間隔
  }
  return [...out.values()].sort((a,b) => a.ts - b.ts);
}

/* ---------- シミュレーション共通 ---------- */
function sma(arr, i, n){
  if (i < n - 1) return null;
  let s = 0; for (let k = i - n + 1; k <= i; k++) s += arr[k].c;
  return s / n;
}
function crosses(bars){
  // 各バーの確定時点で発生したクロス種別を返す: 'golden' | 'dead' | null
  const out = new Array(bars.length).fill(null);
  let prevDiff = null;
  for (let i = 0; i < bars.length; i++){
    const f = sma(bars, i, MA_FAST), s = sma(bars, i, MA_SLOW);
    if (f === null || s === null) continue;
    const diff = f - s;
    if (prevDiff !== null){
      if (prevDiff <= 0 && diff > 0) out[i] = 'golden';
      else if (prevDiff >= 0 && diff < 0) out[i] = 'dead';
    }
    prevDiff = diff;
  }
  return out;
}

/* 現物ロング: ゴールデンクロスで全額買い、デッドクロスで全額売り。
   fromTs より前のバーは MA の助走としてのみ使い、売買はしない（起点でフラット開始）。 */
function runSpotSim(candles, fromTs){
  const bars = candles.slice(-SIM_BARS);
  const off = candles.length - bars.length;
  const xs = crosses(bars);
  let cash = START_CASH, btc = 0, entryPrice = null, entryTs = null, realized = 0;
  const trades = [];
  let lastBuyCost = 0;
  for (let i = 0; i < bars.length; i++){
    if (bars[i].ts < fromTs) continue;
    if (xs[i] === 'golden' && btc === 0){
      const p = bars[i].c;
      lastBuyCost = cash;
      btc = cash * (1 - FEE) / p; entryPrice = p; entryTs = bars[i].ts;
      trades.push({ ts: bars[i].ts, kind:'buy', label:'買い', price:p, idx: off + i });
      cash = 0;
    } else if (xs[i] === 'dead' && btc > 0){
      const p = bars[i].c;
      const proceeds = btc * p * (1 - FEE);
      realized += proceeds - lastBuyCost;
      trades.push({ ts: bars[i].ts, kind:'sell', label:'売り', price:p, idx: off + i });
      cash = proceeds; btc = 0; entryPrice = null; entryTs = null;
    }
  }
  return { cash, btc, entryPrice, entryTs, realized, trades,
           side: btc > 0 ? 'long' : null, pos: null };
}
function spotFigures(sim, last){
  if (!sim || !last) return { equity: START_CASH, cash: START_CASH, posVal: 0, upnl: null, upnlPct: null, cost: null, qty: 0 };
  const holding = sim.btc > 0;
  const posVal = holding ? sim.btc * last * (1 - FEE) : 0;
  const equity = holding ? posVal : sim.cash;
  let upnl = null, upnlPct = null, cost = null;
  if (holding){
    cost = sim.btc * sim.entryPrice / (1 - FEE);
    upnl = posVal - cost; upnlPct = upnl / cost * 100;
  }
  return { equity, cash: sim.cash, posVal, upnl, upnlPct, cost, qty: sim.btc };
}

/* 信用・先物: 両方向。証拠金=残高全額、想定元本=証拠金×レバレッジ。
   ロスカット価格に達したら元本全損（残高0・借金なし）で終了。 */
function runMarginSim(candles, lev, fromTs){
  const bars = candles.slice(-SIM_BARS);
  const off = candles.length - bars.length;
  const xs = crosses(bars);
  let bal = START_CASH, pos = null, realized = 0;
  const trades = [];
  const open = (side, i) => {
    const p = bars[i].c;
    const margin = bal, notional = margin * lev, openFee = notional * FEE;
    const liqPrice = side === 'long' ? p * (1 - 1 / lev) : p * (1 + 1 / lev);
    pos = { side, entryPrice: p, entryTs: bars[i].ts, margin, notional, openFee, liqPrice };
    trades.push({ ts: bars[i].ts, kind: side === 'long' ? 'long_open' : 'short_open',
                  label: side === 'long' ? 'ロング開始' : 'ショート開始', price: p, idx: off + i });
  };
  const close = (i, exitPrice, isLiq) => {
    if (isLiq){
      realized += -pos.margin;
      trades.push({ ts: bars[i].ts, kind:'liq', label:'ロスカット（元本全損）', price: exitPrice, idx: off + i });
      bal = 0; pos = null; return;
    }
    const p = exitPrice;
    const pnl = pos.side === 'long' ? pos.notional * (p - pos.entryPrice) / pos.entryPrice
                                    : pos.notional * (pos.entryPrice - p) / pos.entryPrice;
    let nb = pos.margin - pos.openFee + pnl - pos.notional * FEE;
    if (nb < 0) nb = 0; // 借金なし: 残高は0未満にならない
    realized += nb - pos.margin;
    trades.push({ ts: bars[i].ts, kind: pos.side === 'long' ? 'long_close' : 'short_close',
                  label: pos.side === 'long' ? 'ロング決済' : 'ショート決済', price: p, idx: off + i });
    bal = nb; pos = null;
  };
  for (let i = 0; i < bars.length; i++){
    if (bars[i].ts < fromTs) continue; // リセット起点より前は売買しない（MAの助走のみ）
    if (pos && lev > 1){
      if (pos.side === 'long' && bars[i].l <= pos.liqPrice) close(i, pos.liqPrice, true);
      else if (pos.side === 'short' && bars[i].h >= pos.liqPrice) close(i, pos.liqPrice, true);
    }
    if (!pos && bal <= 0) break;
    if (xs[i] === 'golden'){
      if (pos && pos.side === 'short') close(i, bars[i].c, false);
      if (!pos && bal > 0) open('long', i);
    } else if (xs[i] === 'dead'){
      if (pos && pos.side === 'long') close(i, bars[i].c, false);
      if (!pos && bal > 0) open('short', i);
    }
  }
  return { cash: pos ? 0 : bal, bal, pos, entryPrice: pos ? pos.entryPrice : null,
           entryTs: pos ? pos.entryTs : null, realized, trades,
           side: pos ? pos.side : null };
}
function marginFigures(sim, last){
  if (!sim || !last) return { equity: START_CASH, cash: START_CASH, posVal: 0, upnl: null, upnlPct: null, cost: null, qty: 0 };
  if (!sim.pos) return { equity: sim.bal, cash: sim.bal, posVal: 0, upnl: null, upnlPct: null, cost: null, qty: 0 };
  const pos = sim.pos;
  const pnl = pos.side === 'long' ? pos.notional * (last - pos.entryPrice) / pos.entryPrice
                                  : pos.notional * (pos.entryPrice - last) / pos.entryPrice;
  let eq = pos.margin - pos.openFee + pnl - pos.notional * FEE;
  if (eq < 0) eq = 0;
  return { equity: eq, cash: 0, posVal: eq, upnl: eq - pos.margin, upnlPct: (eq - pos.margin) / pos.margin * 100,
           cost: pos.margin, qty: pos.notional / pos.entryPrice };
}
function runSim(acct, candles){
  return acct === 'spot' ? runSpotSim(candles, state.resetTs) : runMarginSim(candles, state.lev, state.resetTs);
}
function figures(acct, sim, last){
  return acct === 'spot' ? spotFigures(sim, last) : marginFigures(sim, last);
}
function lastPrice(){
  if (state.ticker) return +state.ticker.last;
  const cs = state.cache[state.tf.id] || state.candles;
  return cs.length ? cs[cs.length - 1].c : null;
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
  $('priceTime').textContent = new Date(+t.timestamp).toLocaleString('ja-JP', { timeZone:'Asia/Tokyo', hour:'2-digit', minute:'2-digit', second:'2-digit' }) + ' 時点';
  const open = +t.open, chg = (last - open) / open * 100;
  const c = $('chg24'); c.textContent = fmtPct(chg); c.className = 'tick-val ' + (chg >= 0 ? 'up' : 'down');
  $('high24').textContent = fmtJPY(+t.high);
  $('low24').textContent = fmtJPY(+t.low);
  $('vol24').textContent = (+t.vol).toLocaleString('ja-JP', { maximumFractionDigits: 2 }) + ' BTC';
  $('spread').textContent = fmtJPY(+t.sell) + ' / ' + fmtJPY(+t.buy);
}

/* ---------- 表示: 口座タブ & 足ごとポジション（ハイライト） ---------- */
function simFor(acct, tfId){
  const cs = tfId === state.tf.id ? state.candles : state.cache[tfId];
  if (!cs || !cs.length) return null;
  return runSim(acct, cs);
}
function renderAcctTabs(){
  const last = lastPrice();
  for (const acct of ['spot','margin']){
    const sim = state.ovSims[acct][state.tf.id] || simFor(acct, state.tf.id);
    const fig = sim && last ? figures(acct, sim, last) : { equity: START_CASH, cash: START_CASH };
    const side = sim ? sim.side : null;
    const tab = $(acct === 'spot' ? 'acctTabSpot' : 'acctTabMargin');
    tab.classList.toggle('active', state.acct === acct);
    tab.classList.toggle('holding-long', side === 'long');
    tab.classList.toggle('holding-short', side === 'short');
    const badge = $(acct === 'spot' ? 'acctBadgeSpot' : 'acctBadgeMargin');
    badge.textContent = side === 'long' ? '● ロング保有中' : side === 'short' ? '● ショート保有中' : '';
    badge.className = 'acct-badge ' + (side || '');
    $(acct === 'spot' ? 'acctEqSpot' : 'acctEqMargin').textContent = fmtJPY(fig.equity);
    $(acct === 'spot' ? 'acctCashSpot' : 'acctCashMargin').textContent = fmtJPY(fig.cash);
  }
  $('levBox').style.display = state.acct === 'margin' ? '' : 'none';
  document.querySelectorAll('.lev-btn').forEach(b => b.classList.toggle('active', +b.dataset.lev === state.lev));
}
function renderChips(){
  const wrap = $('tfChips');
  wrap.innerHTML = '';
  const last = lastPrice();
  for (const tf of TFS){
    const sim = state.ovSims[state.acct][tf.id];
    const chip = document.createElement('button');
    const side = sim ? sim.side : null;
    chip.className = 'tf-chip' + (side === 'long' ? ' holding-long' : side === 'short' ? ' holding-short' : ' flat')
                   + (tf.id === state.tf.id ? ' selected' : '');
    // 足別の数字は戦略評価の参考（損益率）としてのみ出す。口座の元金は口座ごとに¥100,000だけ。
    let sub = 'ノーポジション';
    if (sim){
      const fig = figures(state.acct, sim, last);
      const ret = (fig.equity - START_CASH) / START_CASH * 100;
      sub = (side === 'long' ? 'ロング保有中' : side === 'short' ? 'ショート保有中' : 'ノーポジション')
          + '（評価 ' + fmtPct(ret) + '）';
    } else sub = '読込中…';
    chip.innerHTML = `<span class="chip-tf">${tf.label}足</span><span class="chip-pos">${sub}</span>`;
    chip.onclick = () => loadTF(tf);
    wrap.appendChild(chip);
  }
  // 足タブ側にも保有ドット
  document.querySelectorAll('.tf-tab').forEach(el => {
    const sim = state.ovSims[state.acct][el.dataset.tf];
    el.classList.toggle('has-pos', !!(sim && sim.side));
  });
}
function recomputeOverview(){
  for (const acct of ['spot','margin'])
    for (const tf of TFS){
      const cs = tf.id === state.tf.id ? state.candles : state.cache[tf.id];
      state.ovSims[acct][tf.id] = cs && cs.length ? runSim(acct, cs) : null;
    }
  renderAcctTabs();
  renderChips();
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
  // フロー行の「いまの評価額」も数値アニメーションに追随（保有中はポジション評価額、待機中は評価額＝現金）
  $('flowNow').textContent = fmtJPY(state.disp.btcVal > 0 ? state.disp.btcVal : state.disp.equity);
}
function renderPosition(animate){
  const sim = state.sim, last = lastPrice();
  if (!sim || !last) return;
  const fig = figures(state.acct, sim, last);
  const targets = { equity: fig.equity, cash: fig.cash, btcVal: fig.posVal };
  if (animate) tweenNumbers(targets); else { state.disp = targets; paintNumbers(); }
  const chg = (fig.equity - START_CASH) / START_CASH * 100;
  const ec = $('equityChg');
  ec.textContent = '開始資金 ¥100,000 から ' + fmtJPY(fig.equity - START_CASH) + '（' + fmtPct(chg) + '）';
  ec.className = 'equity-chg ' + (fig.equity >= START_CASH ? 'up' : 'down');
  const pill = $('posStatus');
  const panel = $('posPanel');
  panel.classList.toggle('holding-long', sim.side === 'long');
  panel.classList.toggle('holding-short', sim.side === 'short');
  if (state.acct === 'spot'){
    pill.textContent = sim.side === 'long' ? '買い保有中（ロング）' : 'ノーポジション';
    pill.className = 'status-pill ' + (sim.side ? 'long' : 'flat');
    $('posValLabel').textContent = 'BTC評価額';
    $('amtLabel').textContent = '保有BTC';
    $('btcAmt').textContent = sim.btc > 0 ? sim.btc.toFixed(6) + ' BTC' : '0.000000';
    $('marginCell').style.display = 'none';
  } else {
    pill.textContent = sim.side === 'long' ? 'ロング保有中' : sim.side === 'short' ? 'ショート保有中' : (sim.bal <= 0 ? 'ロスカットで終了（残高0）' : 'ノーポジション');
    pill.className = 'status-pill ' + (sim.side === 'long' ? 'long' : sim.side === 'short' ? 'short' : 'flat');
    $('posValLabel').textContent = 'ポジション評価額';
    $('amtLabel').textContent = '想定元本 / レバレッジ';
    $('btcAmt').textContent = sim.pos ? fmtJPY(sim.pos.notional) + ' / ' + state.lev + '倍' : '—';
    $('marginCell').style.display = '';
    $('marginVal').textContent = sim.pos ? fmtJPY(sim.pos.margin) + ' / ' + fmtJPY(sim.pos.liqPrice) : '—';
  }
  // フロー行: 元手（円）→ 買った数量（BTC）→ いまの評価額（円）→ 損益（円・%）
  $('flowCostLabel').textContent = state.acct === 'spot' ? '元手（入れた金額）' : '元手（証拠金）';
  $('flowQtyLabel').textContent = state.acct === 'spot' ? '買った数量' : (sim.side === 'short' ? '売った数量' : '買った数量');
  const fp = $('flowPnl');
  if (sim.side && fig.cost !== null){
    $('flowCost').textContent = fmtJPY(fig.cost);
    $('flowQty').textContent = fig.qty.toFixed(6) + ' BTC';
    fp.textContent = fmtJPY(fig.upnl) + '（' + fmtPct(fig.upnlPct) + '）';
    fp.className = 'flow-v ' + (fig.upnl >= 0 ? 'up' : 'down');
  } else {
    $('flowCost').textContent = '—（待機中）';
    $('flowQty').textContent = '0.000000 BTC';
    fp.textContent = '—';
    fp.className = 'flow-v';
  }
  $('posAcctName').textContent = acctName(state.acct);
  $('posSince').textContent = sim.side && sim.entryTs ? fmtTime(sim.entryTs) + ' から保有' : '';
  $('posTf').textContent = '・' + state.tf.label + '足';
  $('entryVal').textContent = sim.side ? fmtJPY(sim.entryPrice) : '—';
  const upnl = $('upnlVal');
  if (sim.side && fig.upnl !== null){
    upnl.textContent = fmtJPY(fig.upnl) + '（' + fmtPct(fig.upnlPct) + '）';
    upnl.className = 'money-v ' + (fig.upnl >= 0 ? 'up' : 'down');
  } else { upnl.textContent = '—'; upnl.className = 'money-v'; }
  const rp = $('rpnlVal');
  rp.textContent = fmtJPY(sim.realized);
  rp.className = 'pos-v ' + (sim.realized >= 0 ? 'up' : 'down');
  $('stratNote').innerHTML = state.acct === 'spot'
    ? '戦略: MAクロス（MA12 / MA48）・ロングのみ・全額売買・手数料 0.12%/回（シミュレーション）<br>表示中の足の確定足で判定します。'
    : '戦略: MAクロス（MA12 / MA48）・両方向・レバレッジ ' + state.lev + '倍・手数料 0.12%/回（シミュレーション）<br>ロスカット価格に達したら元本全損（残高0・借金なし）で終了します。';
  $('chartLegend').innerHTML = state.acct === 'spot'
    ? '<span class="lg lg-fast"></span>MA12 <span class="lg lg-slow"></span>MA48 <span class="lg lg-buy">▲</span>買い <span class="lg lg-sell">▼</span>売り'
    : '<span class="lg lg-fast"></span>MA12 <span class="lg lg-slow"></span>MA48 <span class="lg lg-buy">▲</span>ロング <span class="lg lg-sell">▼</span>ショート <span class="lg lg-liq">✕</span>ロスカット';
}

/* ---------- 表示: 売買ログ & トースト ---------- */
const KIND_CLASS = { buy:'buy', sell:'sell', long_open:'buy', short_close:'buy', short_open:'sell', long_close:'sell', liq:'liq' };
function renderLog(newKeys){
  const sim = state.sim; if (!sim) return;
  const ul = $('tradeLog');
  const items = sim.trades.slice(-30).reverse();
  if (!items.length){ ul.innerHTML = '<li class="dim">まだ売買はありません</li>'; return; }
  ul.innerHTML = items.map(t => {
    const key = state.acct + ':' + state.tf.id + ':' + state.lev + ':' + t.ts + ':' + t.kind;
    const isNew = newKeys && newKeys.has(key);
    return `<li class="${KIND_CLASS[t.kind] || ''} ${isNew ? 'new-entry' : ''}"><span class="t-side">${t.label}</span> ${fmtJPY(t.price)} <span class="t-time">${fmtTime(t.ts)}・${state.tf.label}足・${acctName(state.acct)}</span></li>`;
  }).join('');
}
function toast(t){
  const box = $('toasts');
  const d = document.createElement('div');
  d.className = 'toast ' + (KIND_CLASS[t.kind] || '');
  d.innerHTML = `<div class="tt">${t.label}（ペーパー）</div><div class="td">${acctName(state.acct)} ・ ${state.tf.label}足 MAクロス ・ ${fmtJPY(t.price)}</div>`;
  box.appendChild(d);
  setTimeout(() => { d.classList.add('out'); setTimeout(() => d.remove(), 450); }, 4200);
}
function onNewTrade(t){
  toast(t);
  const panel = $('posPanel');
  const cls = (t.kind === 'buy' || t.kind === 'long_open' || t.kind === 'short_close') ? 'trade-flash-buy' : 'trade-flash-sell';
  panel.classList.remove('trade-flash-buy','trade-flash-sell'); void panel.offsetWidth;
  panel.classList.add(cls);
  setTimeout(() => panel.classList.remove('trade-flash-buy','trade-flash-sell'), 1900);
  state.pulse = { idx: t.idx, kind: t.kind, start: performance.now() };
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
  ctx.font = '11px sans-serif'; ctx.textBaseline = 'middle';
  for (let g = 0; g <= 4; g++){
    const p = lo + (hi - lo) * g / 4, y = Y(p);
    ctx.strokeStyle = '#1b212b'; ctx.beginPath(); ctx.moveTo(0, y); ctx.lineTo(W - axisW, y); ctx.stroke();
    ctx.fillStyle = '#8a94a3'; ctx.fillText('¥' + Math.round(p).toLocaleString('ja-JP'), W - axisW + 6, y);
  }
  for (let i = 0; i < bars.length; i++){
    const b = bars[i], vh = vmax ? b.v / vmax * (volH - 8) : 0;
    ctx.fillStyle = b.c >= b.o ? 'rgba(38,166,154,.45)' : 'rgba(239,83,80,.45)';
    ctx.fillRect(X(i) - bw/2, H - 14 - vh, bw, vh);
  }
  for (let i = 0; i < bars.length; i++){
    const b = bars[i], up = b.c >= b.o, col = up ? '#26a69a' : '#ef5350';
    ctx.strokeStyle = col; ctx.fillStyle = col;
    ctx.beginPath(); ctx.moveTo(X(i), Y(b.h)); ctx.lineTo(X(i), Y(b.l)); ctx.stroke();
    const y1 = Y(Math.max(b.o, b.c)), y2 = Y(Math.min(b.o, b.c));
    ctx.fillRect(X(i) - bw/2, y1, bw, Math.max(1, y2 - y1));
  }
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
    const tri = (x, y, upTri, color) => {
      ctx.fillStyle = color; ctx.beginPath();
      if (upTri){ ctx.moveTo(x, y); ctx.lineTo(x - 5, y + 8); ctx.lineTo(x + 5, y + 8); }
      else { ctx.moveTo(x, y); ctx.lineTo(x - 5, y - 8); ctx.lineTo(x + 5, y - 8); }
      ctx.closePath(); ctx.fill();
    };
    for (const t of state.sim.trades){
      const i = t.idx - base; if (i < 0 || i >= bars.length) continue;
      const b = bars[i], x = X(i);
      if (t.kind === 'buy' || t.kind === 'long_open') tri(x, Y(b.l) + 8, true, '#26a69a');
      else if (t.kind === 'sell' || t.kind === 'long_close') tri(x, Y(b.h) - 8, false, '#ff9800');
      else if (t.kind === 'short_open') tri(x, Y(b.h) - 8, false, '#ef5350');
      else if (t.kind === 'short_close') tri(x, Y(b.l) + 8, true, '#42a5f5');
      else if (t.kind === 'liq'){
        const y = Y(b.c);
        ctx.strokeStyle = '#ef5350'; ctx.lineWidth = 2.4;
        ctx.beginPath();
        ctx.moveTo(x - 6, y - 6); ctx.lineTo(x + 6, y + 6);
        ctx.moveTo(x + 6, y - 6); ctx.lineTo(x - 6, y + 6);
        ctx.stroke(); ctx.lineWidth = 1;
      }
    }
    if (state.pulse){
      const i = state.pulse.idx - base;
      if (i >= 0 && i < bars.length){
        const age = performance.now() - state.pulse.start;
        if (age < 2600){
          const b = bars[i], x = X(i);
          const below = ['buy','long_open','short_close'].includes(state.pulse.kind);
          const y = below ? Y(b.l) + 12 : Y(b.h) - 12;
          const r = 6 + (age / 2600) * 26;
          ctx.strokeStyle = `rgba(240,185,11,${1 - age/2600})`;
          ctx.lineWidth = 2; ctx.beginPath(); ctx.arc(x, y, r, 0, Math.PI * 2); ctx.stroke(); ctx.lineWidth = 1;
          requestAnimationFrame(drawChart);
        } else state.pulse = null;
      }
    }
  }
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
  state.sim = runSim(state.acct, state.candles);
  state.ovSims[state.acct][state.tf.id] = state.sim;
  const newKeys = new Set();
  for (const t of state.sim.trades){
    const key = state.acct + ':' + state.tf.id + ':' + state.lev + ':' + t.ts + ':' + t.kind;
    if (!state.knownTrades.has(key)){
      state.knownTrades.add(key);
      if (!isInitial && state.loadedOnce){ newKeys.add(key); onNewTrade(t); }
    }
  }
  renderLog(newKeys.size ? newKeys : null);
  renderPosition(!isInitial);
  renderAcctTabs();
  renderChips();
  drawChart();
}

/* ---------- ロード / ポーリング ---------- */
async function loadTF(tf){
  const token = ++state.loadToken;
  state.tf = tf;
  document.querySelectorAll('.tf-tab').forEach(el => el.classList.toggle('active', el.dataset.tf === tf.id));
  $('chartLoading').classList.remove('hidden');
  state.loadedOnce = false;
  try {
    const cached = state.cache[tf.id];
    const candles = cached && cached.length >= 200 ? cached : await fetchCandles(tf, false);
    if (token !== state.loadToken) return;
    state.candles = candles;
    state.cache[tf.id] = candles;
    refreshSim(true);
    renderBars();
    state.loadedOnce = true;
  } catch(e) { setConn(false, '取得エラー'); }
  $('chartLoading').classList.add('hidden');
  renderChips();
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
    state.cache[tf.id] = state.candles;
    refreshSim(false);
    renderBars();
  } catch(e) { /* 次回に再試行 */ }
}
async function refreshOverview(){
  if (document.hidden) return;
  for (const tf of TFS){
    if (tf.id === state.tf.id) continue;
    try {
      const latest = await fetchCandles(tf, true);
      if (!latest.length || !state.cache[tf.id]) continue;
      const map = new Map(state.cache[tf.id].map(c => [c.ts, c]));
      for (const c of latest) map.set(c.ts, c);
      state.cache[tf.id] = [...map.values()].sort((a,b) => a.ts - b.ts);
    } catch(e) { /* 次回に再試行 */ }
    await sleep(60);
  }
  recomputeOverview();
  // 表示中TFのティッカー連動で現金表示も追随させる
  renderAcctTabs();
}
async function preloadOverview(){
  for (const tf of TFS){
    if (tf.id === state.tf.id || state.cache[tf.id]) continue;
    try { state.cache[tf.id] = await fetchCandles(tf, false, tf.ovCount); }
    catch(e) { /* 読み飛ばす */ }
    recomputeOverview();
  }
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
    if (state.candles.length && state.ticker){
      const last = state.candles[state.candles.length - 1], p = +state.ticker.last, now = Date.now();
      if (now < last.ts + state.tf.period){
        last.c = p; last.h = Math.max(last.h, p); last.l = Math.min(last.l, p);
        renderPosition(true);
        renderAcctTabs();
        drawChart();
      }
    }
  } catch(e) { setConn(false, '接続エラー（再試行中）'); }
}

/* ---------- 口座リセット ---------- */
function renderResetInfo(){
  $('resetAt').textContent = 'リセット時点: ' + fmtTime(state.resetTs) + '（これより前の売買は口座に含めません）';
}
function resetAccounts(){
  state.resetTs = Date.now();
  try { localStorage.setItem(RESET_KEY, String(state.resetTs)); } catch(e) { /* 保存できなくてもリセット自体は有効 */ }
  state.knownTrades = new Set();
  state.pulse = null;
  state.loadedOnce = false;
  refreshSim(true);
  recomputeOverview();
  state.loadedOnce = true;
  renderResetInfo();
}
$('resetBtn').onclick = resetAccounts;

/* ---------- 口座切替 / レバレッジ ---------- */
function switchAcct(acct){
  if (state.acct === acct) return;
  state.acct = acct;
  state.loadedOnce = false;
  refreshSim(true);
  state.loadedOnce = true;
  renderAcctTabs();
  renderChips();
}
document.querySelectorAll('.acct-tab').forEach(b => b.onclick = () => switchAcct(b.dataset.acct));
document.querySelectorAll('.lev-btn').forEach(b => b.onclick = () => {
  state.lev = +b.dataset.lev;
  state.loadedOnce = false;
  state.knownTrades = new Set([...state.knownTrades].filter(k => !k.startsWith('margin:')));
  refreshSim(true);
  recomputeOverview();
  state.loadedOnce = true;
});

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
  renderResetInfo();
  await pollTicker();
  await loadTF(state.tf);
  recomputeOverview();
  preloadOverview();
  setInterval(pollTicker, 5000);       // 現在値: 5秒ごと
  setInterval(refreshLatest, 15000);   // 表示中TFの足: 15秒ごと（最新バケットのみ）
  setInterval(refreshOverview, 60000); // 全TFの概要: 60秒ごと（最新バケットのみ）
})();
