import hashlib, hmac, json, os, re, secrets, subprocess, sys
from pathlib import Path
from tempfile import TemporaryDirectory
import test_site_sweep as sweep
from test_site_postgres import Databases

PROJECT = "two-web-next"
CORES = {"tail": ("tail/wrangler.jsonc", "tail/worker.js"),
         "web": ("web/wrangler.staging.jsonc", "web-code/test-site-gateway.js"),
         "jobs": ("wrangler.jobs.jsonc", "jobs/jobs-worker.js")}

def command(args, data=None, capture=False):
    return subprocess.run(args, input=data, text=True, check=True, stdout=subprocess.PIPE if capture else None,
                          stderr=subprocess.DEVNULL, timeout=600).stdout

def config(site, role, origin, drive, queues):
    source, entry = CORES[role]
    staging = json.loads(command([
        "node", "--input-type=module", "-e",
        "import { experimental_readRawConfig as read } from 'wrangler';"
        "console.log(JSON.stringify(read({config: process.argv[1]}).rawConfig));", source], capture=True))
    config = {name: staging[name] for name in ("compatibility_date", "compatibility_flags", "observability")
              if name in staging}
    config.update(name=f"{site}-{role}", main=entry, workers_dev=role == "web", preview_urls=False, routes=[])
    if role == "tail":
        return {**config, "durable_objects": staging["durable_objects"], "migrations": staging["migrations"]}
    config.update(placement=staging["placement"], triggers={"crons": []},
                  version_metadata=staging["version_metadata"], vars={**staging["vars"], "APP_URL": origin},
                  hyperdrive=[{"binding": "DB", "id": drive}], tail_consumers=[{"service": f"{site}-tail"}],
                  queues={kind: [{**row, "queue": queues[row["queue"]]} for row in rows]
                          for kind, rows in staging["queues"].items()})
    if role == "web":
        config["rules"] = [{"type": "ESModule", "globs": ["_worker.js"]}]
        config["assets"] = {**staging["assets"], "directory": "web", "run_worker_first": True}
    return config

def deploy(site, key, sha, directory, cloud, db):
    def api(method, path, body=None):
        status, response = cloud.http(method, f"{sweep.CF}/accounts/{cloud.a}/{path}", cloud.t, body)
        if status not in (200, 201, 204) or response.get("success") is False:
            raise RuntimeError(f"Cloudflare {method} {path} failed (HTTP {status})")
        return response["result"]

    subdomain = api("GET", "workers/subdomain")["subdomain"]
    if not re.fullmatch(r"[a-z0-9][a-z0-9-]{0,62}", subdomain):
        raise ValueError("Invalid workers.dev subdomain")
    origin = f"https://{site}-web.{subdomain}.workers.dev"
    secret = os.environ["TEST_SITE_KEY_SEED"]
    if len(secret) < 32:
        raise ValueError("Missing or short test-site key seed")
    access = hmac.new(secret.encode(), f"{site}:{sha}".encode(), hashlib.sha256).hexdigest()
    command(["cp", "--remove-destination", "ci/test-site-gateway.mjs", str(directory / CORES["web"][1])])
    database = db.create(key)
    command(["node", "ci/test-site-check.mjs", "migrate", str(directory)], json.dumps({**database, "origin": origin}))
    drive = api("POST", "hyperdrive/configs", {"name": f"{site}-hyperdrive", "origin": database,
                "caching": {"disabled": True}, "origin_connection_limit": 5})["id"]
    queues = {"two-sync-event": f"{site}-sync", "two-internal-action": f"{site}-actions"}
    for queue in queues.values():
        api("POST", "queues", {"queue_name": queue})
    with TemporaryDirectory(dir=os.environ["RUNNER_TEMP"]) as temporary:
        secret_file = Path(temporary) / "web.json"
        bindings = {name: secrets.token_urlsafe(32) for name in ("SESSION_SECRET", "DISCORD_CLIENT_SECRET", "DISCORD_BOT_TOKEN")}
        secret_file.write_text(json.dumps({**bindings, "TEST_SITE_KEY_SHA256": hashlib.sha256(access.encode()).hexdigest()}))
        for role in CORES:
            config_file = directory / f"wrangler-{role}.json"
            config_file.write_text(json.dumps(config(site, role, origin, drive, queues)))
            args = ["node_modules/.bin/wrangler", "deploy", "--config", str(config_file), "--no-bundle", "--tag", sha]
            command(args + (["--secrets-file", str(secret_file)] if role == "web" else []), capture=True)
    command(["node", "ci/test-site-check.mjs", "smoke"], json.dumps({"origin": origin, "key": access, "sha": sha}))
    print(f"SMOKE PASS {origin} {sha}")

def main():
    key, sha, mode = (os.environ[name] for name in ("SITE_KEY", "SOURCE", "SITE_MODE"))
    if not re.fullmatch(r"[a-z0-9]{1,32}", key) or not re.fullmatch(r"[a-f0-9]{40}", sha):
        raise ValueError("Invalid test-site key or source")
    site = f"ts-{PROJECT}-{key}"
    db = Databases()
    cloud = sweep.Cloudflare(os.environ["CLOUDFLARE_API_TOKEN"], os.environ["CLOUDFLARE_ACCOUNT_ID"])
    def run_sweep(*args):
        if sweep.main(["--project", PROJECT, "--only", site, *args], cf=cloud, databases=db):
            raise RuntimeError("Test-site cleanup or isolation check failed")

    if mode in ("delete", "reset"):
        run_sweep("--apply", "--max-hours", "-1")
    run_sweep("--require-empty")
    if mode != "delete":
        (Path(os.environ["RUNNER_TEMP"]) / "test-site-provisioning").touch()
        deploy(site, key, sha, Path(sys.argv[1]), cloud, db)

if __name__ == "__main__":
    try:
        main()
    except Exception as error:
        detail = str(error) if isinstance(error, RuntimeError) else type(error).__name__
        sys.exit(f"Test-site operation failed: {detail}")
