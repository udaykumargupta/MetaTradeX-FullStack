// Public market-data client (ES module). Used by pro.html and std.html
// (src/feed.js, src/kline.js) and, in the content script's isolated world, by content.js and the
// panels (dynamic import).
// REST: instruments, klines, mark-price klines, tickers, funding / open-interest / long-short
// ratio history. WS: public kline/ticker/trade streams with a live topic set.
// Only public endpoints are used; nothing here needs credentials.

export const REST_HOSTS = ['https://api.bybit.com', 'https://api.bytick.com'];
export const WS_HOSTS = ['wss://stream.bybit.com', 'wss://stream.bytick.com'];
export const WEB_HOST = 'https://www.bybit.com'; // the market's website (links only)
export const CHART_EXCHANGE = 'BYBIT'; // the exchange code in a market's full name (EXCHANGE:SYMBOL, the popup's status)

const REST_TIMEOUT_MS = 8000;
export const KLINE_MAX_LIMIT = 1000;
// When a symbol is missing from a cached instrument list older than this, refetch once
// (catches listings newer than the cache without waiting for the full TTL).
const MISS_REFRESH_AGE_MS = 10 * 60 * 1000;

const TL = globalThis.TL;
const LOG = (TL && TL.LOG_PREFIX) || '[TradeEyeShot]';

let preferredRestHost = 0; // index into REST_HOSTS of the last host that answered

/** Error raised for a market API-level failure (retCode !== 0). Retrying another host won't help. */
export class MarketApiError extends Error {
  constructor(retCode, retMsg, path) {
    super(`market API ${path}: ${retMsg || 'error'} (retCode ${retCode})`);
    this.name = 'MarketApiError';
    this.retCode = retCode;
  }
}

/**
 * GET a market API (v5) REST path, trying each REST host in order (starting with the one that last worked).
 * Resolves with the parsed JSON when retCode === 0, otherwise throws.
 * `opts.signal` (optional) aborts the request without trying further hosts.
 */
export async function getJson(path, params, opts = {}) {
  const query = new URLSearchParams();
  for (const [k, v] of Object.entries(params || {})) {
    if (v !== undefined && v !== null && v !== '') query.set(k, String(v));
  }
  const qs = query.toString();
  const order = REST_HOSTS.map((_, i) => (preferredRestHost + i) % REST_HOSTS.length);
  let lastError = null;

  for (const [n, idx] of order.entries()) {
    if (opts.signal && opts.signal.aborted) throw abortError();
    const url = `${REST_HOSTS[idx]}${path}${qs ? '?' + qs : ''}`;
    const ctrl = new AbortController();
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      ctrl.abort();
    }, REST_TIMEOUT_MS);
    const onOuterAbort = () => ctrl.abort();
    if (opts.signal) opts.signal.addEventListener('abort', onOuterAbort, { once: true });
    try {
      const res = await fetch(url, { signal: ctrl.signal, cache: 'no-store', credentials: 'omit' });
      if (!res.ok) throw new Error(`HTTP ${res.status} from ${REST_HOSTS[idx]}`);
      const json = await res.json();
      preferredRestHost = idx; // the host is reachable, even if the API rejects the request
      if (!json || json.retCode !== 0) {
        throw new MarketApiError(json ? json.retCode : -1, json ? json.retMsg : 'empty response', path);
      }
      return json;
    } catch (e) {
      if (e instanceof MarketApiError) throw e; // same answer on every host
      if (opts.signal && opts.signal.aborted) throw abortError();
      lastError = timedOut ? new Error(`timed out after ${REST_TIMEOUT_MS / 1000}s`) : e;
      // Handled while another host remains to try; the last failure is the caller's to report.
      (n < order.length - 1 ? console.info : console.warn)(LOG, `GET ${path} failed on ${REST_HOSTS[idx]}:`, lastError.message || lastError);
    } finally {
      clearTimeout(timer);
      if (opts.signal) opts.signal.removeEventListener('abort', onOuterAbort);
    }
  }
  throw lastError || new Error(`GET ${path} failed`);
}

function abortError() {
  return new DOMException('Aborted', 'AbortError');
}

// ---------------------------------------------------------------------------
// Instruments (cached in chrome.storage.local for TL.INSTRUMENTS_TTL_MS)
// ---------------------------------------------------------------------------

const memoryInstruments = new Map(); // category -> { ts, items }
const inflightInstruments = new Map(); // category -> Promise<{ ts, items }>

async function readInstrumentCache() {
  try {
    const got = await chrome.storage.local.get(TL.INSTRUMENTS_KEY);
    const v = got && got[TL.INSTRUMENTS_KEY];
    return v && typeof v === 'object' ? v : {};
  } catch (e) {
    console.warn(LOG, 'instrument cache read failed', e);
    return {};
  }
}

