#!/usr/bin/env python3
"""Delete finished parallel test sites on Cloudflare. No AI, stdlib only.

Test sites live on *.workers.dev and are swept automatically. Based on the
shared sweeper first integrated in TogetherWeOwn/sonari#16.

Owner tag = name prefix. Every test-site resource is named
    ts-<project>-<key>-<role>
where <key> is `pr<N>` for a pull request or a row slug of lower-case
letters and digits only (no hyphens: the first hyphen after the key starts
the role). The Worker
and its D1 databases, R2 buckets, queues, KV namespaces and Hyperdrive configs
share the `ts-<project>-<key>` prefix, so deleting a key deletes all of it
(Worker secrets go with the Worker).

A key is deleted when ANY of:
  * its PR is merged or closed;
  * nothing under it changed for --idle-hours (default 24);
  * it is older than --max-hours (default 72), counted from first creation;
    a longer-lived site is deleted and recreated, never kept.
A ts- Worker with a custom domain breaks the workers.dev-only rule: the domain
is detached, the site deleted, and the run exits 2 so it shows red.

Env: CLOUDFLARE_API_TOKEN, CLOUDFLARE_ACCOUNT_ID, GITHUB_TOKEN (PR lookups),
GITHUB_REPOSITORY. Dry run unless --apply.
"""
import argparse, datetime as dt, json, os, re, sys, urllib.error, urllib.parse, urllib.request
from test_site_postgres import Databases

CF = "https://api.cloudflare.com/client/v4"

def http(method, url, token, body=None, ctype="application/json"):
    data = None if body is None else (body if isinstance(body, bytes) else json.dumps(body).encode())
    req = urllib.request.Request(url, data=data, method=method)
    req.add_header("Authorization", f"Bearer {token}")
    if data is not None:
        req.add_header("Content-Type", ctype)
    try:
        with urllib.request.urlopen(req, timeout=60) as r:
            raw = r.read()
            return r.status, (json.loads(raw) if raw else {})
    except urllib.error.HTTPError as e:
        raw = e.read()
        try:
            return e.code, json.loads(raw)
        except Exception:
            return e.code, {"raw": raw.decode(errors="replace")}

def cf_error(body, token):
    """Keep Cloudflare diagnostics on one log line without exposing auth."""
    if not isinstance(body, dict):
        return " Cloudflare returned an invalid error response"
    errors = body.get("errors")
    if isinstance(errors, list):
        details = " | ".join(
            f"{error.get('code')}: {error.get('message')}"
            for error in errors[:5] if isinstance(error, dict)
        )
    else:
        details = body.get("raw") or ""
    if not isinstance(details, str) or not details:
        return ""
    if token:
        details = details.replace(token, "[redacted]")
    return " Cloudflare response " + json.dumps(details[:500])

def ts(s):
    if not s:
        return None
    s = s.replace("Z", "+00:00")
    s = re.sub(r"\.(\d{6})\d+", r".\1", s)
    d = dt.datetime.fromisoformat(s)
    return d if d.tzinfo else d.replace(tzinfo=dt.timezone.utc)

class Cloudflare:
    def __init__(self, token, account, http=http):
        self.t, self.a, self.http = token, account, http
    def get_all(self, path, key=None, *, missing_ok=False):
        out, page, cursor, seen = [], 1, None, set()
        while True:
            sep = "&" if "?" in path else "?"
            q = f"cursor={urllib.parse.quote(cursor)}" if cursor else f"page={page}"
            code, body = self.http("GET", f"{CF}/accounts/{self.a}/{path}{sep}{q}&per_page=100", self.t)
            if code == 404 and missing_ok and not out:
                return []
            if code != 200 or not isinstance(body, dict) or body.get("success") is False:
                raise RuntimeError(f"GET {path} failed (HTTP {code})" + cf_error(body, self.t))
            res = body.get("result")
            if isinstance(res, dict):  # R2 buckets
                res = res.get(key or "buckets")
            if not isinstance(res, list):
                raise RuntimeError(f"GET {path} returned an invalid inventory")
            first = json.dumps(res[0], sort_keys=True) if res else None
            info = body.get("result_info") or {}
            total = info.get("total_count")
            if not res or first in seen:  # Some endpoints return one unpaged list.
                if total is not None and len(out) < total:
                    raise RuntimeError(f"GET {path} returned an incomplete inventory")
                return out
            seen.add(first)
            out += res
            cursor = info.get("cursor")
            if cursor:
                continue
            if total is not None and len(out) >= total:
                return out
            if total is None and len(res) < 100:
                return out
            page += 1
    def delete(self, path):
        code, body = self.http("DELETE", f"{CF}/accounts/{self.a}/{path}", self.t)
        ok = code == 404 or (code in (200, 204) and isinstance(body, dict) and body.get("success") is not False)
        return ok, code, body

