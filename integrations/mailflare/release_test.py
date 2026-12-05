import unittest
from unittest.mock import patch

from release import FIXTURE_BINDINGS, LIVE_DB, change, fixture_config, verify_fixture


class FixtureBoundary(unittest.TestCase):
    def test_production_targets_and_bindings_are_rejected(self):
        name = "ts-two-web-next-mfproof-mailflare"
        origin = f"https://{name}.example.workers.dev"
        db = "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa"
        for target in [("mailflare", origin, db), (name, "https://webmail.two.gg", db), (name, origin, LIVE_DB)]:
            with self.assertRaises(RuntimeError):
                fixture_config({}, *target)
        rows = dict.fromkeys(FIXTURE_BINDINGS) | {"DB": {"id": db}, "MAILFLARE_RUM_ENABLED": {"text": "false"}}
        verify_fixture(rows, db)
        with self.assertRaises(RuntimeError):
            verify_fixture(rows | {"INBOUND_QUEUE": {"type": "queue"}}, db)

    def test_rollback_accepts_recorded_version_behind_failed_promotion(self):
        good, live, failed = (f"aaaaaaaa-aaaa-aaaa-aaaa-{n:012d}" for n in (1, 2, 3))
        with patch("release.allocations", side_effect=[[live, failed, live, good], [good], [good]]), \
             patch("release.sleep"), patch("release.cloudflare") as api:
            change("fixture", live, good, lambda _version: None, rollback=True)
        self.assertEqual(api.call_args.args[2]["versions"], [{"version_id": good, "percentage": 100}])
