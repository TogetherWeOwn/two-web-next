import unittest

from release import FIXTURE_BINDINGS, LIVE_DB, fixture_config, verify_fixture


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
