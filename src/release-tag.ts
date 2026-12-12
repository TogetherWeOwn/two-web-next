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
