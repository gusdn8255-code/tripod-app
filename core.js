/* TRIPOD 2.0 core logic shared by the app (browser) and the daily job (node).
 * - ledger -> positions (shares, cash, principal)
 * - what to do now (stage change, semiannual rebalance, idle cash, nothing)
 * - order plan: SGOV sold first when it funds buys, LOC buys and MOC sells at the close,
 *   SGOV bought with what is left on the next session
 * - performance: equity curve, time-weighted return, CAGR, monthly average, MDD
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.TripodCore = factory();
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  var STAGES = ['NOPOD', 'MONOPOD', 'BIPOD', 'TRIPOD'];
  var TIERS = {
    Max: {
      TRIPOD: { TQQQ: 0.6, UPRO: 0.4 },
      BIPOD: { TQQQ: 0.45, UPRO: 0.3, SGOV: 0.25 },
      MONOPOD: { TQQQ: 0.3, UPRO: 0.2, SGOV: 0.5 },
      NOPOD: { SGOV: 1 }
    },
    Core: {
      TRIPOD: { QLD: 0.6, SSO: 0.4 },
      BIPOD: { QLD: 0.6, SSO: 0.4 },
      MONOPOD: { QNDX: 0.6, SPYM: 0.4 },
      NOPOD: { SGOV: 1 }
    },
    Base: {
      TRIPOD: { QNDX: 0.3, QLD: 0.3, SPYM: 0.2, SSO: 0.2 },
      BIPOD: { QNDX: 0.3, QLD: 0.3, SPYM: 0.2, SSO: 0.2 },
      MONOPOD: { QNDX: 0.6, SPYM: 0.4 },
      NOPOD: { SGOV: 1 }
    }
  };
  var CASHLIKE = { SGOV: true };
  var LEVERAGE = { TQQQ: 3, UPRO: 3, QLD: 2, SSO: 2, QNDX: 1, SPYM: 1, QQQ: 1, SPY: 1, SGOV: 0 };
  var DEFAULTS = {
    tier: 'Max',
    buyBuffer: { 3: 0.07, 2: 0.05, 1: 0.03 }, // LOC buy limit above the last close
    sellType: 'MOC',                          // 'MOC' or 'LOC'
    sellBuffer: 0.09,                         // LOC sell limit below the last close
    sgovBuyBuffer: 0.002,
    sgovSellBuffer: 0.01,
    minInvestUsd: 100,                        // idle cash below this is left alone
    idleCashPct: 0.005,                       // ... and below this share of the portfolio
    feeRate: 0                                // commission estimate used for cash planning
  };
  var EPS = 1e-9;

  function opts(o) {
    var r = {};
    var k;
    for (k in DEFAULTS) r[k] = DEFAULTS[k];
    if (o) for (k in o) if (o[k] !== undefined && o[k] !== null) r[k] = o[k];
    if (o && o.buyBuffer) {
      r.buyBuffer = {};
      for (k in DEFAULTS.buyBuffer) r.buyBuffer[k] = DEFAULTS.buyBuffer[k];
      for (k in o.buyBuffer) r.buyBuffer[k] = o.buyBuffer[k];
    }
    return r;
  }

  function ceilCents(x) { return Math.ceil(x * 100 - 1e-7) / 100; }
  function floorCents(x) { return Math.floor(x * 100 + 1e-7) / 100; }
  function round2(x) { return Math.round(x * 100) / 100; }

  // ------------------------------------------------------------------ ledger
  function sortEntries(entries) {
    var order = { deposit: 0, withdraw: 1, trade: 2, cash: 3, rebalance: 4, hold: 5 };
    return (entries || []).slice().sort(function (a, b) {
      if (a.date !== b.date) return a.date < b.date ? -1 : 1;
      var oa = order[a.type] === undefined ? 9 : order[a.type];
      var ob = order[b.type] === undefined ? 9 : order[b.type];
      if (a.type === 'trade' && b.type === 'trade' && a.side !== b.side) return a.side === 'sell' ? -1 : 1;
      if (oa !== ob) return oa - ob;
      return (a.ts || '') < (b.ts || '') ? -1 : (a.ts || '') > (b.ts || '') ? 1 : 0;
    });
  }

  function positions(ledger, asOf) {
    var p = {
      shares: {}, cost: {}, cash: 0, principalUsd: 0, principalKrw: 0,
      firstDate: null, lastRebalance: null, realized: 0, fees: 0, income: 0, count: 0, held: 0, holds: []
    };
    var list = sortEntries(ledger && ledger.entries);
    for (var i = 0; i < list.length; i++) {
      var e = list[i];
      if (asOf && e.date > asOf) break;
      p.count++;
      if (!p.firstDate && (e.type === 'deposit' || e.type === 'trade')) p.firstDate = e.date;
      if (e.type === 'deposit') {
        p.cash += +e.usd;
        p.principalUsd += +e.usd;
        p.principalKrw += e.krw ? +e.krw : +e.usd * (+e.fx || 0);
      } else if (e.type === 'withdraw') {
        p.cash -= +e.usd;
        p.principalUsd -= +e.usd;
        p.principalKrw -= e.krw ? +e.krw : +e.usd * (+e.fx || 0);
      } else if (e.type === 'trade') {
        var t = e.ticker;
        var amt = +e.shares * +e.price;
        var fee = +(e.fee || 0);
        if (!p.shares[t]) { p.shares[t] = 0; p.cost[t] = 0; }
        if (e.side === 'buy') {
          p.cash -= amt + fee;
          p.shares[t] += +e.shares;
          p.cost[t] += amt + fee;
        } else {
          var avg = p.shares[t] > EPS ? p.cost[t] / p.shares[t] : 0;
          p.cash += amt - fee;
          p.realized += amt - fee - avg * +e.shares;
          p.cost[t] -= avg * +e.shares;
          p.shares[t] -= +e.shares;
          if (Math.abs(p.shares[t]) < 1e-7) { p.shares[t] = 0; p.cost[t] = 0; }
        }
        p.fees += fee;
      } else if (e.type === 'cash') {
        p.cash += +e.usd;
        p.income += +e.usd;
      } else if (e.type === 'rebalance') {
        p.lastRebalance = { date: e.date, stage: e.stage, reason: e.reason || '', tier: e.tier || null };
      } else if (e.type === 'hold') {
        p.held += +e.usd;
        p.holds.push(e);
      }
    }
    p.cash = round2(p.cash);
    p.held = round2(p.held);
    return p;
  }

  function holdingsValue(pos, prices) {
    var v = 0;
    for (var t in pos.shares) if (pos.shares[t] > EPS) v += pos.shares[t] * priceOf(prices, t);
    return v;
  }

  function priceOf(prices, t) {
    var x = prices && prices[t];
    if (x && typeof x === 'object') x = x.close;
    if (!(x > 0)) throw new Error('가격 없음: ' + t);
    return +x;
  }

  // ------------------------------------------------------------------ what to do now
  function minPrice(weights, prices) {
    var m = Infinity;
    for (var t in weights) if (weights[t] > 0) {
      try { m = Math.min(m, priceOf(prices, t)); } catch (e) { /* ignore */ }
    }
    return m === Infinity ? 0 : m;
  }

  function pendingAction(state, pos, settings) {
    var o = opts(settings);
    var stage = state.stage;
    var weights = TIERS[o.tier][stage];
    var has = false;
    for (var t in pos.shares) if (pos.shares[t] > EPS) has = true;
    var lr = pos.lastRebalance;
    var avail = pos.cash - (pos.held || 0);
    if (!has && avail < o.minInvestUsd) return { mode: 'empty', stage: stage };
    if (!has) return { mode: 'initial', stage: stage, reason: '첫 매수' };
    if (!lr) return { mode: 'rebalance', stage: stage, reason: '보유 비중을 ' + stage + ' 기준으로 맞추는 중' };
    // Records written before the tier was saved with them were all Max (the only tier then in use).
    var lrTier = lr.tier || 'Max';
    if (lrTier !== o.tier) {
      return { mode: 'rebalance', stage: stage, from: lr.stage, reason: '운용 방식을 ' + lrTier + '에서 ' + o.tier + '로 바꿔 리밸런싱', tierChange: true };
    }
    if (lr.stage !== stage) {
      return { mode: 'rebalance', stage: stage, from: lr.stage, reason: lr.stage + ' 기준 보유 → ' + stage + '로 리밸런싱', since: state.since };
    }
    var semi = state.last_semiannual;
    if (semi && lr.date < semi.trade_date && semi.trade_date <= state.trade_date) {
      return { mode: 'rebalance', stage: stage, reason: '반기 리밸런싱(' + semi.check_date.slice(0, 7) + ')', semiannual: semi };
    }
    var px = state.pricesLast || {};
    var mp = minPrice(weights, px);
    var V = avail;
    for (t in pos.shares) if (pos.shares[t] > EPS) { try { V += pos.shares[t] * priceOf(px, t); } catch (e) { /* no price */ } }
    if (avail >= Math.max(o.minInvestUsd, mp, o.idleCashPct * V)) return { mode: 'invest', stage: stage, reason: '예수금으로 모자란 종목 채우기' };
    return { mode: 'none', stage: stage };
  }

  // ------------------------------------------------------------------ cash-flow rebalancing
  /* New money goes to whatever is furthest below target: find X so that
   * sum over target tickers of max(0, w*X - current) equals the cash, then buy up to w*X.
   * Nothing is sold. Returns the dollar amount to buy per ticker. */
  function fillBuy(cur, weights, cash) {
    var ts = Object.keys(weights).filter(function (t) { return weights[t] > 0; });
    var out = {};
    if (!(cash > 0) || !ts.length) return out;
    var f = function (X) { return ts.reduce(function (a, t) { return a + Math.max(0, weights[t] * X - (cur[t] || 0)); }, 0); };
    var lo = 0, hi = cash + ts.reduce(function (a, t) { return a + (cur[t] || 0); }, 0);
    for (var k = 0; k < 60 && f(hi) < cash; k++) hi *= 2;
    for (var i = 0; i < 100; i++) { var mid = (lo + hi) / 2; if (f(mid) < cash) lo = mid; else hi = mid; }
    ts.forEach(function (t) { out[t] = Math.max(0, weights[t] * hi - (cur[t] || 0)); });
    return out;
  }

  /* Cash for a withdrawal comes from whatever is furthest above target (holdings outside
   * the target first): find X so that sum of max(0, current - w*X) equals the amount. */
  function fillSell(cur, weights, need) {
    var ts = Object.keys(cur).filter(function (t) { return cur[t] > 0; });
    var out = {};
    if (!(need > 0) || !ts.length) return out;
    var total = ts.reduce(function (a, t) { return a + cur[t]; }, 0);
    if (need >= total - 1e-9) { ts.forEach(function (t) { out[t] = cur[t]; }); return out; }
    var outside = ts.filter(function (t) { return !(weights[t] > 0); });
    var outVal = outside.reduce(function (a, t) { return a + cur[t]; }, 0);
    if (need <= outVal) { outside.forEach(function (t) { out[t] = cur[t] * need / outVal; }); return out; }
    var g = function (X) { return ts.reduce(function (a, t) { return a + Math.max(0, cur[t] - (weights[t] || 0) * X); }, 0); };
    var lo = 0, hi = 0;
    ts.forEach(function (t) { if (weights[t] > 0) hi = Math.max(hi, cur[t] / weights[t]); });
    for (var i = 0; i < 100; i++) { var mid = (lo + hi) / 2; if (g(mid) > need) lo = mid; else hi = mid; }
    ts.forEach(function (t) { out[t] = Math.max(0, cur[t] - (weights[t] || 0) * hi); });
    return out;
  }

  // ------------------------------------------------------------------ order plan
  /* input: { pos, prices: {T: close}, stage, settings, mode, extraCash, withdrawUsd }
   *   mode 'rebalance' | 'initial': everything to the target weights (stage change, semiannual)
   *   mode 'invest': new or idle cash fills the tickers below target first, no selling
   *   mode 'withdraw': raise withdrawUsd by selling the tickers above target first, no buying
   * returns { mode, V, cash, rows[], steps: {pre, close, post}, funds, notes[] }
   */
  function planOrders(input) {
    var o = opts(input.settings);
    var pos = input.pos;
    var prices = input.prices;
    var weights = TIERS[o.tier][input.stage];
    var mode = input.mode === 'initial' ? 'rebalance' : input.mode;
    var held = mode === 'withdraw' ? 0 : (pos.held || 0);
    var cash0 = round2(pos.cash - held + (+input.extraCash || 0));
    var tickers = [];
    var t;
    for (t in weights) tickers.push(t);
    for (t in pos.shares) if (pos.shares[t] > EPS && tickers.indexOf(t) < 0) tickers.push(t);

    var cur = {}, shares = {}, p = {}, V = cash0;
    tickers.forEach(function (t) {
      p[t] = priceOf(prices, t);
      shares[t] = pos.shares[t] || 0;
      cur[t] = shares[t] * p[t];
      V += cur[t];
    });
    var tgt = {};
    var fb = mode === 'invest' ? fillBuy(cur, weights, Math.max(cash0, 0)) : null;
    var need0 = mode === 'withdraw' ? Math.max(0, (+input.withdrawUsd || 0) - cash0) : 0;
    var fs = mode === 'withdraw' ? fillSell(cur, weights, need0) : null;
    tickers.forEach(function (t) {
      var w = weights[t] || 0;
      if (mode === 'invest') tgt[t] = cur[t] + (fb[t] || 0);
      else if (mode === 'withdraw') tgt[t] = cur[t] - (fs[t] || 0);
      else tgt[t] = w * V;
    });
    var sells = mode === 'rebalance' || mode === 'withdraw';
    // shares to sell: nearest when rebalancing, rounded up when the cash must be raised
    var sellN = function (t) {
      if (mode === 'rebalance' && (weights[t] || 0) <= 0) return shares[t];
      var x = (cur[t] - tgt[t]) / p[t];
      return Math.min(shares[t], mode === 'withdraw' ? Math.ceil(x - 1e-9) : Math.round(x));
    };
    var minGap = function (t) { return mode === 'withdraw' ? 0.005 : p[t] * 0.5; };

    var pre = [], close = [], post = [], notes = [];
    var fee = o.feeRate || 0;
    var funds = cash0; // cash available when placing the closing orders
    var sgovLeft = {};

    // 1) cash-like over target: sell before the close (only when rebalancing)
    tickers.forEach(function (t) {
      if (!CASHLIKE[t]) return;
      sgovLeft[t] = shares[t];
      if (!sells) return;
      if (tgt[t] < cur[t] - minGap(t)) {
        var n = sellN(t);
        if (n > 0) {
          pre.push({ ticker: t, side: 'sell', shares: n, type: 'LIMIT', limit: floorCents(p[t] * (1 - o.sgovSellBuffer)), price: p[t], est: round2(n * p[t]) });
          funds += n * p[t] * (1 - 0.001) * (1 - fee);
          sgovLeft[t] = shares[t] - n;
        }
      }
    });

    // 2) risky assets over target: sell at the close
    var sellProceeds = 0;
    tickers.forEach(function (t) {
      if (CASHLIKE[t] || !sells) return;
      if (tgt[t] < cur[t] - minGap(t)) {
        var n = sellN(t);
        if (n > 0) {
          var od = { ticker: t, side: 'sell', shares: n, price: p[t], est: round2(n * p[t]) };
          if (o.sellType === 'LOC') { od.type = 'LOC'; od.limit = floorCents(p[t] * (1 - o.sellBuffer)); }
          else od.type = 'MOC';
          close.push(od);
          sellProceeds += n * p[t] * (1 - fee);
        }
      }
    });

    // 3) risky assets under target: LOC buys at the close, sized so the limit price fits the cash
    var want = {}, lim = {}, need = 0;
    tickers.forEach(function (t) {
      if (CASHLIKE[t] || mode === 'withdraw') return;
      var d = tgt[t] - cur[t];
      if (d <= p[t] * 0.5) return;
      var lev = LEVERAGE[t] || 1;
      lim[t] = ceilCents(p[t] * (1 + (o.buyBuffer[lev] !== undefined ? o.buyBuffer[lev] : 0.05)));
      want[t] = Math.round(d / p[t]);
      if (want[t] <= 0) { delete want[t]; return; }
      need += want[t] * lim[t] * (1 + fee);
    });

    // 3a) when rebalancing and the reservation exceeds cash, sell a bit more SGOV now and buy it back tomorrow
    if (mode === 'rebalance' && need > funds + 0.005) {
      for (t in sgovLeft) {
        if (need <= funds + 0.005) break;
        if (sgovLeft[t] <= 0) continue;
        var per = p[t] * (1 - 0.001) * (1 - fee);
        var extra = Math.min(sgovLeft[t], Math.ceil((need - funds) / per));
        if (extra <= 0) continue;
        var row = null;
        for (var i = 0; i < pre.length; i++) if (pre[i].ticker === t) row = pre[i];
        if (row) { row.shares += extra; row.est = round2(row.shares * p[t]); row.extra = (row.extra || 0) + extra; }
        else pre.push({ ticker: t, side: 'sell', shares: extra, type: 'LIMIT', limit: floorCents(p[t] * (1 - o.sgovSellBuffer)), price: p[t], est: round2(extra * p[t]), extra: extra });
        funds += extra * per;
        sgovLeft[t] -= extra;
        notes.push(t + ' ' + extra + '주는 LOC 매수 증거금(지정가와 종가 차이)을 위해 추가로 팔고 다음 거래일에 다시 삽니다.');
      }
    }

    // 3b) fit the buys into the available cash
    var buy = {};
    var keys = Object.keys(want);
    if (keys.length) {
      if (need <= funds + 0.005) {
        keys.forEach(function (t) { buy[t] = want[t]; });
      } else {
        var s = Math.max(funds, 0) / need;
        var used = 0;
        keys.forEach(function (t) { buy[t] = Math.floor(want[t] * s); used += buy[t] * lim[t] * (1 + fee); });
        var progress = true;
        while (progress) {
          progress = false;
          var best = null, bestGap = 0;
          keys.forEach(function (t) {
            if (buy[t] >= want[t]) return;
            var c = lim[t] * (1 + fee);
            if (used + c > funds + 0.005) return;
            var gap = (want[t] - buy[t]) / want[t];
            if (gap > bestGap) { bestGap = gap; best = t; }
          });
          if (best) { buy[best] += 1; used += lim[best] * (1 + fee); progress = true; }
        }
      }
      keys.forEach(function (t) {
        if (buy[t] > 0) close.push({ ticker: t, side: 'buy', shares: buy[t], type: 'LOC', limit: lim[t], price: p[t], est: round2(buy[t] * p[t]), reserve: round2(buy[t] * lim[t]) });
      });
    }

    // 4) next session: SGOV with what is left, or leftover LOC buys when the stage holds no SGOV
    var spentAtClose = 0;
    close.forEach(function (od) { if (od.side === 'buy') spentAtClose += od.shares * od.price * (1 + fee); });
    var cashAfter = funds - spentAtClose + sellProceeds;
    var sgovT = null;
    for (t in weights) if (CASHLIKE[t] && weights[t] > 0) sgovT = t;
    var deferred = {};
    keys.forEach(function (t) { if ((buy[t] || 0) < want[t]) deferred[t] = want[t] - (buy[t] || 0); });
    if (Object.keys(deferred).length) {
      // buys that did not fit today's cash (or need today's sale proceeds): next session close
      Object.keys(deferred).forEach(function (t) {
        var c = lim[t] * (1 + fee);
        var n = Math.min(deferred[t], Math.floor(Math.max(cashAfter, 0) / c));
        if (n > 0) {
          post.push({ ticker: t, side: 'buy', shares: n, type: 'LOC', limit: lim[t], price: p[t], est: round2(n * p[t]), reserve: round2(n * lim[t]), estimate: true });
          cashAfter -= n * p[t] * (1 + fee);
        }
      });
    }
    if (mode === 'withdraw') {
      notes.push('매도 대금이 출금 가능해지면 환전해서 출금하고, 출금 완료로 기록하세요. 종가에 따라 금액이 조금 달라질 수 있습니다.');
    } else if (sgovT) {
      var ps = p[sgovT] || priceOf(prices, sgovT);
      var lp = ceilCents(ps * (1 + o.sgovBuyBuffer));
      var base = Math.max(tgt[sgovT] - sgovLeft[sgovT] * ps, 0);
      var cap = base > 0 ? base + ps * 0.5 : 0;
      var spend = Math.min(Math.max(cashAfter, 0), cap);
      var n2 = Math.floor(spend / (lp * (1 + fee)) + 1e-9);
      if (n2 > 0) {
        post.push({ ticker: sgovT, side: 'buy', shares: n2, type: 'LIMIT', limit: lp, price: ps, est: round2(n2 * ps), estimate: true });
        cashAfter -= n2 * ps * (1 + fee);
      }
    } else if (!Object.keys(deferred).length && cashAfter >= Math.max(o.minInvestUsd, 1)) {
      notes.push('남는 예수금 약 $' + round2(cashAfter) + '는 체결 기록 후 다음 거래일 종가에 추가 매수 주문으로 안내됩니다.');
    }

    var rows = tickers.map(function (t) {
      return {
        ticker: t, shares: shares[t], price: p[t], value: round2(cur[t]),
        weight: V > 0 ? cur[t] / V : 0, target: weights[t] || 0, targetValue: round2(tgt[t]), diff: round2(tgt[t] - cur[t])
      };
    });
    var all = pre.concat(close, post);
    return {
      mode: input.mode, stage: input.stage, tier: o.tier, V: round2(V), cash: cash0,
      rows: rows, steps: { pre: pre, close: close, post: post },
      funds: { cash: cash0, held: held, atClose: round2(funds), reserve: round2(close.reduce(function (a, od) { return a + (od.reserve || 0); }, 0)), afterClose: round2(cashAfter), need: round2(need0) },
      notes: notes, empty: all.length === 0
    };
  }

  // ------------------------------------------------------------------ performance
  /* prices: { dates: [...], close: {T: [...]}, usdkrw: [...] } (unadjusted closes) */
  function equityCurve(ledger, prices) {
    var list = sortEntries(ledger && ledger.entries);
    if (!list.length || !prices || !prices.dates || !prices.dates.length) return [];
    var first = null;
    list.forEach(function (e) { if (!first && (e.type === 'deposit' || e.type === 'trade')) first = e.date; });
    if (!first) return [];
    var dates = prices.dates;
    var out = [];
    var j = 0;
    var pos = { shares: {}, cash: 0, pu: 0, pk: 0 };
    var lastFx = null;
    var start = 0;
    while (start < dates.length && dates[start] < first) start++;
    // entries dated on a non-trading day count on the next trading day
    for (var i = start; i < dates.length; i++) {
      var d = dates[i];
      var flow = 0;
      while (j < list.length && list[j].date <= d) {
        var e = list[j++];
        if (e.type === 'deposit') { pos.cash += +e.usd; pos.pu += +e.usd; pos.pk += e.krw ? +e.krw : +e.usd * (+e.fx || 0); flow += +e.usd; }
        else if (e.type === 'withdraw') { pos.cash -= +e.usd; pos.pu -= +e.usd; pos.pk -= e.krw ? +e.krw : +e.usd * (+e.fx || 0); flow -= +e.usd; }
        else if (e.type === 'trade') {
          var amt = +e.shares * +e.price, fee = +(e.fee || 0);
          pos.shares[e.ticker] = (pos.shares[e.ticker] || 0) + (e.side === 'buy' ? +e.shares : -e.shares);
          pos.cash += e.side === 'buy' ? -(amt + fee) : amt - fee;
        } else if (e.type === 'cash') pos.cash += +e.usd;
      }
      var v = pos.cash;
      for (var t in pos.shares) {
        if (Math.abs(pos.shares[t]) < 1e-9) continue;
        var arr = prices.close[t];
        var px = arr ? arr[i] : null;
        if (!(px > 0)) { // fall back to the last trade price for tickers without data
          for (var k = list.length - 1; k >= 0; k--) if (list[k].ticker === t && list[k].date <= d) { px = +list[k].price; break; }
        }
        v += pos.shares[t] * (px || 0);
      }
      var fx = prices.usdkrw && prices.usdkrw[i] ? prices.usdkrw[i] : lastFx;
      lastFx = fx;
      out.push({ date: d, value: round2(v), cash: round2(pos.cash), flow: round2(flow), principalUsd: round2(pos.pu), principalKrw: Math.round(pos.pk), fx: fx });
    }
    return out;
  }

  /* time-weighted index: flows are assumed to arrive before the day's close */
  function twrIndex(curve) {
    var idx = [];
    var cur = 1;
    for (var i = 0; i < curve.length; i++) {
      if (i > 0 && curve[i - 1].value > 1) {
        var r = (curve[i].value - curve[i].flow) / curve[i - 1].value - 1;
        cur *= 1 + r;
      }
      idx.push(cur);
    }
    return idx;
  }

  function daysBetween(a, b) {
    return (Date.UTC(+b.slice(0, 4), +b.slice(5, 7) - 1, +b.slice(8, 10)) - Date.UTC(+a.slice(0, 4), +a.slice(5, 7) - 1, +a.slice(8, 10))) / 86400000;
  }

  /* same definitions as tripod/backtest.py metrics() */
  function metrics(dates, values) {
    var n = values.length;
    if (n < 2) return null;
    var v0 = values[0], v1 = values[n - 1];
    var days = daysBetween(dates[0], dates[n - 1]);
    var peak = -Infinity, peakI = 0, mdd = 0, mddPeak = 0, mddTrough = 0;
    for (var i = 0; i < n; i++) {
      if (values[i] > peak) { peak = values[i]; peakI = i; }
      var dd = values[i] / peak - 1;
      if (dd < mdd) { mdd = dd; mddPeak = peakI; mddTrough = i; }
    }
    var me = [];
    for (var j = 0; j < n; j++) {
      var ym = dates[j].slice(0, 7);
      if (j === n - 1 || dates[j + 1].slice(0, 7) !== ym) me.push(values[j]);
    }
    var sum = 0;
    for (var m = 0; m < me.length; m++) sum += me[m] / (m === 0 ? v0 : me[m - 1]) - 1;
    return {
      cum: v1 / v0 - 1,
      cagr: days > 0 ? Math.pow(v1 / v0, 365.25 / days) - 1 : null,
      mavg: me.length ? sum / me.length : null,
      mdd: mdd,
      mddPeak: dates[mddPeak], mddTrough: dates[mddTrough],
      start: dates[0], end: dates[n - 1], days: days, months: me.length
    };
  }

  /* slice from the last date on or before base */
  function windowFrom(dates, base) {
    var lo = 0, hi = dates.length - 1, pos = 0;
    while (lo <= hi) {
      var mid = (lo + hi) >> 1;
      if (dates[mid] <= base) { pos = mid; lo = mid + 1; } else hi = mid - 1;
    }
    return pos;
  }

  function performance(ledger, prices, fxNow) {
    var curve = equityCurve(ledger, prices);
    if (!curve.length) return null;
    var last = curve[curve.length - 1];
    var idx = twrIndex(curve);
    var dates = curve.map(function (c) { return c.date; });
    var m = metrics(dates, idx);
    var fx = fxNow || last.fx;
    return {
      curve: curve, twr: idx, metrics: m,
      valueUsd: last.value, principalUsd: last.principalUsd, principalKrw: last.principalKrw,
      pnlUsd: round2(last.value - last.principalUsd),
      retUsd: last.principalUsd > 0 ? last.value / last.principalUsd - 1 : null,
      valueKrw: fx ? Math.round(last.value * fx) : null,
      retKrw: fx && last.principalKrw > 0 ? (last.value * fx) / last.principalKrw - 1 : null,
      fx: fx, asOf: last.date
    };
  }

  // ------------------------------------------------------------------ helpers for the app
  function uid() {
    return 'e' + Date.now().toString(36) + Math.random().toString(36).slice(2, 7);
  }

  return {
    STAGES: STAGES, TIERS: TIERS, CASHLIKE: CASHLIKE, LEVERAGE: LEVERAGE, DEFAULTS: DEFAULTS,
    opts: opts, sortEntries: sortEntries, positions: positions, holdingsValue: holdingsValue,
    pendingAction: pendingAction, planOrders: planOrders, fillBuy: fillBuy, fillSell: fillSell,
    equityCurve: equityCurve, twrIndex: twrIndex, metrics: metrics, windowFrom: windowFrom,
    performance: performance, ceilCents: ceilCents, floorCents: floorCents, round2: round2, uid: uid
  };
});
