import datetime as dt, io, contextlib, unittest
import test_site_sweep as S

NOW = dt.datetime(2026, 12, 4, 15, 0, tzinfo=dt.timezone.utc)
def iso(h): return (NOW - dt.timedelta(hours=h)).strftime("%Y-%m-%dT%H:%M:%S.123456789Z")

class FakeCF:
    def __init__(self, scripts=(), d1=(), r2=(), domains=(), r2_full=()):
        self.data = {"workers/scripts": list(scripts), "d1/database": list(d1), "r2/buckets": list(r2),
                     "queues": [], "storage/kv/namespaces": [], "hyperdrive/configs": [], "workers/domains": list(domains)}
        self.deleted, self.r2_full, self.a, self.t = [], set(r2_full), "acct", "tok"
        self.http = lambda *a, **k: (200, {})
    def get_all(self, path, key=None, *, missing_ok=False):
        return self.data.get(path, []) if missing_ok else self.data[path]
    def delete(self, path):
        self.deleted.append(path)
        if path.startswith("r2/buckets/") and path.split("/")[-1] in self.r2_full:
            return False, 409, {}
        return True, 200, {}

def run(cf, *args, prs=None):
    out = io.StringIO()
    with contextlib.redirect_stdout(out):
        rc = S.main(["--project", "two-web-next", *args], cf=cf, now=NOW, pr_lookup=lambda n: (prs or {}).get(n, "open"))
    return rc, out.getvalue()