async function writeInstrumentCache(category, entry) {
  try {
    const all = await readInstrumentCache();
    all[category] = entry;
    await chrome.storage.local.set({ [TL.INSTRUMENTS_KEY]: all });
  } catch (e) {
    console.warn(LOG, 'instrument cache write failed', e);
  }
}

// Downloads every tradable USDT instrument of a category, following the pagination cursor.
async function downloadInstruments(category) {
  const items = {};
  const seenCursors = new Set();
  let cursor = '';
  for (let page = 0; page < 20; page++) {
    const json = await getJson('/v5/market/instruments-info', { category, limit: 1000, cursor });
    const result = json.result || {};
    for (const row of result.list || []) {
      if (!row || row.quoteCoin !== 'USDT' || row.status !== 'Trading') continue;
      if (category === 'linear' && row.contractType !== 'LinearPerpetual') continue;
      const lot = row.lotSizeFilter || {};
      items[row.symbol] = {
        base: row.baseCoin,
        quote: row.quoteCoin,
        tickSize: (row.priceFilter && row.priceFilter.tickSize) || null,
        // Precision hints, so getInstrumentDetails can still answer from the cache when offline.
        priceScale: row.priceScale || null, // linear only
        qtyStep: lot.qtyStep || lot.basePrecision || null, // linear qtyStep / spot basePrecision
      };
    }
    cursor = result.nextPageCursor || '';
    if (!cursor || seenCursors.has(cursor)) break; // spot omits the cursor entirely
    seenCursors.add(cursor);
  }
  return items;
}

function toMap(items) {
  return new Map(Object.entries(items || {}));
}

// Returns { ts, items } honouring memory cache, storage cache and maxAgeMs; falls back to a stale
// cache when the network is down. Throws only if nothing at all is available.
async function loadInstrumentEntry(category, maxAgeMs) {
  const now = Date.now();
  const mem = memoryInstruments.get(category);
  if (mem && now - mem.ts < maxAgeMs) return mem;

  const stored = (await readInstrumentCache())[category];
  const storedOk = stored && typeof stored.ts === 'number' && stored.items && typeof stored.items === 'object';
  if (storedOk && now - stored.ts < maxAgeMs) {
    memoryInstruments.set(category, stored);
    return stored;
  }

  if (!inflightInstruments.has(category)) {
    const p = downloadInstruments(category)
      .then(async (items) => {
        const entry = { ts: Date.now(), items };
        memoryInstruments.set(category, entry);
        await writeInstrumentCache(category, entry);
        return entry;
      })
      .finally(() => inflightInstruments.delete(category));
    inflightInstruments.set(category, p);
  }
  try {
    return await inflightInstruments.get(category);
  } catch (e) {
    const stale = mem || (storedOk ? stored : null);
    if (stale) {
      console.warn(LOG, `instruments-info ${category} unavailable, using stale cache`, e);
      return stale;
    }
    throw e;
  }
}

/**
 * Tradable USDT instruments of a category ('linear' perpetuals or 'spot').
 * priceScale/qtyStep are missing from caches written by older versions.
 * @returns {Promise<Map<string, {base:string, quote:string, tickSize:string|null, priceScale?:string|null, qtyStep?:string|null}>>}
 */
export async function getInstruments(category, { maxAgeMs = TL.INSTRUMENTS_TTL_MS } = {}) {
  return toMap((await loadInstrumentEntry(category, maxAgeMs)).items);
}

// ---------------------------------------------------------------------------
// Symbol resolution
// ---------------------------------------------------------------------------

const MULTIPLIERS = ['1000', '10000', '100000', '1000000'];
const PREFIX_MULT = /^(10{3,})([A-Z].*)$/; // 1000PEPE -> [1000, PEPE]
const SUFFIX_MULT = /^(.*[A-Z])(10{3,})$/; // SHIB1000 -> [SHIB, 1000]

// Splits a market base coin into its contract multiplier and underlying coin.
function splitMultiplier(base) {
  let m = base.match(PREFIX_MULT);
  if (m) return { mult: m[1], coin: m[2] };
  m = base.match(SUFFIX_MULT);
  if (m) return { mult: m[2], coin: m[1] };
  return { mult: '1', coin: base };
}

// Candidate market base coins for a site base, most likely first.
export function candidateBases(B) {
  const list = [B, ...MULTIPLIERS.map((m) => m + B), B + '1000'];
  const cores = [];
  const pre = B.match(PREFIX_MULT);
  if (pre) cores.push(pre[2]);
  const suf = B.match(SUFFIX_MULT);
  if (suf) cores.push(suf[1]);
  list.push(...cores);
  // Beyond the spec's list: multiplier variants of a stripped core (e.g. site 1000SATS -> market 10000SATS).
  for (const core of cores) list.push(...MULTIPLIERS.map((m) => m + core), core + '1000');
  return [...new Set(list)];
}

const CATEGORY_WORD = { linear: 'perpetual', spot: 'spot' };

