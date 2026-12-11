// Previously published privacy policy versions (U3/M257).
//
// The current policy selects content/privacy-policy-vN.md through POLICY_FILE /
// POLICY_VERSION in src/privacy.ts, and src/privacy-content.ts is its generated
// bundle copy (regen command at the top of that file). This module is the one
// metadata authority for *earlier* versions that members actually received as
// production policy. The Hono screen (src/screens/privacy.tsx), the Kit page
// (web/src/routes/privacy/+page.svelte) and the machine-readable alternate
// (mdPrivacy in src/ai-friendly/md.ts) all render from it, so the three lists
// cannot drift apart. No old policy body is bundled or imported here — entries
// link out to immutable public source snapshots, and the request path performs
// zero reads of any kind.
//
// Publication evidence for v14: production run 47756869586 deployed
// 2d32d0f3fe1b6400190577dcb8bc078e015c2d89, whose selector picks v14, and
// release v2026.1208.0-nightly.610 targets the same SHA. Its source blob
// (fa03354ec09a8ca36df70a1217139e7a2786965e) matches the v14 selector commit
// below. The live Markdown identified Version 14 on 2026-12-11.
//
// Publication evidence for v12: production release v2026.1202.0 points to
// 3ea09cf0ebd867b6931b245b3c072902f78cc266. The live HTML and Markdown
// identified Version 12, and its source blob (ae551543b0c42106bcb7ffe3f946a44f5e45feae)
// matches the v12 selector commit below.
//
// Publication evidence for v11: production release v2026.1201.1 points to
// a02518592dd112dd5111b8a3fc46e9af38138a5d. The live HTML and Markdown
// identified Version 11, and its source blob (86a454a1b8387c7ac20442075fe09ba3ee7bb311)
// matches the v11 selector commit below.
//
// Publication evidence for v9: production run 46219594027 promoted d9cd170d4
// to 100%. Its v9 source blob (bd808c7fca3d534d1139e6fddb9693404913f5e4)
// matches the selector commit below. The public Markdown route served Version 9.
//
// Publication evidence for v8: production run 46177961072 and release
// v2026.1128.0 used c9351182809e36fe887382839e5a33da2d2fa2c1, whose selector
// picks v8. Its source blob (58501a96332125cc891deb98384be1640e5734c4) matches
// the v8 selector commit below. The public Markdown route served Version 8.
//
// Publication evidence for v6: production deploy and release v2026.1115.0
// (actions run 43671079084, 2026-11-15) both used
// 57f1abbc25d0b39a77d83b46eb8b803b0249bb66, whose selector picks v6. Its policy
// source blob (9b9fa33f5a25302846a69763579b20264501a230) matches the first
// v6 selector commit below, whose public source was read without authentication.
//
// Publication evidence for v5: the production
// promotion job (actions run 39189509996, 2026-10-19) binds deployment and
// release to the same preflight SHA; public release v1.0.0 targets
// 754b10b39e2b52467240c9f29d5f8c8d85eefd33, whose selector picks v5; that v5
// source blob (77d7b1c75f5b9f0df93971facaec890ab4eddd75) is identical to the
// first v5 selector commit below, whose public blob URL was read without
// authentication. v1-v4 are production-unverified (tracked file, lower number,
// staging deploy or draft announcement is not publication evidence). Version 7
// was an unpublished draft.
//
// Maintainer note: add an entry only with fresh production-publication
// evidence (deploy/release/SHA linkage back to a served policy body), a full
// 40-hex sourceCommit, and a verified full-SHA public blob href that reads
// without authentication. Never list the current or a future version here,
// and never guess a URL — report an unreachable target instead of publishing
// it. Keep entries newest-first; the stable id is always `v${version}`.

// Place the active policy by the FAQ and rules in the Worker bundle so gzip
// can reuse their shared text within its compression window.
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

// Fixed remediation, never the caller's input echoed back: oversized or
// hostile ids still serialize to a bounded failure without any network.
const UNKNOWN_TARGET_NEXT_ACTION =
  "Unknown previous-policy version. Open /privacy and follow one of its listed previous published versions, or stay on the current policy.";

/** Local lookup over the previous-published catalog: current, future and unverified ids are not historical targets. */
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
