#!/usr/bin/env python3
"""Install the catalog probes into an existing optloop host checkout."""

import argparse
import fcntl
import json
import os
import subprocess
import tempfile
from pathlib import Path


RELEASE = Path(__file__).resolve().parent
COLLECTOR = Path("bin/t3-optloop")
CONFIG = Path("progress/optloop/config.json")
PROJECT = "two-web-next"
PATCHES = ("catalog-probes.patch", "catalog-alert-attribution.patch")


def collector_candidate(source, rollback):
    with tempfile.TemporaryDirectory(prefix="optloop-collector-") as temporary:
        root = Path(temporary)
        target = root / COLLECTOR
        target.parent.mkdir()
        target.write_bytes(source)
        direction = ["--reverse"] if rollback else []
        opposite = [] if rollback else ["--reverse"]
        command = ["git", "apply", "--no-index"]
        for name in reversed(PATCHES) if rollback else PATCHES:
            patch = RELEASE / name
            if subprocess.run(
                [*command, "--check", *opposite, patch], cwd=root, capture_output=True
            ).returncode == 0:
                continue

            result = subprocess.run([*command, *direction, patch], cwd=root, capture_output=True)
            if result.returncode:
                raise ValueError(f"collector patch does not match installed source: {name}\n{result.stderr.decode()}")
        candidate = target.read_bytes()
        compile(candidate, str(COLLECTOR), "exec")
        return candidate


def config_candidate(source, rollback):
    config = json.loads(source)
    products = config["products"]
    project = products[PROJECT]
    catalog_routes = json.loads((RELEASE / "catalog-routes.json").read_bytes())
    route_probes = project.get("routeProbes", {}).copy()
    if catalog_routes.keys() & set(project["endpoints"]):
        raise ValueError("a route probe overlaps the project endpoint rollup")

    for url, status in catalog_routes.items():
        if url in route_probes and route_probes[url] != status:
            raise ValueError(f"conflicting expected status for {url}")
        if rollback:
            route_probes.pop(url, None)
        else:
            route_probes[url] = status

    if route_probes == project.get("routeProbes", {}):
        return source
    if route_probes:
        project["routeProbes"] = route_probes
    else:
        del project["routeProbes"]
    return (json.dumps(config, indent=2, ensure_ascii=False) + "\n").encode()


def replace(path, contents):
    with tempfile.NamedTemporaryFile(dir=path.parent, delete=False) as staged:
        candidate = Path(staged.name)
        try:
            staged.write(contents)
            staged.flush()
            os.fchmod(staged.fileno(), path.stat().st_mode & 0o777)
            os.fsync(staged.fileno())
            candidate.replace(path)
        finally:
            candidate.unlink(missing_ok=True)


def deploy(root, operation):
    paths = [root / COLLECTOR, root / CONFIG]
    originals = [path.read_bytes() for path in paths]
    rollback = operation == "rollback"
    config = config_candidate(originals[1], rollback)
    if rollback and any(
        product.get("routeProbes") for product in json.loads(config)["products"].values()
    ):
        # Another project may have started using the shared route collector.
        collector = originals[0]
    else:
        collector = collector_candidate(originals[0], rollback)
    changes = [
        (path, old, new)
        for path, old, new in zip(paths, originals, (collector, config), strict=True)
        if old != new
    ]
    if operation == "check":
        files = ", ".join(str(path) for path, _, _ in changes)
        print(f"Would update {files}" if files else "Already installed")
        return

    if rollback:
        changes.reverse()
    updated = []
    try:
        for path, old, new in changes:
            if path.read_bytes() != old:
                raise ValueError(f"installed file changed during deployment: {path.name}")
            replace(path, new)
            updated.append((path, old))
    except (OSError, ValueError):
        for path, old in reversed(updated):
            replace(path, old)
        raise
    print(f"Updated {len(updated)} optloop files")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("operation", choices=("check", "apply", "rollback"))
    parser.add_argument("--root", required=True, type=Path)
    parser.add_argument("--lock-file", required=True, type=Path)
    args = parser.parse_args()
    try:
        with args.lock_file.open("a") as lock:
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
            deploy(args.root, args.operation)
    except BlockingIOError:
        parser.exit(1, "optloop is running or another optloop release holds the lock\n")
    except (OSError, ValueError, KeyError) as error:
        parser.exit(1, f"optloop release failed: {error}\n")


if __name__ == "__main__":
    main()
