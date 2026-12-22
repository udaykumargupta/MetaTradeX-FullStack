// TradeEyeShot — per-symbol chart layouts of the "pro" mode (ES module, used by src/kline.js).
//
// A layout is what the user built on one market: drawings, added indicators and the price
// scale mode. Layouts live in chrome.storage.local under TL.LAYOUTS_KEY as
// { 'linear:SOLUSDT': { ts, data } }, at most LAYOUTS_MAX_ENTRIES of them (least recently used go
// first, layouts without drawings, indicators or formulas before the others) and LAYOUTS_MAX_CHARS
// together. Writes are serialised and gathered, and every write re-reads the map first, so two chart
// tabs saving at once never lose each other's entries. Two pages of the same symbol don't lose each
// other's drawings either: a page saves its changes against the layout it last read or wrote (its
// "base"), and mergeLayout() applies only those changes to the stored layout (drawings by id).

const TL = globalThis.TL;

export const LAYOUTS_KEY = (TL && TL.LAYOUTS_KEY) || 'tl_kline_layouts_v1';
export const LAYOUT_KEY_RE = /^(linear|spot):[A-Z0-9]{2,30}$/;
export const LAYOUT_MAX_CHARS = 512 * 1024; // one symbol's layout (JSON)
export const LAYOUTS_MAX_ENTRIES = 60;
export const LAYOUTS_MAX_CHARS = 4 * 1024 * 1024; // chrome.storage.local holds 10 MB for the whole extension
const STORE_GATHER_MS = 25; // bursts (a drag that saves on every step) share one write

/** A layout the store refuses (bad key, not JSON, too large). */
export class StoreError extends Error {
  constructor(message) {
    super(message);
    this.name = 'StoreError';
  }
}

function isObj(v) {
  return Object.prototype.toString.call(v) === '[object Object]';
}

function jsonLength(v) {
  try {
    return JSON.stringify(v).length;
  } catch {
    return 0;
  }
}

/** JSON round-trip copy of `value`; throws StoreError when it isn't JSON or is longer than maxChars. */
export function jsonCopy(value, maxChars, what) {
  let json;
  try {
    json = JSON.stringify(value);
  } catch {
    throw new StoreError(`${what} is not JSON`);
  }
  if (typeof json !== 'string') throw new StoreError(`${what} is not JSON`);
  if (json.length > maxChars) throw new StoreError(`${what} too large (${json.length} chars)`);
  return JSON.parse(json);
}

// Serialised read-modify-write of one chrome.storage.local map. Updates queued while a write is in
// flight are applied together on a fresh read, so another tab's writes in between are not lost.
// mutate(map) throws to refuse its update, or returns false when it changed nothing.
// The store also keeps the map as last read, written or changed by another page (`cache`), for
// updateNow(): a write issued synchronously, for a page that is being unloaded (pagehide), where
// neither the gather timer nor an awaited read would ever finish.
function createMapStore(storageKey) {
  let queue = [];
  let running = false;
  let cache = null;
  const onChanged = globalThis.chrome && chrome.storage && chrome.storage.onChanged;
  if (onChanged && typeof onChanged.addListener === 'function') {
    onChanged.addListener((changes, area) => {
      if (area === 'local' && changes[storageKey]) cache = isObj(changes[storageKey].newValue) ? changes[storageKey].newValue : {};
    });
  }
  async function read() {
    const got = await chrome.storage.local.get(storageKey);
    cache = got && isObj(got[storageKey]) ? got[storageKey] : {};
    return cache;
  }
  async function run() {
    running = true;
    try {
      await new Promise((resolve) => setTimeout(resolve, STORE_GATHER_MS));
      while (queue.length) {
        const batch = queue;
        queue = [];
        let map;
        try {
          map = await read();
        } catch (e) {
          for (const job of batch) job.reject(e);
          continue;
        }
        const applied = [];
        let changed = false;
        for (const job of batch) {
          try {
            if (job.mutate(map) !== false) changed = true;
            applied.push(job);
          } catch (e) {
            job.reject(e);
          }
        }
        if (!applied.length) continue;
        try {
          if (changed) await chrome.storage.local.set({ [storageKey]: map });
          for (const job of applied) job.resolve();
        } catch (e) {
          for (const job of applied) job.reject(e);
        }
      }
    } finally {
      running = false;
    }
  }
  return {
    read,
    update(mutate) {
      return new Promise((resolve, reject) => {
        queue.push({ mutate, resolve, reject });
        if (!running) run();
      });
    },
    // Applies mutate to the cached map and starts the write at once (no gather, no read). Returns false
    // when nothing was read yet. Throws what mutate throws.
    updateNow(mutate) {
      if (!cache) return false;
      const map = Object.assign({}, cache);
      if (mutate(map) === false) return true;
      cache = map;
      chrome.storage.local.set({ [storageKey]: map }).catch(() => {});
      return true;
    },
  };
}

