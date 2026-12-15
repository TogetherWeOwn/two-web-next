# Catalog probes for optloop

The host runs the shared collector from `bin/t3-optloop` and reads its configuration from `progress/optloop/config.json`. The catalog release adds independent series for `/deals` and `/games/cyberpunk-2077`. Each series records five attempts, first-response HTTP statuses, failures and time to first byte for HTTP 200 responses. The project rollup continues to use the homepage only.

Run the release from a checkout or archive of the approved merge commit. Set `OPTLOOP_ROOT` to the collector installation and `OPTLOOP_LOCK` to the lock file used by its scheduler. The `check` command validates the collector patch and route configuration, then lists the files that `apply` would change.

```sh
python3 -I tools/optloop/deploy.py check --root "$OPTLOOP_ROOT" --lock-file "$OPTLOOP_LOCK"
python3 -I tools/optloop/deploy.py apply --root "$OPTLOOP_ROOT" --lock-file "$OPTLOOP_LOCK"
```

Run the collector with `--no-queue --json` under the scheduler lock. In the `two-web-next` snapshot, verify the `metrics.endpoints` entries have separate status counts, attempt counts and TTFB samples. Verify the homepage entry still agrees with the project TTFB and error rate. A route may have fewer than five TTFB samples when an attempt fails.

To roll back, use `rollback` with the same approved checkout, root and lock. It removes the two route entries and reverses the collector patches when no other route probes depend on them. Writing the configuration can normalize its JSON formatting. If the collector has changed around the patches, the installer exits before writing either file.
