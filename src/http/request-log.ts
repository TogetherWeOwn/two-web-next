import type { ReleaseFields } from "../release-tag";

export type HttpResult = ReleaseFields & {
  request_id: string;
  route: string;
  status: number;
  duration_ms: number;
  error_class: string | null;
};

const BASE32 = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";
const RAY_ID = /^[a-fA-F0-9]{16}(?:-[A-Z]{3})?$/;
const ULID = /^[0-7][0-9A-HJKMNP-TV-Z]{25}$/;

export function safeRequestId(value: unknown): string | undefined {
  return typeof value === "string" && (RAY_ID.test(value) || ULID.test(value)) ? value : undefined;
}

export function newRequestId(): string {
  let value = BigInt(Date.now());
  for (const byte of crypto.getRandomValues(new Uint8Array(10)))
    value = (value << 8n) | BigInt(byte);
  let id = "";
  for (let i = 0; i < 26; i++) {
    id = BASE32[Number(value & 31n)] + id;
    value >>= 5n;
  }
  return id;
}

export function selectRequestId(cfRay: unknown): string {
  return safeRequestId(cfRay) ?? newRequestId();
}

export function durationSince(started: number): number {
  return Math.max(0, Math.round((performance.now() - started) * 100) / 100);
}

export function logHttpRequest(request: Request, result: HttpResult, details: object): void {
  const colo = (request.cf as { colo?: unknown } | undefined)?.colo;
  console.log(
    JSON.stringify({
      event: "http.request",
      ...result,
      method: request.method,
      colo: typeof colo === "string" && /^[A-Z]{3}$/.test(colo) ? colo : null,
      ...details,
    }),
  );
}