// A layout without drawings, indicators or formulas (only toolbar toggles / a scale mode).
function isEmptyLayout(data) {
  if (!isObj(data)) return true;
  return ['drawings', 'indicators', 'formulas'].every((k) => !Array.isArray(data[k]) || !data[k].length);
}

// LRU: once there are more than LAYOUTS_MAX_ENTRIES or together they outgrow LAYOUTS_MAX_CHARS, empty
// layouts go first, then the least recently used (ts: last save or load). `keep` (the one just
// saved) always stays.
function evictLayouts(map, keep) {
  const tsOf = (k) => (isObj(map[k]) && Number.isFinite(map[k].ts) ? map[k].ts : 0);
  for (const k of Object.keys(map)) {
    if (!LAYOUT_KEY_RE.test(k) || !isObj(map[k])) delete map[k]; // foreign or damaged entries
  }
  const keys = Object.keys(map);
  const sizes = new Map(keys.map((k) => [k, jsonLength(map[k])]));
  let total = 0;
  for (const n of sizes.values()) total += n;
  let count = keys.length;
  const empty = new Map(keys.map((k) => [k, isEmptyLayout(map[k].data)]));
  const oldestFirst = keys.filter((k) => k !== keep).sort((a, b) => empty.get(b) - empty.get(a) || tsOf(a) - tsOf(b));
  for (const k of oldestFirst) {
    if (count <= LAYOUTS_MAX_ENTRIES && total <= LAYOUTS_MAX_CHARS) break;
    delete map[k];
    count--;
    total -= sizes.get(k);
  }
}

// ── Merging two pages' changes to one symbol's layout ──
//
// Drawings carry an id (src/kline.js gives every drawing one). Layouts saved without ids (1.2.0, or
// an older page) get deterministic ones, so every page names the same stored drawing the same way.

const DRAWING_ID_RE = /^[a-z0-9_]{1,40}$/i;

/** JSON with object keys sorted (equal values → equal text, whatever order their keys were set in). */
export function canonicalJson(v) {
  if (Array.isArray(v)) return `[${v.map((x) => (x === undefined ? 'null' : canonicalJson(x))).join(',')}]`;
  if (isObj(v)) {
    return `{${Object.keys(v).filter((k) => v[k] !== undefined).sort().map((k) => `${JSON.stringify(k)}:${canonicalJson(v[k])}`).join(',')}}`;
  }
  const j = JSON.stringify(v);
  return j === undefined ? 'null' : j;
}

function hash36(text) {
  let h = 0x811c9dc5; // FNV-1a
  for (let i = 0; i < text.length; i++) h = Math.imul(h ^ text.charCodeAt(i), 0x01000193);
  return (h >>> 0).toString(36);
}

/** Drawings with an id each: kept when valid, else derived from the drawing and its position. */
export function withDrawingIds(drawings) {
  if (!Array.isArray(drawings)) return [];
  return drawings.map((d, i) => {
    if (!isObj(d) || (typeof d.id === 'string' && DRAWING_ID_RE.test(d.id))) return d;
    return Object.assign({}, d, { id: `k${i.toString(36)}_${hash36(canonicalJson(d))}` });
  });
}

/**
 * Three-way merge of one symbol's layout: `mine` (this page now) applied over `theirs` (stored now),
 * where `base` is what this page last read or wrote. Drawings merge by id: added, changed or deleted
 * here → that; untouched here → the stored version (another page may have changed or deleted it);
 * added elsewhere → kept. Other fields: this page's value where it changed it, else the stored one.
 */
