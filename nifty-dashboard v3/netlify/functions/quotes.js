const { NIFTY50 } = require("./nifty50");

// ---- indicator helpers -----------------------------------------------

function sma(values, period) {
  if (values.length < period) return null;
  const slice = values.slice(values.length - period);
  return slice.reduce((a, b) => a + b, 0) / period;
}

function rsi(closes, period = 14) {
  if (closes.length < period + 1) return null;
  let gains = 0;
  let losses = 0;
  for (let i = closes.length - period; i < closes.length; i++) {
    const diff = closes[i] - closes[i - 1];
    if (diff >= 0) gains += diff;
    else losses -= diff;
  }
  const avgGain = gains / period;
  const avgLoss = losses / period;
  if (avgLoss === 0) return 100;
  const rs = avgGain / avgLoss;
  return 100 - 100 / (1 + rs);
}

function avgVolume(volumes, period = 20) {
  if (volumes.length < period) return null;
  const slice = volumes.slice(volumes.length - period);
  return slice.reduce((a, b) => a + b, 0) / period;
}

function pctChange(a, b) {
  if (a == null || b == null || b === 0) return null;
  return ((a - b) / b) * 100;
}

// ---- 15-day watchlist metrics ------------------------------------------

// Rolls through the last 15 trading days and counts how often each signal
// condition was true. The point is persistence over the window, not a
// snapshot — a stock oversold on 8 of 15 days is a very different story
// from one that spiked oversold once.
function watchlist15d(closes, volumes) {
  const N = 15;
  if (closes.length < 60 + N) return null;

  let daysOversold = 0;
  let daysOverbought = 0;
  let volumeSpikeDays = 0;
  let daysAbove50 = 0;
  let daysAbove200 = 0;
  let goldenCrosses = 0;
  let deathCrosses = 0;

  const startIdx = closes.length - N;
  for (let i = startIdx; i < closes.length; i++) {
    const upto = i + 1;
    const window = closes.slice(0, upto);
    const volWindow = volumes.slice(0, upto);

    const r = rsi(window, 14);
    if (r != null) {
      if (r < 30) daysOversold++;
      if (r > 70) daysOverbought++;
    }

    const sma20v = sma(window, 20);
    const sma50v = sma(window, 50);
    const sma200v = window.length >= 200 ? sma(window, 200) : null;

    if (sma50v != null && closes[i] > sma50v) daysAbove50++;
    if (sma200v != null && closes[i] > sma200v) daysAbove200++;

    if (i > startIdx && sma20v != null && sma50v != null) {
      const prev = closes.slice(0, i);
      const prev20 = sma(prev, 20);
      const prev50 = sma(prev, 50);
      if (prev20 != null && prev50 != null) {
        if (prev20 <= prev50 && sma20v > sma50v) goldenCrosses++;
        if (prev20 >= prev50 && sma20v < sma50v) deathCrosses++;
      }
    }

    const vAvg = avgVolume(volWindow, 20);
    if (vAvg && volumes[i] > vAvg * 1.8) volumeSpikeDays++;
  }

  const return15d = pctChange(closes[closes.length - 1], closes[closes.length - N]);
  const activityScore =
    daysOversold + daysOverbought * 0.7 + volumeSpikeDays * 1.2 + (goldenCrosses + deathCrosses) * 3;

  return {
    return15d,
    daysOversold,
    daysOverbought,
    volumeSpikeDays,
    daysAbove50,
    daysAbove200,
    goldenCrosses,
    deathCrosses,
    activityScore,
  };
}

function watchlistNarrative(w) {
  if (!w) return "Not enough data for a 15-day summary yet.";
  const parts = [];
  if (w.return15d != null) {
    const dir = w.return15d >= 0 ? "up" : "down";
    parts.push(`${dir} ${Math.abs(w.return15d).toFixed(1)}% over 15 days`);
  }
  if (w.goldenCrosses > 0) parts.push(`${w.goldenCrosses} short-term uptrend crossover${w.goldenCrosses > 1 ? "s" : ""}`);
  if (w.deathCrosses > 0) parts.push(`${w.deathCrosses} short-term downtrend crossover${w.deathCrosses > 1 ? "s" : ""}`);
  if (w.daysOversold >= 3) parts.push(`oversold on ${w.daysOversold} of 15 days`);
  if (w.daysOverbought >= 3) parts.push(`overbought on ${w.daysOverbought} of 15 days`);
  if (w.volumeSpikeDays >= 2) parts.push(`${w.volumeSpikeDays} volume spikes`);
  if (w.daysAbove50 >= 12) parts.push(`held above 50-day average on ${w.daysAbove50} of 15 days`);
  else if (w.daysAbove50 <= 3) parts.push(`stayed below 50-day average most of the window`);
  return parts.length ? parts.join(" · ") : "quiet 15-day window — no persistent technical signals";
}

// ---- Yahoo Finance fetch ------------------------------------------------

async function fetchHistory(symbol) {
  const url = `https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(
    symbol
  )}?range=1y&interval=1d`;
  const res = await fetch(url, {
    headers: { "User-Agent": "Mozilla/5.0 (compatible; NiftyDailySignals/1.0)" },
  });
  if (!res.ok) throw new Error(`Yahoo fetch failed for ${symbol}: ${res.status}`);
  const json = await res.json();
  const result = json?.chart?.result?.[0];
  if (!result) throw new Error(`No data for ${symbol}`);

  const timestamps = result.timestamp || [];
  const quote = result.indicators?.quote?.[0] || {};
  const closes = (quote.close || []).map((v, i) => (v == null ? null : v));
  const volumes = quote.volume || [];

  // strip trailing/leading nulls (holidays, halts)
  const clean = [];
  for (let i = 0; i < timestamps.length; i++) {
    if (closes[i] != null) {
      clean.push({ t: timestamps[i], close: closes[i], volume: volumes[i] || 0 });
    }
  }
  return clean;
}

