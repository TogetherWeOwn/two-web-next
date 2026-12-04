import os, time, urllib.error, urllib.request, uuid
import test_site_sweep as sweep
token, account = os.environ["CLOUDFLARE_API_TOKEN"], os.environ["CLOUDFLARE_ACCOUNT_ID"]
name = f"ts-two-web-next-selftest{uuid.uuid4().hex[:12]}-web"
base = f"{sweep.CF}/accounts/{account}/workers"
status, subdomain = sweep.http("GET", f"{base}/subdomain", token)
target = f"{base}/scripts/{name}"
if status != 200: raise RuntimeError("Account workers.dev subdomain is unavailable")
url = f"https://{name}.{subdomain['result']['subdomain']}.workers.dev/"
boundary = uuid.uuid4().hex
meta = '{"main_module":"w.mjs","compatibility_date":"2026-10-01"}'
body = (
    f'--{boundary}\r\nContent-Disposition: form-data; name="metadata"\r\n'
    f'Content-Type: application/json\r\n\r\n{meta}\r\n--{boundary}\r\n'
    'Content-Disposition: form-data; name="w.mjs"; filename="w.mjs"\r\n'
    'Content-Type: application/javascript+module\r\n\r\n'
    'export default { fetch() { return new Response("test-site ok") } }\r\n'
    f'--{boundary}--\r\n'
).encode()
try:
    if sweep.http("PUT", target, token, body, f"multipart/form-data; boundary={boundary}")[0] != 200:
        raise RuntimeError("Self-test Worker creation failed")
    if sweep.http("POST", target + "/subdomain", token, {"enabled": True, "previews_enabled": False})[0] != 200:
        raise RuntimeError("Self-test workers.dev activation failed")
    request = urllib.request.Request(url, headers={"User-Agent": "two-web-test-site-selftest/1.0"})
    for _ in range(48):
        time.sleep(5)
        try:
            with urllib.request.urlopen(request, timeout=5) as response:
                if response.read(64) == b"test-site ok":
                    break
        except urllib.error.URLError:
            continue
    else:
        raise RuntimeError("Self-test Worker did not answer")
    if sweep.main(["--project", "two-web-next", "--apply", "--only", name, "--max-hours", "-1"]):
        raise RuntimeError("Self-test sweep failed")
    if sweep.http("GET", target + "/settings", token)[0] != 404:
        raise RuntimeError("Self-test Worker still exists")
finally:
    if sweep.http("DELETE", target, token)[0] not in (200, 204, 404):
        raise RuntimeError("Self-test cleanup failed")
print(f"SELFTEST PASS: created and swept {url}")