def inventory(cf, prefix):
    """All ts- resources: list of dicts kind/name/id/time."""
    items = []
    for w in cf.get_all("workers/scripts"):
        if w["id"].startswith(prefix):
            items.append({"kind": "worker", "name": w["id"], "id": w["id"],
                          "created": ts(w.get("created_on")), "modified": ts(w.get("modified_on"))})
    for d in cf.get_all("d1/database"):
        if d["name"].startswith(prefix):
            items.append({"kind": "d1", "name": d["name"], "id": d["uuid"], "created": ts(d.get("created_at")), "modified": None})
    for b in cf.get_all("r2/buckets"):
        if b["name"].startswith(prefix):
            items.append({"kind": "r2", "name": b["name"], "id": b["name"], "created": ts(b.get("creation_date")), "modified": None})
    for q in cf.get_all("queues"):
        if q["queue_name"].startswith(prefix):
            items.append({"kind": "queue", "name": q["queue_name"], "id": q["queue_id"],
                          "created": ts(q.get("created_on")), "modified": ts(q.get("modified_on"))})
    for k in cf.get_all("storage/kv/namespaces"):
        if k["title"].startswith(prefix):
            items.append({"kind": "kv", "name": k["title"], "id": k["id"], "created": None, "modified": None})
    for h in cf.get_all("hyperdrive/configs"):
        if h["name"].startswith(prefix):
            items.append({"kind": "hyperdrive", "name": h["name"], "id": h["id"],
                          "created": ts(h.get("created_on")), "modified": ts(h.get("modified_on"))})
    return items

def site_key(name, prefix):
    match = re.fullmatch(re.escape(prefix) + r"([a-z0-9]+)-[a-z0-9]+", name)
    return prefix + match[1] if match else None

def pr_state(repo, number, token, http=http):
    code, body = http("GET", f"https://api.github.com/repos/{repo}/pulls/{number}", token)
    if code != 200:
        print(f"::warning::PR {number} lookup failed (HTTP {code}); using expiry rules")
        return None
    return "merged" if body.get("merged_at") else body.get("state")

def decide(groups, now, idle_h, max_h, pr_lookup):
    """groups: key -> items. Returns key -> reason for keys to delete."""
    out = {}
    for key, items in groups.items():
        times_c = [i["created"] for i in items if i["created"]]
        times_m = [i["modified"] or i["created"] for i in items if (i["modified"] or i["created"])]
        m = re.search(r"-pr(\d+)$", key)  # key has no hyphen after the prefix
        state = pr_lookup(int(m.group(1))) if m else None
        if state in ("merged", "closed"):
            out[key] = f"PR {state}"
        elif times_c and now - min(times_c) > dt.timedelta(hours=max_h):
            out[key] = f"older than {max_h} h"
        elif times_m and now - max(times_m) > dt.timedelta(hours=idle_h):
            out[key] = f"idle over {idle_h} h"
    return out

ORDER = {"worker": 0, "queue": 1, "hyperdrive": 2, "kv": 3, "d1": 4, "r2": 5}

def detach_queue_consumers(cf, items, key, prefix):
    # Validate the entire lane before detaching anything.
    paths = []
    for queue in (item for item in items if item["kind"] == "queue"):
        queue_id = queue["id"]
        if not isinstance(queue_id, str) or not re.fullmatch(r"[a-zA-Z0-9_-]{1,32}", queue_id):
            raise RuntimeError(f"invalid queue ID for {queue['name']}")
        path = f"queues/{queue_id}/consumers"
        for consumer in cf.get_all(path, missing_ok=True):
            if not isinstance(consumer, dict):
                raise RuntimeError(f"invalid consumer inventory for {queue['name']}")
            # Cloudflare has returned the Worker name under all three fields.
            script = consumer.get("script") or consumer.get("script_name") or consumer.get("service")
            if consumer.get("type") == "http_pull" and not script:
                continue
            if not isinstance(script, str) or site_key(script, prefix) != key:
                raise RuntimeError(f"{queue['name']} has a consumer outside the selected test site")
            consumer_id = consumer.get("consumer_id")
            if not isinstance(consumer_id, str) or not re.fullmatch(r"[a-zA-Z0-9_-]{1,32}", consumer_id):
                raise RuntimeError(f"invalid consumer ID for {queue['name']}")
            paths.append(f"{path}/{consumer_id}")
    for path in paths:
        ok, code, body = cf.delete(path)
        if not ok:
            raise RuntimeError(f"DELETE {path} failed (HTTP {code})" + cf_error(body, cf.t))
        print(f"  detached queue consumer {path} ({code})")

