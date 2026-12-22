// Shared settings contract. Loaded as a classic script by the content script, the chart pages
// and popup.html, so everything hangs off globalThis.TL.
(function () {
  const TL = (globalThis.TL = globalThis.TL || {});

  TL.STORAGE_KEY = 'tl_settings';
  TL.INSTRUMENTS_KEY = 'tl_instruments_v1';
  TL.INSTRUMENTS_TTL_MS = 6 * 60 * 60 * 1000;
  TL.LOG_PREFIX = '[TradeEyeShot]';
  // Pro mode (chrome.storage.local): per-symbol chart layouts — drawings, indicators, scale mode
  // ({ 'linear:SOLUSDT': { ts, data } }, see src/store.js).
  TL.LAYOUTS_KEY = 'tl_kline_layouts_v1';
  // Written by version 1.1 (its chart-library chart); unusable since 1.2, removed by pro.html.
  TL.OBSOLETE_LOCAL_KEYS = Object.freeze(['tl_tv_layouts_v1', 'tl_tv_settings_v1']);

  // Pro mode: the intervals of the Pro chart's interval bar ('1S' = 1 s bars, perpetual last price only).
  // Codes are widget-style resolutions.
  TL.TV_INTERVALS = Object.freeze([
    { code: '1S', label: '1s' },
    { code: '1', label: '1m' },
    { code: '3', label: '3m' },
    { code: '5', label: '5m' },
    { code: '15', label: '15m' },
    { code: '30', label: '30m' },
    { code: '60', label: '1h' },
    { code: '120', label: '2h' },
    { code: '240', label: '4h' },
    { code: '360', label: '6h' },
    { code: '720', label: '12h' },
    { code: '1D', label: '1d' },
    { code: '1W', label: '1w' },
    { code: '1M', label: '1M' },
  ]);

  // Pro mode: chart styles of the toolbar's chart-type menu, in the widget's numbering (the codes
  // version 1.1 stored). Only pro.html draws them.
  TL.TV_CHART_TYPES = Object.freeze([
    { code: 1, label: 'Candles' },
    { code: 9, label: 'Hollow candles' },
    { code: 0, label: 'Bars' },
    { code: 2, label: 'Line' },
    { code: 3, label: 'Area' },
    { code: 10, label: 'Baseline' },
    { code: 8, label: 'Heikin Ashi' },
  ]);

  // Pro mode's chart views (ids kept from earlier versions): 'standard' = the Pro chart (shown as "TradeView"),
  // 'advanced' = the simple chart of std.html (shown as "Standard"), 'depth' = the depth chart.
  TL.CHART_VIEWS = Object.freeze(['standard', 'advanced', 'depth']);

  TL.DEFAULTS = Object.freeze({
    enabled: true,
    theme: 'dark', // 'dark' | 'light'
    showMark: true, // the Pro chart: overlay the mark price on perpetuals
    tvInterval: '30', // pro mode: one of TL.TV_INTERVALS[].code
    tvPinned: Object.freeze(['1S', '1', '5', '15', '30', '60', '240', '1D', '1W', '1M']), // pro toolbar row
    tvChartType: 1, // pro mode: one of TL.TV_CHART_TYPES[].code
    priceSource: 'last', // pro mode main series: 'last' traded price | 'mark' price (perpetuals)
    proTheme: true, // restyle the whole trading site's page in the Pro theme's colours and font (src/look.js)
    chartView: 'standard', // pro mode Chart tab: 'standard' (the Pro chart) | 'advanced' (the simple chart) | 'depth' (depth chart)
    stdChartType: 'candle', // the simple chart (std.html): 'candle' | 'area'
    stdPriceSource: 'last', // the simple chart's series: 'last' traded price | 'mark' price (perpetuals)
    bookSideBySide: false, // Pro theme: the order book's side-by-side view (bids left, asks right; src/look-book.js)
  });

  function isTvInterval(code) {
    return TL.TV_INTERVALS.some((i) => i.code === code);
  }

  // Unique known TV_INTERVALS codes in the stored order; null when nothing usable is left.
  function validPinned(v) {
    if (!Array.isArray(v)) return null;
    const out = [];
    for (const code of v) if (isTvInterval(code) && !out.includes(code)) out.push(code);
    return out.length ? out : null;
  }

  // Only known keys survive, so settings stored by an older version (e.g. a per-site map) are dropped.
  TL.mergeSettings = function (stored) {
    const s = stored && typeof stored === 'object' ? stored : {};
    const merged = {};
    for (const k of Object.keys(TL.DEFAULTS)) merged[k] = k in s ? s[k] : TL.DEFAULTS[k];
    if (typeof merged.enabled !== 'boolean') merged.enabled = TL.DEFAULTS.enabled;
    if (typeof merged.showMark !== 'boolean') merged.showMark = TL.DEFAULTS.showMark;
    if (typeof merged.proTheme !== 'boolean') merged.proTheme = TL.DEFAULTS.proTheme;
    if (!TL.CHART_VIEWS.includes(merged.chartView)) merged.chartView = TL.DEFAULTS.chartView;
    if (typeof merged.bookSideBySide !== 'boolean') merged.bookSideBySide = TL.DEFAULTS.bookSideBySide;
    if (merged.theme !== 'dark' && merged.theme !== 'light') merged.theme = TL.DEFAULTS.theme;
    if (!isTvInterval(merged.tvInterval)) merged.tvInterval = TL.DEFAULTS.tvInterval;
    merged.tvPinned = validPinned(merged.tvPinned) || [...TL.DEFAULTS.tvPinned]; // always a fresh, mutable array
    if (!TL.TV_CHART_TYPES.some((t) => t.code === merged.tvChartType)) merged.tvChartType = TL.DEFAULTS.tvChartType;
    if (merged.priceSource !== 'last' && merged.priceSource !== 'mark') merged.priceSource = TL.DEFAULTS.priceSource;
    if (merged.stdChartType !== 'candle' && merged.stdChartType !== 'area') merged.stdChartType = TL.DEFAULTS.stdChartType;
    if (merged.stdPriceSource !== 'last' && merged.stdPriceSource !== 'mark') merged.stdPriceSource = TL.DEFAULTS.stdPriceSource;
    return merged;
  };

  function sameValue(a, b) {
    if (Array.isArray(a) || Array.isArray(b)) {
      return Array.isArray(a) && Array.isArray(b) && a.length === b.length && a.every((x, i) => x === b[i]);
    }
    return a === b;
  }

  // The subset of `patch` (restricted to `allowedKeys`, default: every settings key) whose values are
  // already valid. Unlike mergeSettings, an invalid value is dropped instead of being reset to its
  // default, so a bad request can never change a setting.
  TL.sanitizePatch = function (patch, allowedKeys) {
    const out = {};
    if (!patch || typeof patch !== 'object' || Array.isArray(patch)) return out;
    for (const k of allowedKeys || Object.keys(TL.DEFAULTS)) {
      if (!Object.prototype.hasOwnProperty.call(patch, k)) continue;
      const checked = TL.mergeSettings({ [k]: patch[k] })[k];
      if (sameValue(checked, patch[k])) out[k] = checked;
    }
    return out;
  };

  TL.loadSettings = async function () {
    try {
      const got = await chrome.storage.sync.get(TL.STORAGE_KEY);
      return TL.mergeSettings(got[TL.STORAGE_KEY]);
    } catch (e) {
      console.warn(TL.LOG_PREFIX, 'loadSettings failed, using defaults', e);
      return TL.mergeSettings(null);
    }
  };

  // Shallow-merges `patch` into the stored settings.
  TL.saveSettings = async function (patch) {
    const current = await TL.loadSettings();
    const next = TL.mergeSettings(Object.assign({}, current, patch || {}));
    await chrome.storage.sync.set({ [TL.STORAGE_KEY]: next });
    return next;
  };

  // Calls cb(settings) whenever the stored settings change.
  TL.onSettingsChanged = function (cb) {
    chrome.storage.onChanged.addListener((changes, area) => {
      if (area === 'sync' && changes[TL.STORAGE_KEY]) cb(TL.mergeSettings(changes[TL.STORAGE_KEY].newValue));
    });
  };
})();
