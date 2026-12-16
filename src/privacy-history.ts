import "./privacy-content";

export type PublishedPolicyVersion = {
  readonly id: string;
  readonly version: number;
  readonly sourcePath: string;
  readonly sourceCommit: string;
  readonly href: string;
};

export const PREVIOUS_PUBLISHED_POLICIES: readonly PublishedPolicyVersion[] = [
  {
    id: "v15",
    version: 15,
    sourcePath: "content/privacy-policy-v15.md",
    sourceCommit: "96db3f918a3fce6dba2c447b0a8ba094ebf39631",
    href: "https://github.com/TogetherWeOwn/two-web-next/blob/96db3f918a3fce6dba2c447b0a8ba094ebf39631/content/privacy-policy-v15.md",
  },
  {
    id: "v14",
    version: 14,
    sourcePath: "content/privacy-policy-v14.md",
    sourceCommit: "b9aca7d3649203615be91bfaafc7965ae11b66f4",
    href: "https://github.com/TogetherWeOwn/two-web-next/blob/b9aca7d3649203615be91bfaafc7965ae11b66f4/content/privacy-policy-v14.md",
  },
  {
    id: "v13",
    version: 13,
    sourcePath: "content/privacy-policy-v13.md",
    sourceCommit: "ccd4ecb5e5437c743812a421681f25ce91e8a8b7",
    href: "https://github.com/TogetherWeOwn/two-web-next/blob/ccd4ecb5e5437c743812a421681f25ce91e8a8b7/content/privacy-policy-v13.md",
  },
  {
    id: "v12",
    version: 12,
    sourcePath: "content/privacy-policy-v12.md",
    sourceCommit: "566c7eb9bab72e2632b33a3220be29418e8bd29f",
    href: "https://github.com/TogetherWeOwn/two-web-next/blob/566c7eb9bab72e2632b33a3220be29418e8bd29f/content/privacy-policy-v12.md",
  },
  {
    id: "v11",
    version: 11,
    sourcePath: "content/privacy-policy-v11.md",
    sourceCommit: "11f3150857572ffc6d6cc6c57fe957acc9881475",
    href: "https://github.com/TogetherWeOwn/two-web-next/blob/11f3150857572ffc6d6cc6c57fe957acc9881475/content/privacy-policy-v11.md",
  },
  {
    id: "v9",
    version: 9,
    sourcePath: "content/privacy-policy-v9.md",
    sourceCommit: "7e1094e200b8e96a5d1be25f7f34307a161d904c",
    href: "https://github.com/TogetherWeOwn/two-web-next/blob/7e1094e200b8e96a5d1be25f7f34307a161d904c/content/privacy-policy-v9.md",
  },
  {
    id: "v8",
    version: 8,
    sourcePath: "content/privacy-policy-v8.md",
    sourceCommit: "c38ba12503dda028ae89b60d5de3367e3dd323b5",
    href: "https://github.com/TogetherWeOwn/two-web-next/blob/c38ba12503dda028ae89b60d5de3367e3dd323b5/content/privacy-policy-v8.md",
  },
  {
    id: "v6",
    version: 6,
    sourcePath: "content/privacy-policy-v6.md",
    sourceCommit: "c7d10e68af4561c2878781a3655862c517a6de6f",
    href: "https://github.com/TogetherWeOwn/two-web-next/blob/c7d10e68af4561c2878781a3655862c517a6de6f/content/privacy-policy-v6.md",
  },
  {
    id: "v5",
    version: 5,
    sourcePath: "content/privacy-policy-v5.md",
    sourceCommit: "1846a6f2fbf2c956b07f72fb8c0eee76cb92c0ad",
    href: "https://github.com/TogetherWeOwn/two-web-next/blob/1846a6f2fbf2c956b07f72fb8c0eee76cb92c0ad/content/privacy-policy-v5.md",
  },
];

export type PublishedPolicyTargetCheck =
  | { readonly ok: true; readonly target: PublishedPolicyVersion }
  | {
      readonly ok: false;
      readonly code: "unknown_policy_version";
      readonly retryable: false;
      readonly next_action: string;
    };

const UNKNOWN_TARGET_NEXT_ACTION =
  "Unknown previous-policy version. Open /privacy and follow one of its listed previous published versions, or stay on the current policy.";

export function checkPublishedPolicyTarget(id: string): PublishedPolicyTargetCheck {
  const target = PREVIOUS_PUBLISHED_POLICIES.find((entry) => entry.id === id);
  if (target !== undefined) return { ok: true, target };
  return {
    ok: false,
    code: "unknown_policy_version",
    retryable: false,
    next_action: UNKNOWN_TARGET_NEXT_ACTION,
  };
}
