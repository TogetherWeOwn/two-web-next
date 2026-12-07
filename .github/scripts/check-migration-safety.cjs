// Production deploys run on every merge and apply migrations before the new code
// serves, so the version still live must keep working against the new schema and
// a failed deploy must be able to roll back. A migration that drops or renames a
// table or column, or adds a NOT NULL column with no default, breaks one of those.
// Do those in two releases (expand, then contract) and mark the contracting
// migration with a `-- contract: <what stopped using it>` comment.
const { execFileSync } = require("node:child_process");
const { readFileSync } = require("node:fs");

const withoutComments = (sql) => sql.replace(/--[^\n]*/g, "").replace(/\/\*[\s\S]*?\*\//g, "");

function violations(sql) {
  if (/^[ \t]*--[ \t]*contract:[ \t]*\S/im.test(sql)) return [];
  const found = [];
  const body = withoutComments(sql);
  if (
    /\bDROP\s+(?:TABLE|COLUMN)\b/i.test(body) ||
    /\bALTER\s+TABLE\b[^;]*?,\s*DROP\s+(?!CONSTRAINT\b|DEFAULT\b|NOT\b|IDENTITY\b|EXPRESSION\b)/i.test(body) ||
    /\bALTER\s+TABLE\b[^;]*?\bDROP\s+(?!CONSTRAINT\b|DEFAULT\b|NOT\b|IDENTITY\b|EXPRESSION\b|COLUMN\b|TABLE\b)/i.test(body)
  )
    found.push("drops a table or column");
  if (/\bALTER\s+TABLE\b[^;]*?\bRENAME\s+(?:TO|COLUMN)\b/i.test(body))
    found.push("renames a table or column");
  if (/\bALTER\s+COLUMN\b[^;]*?\bSET\s+NOT\s+NULL\b/i.test(body))
    found.push("adds NOT NULL to an existing column");
  if (/\bALTER\s+COLUMN\b[^;]*?\bTYPE\b/i.test(body)) found.push("changes a column type");
  const addColumn = /\bADD\s+COLUMN\s+(?:IF\s+NOT\s+EXISTS\s+)?(?:"[^"]+"|\w+)((?:[^;,]|,(?!\s*(?:ADD|DROP|ALTER|RENAME)\b))*)/gi;
  for (const [, clause] of body.matchAll(addColumn)) {
    if (/\bNOT\s+NULL\b/i.test(clause) && !/\bDEFAULT\b/i.test(clause))
      found.push("adds a NOT NULL column without a default");
  }
  return found;
}

function changedMigrations(base) {
  return execFileSync(
    "git",
    ["diff", "--name-only", "--diff-filter=AM", base, "HEAD", "--", "drizzle/*.sql"],
    { encoding: "utf8" },
  )
    .split("\n")
    .filter(Boolean);
}

if (require.main === module) {
  const failures = changedMigrations(process.argv[2] ?? "HEAD^1").flatMap((file) =>
    violations(readFileSync(file, "utf8")).map((reason) => `${file}: ${reason}`),
  );
  if (failures.length > 0) {
    console.error(`Migrations are not rollback-safe:\n${failures.join("\n")}`);
    console.error("Expand now and contract in a later release (docs/db-migrations.md).");
    process.exit(1);
  }
  console.log("Changed migrations are rollback-safe.");
}

module.exports = { violations };
