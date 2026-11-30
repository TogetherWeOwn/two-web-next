import assert from "node:assert/strict";
import { isDeepStrictEqual } from "node:util";

export function versionBindings(version) {
  const bindings = version?.resources?.bindings;
  assert.ok(Array.isArray(bindings), "Missing Worker version bindings");
  const byName = new Map(bindings.map((binding) => [binding?.name, binding]));
  assert.ok(byName.size === bindings.length && !byName.has(undefined), "Invalid Worker bindings");
  return byName;
}

export function verifyEquivalentVersion(reference, candidate, { addedSecrets = [] } = {}) {
  const before = reference?.resources;
  const after = candidate?.resources;
  const etag = before?.script?.etag;
  assert.ok(etag && etag === after?.script?.etag, "Worker script ETags differ");
  const sameRuntime = isDeepStrictEqual(before.script_runtime, after.script_runtime);
  assert.ok(before.script_runtime && sameRuntime, "Worker runtime metadata differs");
  const expected = versionBindings(reference);
  for (const name of addedSecrets) {
    if (!expected.has(name)) expected.set(name, { name, type: "secret_text" });
    const binding = expected.get(name);
    assert.equal(binding.type, "secret_text", "Secret would replace a non-secret binding");
  }
  const sameBindings = isDeepStrictEqual(expected, versionBindings(candidate));
  assert.ok(sameBindings, "Worker binding metadata differs");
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
