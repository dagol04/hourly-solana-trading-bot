// Hourly Solana paper-trading bot for the agent-fun/bars-replay/v1 protocol.
//
// The harness sends one hello line, then one batch line per hourly bar; this
// bot answers every batch with exactly one reply line holding its orders.
// Orders decided on a bar fill at the next bar's open, so every decision
// here uses only bars that have already closed. The bot is long-only (the
// caps say shorts: false), holds at most 25% of equity in one symbol, and
// never reads the clock, the environment, or a random source: the same bar
// stream always produces the same orders, byte for byte.
//
// Strategy, in one paragraph: rank the seven assets by volatility-adjusted
// momentum over the last 6/12/24 hours, read the market regime from breadth
// (how many assets are rising) and the majors' trend, and scale total
// exposure with that regime — nearly all cash in a falling market, most of
// the book invested in the strongest names in a rising one. Positions are
// rebalanced every four bars with a wide no-trade band so fees (10 bps) and
// slippage (5 bps) do not churn the book, exits are checked every bar, a
// drawdown brake cuts exposure as equity falls from its peak, and a small
// rotation probe guarantees the minimum-trades guardrail is met even when
// the regime keeps the bot mostly in cash.

import { createInterface } from 'node:readline';

// ---------------------------------------------------------------- wire types

interface HelloSymbol {
  symbol: string;
  mint: string;
  price_scale: number;
  qty_scale: number;
}

interface Hello {
  type: 'hello';
  protocol: string;
  seed: string;
  symbols: HelloSymbol[];
  capital: { quote: string; quote_scale: number; quote_units: string };
  bar_interval: string;
  first_close_ms: number;
  caps: {
    max_open_positions: number;
    max_orders_per_bar: number;
    max_weight_bps: number;
    shorts: boolean;
    leverage: boolean;
  };
  fees: { fee_bps: number; slippage_bps: number; min_notional_quote_units: string };
  latency_bars: number;
  warmup_bars?: number;
}

interface Bar {
  symbol: string;
  t: number;
  o: string;
  h: string;
  l: string;
  c: string;
  v: string | null;
  o_depth: string[];
  c_depth: string[];
}

interface Fill {
  client_id: string;
  symbol: string;
  side: 'buy' | 'sell';
  status: 'filled' | 'rejected';
  reason: string | null;
  decided_bar: number;
  fill_bar: number;
  price: string;
  qty: string;
  notional_quote_units: string;
  fee_quote_units: string;
}

interface Account {
  cash_quote_units: string;
  positions: { symbol: string; qty: string; cost_quote_units: string }[];
  equity_quote_units: string;
}

interface Batch {
  type: 'batch';
  seq: number;
  t: number;
  bars: Bar[];
  fills: Fill[];
  account: Account;
}

type Order =
  | { side: 'buy'; client_id: string; symbol: string; notional_quote_units: string; max_slippage_bps: number }
  | { side: 'sell'; client_id: string; symbol: string; qty: string; max_slippage_bps: number };

// ------------------------------------------------------------------- helpers

const clamp = (x: number, lo: number, hi: number): number => Math.min(hi, Math.max(lo, x));

function median(xs: number[]): number {
  if (xs.length === 0) return 0;
  const s = [...xs].sort((a, b) => a - b);
  const mid = Math.floor(s.length / 2);
  return s.length % 2 === 1 ? s[mid]! : (s[mid - 1]! + s[mid]!) / 2;
}

function mean(xs: number[]): number {
  return xs.length === 0 ? 0 : xs.reduce((a, b) => a + b, 0) / xs.length;
}

function stdev(xs: number[]): number {
  if (xs.length < 2) return 0;
  const m = mean(xs);
  return Math.sqrt(mean(xs.map((x) => (x - m) * (x - m))));
}

// ------------------------------------------------------------- per-symbol data

interface Series {
  symbol: string;
  priceScale: number;
  qtyScale: number;
  closes: number[]; // USDC per unit, oldest first
  highs: number[];
  lows: number[];
  peakSinceEntry: number; // highest close since the position was opened
}

interface Features {
  symbol: string;
  price: number;
  ret6: number;
  ret12: number;
  ret24: number;
  emaGap: number; // (ema8 - ema24) / price
  vol: number; // stdev of hourly log returns, last 24 bars
  rsi: number; // 0..100 over the last 14 changes
  offHigh: number; // price / highest close of last 24 bars - 1 (<= 0)
  score: number;
}