class T(unittest.TestCase):
    def test_detaches_queue_consumers_before_deleting_worker(self):
        site = "ts-two-web-next-pr42"
        jobs = f"{site}-jobs"
        cf = FakeCF(scripts=[{"id": jobs, "created_on": iso(1)}])
        cf.data["queues"] = [
            {"queue_name": f"{site}-actions", "queue_id": "actions"},
            {"queue_name": f"{site}-sync", "queue_id": "sync"},
            {"queue_name": f"{site}-archive", "queue_id": "archive"},
        ]
        cf.data["queues/actions/consumers"] = [{"consumer_id": "one", "script": jobs, "type": "worker"}]
        cf.data["queues/sync/consumers"] = [
            {"consumer_id": "two", "service": jobs, "environment": "production", "type": "worker"},
        ]
        cf.data["queues/archive/consumers"] = [{"consumer_id": "three", "script_name": jobs, "type": "worker"}]

        rc, _ = run(cf, "--apply", "--only", site, "--max-hours", "-1")

        self.assertEqual(rc, 0)
        self.assertEqual(cf.deleted, [
            "queues/actions/consumers/one", "queues/sync/consumers/two", "queues/archive/consumers/three",
            f"workers/scripts/{jobs}", "queues/actions", "queues/sync", "queues/archive",
        ])

    def test_refuses_to_detach_a_worker_outside_the_selected_site(self):
        site = "ts-two-web-next-pr42"
        cf = FakeCF(scripts=[{"id": f"{site}-jobs", "created_on": iso(1)}])
        cf.data["queues"] = [
            {"queue_name": f"{site}-actions", "queue_id": "actions"},
            {"queue_name": f"{site}-sync", "queue_id": "sync"},
        ]
        cf.data["queues/actions/consumers"] = [
            {"consumer_id": "one", "script": f"{site}-jobs", "type": "worker"},
        ]
        cf.data["queues/sync/consumers"] = [{
            "consumer_id": "other", "script": "ts-two-web-next-pr43-jobs", "type": "worker",
        }]

        rc, out = run(cf, "--apply", "--only", site, prs={42: "closed"})

        self.assertEqual(rc, 1)
        self.assertIn("consumer outside the selected test site", out)
        self.assertEqual(cf.deleted, [])

    def test_cloudflare_delete_error_keeps_provider_diagnosis_without_token(self):
        jobs = "ts-two-web-next-pr42-jobs"
        cf = FakeCF(scripts=[{"id": jobs, "created_on": iso(1)}])
        cf.delete = lambda path: (False, 403, {"errors": [{
            "code": 10064, "message": f"Cannot delete this Worker as it is a consumer for a Queue.\n::warning::{cf.t}",
        }]})

        rc, out = run(cf, "--apply", prs={42: "closed"})

        self.assertEqual(rc, 1)
        self.assertIn("10064", out)
        self.assertIn("Cannot delete this Worker as it is a consumer for a Queue.", out)
        self.assertNotIn("\n::warning::", out)
        self.assertNotIn(cf.t, out)

    def test_merged_pr_site_deleted_with_all_resources(self):
        cf = FakeCF(scripts=[{"id": "ts-two-web-next-pr42-api", "created_on": iso(1), "modified_on": iso(1)}],
                    d1=[{"name": "ts-two-web-next-pr42-db", "uuid": "u1", "created_at": iso(1)}],
                    r2=[{"name": "ts-two-web-next-pr42-files", "creation_date": iso(1)}])
        rc, out = run(cf, "--apply", prs={42: "merged"})
        self.assertEqual(rc, 0)
        self.assertEqual(cf.deleted, ["workers/scripts/ts-two-web-next-pr42-api", "d1/database/u1", "r2/buckets/ts-two-web-next-pr42-files"])
    def test_open_recent_pr_kept(self):
        cf = FakeCF(scripts=[{"id": "ts-two-web-next-pr7-api", "created_on": iso(2), "modified_on": iso(1)}])
        rc, out = run(cf, "--apply")
        self.assertEqual(cf.deleted, []); self.assertIn("keep", out)
    def test_idle_and_too_old_deleted(self):
        cf = FakeCF(scripts=[{"id": "ts-two-web-next-invite-api", "created_on": iso(30), "modified_on": iso(25)},
                             {"id": "ts-two-web-next-pr9-api", "created_on": iso(80), "modified_on": iso(1)}])
        run(cf, "--apply")
        self.assertEqual(sorted(cf.deleted), ["workers/scripts/ts-two-web-next-invite-api", "workers/scripts/ts-two-web-next-pr9-api"])
    def test_dry_run_deletes_nothing(self):
        cf = FakeCF(scripts=[{"id": "ts-two-web-next-pr1-api", "created_on": iso(1), "modified_on": iso(1)}])
        rc, out = run(cf, prs={1: "closed"})
        self.assertEqual(cf.deleted, []); self.assertIn("would delete worker ts-two-web-next-pr1-api", out)
    def test_other_projects_and_real_staging_untouched(self):
        cf = FakeCF(scripts=[{"id": "two-web-next", "created_on": iso(500), "modified_on": iso(500)},
                             {"id": "ts-two-web-next-other-pr1-api", "created_on": iso(500)},
                             {"id": "ts-nntune-pr1-api", "created_on": iso(500), "modified_on": iso(500)}])
        run(cf, "--apply"); self.assertEqual(cf.deleted, [])
    def test_custom_domain_on_test_site_is_red(self):
        cf = FakeCF(scripts=[{"id": "ts-two-web-next-pr3-api", "created_on": iso(1), "modified_on": iso(1)}],
                    domains=[{"id": "d1", "service": "ts-two-web-next-pr3-api", "hostname": "x.pyr8zdl.com"}])
        rc, out = run(cf, "--apply")
        self.assertEqual(rc, 2)
        self.assertEqual(cf.deleted, ["workers/domains/d1", "workers/scripts/ts-two-web-next-pr3-api"])
    def test_domain_inventory_failure_blocks_deletion(self):
        cf = FakeCF(scripts=[{"id": "ts-two-web-next-pr3-api", "created_on": iso(80)}])
        del cf.data["workers/domains"]
        with self.assertRaises(KeyError):
            run(cf, "--apply")
        self.assertEqual(cf.deleted, [])
    def test_full_bucket_is_pending_not_failure(self):
        cf = FakeCF(r2=[{"name": "ts-two-web-next-pr5-files", "creation_date": iso(1)}], r2_full={"ts-two-web-next-pr5-files"})
        rc, out = run(cf, "--apply", prs={5: "merged"})
        self.assertEqual(rc, 0); self.assertIn("pending r2", out)
    def test_failed_bucket_expiry_is_red(self):
        cf = FakeCF(r2=[{"name": "ts-two-web-next-pr5-files", "creation_date": iso(1)}], r2_full={"ts-two-web-next-pr5-files"})
        cf.http = lambda *a, **k: (403, {})
        rc, out = run(cf, "--apply", prs={5: "merged"})
        self.assertEqual(rc, 1)
        self.assertIn("FAILED r2", out)
    def test_only_limits_scope(self):
        cf = FakeCF(scripts=[{"id": "ts-two-web-next-pr1-api", "created_on": iso(1), "modified_on": iso(1)},
                             {"id": "ts-two-web-next-pr2-api", "created_on": iso(1), "modified_on": iso(1)}])
        run(cf, "--apply", "--only", "ts-two-web-next-pr1", prs={1: "closed", 2: "closed"})
        self.assertEqual(cf.deleted, ["workers/scripts/ts-two-web-next-pr1-api"])