export function mergeLayout(base, mine, theirs) {
  if (!isObj(theirs) || !isObj(base)) return mine;
  const out = Object.assign({}, mine);
  for (const k of new Set([...Object.keys(mine), ...Object.keys(theirs)])) {
    if (k === 'drawings' || canonicalJson(mine[k]) !== canonicalJson(base[k])) continue;
    if (Object.prototype.hasOwnProperty.call(theirs, k)) out[k] = theirs[k];
    else delete out[k];
  }
  const byId = (list) => new Map(withDrawingIds(list).filter(isObj).map((d) => [d.id, d]));
  const B = byId(base.drawings);
  const M = byId(mine.drawings);
  const T = byId(theirs.drawings);
  const same = (a, b) => !!a && !!b && canonicalJson(a) === canonicalJson(b);
  const drawings = [];
  for (const [id, t] of T) {
    if (M.has(id)) drawings.push(same(B.get(id), M.get(id)) ? t : M.get(id));
    else if (!B.has(id)) drawings.push(t); // added elsewhere
    // else: deleted here
  }
  for (const [id, m] of M) {
    if (T.has(id)) continue;
    if (!same(B.get(id), m)) drawings.push(m); // added here (or changed here after a delete elsewhere)
    // else: deleted elsewhere
  }
  out.drawings = drawings;
  return out;
}

/**
 * @returns {{ load, save, saveNow, onChange }}
 *   key: `${category}:${symbol}`, e.g. 'linear:SOLUSDT'. All reject / throw on a bad key.
 *   load(key): the saved data (or null); also marks the layout as used now (LRU).
 *   save(key, data, base?): stores a JSON copy of `data` and resolves its timestamp. With `base`
 *     (what this page last read or wrote) only this page's changes are applied (mergeLayout).
 *   saveNow(key, data, base?): the same, written at once from the last read (pagehide); false when
 *     nothing was read yet.
 *   onChange(key, cb): cb(data) when the stored layout of `key` changes (any page, this one too).
 */
export function createLayoutStore(storageKey = LAYOUTS_KEY) {
  const store = createMapStore(storageKey);

  function checkKey(key) {
    if (typeof key !== 'string' || !LAYOUT_KEY_RE.test(key)) throw new StoreError(`bad layout key: ${String(key).slice(0, 40)}`);
  }

  async function load(key) {
    checkKey(key);
    const map = await store.read();
    const entry = Object.prototype.hasOwnProperty.call(map, key) ? map[key] : null;
    const data = entry && isObj(entry) && isObj(entry.data) ? entry.data : null;
    if (data) {
      store.update((m) => {
        if (!isObj(m[key])) return false;
        m[key] = Object.assign({}, m[key], { ts: Date.now() });
      }).catch(() => {});
    }
    return data;
  }

  function writer(key, data, base) {
    checkKey(key);
    if (!isObj(data)) throw new StoreError('layout data must be an object');
    jsonCopy(data, LAYOUT_MAX_CHARS, 'layout'); // fail fast (the merged copy is checked again)
    const ts = Date.now();
    const mutate = (map) => {
      const stored = isObj(map[key]) && isObj(map[key].data) ? map[key].data : null;
      const merged = base && stored ? mergeLayout(base, data, stored) : data;
      map[key] = { ts, data: jsonCopy(merged, LAYOUT_MAX_CHARS, 'layout') };
      evictLayouts(map, key);
    };
    return { ts, mutate };
  }

  async function save(key, data, base = null) {
    const w = writer(key, data, base);
    await store.update(w.mutate);
    return w.ts;
  }

  function saveNow(key, data, base = null) {
    const w = writer(key, data, base);
    return store.updateNow(w.mutate) ? w.ts : false;
  }

  function onChange(key, cb) {
    checkKey(key);
    const ev = globalThis.chrome && chrome.storage && chrome.storage.onChanged;
    if (!ev || typeof ev.addListener !== 'function') return;
    ev.addListener((changes, area) => {
      const c = area === 'local' && changes[storageKey];
      if (!c) return;
      const before = isObj(c.oldValue) && isObj(c.oldValue[key]) ? c.oldValue[key].data : null;
      const after = isObj(c.newValue) && isObj(c.newValue[key]) ? c.newValue[key].data : null;
      if (isObj(after) && canonicalJson(before) !== canonicalJson(after)) cb(after);
    });
  }

  return { load, save, saveNow, onChange };
}

// ── Chart settings (the chart's settings dialog; chrome.storage.sync, shared by every symbol) ──
//
// Colours are '#rrggbb' or null (= the theme's default, so dark and light keep their own defaults).