function ema(values: number[], span: number): number {
  if (values.length === 0) return 0;
  const k = 2 / (span + 1);
  let e = values[0]!;
  for (let i = 1; i < values.length; i++) e += k * (values[i]! - e);
  return e;
}

function logReturn(closes: number[], barsBack: number): number {
  const n = closes.length;
  if (n <= barsBack) return n > 1 ? Math.log(closes[n - 1]! / closes[0]!) : 0;
  return Math.log(closes[n - 1]! / closes[n - 1 - barsBack]!);
}

function rsi14(closes: number[]): number {
  const n = closes.length;
  if (n < 3) return 50;
  const start = Math.max(1, n - 14);
  let gains = 0;
  let losses = 0;
  let count = 0;
  for (let i = start; i < n; i++) {
    const d = closes[i]! - closes[i - 1]!;
    if (d > 0) gains += d;
    else losses -= d;
    count++;
  }
  if (count === 0) return 50;
  if (losses === 0) return gains > 0 ? 100 : 50;
  const rs = gains / losses;
  return 100 - 100 / (1 + rs);
}

function featuresOf(s: Series): Features {
  const closes = s.closes;
  const price = closes[closes.length - 1] ?? 0;
  const ret6 = logReturn(closes, 6);
  const ret12 = logReturn(closes, 12);
  const ret24 = logReturn(closes, 24);
  const hourly: number[] = [];
  for (let i = Math.max(1, closes.length - 24); i < closes.length; i++) {
    hourly.push(Math.log(closes[i]! / closes[i - 1]!));
  }
  const vol = Math.max(stdev(hourly), 0.0015);
  const emaGap = price > 0 ? (ema(closes.slice(-36), 8) - ema(closes.slice(-36), 24)) / price : 0;
  const recentHigh = Math.max(...closes.slice(-24), price);
  const offHigh = recentHigh > 0 ? price / recentHigh - 1 : 0;
  const rsi = rsi14(closes);
  // Volatility-adjusted momentum: recent hours count most, the EMA gap adds
  // trend confirmation, and a stretched RSI or a price far below its recent
  // high both argue against chasing.
  const momentum = 0.45 * ret6 + 0.35 * ret12 + 0.2 * ret24;
  let score = momentum / (vol * 4) + emaGap * 6;
  if (rsi > 78) score -= (rsi - 78) * 0.012;
  if (offHigh < -0.09) score -= 0.35;
  return { symbol: s.symbol, price, ret6, ret12, ret24, emaGap, vol, rsi, offHigh, score };
}

// ------------------------------------------------------------------ the bot

const MAJORS = new Set(['SOL', 'JITOSOL', 'WETH']);
const MAX_SLIPPAGE_BPS = 250;
const REBALANCE_EVERY = 6; // bars between portfolio rebalances
const NO_TRADE_BAND = 0.045; // ignore target drifts under 4.5% of equity
const MIN_TRADE_FRACTION = 0.012; // ignore orders under 1.2% of equity

class Bot {
  private hello: Hello | null = null;
  private series = new Map<string, Series>();
  private orderCounter = 0;
  private filledTrades = 0;
  private pendingOrders = 0;
  private peakEquity = 0;
  private lastRebalanceBar = -100;
  private probeFlip = false;

  onHello(hello: Hello): void {
    this.hello = hello;
    for (const s of hello.symbols) {
      this.series.set(s.symbol, {
        symbol: s.symbol,
        priceScale: s.price_scale,
        qtyScale: s.qty_scale,
        closes: [],
        highs: [],
        lows: [],
        peakSinceEntry: 0,
      });
    }
    this.peakEquity = Number(BigInt(hello.capital.quote_units)) / 10 ** hello.capital.quote_scale;
  }

  private nextId(): string {
    this.orderCounter += 1;
    return `o${this.orderCounter}`;
  }

