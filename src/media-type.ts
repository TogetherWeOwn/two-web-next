// Shared media-type helpers: response selection and request admission must agree
// on what counts as JSON. Media types are case-insensitive (RFC 2045 §5.1) and
// may carry `;` parameters. Accept is a comma-separated list of media ranges;
// a parameter value may itself be a quoted string containing commas, semicolons
// or escaped quotes, so splitting must respect quotes.
export const mediaType = (value: string | null | undefined): string => {
  const input = value ?? "";
  let inQuotes = false;
  let escaped = false;
  for (let i = 0; i < input.length; i++) {
    const ch = input[i];
    if (escaped) {
      escaped = false;
      continue;
    }
    if (ch === "\\" && inQuotes) {
      escaped = true;
      continue;
    }
    if (ch === '"') {
      inQuotes = !inQuotes;
      continue;
    }
    if (ch === ";" && !inQuotes) return input.slice(0, i).trim().toLowerCase();
  }
  return input.trim().toLowerCase();
};

export const isJsonMediaType = (value: string | null | undefined): boolean =>
  mediaType(value) === "application/json";

const splitOutsideQuotes = (input: string, delimiter: "," | ";"): string[] => {
  const out: string[] = [];
  let current = "";
  let inQuotes = false;
  let escaped = false;
  for (const ch of input) {
    if (escaped) {
      current += ch;
      escaped = false;
      continue;
    }
    if (ch === "\\" && inQuotes) {
      current += ch;
      escaped = true;
      continue;
    }
    if (ch === '"') {
      inQuotes = !inQuotes;
      current += ch;
      continue;
    }
    if (ch === delimiter && !inQuotes) {
      out.push(current);
      current = "";
      continue;
    }
    current += ch;
  }
  out.push(current);
  return out;
};

export const splitAcceptRanges = (value: string | null | undefined): string[] =>
  splitOutsideQuotes(value ?? "", ",");

export const splitMediaTypeParts = (range: string): string[] => splitOutsideQuotes(range, ";");

export const acceptsJson = (value: string | null | undefined): boolean =>
  splitAcceptRanges(value).some((range) => mediaType(range) === "application/json");