// The market's own trading page for a symbol (the panels' "Open the market page" link).
export function marketPageUrl(symbol, category, baseCoin) {
  if (category === 'linear') return `${WEB_HOST}/trade/usdt/${encodeURIComponent(symbol)}`;
  const base = baseCoin || String(symbol).replace(/USDT$/, '');
  return `${WEB_HOST}/trade/spot/${encodeURIComponent(base)}/USDT`;
}

export function tvSymbolFor(symbol, category) {
  return `${CHART_EXCHANGE}:${symbol}${category === 'linear' ? '.P' : ''}`;
}

/**
 * Maps a site asset to a market.
 * @param {{base:string, market:'perp'|'spot'}} args — a spot page shows the spot market (else the perpetual), a
 *   futures page the perpetual (else the spot market).
 * @returns {Promise<{symbol, category, tvSymbol, tickSize, note}|null>} null when the data source has no market.
 */
export async function resolveSymbol({ base, market }) {
  const B = String(base || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
  if (!B) return null;

  const categories =
    market === 'perp' ? ['linear', 'spot'] : ['spot', 'linear'];
  // An all-digit base (the market lists 4USDT) is only looked up verbatim: prefixing a multiplier to it
  // would spell a different number, not a multiplier contract.
  const candidates = /[A-Z]/.test(B) ? candidateBases(B) : [B];

  // Walks categories in order; stops at the first category whose instrument list can't be loaded
  // (a later-category hit would be unreliable if an earlier one was never checked).
  // Lists of the categories in `refresh` count as stale after MISS_REFRESH_AGE_MS instead of the TTL.
  const search = async (refresh = []) => {
    for (const category of categories) {
      const maxAgeMs = refresh.includes(category) ? MISS_REFRESH_AGE_MS : TL.INSTRUMENTS_TTL_MS;
      let instruments;
      try {
        instruments = await getInstruments(category, { maxAgeMs });
      } catch (e) {
        console.warn(LOG, `could not load ${category} instruments`, e);
        return { failed: category };
      }
      for (const cand of candidates) {
        const symbol = cand + 'USDT';
        const info = instruments.get(symbol);
        if (info) return { hit: { symbol, category, cand, tickSize: info.tickSize } };
      }
    }
    return {};
  };

  let out = await search();
  // Not in the preferred category (or nowhere): maybe a listing newer than our cache, e.g. a new
  // perpetual of a coin already on spot. Re-download the lists that could hold it if they are old.
  if (!out.failed && (!out.hit || out.hit.category !== categories[0])) {
    const refresh = out.hit ? [categories[0]] : categories;
    if (await cacheOlderThan(refresh, MISS_REFRESH_AGE_MS)) out = await search(refresh);
  }

  if (out.hit) {
    const { symbol, category, cand, tickSize } = out.hit;
    const notes = [];
    if (category !== categories[0]) {
      notes.push(`No ${CATEGORY_WORD[categories[0]]} market — showing ${CATEGORY_WORD[category]}`);
    }
    if (cand !== B) {
      const { mult, coin } = splitMultiplier(cand);
      notes.push(`Listed as ${symbol} (price per ${mult} ${coin})`);
    }
    return { symbol, category, tvSymbol: tvSymbolFor(symbol, category), tickSize, note: notes.join(' · ') };
  }

  if (out.failed) {
    // Network trouble: best guess so the chart can still try. When nothing could be checked this is
    // categories[0] (the page's own kind of market); otherwise it is the first
    // category we could not check, since the earlier ones are known not to list the asset.
    const category = out.failed;
    const symbol = B + 'USDT';
    return { symbol, category, tvSymbol: tvSymbolFor(symbol, category), tickSize: null, note: 'Could not verify the market' };
  }
  return null;
}

async function cacheOlderThan(categories, ageMs) {
  const now = Date.now();
  const stored = await readInstrumentCache();
  return categories.some((c) => {
    const ts = (memoryInstruments.get(c) || stored[c] || {}).ts;
    return typeof ts !== 'number' || now - ts > ageMs;
  });
}

// ---------------------------------------------------------------------------
// Instrument details (precision for the widget's symbolInfo, raw row for the panels)
// ---------------------------------------------------------------------------

export const CATEGORIES = Object.freeze(['linear', 'spot']);
const SYMBOL_RE = /^[A-Z0-9]{2,30}$/;
const DETAILS_TTL_MS = 30 * 60 * 1000;
const DEFAULT_PRICE_DECIMALS = 2; // only when the market API and the cache both have nothing
const DEFAULT_VOLUME_DECIMALS = 2;

/** True for a market symbol such as SOLUSDT or 1000PEPEUSDT (upper-case letters/digits, 2–30 chars). */
export function isMarketSymbol(symbol) {
  return typeof symbol === 'string' && SYMBOL_RE.test(symbol);
}

function checkCategory(category) {
  if (!CATEGORIES.includes(category)) throw new TypeError(`unsupported category: ${String(category).slice(0, 20)}`);
}

function checkSymbol(symbol) {
  if (!isMarketSymbol(symbol)) throw new TypeError(`invalid symbol: ${String(symbol).slice(0, 40)}`);
}

// Number of significant decimals of a step string: "0.010" -> 2, "0.0001" -> 4, "1" -> 0.
function decimalsOf(step) {
  const s = String(step == null ? '' : step).trim();
  if (!/^\d+(\.\d+)?$/.test(s)) return null;
  return (s.split('.')[1] || '').replace(/0+$/, '').length;
}

function scaleOf(v) {
  const n = Number(v);
  return v !== null && v !== '' && Number.isInteger(n) && n >= 0 && n <= 18 ? n : null;
}

// Linear prices print with priceScale decimals (SOLUSDT 3 although its tick is 0.010); spot with
// the tick size's decimals. Volumes use qtyStep (linear) / basePrecision (spot).
function buildDetails(category, symbol, { baseCoin, quoteCoin, tickSize, priceScale, qtyStep, launchTime, raw }) {
  const linear = category === 'linear';
  let priceDecimals = linear ? scaleOf(priceScale) : null;
  if (priceDecimals === null) priceDecimals = decimalsOf(tickSize);
  const volumeDecimals = decimalsOf(qtyStep);
  return {
    symbol,
    category,
    baseCoin: baseCoin || symbol.replace(/USDT$/, ''),
    quoteCoin: quoteCoin || 'USDT',
    tickSize: tickSize || null,
    priceDecimals: priceDecimals === null ? DEFAULT_PRICE_DECIMALS : priceDecimals,
    minmov: 1,
    volumeDecimals: volumeDecimals === null ? DEFAULT_VOLUME_DECIMALS : volumeDecimals,
    hasMark: linear, // the market has mark-price klines for derivatives only
    hasSeconds: linear, // 1s klines exist for linear only (undocumented, ~24 h of history)
    launchTime: Number(launchTime) > 0 ? Number(launchTime) : null,
    raw: raw || null,
  };
}

const detailsCache = new Map(); // `${category}:${symbol}` -> { ts, value }
const inflightDetails = new Map(); // same key -> Promise<details>

/**
 * Precision and metadata of one market instrument, from instruments-info (cached 30 min in memory).
 * When the market API is unreachable the cached instrument list (resolveSymbol's) answers instead, with
 * `raw: null`. Throws MarketApiError for a symbol the market doesn't list.
 * @returns {Promise<{symbol, category, baseCoin, quoteCoin, tickSize, priceDecimals, minmov,
 *   volumeDecimals, hasMark, hasSeconds, launchTime, raw}>} raw = the market API's instruments-info row.
 */
export async function getInstrumentDetails(category, symbol) {
  checkCategory(category);
  checkSymbol(symbol);
  const key = `${category}:${symbol}`;
  const hit = detailsCache.get(key);
  if (hit && Date.now() - hit.ts < DETAILS_TTL_MS) return hit.value;
  if (!inflightDetails.has(key)) {
    const p = fetchDetails(category, symbol)
      .then((value) => {
        if (value.raw) detailsCache.set(key, { ts: Date.now(), value });
        return value;
      })
      .finally(() => inflightDetails.delete(key));
    inflightDetails.set(key, p);
  }
  return inflightDetails.get(key);
}

async function fetchDetails(category, symbol) {
  const path = '/v5/market/instruments-info';
  try {
    const json = await getJson(path, { category, symbol });
    const row = ((json.result && json.result.list) || []).find((r) => r && r.symbol === symbol);
    if (!row) throw new MarketApiError(10001, 'symbol not listed', path);
    const lot = row.lotSizeFilter || {};
    return buildDetails(category, symbol, {
      baseCoin: row.baseCoin,
      quoteCoin: row.quoteCoin,
      tickSize: row.priceFilter && row.priceFilter.tickSize,
      priceScale: row.priceScale,
      qtyStep: category === 'linear' ? lot.qtyStep : lot.basePrecision,
      launchTime: row.launchTime,
      raw: row,
    });
  } catch (e) {
    if (e instanceof MarketApiError) throw e; // the market API answered: the symbol is not listed
    let info = null;
    try {
      info = (await getInstruments(category)).get(symbol) || null;
    } catch {
      /* no list either */
    }
    if (!info) throw e;
    console.warn(LOG, `instrument details for ${symbol} from the cached list:`, e.message || e);
    return buildDetails(category, symbol, {
      baseCoin: info.base,
      quoteCoin: info.quote,
      tickSize: info.tickSize,
      priceScale: info.priceScale,
      qtyStep: info.qtyStep,
    });
  }
}

/**
 * resolveSymbol() plus getInstrumentDetails(): everything the Pro-mode chart needs to mount.
 * Same arguments as resolveSymbol. Resolves null when the data source has no market. When the details can't
 * be loaded, defaults are used and the note says so.
 * @returns {Promise<{symbol, category, tvSymbol, tickSize, baseCoin, quoteCoin, priceDecimals, minmov,
 *   volumeDecimals, hasMark, hasSeconds, launchTime, note}|null>}
 */
export async function resolveInstrument(args) {
  const r = await resolveSymbol(args);
  if (!r) return null;
  let d;
  try {
    d = await getInstrumentDetails(r.category, r.symbol);
  } catch (e) {
    console.warn(LOG, `instrument details for ${r.symbol} unavailable`, e);
    d = buildDetails(r.category, r.symbol, { tickSize: r.tickSize });
    if (!r.note) r.note = 'Could not verify the market';
  }
  return {
    symbol: r.symbol,
    category: r.category,
    tvSymbol: r.tvSymbol,
    tickSize: d.tickSize || r.tickSize || null,
    baseCoin: d.baseCoin,
    quoteCoin: d.quoteCoin,
    priceDecimals: d.priceDecimals,
    minmov: d.minmov,
    volumeDecimals: d.volumeDecimals,
    hasMark: d.hasMark,
    hasSeconds: d.hasSeconds,
    launchTime: d.launchTime,
    note: r.note || '',
  };
}

// ---------------------------------------------------------------------------
// Klines
// ---------------------------------------------------------------------------

/**
 * Candles, OLDEST FIRST: [{ time (UTC seconds), open, high, low, close, volume }].
 * `end` (ms, inclusive) pages backwards in history.
 */
export async function fetchKlines({ category, symbol, interval, end, limit = KLINE_MAX_LIMIT, signal }) {
  const json = await getJson(
    '/v5/market/kline',
    { category, symbol, interval, limit: Math.min(limit, KLINE_MAX_LIMIT), end },
    { signal },
  );
  const rows = (json.result && json.result.list) || [];
  const out = [];
  for (let i = rows.length - 1; i >= 0; i--) {
    const r = rows[i];
    out.push({ time: Number(r[0]) / 1000, open: +r[1], high: +r[2], low: +r[3], close: +r[4], volume: +r[5] });
  }
  return out;
}

/** Mark-price closes for a linear symbol, OLDEST FIRST: [{ time (UTC seconds), value }]. */
export async function fetchMarkKlines({ symbol, interval, end, limit = KLINE_MAX_LIMIT, signal }) {
  const json = await getJson(
    '/v5/market/mark-price-kline',
    { category: 'linear', symbol, interval, limit: Math.min(limit, KLINE_MAX_LIMIT), end },
    { signal },
  );
  const rows = (json.result && json.result.list) || [];
  const out = [];
  for (let i = rows.length - 1; i >= 0; i--) {
    out.push({ time: Number(rows[i][0]) / 1000, value: +rows[i][4] });
  }
  return out;
}

// ---------------------------------------------------------------------------
// Widget resolutions ⇄ market intervals, bar periods
// ---------------------------------------------------------------------------

/** Widget resolution codes the Pro chart supports (same codes as TL.TV_INTERVALS). */
export const TV_RESOLUTIONS = Object.freeze(['1S', '1', '3', '5', '15', '30', '60', '120', '240', '360', '720', '1D', '1W', '1M']);

const RESOLUTION_ALIASES = { '1s': '1S', D: '1D', W: '1W', M: '1M' };
const TV_TO_API = { '1S': '1s', '1D': 'D', '1W': 'W', '1M': 'M' }; // minute codes map to themselves

/** Canonical widget code for a resolution ('D' -> '1D', '1s' -> '1S', …), or null if unsupported. */
export function normalizeResolution(res) {
  if (typeof res === 'number' && Number.isInteger(res)) res = String(res);
  if (typeof res !== 'string') return null;
  const code = RESOLUTION_ALIASES[res] || res;
  return TV_RESOLUTIONS.includes(code) ? code : null;
}

/**
 * Market kline interval for a widget resolution, or null. Strict on purpose: the market API's linear
 * answers retCode 0 with an empty list for an interval it doesn't know.
 */
export function apiInterval(res) {
  const code = normalizeResolution(res);
  return code ? TV_TO_API[code] || code : null;
}

const MINUTE_MS = 60 * 1000;
const DAY_MS = 24 * 60 * MINUTE_MS;
const WEEK_MS = 7 * DAY_MS;
const MONDAY_OFFSET_MS = 4 * DAY_MS; // the epoch was a Thursday; 1970-01-05 00:00 UTC is a Monday

/** Shortest possible length of one bar of a market interval, in ms (a month counts as 28 days). */
export function minIntervalMs(interval) {
  if (interval === '1s') return 1000;
  if (interval === 'D') return DAY_MS;
  if (interval === 'W') return WEEK_MS;
  if (interval === 'M') return 28 * DAY_MS;
  const n = Number(interval);
  return Number.isInteger(n) && n > 0 ? n * MINUTE_MS : NaN;
}

/**
 * Open time (ms, UTC) of the market bar of `interval` that contains `ms`. Minute bars align to the
 * epoch, D to 00:00 UTC, W to Monday 00:00 UTC, M to the 1st of the month 00:00 UTC.
 */
export function periodStart(ms, interval) {
  if (interval === 'M') {
    const d = new Date(ms);
    return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), 1);
  }
  if (interval === 'W') return Math.floor((ms - MONDAY_OFFSET_MS) / WEEK_MS) * WEEK_MS + MONDAY_OFFSET_MS;
  const len = minIntervalMs(interval);
  return Math.floor(ms / len) * len;
}

