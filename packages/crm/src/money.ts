/** Formats integer units exactly, without converting through floating point. */
export function formatAmount(amount: number, precision: number): string {
  const sign = amount < 0 ? "-" : "";
  const digits = String(Math.abs(amount)).padStart(precision + 1, "0");
  if (precision === 0) {
    return sign + digits;
  }
  return `${sign}${digits.slice(0, -precision)}.${digits.slice(-precision)}`;
}

export function parseAmount(input: string, precision: number, maximum: number): number | undefined {
  const match = /^(\d+)(?:\.(\d+))?$/.exec(input);
  if (!match) {
    return;
  }
  const fraction = match[2] ?? "";
  if (fraction.length > precision) {
    return;
  }
  const amount = Number(`${match[1]}${fraction.padEnd(precision, "0")}`);
  if (Number.isSafeInteger(amount) && amount <= maximum) {
    return amount;
  }
}

export function currencyPrecision(currency: string): number | undefined {
  if (!Intl.supportedValuesOf("currency").includes(currency)) {
    return;
  }
  return new Intl.NumberFormat("en", { style: "currency", currency }).resolvedOptions()
    .maximumFractionDigits;
}

// Match the DashCommerce money contract, including currencies whose Intl defaults differ.
const commerceWholeCurrencies = new Set(
  "BIF CLP DJF GNF ISK JPY KMF KRW MGA PYG RWF UGX VND VUV XAF XOF XPF".split(" "),
);
const commerceMillCurrencies = new Set("BHD IQD JOD KWD LYD OMR TND".split(" "));

export function commerceCurrencyPrecision(currency: string) {
  if (commerceWholeCurrencies.has(currency)) {
    return 0;
  }
  return commerceMillCurrencies.has(currency) ? 3 : 2;
}