export const CHART_SETTINGS_KEY = 'tl_chart_settings_v1';
export const TIMEZONES = Object.freeze([
  'UTC', 'local', 'Asia/Kolkata', 'Asia/Singapore', 'Asia/Hong_Kong', 'Asia/Tokyo', 'Asia/Dubai',
  'Europe/London', 'Europe/Berlin', 'America/New_York', 'America/Chicago', 'America/Los_Angeles', 'Australia/Sydney',
]);
export const CROSSHAIR_STYLES = Object.freeze(['dashed', 'dotted', 'solid', 'off']);
export const CHART_SETTINGS_DEFAULTS = Object.freeze({
  upColor: null, // candle bodies
  downColor: null,
  upBorderColor: null,
  downBorderColor: null,
  upWickColor: null,
  downWickColor: null,
  lineColor: null, // line / area chart
  lastPriceLine: true, // dotted last-price line
  // Labels on the scales (the price / time axis menus and the dialog's Scales tab). 1.2.0's single
  // `priceLabels: false` turns the first, second and fourth off (see validChartSettings).
  lastPriceLabel: true, // last price on the price axis
  markPriceLabel: true, // mark price on the price axis
  indicatorLabels: true, // last value of each indicator line on its pane's axis
  seriesNameTag: true, // "SOLUSDT Perpetual" left of the axis on the last-price line
  countdown: true, // time to the bar close under the last-price label
  drawingTimeLabels: true, // a selected drawing's times on the time axis
  legendTitle: true, // status line: symbol · interval
  legendOhlc: true,
  legendChange: true,
  legendVolume: true, // the volume pane's "Volume SMA 9" row
  legendIndicators: true,
  background: null,
  gridVert: true,
  gridHorz: true,
  gridColor: null,
  crosshair: 'dashed',
  timezone: 'UTC',
  baselinePct: 50, // Baseline chart type: the base level, % of the visible price range from its bottom
  favIndicators: Object.freeze([]), // the indicators dialog's favourites (indicator names)
});
export const FAV_INDICATORS_MAX = 50;
const INDICATOR_NAME_RE = /^[A-Z][A-Z0-9_]{0,23}$/;
const COLOR_RE = /^#[0-9a-f]{6}$/;
const COLOR_KEYS = ['upColor', 'downColor', 'upBorderColor', 'downBorderColor', 'upWickColor', 'downWickColor', 'lineColor', 'background', 'gridColor'];
const BOOL_KEYS = ['lastPriceLine', 'lastPriceLabel', 'markPriceLabel', 'indicatorLabels', 'seriesNameTag', 'countdown', 'drawingTimeLabels', 'legendTitle', 'legendOhlc', 'legendChange', 'legendVolume', 'legendIndicators', 'gridVert', 'gridHorz'];

/** Settings with every known key, each valid (an invalid or unknown value falls back to its default). */
export function validChartSettings(v) {
  const s = isObj(v) ? v : {};
  const out = {};
  for (const k of Object.keys(CHART_SETTINGS_DEFAULTS)) out[k] = CHART_SETTINGS_DEFAULTS[k];
  for (const k of COLOR_KEYS) {
    const c = typeof s[k] === 'string' ? s[k].toLowerCase() : null;
    out[k] = c && COLOR_RE.test(c) ? c : null;
  }
  for (const k of BOOL_KEYS) if (typeof s[k] === 'boolean') out[k] = s[k];
  // 1.2.0: one switch for the last-price and mark labels and the symbol tag.
  if (s.priceLabels === false) for (const k of ['lastPriceLabel', 'markPriceLabel', 'seriesNameTag']) if (typeof s[k] !== 'boolean') out[k] = false;
  if (CROSSHAIR_STYLES.includes(s.crosshair)) out.crosshair = s.crosshair;
  if (TIMEZONES.includes(s.timezone)) out.timezone = s.timezone;
  if (typeof s.baselinePct === 'number' && Number.isFinite(s.baselinePct)) out.baselinePct = Math.round(Math.min(100, Math.max(0, s.baselinePct)));
  const favs = [];
  if (Array.isArray(s.favIndicators)) {
    for (const n of s.favIndicators) if (typeof n === 'string' && INDICATOR_NAME_RE.test(n) && !favs.includes(n) && favs.length < FAV_INDICATORS_MAX) favs.push(n);
  }
  out.favIndicators = favs; // always a fresh array
  return out;
}

