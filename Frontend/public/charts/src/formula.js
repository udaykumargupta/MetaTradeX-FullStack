// Custom formulas of the Pro chart (ES module, used by src/kline.js; pure, no DOM).
//
// A small safe expression language over the chart's bars — parsed and evaluated here, never with
// eval/new Function (MV3's CSP forbids them anyway):
//   variables  open high low close volume            numbers  1, 2.5, .5, 1e3
//   operators  + - * / ^ (right-assoc), unary -, ( )  (× ÷ − are accepted as * / -)
//   functions  sma(x,n) ema(x,n) wma(x,n) rsi(x,n) stdev(x,n) highest(x,n) lowest(x,n) ref(x,n)
//              abs(x) log(x) sqrt(x) min(a,b,…) max(a,b,…)
// n is a constant whole number. A formula evaluates to one value per bar (NaN where undefined).
//
//   const f = compileFormula('ema(close, 50) - ema(close, 200)');   // throws FormulaError
//   const values = f.evaluate(bars);   // bars: [{open, high, low, close, volume}], oldest first

export const MAX_FORMULA_LENGTH = 300;
const MAX_NODES = 200;
const MAX_DEPTH = 40;
const MAX_PERIOD = 1000;

export class FormulaError extends Error {
  constructor(message, pos) {
    super(pos === undefined ? message : `${message} (at character ${pos + 1})`);
    this.name = 'FormulaError';
    this.pos = pos;
  }
}

const VARIABLES = ['open', 'high', 'low', 'close', 'volume'];
// name → [min args, max args, takes a period]
const FUNCTIONS = {
  sma: [2, 2, true],
  ema: [2, 2, true],
  wma: [2, 2, true],
  rsi: [2, 2, true],
  stdev: [2, 2, true],
  highest: [2, 2, true],
  lowest: [2, 2, true],
  ref: [2, 2, true],
  abs: [1, 1, false],
  log: [1, 1, false],
  sqrt: [1, 1, false],
  min: [2, 8, false],
  max: [2, 8, false],
};
export const FORMULA_FUNCTIONS = Object.freeze(Object.keys(FUNCTIONS));
export const FORMULA_VARIABLES = Object.freeze([...VARIABLES]);

// ── Tokens ───────────────────────────────────────────────────────────────────────────────────

function tokenize(src) {
  const out = [];
  let i = 0;
  while (i < src.length) {
    const c = src[i];
    if (/\s/.test(c)) {
      i++;
      continue;
    }
    const num = /^(\d+\.?\d*|\.\d+)([eE][+-]?\d+)?/.exec(src.slice(i));
    if (num) {
      out.push({ t: 'num', v: Number(num[0]), pos: i });
      i += num[0].length;
      continue;
    }
    const id = /^[A-Za-z_][A-Za-z0-9_]*/.exec(src.slice(i));
    if (id) {
      out.push({ t: 'id', v: id[0].toLowerCase(), pos: i });
      i += id[0].length;
      continue;
    }
    const op = { '+': '+', '-': '-', '−': '-', '*': '*', '×': '*', '/': '/', '÷': '/', '^': '^', '(': '(', ')': ')', ',': ',' }[c];
    if (!op) throw new FormulaError(`Unexpected character "${c}"`, i);
    out.push({ t: op, pos: i });
    i++;
  }
  out.push({ t: 'end', pos: src.length });
  return out;
}

// ── Parser (precedence climbing) → AST ──────────────────────────────────────────────────────
//   expr   := term (('+'|'-') term)*
//   term   := unary (('*'|'/') unary)*
//   unary  := '-' unary | power
//   power  := atom ('^' unary)?
//   atom   := number | variable | name '(' args ')' | '(' expr ')'

