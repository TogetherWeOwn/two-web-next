import datetime as dt
import json
import os
import re
import secrets
import subprocess
from urllib.parse import parse_qs, unquote, urlsplit

HOST = "aws-us-east-1-4.pg.psdb.cloud"
USERNAME = "two_web_ts_owner.4vmu64sp52p4"
DATABASE = re.compile(r"ts_two_web_([a-z0-9]{1,32})_db")
MARKER = "two-web-test-site:"


class Databases:
    def __init__(self):
        url = urlsplit(os.environ["TEST_SITE_DATABASE_ADMIN_URL"])
        if (url.scheme not in ("postgres", "postgresql") or url.hostname != HOST or url.fragment
                or url.port not in (None, 5432) or url.username != USERNAME or url.path != "/postgres"
                or parse_qs(url.query, strict_parsing=True) != {"sslmode": ["verify-full"], "sslrootcert": ["system"]}):
            raise ValueError("Invalid test-site maintenance connection")
        self.env = {**os.environ, "PGHOST": HOST, "PGPORT": "5432", "PGUSER": USERNAME,
                    "PGDATABASE": "postgres", "PGPASSWORD": unquote(url.password or ""),
                    "PGSSLMODE": "verify-full", "PGSSLROOTCERT": "/etc/ssl/certs/ca-certificates.crt", "PGCONNECT_TIMEOUT": "10"}
        if self.query("SELECT NOT rolsuper AND rolcreatedb AND rolcreaterole FROM pg_roles WHERE rolname=current_user AND rolname ~ '^two_web_ts_owner([.][a-z0-9]+)?$'") != "t":
            raise ValueError("Invalid privileges for test-site maintenance")

    def query(self, sql, database="postgres"):
        result = subprocess.run(["psql", "-XAt", "-v", "ON_ERROR_STOP=1"], input=sql,
                                capture_output=True, text=True, timeout=90, env={**self.env, "PGDATABASE": database})
        if result.returncode:
            raise RuntimeError("Test-site PostgreSQL operation failed")
        return result.stdout.strip()

    def inventory(self, now, apply):
        for line in self.query("""
            SELECT json_build_array(oid::bigint, datname, shobj_description(oid, 'pg_database'))
            FROM pg_database WHERE datdba=current_user::regrole AND datname LIKE 'ts_two_web_%';
        """).splitlines():
            oid, name, comment = json.loads(line)
            if not (match := DATABASE.fullmatch(name)):
                continue
            if comment is None:
                comment = MARKER + now.isoformat()
                if apply:
                    self.guarded(oid, name, f'''COMMENT ON DATABASE "{name}" IS '{comment}' ''')
            if not comment.startswith(MARKER):
                raise ValueError("Test-site database is missing its ownership marker")
            yield dict(kind="postgres", name=f"ts-two-web-next-{match[1]}-db", database=name, id=oid, modified=None,
                       created=dt.datetime.fromisoformat(comment[len(MARKER):]))

    def guarded(self, oid, name, command):
        if not DATABASE.fullmatch(name) or type(oid) is not int or oid <= 0:
            raise ValueError("Invalid test-site database identity")
        return self.query(f"""
            SELECT pg_advisory_lock(hashtextextended('{name}', 0));
            SELECT $drop${command}$drop$ FROM pg_database
            WHERE oid={oid} AND datname='{name}' AND datdba=current_user::regrole
            \\gexec
        """)

    def remove(self, item):
        name = item["database"]
        try:
            self.guarded(item["id"], name, f'DROP DATABASE "{name}" WITH (FORCE)')
            if not self.query(f"SELECT 1 FROM pg_database WHERE datname='{name}'"):
                self.query(f'DROP ROLE IF EXISTS "{name[:-3]}_runtime";')
                return True, "absent", {}
        except (RuntimeError, subprocess.TimeoutExpired):
            return False, "Postgres cleanup failed", {}
        return False, "database retained", {}

    def create(self, key):
        db = f"ts_two_web_{key}_db"
        if not DATABASE.fullmatch(db):
            raise ValueError("Invalid test-site key")
        runtime = db[:-3] + "_runtime"
        password = secrets.token_urlsafe(32)
        self.query(f"""
            SELECT pg_advisory_lock(hashtextextended('{db}', 0));
            CREATE DATABASE "{db}" TEMPLATE template0 ALLOW_CONNECTIONS false;
            REVOKE ALL ON DATABASE "{db}" FROM PUBLIC;
            COMMENT ON DATABASE "{db}" IS '{MARKER}{dt.datetime.now(dt.timezone.utc).isoformat()}';
            CREATE ROLE "{runtime}" LOGIN PASSWORD '{password}' NOINHERIT CONNECTION LIMIT 5;
            GRANT "{runtime}" TO CURRENT_USER WITH INHERIT TRUE;
            GRANT CONNECT, CREATE ON DATABASE "{db}" TO "{runtime}";
            ALTER DATABASE "{db}" ALLOW_CONNECTIONS true;
        """)
        self.query(f'GRANT USAGE, CREATE ON SCHEMA public TO "{runtime}"', database=db)
        return dict(host=HOST, port=5432, database=db, scheme="postgresql",
                    user=runtime + ".4vmu64sp52p4", password=password)