export async function loadChartSettings() {
  try {
    const got = await chrome.storage.sync.get(CHART_SETTINGS_KEY);
    return validChartSettings(got[CHART_SETTINGS_KEY]);
  } catch {
    return validChartSettings(null);
  }
}

/** Merges `patch` into the stored chart settings (validated) and resolves the result. */
export async function saveChartSettings(patch) {
  const next = validChartSettings(Object.assign({}, await loadChartSettings(), isObj(patch) ? patch : {}));
  await chrome.storage.sync.set({ [CHART_SETTINGS_KEY]: next });
  return next;
}

/** Stores a complete set of chart settings, the write issued at once (for pagehide). */
export function saveChartSettingsNow(settings) {
  const next = validChartSettings(settings);
  chrome.storage.sync.set({ [CHART_SETTINGS_KEY]: next }).catch(() => {});
  return next;
}

export function onChartSettingsChanged(cb) {
  chrome.storage.onChanged.addListener((changes, area) => {
    if (area === 'sync' && changes[CHART_SETTINGS_KEY]) cb(validChartSettings(changes[CHART_SETTINGS_KEY].newValue));
  });
}

// ── Templates (chrome.storage.local, shared by every symbol) ──
//
// { [id]: { name, ts, data } }: at most TEMPLATES_MAX of them, names 1–40 characters, data JSON
// ≤ TEMPLATE_MAX_CHARS. src/kline.js validates `data` again when it applies a template.

export const TEMPLATES_KEY = 'tl_kline_templates_v1';
export const TEMPLATES_MAX = 50;
export const TEMPLATE_NAME_MAX = 40;
const TEMPLATE_MAX_CHARS = 32 * 1024;
const TEMPLATE_ID_RE = /^t[0-9a-z]{4,24}$/;

function cleanName(name) {
  const n = typeof name === 'string' ? name.replace(/\s+/g, ' ').trim() : '';
  if (!n) throw new StoreError('the template needs a name');
  if (n.length > TEMPLATE_NAME_MAX) throw new StoreError(`template names are at most ${TEMPLATE_NAME_MAX} characters`);
  return n;
}

export function createTemplateStore(storageKey = TEMPLATES_KEY) {
  const store = createMapStore(storageKey);

  async function list() {
    const got = await chrome.storage.local.get(storageKey);
    const map = got && isObj(got[storageKey]) ? got[storageKey] : {};
    return Object.entries(map)
      .filter(([id, t]) => TEMPLATE_ID_RE.test(id) && isObj(t) && typeof t.name === 'string' && isObj(t.data))
      .map(([id, t]) => ({ id, name: t.name.slice(0, TEMPLATE_NAME_MAX), ts: Number(t.ts) || 0, data: t.data }))
      .sort((a, b) => a.name.localeCompare(b.name));
  }

  // Saves a new template, or replaces the one with the same name. Resolves its id.
  async function save(name, data) {
    const n = cleanName(name);
    if (!isObj(data)) throw new StoreError('template data must be an object');
    const copy = jsonCopy(data, TEMPLATE_MAX_CHARS, 'template');
    let id = null;
    await store.update((map) => {
      for (const k of Object.keys(map)) if (!TEMPLATE_ID_RE.test(k) || !isObj(map[k])) delete map[k];
      id = Object.keys(map).find((k) => map[k].name === n) || null;
      if (!id) {
        if (Object.keys(map).length >= TEMPLATES_MAX) throw new StoreError(`at most ${TEMPLATES_MAX} templates can be saved`);
        id = 't' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
      }
      map[id] = { name: n, ts: Date.now(), data: copy };
    });
    return id;
  }

  async function rename(id, name) {
    const n = cleanName(name);
    await store.update((map) => {
      if (!isObj(map[id])) throw new StoreError('no such template');
      if (Object.keys(map).some((k) => k !== id && isObj(map[k]) && map[k].name === n)) throw new StoreError(`a template named "${n}" already exists`);
      map[id] = Object.assign({}, map[id], { name: n, ts: Date.now() });
    });
  }

  async function remove(id) {
    await store.update((map) => {
      if (!Object.prototype.hasOwnProperty.call(map, id)) return false;
      delete map[id];
    });
  }

  return { list, save, rename, remove };
}
