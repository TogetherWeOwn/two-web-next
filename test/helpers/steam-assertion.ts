export const origin = "https://members.example.test";
export const steamId = "76561197960265729";
export const ns = "http://specs.openid.net/auth/2.0";
export const callback = "/auth/steam/callback";

export function asserted(state: string, now = Date.now()) {
  const url = new URL(callback, origin);
  url.searchParams.set("state", state);
  const returnTo = url.href;
  const id = `https://steamcommunity.com/openid/id/${steamId}`;
  for (const [key, value] of Object.entries({
    ns,
    mode: "id_res",
    identity: id,
    claimed_id: id,
    op_endpoint: "https://steamcommunity.com/openid/login",
    return_to: returnTo,
    response_nonce: new Date(now).toISOString().replace(/\.\d+Z$/, "Z") + "fixture",
    assoc_handle: "fixture-association",
    sig: "fixture-signature",
    signed: "op_endpoint,claimed_id,identity,return_to,response_nonce,assoc_handle",
  }))
    url.searchParams.set(`openid.${key}`, value);
  return url;
}
