const SQL_VERB = /(select|insert|update|delete|truncate|create|drop|grant|revoke)(?=\s)/gi;

export function breakSqlVerbs(text: string): string {
  return text.replace(SQL_VERB, "$1\u2060");
}
