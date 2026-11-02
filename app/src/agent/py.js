// Small Python look-alikes, so the JS agent produces the same numbers and the same error text as the
// evaluated Python agent (agent.py). Each one names the Python behaviour it copies.

/** float(x): numbers as is, bools as 1/0, strings parsed like Python; throws Python's messages. */
export function pyFloat(x) {
  if (typeof x === 'boolean') return x ? 1 : 0;
  if (typeof x === 'number') return x;
  if (typeof x === 'string') {
    const s = x.trim().replace(/(\d)_(?=\d)/g, '$1');
    if (/^[+-]?(\d+\.?\d*|\.\d+)(e[+-]?\d+)?$/i.test(s)) return Number(s);
    const m = /^([+-]?)(nan|inf|infinity)$/i.exec(s);
    if (m) return m[2].toLowerCase() === 'nan' ? NaN : (m[1] === '-' ? -Infinity : Infinity);
    throw new PyError('ValueError', `could not convert string to float: ${pyRepr(x)}`);
  }
  throw new PyError('TypeError', `float() argument must be a string or a real number, not '${pyTypeName(x)}'`);
}

/** int(x) for seqs: ints, floats truncated, strings of digits. */
export function pyInt(x) {
  if (typeof x === 'boolean') return x ? 1 : 0;
  if (typeof x === 'number') {
    if (!Number.isFinite(x)) throw new PyError('ValueError', `cannot convert float ${x > 0 ? 'infinity' : x < 0 ? '-infinity' : 'NaN'} to integer`);
    return Math.trunc(x);
  }
  if (typeof x === 'string' && /^\s*[+-]?\d+(_\d+)*\s*$/.test(x)) return Number(x.trim().replace(/_/g, ''));
  if (typeof x === 'string') throw new PyError('ValueError', `invalid literal for int() with base 10: ${pyRepr(x)}`);
  throw new PyError('TypeError', `int() argument must be a string, a bytes-like object or a real number, not '${pyTypeName(x)}'`);
}

export class PyError extends Error {
  constructor(type, message) {
    super(message);
    this.pyType = type;
  }
}

export function pyTypeName(x) {
  if (x === null || x === undefined) return 'NoneType';
  if (Array.isArray(x)) return 'list';
  if (typeof x === 'object') return 'dict';
  if (typeof x === 'boolean') return 'bool';
  if (typeof x === 'number') return Number.isInteger(x) ? 'int' : 'float';
  return 'str';
}

/** Exact decimal digits of |x| (doubles have finite expansions; 100 digits cover every value we format). */
function exactDigits(x) {
  return Math.abs(x).toFixed(100);
}

/** format(x, '.Nf'): round half to even on the exact binary value, like Python (JS toFixed rounds ties up). */
export function pyFixed(x, n) {
  if (Number.isNaN(x)) return 'nan';
  if (!Number.isFinite(x)) return x > 0 ? 'inf' : '-inf';
  const s = exactDigits(x);
  const dot = s.indexOf('.');
  const keep = s.slice(0, dot + 1 + n).replace('.', '');
  const rest = s.slice(dot + 1 + n);
  let digits = keep.split('').map(Number);
  const first = Number(rest[0] || '0');
  const tail = rest.slice(1).replace(/0+$/, '');
  const roundUp = first > 5 || (first === 5 && (tail.length > 0 || digits[digits.length - 1] % 2 === 1));
  if (roundUp) {
    let i = digits.length - 1;
    while (i >= 0) {
      if (digits[i] === 9) { digits[i] = 0; i -= 1; } else { digits[i] += 1; break; }
    }
    if (i < 0) digits = [1, ...digits];
  }
  const intLen = digits.length - n;
  const str = n > 0 ? `${digits.slice(0, intLen).join('')}.${digits.slice(intLen).join('')}` : digits.join('');
  const neg = x < 0 || Object.is(x, -0);
  return neg ? `-${str}` : str;
}

