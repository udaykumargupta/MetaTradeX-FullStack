// Stands in for the browser-extension storage API the chart pages were written for (they come from the
// TradeEyeShot extension, see scripts/sync-charts.sh). chrome.storage.sync / .local keep their values in this
// site's localStorage, one entry per key; chrome.storage.onChanged reports changes made in this page and, through
// the 'storage' event, in the other chart pages open at the same time (the views share their interval and
// settings that way). Loaded before every other script of a chart page.
//
// With ?net=testnet in the page URL the page reads the exchange's test network instead: its REST and stream
// hosts are swapped below (the trade screen's testnet account trades there, at testnet prices), and the
// per-symbol storage (drawings, instruments) is kept apart from the live charts'.
const MTX_TESTNET = new URLSearchParams(location.search).get('net') === 'testnet';

(function () {
  'use strict';
  if (!MTX_TESTNET) return;
  const HOSTS = [
    [/^https:\/\/api\.(bybit|bytick)\.com(?=\/|$)/, 'https://api-testnet.bybit.com'],
    [/^wss:\/\/stream\.(bybit|bytick)\.com(?=\/|$)/, 'wss://stream-testnet.bybit.com'],
  ];
  const toTestnet = (url) => {
    let u = String(url);
    for (const [from, to] of HOSTS) u = u.replace(from, to);
    return u;
  };
  const realFetch = window.fetch.bind(window);
  window.fetch = (input, init) =>
    realFetch(typeof input === 'string' || input instanceof URL ? toTestnet(input) : new Request(toTestnet(input.url), input), init);
  const RealWebSocket = window.WebSocket;
  class TestnetWebSocket extends RealWebSocket {
    constructor(url, protocols) {
      super(toTestnet(url), protocols);
    }
  }
  window.WebSocket = TestnetWebSocket;
})();

(function () {
  'use strict';
  if (globalThis.chrome && globalThis.chrome.storage && globalThis.chrome.storage.sync) return; // a real extension

  const PREFIX = { sync: 'mtx-charts:sync:', local: MTX_TESTNET ? 'mtx-charts:testnet:local:' : 'mtx-charts:local:' };
  const listeners = new Set();

  const parse = (raw) => {
    if (raw === null || raw === undefined) return undefined;
    try {
      return JSON.parse(raw);
    } catch (_) {
      return undefined;
    }
  };

  function notify(area, changes) {
    if (!Object.keys(changes).length) return;
    for (const cb of listeners) {
      try {
        cb(changes, area);
      } catch (e) {
        console.warn('[charts] storage listener failed', e);
      }
    }
  }

  function area(name) {
    const prefix = PREFIX[name];
    const read = (key) => parse(localStorage.getItem(prefix + key));
    const allKeys = () => {
      const out = [];
      for (let i = 0; i < localStorage.length; i++) {
        const k = localStorage.key(i);
        if (k && k.startsWith(prefix)) out.push(k.slice(prefix.length));
      }
      return out;
    };
    return {
      // get(null | 'key' | ['a', 'b'] | { key: default }) → Promise<{ key: value }>
      async get(keys) {
        const out = {};
        if (keys === null || keys === undefined) {
          for (const k of allKeys()) {
            const v = read(k);
            if (v !== undefined) out[k] = v;
          }
        } else if (typeof keys === 'string' || Array.isArray(keys)) {
          for (const k of [].concat(keys)) {
            const v = read(k);
            if (v !== undefined) out[k] = v;
          }
        } else if (typeof keys === 'object') {
          for (const [k, d] of Object.entries(keys)) {
            const v = read(k);
            out[k] = v === undefined ? d : v;
          }
        }
        return out;
      },
      async set(items) {
        const changes = {};
        for (const [k, v] of Object.entries(items || {})) {
          const before = localStorage.getItem(prefix + k);
          const after = JSON.stringify(v);
          if (before === after) continue; // unchanged values report no change, as the extension API does
          localStorage.setItem(prefix + k, after); // may throw QuotaExceededError: the caller's catch reports it
          changes[k] = { oldValue: parse(before), newValue: parse(after) };
        }
        notify(name, changes);
      },
      async remove(keys) {
        const changes = {};
        for (const k of [].concat(keys || [])) {
          const before = localStorage.getItem(prefix + k);
          if (before === null) continue;
          localStorage.removeItem(prefix + k);
          changes[k] = { oldValue: parse(before) };
        }
        notify(name, changes);
      },
      async clear() {
        await this.remove(allKeys());
      },
    };
  }

  // changes made by another page of this site (another chart view, another tab)
  window.addEventListener('storage', (e) => {
    if (!e.key) return;
    for (const [name, prefix] of Object.entries(PREFIX)) {
      if (!e.key.startsWith(prefix)) continue;
      const k = e.key.slice(prefix.length);
      const change = { oldValue: parse(e.oldValue) };
      if (e.newValue !== null) change.newValue = parse(e.newValue);
      notify(name, { [k]: change });
    }
  });

  globalThis.chrome = Object.assign(globalThis.chrome || {}, {
    storage: {
      sync: area('sync'),
      local: area('local'),
      onChanged: {
        addListener: (cb) => listeners.add(cb),
        removeListener: (cb) => listeners.delete(cb),
        hasListener: (cb) => listeners.has(cb),
      },
    },
    runtime: Object.assign({}, (globalThis.chrome && globalThis.chrome.runtime) || {}, {
      getURL: (path) => new URL(String(path || ''), new URL('../', document.currentScript ? document.currentScript.src : location.href)).href,
    }),
  });
})();