/** Open time (ms) of the bar after the one that contains `ms`. */
export function nextPeriodStart(ms, interval) {
  const start = periodStart(ms, interval);
  if (interval === 'M') {
    const d = new Date(start);
    return Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 1);
  }
  return start + minIntervalMs(interval);
}

/**
 * Bars of the last-traded-price ('last') or mark-price ('mark', linear only) series, OLDEST FIRST:
 * [{ time (ms), open, high, low, close, volume }]. Volume is the base-coin volume; mark bars have 0.
 * `interval` is a market interval (see apiInterval). `end` (ms) is inclusive on the bar open; with
 * `end` alone the API returns the newest `limit` bars that open at or before it. With `start` (ms) alone
 * it returns the oldest `limit` bars that open at or after it (a `start` near 0 is ignored: the newest
 * bars). Pass one of them: with both the API's `end` wins, so `start` is dropped then.
 */
export async function fetchBars({ category, symbol, kind = 'last', interval, start, end, limit = KLINE_MAX_LIMIT, signal }) {
  const mark = kind === 'mark';
  const json = await getJson(
    mark ? '/v5/market/mark-price-kline' : '/v5/market/kline',
    { category: mark ? 'linear' : category, symbol, interval, start: end === undefined ? start : undefined, end, limit: Math.min(limit, KLINE_MAX_LIMIT) },
    { signal },
  );
  const rows = (json.result && json.result.list) || [];
  const out = [];
  for (let i = rows.length - 1; i >= 0; i--) {
    const r = rows[i];
    if (!Array.isArray(r)) continue;
    const bar = { time: Number(r[0]), open: +r[1], high: +r[2], low: +r[3], close: +r[4], volume: mark ? 0 : +r[5] };
    if (Number.isFinite(bar.time) && [bar.open, bar.high, bar.low, bar.close, bar.volume].every(Number.isFinite)) {
      bar.turnover = !mark && Number.isFinite(+r[6]) ? +r[6] : 0; // the quote currency's volume (USDT)
      out.push(bar);
    }
  }
  return out;
}