/** repr(float): shortest round-trip digits, with ".0" on whole numbers and Python's exponent thresholds. */
export function pyFloatRepr(x) {
  if (Number.isNaN(x)) return 'nan';
  if (!Number.isFinite(x)) return x > 0 ? 'inf' : '-inf';
  if (x === 0) return Object.is(x, -0) ? '-0.0' : '0.0';
  const exp = Math.floor(Math.log10(Math.abs(x)));
  if (exp < -4 || exp >= 16) {
    const [m, e] = x.toExponential().split('e');
    const en = Number(e);
    return `${m}e${en < 0 ? '-' : '+'}${String(Math.abs(en)).padStart(2, '0')}`;
  }
  const s = String(x);
  if (/e/.test(s)) return Number(x).toFixed(Math.max(0, -exp + 16)).replace(/0+$/, '').replace(/\.$/, '.0');
  return Number.isInteger(x) ? `${s}.0` : s;
}

/** repr(str): single quotes unless the text has a single quote and no double quote. */
function strRepr(s) {
  const q = s.includes("'") && !s.includes('"') ? '"' : "'";
  let out = '';
  for (const ch of s) {
    const c = ch.codePointAt(0);
    if (ch === '\\') out += '\\\\';
    else if (ch === q) out += `\\${q}`;
    else if (ch === '\n') out += '\\n';
    else if (ch === '\r') out += '\\r';
    else if (ch === '\t') out += '\\t';
    else if (c < 0x20 || c === 0x7f) out += `\\x${c.toString(16).padStart(2, '0')}`;
    else out += ch;
  }
  return q + out + q;
}

/**
 * repr(x). Numbers: whole numbers print as ints unless isFloat says the value is a Python float (JSON
 * loses that difference, so callers that know the field type pass it).
 */
export function pyRepr(x, isFloat = false) {
  if (x === null || x === undefined) return 'None';
  if (typeof x === 'boolean') return x ? 'True' : 'False';
  if (typeof x === 'number') return isFloat || !Number.isInteger(x) ? pyFloatRepr(x) : String(x);
  if (typeof x === 'string') return strRepr(x);
  if (Array.isArray(x)) return `[${x.map((v) => pyRepr(v)).join(', ')}]`;
  return `{${Object.entries(x).map(([k, v]) => `${strRepr(k)}: ${pyRepr(v)}`).join(', ')}}`;
}

/** str(x). */
export function pyStr(x, isFloat = false) {
  return typeof x === 'string' ? x : pyRepr(x, isFloat);
}

/** Python's str.splitlines() (its line breaks include \x0b \x0c \x1c-\x1e \x85 and U+2028/2029). */
const LINE_BREAK = 'U+000D U+000A,U+000A,U+000D,U+000B,U+000C,U+001C,U+001D,U+001E,U+0085,U+2028,U+2029'
  .split(',').map((x) => x.split(' ').map((u) => String.fromCharCode(parseInt(u.slice(2), 16))).join(''));
export function splitlines(s) {
  const out = [];
  let cur = '';
  for (let i = 0; i < s.length; i += 1) {
    if (s[i] === '\r' && s[i + 1] === '\n') { out.push(cur); cur = ''; i += 1; continue; }
    if (LINE_BREAK.includes(s[i])) { out.push(cur); cur = ''; continue; }
    cur += s[i];
  }
  if (cur !== '') out.push(cur);
  return out;
}

/** Python's str.strip(): Unicode whitespace, which also includes \x1c-\x1f and \x85 (JS trim doesn't). */
const PY_SPACE = /[\s\x1c-\x1f\x85]/;
export function pyStrip(s) {
  let a = 0;
  let b = s.length;
  while (a < b && PY_SPACE.test(s[a])) a += 1;
  while (b > a && PY_SPACE.test(s[b - 1])) b -= 1;
  return s.slice(a, b);
}

/** numpy round(): half to even. */
export function roundHalfEven(x) {
  const f = Math.floor(x);
  const d = x - f;
  if (d < 0.5) return f;
  if (d > 0.5) return f + 1;
  return f % 2 === 0 ? f : f + 1;
}

/** Python ==, for the value types claims hold (str, bool, None, numbers; True == 1). */
export function pyEq(a, b) {
  const num = (v) => (typeof v === 'boolean' ? (v ? 1 : 0) : v);
  if ((typeof a === 'number' || typeof a === 'boolean') && (typeof b === 'number' || typeof b === 'boolean')) return num(a) === num(b);
  return a === b || (a == null && b == null);
}
