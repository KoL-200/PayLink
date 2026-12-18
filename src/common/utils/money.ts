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
