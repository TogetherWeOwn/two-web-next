export const LOOPBACK_HOSTNAMES = Object.freeze(["localhost", "127.0.0.1", "[::1]"]);

export function isLoopbackHostname(hostname) {
  return LOOPBACK_HOSTNAMES.includes(hostname);
}