def remove(cf, item):
    k = item["kind"]
    if k == "worker":
        force = "?force=true" if item["name"].endswith("-tail") else ""
        return cf.delete(f"workers/scripts/{item['id']}{force}")
    if k == "d1":
        return cf.delete(f"d1/database/{item['id']}")
    if k == "queue":
        return cf.delete(f"queues/{item['id']}")
    if k == "kv":
        return cf.delete(f"storage/kv/namespaces/{item['id']}")
    if k == "hyperdrive":
        return cf.delete(f"hyperdrive/configs/{item['id']}")
    if k == "r2":
        ok, code, body = cf.delete(f"r2/buckets/{item['id']}")
        if not ok and code == 409:  # Expire contents so the next sweep can delete the bucket.
            status, result = cf.http("PUT", f"{CF}/accounts/{cf.a}/r2/buckets/{item['id']}/lifecycle", cf.t,
                    {"rules": [{"id": "ts-sweep-expire", "enabled": True, "conditions": {"prefix": ""},
                                "deleteObjectsTransition": {"condition": {"type": "Age", "maxAge": 86400}},
                                "abortMultipartUploadsTransition": {"condition": {"type": "Age", "maxAge": 86400}}}]})
            if status != 200 or result.get("success") is False:
                return False, status, result
            return True, 409, result
        return ok, code, body
    raise ValueError(k)

def main(argv=None, cf=None, now=None, pr_lookup=None, databases=None):
    ap = argparse.ArgumentParser()
    ap.add_argument("--project", required=True)
    ap.add_argument("--apply", action="store_true")
    ap.add_argument("--idle-hours", type=float, default=24)
    ap.add_argument("--max-hours", type=float, default=72)
    ap.add_argument("--only", help="limit to one site key or resource name")
    ap.add_argument("--require-empty", action="store_true")
    a = ap.parse_args(argv)
    if not re.fullmatch(r"[a-z0-9]+(?:-[a-z0-9]+)*", a.project) or not 2 <= len(a.project) <= 32:
        ap.error("project must be a lower-case project slug (2-32 characters)")
    prefix = f"ts-{a.project}-"
    only = site_key(a.only, prefix) if a.only else None
    if a.only and re.fullmatch(re.escape(prefix) + r"[a-z0-9]+", a.only):
        only = a.only
    if a.only is not None and only is None:
        ap.error("--only must identify a resource in the selected project")
    cf = cf or Cloudflare(os.environ["CLOUDFLARE_API_TOKEN"], os.environ["CLOUDFLARE_ACCOUNT_ID"])
    now = now or dt.datetime.now(dt.timezone.utc)
    if pr_lookup is None:
        repo, gh = os.environ.get("GITHUB_REPOSITORY", ""), os.environ.get("GITHUB_TOKEN", "")
        pr_lookup = (lambda n: pr_state(repo, n, gh)) if repo and gh else (lambda n: None)
    groups = {}
    for item in inventory(cf, prefix) + (list(databases.inventory(now, a.apply)) if databases else []):
        key = site_key(item["name"], prefix)
        if key and (not only or key == only):
            groups.setdefault(key, []).append(item)
    breaches = {}
    for domain in cf.get_all("workers/domains"):
        key = site_key(domain.get("service") or "", prefix)
        if key and (not only or key == only):
            breaches.setdefault(key, []).append(domain)
    if a.require_empty:
        return int(bool(groups or breaches))
    doomed = decide(groups, now, a.idle_hours, a.max_hours, pr_lookup)
    for key, domains in breaches.items():
        doomed[key] = "workers.dev-only breach"
        groups.setdefault(key, [])
        for d in domains:
            print(f"BREACH workers.dev-only: {d.get('service')} has custom domain {d.get('hostname')}")
            if a.apply:
                ok, code, body = cf.delete(f"workers/domains/{d['id']}")
                if not ok:
                    print(f"  FAILED to detach custom domain (HTTP {code})" + cf_error(body, cf.t))
    for key in sorted(groups):
        print(f"{key}: {len(groups[key])} resources, " + (f"DELETE ({doomed[key]})" if key in doomed else "keep"))
    deleted = failed = 0
    for key in doomed:
        if a.apply:
            try:
                detach_queue_consumers(cf, groups[key], key, prefix)
            except RuntimeError as error:
                print(f"  FAILED to detach queue consumers for {key}: {error}")
                failed += 1
                continue
        for it in sorted(groups[key], key=lambda i: (ORDER.get(i["kind"], len(ORDER)), i["name"].endswith("-tail"))):
            if not a.apply:
                print(f"  would delete {it['kind']} {it['name']}")
                continue
            ok, code, body = databases.remove(it) if it["kind"] == "postgres" else remove(cf, it)
            if ok and it["kind"] == "r2" and code == 409:
                print(f"  pending r2 {it['name']}: not empty, set to expire in 1 day; next sweep deletes it")
                continue
            detail = cf_error(body, cf.t) if not ok and it["kind"] != "postgres" else ""
            print(f"  {'deleted' if ok else 'FAILED'} {it['kind']} {it['name']} ({code})" + detail)
            deleted += ok; failed += (not ok)
            if not ok:
                break
    print(f"summary: {len(groups)} test sites, {len(doomed)} due, {deleted} resources deleted, {failed} failed")
    return 2 if breaches else int(failed > 0)

if __name__ == "__main__":
    sys.exit(main(databases=Databases()))
