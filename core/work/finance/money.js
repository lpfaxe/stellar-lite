/**
 * 严格整数分金额解析与多币种安全工具（零浮点运算、禁止隐式舍入与跨币种混加）
 */

export const CURRENCY_EXPONENTS = Object.freeze({
  CNY: 2,
  USD: 2,
  EUR: 2,
  HKD: 2,
  GBP: 2,
  SGD: 2,
  AUD: 2,
  CAD: 2,
  CHF: 2,
  TWD: 2,
  JPY: 0,
  KRW: 0,
});

const MAX_SAFE_BIGINT = BigInt(Number.MAX_SAFE_INTEGER);
const MIN_SAFE_BIGINT = BigInt(Number.MIN_SAFE_INTEGER);
const STRICT_DECIMAL_RE = /^([+-])?(\d+|\d{1,3}(?:,\d{3})+)(?:\.(\d+))?$/;

export class MoneyError extends Error {
  constructor(message, code = 'money_error') {
    super(message);
    this.name = 'MoneyError';
    this.code = code;
  }
}

export function normalizeCurrency(raw) {
  const code = String(raw || '').trim().toUpperCase();
  if (!code || !Object.prototype.hasOwnProperty.call(CURRENCY_EXPONENTS, code)) {
    throw new MoneyError(`currency_invalid: ${code || '(empty)'}`, 'currency_invalid');
  }
  return code;
}

export function currencyExponent(currency) {
  const code = normalizeCurrency(currency);
  return CURRENCY_EXPONENTS[code];
}

/**
 * 严格把十进制金额字符串（或已校验的整数分）解析为安全整数分。
 * 拒绝科学计数法、货币符号、中文单位、超精度小数、隐式舍入与整数溢出。
 */
export function parseMinorUnitsStrict(raw, { currency = 'CNY', allowNegative = false } = {}) {
  const code = normalizeCurrency(currency);
  const exp = CURRENCY_EXPONENTS[code];

  if (raw === null || raw === undefined) {
    throw new MoneyError('amount_empty', 'amount_empty');
  }
  if (typeof raw === 'number') {
    throw new MoneyError('amount_float_forbidden: 请传入十进制字符串或显式整数 minor 字段', 'amount_format_invalid');
  }
  const str = String(raw).trim();
  if (!str) {
    throw new MoneyError('amount_empty', 'amount_empty');
  }

  const m = STRICT_DECIMAL_RE.exec(str);
  if (!m) {
    throw new MoneyError(`amount_format_invalid: ${str.slice(0, 32)}`, 'amount_format_invalid');
  }

  const sign = m[1] === '-' ? -1n : 1n;
  if (sign < 0n && !allowNegative) {
    throw new MoneyError('amount_negative_not_allowed', 'amount_negative_not_allowed');
  }

  const intDigits = m[2].replace(/,/g, '');
  const fracDigits = m[3] || '';
  if (fracDigits.length > exp) {
    throw new MoneyError(`amount_precision_exceeded: ${code} 最多允许 ${exp} 位小数`, 'amount_precision_exceeded');
  }

  const scale = 10n ** BigInt(exp);
  const paddedFrac = exp > 0 ? fracDigits.padEnd(exp, '0') : '';
  const minorBig = sign * (BigInt(intDigits) * scale + (paddedFrac ? BigInt(paddedFrac) : 0n));

  if (minorBig > MAX_SAFE_BIGINT || minorBig < MIN_SAFE_BIGINT) {
    throw new MoneyError('amount_overflow', 'amount_overflow');
  }
  return Number(minorBig);
}

export function parseIntegerMinorStrict(raw, { currency = 'CNY', allowNegative = false } = {}) {
  normalizeCurrency(currency);
  if (typeof raw === 'number') {
    if (!Number.isSafeInteger(raw)) {
      throw new MoneyError('amount_integer_invalid', 'amount_format_invalid');
    }
    if (raw < 0 && !allowNegative) {
      throw new MoneyError('amount_negative_not_allowed', 'amount_negative_not_allowed');
    }
    return raw;
  }
  const str = String(raw ?? '').trim();
  if (!/^[+-]?\d+$/.test(str)) {
    throw new MoneyError('amount_integer_invalid', 'amount_format_invalid');
  }
  const big = BigInt(str);
  if (big < 0n && !allowNegative) {
    throw new MoneyError('amount_negative_not_allowed', 'amount_negative_not_allowed');
  }
  if (big > MAX_SAFE_BIGINT || big < MIN_SAFE_BIGINT) {
    throw new MoneyError('amount_overflow', 'amount_overflow');
  }
  return Number(big);
}

export function assertSameCurrency(a, b) {
  const ca = normalizeCurrency(a);
  const cb = normalizeCurrency(b);
  if (ca !== cb) {
    throw new MoneyError(`currency_mismatch: ${ca} !== ${cb}`, 'currency_mismatch');
  }
  return ca;
}

export function safeAddMinor(a, b) {
  if (!Number.isSafeInteger(a) || !Number.isSafeInteger(b)) {
    throw new MoneyError('amount_integer_invalid', 'amount_format_invalid');
  }
  const sum = BigInt(a) + BigInt(b);
  if (sum > MAX_SAFE_BIGINT || sum < MIN_SAFE_BIGINT) {
    throw new MoneyError('amount_overflow', 'amount_overflow');
  }
  return Number(sum);
}

export function formatMinorUnits(minor, currency = 'CNY') {
  const code = normalizeCurrency(currency);
  const exp = CURRENCY_EXPONENTS[code];
  if (!Number.isSafeInteger(minor)) {
    throw new MoneyError('amount_integer_invalid', 'amount_format_invalid');
  }
  const neg = minor < 0;
  const absBig = neg ? -BigInt(minor) : BigInt(minor);
  if (exp === 0) {
    return `${neg ? '-' : ''}${absBig.toString()} ${code}`;
  }
  const scale = 10n ** BigInt(exp);
  const whole = absBig / scale;
  const frac = (absBig % scale).toString().padStart(exp, '0');
  return `${neg ? '-' : ''}${whole.toString()}.${frac} ${code}`;
}
