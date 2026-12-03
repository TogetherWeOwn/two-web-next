export const utmParameters = [
  "utm_source",
  "utm_medium",
  "utm_campaign",
  "utm_content",
  "utm_term",
];

export const validAffiliateTag = (value: unknown): value is string =>
  typeof value === "string" && /^[A-Za-z0-9_-]{1,100}$/.test(value);

export const validUtmValue = (value: unknown): value is string =>
  typeof value === "string" && /^[A-Za-z0-9._ -]{1,100}$/.test(value);

export const validParamName = (value: unknown): value is string =>
  typeof value === "string" && /^[A-Za-z][A-Za-z0-9_-]{0,31}$/.test(value) && !/^utm_/i.test(value);
