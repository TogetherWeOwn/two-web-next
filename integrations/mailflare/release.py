"""Promote checksummed Mailflare archives or rehearse on disposable resources."""

import hashlib
import json
import os
import re
import subprocess
import sys
import tarfile
import tempfile
from pathlib import Path
from urllib.error import HTTPError
from urllib.request import HTTPRedirectHandler, Request, build_opener

WORKER = "mailflare"
HOSTS = ["webmail.channelx.xyz", "webmail.two.gg"]
LIVE_DB = "afd87e69-c136-4807-9711-5e954eef46fc"
UUID = re.compile(r"[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}")
OFF = {"MAILFLARE_RUM_ENABLED": "false"}
FIXTURE_BINDINGS = {"APP_URL", "ASSETS", "DB", "MAILFLARE_RUM_ENABLED", "REALTIME", "TURNSTILE_SECRET_KEY"}


def require(condition, message):
    if not condition:
        raise RuntimeError(message)


class NoRedirect(HTTPRedirectHandler):
    def redirect_request(self, *args, **kwargs):
        return None


HTTP = build_opener(NoRedirect())
ENV = os.environ


def cloudflare(path, method="GET", body=None, missing=False):
    account = ENV["CLOUDFLARE_ACCOUNT_ID"]
    require(re.fullmatch(r"[a-f0-9]{32}", account) and ENV["CLOUDFLARE_API_TOKEN"], "Cloudflare account and token required")
    request = Request(f"https://api.cloudflare.com/client/v4/accounts/{account}/{path}",
                      data=None if body is None else json.dumps(body).encode(), method=method,
                      headers={"Authorization": f"Bearer {ENV['CLOUDFLARE_API_TOKEN']}",
                               "Content-Type": "application/json"})
    try:
        with HTTP.open(request, timeout=20) as response:
            if response.status == 204:
                return True
            data = json.load(response)
    except HTTPError as error:
        if missing and error.code == 404:
            return None
        raise RuntimeError(f"Cloudflare {method} {path}: HTTP {error.code}") from None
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
            "d1_databases": [{"binding": "DB", "database_name": f"{name}-d1", "database_id": db}]}


def production_config(source):
    config = {key: value for key, value in source.items() if key not in {"configPath", "userConfigPath", "migrations"}}
    inbound, = (row for row in config["queues"]["consumers"] if row["queue"] == "mailflare-inbound")
    inbound.update(max_retries=100, dead_letter_queue="mailflare-inbound-dlq")
    config["d1_databases"][0]["database_id"] = LIVE_DB
    return dict(config, name=WORKER, workers_dev=False, preview_urls=False, keep_vars=True, vars=OFF,
                triggers={"crons": ["*/5 * * * *"]})


def wrangler(config, *args, receipt=""):
    env = {**ENV, "CI": "true", "WRANGLER_SEND_METRICS": "false", "WRANGLER_WRITE_LOGS": "false",
           "WRANGLER_OUTPUT_FILE_PATH": str(receipt)}
    result = subprocess.run(["node_modules/.bin/wrangler", *args, "--config", str(config)],
                            env=env, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, timeout=240)
    require(result.returncode == 0, f"Wrangler {' '.join(args[:2])} failed ({result.returncode})")


def bindings(path, version):
    data = cloudflare(f"{path}/versions/{version}")
    require(data["id"] == version, "Version metadata identity mismatch")
    rows = data["resources"]["bindings"]
    require(len({row["name"] for row in rows}) == len(rows), "Duplicate version binding")
    return {row["name"]: row for row in rows}


def verify_fixture(rows, db):
    require(rows.keys() == FIXTURE_BINDINGS and db != LIVE_DB and rows["DB"]["id"] == db and
            rows["MAILFLARE_RUM_ENABLED"]["text"] == "false", "Fixture has unexpected bindings")


def upload(config, path, digest):
    with tempfile.TemporaryDirectory() as directory:
        receipt = Path(directory) / "upload.jsonl"
        wrangler(config, "versions", "upload", "--no-bundle", "--tag", digest, receipt=receipt)
        row, = (row for row in map(json.loads, receipt.read_text().splitlines()) if row["type"] == "version-upload")
    version = row["version_id"]
    require(UUID.fullmatch(version), "Invalid upload version UUID")
    data = cloudflare(f"{path}/versions/{version}")
    require(data["id"] == version and data["annotations"]["workers/tag"] == digest, "Upload digest differs")
    return version


def allocations(path):
    history = cloudflare(f"{path}/deployments")["deployments"]
    versions = [row["versions"] for row in history]
    return [entries[0]["version_id"] if len(entries) == 1 and entries[0]["percentage"] == 100 else None
            for entries in versions]


