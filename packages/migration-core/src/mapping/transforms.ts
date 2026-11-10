// Allowlisted row transforms for the mapping compiler. No eval, no user
// regex, no network. Every function is total: bad input becomes a typed
// error code, never a throw.

export const FORMULA_PREFIXES = ['=', '+', '-', '@', '\t', '\r'] as const;

export function isFormulaLike(value: string): boolean {
  return value.length > 0 && (FORMULA_PREFIXES as readonly string[]).includes(value[0] ?? '');
}

export type TransformErrorCode = 'INVALID_DECIMAL' | 'INVALID_DATE' | 'INVALID_CURRENCY' | 'SCHEMA_VIOLATION';

export type TransformResult =
  | { ok: true; value: string | number | boolean }
  | { ok: false; code: TransformErrorCode };

const ISO_DATE = /^(\d{4})-(\d{2})-(\d{2})$/;
const DECIMAL = /^-?[0-9]+(\.[0-9]+)?$/;

function isLeapYear(year: number): boolean {
  return (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0;
}

const DAYS_IN_MONTH = [31, 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31] as const;

export function parseIsoDate(raw: string): TransformResult {
  const match = ISO_DATE.exec(raw);
  if (!match) return { ok: false, code: 'INVALID_DATE' };
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  if (month < 1 || month > 12) return { ok: false, code: 'INVALID_DATE' };
  const maxDay = month === 2 && isLeapYear(year) ? 29 : DAYS_IN_MONTH[month - 1]!;
  if (day < 1 || day > maxDay) return { ok: false, code: 'INVALID_DATE' };
  return { ok: true, value: raw };
}

// ISO-4217 active codes with their minor unit digits. Codes not listed here
// are not valid currencies for imports.
const CURRENCY_MINOR_DIGITS: Readonly<Record<string, number>> = {
  AED: 2, AFN: 2, ALL: 2, AMD: 2, ANG: 2, AOA: 2, ARS: 2, AUD: 2, AWG: 2,
  AZN: 2, BAM: 2, BBD: 2, BDT: 2, BGN: 2, BHD: 3, BIF: 0, BMD: 2, BND: 2,
  BOB: 2, BOV: 2, BRL: 2, BSD: 2, BTN: 2, BWP: 2, BYN: 2, BZD: 2,
  CAD: 2, CDF: 2, CHE: 2, CHF: 2, CHW: 2, CLF: 4, CLP: 0, CNY: 2, COP: 2,
  COU: 2, CRC: 2, CUC: 2, CUP: 2, CVE: 2, CZK: 2,
  DJF: 0, DKK: 2, DOP: 2, DZD: 2,
  EGP: 2, ERN: 2, ETB: 2, EUR: 2,
  FJD: 2, FKP: 2,
  GBP: 2, GEL: 2, GHS: 2, GIP: 2, GMD: 2, GNF: 0, GTQ: 2, GYD: 2,
  HKD: 2, HNL: 2, HTG: 2, HUF: 2,
  IDR: 2, ILS: 2, INR: 2, IQD: 3, IRR: 2, ISK: 0,
  JMD: 2, JOD: 3, JPY: 0,
  KES: 2, KGS: 2, KHR: 2, KMF: 0, KPW: 2, KRW: 0, KWD: 3, KYD: 2, KZT: 2,
  LAK: 2, LBP: 2, LKR: 2, LRD: 2, LSL: 2, LYD: 3,
  MAD: 2, MDL: 2, MGA: 2, MKD: 2, MMK: 2, MNT: 2, MOP: 2, MRU: 2, MUR: 2,
  MVR: 2, MWK: 2, MXN: 2, MXV: 2, MYR: 2, MZN: 2,
  NAD: 2, NGN: 2, NIO: 2, NOK: 2, NPR: 2, NZD: 2,
  OMR: 3,
  PAB: 2, PEN: 2, PGK: 2, PHP: 2, PKR: 2, PLN: 2, PYG: 0,
  QAR: 2,
  RON: 2, RSD: 2, RUB: 2, RWF: 0,
  SAR: 2, SBD: 2, SCR: 2, SDG: 2, SEK: 2, SGD: 2, SHP: 2, SLE: 2, SOS: 2,
  SRD: 2, SSP: 2, STN: 2, SVC: 2, SYP: 2, SZL: 2,
  THB: 2, TJS: 2, TMT: 2, TND: 3, TOP: 2, TRY: 2, TTD: 2, TWD: 2, TZS: 2,
  UAH: 2, UGX: 0, USD: 2, USN: 2, UYI: 2, UYU: 2, UYW: 4, UZS: 2,
  VED: 2, VES: 2, VND: 0, VUV: 0,
  WST: 2,
  XAF: 0, XCD: 2, XOF: 0, XPF: 0,
  YER: 2,
  ZAR: 2, ZMW: 2, ZWG: 2,
};

export function currencyMinorDigits(code: string): number | null {
  return CURRENCY_MINOR_DIGITS[code] ?? null;
}

export function parseDecimalMinorUnits(raw: string, currency: string): TransformResult {
  const code = currency.trim().toUpperCase();
  const digits = currencyMinorDigits(code);
  if (digits === null) return { ok: false, code: 'INVALID_CURRENCY' };
  if (!DECIMAL.test(raw)) return { ok: false, code: 'INVALID_DECIMAL' };
  const negative = raw.startsWith('-');
  const body = negative ? raw.slice(1) : raw;
  const dot = body.indexOf('.');
  const intPart = dot === -1 ? body : body.slice(0, dot);
  const fracPart = dot === -1 ? '' : body.slice(dot + 1);
  if (fracPart.length > digits) return { ok: false, code: 'INVALID_DECIMAL' };
  const scale = 10 ** digits;
  const intValue = Number(intPart);
  const fracValue = fracPart === '' ? 0 : Number(fracPart.padEnd(digits, '0'));
  const minor = intValue * scale + fracValue;
  if (!Number.isSafeInteger(minor)) return { ok: false, code: 'INVALID_DECIMAL' };
  return { ok: true, value: negative ? -minor : minor };
}

export function mapEnumValue(
  raw: string,
  values: Record<string, string>,
  fallback: string | undefined,
): TransformResult {
  const mapped = values[raw];
  if (mapped !== undefined) return { ok: true, value: mapped };
  if (fallback !== undefined) return { ok: true, value: fallback };
  return { ok: false, code: 'SCHEMA_VIOLATION' };
}
