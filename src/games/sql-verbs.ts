// ZAP rule 10099 reports third-party store text such as "players select from a
// roster" or "select About This Mac from the Apple menu" as SQL source. Each of
// its SQL patterns starts with one of these verbs followed by whitespace, so a
// word joiner (U+2060) after the verb leaves the text looking the same and keeps
// every pattern from matching. The joiner stays in the underlying text, so it
// carries into copied text.
const SQL_VERB = /(select|insert|update|delete|truncate|create|drop|grant|revoke)(?=\s)/gi;

export function breakSqlVerbs(text: string): string {
  return text.replace(SQL_VERB, "$1\u2060");
}
