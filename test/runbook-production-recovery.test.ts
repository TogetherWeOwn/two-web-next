import { readFileSync } from "node:fs";
import { URL } from "node:url";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";

const read = (path: string) => readFileSync(new URL(`../${path}`, import.meta.url), "utf8");
const runbook = read("docs/runbook.md");
const release = read("docs/operations/03_release.md");
const workflow = parse(read(".github/workflows/deploy-production.yml"));

function section(heading: string, text = runbook) {
  const lines = text.split("\n");
  const start = lines.indexOf(heading);
  expect(start, heading).toBeGreaterThanOrEqual(0);
  const level = heading.split(" ")[0]!.length;
  const length = lines
    .slice(start + 1)
    .findIndex((line) => /^#+ /.test(line) && line.split(" ")[0]!.length <= level);
  return lines.slice(start, length < 0 ? undefined : start + 1 + length).join("\n");
}

function inOrder(text: string, parts: string[]) {
  let from = 0;
  for (const part of parts) {
    const at = text.indexOf(part, from);
    expect(at, `"${part}" is missing or out of order`).toBeGreaterThanOrEqual(0);
    from = at + part.length;
  }
}

const clearLink = "#clear-the-production-queue-before-recovery";
const verifyLink = "#verify-the-recovery";
const rollback = "scripts/rollback.sh production web <version-id>";
const clear = () => section("### Clear the production queue before recovery");
const outcomes = () => section("#### Check what each stopped run did");
const verify = () => section("#### Verify the recovery");
const live = () => section("#### Check the live version");
const flat = (text: string) => text.replace(/\s+/g, " ");

describe("production recovery steps", () => {
  it("name the lock the deploy workflow uses, and say a manual rollback is outside it", () => {
    expect(clear()).toContain(`\`${workflow.concurrency.group}\` lock`);
    expect(clear()).toMatch(/`scripts\/rollback.sh` runs outside it/);
    expect(clear()).toContain("actions/workflows/deploy-production.yml/runs");
    for (const paragraph of runbook.split("\n\n")) {
      if (paragraph.includes("production-worker-mutation")) {
        expect(paragraph).toMatch(/^Historical:/);
      }
    }
  });

  it("clear the waiting runs before the active one, then look again", () => {
    inOrder(clear(), [
      "Hold new runs",
      "List the runs",
      "Cancel the conflicting waiting runs first",
      "Deal with the active run",
      "Wait until every cancelled run is `completed`",
      "List the runs again",
      "You can roll back the Worker now",
      "#### Check what each stopped run did",
    ]);
    expect(clear()).toMatch(
      /Before a rollback or an urgent fix, cancel every waiting deploy and attach/,
    );
    expect(clear()).toMatch(/Before you rely on a detach, cancel every waiting attach/);
    expect(clear()).toMatch(/If you only need a detach, leave an active deploy alone/);
  });

  it("quote progress lines the deploy prints, in the order it prints them", () => {
    const deploy = read("scripts/deploy.sh");
    const migrate = read("ci/db-migrate.mjs");
    inOrder(clear(), [
      "Post-check: zero pending web migrations.",
      "promoting <new> over <previous>",
      "two-web-next-production serves <version> at 100%",
    ]);
    inOrder(outcomes(), [
      "Web migrations: production / apply",
      "Post-check: zero pending web migrations.",
    ]);
    expect(migrate).toContain("Web migrations: ${config.target} / ${mode}");
    inOrder(migrate, ["client.begin(apply)", "Post-check: zero pending web migrations."]);
    inOrder(deploy, [
      'worker="two-web-next-production"',
      "ci/db-migrate.mjs apply",
      'echo "promoting $new over $prev"',
      "wrangler versions deploy",
      'echo "$worker serves $new at 100%"',
      "wrangler deploy --config tail/",
      "ci/web-release.mjs jobs production",
      "wrangler versions deploy --config wrangler.jobs.jsonc",
      "wrangler triggers deploy --config wrangler.jobs.jsonc",
    ]);
  });

  it("never cancel on purpose between the deploy step starting and the post-check line", () => {
    const step = workflow.jobs.deploy_production.steps.find((each: { run?: string }) =>
      each.run?.includes("scripts/deploy.sh"),
    ).name;
    const rows = clear()
      .split("\n")
      .filter((line) => line.trim().startsWith("| Deploy,"));
    expect(rows).toHaveLength(4);
    expect(rows[0]).toContain(`\`${step}\` step not started | Cancel it.`);
    expect(rows[0]).toContain("can still start before the cancel takes effect");
    expect(rows[1]).toMatch(/step started, no `Post-check: .+` line yet \| Do not cancel\./);
    expect(runbook).not.toContain("Nothing in production has changed");
  });

  it("judge a stopped run by its final evidence, and call the rest uncertain", () => {
    const text = outcomes().replace(/\s+/g, " ");
    expect(text).toContain(
      "was cancelled, failed or lost, including runs that were waiting and manual runs of unknown type",
    );
    expect(text).toContain("What you saw before the cancel is not evidence");
    expect(text).toContain("gh run view <run-id> --attempt <attempt> --json");
    expect(text).toContain("gh run view <run-id> --attempt <attempt> --log");
    const verdicts = outcomes()
      .split("\n")
      .filter((line) => line.startsWith("| "))
      .slice(2)
      .map((line) => line.split(" | ")[1]!.split(".")[0]);
    expect(verdicts).toEqual([
      "Never started",
      "Transaction finished",
      "Nothing to apply",
      "Stopped before apply",
      "**Uncertain",
    ]);
    expect(text).toContain("This does not prove that the schema changed");
    expect(text).toMatch(
      /Anything else: .*without the post-check line.*cancelled before the apply/,
    );
    expect(text).toMatch(/missing or incomplete job record or log \| \*\*Uncertain/);
  });

  it("hold merges, reruns and deploys until no migration is uncertain, but allow a rollback", () => {
    const text = outcomes().replace(/\s+/g, " ");
    expect(clear()).toMatch(/pause merges to `main`, manual dispatches and\s+reruns/);
    expect(text).toMatch(
      /Keep the hold: no merge, rerun or manual deploy, .* read the migration ledger/,
    );
    expect(text).toContain("You can still roll back the Worker");
    expect(verify().replace(/\s+/g, " ")).toMatch(
      /List the runs once more, then end the hold,\*\* but only when .* is still uncertain\. .*All of them apply before you merge an urgent fix/,
    );
  });

  it("list old, rerun and already finished runs, not only the recent unfinished ones", () => {
    expect(clear()).toContain("gh api --paginate");
    expect(clear()).toContain('.status != "completed" or .updated_at >= env.since');
    expect(clear()).not.toContain("--limit");
    expect(clear()).toMatch(
      /not in your notes, go back to step 3, even if it is already `completed`/,
    );
    expect(verify()).toMatch(/not in your notes, even a `completed` one, clear the queue/);
  });

  it("send every production rollback through the queue check first and verification after", () => {
    const badDeploy = runbook.split("**Bad deploy.**")[1]!.split("\n### ")[0]!;
    const production = section("#### Production");
    const merge = section("### Roll back a merge", release);
    for (const text of [badDeploy, production, merge]) {
      inOrder(text.replace(/\s+/g, " "), [clearLink, rollback, verifyLink]);
    }
    inOrder(section("#### Emergency stop"), [clearLink, "](#production)", verifyLink]);
  });

  it("do not let a successful detach stand as proof while an attach waits", () => {
    const privacy = section("### Privacy document edge route");
    expect(privacy).toContain("A successful detach does not stop a later attach");
    expect(privacy).toContain(clearLink);
    expect(privacy).toContain(verifyLink);
  });

  it("check the live version, the route and the queue after recovery", () => {
    const edge = JSON.parse(read("edge/wrangler.privacy.jsonc")).name;
    expect(verify()).toContain("List the runs again");
    expect(verify()).toContain("(#check-the-live-version)");
    expect(live()).toContain("wrangler deployments status --name two-web-next-production");
    expect(live()).toContain("--expected-version-id <version-id>");
    expect(read("bin/smoke.mjs")).toContain('"--expected-version-id"');
    expect(verify()).toContain("node ci/privacy-edge-smoke.mjs detached");
    expect(verify()).toContain(`wrangler deployments list --name ${edge}`);
  });

  it("check for a split after a stopped deploy and before an urgent fix, without a rollback", () => {
    expect(flat(live())).toMatch(
      /after any deploy that could have started was cancelled, failed or lost, and before you merge an urgent fix, even if you did not roll back/,
    );
    const afterPostCheck = clear()
      .split("\n")
      .find((line) => line.includes("after the post-check line and before"));
    expect(afterPostCheck).toContain(
      "(#check-the-live-version), even if you do not plan a rollback",
    );
    const badDeploy = runbook.split("**Bad deploy.**")[1]!.split("\n### ")[0]!;
    inOrder(flat(badDeploy), [
      "To fix forward",
      "without a rollback",
      "(#check-the-live-version)",
      "then merge a fix",
    ]);
    expect(section("### Roll back a merge", release)).toContain("#check-the-live-version");
    expect(flat(verify())).toMatch(
      /end the hold,\*\* but only when .*one known version serves 100%/,
    );
  });

  it("restore a split, let a known single version fix forward, and hold on anything unknown", () => {
    const rows = live()
      .split("\n")
      .filter((line) => line.startsWith("| "))
      .slice(2);
    expect(rows).toHaveLength(3);
    expect(rows[0]).toMatch(/One version at 100%, and you know which.*do not need a rollback/);
    expect(rows[1]).toMatch(/More than one version \| Do not merge, rerun or deploy\. Restore/);
    expect(rows[1]).toContain(rollback);
    expect(rows[1]).toContain("start this check again");
    expect(rows[2]).toMatch(/command fails.*trusted target \| Keep the hold and escalate/);
    expect(flat(live())).toContain("does not end the ledger stop");
  });

  it("let only a detach alone skip the live version, and keep its other release checks", () => {
    const steps = flat(verify()).split(/ (?=[1-4]\. \*\*)/);
    expect(steps).toHaveLength(5);
    const [, , step2, , step4] = steps;
    expect(step2).toMatch(/The only exception is a detach alone/);
    for (const condition of [
      "you did not roll back",
      "you are not about to merge an urgent fix",
      "no deploy in your list was cancelled, failed or lost",
    ]) {
      expect(step2).toContain(condition);
    }
    inOrder(step4!, [
      "nothing new is in the list",
      "every check above passed",
      "one known version serves 100%",
      "is still uncertain",
      "For a detach alone, as step 2 defines it, leave out only the 100% condition",
      "All of them apply before you merge an urgent fix",
    ]);
  });

  it("call the automatic rollback an attempt, and check before a fix or a revert", () => {
    expect(read("scripts/deploy.sh")).toContain(
      'if ! timeout 300 node ci/web-release.mjs back production "$release"; then\n' +
        '      echo "The rollback failed. Traffic can be split between $prev and $NEW_VERSION." >&2\n' +
        '      echo "Outside the workflow, run: node ci/web-release.mjs recover production $commit --wait" >&2\n' +
        "    fi",
    );
    const merge = flat(section("### Roll back a merge", release));
    const deploys = flat(section("## The deploy", release));
    const migrated = flat(runbook.split("After a deploy that migrated,")[1]!.split("\n### ")[0]!);
    for (const text of [merge, deploys, migrated]) {
      expect(text).toMatch(/tries to (put|restore) the previous/);
      expect(text).toMatch(/can fail/);
      expect(text).not.toMatch(/already restored the previous|version back by itself/);
    }
    inOrder(merge, [
      "make the checks in step 3 before you merge",
      clearLink,
      "Clear the queue as in step 2",
      "#check-the-live-version",
      "Then merge a fix or a revert",
    ]);
    expect(deploys).toContain("(#roll-back-a-merge) before you merge");
    inOrder(migrated, [clearLink, "(#check-the-live-version)", "Then fix forward by merging"]);
  });

  it("never promise that a failed deploy restored the previous version, or say to rerun it", () => {
    for (const text of [flat(runbook), flat(release)]) {
      expect(text).not.toMatch(
        /roll(s|ing) back (on its own|by itself)|restores the version that was live|leaves the previous version live|re-?run the failed run|(after a failed run|deployed last), dispatch|or after a failed run\./i,
      );
    }
    const deploy = read("scripts/deploy.sh");
    inOrder(deploy, ["trap rollback EXIT", "for pct in", "trap - EXIT INT TERM\n  echo", "tail/"]);
    const pointer = flat(section("## Deploy and record the rollback pointer"));
    expect(pointer).toContain("can fail and leave traffic split or the new version live");
    expect(pointer).toMatch(
      /Tail or Jobs failure comes after the promotion, .* new web version stays/,
    );
    expect(flat(section("#### Production"))).toMatch(
      /tries to roll back, .*#check-the-live-version/,
    );
  });

  it("check before a retry, and never retry a bad main or an old run", () => {
    const retry = flat(runbook.split("**Retry or redeploy.**")[1]!.split("\n\n")[0]!);
    inOrder(retry, [
      "failed, cancelled or lost run, or when an older commit is live, first",
      clearLink,
      verifyLink,
      "can be a deliberate rollback",
      "only if `main` is known to be good and no recovery hold is in place",
      "operation=deploy",
      "merge the fix or the revert instead",
      "Do not rerun the old run",
    ]);
    expect(runbook.split("**Retry or redeploy.**")[0]).not.toContain("operation=deploy");
    const failed = section("## Recovering", release)
      .split("\n")
      .find((line) => line.startsWith("- A failed deploy"));
    inOrder(failed!, [
      "Do not re-run it",
      "(#roll-back-a-merge) first",
      "Then merge",
      "Retry or redeploy",
    ]);
  });

  it("quote the promotion guard, which runs before the migration", () => {
    const refusal =
      "refusing: latest production deployment is not a single-version 100% deployment";
    expect(live()).toContain(refusal);
    expect(read("ci/gradual-promote/gradual-promote.mjs")).toContain(refusal);
    inOrder(read("scripts/deploy.sh"), ["--capture-rollback-target", "ci/db-migrate.mjs apply"]);
  });

  it("find a trusted prior version from records the deploy really makes", () => {
    const pointer = flat(section("## Deploy and record the rollback pointer"));
    expect(pointer).not.toContain("rollback-version-id");
    inOrder(pointer, [
      "**Trusted prior version.** Use the version ID you recorded before the deploy",
      "promoting <new> over <previous>",
      "`<commit>-<run-id>-<attempt>`",
      "must have concluded `success`",
      "serves <previous> at 100%",
      "Keep the hold and escalate. Do not guess.",
    ]);
    expect(read("scripts/deploy.sh")).toContain(
      'tag="${commit}-${GITHUB_RUN_ID:-local}-${GITHUB_RUN_ATTEMPT:-1}"',
    );
  });

  it("link only to headings that exist", () => {
    const slugs = (text: string) =>
      new Set(
        [...text.matchAll(/^#+ (.+)$/gm)].map(([, title]) =>
          title!
            .toLowerCase()
            .replace(/[^\p{L}\p{N}\s_-]/gu, "")
            .replaceAll(" ", "-"),
        ),
      );
    const known = slugs(runbook);
    const links = [
      ...[...runbook.matchAll(/\]\(#([^)]+)\)/g)],
      ...[...release.matchAll(/\]\(\.\.\/runbook\.md#([^)]+)\)/g)],
    ].map((match) => match[1]!);
    expect(links.filter((link) => !known.has(link))).toEqual([]);
  });
});
