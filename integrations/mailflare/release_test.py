import unittest
from unittest.mock import patch

from release import FIXTURE_BINDINGS, LIVE_DB, change, fixture_config, production, production_config, sync_issues, verify_fixture


class FixtureBoundary(unittest.TestCase):
    def test_promotion_enables_issues_without_changing_other_settings(self):
        source = dict.fromkeys("main no_bundle compatibility_date compatibility_flags rules assets durable_objects "
                               "send_email r2_buckets services ai images ratelimits logfwdr upload_source_maps".split())
        source.update(queues={"consumers": [{"queue": "mailflare-inbound"}]}, d1_databases=[{}],
                      observability={"enabled": True, "traces": {"enabled": True}})
        config = production_config(source)
        self.assertIs(config["observability"]["issues"]["enabled"], True)
        self.assertEqual(config["observability"], {**source["observability"], "issues": {"enabled": True}})

        live = {"enabled": True, "traces": {"enabled": False}, "redact_query_string": True}
        with patch("release.cloudflare", return_value={"observability": dict(live)}) as api:
            sync_issues("workers/scripts/mailflare", config["observability"]["issues"])
            api.assert_called_with("workers/scripts/mailflare/script-settings", "PATCH",
                                   {"observability": {**live, "issues": {"enabled": True}}})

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

    def test_rollback_to_earlier_version_does_not_restore_promotion_approval(self):
        good, live, failed, old, current, restored = (f"aaaaaaaa-aaaa-aaaa-aaaa-{n:012d}" for n in range(1, 7))
        digest = "a" * 64
        history = [(current, live, [failed, live, good]), *[(restored, good, [])] * 3]
        with patch.dict("release.ENV", MAILFLARE_ACCEPTED_OPERATION=f"promote:{old}:{digest}"), \
             patch("release.allocations", side_effect=history), patch("release.sleep"), patch("release.cloudflare") as api:
            change("fixture", live, good, lambda _version: None, rollback=True)
            with self.assertRaisesRegex(RuntimeError, "lack approval"):
                production("promote", good, digest=digest)
        self.assertEqual(api.call_args.args[2]["versions"], [{"version_id": good, "percentage": 100}])