// ---------------------------------------------------------------------------
// Panel data (Overview / Data tabs): small wrappers over public v5 market endpoints
// ---------------------------------------------------------------------------

const RATIO_PERIODS = Object.freeze(['5min', '15min', '30min', '1h', '4h', '1d']); // open-interest intervalTime too

function clampInt(v, min, max, dflt) {
  const n = Number(v);
  return Number.isFinite(n) ? Math.min(max, Math.max(min, Math.round(n))) : dflt;
}

function checkPeriod(p) {
  if (!RATIO_PERIODS.includes(p)) throw new TypeError(`unsupported period: ${String(p).slice(0, 20)}`);
}

// Rows of a v5 list response, oldest first, mapped through fn (rows fn rejects as null are dropped).
function listOldestFirst(json, timeField, fn) {
  const rows = ((json.result && json.result.list) || []).filter((r) => r && typeof r === 'object');
  const out = [];
  for (const r of rows) {
    const time = Number(r[timeField]);
    if (!Number.isFinite(time)) continue;
    const v = fn(r);
    if (v) out.push(Object.assign({ time }, v));
  }
  return out.sort((a, b) => a.time - b.time);
}

/**
 * Latest 24h ticker of one instrument: the market API's row as-is (string fields, e.g. lastPrice, markPrice,
 * indexPrice, fundingRate, nextFundingTime, openInterest, openInterestValue, highPrice24h,
 * lowPrice24h, volume24h, turnover24h, price24hPcnt; spot has no mark/index/funding fields), or null.
 */
