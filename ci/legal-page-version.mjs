import assert from "node:assert/strict";

// Pages before policy 17 show the version in a visible line. Later pages carry an invisible marker.
// A release and its rollback can meet either, so every check accepts both.
const FORMATS = {
  "/privacy": [
    />\s*Version ([1-9]\d{0,5}), current policy\s*</g,
    /<meta name="two-policy-version" content="([1-9]\d{0,5})"/g,
  ],
  "/privacy.md": [
    /^Version ([1-9]\d{0,5})\r?$/gm,
    /^<!-- two-policy-version: ([1-9]\d{0,5}) -->\r?$/gm,
  ],
  "/terms": [
    />Version ([1-9]\d{0,5}) — Effective /g,
    /<meta name="two-terms-version" content="([1-9]\d{0,5})"/g,
  ],
  "/terms.md": [
    /^Version ([1-9]\d{0,5}) — Effective /gm,
    /^<!-- two-terms-version: ([1-9]\d{0,5}) -->\r?$/gm,
  ],
};

export function publishedVersion(path, body) {
  const versions = FORMATS[path].flatMap((format) =>
    [...body.matchAll(format)].map(([, version]) => Number(version)),
  );
  assert.equal(versions.length, 1, `${path} must report one published version`);
  return versions[0];
}
