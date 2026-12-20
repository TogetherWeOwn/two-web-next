const currencyFormatters = new Map<string, Intl.NumberFormat>();
const fixedExponentFormatters = new Map<string, Intl.NumberFormat>();

const checkedTimeFormat = new Intl.DateTimeFormat("en", {
  dateStyle: "medium",
  timeStyle: "short",
  timeZone: "UTC",
});

export function cachedCurrencyFormat(currency: string): Intl.NumberFormat {
  let formatter = currencyFormatters.get(currency);
  if (!formatter) {
    formatter = new Intl.NumberFormat("en", {
      style: "currency",
      currency,
      currencyDisplay: "code",
    });
    if (/^[A-Z]{3}$/.test(currency)) currencyFormatters.set(currency, formatter);
  }
  return formatter;
}

export function cachedFixedCurrencyFormat(currency: string, exponent: number): Intl.NumberFormat {
  const key = `${currency}:${exponent}`;
  let formatter = fixedExponentFormatters.get(key);
  if (!formatter) {
    formatter = new Intl.NumberFormat("en", {
      style: "currency",
      currency,
      currencyDisplay: "code",
      minimumFractionDigits: exponent,
      maximumFractionDigits: exponent,
    });
    if (
      /^[A-Z]{3}$/.test(currency) &&
      Number.isInteger(exponent) &&
      exponent >= 0 &&
      exponent <= 4
    ) {
      fixedExponentFormatters.set(key, formatter);
    }
  }
  return formatter;
}

export function formatDealCheckedTime(observedAt: string): string {
  return checkedTimeFormat.format(new Date(observedAt));
}