export async function getTicker(category, symbol, { signal } = {}) {
  checkCategory(category);
  checkSymbol(symbol);
  const json = await getJson('/v5/market/tickers', { category, symbol }, { signal });
  const row = ((json.result && json.result.list) || []).find((r) => r && r.symbol === symbol);
  return row || null;
}

/** Settled funding rates of a perpetual, OLDEST FIRST: [{ time (ms), rate (fraction, 0.0001 = 0.01%) }]. limit 1–200. */
export async function getFundingHistory(symbol, limit = 50, { signal } = {}) {
  checkSymbol(symbol);
  const json = await getJson(
    '/v5/market/funding/history',
    { category: 'linear', symbol, limit: clampInt(limit, 1, 200, 50) },
    { signal },
  );
  return listOldestFirst(json, 'fundingRateTimestamp', (r) => {
    const rate = Number(r.fundingRate);
    return Number.isFinite(rate) ? { rate } : null;
  });
}

/**
 * Open interest of a perpetual (in base coin), OLDEST FIRST: [{ time (ms), openInterest }].
 * intervalTime: '5min' | '15min' | '30min' | '1h' | '4h' | '1d'; limit 1–200.
 */
export async function getOpenInterest(symbol, intervalTime = '5min', limit = 48, { signal } = {}) {
  checkSymbol(symbol);
  checkPeriod(intervalTime);
  const json = await getJson(
    '/v5/market/open-interest',
    { category: 'linear', symbol, intervalTime, limit: clampInt(limit, 1, 200, 48) },
    { signal },
  );
  return listOldestFirst(json, 'timestamp', (r) => {
    const openInterest = Number(r.openInterest);
    return Number.isFinite(openInterest) ? { openInterest } : null;
  });
}