function parse(src) {
  const toks = tokenize(src);
  let p = 0;
  let nodes = 0;
  const peek = () => toks[p];
  const node = (n, depth) => {
    if (++nodes > MAX_NODES) throw new FormulaError('Formula is too long');
    if (depth > MAX_DEPTH) throw new FormulaError('Formula is nested too deeply');
    return n;
  };
  const expect = (t, what) => {
    const k = peek();
    if (k.t !== t) throw new FormulaError(`Expected ${what}${k.t === 'end' ? ' but the formula ended' : ''}`, k.pos);
    p++;
    return k;
  };

  function expr(d) {
    let left = term(d + 1);
    while (peek().t === '+' || peek().t === '-') {
      const op = toks[p++].t;
      left = node({ k: 'bin', op, a: left, b: term(d + 1) }, d);
    }
    return left;
  }
  function term(d) {
    let left = unary(d + 1);
    while (peek().t === '*' || peek().t === '/') {
      const op = toks[p++].t;
      left = node({ k: 'bin', op, a: left, b: unary(d + 1) }, d);
    }
    return left;
  }
  function unary(d) {
    if (peek().t === '-') {
      p++;
      return node({ k: 'neg', a: unary(d + 1) }, d);
    }
    if (peek().t === '+') {
      p++;
      return unary(d + 1);
    }
    return power(d + 1);
  }
  function power(d) {
    const base = atom(d + 1);
    if (peek().t === '^') {
      p++;
      return node({ k: 'bin', op: '^', a: base, b: unary(d + 1) }, d);
    }
    return base;
  }
  function atom(d) {
    const k = peek();
    if (k.t === 'num') {
      p++;
      return node({ k: 'num', v: k.v }, d);
    }
    if (k.t === '(') {
      p++;
      const e = expr(d + 1);
      expect(')', '")"');
      return e;
    }
    if (k.t === 'id') {
      p++;
      if (peek().t === '(') {
        const fn = FUNCTIONS[k.v];
        if (!fn) throw new FormulaError(`Unknown function "${k.v}"`, k.pos);
        p++;
        const args = [];
        if (peek().t !== ')') {
          args.push(expr(d + 1));
          while (peek().t === ',') {
            p++;
            args.push(expr(d + 1));
          }
        }
        expect(')', `")" to close ${k.v}(`);
        const [min, max, period] = fn;
        if (args.length < min || args.length > max) {
          const want = min === max ? `${min} argument${min > 1 ? 's' : ''}` : `${min} to ${max} arguments`;
          throw new FormulaError(`${k.v}() takes ${want}, got ${args.length}`, k.pos);
        }
        const n = node({ k: 'fn', f: k.v, args }, d);
        if (period) n.n = constPeriod(args[1], k.v, k.pos);
        return n;
      }
      if (!VARIABLES.includes(k.v)) {
        if (FUNCTIONS[k.v]) throw new FormulaError(`${k.v} is a function: write ${k.v}(…)`, k.pos);
        throw new FormulaError(`Unknown name "${k.v}" (use open, high, low, close or volume)`, k.pos);
      }
      return node({ k: 'var', v: k.v }, d);
    }
    if (k.t === 'end') throw new FormulaError(p === 0 ? 'The formula is empty' : 'The formula ends too early', k.pos);
    throw new FormulaError(`Unexpected "${k.t}"`, k.pos);
  }

  const ast = expr(0);
  if (peek().t !== 'end') throw new FormulaError(`Unexpected "${peek().t === 'num' ? peek().v : peek().t === 'id' ? peek().v : peek().t}"`, peek().pos);
  return ast;
}

// A function's period: a constant whole number 1..MAX_PERIOD (ref also allows 0).
function constPeriod(a, fn, pos) {
  let v = NaN;
  if (a.k === 'num') v = a.v;
  else if (a.k === 'neg' && a.a.k === 'num') v = -a.a.v;
  const min = fn === 'ref' ? 0 : 1;
  if (!Number.isInteger(v) || v < min || v > MAX_PERIOD) {
    throw new FormulaError(`The period of ${fn}() must be a whole number from ${min} to ${MAX_PERIOD}`, pos);
  }
  return v;
}

// ── Evaluation (whole series at once) ───────────────────────────────────────────────────────

const fin = (x) => (Number.isFinite(x) ? x : NaN);

function sma(x, n) {
  const out = new Array(x.length).fill(NaN);
  let sum = 0;
  let bad = 0; // NaNs inside the window
  for (let i = 0; i < x.length; i++) {
    if (Number.isNaN(x[i])) bad++;
    else sum += x[i];
    if (i >= n) {
      if (Number.isNaN(x[i - n])) bad--;
      else sum -= x[i - n];
    }
    if (i >= n - 1 && !bad) out[i] = sum / n;
  }
  return out;
}

function ema(x, n) {
  const out = new Array(x.length).fill(NaN);
  const k = 2 / (n + 1);
  let prev = NaN;
  let seed = [];
  for (let i = 0; i < x.length; i++) {
    const v = x[i];
    if (Number.isNaN(v)) {
      prev = NaN;
      seed = [];
      continue;
    }
    if (Number.isNaN(prev)) {
      seed.push(v);
      if (seed.length === n) {
        prev = seed.reduce((a, b) => a + b, 0) / n; // seeded with the SMA of the first n values
        out[i] = prev;
      }
      continue;
    }
    prev = v * k + prev * (1 - k);
    out[i] = prev;
  }
  return out;
}

function wma(x, n) {
  const out = new Array(x.length).fill(NaN);
  const div = (n * (n + 1)) / 2;
  for (let i = n - 1; i < x.length; i++) {
    let s = 0;
    for (let j = 0; j < n; j++) s += x[i - j] * (n - j);
    out[i] = fin(s / div);
  }
  return out;
}

