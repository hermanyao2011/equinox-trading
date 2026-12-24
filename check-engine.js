/* EQUINOX TRADING free call checker: replays trade calls on public Coinbase candles, in the visitor's browser.
   Cautious on purpose: starts at the first full 15-minute bar at or after the call, fills only at the stated entry,
   and counts the stop whenever one bar can't show which level came first. */
(function (root) {
  'use strict';
  var BAR = 900, PER = 300, FILL_DAYS = 3, HOLD_DAYS = 30, MAX_CALLS = 10;

  function num(s) { s = String(s).replace(/[$\s]/g, ''); return /^\d*\.?\d+$/.test(s) ? parseFloat(s) : NaN; }

  function parseLine(line, nowSec) {
    var p = line.split(/[,;\t]/).map(function (x) { return x.trim(); });
    if (p.length !== 6) return { error: 'Needs 6 parts: date and time, coin, long or short, entry, stop, target. No commas inside prices.' };
    var m = /^(\d{4})-(\d{2})-(\d{2})[ T](\d{1,2}):(\d{2})$/.exec(p[0]);
    if (!m) return { error: 'Write the time like 2026-12-01 14:30 (UTC).' };
    var ms = Date.UTC(+m[1], m[2] - 1, +m[3], +m[4], +m[5]), d = new Date(ms);
    if (d.getUTCMonth() !== m[2] - 1 || d.getUTCDate() !== +m[3] || +m[4] > 23 || +m[5] > 59) return { error: 'That date or time doesn’t exist.' };
    var t = ms / 1000;
    if (t > nowSec) return { error: 'That time is in the future.' };
    var coin = p[1].toUpperCase().replace(/[-\/]?USDT?$/, '');
    if (!/^[A-Z0-9]{2,10}$/.test(coin)) return { error: 'Coin should look like BTC or ETH.' };
    var side = /^(long|buy)$/i.test(p[2]) ? 1 : /^(short|sell)$/i.test(p[2]) ? -1 : 0;
    if (!side) return { error: 'Third part should be long or short.' };
    var e = num(p[3]), s = num(p[4]), g = num(p[5]);
    if (!(e > 0 && s > 0 && g > 0)) return { error: 'Entry, stop and target must be prices above zero.' };
    if (side === 1 ? !(s < e && e < g) : !(g < e && e < s)) return { error: side === 1 ? 'A long needs its stop below the entry and its target above.' : 'A short needs its stop above the entry and its target below.' };
    return { t: t, coin: coin, side: side, entry: e, stop: s, target: g };
  }

  function parse(text, nowSec) {
    return text.split(/\r?\n/).map(function (l) { return l.trim(); }).filter(Boolean).map(function (l) {
      var c = parseLine(l, nowSec); c.raw = l; return c;
    });
  }

  // cost: percent per side (fee + slippage)
  function net(call, exit, cost) {
    return call.side * (exit - call.entry) / call.entry * 100 - cost * (1 + exit / call.entry);
  }

  // load(coin, startSec, endSec) resolves to bars {t,l,h,o,c}, oldest first
  async function replay(call, load, cost, nowSec) {
    var start = Math.ceil(call.t / BAR) * BAR, filled = 0, last = null, cur = start, seen = 0;
    while (true) {
      var limit = filled ? filled + HOLD_DAYS * 86400 : start + FILL_DAYS * 86400;
      // only bars that have finished
      var end = Math.min(cur + PER * BAR, limit, Math.floor(nowSec / BAR) * BAR);
      if (end <= cur) break;
      var bars = await load(call.coin, cur, end);
      for (var i = 0; i < bars.length; i++) {
        var b = bars[i];
        if (b.t < cur || b.t >= end) continue;
        seen++;
        if (!filled) {
          if (!(b.l <= call.entry && call.entry <= b.h)) continue;
          filled = b.t; last = b;
          // The fill bar: a touch of the stop counts; a touch of the target doesn't, since it may have come before the fill.
          if (call.side === 1 ? b.l <= call.stop : b.h >= call.stop) return done('stop', call.stop, b.t);
          continue;
        }
        last = b;
        if (call.side === 1 ? b.l <= call.stop : b.h >= call.stop) {
          var gap = call.side === 1 ? b.o < call.stop : b.o > call.stop;
          return done('stop', gap ? b.o : call.stop, b.t);
        }
        if (call.side === 1 ? b.h >= call.target : b.l <= call.target) return done('target', call.target, b.t);
      }
      cur = end;
    }
    if (!seen) return { status: 'nodata' };
    if (!filled) return { status: nowSec < start + FILL_DAYS * 86400 ? 'waiting' : 'unfilled' };
    if (nowSec < filled + HOLD_DAYS * 86400) return { status: 'open', filled: filled };
    return done('time', last.c, last.t);
    function done(status, exit, at) { return { status: status, exit: exit, at: at, filled: filled, pct: net(call, exit, cost) }; }
  }

  function summarize(results) {
    var d = results.filter(function (r) { return typeof r.pct === 'number'; }), run = 0, worst = 0, sum = 0, wins = 0;
    d.forEach(function (r) { sum += r.pct; if (r.pct > 0) { wins++; run = 0; } else { run++; worst = Math.max(worst, run); } });
    return { closed: d.length, wins: wins, avg: d.length ? sum / d.length : 0, total: sum, losingRun: worst };
  }

  function coinbase(fetchFn, wait) {
    var cache = {};
    return async function (coin, start, end) {
      var key = coin + start + '-' + end; if (cache[key]) return cache[key];
      // The end is inclusive at Coinbase, so ask for one bar less.
      var url = 'https://api.exchange.coinbase.com/products/' + encodeURIComponent(coin + '-USD') + '/candles?granularity=' + BAR +
        '&start=' + new Date(start * 1000).toISOString() + '&end=' + new Date((end - BAR) * 1000).toISOString();
      for (var n = 0; ; n++) {
        var r = await fetchFn(url);
        if (r.ok) break;
        if (r.status === 404) { var e = new Error('nocoin'); e.code = 'nocoin'; throw e; }
        if (n >= 3 || (r.status !== 429 && r.status < 500)) throw new Error('http ' + r.status);
        await wait(700 * (n + 1));
      }
      var rows = await r.json();
      cache[key] = rows.map(function (x) { return { t: x[0], l: x[1], h: x[2], o: x[3], c: x[4] }; }).sort(function (a, b) { return a.t - b.t; });
      await wait(130);
      return cache[key];
    };
  }

  root.EQX = { parse: parse, replay: replay, summarize: summarize, coinbase: coinbase, net: net, BAR: BAR, MAX_CALLS: MAX_CALLS };
})(typeof window === 'undefined' ? globalThis : window);
