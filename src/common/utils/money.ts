export function normalizeAmount(amount: string): string {
  const s = amount.trim();
  if (!/^-?\d+(?:\.\d+)?$/.test(s)) return s;
  const neg = s.startsWith('-');
  const abs = neg ? s.slice(1) : s;
  const [intRaw = '0', fracRaw = ''] = abs.split('.');
  const intPart = intRaw.replace(/^0+(?=\d)/, '') || '0';
  const fracPart = fracRaw.replace(/0+$/, '');
  return `${neg ? '-' : ''}${intPart}${fracPart ? `.${fracPart}` : ''}`;
}

export function amountsEqual(a: string, b: string): boolean {
  return normalizeAmount(a) === normalizeAmount(b);
}

type DecimalParts = { negative: boolean; integer: bigint; fraction: string };

function parseDecimalParts(value: string): DecimalParts | null {
  const match = /^(-?)(\d+)(?:\.(\d+))?$/.exec(value.trim());
  if (!match) return null;
  return {
    negative: match[1] === '-',
    integer: BigInt(match[2] ?? '0'),
    fraction: match[3] ?? '',
  };
}

/** True when `amount` is at least `minimum`, without floating-point rounding. */
export function amountAtLeast(amount: string, minimum: string): boolean {
  const paid = parseDecimalParts(amount);
  const due = parseDecimalParts(minimum);
  if (!paid || !due) return false;

  const scale = Math.max(paid.fraction.length, due.fraction.length);
  const factor = 10n ** BigInt(scale);
  const scaled = (parts: DecimalParts): bigint => {
    const fraction = (parts.fraction + '0'.repeat(scale)).slice(0, scale);
    const value = parts.integer * factor + BigInt(fraction.length > 0 ? fraction : '0');
    return parts.negative ? -value : value;
  };

  return scaled(paid) >= scaled(due);
}