// Wilder's RSI.
function rsi(x, n) {
  const out = new Array(x.length).fill(NaN);
  let gain = 0;
  let loss = 0;
  let count = 0;
  for (let i = 1; i < x.length; i++) {
    const ch = x[i] - x[i - 1];
    if (Number.isNaN(ch)) {
      gain = loss = count = 0;
      continue;
    }
    if (count < n) {
      gain += Math.max(ch, 0);
      loss += Math.max(-ch, 0);
      count++;
      if (count < n) continue;
      gain /= n;
      loss /= n;
    } else {
      gain = (gain * (n - 1) + Math.max(ch, 0)) / n;
      loss = (loss * (n - 1) + Math.max(-ch, 0)) / n;
    }
    out[i] = loss === 0 ? (gain === 0 ? 50 : 100) : 100 - 100 / (1 + gain / loss);
  }
  return out;
}

// Population standard deviation over the last n values.
function stdev(x, n) {
  const m = sma(x, n);
  const out = new Array(x.length).fill(NaN);
  for (let i = n - 1; i < x.length; i++) {
    if (Number.isNaN(m[i])) continue;
    let s = 0;
    for (let j = 0; j < n; j++) s += (x[i - j] - m[i]) ** 2;
    out[i] = Math.sqrt(s / n);
  }
  return out;
}

function rolling(x, n, pick) {
  const out = new Array(x.length).fill(NaN);
  for (let i = n - 1; i < x.length; i++) {
    let v = x[i];
    for (let j = 1; j < n && !Number.isNaN(v); j++) v = Number.isNaN(x[i - j]) ? NaN : pick(v, x[i - j]);
    out[i] = v;
  }
  return out;
}

function ref(x, n) {
  return x.map((_, i) => (i - n >= 0 ? x[i - n] : NaN));
}

function evalNode(n, ctx) {
  const len = ctx.len;
  switch (n.k) {
    case 'num':
      return new Array(len).fill(n.v);
    case 'var':
      return ctx.vars[n.v];
    case 'neg':
      return evalNode(n.a, ctx).map((v) => -v);
    case 'bin': {
      const a = evalNode(n.a, ctx);
      const b = evalNode(n.b, ctx);
      const f = { '+': (x, y) => x + y, '-': (x, y) => x - y, '*': (x, y) => x * y, '/': (x, y) => x / y, '^': (x, y) => x ** y }[n.op];
      return a.map((x, i) => fin(f(x, b[i])));
    }
    case 'fn': {
      const a = evalNode(n.args[0], ctx);
      switch (n.f) {
        case 'sma': return sma(a, n.n);
        case 'ema': return ema(a, n.n);
        case 'wma': return wma(a, n.n);
        case 'rsi': return rsi(a, n.n);
        case 'stdev': return stdev(a, n.n);
        case 'highest': return rolling(a, n.n, Math.max);
        case 'lowest': return rolling(a, n.n, Math.min);
        case 'ref': return ref(a, n.n);
        case 'abs': return a.map(Math.abs);
        case 'log': return a.map((v) => fin(Math.log(v)));
        case 'sqrt': return a.map((v) => fin(Math.sqrt(v)));
        case 'min':
        case 'max': {
          const all = n.args.map((x) => evalNode(x, ctx));
          const pick = n.f === 'min' ? Math.min : Math.max;
          return a.map((_, i) => fin(pick(...all.map((s) => s[i]))));
        }
        default:
          throw new FormulaError(`Unknown function "${n.f}"`);
      }
    }
    default:
      throw new FormulaError('Bad formula');
  }
}

/**
 * Parses `src` (throws FormulaError with a readable message) and returns
 * { source, evaluate(bars) → number[] } — one value per bar, NaN where undefined.
 */
export function compileFormula(src) {
  if (typeof src !== 'string') throw new FormulaError('The formula must be text');
  const source = src.trim();
  if (!source) throw new FormulaError('The formula is empty');
  if (source.length > MAX_FORMULA_LENGTH) throw new FormulaError(`The formula is longer than ${MAX_FORMULA_LENGTH} characters`);
  const ast = parse(source);
  return {
    source,
    evaluate(bars) {
      const len = bars.length;
      const vars = {};
      for (const v of VARIABLES) vars[v] = bars.map((b) => fin(Number(b[v])));
      return evalNode(ast, { len, vars });
    },
  };
}

/** null when `src` is a valid formula, else the error message. */
export function formulaError(src) {
  try {
    compileFormula(src);
    return null;
  } catch (e) {
    return e instanceof FormulaError ? e.message : String((e && e.message) || e);
  }
}