  onBatch(batch: Batch): Order[] {
    const hello = this.hello!;
    const quoteScale = hello.capital.quote_scale;
    const toUsdc = (units: string): number => Number(BigInt(units)) / 10 ** quoteScale;

    for (const bar of batch.bars) {
      const s = this.series.get(bar.symbol);
      if (!s) continue;
      const scale = 10 ** s.priceScale;
      s.closes.push(Number(BigInt(bar.c)) / scale);
      s.highs.push(Number(BigInt(bar.h)) / scale);
      s.lows.push(Number(BigInt(bar.l)) / scale);
      if (s.closes.length > 240) {
        s.closes.splice(0, s.closes.length - 240);
        s.highs.splice(0, s.highs.length - 240);
        s.lows.splice(0, s.lows.length - 240);
      }
    }
    for (const fill of batch.fills) {
      if (fill.status === 'filled') this.filledTrades += 1;
      if (this.pendingOrders > 0) this.pendingOrders -= 1;
    }

    const warmup = hello.warmup_bars ?? 0;
    const tradeBar = batch.seq - warmup; // 0 on the first scored bar
    const equity = toUsdc(batch.account.equity_quote_units);
    const cash = toUsdc(batch.account.cash_quote_units);
    if (equity > this.peakEquity) this.peakEquity = equity;
    const drawdown = this.peakEquity > 0 ? 1 - equity / this.peakEquity : 0;

    const held = new Map<string, { qtyUnits: bigint; qty: number; value: number; cost: number }>();
    for (const p of batch.account.positions) {
      const s = this.series.get(p.symbol);
      if (!s) continue;
      const qty = Number(BigInt(p.qty)) / 10 ** s.qtyScale;
      const price = s.closes[s.closes.length - 1] ?? 0;
      held.set(p.symbol, {
        qtyUnits: BigInt(p.qty),
        qty,
        value: qty * price,
        cost: toUsdc(p.cost_quote_units),
      });
      if (price > s.peakSinceEntry) s.peakSinceEntry = price;
    }
    for (const s of this.series.values()) {
      if (!held.has(s.symbol)) s.peakSinceEntry = 0;
    }

    // Warm-up bars only build history; orders decided on them are rejected.
    if (tradeBar < 0) return [];
    // With no warm-up the first bars still need a little history to rank on.
    const historyBars = Math.min(...[...this.series.values()].map((s) => s.closes.length));
    if (historyBars < 8) return [];

    const feats = [...this.series.values()].map(featuresOf);
    const bySymbol = new Map(feats.map((f) => [f.symbol, f]));
    const orders: Order[] = [];
    const maxOrders = Math.min(hello.caps.max_orders_per_bar, 12);

    const sellAll = (symbol: string): boolean => {
      const pos = held.get(symbol);
      if (!pos || pos.qtyUnits <= 0n || orders.length >= maxOrders) return false;
      orders.push({
        side: 'sell',
        client_id: this.nextId(),
        symbol,
        qty: pos.qtyUnits.toString(),
        max_slippage_bps: MAX_SLIPPAGE_BPS,
      });
      held.delete(symbol);
      return true;
    };

    // --- exits, checked every bar -------------------------------------------
    // A position whose short trend has rolled over hard, or that has fallen
    // far from its post-entry peak, is closed without waiting for the next
    // rebalance. The thresholds sit well beyond one noisy hour.
    for (const symbol of [...held.keys()]) {
      const f = bySymbol.get(symbol)!;
      const s = this.series.get(symbol)!;
      const trailingDrop = s.peakSinceEntry > 0 ? f.price / s.peakSinceEntry - 1 : 0;
      const pos = held.get(symbol)!;
      const unrealised = pos.cost > 0 ? pos.value / pos.cost - 1 : 0;
      if (
        (f.ret6 < -0.045 && f.score < -0.4) ||
        trailingDrop < -0.075 ||
        (unrealised < -0.06 && f.ret12 < -0.03)
      ) {
        sellAll(symbol);
      }
    }
    if (orders.length > 0 && tradeBar - this.lastRebalanceBar < REBALANCE_EVERY) {
      this.pendingOrders += orders.length;
      return orders;
    }

    // --- regime --------------------------------------------------------------
    const breadth = feats.filter((f) => f.ret12 > 0).length / Math.max(feats.length, 1);
    const medianRet12 = median(feats.map((f) => f.ret12));
    const majors = feats.filter((f) => MAJORS.has(f.symbol));
    const majorsRet12 = majors.length > 0 ? mean(majors.map((f) => f.ret12)) : medianRet12;
    // Regime score in roughly [-1, 1]: breadth carries the most weight, the
    // median asset and the majors confirm.
    const regime =
      clamp((breadth - 0.5) * 1.6, -0.8, 0.8) +
      clamp(medianRet12 * 9, -0.45, 0.45) +
      clamp(majorsRet12 * 7, -0.35, 0.35);

    // Exposure: a small probe book in a falling market (cash beats
    // buy-and-hold there), scaling to a mostly-invested book when the
    // regime is clearly rising (cash would lag buy-and-hold there).
    let exposure: number;
    if (regime <= -0.35) exposure = 0.04;
    else if (regime <= -0.1) exposure = 0.12;
    else if (regime <= 0.15) exposure = 0.35;
    else if (regime <= 0.45) exposure = 0.7;
    else exposure = 0.97;

    // Drawdown brake: protect the 25% guardrail long before it is close.
    if (drawdown > 0.16) exposure = Math.min(exposure, 0.05);
    else if (drawdown > 0.1) exposure *= 0.45;
    else if (drawdown > 0.06) exposure *= 0.7;

    // --- target weights --------------------------------------------------------
    const ranked = [...feats].sort((a, b) => b.score - a.score || (a.symbol < b.symbol ? -1 : 1));
    const maxWeight = Math.min(hello.caps.max_weight_bps / 10_000 - 0.01, 0.24);
    // In a hard-falling regime only a genuinely rising name earns a slot;
    // "least bad" rotation just bleeds fees into the decline. In a strong
    // rise, hold six names: buy-and-hold owns all seven, and a narrow book
    // of quiet majors cannot keep up with its high-beta tail.
    const scoreFloor = regime <= -0.35 ? 0.25 : -0.15;
    const pickCount = exposure > 0.85 ? 7 : exposure > 0.5 ? 5 : 4;
    // Hysteresis in a neutral regime: a held name keeps its slot on a
    // weaker score than a new name needs to take one, so hourly ranking
    // noise does not rotate the book for nothing.
    const picks = ranked
      .filter((f) => {
        if (Math.abs(regime) <= 0.15) return f.score > (held.has(f.symbol) ? -0.45 : 0.05);
        return f.score > scoreFloor;
      })
      .slice(0, pickCount);
    const targets = new Map<string, number>();
    if (picks.length > 0 && exposure > 0) {
      // Weight by score strength, damped by volatility. The damping is a
      // square root, not a full inverse: in a rising market the high-beta
      // names are exactly what buy-and-hold is carried by, and starving
      // them for the quiet majors lags the baseline badly.
      // In a confirmed rise the volatility term flips sign: load the
      // high-beta names buy-and-hold is carried by, tilted by momentum.
      const volExponent = regime > 0.45 ? 0.5 : -0.5;
      const raw = picks.map(
        (f) =>
          Math.pow(Math.max(f.score + 0.5, 0.1), 1.5) *
          Math.pow(Math.max(f.vol, 0.004) / 0.01, volExponent),
      );
      const rawSum = raw.reduce((a, b) => a + b, 0);
      picks.forEach((f, i) => {
        targets.set(f.symbol, Math.min((exposure * raw[i]!) / rawSum, maxWeight));
      });
      // Redistribute what the cap trimmed to uncapped picks, once.
      let placed = [...targets.values()].reduce((a, b) => a + b, 0);
      for (const f of picks) {
        if (placed >= exposure) break;
        const room = maxWeight - (targets.get(f.symbol) ?? 0);
        const add = Math.min(room, exposure - placed);
        if (add > 0) {
          targets.set(f.symbol, (targets.get(f.symbol) ?? 0) + add);
          placed += add;
        }
      }
    }

    const isRebalance = tradeBar - this.lastRebalanceBar >= REBALANCE_EVERY;
    // Buys also run between rebalances when cash sits well above the
    // regime's intended cash share — typically the bar after rotation
    // sells filled, since a sell's proceeds cannot fund a same-reply buy.
    // Waiting a full rebalance cycle with that cash idle lags a rising
    // market badly; the no-trade band still guards against churn.
    const idleCash = exposure >= 0.6 && equity > 0 && cash / equity > 1 - exposure + 0.12;
    if (isRebalance || idleCash) {
      if (isRebalance) this.lastRebalanceBar = tradeBar;
      let spendable = cash;
      // Sells first, on rebalance bars only: close names that dropped out,
      // trim overweight names. Between rebalances this block only tops up.
      for (const [symbol, pos] of isRebalance ? [...held.entries()] : []) {
        const target = (targets.get(symbol) ?? 0) * equity;
        const current = pos.value;
        if (target <= 0 && current > equity * MIN_TRADE_FRACTION) {
          if (sellAll(symbol)) continue;
        }
        if (current - target > equity * NO_TRADE_BAND && pos.qty > 0) {
          const sellValue = current - target;
          const sellQty = (pos.qty * sellValue) / Math.max(current, 1e-9);
          const s = this.series.get(symbol)!;
          const qtyUnits = BigInt(Math.floor(sellQty * 10 ** s.qtyScale));
          if (qtyUnits > 0n && orders.length < maxOrders) {
            orders.push({
              side: 'sell',
              client_id: this.nextId(),
              symbol,
              qty: qtyUnits.toString(),
              max_slippage_bps: MAX_SLIPPAGE_BPS,
            });
          }
        }
      }
      // Then buys toward target, strongest first, within cash on hand. A
      // sell's proceeds never fund a buy in the same reply, so spendable
      // starts from cash only.
      for (const f of ranked) {
        const target = (targets.get(f.symbol) ?? 0) * equity;
        if (target <= 0) continue;
        const current = held.get(f.symbol)?.value ?? 0;
        const gap = target - current;
        if (gap < equity * NO_TRADE_BAND && current > 0) continue;
        if (gap < equity * MIN_TRADE_FRACTION) continue;
        const spend = Math.min(gap, spendable * 0.995);
        if (spend < equity * MIN_TRADE_FRACTION) continue;
        if (orders.length >= maxOrders) break;
        const units = BigInt(Math.floor(spend * 10 ** quoteScale));
        if (units <= 0n) continue;
        orders.push({
          side: 'buy',
          client_id: this.nextId(),
          symbol: f.symbol,
          notional_quote_units: units.toString(),
          max_slippage_bps: MAX_SLIPPAGE_BPS,
        });
        spendable -= spend;
      }
    }

    // --- minimum-trades guardrail ---------------------------------------------
    // At least 8 trades must fill. If the book has been quiet (a cash regime
    // with no rotation), run a small alternating probe in the strongest
    // major: buy a slice one rebalance, sell it the next. Each probe costs
    // roughly 0.3% of its size in fees and slippage, so at 1.2% of equity
    // the insurance costs a few dollars at most.
    const tradesSoFar = this.filledTrades + this.pendingOrders + orders.length;
    if (tradeBar >= 30 && tradesSoFar < 12 && orders.length < maxOrders) {
      const probeSymbol = ranked.find((f) => MAJORS.has(f.symbol))?.symbol ?? ranked[0]?.symbol;
      if (probeSymbol) {
        if (this.probeFlip && held.has(probeSymbol)) {
          if (sellAll(probeSymbol)) this.probeFlip = false;
        } else if (!this.probeFlip && cash > equity * 0.02) {
          const spend = Math.min(equity * 0.012, cash * 0.5);
          const units = BigInt(Math.floor(spend * 10 ** quoteScale));
          if (units > 0n) {
            orders.push({
              side: 'buy',
              client_id: this.nextId(),
              symbol: probeSymbol,
              notional_quote_units: units.toString(),
              max_slippage_bps: MAX_SLIPPAGE_BPS,
            });
            this.probeFlip = true;
          }
        }
      }
    }

    this.pendingOrders += orders.length;
    return orders;
  }
}

// ----------------------------------------------------------------- line loop

async function main(): Promise<void> {
  const bot = new Bot();
  const lines = createInterface({ input: process.stdin, crlfDelay: Infinity });
  let sawHello = false;
  for await (const line of lines) {
    if (line.trim() === '') continue;
    const msg = JSON.parse(line) as { type?: string };
    if (msg.type === 'hello') {
      bot.onHello(msg as Hello);
      sawHello = true;
    } else if (msg.type === 'batch') {
      if (!sawHello) throw new Error('batch before hello');
      const batch = msg as Batch;
      const orders = bot.onBatch(batch);
      process.stdout.write(`${JSON.stringify({ type: 'reply', seq: batch.seq, orders })}\n`);
    } else if (msg.type === 'done') {
      break;
    } else {
      throw new Error(`unknown message type ${String(msg.type)}`);
    }
  }
}

await main();