class P(unittest.TestCase):
    def test_paging_follows_pages_and_cursor_and_stops_on_repeat(self):
        calls = []
        def http(m, url, tok, body=None, ctype=None):
            calls.append(url)
            if "r2/buckets" in url:
                if "cursor=c1" in url:
                    return 200, {"result": {"buckets": [{"name": "b2"}]}, "result_info": {}}
                return 200, {"result": {"buckets": [{"name": "b1"}]}, "result_info": {"cursor": "c1"}}
            n = int(url.split("page=")[1].split("&")[0])
            if "d1" in url:  # 150 dbs, no total_pages
                return 200, {"result": [{"name": f"d{i}"} for i in range((n-1)*100, min(n*100, 150))], "result_info": {"total_count": 150}}
            return 200, {"result": [{"id": "same"}] * 100}  # ignores paging
        cf = S.Cloudflare("t", "a", http=http)
        self.assertEqual(len(cf.get_all("d1/database")), 150)
        self.assertEqual([b["name"] for b in cf.get_all("r2/buckets")], ["b1", "b2"])
        self.assertEqual(len(cf.get_all("workers/scripts")), 100)
    def test_keys_never_merge(self):
        p = "ts-two-web-next-"
        self.assertIsNone(S.site_key("ts-two-web-next-pr1-api", "ts-two-"))
        self.assertEqual(S.site_key("ts-two-web-next-pr1abc-api", p), "ts-two-web-next-pr1abc")
        self.assertNotEqual(S.site_key("ts-two-web-next-loginflow-api", p), S.site_key("ts-two-web-next-loginv2-api", p))
    def test_paging_uses_total_count_on_short_pages(self):
        def http(method, url, token):
            page = int(url.split("page=")[1].split("&")[0])
            return 200, {"result": [{"id": page}], "result_info": {"total_count": 2}}
        cf = S.Cloudflare("t", "a", http=http)
        self.assertEqual(cf.get_all("hyperdrive/configs"), [{"id": 1}, {"id": 2}])
    def test_naive_timestamp_is_utc(self):
        self.assertIsNotNone(S.ts("2026-12-04T10:00:00").tzinfo)
    def test_only_ignores_unrelated_domain_breach(self):
        cf = FakeCF(scripts=[{"id": "ts-two-web-next-pr1-api", "created_on": iso(1), "modified_on": iso(1)}],
                    domains=[{"id": "d9", "service": "ts-two-web-next-pr8-api", "hostname": "x.example.com"}])
        rc, out = run(cf, "--apply", "--only", "ts-two-web-next-pr1", prs={1: "closed"})
        self.assertEqual(rc, 0); self.assertNotIn("workers/domains/d9", cf.deleted)

if __name__ == "__main__":
    unittest.main()