// ---- concurrency-limited batch runner -----------------------------------

async function mapLimit(items, limit, fn) {
  const results = new Array(items.length);
  let idx = 0;
  async function worker() {
    while (idx < items.length) {
      const current = idx++;
      try {
        results[current] = await fn(items[current], current);
      } catch (err) {
        results[current] = { error: String(err.message || err) };
      }
    }
  }
  const workers = Array.from({ length: Math.min(limit, items.length) }, worker);
  await Promise.all(workers);
  return results;
}

// ---- signal builder ------------------------------------------------------

function buildSignals(stock, series) {
  const closes = series.map((p) => p.close);
  const volumes = series.map((p) => p.volume);
  const last = closes[closes.length - 1];
  const prev = closes[closes.length - 2];

  const sma20 = sma(closes, 20);
  const sma50 = sma(closes, 50);
  const sma200 = sma(closes, 200);
  const rsi14 = rsi(closes, 14);
  const vol20 = avgVolume(volumes, 20);
  const lastVolume = volumes[volumes.length - 1];
  const changePct = pctChange(last, prev);

  const high52 = Math.max(...closes.slice(-252));
  const low52 = Math.min(...closes.slice(-252));

  const signals = [];

  if (rsi14 != null) {
    if (rsi14 < 30) {
      signals.push({
        type: "momentum",
        label: "Oversold (RSI)",
        detail: `14-day RSI is ${rsi14.toFixed(1)}. Historically this zone (below 30) has often preceded a bounce, but it can also mean the downtrend is strong and continuing.`,
      });
    } else if (rsi14 > 70) {
      signals.push({
        type: "momentum",
        label: "Overbought (RSI)",
        detail: `14-day RSI is ${rsi14.toFixed(1)}. Historically this zone (above 70) has often preceded a pullback, but strong trends can stay overbought for a while.`,
      });
    }
  }

  if (sma20 != null && sma50 != null) {
    const prevCloses = closes.slice(0, -1);
    const prevSma20 = sma(prevCloses, 20);
    const prevSma50 = sma(prevCloses, 50);
    if (prevSma20 != null && prevSma50 != null) {
      if (prevSma20 <= prevSma50 && sma20 > sma50) {
        signals.push({
          type: "trend",
          label: "Golden cross (20/50)",
          detail: "20-day average just crossed above the 50-day average, a classic short-term uptrend signal.",
        });
      }
      if (prevSma20 >= prevSma50 && sma20 < sma50) {
        signals.push({
          type: "trend",
          label: "Death cross (20/50)",
          detail: "20-day average just crossed below the 50-day average, a classic short-term downtrend signal.",
        });
      }
    }
  }

  if (sma200 != null) {
    if (last > sma200 && prev <= sma200) {
      signals.push({
        type: "trend",
        label: "Crossed above 200-day average",
        detail: "Price moved above its 200-day average, often watched as a long-term trend-strength marker.",
      });
    }
    if (last < sma200 && prev >= sma200) {
      signals.push({
        type: "trend",
        label: "Crossed below 200-day average",
        detail: "Price moved below its 200-day average, often watched as a long-term trend-weakness marker.",
      });
    }
  }

  if (vol20 != null && lastVolume > vol20 * 1.8) {
    signals.push({
      type: "volume",
      label: "Volume spike",
      detail: `Today's volume is ~${(lastVolume / vol20).toFixed(1)}x the 20-day average, suggesting unusually high interest (news, results, or block deals).`,
    });
  }

  if (high52 && last >= high52 * 0.99) {
    signals.push({
      type: "range",
      label: "Near 52-week high",
      detail: "Trading within 1% of its 52-week high.",
    });
  }
  if (low52 && last <= low52 * 1.01) {
    signals.push({
      type: "range",
      label: "Near 52-week low",
      detail: "Trading within 1% of its 52-week low.",
    });
  }

  const w15 = watchlist15d(closes, volumes);

  return {
    symbol: stock.symbol,
    name: stock.name,
    sector: stock.sector,
    last,
    changePct,
    rsi14,
    sma20,
    sma50,
    sma200,
    high52,
    low52,
    volumeRatio: vol20 ? lastVolume / vol20 : null,
    sparkline: closes.slice(-60),
    signals,
    watchlist15d: w15,
    watchlistSummary: watchlistNarrative(w15),
  };
}

exports.handler = async function (event) {
  try {
    const results = await mapLimit(NIFTY50, 8, async (stock) => {
      const series = await fetchHistory(stock.symbol);
      if (!series.length) throw new Error("empty series");
      return buildSignals(stock, series);
    });

    const ok = results.filter((r) => !r.error);
    const failed = results.filter((r) => r.error);

    return {
      statusCode: 200,
      headers: {
        "Content-Type": "application/json",
        "Cache-Control": "public, max-age=1800", // 30 min edge cache
      },
      body: JSON.stringify({
        generatedAt: new Date().toISOString(),
        count: ok.length,
        failedCount: failed.length,
        stocks: ok,
      }),
    };
  } catch (err) {
    return {
      statusCode: 500,
      body: JSON.stringify({ error: String(err.message || err) }),
    };
  }
};
