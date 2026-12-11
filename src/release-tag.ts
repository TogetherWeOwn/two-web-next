// Release identity for structured logs. The deploy workflows tag every
// Worker Version with the commit it was built from (staging: the bare
// 40-hex SHA; production: `<sha>-<run-id>-<run-attempt>`), and the
// `version_metadata` binding (`CF_VERSION_METADATA`) exposes that tag at
// runtime. Parsing accepts only those two shapes and emits only the
// 40-hex component, so an arbitrary manual tag can never reach a log line
// (or, via src/up-revision.ts, a public body).
//
// The parsed fields are cached per isolate: a Worker Version cannot change
// under a running isolate, so the first request or queue batch that seeds
// the cache (src/request-log.ts, src/jobs/worker.ts) fixes it for the
// isolate's lifetime. Alert emitters read the cache (src/alerts.ts) rather
// than threading env through every call site.
export type ReleaseFields = {
  build_sha: string | null;
  release: string | null;
  worker_version_id?: string;
};

export type VersionMetadata = { id?: unknown; tag?: unknown } | null | undefined;

const VERSION_TAG = /^([0-9a-f]{40})(?:-\d+-\d+)?$/;

export function buildShaFromTag(tag: unknown): string | null {
  if (typeof tag !== "string") return null;
  return VERSION_TAG.exec(tag)?.[1] ?? null;
}

export function releaseFields(meta: VersionMetadata): ReleaseFields {
  const sha = buildShaFromTag(meta?.tag);
  const id = meta?.id;
  const valid = typeof id === "string" && /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(id);
  return { build_sha: sha, release: sha, ...(valid ? { worker_version_id: id } : {}) };
}

let current: ReleaseFields = { build_sha: null, release: null };

export function setReleaseMetadata(meta: VersionMetadata): void {
  current = releaseFields(meta);
}

export function currentReleaseFields(): ReleaseFields {
  return current;
}

export function __resetReleaseForTests(): void {
  current = { build_sha: null, release: null };
}
