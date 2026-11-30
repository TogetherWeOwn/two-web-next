import assert from "node:assert/strict";
import { isDeepStrictEqual } from "node:util";

export function versionBindings(version) {
  const bindings = version?.resources?.bindings;
  assert.ok(Array.isArray(bindings), "Missing Worker version bindings");
  const byName = new Map(bindings.map((binding) => [binding?.name, binding]));
  assert.ok(byName.size === bindings.length && !byName.has(undefined), "Invalid Worker bindings");
  return byName;
}

// Compare Cloudflare metadata without printing binding values.
export function verifyEquivalentVersion(reference, candidate, { addedSecrets = [] } = {}) {
  const before = reference?.resources;
  const after = candidate?.resources;
  assert.ok(
    before?.script?.etag && before.script.etag === after?.script?.etag,
    "Worker script ETags differ",
  );
  assert.ok(
    before.script_runtime && isDeepStrictEqual(before.script_runtime, after.script_runtime),
    "Worker runtime metadata differs",
  );
  const expected = versionBindings(reference);
  for (const name of addedSecrets) {
    if (!expected.has(name)) expected.set(name, { name, type: "secret_text" });
    assert.equal(
      expected.get(name).type,
      "secret_text",
      "Secret would replace a non-secret binding",
    );
  }
  assert.ok(
    isDeepStrictEqual(expected, versionBindings(candidate)),
    "Worker binding metadata differs",
  );
}

export function verifySecretSuccessor(reference, candidate) {
  const annotations = candidate?.annotations;
  assert.ok(
    annotations?.["workers/triggered_by"] === "secret" &&
      !annotations["workers/tag"] &&
      !annotations["workers/message"],
    "Worker version is not an untagged secret update",
  );
  const original = versionBindings(reference);
  const addedSecrets = [...versionBindings(candidate)]
    .filter(([name, binding]) => binding.type === "secret_text" && !original.has(name))
    .map(([name]) => name);
  verifyEquivalentVersion(reference, candidate, { addedSecrets });
}
