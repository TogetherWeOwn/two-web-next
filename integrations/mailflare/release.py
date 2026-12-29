"""Promote checksummed Mailflare archives or rehearse on disposable resources."""

import hashlib
import json
import re
import subprocess
import sys
import tarfile
import tempfile
from contextlib import closing, suppress
from http.client import HTTPSConnection
from os import environ as ENV
from pathlib import Path
from time import sleep

WORKER = "mailflare"
HOSTS = ["webmail.channelx.xyz", "webmail.two.gg"]
LIVE_DB = "afd87e69-c136-4807-9711-5e954eef46fc"
UUID = re.compile(r"[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}")
OFF = {"MAILFLARE_RUM_ENABLED": "false"}
FIXTURE_BINDINGS = {"APP_URL", "ASSETS", "DB", "MAILFLARE_RUM_ENABLED", "REALTIME", "TURNSTILE_SECRET_KEY"}


def require(condition, message):
    if not condition:
        raise RuntimeError(message)


def cloudflare(path, method="GET", body=None, missing=False):
    account = ENV["CLOUDFLARE_ACCOUNT_ID"]
    require(re.fullmatch(r"[a-f0-9]{32}", account) and ENV["CLOUDFLARE_API_TOKEN"], "Cloudflare account and token required")
    headers = {"Authorization": f"Bearer {ENV['CLOUDFLARE_API_TOKEN']}", "Content-Type": "application/json"}
    with closing(HTTPSConnection("api.cloudflare.com", timeout=20)) as connection:
        connection.request(method, f"/client/v4/accounts/{account}/{path}",
                           body=None if body is None else json.dumps(body).encode(), headers=headers)
        response = connection.getresponse()
        if response.status == 204 or (missing and response.status == 404):
            return None
        require(200 <= response.status < 300, f"Cloudflare {method} {path}: HTTP {response.status}")
        data = json.load(response)
        require(data.get("success") is True, f"Cloudflare {method} {path} failed")
        return data["result"]


def fixture_config(source, name, origin, db):
    require(origin.startswith(f"https://{name}.") and re.fullmatch(r"ts-two-web-next-[a-z0-9]{1,24}-mailflare", name) and
            re.fullmatch(r"https://[a-z0-9-]+\.[a-z0-9-]+\.workers\.dev", origin) and
            UUID.fullmatch(db) and db != LIVE_DB, "Invalid fixture target or database")
    return {**{key: source[key] for key in ("compatibility_date", "compatibility_flags", "rules")},
            "name": name, "main": "index.js", "workers_dev": True, "preview_urls": False,
            "no_bundle": True, "assets": {"directory": "../client", "binding": "ASSETS"},
            "durable_objects": {"bindings": [{"name": "REALTIME", "class_name": "RealtimeHub"}]},
            "vars": {**OFF, "APP_URL": origin, "TURNSTILE_SECRET_KEY": "1x0000000000000000000000000000000AA"},
            "d1_databases": [{"binding": "DB", "database_name": f"{name}db", "database_id": db}]}


def production_config(source):
    keys = ("main", "no_bundle", "compatibility_date", "compatibility_flags", "rules", "assets", "durable_objects",
            "d1_databases", "queues", "send_email", "r2_buckets", "services", "ai", "images", "ratelimits", "logfwdr",
            "observability", "upload_source_maps")
    config = {key: source[key] for key in keys}
    config["observability"] = {**config["observability"], "issues": {"enabled": True}}
    inbound, = (row for row in config["queues"]["consumers"] if row["queue"] == "mailflare-inbound")
    inbound.update(max_retries=100, dead_letter_queue="mailflare-inbound-dlq")
    config["d1_databases"][0]["database_id"] = LIVE_DB
    return dict(config, name=WORKER, workers_dev=False, preview_urls=False, keep_vars=True, vars=OFF)


def wrangler(config, *args, receipt=""):
    env = {**ENV, "CI": "true", "WRANGLER_SEND_METRICS": "false", "WRANGLER_WRITE_LOGS": "false",
           "WRANGLER_OUTPUT_FILE_PATH": str(receipt)}
    subprocess.run(["node_modules/.bin/wrangler", *args, "--config", str(config)],
                   env=env, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, timeout=240, check=True)


def bindings(path, version, digest=None):
    data = cloudflare(f"{path}/versions/{version}")
    require(data["id"] == version, "Version metadata identity mismatch")
    if digest is not None:
        require(data["annotations"]["workers/tag"] == digest, "Upload digest differs")
    rows = data["resources"]["bindings"]
    require(len({row["name"] for row in rows}) == len(rows), "Duplicate version binding")
    return {row["name"]: row for row in rows}


def verify_fixture(rows, db):
    require(rows.keys() == FIXTURE_BINDINGS and db != LIVE_DB and rows["DB"]["id"] == db and
            rows["MAILFLARE_RUM_ENABLED"]["text"] == "false", "Fixture has unexpected bindings")


