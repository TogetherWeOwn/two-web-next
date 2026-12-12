export const OAUTH_CODE_STATE_MAX_LENGTH = 2048;

export function isOversizedOAuthValue(value: unknown): boolean {
  return typeof value === "string" && value.length > OAUTH_CODE_STATE_MAX_LENGTH;
}

export function hasOversizedOAuthParams(code: unknown, state: unknown): boolean {
  return isOversizedOAuthValue(code) || isOversizedOAuthValue(state);
}