def change(path, previous, candidate, smoke, recover=None):
    deploy = f"{path}/deployments"
    require(candidate != previous and UUID.fullmatch(previous) and UUID.fullmatch(candidate) and
            allocations(path)[0] == previous, "Active version differs from the expected full allocation")

    def allocate(version):
        cloudflare(deploy, "POST", {"strategy": "percentage", "versions": [{"version_id": version, "percentage": 100}]})
        require(allocations(path)[0] == version, f"Allocation readback differs from {version}")

    print(f"Allocating {candidate}; previous {previous}", flush=True)
    try:
        allocate(candidate)
        smoke()
        require(allocations(path)[0] == candidate, "Deployment changed during smoke")
    except Exception:
        if recover is None:
            raise
        serving = allocations(path)[0]
        require(serving in (previous, candidate), "Refusing to overwrite an intervening deployment")
        if serving == candidate:
            allocate(previous)
        recover()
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
    path, db_name = f"workers/scripts/{name}", f"{name}-d1"
    origin = f"https://{name}.{cloudflare('workers/subdomain')['subdomain']}.workers.dev"
    require(cloudflare(f"{path}/settings", missing=True) is None and
            not cloudflare(f"d1/database?name={db_name}"), "Fixture already exists")
    created = cloudflare("d1/database", "POST", {"name": db_name})
    db = created["uuid"]
    require(UUID.fullmatch(db) and db != LIVE_DB, "Unsafe D1 identifier")
    db_path = f"d1/database/{db}"
    check = lambda: smoke([origin])
    try:
        require(created["name"] == db_name, "Unexpected fixture database name")
        fixture = fixture_config(source, name, origin, db)
        config.write_text(json.dumps({**fixture, "migrations": [{"tag": "v1", "new_sqlite_classes": ["RealtimeHub"]}]}))
        for sql in ("CREATE TABLE users (id TEXT PRIMARY KEY, role TEXT)", "INSERT INTO users VALUES ('fixture', 'admin')"):
            result, = cloudflare(f"{db_path}/query", "POST", {"sql": sql})
            require(result["success"], "Fixture seeding failed")
        wrangler(config, "deploy", "--no-bundle")
        previous = allocations(path)[0]
        verify_fixture(bindings(path, previous), db)
        require(not cloudflare(f"workers/domains?service={name}") and not cloudflare(f"{path}/schedules")["schedules"],
                "Unexpected rehearsal custom domain or schedule")
        check()
        config.write_text(json.dumps(fixture))
        candidate = upload(config, path, digest)
        verify_fixture(bindings(path, candidate), db)
        failure = RuntimeError("Deliberately failed candidate smoke")

        def fail_smoke():
            check()
            raise failure

        try:
            change(path, previous, candidate, fail_smoke, check)
        except RuntimeError as error:
            if error is not failure:
                raise
        change(path, previous, candidate, check, check)
        print(f"Qualified {digest} at {candidate} after exercising recovery to {previous}")
    finally:
        try:
            cloudflare(path, "DELETE", missing=True)
            require(cloudflare(f"{path}/settings", missing=True) is None, "Fixture Worker persists")
        finally:
            cloudflare(db_path, "DELETE", missing=True)
            require(cloudflare(db_path, missing=True) is None, "Fixture D1 persists")
        print("Worker and D1 delete readbacks confirmed both absent")


def production(operation, expected, config=None, digest=None):
    path = f"workers/scripts/{WORKER}"
    live, *history = allocations(path)
    require(live == expected, "Live version changed")
    baseline = bindings(path, live)

    def check(off=True):
        routes = cloudflare(f"workers/domains?service={WORKER}")
        require(sorted(row["hostname"] for row in routes) == HOSTS, "Production domains changed")
        subdomain = cloudflare(f"{path}/subdomain")
        require(subdomain["enabled"] is False and subdomain["previews_enabled"] is False, "Production subdomain drift")
        schedules = cloudflare(f"{path}/schedules")["schedules"]
        require([row["cron"] for row in schedules] == ["*/5 * * * *"], "Production cron drift")
        smoke([f"https://{host}" for host in HOSTS], off)

    off = lambda rows: rows.get("MAILFLARE_RUM_ENABLED", {}).get("text") != "true"
    if operation == "rollback":
        target = ENV["MAILFLARE_ROLLBACK_VERSION"]
        require(target == next((version for version in history if version and version != live), None),
                "Rollback is restricted to the previous full allocation")
        change(path, live, target, lambda: check(off(bindings(path, target))))
        return
    require(baseline["DB"]["id"] == LIVE_DB and baseline["TURNSTILE_SECRET_KEY"]["type"] == "secret_text",
            "Live database or Turnstile verification binding differs")
    check(off(baseline))
    candidate = upload(config, path, digest)
    proposed = bindings(path, candidate)
    require(proposed.pop("MAILFLARE_RUM_ENABLED")["text"] == "false", "Candidate must be RUM-off")
    baseline.pop("MAILFLARE_RUM_ENABLED", None)
    for rows in (baseline, proposed):
        rows["ASSETS"] = rows["ASSETS"]["type"]
    require(baseline == proposed, "Candidate changed live bindings")
    change(path, live, candidate, check, lambda: check(off(bindings(path, live))))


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
        require(digest == ENV["MAILFLARE_ARCHIVE_SHA256"], "Archive SHA-256 differs")
        stream.seek(0)
        with tarfile.open(fileobj=stream, mode="r:gz") as artifact:
            artifact.extractall(work, filter="data")
        server = Path(work) / "dist/server"
        source = json.loads((server / "wrangler.json").read_text())
        config = server / "mailflare-release.json"
        if operation == "rehearse":
            rehearse(source, config, digest)
        else:
            config.write_text(json.dumps(production_config(source)))
            production(operation, expected, config, digest)


if __name__ == "__main__":
    main(*sys.argv[1:])