def upload(config, digest, secret_source):
    with tempfile.TemporaryDirectory() as directory:
        receipt = Path(directory) / "upload.jsonl"
        wrangler(config, "versions", "upload", "--no-bundle", "--tag", digest, "--message", secret_source, receipt=receipt)
        row, = (row for row in map(json.loads, receipt.read_text().splitlines()) if row["type"] == "version-upload")
    version = row["version_id"]
    require(UUID.fullmatch(version), "Invalid upload version UUID")
    return version


def allocations(path):
    rows = cloudflare(f"{path}/deployments")["deployments"]
    versions = [entries[0]["version_id"] if len(entries) == 1 and entries[0]["percentage"] == 100 else None
                for entries in (row["versions"] for row in rows)]
    return rows[0]["id"], versions[0], versions[1:]


def change(path, previous, candidate, smoke, *, rollback=False, approved_deployment=None):
    deployment, active, history = allocations(path)
    require(candidate != previous and UUID.fullmatch(previous) and UUID.fullmatch(candidate) and
            active == previous and approved_deployment in (None, deployment), "Expected allocation changed")
    require(not rollback or candidate in history, "Rollback target must be an earlier full allocation")

    def allocate(version):
        cloudflare(f"{path}/deployments", "POST", {"strategy": "percentage", "versions": [{"version_id": version, "percentage": 100}]})
        sleep(20)  # The deployment API can update before edge traffic switches.
        require(allocations(path)[1] == version, f"Allocation readback differs from {version}")

    print(f"Allocating {candidate}; previous {previous}, deployment {deployment}", flush=True)
    try:
        allocate(candidate)
        smoke(candidate)
        require(allocations(path)[1] == candidate, "Deployment changed during smoke")
    except Exception:
        serving = allocations(path)[1]
        require(serving in (previous, candidate), "Refusing to overwrite an intervening deployment")
        if serving == candidate:
            allocate(previous)
        smoke(previous)
        require(allocations(path)[1] == previous, "Deployment changed during recovery smoke")
        print(f"Restored and smoked {previous}", flush=True)
        raise


def smoke(origins, off=True):
    curl = ["curl", "--silent", "--show-error", "--max-time", "10", "--retry", "4", "--retry-all-errors"]
    for origin in origins:
        for headers in ([], ["-H", "Sec-GPC: 1"]):
            html = subprocess.check_output([*curl, "--fail", *headers, f"{origin}/login"]).lower()
            require(b"sign in" in html, "Anonymous login smoke failed")
            if off or headers:
                require(not re.search(rb"cloudflareinsights\.com|data-cf-beacon", html), "Unexpected beacon")
        status = subprocess.check_output([*curl, "-o", "/dev/null", "-w", "%{http_code}", f"{origin}/api/auth/me"])
        require(status == b"401", "Anonymous session probe did not return 401")


def rehearse(source, config, digest):
    key = ENV["MAILFLARE_FIXTURE_KEY"]
    require(re.fullmatch(r"[a-z0-9]{1,24}", key), "Invalid fixture key")
    name = f"ts-two-web-next-{key}-mailflare"
    path, db_name = f"workers/scripts/{name}", f"{name}db"
    origin = f"https://{name}.{cloudflare('workers/subdomain')['subdomain']}.workers.dev"
    require(cloudflare(f"{path}/settings", missing=True) is None and
            not cloudflare(f"d1/database?name={db_name}"), "Fixture already exists")
    created = cloudflare("d1/database", "POST", {"name": db_name})
    db = created["uuid"]
    require(UUID.fullmatch(db) and db != LIVE_DB, "Unsafe D1 identifier")
    db_path = f"d1/database/{db}"
    try:
        require(created["name"] == db_name, "Unexpected fixture database name")
        fixture = fixture_config(source, name, origin, db)
        config.write_text(json.dumps({**fixture, "migrations": [{"tag": "v1", "new_sqlite_classes": ["RealtimeHub"]}]}))
        for sql in ("CREATE TABLE users (id TEXT PRIMARY KEY, role TEXT)", "INSERT INTO users VALUES ('fixture', 'admin')"):
            result, = cloudflare(f"{db_path}/query", "POST", {"sql": sql})
            require(result["success"], "Fixture seeding failed")
        wrangler(config, "deploy", "--no-bundle")
        _, previous, _ = allocations(path)
        verify_fixture(bindings(path, previous), db)
        require(not cloudflare(f"workers/domains?service={name}") and not cloudflare(f"{path}/schedules")["schedules"],
                "Unexpected rehearsal custom domain or schedule")
        config.write_text(json.dumps(fixture))
        candidate = upload(config, digest, f"mailflare-secrets:{previous}")
        verify_fixture(bindings(path, candidate, digest), db)

        class DeliberateSmokeFailure(RuntimeError):
            pass

        def check(version, deliberate_failure=False):
            if deliberate_failure and version == candidate:
                raise DeliberateSmokeFailure("Deliberately failed candidate smoke")
            smoke([origin])

        with suppress(DeliberateSmokeFailure):
            change(path, previous, candidate, lambda version: check(version, deliberate_failure=True))
        change(path, previous, candidate, check)
        change(path, candidate, previous, check, rollback=True)
    finally:
        try:
            cloudflare(path, "DELETE", missing=True)
            require(cloudflare(f"{path}/settings", missing=True) is None, "Fixture Worker persists")
        finally:
            cloudflare(db_path, "DELETE", missing=True)
            require(cloudflare(db_path, missing=True) is None, "Fixture D1 persists")
    print(f"Qualified {digest} at {candidate} after recovery, rollback to {previous}, and verified fixture cleanup")


