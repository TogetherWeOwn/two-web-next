import { describe, expect, it } from "vitest";
import {
  classifyWorkerProbe,
  findTlsClients,
  KNOWN_PY_CLIENTS,
  parseTrace,
} from "../ci/pqc-release-check.mjs";

const echo = (groups, shares) => ({
  status: 200,
  tls: {
    extensions: [
      { name: "supported_groups (10)", supported_groups: groups },
      { name: "key_share (51)", shared_keys: shares.map((g) => ({ [g]: "00" })) },
    ],
  },
});

describe("pqc release check", () => {
  it("parses the trace body", () => {
    expect(parseTrace("h=x\nkex=X25519MLKEM768\ntls=TLSv1.3\n")).toMatchObject({
      kex: "X25519MLKEM768",
      tls: "TLSv1.3",
    });
  });

  it("accepts a hybrid group offered without a hybrid key share as supported", () => {
    const r = classifyWorkerProbe({
      trace: { status: 200, body: "kex=unknown\n" },
      echo: echo(["X25519 (29)", "X25519MLKEM768 (4588)"], ["X25519 (29)"]),
    });
    expect(r).toMatchObject({ ok: true, kex: "unknown", mode: "supported" });
  });

  it("reports a negotiated PQ kex from the trace", () => {
    expect(
      classifyWorkerProbe({
        trace: { status: 200, body: "kex=X25519MLKEM768\n" },
        echo: { error: "down" },
      }),
    ).toMatchObject({
      ok: true,
      mode: "negotiated",
    });
  });

  it("fails a classic-only fetch and an inconclusive probe", () => {
    expect(
      classifyWorkerProbe({
        trace: { status: 200, body: "kex=X25519\n" },
        echo: echo(["X25519 (29)"], ["X25519 (29)"]),
      }),
    ).toMatchObject({
      ok: false,
      mode: "classic-only",
    });
    expect(classifyWorkerProbe({ trace: { error: "x" }, echo: { error: "y" } }).ok).toBe(false);
  });

  it("ignores non-200 evidence, other hybrid groups and malformed echoes", () => {
    const fail = (probe) => expect(classifyWorkerProbe(probe).ok).toBe(false);
    fail({ trace: { status: 503, body: "kex=X25519MLKEM768\n" } });
    fail({ echo: { ...echo(["X25519MLKEM768 (4588)"], []), status: 500 } });
    fail({ echo: echo(["SecP256r1MLKEM768 (4587)", "X25519Kyber768 (25497)"], []) });
    fail({ trace: { status: 200, body: "kex=X25519MLKEM768x\n" } });
    fail({ echo: { status: 200, tls: { extensions: "x" } } });
    fail({ echo: { status: 200, tls: { extensions: [null, { shared_keys: [null] }] } } });
    fail({
      echo: {
        status: 200,
        tls: { extensions: [{ supported_groups: [["X25519MLKEM768 (4588)"]] }] },
      },
    });
  });

  it("flags Rust crates, Python containers and new Python network clients", () => {
    const files = {
      "crates/x/Cargo.toml": "",
      "src/lib.rs": "",
      "ops/Dockerfile": "FROM python:3.12-slim\n",
      "web/Dockerfile": "FROM node:24\n",
      "ops/Containerfile.build": "FROM --platform=$BUILDPLATFORM docker.io/library/python:3.12\n",
      "tools/fetch.py": "import requests\n",
      "tools/pure.py": "import json\nfrom urllib.parse import urlencode  # no requests here\n",
      "tools/paren.py": "from urllib import (\n    parse,\n    request,\n)\n",
      "tools/semi.py": "import json, \\\n  requests; x = 1\n",
      "tools/ws.py": "import websockets\n",
      "tools/cont.py": "from urllib \\\n  import request\n",
      "ops/Dockerfile.arg": "ARG BASE_IMAGE=python:3.12-slim\nFROM ${BASE_IMAGE}\n",
      "ops/Dockerfile.split":
        "FROM --platform=$BUILDPLATFORM \\\n  docker.io/library/python:3.12\n",
      "node_modules/a/Cargo.toml": "",
      ...Object.fromEntries([...KNOWN_PY_CLIENTS.keys()].map((f) => [f, "import psycopg2\n"])),
    };
    const found = findTlsClients(Object.keys(files), (f) => files[f]).map((f) => f.file);
    expect(found).toEqual([
      "crates/x/Cargo.toml",
      "src/lib.rs",
      "ops/Dockerfile",
      "ops/Containerfile.build",
      "tools/fetch.py",
      "tools/paren.py",
      "tools/semi.py",
      "tools/ws.py",
      "tools/cont.py",
      "ops/Dockerfile.arg",
      "ops/Dockerfile.split",
    ]);
  });
});
