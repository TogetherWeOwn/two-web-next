import { defineConfig, type CodeRabbitContext } from "@coderabbitai/config";

const UNGATED_AUTHORS = new Set(["OWNER", "MEMBER", "COLLABORATOR"]);
const isGated = ({ pr }: CodeRabbitContext) => !UNGATED_AUTHORS.has(pr?.authorAssociation ?? "");

const DOC_RULES = [
  {
    files: "docs/architecture.md",
    applyTo: "**/*",
    instructions:
      "Hold changed code to the architectural boundaries in docs/architecture.md.",
  },
  {
    files: "docs/threat-model.md",
    applyTo: "{src,web/src,edge}/**",
    instructions:
      "Hold changed code to the trust boundaries in docs/threat-model.md.",
  },
  {
    files: "docs/db-migrations.md",
    applyTo: "{drizzle,sql}/**",
    instructions:
      "Hold changed migrations to the rules in docs/db-migrations.md.",
  },
  {
    files: "AGENTS.md",
    applyTo: "docs/internals/**/*.md",
    instructions:
      "Hold internal doc edits to the Documentation rules in AGENTS.md: keep only durable architectural decisions, trust boundaries, conventions, and cross-cutting traps. Flag single-feature walkthroughs, field/method catalogs, exact constants/timeouts/migration numbers, and PR appends.",
  },
] as const;

export default defineConfig((ctx) => ({
  reviews: {
    high_level_summary: false,
    review_status: false,
    request_changes_workflow: false,
    allow_author_approval: !isGated(ctx),
    auto_review: {
      enabled: true,
    },
    pre_merge_checks: {
      docstrings: { mode: "off" },
      override_requested_reviewers_only: isGated(ctx),
    },
    path_filters: ["!**/package-lock.json", "!drizzle/meta/**", "!vendor/**"],
    path_instructions: DOC_RULES.map((rule) => ({
      path: "path" in rule ? rule.path : rule.applyTo,
      instructions: rule.instructions,
    })),
  },
  knowledge_base: {
    code_guidelines: {
      filePatterns: DOC_RULES.map(({ files, applyTo }) => ({ files, applyTo })),
    },
  },
}));