def sync_issues(path, issues):
    # Wrangler versions upload omits Worker-wide settings.
    settings = f"{path}/script-settings"
    live = cloudflare(settings)["observability"] or {"enabled": False}
    if live.get("issues") != issues:
        cloudflare(settings, "PATCH", {"observability": {**live, "issues": issues}})


def production(operation, expected, config=None, digest=None):
    path = f"workers/scripts/{WORKER}"
    deployment, live, _ = allocations(path)
    target = ENV["MAILFLARE_ROLLBACK_VERSION"] if operation == "rollback" else digest
    require(live == expected and UUID.fullmatch(deployment) and
            ENV.get("MAILFLARE_ACCEPTED_OPERATION") == f"{operation}:{deployment}:{target}",
            "Active deployment and target lack approval")

    def check(version):
        routes = cloudflare(f"workers/domains?service={WORKER}")
        require(sorted(row["hostname"] for row in routes) == HOSTS, "Production domains changed")
        subdomain = cloudflare(f"{path}/subdomain")
        require(subdomain["enabled"] is False and subdomain["previews_enabled"] is False, "Production subdomain drift")
        require([row["cron"] for row in cloudflare(f"{path}/schedules")["schedules"]] == ["*/5 * * * *"], "Production cron drift")
        off = bindings(path, version).get("MAILFLARE_RUM_ENABLED", {}).get("text") != "true"
        smoke([f"https://{host}" for host in HOSTS], off)
        if operation == "promote" and version != expected:
            sync_issues(path, json.loads(config.read_text())["observability"]["issues"])

    if operation == "rollback":
        return change(path, expected, target, check, rollback=True, approved_deployment=deployment)
    baseline = bindings(path, expected)
    require(baseline["DB"]["id"] == LIVE_DB and baseline["TURNSTILE_SECRET_KEY"]["type"] == "secret_text",
            "Live database or Turnstile verification binding differs")
    check(expected)
    # Wrangler inherits secrets from the newest upload, even after rollback.
    newest = cloudflare(f"{path}/versions?per_page=1")["items"][0]["id"]
    secret_source = f"mailflare-secrets:{expected}"
    require(newest == expected or cloudflare(f"{path}/versions/{newest}")["annotations"].get("workers/message") == secret_source,
            "Newest upload has a different secret source")
    candidate = upload(config, digest, secret_source)
    proposed = bindings(path, candidate, digest)
    require(proposed.pop("MAILFLARE_RUM_ENABLED")["text"] == "false", "Candidate must be RUM-off")
    baseline.pop("MAILFLARE_RUM_ENABLED", None)
    for rows in (baseline, proposed):
        rows["ASSETS"] = rows["ASSETS"]["type"]
    require(baseline == proposed, "Candidate changed live bindings")
    change(path, expected, candidate, check, approved_deployment=deployment)


def main(operation, archive):
    expected = ENV.get("MAILFLARE_EXPECTED_VERSION", "")
    if operation == "rehearse":
        require(not expected and not ENV.get("MAILFLARE_ROLLBACK_VERSION"), "Production inputs forbidden in rehearsal")
    else:
        require(operation in {"promote", "rollback"} and UUID.fullmatch(expected), "Invalid release request")
        subprocess.run(["node", "--input-type=module", "-e", """
          import { assertProductionRequest, assertProductionHold } from "./ci/production-deploy-gate.mjs";
          assertProductionRequest(process.env);
          if (process.argv[1] === "promote") assertProductionHold(process.env);
        """, operation], check=True)
    if operation == "rollback":
        return production(operation, expected)
    with open(archive, "rb") as stream, tempfile.TemporaryDirectory() as work:
        digest = hashlib.file_digest(stream, "sha256").hexdigest()
        stream.seek(0)
        with tarfile.open(fileobj=stream, mode="r:gz") as artifact:
            artifact.extractall(work, filter="data")
        config = Path(work) / "dist/server/mailflare-release.json"
        source = json.loads(config.with_name("wrangler.json").read_text())
        if operation == "rehearse":
            return rehearse(source, config, digest)
        config.write_text(json.dumps(production_config(source)))
        production(operation, expected, config, digest)


if __name__ == "__main__":
    main(*sys.argv[1:])