/**
 * Long/short account ratio of a perpetual, OLDEST FIRST: [{ time (ms), buyRatio, sellRatio }]
 * (fractions of accounts, summing to 1). period: '5min' | '15min' | '30min' | '1h' | '4h' | '1d'; limit 1–500.
 */
export async function getAccountRatio(symbol, period = '5min', limit = 48, { signal } = {}) {
  checkSymbol(symbol);
  checkPeriod(period);
  const json = await getJson(
    '/v5/market/account-ratio',
    { category: 'linear', symbol, period, limit: clampInt(limit, 1, 500, 48) },
    { signal },
  );
  return listOldestFirst(json, 'timestamp', (r) => {
    const buyRatio = Number(r.buyRatio);
    const sellRatio = Number(r.sellRatio);
    return Number.isFinite(buyRatio) && Number.isFinite(sellRatio) ? { buyRatio, sellRatio } : null;
  });
}

// ---------------------------------------------------------------------------
// WebSocket stream
// ---------------------------------------------------------------------------

const PING_INTERVAL_MS = 20000;
const SILENCE_LIMIT_MS = 45000; // no frames (not even pong) for this long => reconnect
const BACKOFF_MIN_MS = 1000;
const BACKOFF_MAX_MS = 10000; // and back online reconnects at once (MarketStream.start)
const STABLE_RESET_MS = 60000;
const TOPICS_PER_REQUEST = 10; // the market's spot stream rejects more than 10 args per (un)subscribe request
const CLOCK_SAMPLES = 32;

/**
 * Public market stream with heartbeat, host fallback and exponential-backoff reconnects.
 * onMessage(msg) receives every topic push; onStatus('open'|'reconnecting'|'closed', info) where
 * info = { reconnect: true } on an 'open' that follows an earlier one (pushes may have been missed).
 * The topic set is live: subscribe()/unsubscribe() change it at any time and every (re)connection
 * subscribes the current set.
 */
export class MarketStream {
  constructor({ category, topics = [], onMessage, onStatus }) {
    this.category = category;
    this.topicSet = new Set(topics);
    this.onMessage = onMessage || (() => {});
    this.onStatus = onStatus || (() => {});
    this.hostIdx = 0;
    this.backoff = BACKOFF_MIN_MS;
    this.ws = null;
    this.running = false;
    this.pingTimer = null;
    this.reconnectTimer = null;
    this.stableTimer = null;
    this.lastFrameAt = 0;
    this.opens = 0;
    this.clockSamples = []; // server `ts` minus local receive time, recent data frames
    this.clockOffset = 0;
    this.watermark = 0; // newest `ts` (source ms) of any data frame received: delivered up to here
  }

  get topics() {
    return [...this.topicSet];
  }

  /** Adds topics (kept across reconnects). Returns the ones that were not subscribed yet. */
  subscribe(topics) {
    const added = [];
    for (const t of topics || []) {
      if (typeof t === 'string' && t && !this.topicSet.has(t)) {
        this.topicSet.add(t);
        added.push(t);
      }
    }
    if (added.length) this._sendTopics('subscribe', added); // no-op until open; onopen sends the set
    return added;
  }

  /** Removes topics. Returns the ones that were subscribed. */
  unsubscribe(topics) {
    const removed = [];
    for (const t of topics || []) {
      if (this.topicSet.delete(t)) removed.push(t);
    }
    if (removed.length) this._sendTopics('unsubscribe', removed);
    return removed;
  }

  /** Best estimate of the data source's clock (ms), from the `ts` of recent data frames. */
  serverNow() {
    return Date.now() + this.clockOffset;
  }

  start() {
    if (this.running) return;
    this.running = true;
    // Back online (Wi-Fi, sleep): reconnect now instead of waiting out the backoff (up to BACKOFF_MAX_MS).
    if (typeof window !== 'undefined' && !this.onOnline) {
      this.onOnline = () => {
        if (!this.running || this.ws) return;
        clearTimeout(this.reconnectTimer);
        this.reconnectTimer = null;
        this.backoff = BACKOFF_MIN_MS;
        this._connect();
      };
      window.addEventListener('online', this.onOnline);
    }
    this._connect();
  }

