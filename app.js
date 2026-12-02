'use strict';
/* ============================================================
   SolSentry — autonomous new-token risk agent for Solana.
   Runs entirely in the browser. No server, no funds, no trades.
   Data: CoinGecko API (market data) + public Solana RPC (on-chain).
   Every number shown comes from a live API call. Nothing is mocked.
   ============================================================ */
(function () {
  var CFG = window.SOLSENTRY_CONFIG || {};
  var CG_BASE = CFG.coingeckoBase || 'https://api.coingecko.com/api/v3';
  var RPC_URL = CFG.solanaRpc || 'https://api.mainnet-beta.solana.com';
  var STALE_MS = CFG.staleAfterMs || 600000;

  var LS = { feed: 'solsentry.feed.v1', log: 'solsentry.log.v1', stats: 'solsentry.stats.v1', key: 'solsentry.cgkey.v1', keyType: 'solsentry.cgkeytype.v1', settings: 'solsentry.settings.v1' };

  var $ = function (s) { return document.querySelector(s); };
  function esc(s) { return String(s == null ? '' : s).replace(/[&<>"']/g, function (c) { return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]; }); }
  function fmtUsd(n) {
    if (n == null || isNaN(n)) return '—';
    if (n >= 1e9) return '$' + (n / 1e9).toFixed(2) + 'B';
    if (n >= 1e6) return '$' + (n / 1e6).toFixed(2) + 'M';
    if (n >= 1e3) return '$' + (n / 1e3).toFixed(1) + 'K';
    return '$' + n.toFixed(2);
  }
  function fmtPrice(n) {
    if (n == null || isNaN(n)) return '—';
    if (n >= 1000) return '$' + n.toLocaleString(undefined, { maximumFractionDigits: 2 });
    if (n >= 1) return '$' + n.toFixed(2);
    if (n >= 0.01) return '$' + n.toFixed(4);
    if (n >= 0.0001) return '$' + n.toFixed(6);
    return '$' + n.toPrecision(3);
  }
  function fmtPct(n) { if (n == null || isNaN(n)) return '—'; return (n >= 0 ? '+' : '') + n.toFixed(1) + '%'; }
  function timeStr(ts) { return new Date(ts).toLocaleTimeString(undefined, { hour12: false }); }
  function sleep(ms) { return new Promise(function (r) { setTimeout(r, ms); }); }

  /* ---------------- state ---------------- */
  var state = {
    queue: [],          // candidate coins awaiting a deep check
    feed: [],           // published scores, newest first
    log: [],            // action log, newest first
    stats: { scanned: 0, published: 0, cycles: 0, high: 0 },
    running: false,
    lastScanAt: 0,
    cgStatus: '—', rpcStatus: '—',
    intervalMs: CFG.scanIntervalMs || 90000,
    deepPerCycle: CFG.deepPerCycle || 2,
    apiKey: null,
    keyType: null,      // 'demo' | 'pro' — picks the CoinGecko base + header
    apiCalls: 0         // CoinGecko calls made this session (quota visibility)
  };

  function save() {
    try {
      localStorage.setItem(LS.feed, JSON.stringify(state.feed.slice(0, 20)));
      localStorage.setItem(LS.log, JSON.stringify(state.log.slice(0, 120)));
      localStorage.setItem(LS.stats, JSON.stringify(state.stats));
      localStorage.setItem(LS.settings, JSON.stringify({ intervalMs: state.intervalMs, deepPerCycle: state.deepPerCycle }));
    } catch (e) { /* storage full/blocked: keep running in-memory */ }
  }
  function load() {
    try {
      state.feed = JSON.parse(localStorage.getItem(LS.feed) || '[]');
      state.log = JSON.parse(localStorage.getItem(LS.log) || '[]');
      var st = JSON.parse(localStorage.getItem(LS.stats) || 'null');
      if (st) state.stats = st;
      var set = JSON.parse(localStorage.getItem(LS.settings) || 'null');
      if (set) { state.intervalMs = set.intervalMs || state.intervalMs; state.deepPerCycle = set.deepPerCycle || state.deepPerCycle; }
      state.apiKey = localStorage.getItem(LS.key) || null;
      state.keyType = localStorage.getItem(LS.keyType) || null;
    } catch (e) { /* fresh start */ }
  }

  /* ---------------- UI: log, steps, pills ---------------- */
  var logEl = $('#log');
  function log(kind, msg) {
    var entry = { t: Date.now(), kind: kind, msg: msg };
    state.log.unshift(entry);
    if (state.log.length > 120) state.log.length = 120;
    renderLog();
  }
  function renderLog() {
    logEl.innerHTML = state.log.map(function (e) {
      return '<li><time>' + timeStr(e.t) + '</time><span class="kind-' + esc(e.kind) + '">' + esc(e.msg) + '</span></li>';
    }).join('') || '<li><time>—</time><span>No actions yet.</span></li>';
  }
  var STEP_ORDER = ['discover', 'fetch', 'verify', 'score', 'publish'];
  function setStep(active, doneNotes) {
    STEP_ORDER.forEach(function (s) {
      var li = document.querySelector('#steps li[data-step="' + s + '"]');
      if (!li) return;
      li.classList.toggle('active', s === active);
      li.classList.toggle('done', STEP_ORDER.indexOf(s) < STEP_ORDER.indexOf(active));
      var note = document.querySelector('#note-' + s);
      if (note && doneNotes && doneNotes[s]) note.textContent = doneNotes[s];
      else if (note && s !== active) note.textContent = '';
    });
    if (!active) STEP_ORDER.forEach(function (s) {
      var li = document.querySelector('#steps li[data-step="' + s + '"]');
      if (li) li.classList.remove('active', 'done');
    });
  }
  function think(msg) { $('#thinking').textContent = msg; }
  function setPill(id, text, cls) {
    var el = $(id);
    el.textContent = text;
    el.className = 'pill' + (cls ? ' ' + cls : '');
  }
  function refreshPills() {
    setPill('#pillCg', 'COINGECKO: ' + state.cgStatus, state.cgStatus === 'OK' ? 'ok' : (state.cgStatus === '—' ? '' : 'warn'));
    setPill('#pillRpc', 'SOLANA RPC: ' + state.rpcStatus, state.rpcStatus === 'OK' ? 'ok' : (state.rpcStatus === '—' ? '' : 'warn'));
  }

  /* ---------------- CoinGecko client (rate-limited, honest) ---------------- */
  var lastCgCall = 0, cgBackoffUntil = 0;
  function cgBase() {
    // Pro / Analyst keys (incl. the hackathon Analyst key) live on the Pro
    // API; Demo keys and keyless use the public API. A Pro key sent to the
    // public base is rejected with error 10010.
    if (state.apiKey && state.keyType === 'pro') return CFG.coingeckoProBase || 'https://pro-api.coingecko.com/api/v3';
    return CG_BASE;
  }
  function cgHeaders() {
    var h = { 'Accept': 'application/json' };
    if (state.apiKey) h[state.keyType === 'pro' ? 'x-cg-pro-api-key' : 'x-cg-demo-api-key'] = state.apiKey;
    return h;
  }
  async function cgFetch(path) {
    var now = Date.now();
    if (now < cgBackoffUntil) throw new Error('CoinGecko backoff until ' + new Date(cgBackoffUntil).toLocaleTimeString());
    var gap = state.apiKey ? 1200 : 6000; // public API: stay well under ~10 calls/min
    var wait = lastCgCall + gap - now;
    if (wait > 0) await sleep(wait);
    lastCgCall = Date.now();
    state.apiCalls++;
    var callsEl = document.querySelector('#statCalls');
    if (callsEl) callsEl.textContent = state.apiCalls;
    var ctrl = new AbortController();
    var to = setTimeout(function () { ctrl.abort(); }, 12000);
    try {
      var res = await fetch(cgBase() + path, { headers: cgHeaders(), signal: ctrl.signal });
      if (res.status === 429) {
        var retry = parseInt(res.headers.get('Retry-After') || '60', 10) * 1000;
        cgBackoffUntil = Date.now() + retry;
        state.cgStatus = 'RATE LIMITED';
        refreshPills();
        throw new Error('CoinGecko 429 — backing off ' + Math.round(retry / 1000) + 's');
      }
      if (!res.ok) throw new Error('CoinGecko HTTP ' + res.status + ' on ' + path);
      state.cgStatus = 'OK';
      refreshPills();
      return await res.json();
    } finally { clearTimeout(to); }
  }

  /* ---------------- Solana RPC client ---------------- */
  async function rpcCall(method, params) {
    var ctrl = new AbortController();
    var to = setTimeout(function () { ctrl.abort(); }, 12000);
    try {
      var res = await fetch(RPC_URL, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: method, params: params }),
        signal: ctrl.signal
      });
      if (!res.ok) throw new Error('Solana RPC HTTP ' + res.status);
      var j = await res.json();
      if (j.error) throw new Error('Solana RPC: ' + j.error.message);
      state.rpcStatus = 'OK';
      refreshPills();
      return j.result;
    } finally { clearTimeout(to); }
  }
  // getTokenLargestAccounts is rate-limited per-IP on the public RPC
  // (HTTP 429 "Too many requests for a specific RPC call"). Retry it once
  // after 5 s — the limit often clears that fast.
  async function rpcCallRetry429(method, params) {
    try {
      return await rpcCall(method, params);
    } catch (e) {
      if (/429/.test(e.message)) {
        log('warn', 'Solana RPC 429 on ' + method + ' — retrying once in 5s');
        await sleep(5000);
        return await rpcCall(method, params);
      }
      throw e;
    }
  }
  function parseMint(base64data) {
    // SPL Token / Token-2022 mint layout: bytes 0-3 mintAuthority option (u32 LE),
    // 4-35 mintAuthority pubkey, 46-49 freezeAuthority option, 50-81 freezeAuthority.
    var bin = atob(base64data);
    var b = new Uint8Array(bin.length);
    for (var i = 0; i < bin.length; i++) b[i] = bin.charCodeAt(i);
    function u32(o) { return b[o] | (b[o + 1] << 8) | (b[o + 2] << 16) | (b[o + 3] << 24); }
    return { mintAuthorityLive: u32(0) === 1, freezeAuthorityLive: u32(46) === 1 };
  }

  /* ---------------- scoring ---------------- */
  function verdictFor(score) {
    if (score >= 75) return 'EXTREME';
    if (score >= 50) return 'HIGH';
    if (score >= 25) return 'MODERATE';
    return 'LOW';
  }
  function computeScore(market, onchain) {
    var factors = [], score = 0;
    function add(label, detail, pts) {
      factors.push({ label: label, detail: detail, points: pts });
      score += pts;
    }
    // On-chain factors
    if (onchain && onchain.checked) {
      add('Mint authority', onchain.mintAuthorityLive ? 'STILL LIVE — supply can be inflated' : 'Revoked', onchain.mintAuthorityLive ? 25 : 0);
      add('Freeze authority', onchain.freezeAuthorityLive ? 'STILL LIVE — accounts can be frozen' : 'Revoked', onchain.freezeAuthorityLive ? 10 : 0);
      if (onchain.top10Share != null) {
        var s = Math.round(onchain.top10Share * 100);
        add('Holder concentration', 'Top-10 holders hold ' + s + '% of supply', s > 70 ? 20 : s > 50 ? 14 : s > 30 ? 8 : 0);
      } else {
        add('Holder concentration', 'Could not be read from RPC', 0);
      }
    } else {
      add('On-chain verification', 'UNAVAILABLE — mint not found or RPC failed; score excludes on-chain factors', 0);
    }
    // Market factors (all from CoinGecko). Be defensive about types: the
    // /coins/{id} detail endpoint returns some fields as per-currency
    // objects, the /coins/markets list as plain numbers.
    var mcap = (market.market_cap && market.market_cap > 0) ? market.market_cap : (market.fully_diluted_valuation || 0);
    add('Market cap', mcap > 0 ? fmtUsd(mcap) : 'Not reported', mcap > 0 && mcap < 1e5 ? 12 : mcap < 1e6 ? 8 : mcap < 1e7 ? 3 : 0);
    var chg = (typeof market.price_change_percentage_24h === 'number') ? market.price_change_percentage_24h : null;
    var achg = Math.abs(chg || 0);
    add('24h price move', fmtPct(chg) + ' in 24h', achg >= 100 ? 12 : achg >= 50 ? 8 : achg >= 25 ? 4 : 0);
    if (mcap > 0 && market.total_volume != null) {
      var ratio = market.total_volume / mcap;
      add('Liquidity', '24h volume / market cap = ' + ratio.toFixed(3), ratio < 0.02 ? 8 : 0);
    } else {
      add('Liquidity', 'Volume or market cap not reported', 0);
    }
    var athChg = (typeof market.ath_change_percentage === 'number') ? market.ath_change_percentage : null;
    add('ATH drawdown', athChg != null ? athChg.toFixed(1) + '% below all-time high' : 'ATH not reported', (athChg != null && athChg <= -95) ? 5 : 0);
    if (market.circulating_supply > 0 && market.total_supply > 0) {
      var circ = market.circulating_supply / market.total_supply;
      add('Supply overhang', 'Circulating is ' + (circ * 100).toFixed(1) + '% of total supply', circ < 0.1 ? 5 : 0);
    } else {
      add('Supply overhang', 'Supply data not reported', 0);
    }
    score = Math.max(0, Math.min(100, score));
    return { score: score, verdict: verdictFor(score), factors: factors, partial: !(onchain && onchain.checked) };
  }

  /* ---------------- discovery ---------------- */
  function heatOf(m) {
    var chg = Math.abs(m.price_change_percentage_24h || 0);
    var vol = Math.min(Math.log10((m.total_volume || 0) + 1), 6);
    var mcap = m.market_cap || m.fully_diluted_valuation || 0;
    return chg * vol + (mcap > 0 && mcap < 1e6 ? 15 : mcap < 1e7 ? 8 : 0) + (mcap > 0 && mcap < 1e5 ? 10 : 0);
  }
  function upsertCandidate(c) {
    var ex = state.queue.find(function (q) { return q.id === c.id; });
    if (ex) { if (c.market) ex.market = c.market; if (c.heat) ex.heat = Math.max(ex.heat || 0, c.heat); return; }
    state.queue.push(c);
  }
  async function discover() {
    setStep('discover'); think('Discovering candidates from CoinGecko trending + Solana long tail…');
    var found = 0;
    try {
      var trending = await cgFetch('/search/trending');
      (trending.coins || []).forEach(function (w) {
        var it = w.item || {};
        if (it.id) { upsertCandidate({ id: it.id, symbol: it.symbol, name: it.name, image: it.large || it.small || '', source: 'trending', heat: 20, market: null, lastDeep: 0 }); found++; }
      });
      log('scan', 'Trending: ' + ((trending.coins || []).length) + ' coins');
    } catch (e) { log('warn', 'Trending fetch failed: ' + e.message); }
    try {
      var small = await cgFetch('/coins/markets?vs_currency=usd&category=solana-ecosystem&order=market_cap_asc&per_page=50&page=1&price_change_percentage=24h&sparkline=false');
      var kept = (small || []).filter(function (m) { return ((m.market_cap || 0) > 0 || (m.fully_diluted_valuation || 0) > 0) && (m.total_volume || 0) >= 500; });
      kept.sort(function (a, b) { return heatOf(b) - heatOf(a); }).slice(0, 10).forEach(function (m) {
        upsertCandidate({ id: m.id, symbol: m.symbol, name: m.name, image: m.image || '', source: 'small-cap', heat: heatOf(m), market: m, lastDeep: 0 }); found++;
      });
      log('scan', 'Small-cap scan: ' + kept.length + ' liquid long-tail tokens');
    } catch (e) { log('warn', 'Small-cap scan failed: ' + e.message); }
    try {
      var active = await cgFetch('/coins/markets?vs_currency=usd&category=solana-ecosystem&order=volume_desc&per_page=25&page=1&price_change_percentage=24h&sparkline=false');
      (active || []).filter(function (m) { return ((m.market_cap || 0) > 0 || (m.fully_diluted_valuation || 0) > 0); })
        .sort(function (a, b) { return heatOf(b) - heatOf(a); }).slice(0, 5).forEach(function (m) {
          upsertCandidate({ id: m.id, symbol: m.symbol, name: m.name, image: m.image || '', source: 'high-volume', heat: heatOf(m), market: m, lastDeep: 0 }); found++;
        });
      log('scan', 'Volume scan: ' + ((active || []).length) + ' active Solana-ecosystem tokens');
    } catch (e) { log('warn', 'Volume scan failed: ' + e.message); }
    // Trim queue: never-checked first, then highest heat; drop scored-in-last-30m.
    var cutoff = Date.now() - 30 * 60 * 1000;
    state.queue = state.queue.filter(function (q) { return q.lastDeep < cutoff || q.lastDeep === 0; })
      .sort(function (a, b) { return (a.lastDeep === 0 ? -1 : b.lastDeep === 0 ? 1 : 0) || ((b.heat || 0) - (a.heat || 0)); })
      .slice(0, 14);
    log('scan', 'Candidate queue: ' + state.queue.length + ' tokens (' + found + ' discovered this cycle)');
    setStep('fetch', null);
    return state.queue.length;
  }

  /* ---------------- deep check: market + on-chain ---------------- */
  async function deepCheck(cand) {
    cand.lastDeep = Date.now();
    think('Fetching market data for ' + cand.name + ' (' + cand.symbol + ')…');
    var detail;
    try {
      detail = await cgFetch('/coins/' + encodeURIComponent(cand.id) + '?localization=false&tickers=false&market_data=true&community_data=false&developer_data=false&sparkline=false');
    } catch (e) {
      log('warn', cand.symbol.toUpperCase() + ': market detail failed — ' + e.message);
      return null;
    }
    var market = detail.market_data || {};
    var m = {
      id: cand.id, symbol: cand.symbol, name: cand.name, image: cand.image || detail.image?.large || '',
      current_price: market.current_price ? market.current_price.usd : null,
      market_cap: market.market_cap ? market.market_cap.usd : null,
      fully_diluted_valuation: market.fully_diluted_valuation ? market.fully_diluted_valuation.usd : null,
      total_volume: market.total_volume ? market.total_volume.usd : null,
      price_change_percentage_24h: market.price_change_percentage_24h,
      ath: market.ath ? market.ath.usd : null,
      // NOTE: in /coins/{id} market_data, ath_change_percentage is an object
      // keyed by currency ({usd: …}), unlike the /coins/markets list endpoint
      // where it is a plain number. Take the USD value.
      ath_change_percentage: market.ath_change_percentage ? market.ath_change_percentage.usd : null,
      circulating_supply: market.circulating_supply,
      total_supply: market.total_supply,
      last_updated: detail.last_updated
    };
    var mint = detail.platforms && detail.platforms.solana ? detail.platforms.solana : null;
    if (!mint) {
      log('scan', cand.symbol.toUpperCase() + ': no Solana contract on CoinGecko — skipped (not a Solana token)');
      state.queue = state.queue.filter(function (q) { return q.id !== cand.id; });
      state.stats.scanned++;
      return null;
    }
    setStep('verify'); think('Verifying ' + cand.symbol.toUpperCase() + ' on-chain — mint ' + mint.slice(0, 8) + '…');
    var onchain = { checked: false, mint: mint };
    try {
      var results = await Promise.allSettled([
        rpcCall('getAccountInfo', [mint, { encoding: 'base64', commitment: 'confirmed' }]),
        rpcCallRetry429('getTokenLargestAccounts', [mint, { commitment: 'confirmed' }]),
        rpcCall('getTokenSupply', [mint, { commitment: 'confirmed' }])
      ]);
      var acc = results[0].status === 'fulfilled' ? results[0].value : null;
      var largest = results[1].status === 'fulfilled' ? results[1].value : null;
      var supply = results[2].status === 'fulfilled' ? results[2].value : null;
      if (acc && acc.value && acc.value.data && acc.value.data[0]) {
        var parsed = parseMint(acc.value.data[0]);
        onchain.checked = true;
        onchain.mintAuthorityLive = parsed.mintAuthorityLive;
        onchain.freezeAuthorityLive = parsed.freezeAuthorityLive;
        log('verify', cand.symbol.toUpperCase() + ': mint authority ' + (parsed.mintAuthorityLive ? 'LIVE' : 'revoked') + ', freeze authority ' + (parsed.freezeAuthorityLive ? 'LIVE' : 'revoked'));
      } else {
        log('warn', cand.symbol.toUpperCase() + ': mint account not found on Solana RPC');
      }
      if (largest && largest.value && supply && supply.value && supply.value.uiAmount) {
        var top = largest.value.slice(0, 10).reduce(function (s, a) { return s + (a.uiAmount || 0); }, 0);
        onchain.top10Share = top / supply.value.uiAmount;
        log('verify', cand.symbol.toUpperCase() + ': top-10 holders = ' + (onchain.top10Share * 100).toFixed(1) + '% of supply');
      } else if (results[1].status !== 'fulfilled' || results[2].status !== 'fulfilled') {
        log('warn', cand.symbol.toUpperCase() + ': holder data unavailable from RPC');
      }
    } catch (e) {
      state.rpcStatus = 'DEGRADED'; refreshPills();
      log('error', cand.symbol.toUpperCase() + ': Solana RPC check failed — ' + e.message);
    }
    setStep('score'); think('Scoring ' + cand.symbol.toUpperCase() + '…');
    var res = computeScore(m, onchain);
    setStep('publish');
    publishScore(m, res, onchain, mint, cand.source);
    state.stats.scanned++;
    return res;
  }

  function publishScore(m, res, onchain, mint, source) {
    var entry = {
      id: m.id, symbol: m.symbol, name: m.name, image: m.image,
      price: m.current_price, chg24h: m.price_change_percentage_24h,
      mcap: m.market_cap || m.fully_diluted_valuation, volume: m.total_volume,
      score: res.score, verdict: res.verdict, factors: res.factors, partial: res.partial,
      mint: mint, source: source, scoredAt: Date.now(),
      cgUrl: 'https://www.coingecko.com/en/coins/' + m.id,
      solscanUrl: 'https://solscan.io/token/' + mint
    };
    state.feed = state.feed.filter(function (f) { return f.id !== m.id; });
    state.feed.unshift(entry);
    if (state.feed.length > 20) state.feed.length = 20;
    state.stats.published++;
    if (res.score >= 50) state.stats.high++;
    log('score', m.symbol.toUpperCase() + ': risk ' + res.score + '/100 ' + res.verdict + (res.partial ? ' (partial data)' : ''));
    renderFeed(); save();
  }

  /* ---------------- rendering ---------------- */
  function verdictColor(v) {
    return { LOW: 'var(--low)', MODERATE: 'var(--moderate)', HIGH: 'var(--high)', EXTREME: 'var(--extreme)' }[v] || 'var(--low)';
  }
  function renderFeed() {
    var feed = $('#feed');
    var sorted = state.feed.slice().sort(function (a, b) { return b.score - a.score; });
    $('#feedEmpty').classList.toggle('hidden', sorted.length > 0);
    var stale = Date.now() - state.lastScanAt > STALE_MS && state.lastScanAt > 0;
    $('#feedMeta').textContent = sorted.length
      ? sorted.length + ' scored tokens · ' + (stale ? 'data stale — last scan ' + timeStr(state.lastScanAt) : 'updated ' + timeStr(state.lastScanAt))
      : 'Waiting for the first scan…';
    feed.innerHTML = sorted.map(function (e) {
      var top = e.factors.filter(function (f) { return f.points > 0; }).slice(0, 3);
      var traceRows = e.factors.map(function (f) {
        return '<tr><td>' + esc(f.label) + '</td><td>' + esc(f.detail) + '</td><td>' + (f.points > 0 ? '+' + f.points : '0') + '</td></tr>';
      }).join('');
      return '<article class="token-card">' +
        '<div class="tc-head">' +
          (e.image ? '<img src="' + esc(e.image) + '" alt="" loading="lazy" onerror="this.remove()">' : '') +
          '<div><div class="tc-name">' + esc(e.name) + '</div><div class="tc-sym">' + esc(e.symbol) + ' · via ' + esc(e.source || 'scan') + '</div></div>' +
          '<div class="tc-price">' + fmtPrice(e.price) + '<span class="chg ' + ((e.chg24h || 0) >= 0 ? 'up' : 'down') + '">' + fmtPct(e.chg24h) + ' / 24h</span></div>' +
        '</div>' +
        '<div class="score-row">' +
          '<div class="ring" style="--p:' + e.score + '; --c:' + verdictColor(e.verdict) + '"><div class="ring-inner">' + e.score + '</div></div>' +
          '<div><span class="verdict ' + e.verdict.toLowerCase() + '">' + e.verdict + ' RISK</span> ' +
          (e.partial ? '<span class="badge warn">PARTIAL DATA</span>' : '<span class="badge ok">ON-CHAIN VERIFIED</span>') + '</div>' +
        '</div>' +
        '<div class="tc-metrics">' +
          '<span><span class="lbl">Market cap</span><br><b>' + fmtUsd(e.mcap) + '</b></span>' +
          '<span><span class="lbl">24h volume</span><br><b>' + fmtUsd(e.volume) + '</b></span>' +
        '</div>' +
        (top.length ? '<ul class="factors">' + top.map(function (f) {
          return '<li><span>' + esc(f.label) + ' — ' + esc(f.detail) + '</span><span class="pts">+' + f.points + '</span></li>';
        }).join('') + '</ul>' : '<p class="muted">No risk factors triggered — cleanest score in this batch.</p>') +
        '<details class="trace"><summary>Reasoning trace — every factor, every number</summary>' +
          '<table><tr><th>Factor</th><th>Observed value</th><th>Points</th></tr>' + traceRows + '</table>' +
          '<p class="muted">Score ' + e.score + '/100 · ' + e.verdict + ' · Sources: CoinGecko API market data + Solana RPC on-chain checks.</p>' +
        '</details>' +
        '<div class="tc-links"><a href="' + esc(e.cgUrl) + '" target="_blank" rel="noopener">CoinGecko ↗</a><a href="' + esc(e.solscanUrl) + '" target="_blank" rel="noopener">Solscan ↗</a><span class="tc-time">Scored ' + timeStr(e.scoredAt) + '</span></div>' +
      '</article>';
    }).join('');
  }
  function renderStats() {
    $('#statScanned').textContent = state.stats.scanned;
    $('#statPublished').textContent = state.stats.published;
    $('#statCycles').textContent = state.stats.cycles;
    $('#statHigh').textContent = state.stats.high;
    $('#statCalls').textContent = state.apiCalls;
    $('#lastScan').textContent = state.lastScanAt ? 'Last scan: ' + timeStr(state.lastScanAt) : 'Last scan: —';
  }

  /* ---------------- scan cycle ---------------- */
  var timer = null;
  async function cycle(firstRun) {
    if (state.running) { log('scan', 'Cycle skipped — a scan is already running'); return; }
    state.running = true;
    setPill('#pillAgent', 'AGENT: SCANNING', 'ok');
    $('#btnScan').disabled = true;
    try {
      var n = await discover();
      var deep = firstRun ? Math.max(state.deepPerCycle, 3) : state.deepPerCycle;
      var done = 0;
      while (done < deep && state.queue.length) {
        var cand = state.queue[0];
        // Re-sort each time so newly discovered hot tokens jump the queue.
        state.queue.sort(function (a, b) { return (a.lastDeep === 0 ? -1 : b.lastDeep === 0 ? 1 : 0) || ((b.heat || 0) - (a.heat || 0)); });
        cand = state.queue[0];
        try {
          await deepCheck(cand);
        } catch (e) {
          // One bad token must never kill the whole cycle.
          log('error', cand.symbol.toUpperCase() + ': deep-check failed — ' + e.message);
        }
        done++;
      }
      if (!done) log('scan', 'No candidates to deep-check this cycle');
      state.stats.cycles++;
      state.lastScanAt = Date.now();
      setStep(null); think('Idle — next scan in ' + Math.round(state.intervalMs / 1000) + 's. ' + state.queue.length + ' candidates queued.');
      log('scan', 'Cycle complete: ' + done + ' deep-check(s), ' + state.feed.length + ' scores live');
    } catch (e) {
      log('error', 'Cycle failed: ' + e.message);
      setStep(null); think('Cycle failed — will retry on schedule. See the log.');
    } finally {
      state.running = false;
      setPill('#pillAgent', 'AGENT: IDLE', '');
      $('#btnScan').disabled = false;
      renderStats(); renderFeed(); save();
    }
  }
  function armTimer() {
    if (timer) clearInterval(timer);
    timer = setInterval(function () { cycle(false); }, state.intervalMs);
  }

  /* ---------------- settings ---------------- */
  function bindSettings() {
    $('#selInterval').value = String(state.intervalMs);
    $('#selDeep').value = String(state.deepPerCycle);
    $('#selInterval').addEventListener('change', function (e) {
      state.intervalMs = parseInt(e.target.value, 10);
      armTimer(); save();
      log('scan', 'Scan interval set to ' + (state.intervalMs / 1000) + 's');
    });
    $('#selDeep').addEventListener('change', function (e) {
      state.deepPerCycle = parseInt(e.target.value, 10);
      save();
      log('scan', 'Deep-checks per cycle set to ' + state.deepPerCycle);
    });
    $('#btnScan').addEventListener('click', function () { cycle(false); });
    $('#btnKey').addEventListener('click', function () {
      $('#keyBox').classList.toggle('hidden');
      if (state.apiKey) $('#inpKey').value = state.apiKey;
      if (state.keyType) $('#selKeyType').value = state.keyType;
    });
    $('#btnSaveKey').addEventListener('click', function () {
      var k = $('#inpKey').value.trim();
      if (!k) { $('#keyStatus').textContent = 'No key entered.'; return; }
      state.apiKey = k;
      state.keyType = $('#selKeyType').value;
      try {
        localStorage.setItem(LS.key, k);
        localStorage.setItem(LS.keyType, state.keyType);
      } catch (e) {}
      var base = state.keyType === 'pro' ? 'pro-api.coingecko.com' : 'api.coingecko.com';
      $('#keyStatus').textContent = 'Key saved in this browser only (' + (state.keyType === 'pro' ? 'Pro / Analyst' : 'Demo') + ' key → ' + base + '). Rate limits are now the key\u2019s limits.';
      log('scan', 'CoinGecko API key saved locally (' + state.keyType + ' key, never leaves this browser except to CoinGecko)');
    });
    $('#btnRemoveKey').addEventListener('click', function () {
      state.apiKey = null;
      state.keyType = null;
      try { localStorage.removeItem(LS.key); localStorage.removeItem(LS.keyType); } catch (e) {}
      $('#inpKey').value = '';
      $('#keyStatus').textContent = 'Key removed — running on the public CoinGecko API.';
      log('scan', 'CoinGecko API key removed');
    });
    $('#btnClear').addEventListener('click', function () {
      if (!confirm('Clear all saved scores and the action log? (Your API key is kept.)')) return;
      state.feed = []; state.log = []; state.stats = { scanned: 0, published: 0, cycles: 0, high: 0 };
      state.queue = []; state.lastScanAt = 0;
      save(); renderFeed(); renderLog(); renderStats();
      log('scan', 'Saved data cleared by user');
    });
    if (state.apiKey) $('#keyStatus').textContent = 'A ' + (state.keyType === 'pro' ? 'Pro / Analyst' : 'Demo') + ' key is saved in this browser. Rate limits are the key\u2019s limits.';
  }

  /* ---------------- init ---------------- */
  load();
  bindSettings();
  refreshPills();
  renderFeed(); renderLog(); renderStats();
  if (state.feed.length) {
    $('#feedMeta').textContent = state.feed.length + ' scores restored from a previous session — re-scanning now to refresh them.';
    log('scan', 'Restored ' + state.feed.length + ' scores and ' + state.log.length + ' log entries from the previous session');
  }
  setPill('#pillAgent', 'AGENT: SCANNING', 'ok');
  // ?autostart=0 pauses the agent on load (handy for inspecting the UI or
  // recording the demo video) — press "Run scan now" to start it.
  var params = new URLSearchParams(location.search);
  if (params.get('autostart') === '0') {
    setPill('#pillAgent', 'AGENT: PAUSED', 'warn');
    think('Paused via ?autostart=0 — press "Run scan now" to start the agent.');
    log('scan', 'Agent paused by URL (?autostart=0). Press "Run scan now" to start.');
  } else {
    cycle(true);
    armTimer();
  }

  // Read-only inspection hook (handy for debugging and the demo video).
  window.__solsentry = { version: '1.0.0', state: state };
})();