  stop() {
    if (!this.running) return;
    this.running = false;
    if (this.onOnline) window.removeEventListener('online', this.onOnline);
    this.onOnline = null;
    clearTimeout(this.reconnectTimer);
    this.reconnectTimer = null;
    this._teardown();
    this.onStatus('closed');
  }

  _connect() {
    if (!this.running) return;
    const url = `${WS_HOSTS[this.hostIdx]}/v5/public/${this.category}`;
    let opened = false;
    let ws;
    try {
      ws = new WebSocket(url);
    } catch (e) {
      console.warn(LOG, 'WebSocket construct failed', e);
      this._scheduleReconnect(false);
      return;
    }
    this.ws = ws;

    ws.onopen = () => {
      opened = true;
      this.opens++;
      this.lastFrameAt = Date.now();
      this._sendTopics('subscribe', this.topics);
      this.pingTimer = setInterval(() => this._heartbeat(), PING_INTERVAL_MS);
      this.stableTimer = setTimeout(() => (this.backoff = BACKOFF_MIN_MS), STABLE_RESET_MS);
      this._emitStatus('open', { reconnect: this.opens > 1 });
    };

    ws.onmessage = (ev) => {
      this.lastFrameAt = Date.now();
      let msg;
      try {
        msg = JSON.parse(ev.data);
      } catch {
        return;
      }
      if (msg && typeof msg.ts === 'number') {
        this._clockSample(msg.ts - this.lastFrameAt);
        if (msg.ts > this.watermark) this.watermark = msg.ts;
      }
      if (msg && msg.topic) {
        try {
          this.onMessage(msg);
        } catch (e) {
          console.error(LOG, 'stream handler error', e);
        }
      } else if (msg && (msg.op === 'subscribe' || msg.op === 'unsubscribe') && msg.success === false) {
        console.warn(LOG, `${msg.op} rejected`, msg.ret_msg || msg);
      }
    };

    ws.onerror = () => {}; // always followed by onclose
    ws.onclose = () => {
      if (this.ws !== ws) return; // already torn down
      this._teardown();
      this._scheduleReconnect(opened);
    };
  }

  _heartbeat() {
    if (Date.now() - this.lastFrameAt > SILENCE_LIMIT_MS) {
      console.warn(LOG, 'stream silent, reconnecting');
      this._teardown();
      this._scheduleReconnect(true);
      return;
    }
    this._send({ op: 'ping' });
  }

  _send(obj) {
    try {
      if (this.ws && this.ws.readyState === WebSocket.OPEN) this.ws.send(JSON.stringify(obj));
    } catch (e) {
      console.warn(LOG, 'stream send failed', e);
    }
  }

  _sendTopics(op, topics) {
    for (let i = 0; i < topics.length; i += TOPICS_PER_REQUEST) {
      this._send({ op, args: topics.slice(i, i + TOPICS_PER_REQUEST) });
    }
  }

  // Median of recent (server ts − receive time): the clock offset minus a typical delivery delay,
  // robust against a stray timestamp.
  _clockSample(diff) {
    if (!Number.isFinite(diff) || Math.abs(diff) > DAY_MS) return;
    this.clockSamples.push(diff);
    if (this.clockSamples.length > CLOCK_SAMPLES) this.clockSamples.shift();
    const sorted = [...this.clockSamples].sort((a, b) => a - b);
    this.clockOffset = sorted[sorted.length >> 1];
  }

  // Detach handlers and close the current socket; clears per-connection timers.
  _teardown() {
    clearInterval(this.pingTimer);
    clearTimeout(this.stableTimer);
    this.pingTimer = this.stableTimer = null;
    const ws = this.ws;
    this.ws = null;
    if (!ws) return;
    ws.onmessage = ws.onerror = ws.onclose = null;
    if (ws.readyState === WebSocket.CONNECTING) {
      // Closing a socket that is still connecting makes Chrome log a warning: close it once it opens.
      ws.onopen = () => {
        try {
          ws.close();
        } catch {
          /* ignore */
        }
      };
      return;
    }
    ws.onopen = null;
    try {
      ws.close();
    } catch {
      /* ignore */
    }
  }

  _scheduleReconnect(hadOpened) {
    if (!this.running) return;
    // A socket that never opened suggests the host is unreachable: try the next one.
    if (!hadOpened) this.hostIdx = (this.hostIdx + 1) % WS_HOSTS.length;
    const delay = this.backoff;
    this.backoff = Math.min(this.backoff * 2, BACKOFF_MAX_MS);
    this._emitStatus('reconnecting');
    clearTimeout(this.reconnectTimer);
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      this._connect();
    }, delay);
  }

  _emitStatus(s, info) {
    try {
      this.onStatus(s, info || {});
    } catch (e) {
      console.error(LOG, 'stream status handler error', e);
    }
  }
}
