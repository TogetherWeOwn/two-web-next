import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { checkMarkdownText, checkWranglerGuideEnv } from "../ci/check-wrangler-guide-env.mjs";

const repoRoot = resolve(import.meta.dirname, "..");
const scriptPath = resolve(repoRoot, "ci/check-wrangler-guide-env.mjs");
const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "wrangler-guide-env-"));
  tempDirs.push(dir);
  return dir;
}

function replaceOnce(text: string, target: string, replacement: string): string {
  const first = text.indexOf(target);
  expect(first, `missing target: ${target}`).toBeGreaterThanOrEqual(0);
  expect(text.indexOf(target, first + 1), `ambiguous target: ${target}`).toBe(-1);
  return text.slice(0, first) + replacement + text.slice(first + target.length);
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

describe("wrangler guide env guard", () => {
  it("passes cleanly on repository docs", () => {
    const result = checkWranglerGuideEnv(repoRoot);
    expect(result.errors).toEqual([]);
    expect(result.filesChecked).toBeGreaterThan(0);
    expect(result.commandsChecked).toBeGreaterThan(0);
  });

  const removalSites: Array<{
    name: string;
    file: string;
    target: string;
    replacement: string;
  }> = [
    {
      name: "1. runbook-alerts Tail deploy (#3838)",
      file: "docs/runbook-alerts.md",
      target: '`npx wrangler deploy --config tail/wrangler.jsonc --env=""`',
      replacement: "`npx wrangler deploy --config tail/wrangler.jsonc`",
    },
    {
      name: "2. runbook-alerts Tail secret put (#3838)",
      file: "docs/runbook-alerts.md",
      target:
        '`npx wrangler secret put OPS_ALERT_WEBHOOK_URL --config tail/wrangler.jsonc --env=""`',
      replacement: "`npx wrangler secret put OPS_ALERT_WEBHOOK_URL --config tail/wrangler.jsonc`",
    },
    {
      name: "3. runbook staging triggers deploy fallback (#3838)",
      file: "docs/runbook.md",
      target: '`npx --no-install wrangler triggers deploy --env=""`',
      replacement: "`npx --no-install wrangler triggers deploy`",
    },
    {
      name: "4. config ALERT_STOP_SECRET staging web (#3775)",
      file: "docs/config.md",
      target:
        '`wrangler secret put ALERT_STOP_SECRET --config web/wrangler.staging.jsonc --env=""`',
      replacement: "`wrangler secret put ALERT_STOP_SECRET --config web/wrangler.staging.jsonc`",
    },
    {
      name: "5. config SESSION_SECRET (#3775)",
      file: "docs/config.md",
      target: '`wrangler secret put SESSION_SECRET --config web/wrangler.staging.jsonc --env=""`',
      replacement: "`wrangler secret put SESSION_SECRET --config web/wrangler.staging.jsonc`",
    },
    {
      name: "6. config <NAME> (#3775)",
      file: "docs/config.md",
      target: '`wrangler secret put <NAME> --config web/wrangler.staging.jsonc --env=""`',
      replacement: "`wrangler secret put <NAME> --config web/wrangler.staging.jsonc`",
    },
    {
      name: "7. jobs-handoff wrapped secret put (#3775)",
      file: "docs/jobs-handoff.md",
      target: '`wrangler secret put --config\nwrangler.jobs.jsonc --env=""`',
      replacement: "`wrangler secret put --config\nwrangler.jobs.jsonc`",
    },
    {
      name: "8. jobs-handoff staging web triggers (#3775)",
      file: "docs/jobs-handoff.md",
      target:
        'npx --no-install wrangler triggers deploy --config web/wrangler.staging.jsonc --env=""',
      replacement: "npx --no-install wrangler triggers deploy --config web/wrangler.staging.jsonc",
    },
    {
      name: "9. jobs-handoff staging jobs status (#3775)",
      file: "docs/jobs-handoff.md",
      target: 'wrangler deployments status --env="" --name two-web-jobs',
      replacement: "wrangler deployments status",
    },
    {
      name: "10. runbook-alerts staging tail deploy (#3775)",
      file: "docs/runbook-alerts.md",
      target: '`npx wrangler deploy --config tail/wrangler.jsonc --env=""`',
      replacement: "`npx wrangler deploy --config tail/wrangler.jsonc`",
    },
  ];

  it.each(removalSites)("refuses removal at $name", ({ file, target, replacement }) => {
    const original = readFileSync(resolve(repoRoot, file), "utf8");
    expect(checkMarkdownText(original, file).errors).toEqual([]);
    const mutated = replaceOnce(original, target, replacement);
    expect(checkMarkdownText(mutated, file).errors).toHaveLength(1);
  });

  it.each(["-p", "--package"])("checks the Wrangler executable after npx %s", (option) => {
    const command = `npx ${option} wrangler wrangler deploy --config tail/wrangler.jsonc`;
    const refused = checkMarkdownText(`\`${command}\``, "fixture.md");
    expect(refused.commandsChecked).toBe(1);
    expect(refused.errors).toHaveLength(1);
    const allowed = checkMarkdownText(`\`${command} --env=staging\``, "fixture.md");
    expect(allowed.commandsChecked).toBe(1);
    expect(allowed.errors).toEqual([]);
  });

  it.each([
    ["JavaScript string", '~~~js\nconst note = "npx -p wrangler wrangler deploy";\n~~~'],
    ["quoted echo", '~~~sh\necho "npx -p wrangler wrangler deploy"\n~~~'],
    ["unquoted echo", "~~~sh\necho npx -p wrangler wrangler deploy\n~~~"],
    ["npx package with a different executable", "~~~sh\nnpx -p wrangler echo wrangler deploy\n~~~"],
    [
      "printed text with env",
      "~~~sh\nenv -u WRANGLER_CONFIG echo npx -p wrangler wrangler deploy\n~~~",
    ],
    ["printed text with command", "~~~sh\ncommand echo npx -p wrangler wrangler deploy\n~~~"],
    ["command lookup", "~~~sh\ncommand -v wrangler deploy\n~~~"],
    ["shell operand after option terminator", '~~~sh\nbash -- -c "wrangler deploy"\n~~~'],
    ["escaped substitution", '~~~sh\necho "result=\\$(npx -p wrangler wrangler deploy)"\n~~~'],
    ["printf", "~~~sh\nprintf '%s\\n' 'npx --package wrangler wrangler deploy'\n~~~"],
    ["literal heredoc", "~~~sh\ncat <<'EOF'\nnpx -p wrangler wrangler deploy\nEOF\n~~~"],
    [
      "literal heredoc substitution",
      "~~~sh\ncat <<-'EOF'\n\t$(npx -p wrangler wrangler deploy)\n\tEOF\n~~~",
    ],
  ])("ignores an inert %s example", (_, markdown) => {
    expect(checkMarkdownText(markdown, "guide.md")).toEqual({ commandsChecked: 0, errors: [] });
  });

  it.each([
    ['echo "$(wrangler deploy --config "tail/wrangler.jsonc")"', 1],
    ['echo "$(npx -p wrangler wrangler deploy --message "a ) inside the message")"', 1],
    ['echo "$(printf "%s" "$(wrangler deploy --config "tail/wrangler.jsonc")")"', 1],
    ['bash -c "wrangler deploy --env=stage$(date)"', 1],
    ["bash -c 'wrangler deploy --env=\"stage$(date)\"'", 1],
    ['bash -c "wrangler deploy --env=stage$(wrangler deploy --env=dev)"', 2],
    ['bash -c "wrangler delete --name=stage$(date)"', 1],
    ['bash -c "wrangler tail stage$(date)"', 1],
  ])("rejects a missing or computed target in %s", (command, commandsChecked) => {
    const result = checkMarkdownText(`~~~bash\n${command}\n~~~`, "guide.md");
    expect(result.commandsChecked).toBe(commandsChecked);
    expect(result.errors).toHaveLength(1);
  });

  it.each([
    'echo "$(wrangler deploy --config "tail/wrangler.jsonc" --env=staging)"',
    'bash -c "wrangler deploy --env=staging --message=tag$(date)"',
    'echo "$(wrangler deploy --env=stage__shell_expansion__)"',
  ])("allows a literal target when other arguments expand in %s", (command) => {
    expect(checkMarkdownText(`~~~bash\n${command}\n~~~`, "guide.md")).toEqual({
      commandsChecked: 1,
      errors: [],
    });
  });

  it.each([
    ["package-selected shell", "npx -p wrangler sh -c 'wrangler deploy'"],
    ["npm package call with -c", "npx --package=wrangler -c 'wrangler deploy'"],
    ["npm package call with --call", "npx -p wrangler --call 'wrangler deploy'"],
    ["npm package call with --call=", "npx --package=wrangler --call='wrangler deploy'"],
    ["npm exec call script", "npm exec --package=wrangler --call='wrangler deploy'"],
    ["npm exec package executable", "npm exec --package wrangler -- wrangler deploy"],
    ["npm exec selected env wrapper", "npm exec --package=wrangler -- env CI=1 wrangler deploy"],
    ["env with a wholly quoted assignment", 'env "CI=1" wrangler deploy'],
    ["quoted env option", 'env "-u" FOO wrangler deploy'],
    ["quoted shell assignment value", 'C="tail with spaces" npx wrangler deploy'],
    ["quoted shell append assignment", 'C+="tail" npx wrangler deploy'],
    ["env short split-string option", "env -S 'wrangler deploy'"],
    ["env long split-string option", "env --split-string='wrangler deploy'"],
    ["env split string followed by command arguments", "env -S wrangler deploy"],
    [
      "npm exec env with a wholly quoted assignment",
      'npm exec --package=wrangler -- env "CI=1" wrangler deploy',
    ],
    [
      "npx env with a wholly quoted assignment",
      "npx --package=wrangler -- env 'CI=1' wrangler deploy",
    ],
    [
      "npm exec env with a quoted assignment and child shell",
      "npm exec --package=wrangler -- env \"CI=1\" bash -c 'wrangler deploy'",
    ],
    [
      "npm exec separate script-shell operand",
      "npm exec --package=wrangler --script-shell /bin/bash -- wrangler deploy",
    ],
    [
      "npm exec selected wrapper and nested shell",
      "npm exec --package=wrangler -- timeout 5 bash -c 'wrangler deploy'",
    ],
    ["npm call continued after equals", "npx --package=wrangler --call=\\\n'wrangler deploy'"],
    ["substitution with a shell comment", 'echo "$(\n# 1) deploy\nwrangler deploy\n)"'],
    ["quoted Bash script from stdin", "bash <<'EOF'\nwrangler deploy\nEOF"],
    ["Bash script piped from cat", "cat <<'EOF' | bash\nwrangler deploy\nEOF"],
    ["mixed cat stdin and file operands", "cat - /dev/null <<'EOF' | bash\nwrangler deploy\nEOF"],
    ["mixed cat operands after --", "cat -- /dev/null - <<'EOF' | bash\nwrangler deploy\nEOF"],
    ["Bash pipe with a no-op input duplication", "cat <<'EOF' | bash 0<&0\nwrangler deploy\nEOF"],
    [
      "Bash pipe with an attached joined descriptor operand",
      "cat <<'EOF' | bash 0<&0''\nwrangler deploy\nEOF",
    ],
    [
      "Bash pipe with an attached double-quoted suffix",
      "cat <<'EOF' | bash 0<&0\"\"\nwrangler deploy\nEOF",
    ],
    [
      "Bash pipe with a separate duplication operand",
      "cat <<'EOF' | bash <& \"0\"\nwrangler deploy\nEOF",
    ],
    ["Bash pipe read by its stdin filename", "cat <<'EOF' | bash /dev/stdin\nwrangler deploy\nEOF"],
    [
      "Bash pipe redirected through stdin",
      "cat <<'EOF' | bash 0< /dev/'stdin'\nwrangler deploy\nEOF",
    ],
    ["cat pipe with a no-op output duplication", "cat <<'EOF' 1>&1 | bash\nwrangler deploy\nEOF"],
    [
      "cat pipe with an attached joined descriptor operand",
      "cat <<'EOF' 1>&1'' | bash\nwrangler deploy\nEOF",
    ],
    [
      "cat squeezes blank lines in a heredoc script",
      "cat -s - /dev/null <<'EOF' | bash\n\n\nwrangler deploy\nEOF",
    ],
    [
      "cat uses the long blank-line squeeze option",
      "cat --squeeze-blank - <<'EOF' | bash\nwrangler deploy\nEOF",
    ],
    [
      "Bash script piped from cat with its compatibility flag",
      "cat -u <<'EOF' | bash\nwrangler deploy\nEOF",
    ],
    [
      "Bash script piped from cat with an option terminator",
      "cat -- <<'EOF' | bash\nwrangler deploy\nEOF",
    ],
    [
      "Bash script piped from cat with an explicit stdin operand",
      "cat -- - <<'EOF' | bash\nwrangler deploy\nEOF",
    ],
    ["Bash script from an unterminated heredoc", "bash <<'EOF'\nwrangler deploy"],
    ["parent substitution in an unterminated heredoc", "cat <<EOF\n$(wrangler deploy)"],
    [
      "packaged Bash script from stdin",
      "npx --package=wrangler bash -s <<'EOF'\nwrangler deploy\nEOF",
    ],
    ["expanded Bash script from stdin", "bash <<EOF\nwrangler deploy\nEOF"],
    ["Bash script on explicit stdin", "bash -s 0<<'EOF'\nwrangler deploy\nEOF"],
    ["Corepack package executable", "corepack pnpm exec wrangler deploy"],
    ["Corepack with a package manager version", "corepack pnpm@10.0.0 exec wrangler deploy"],
    ["Corepack with a package manager option", "corepack pnpm -C . exec wrangler deploy"],
    ["nested pnpm and npx execution", "pnpm exec npx wrangler deploy"],
    ["nested Yarn and npx execution", "yarn exec npx wrangler deploy"],
    ["nested pnpm and npm execution", "pnpm exec npm exec -- wrangler deploy"],
    ["Bash script from a here-string", 'bash <<< "wrangler deploy"'],
    ["Bash script from adjacent quoted fragments", "bash 0<<<'wrangler 'deploy"],
    ["Bash here-string with joined error path", "bash <<< 'wrangler deploy' 2>\"./\"error"],
    ["Bash here-string overriding a joined input path", "bash <'input'.txt <<< 'wrangler deploy'"],
    ["Bash here-string after a parent substitution", "bash <<< $(printf :)'; wrangler deploy'"],
    ["Bash child expands an escaped dollar", 'bash <<EOF\necho "\\$(wrangler deploy)"\nEOF'],
    ["Bash child expands an escaped backtick", 'bash <<EOF\necho "\\`wrangler deploy\\`"\nEOF'],
    ["command after a mixed-quote delimiter", "cat <<E'OF'\nhello\nEOF\nwrangler deploy"],
    ["script with a mixed-quote delimiter", 'bash <<-E"OF"\n\twrangler deploy\n\tEOF'],
    ["command after an escaped delimiter", "cat <<E\\OF\nhello\nEOF\nwrangler deploy"],
    ["command after a continued closing delimiter", "cat <<EOF\nhello\nE\\\nOF\nwrangler deploy"],
  ])("checks %s", (_, command) => {
    const result = checkMarkdownText(`~~~bash\n${command}\n~~~`, "guide.md");
    expect(result.commandsChecked).toBe(1);
    expect(result.errors).toHaveLength(1);
  });

  it.each(["(COMMAND)", "{ COMMAND; }", 'bash -c "COMMAND"'])(
    "recognizes adjacent executable fragments in %s",
    (wrapper) => {
      const audit = (command: string) =>
        checkMarkdownText(`~~~bash\n${wrapper.replace("COMMAND", command)}\n~~~`, "guide.md");
      expect(audit("wran'gl'er deploy").errors).toHaveLength(1);
      expect(audit("wran'gl'er deploy --env staging")).toEqual({ commandsChecked: 1, errors: [] });
      expect(audit("echo wran'gl'er deploy")).toEqual({ commandsChecked: 0, errors: [] });
    },
  );

  it.each([
    [" ", " "],
    ["  ", "  "],
    ["   ", "   "],
    [">   ", ">   "],
    ["- ", "  "],
    ["1. ", "   "],
    ["> - ", ">   "],
  ])("removes the fence indentation for %s", (opening, indent) => {
    const audit = (command: string, extra = "") => {
      const body = ["cat <<'D'", "hello", extra + "D", command].map((line) => indent + line);
      return checkMarkdownText(
        [opening + "~~~bash", ...body, indent + "~~~"].join("\n"),
        "guide.md",
      );
    };
    expect(audit("npx -p wrangler wrangler deploy").errors).toHaveLength(1);
    expect(audit("wrangler deploy --env staging")).toEqual({ commandsChecked: 1, errors: [] });
    expect(audit("echo wrangler deploy")).toEqual({ commandsChecked: 0, errors: [] });
    expect(audit("wrangler deploy", " ")).toEqual({ commandsChecked: 0, errors: [] });
  });

  it.each([
    "source /dev/stdin <<'EOF'\nCOMMAND\nEOF",
    ". /dev/fd/0 <<'EOF'\nCOMMAND\nEOF",
    "bash -c 'source /dev/stdin' <<'EOF'\nCOMMAND\nEOF",
    "cat <<'EOF' | . /dev/stdin\nCOMMAND\nEOF",
    "echo \"$(cat <<'EOF'\n1) deploy\nEOF\nCOMMAND\n)\"",
    "echo $(cat <<-E'OF'\n\t(\n\tEOF\nCOMMAND\n)",
    'echo "$(cat <<A <<B\n)\nA\n( (\nB\nCOMMAND\n)"',
    "builtin source /dev/stdin <<'EOF'\nCOMMAND\nEOF",
    "builtin . /dev/fd/0 <<< 'COMMAND'",
    "cat <<'EOF' | builtin source /dev/stdin\nCOMMAND\nEOF",
    "bash <<'EOF'\n(( x = 1 << 2 ))\nCOMMAND\nEOF",
    "bash <<'EOF'\nx=$((1 << 2))\nCOMMAND\nEOF",
    'echo "$( ((x = (1 << 2)))\nCOMMAND\n)"',
    "echo $((1 << $(COMMAND)))",
    "env -vS 'COMMAND'",
    "env -iS 'COMMAND'",
    "env -ivS'COMMAND'",
    "env -vu DEBUG COMMAND",
    "env -vu DEBUG -S 'COMMAND'",
    "env -ivC /tmp COMMAND",
    "env -vu DEBUG bash <<'D'\nCOMMAND\nD",
    'echo "$(env -vu DEBUG COMMAND)"',
    "cat <<'D' | (bash -s)\nCOMMAND\nD",
    "cat <<'D' | { bash -s; }\nCOMMAND\nD",
    "{ bash -s; } <<'D'\nCOMMAND\nD",
    "( bash -s ) <<'D'\nCOMMAND\nD",
    "{ ( bash -s ); } <<< 'COMMAND'",
    "( echo ok; bash -s ) <<< 'COMMAND'",
    "if (bash -s) <<'D'\nCOMMAND\nD\nthen echo ok; fi",
    "! { bash -s; } <<'D'\nCOMMAND\nD",
    "while ! (bash -s) <<< 'COMMAND'; do break; done",
    "{ cat </dev/null; bash -s; } <<< 'COMMAND'",
    "{ cat file; bash -s; } <<< 'COMMAND'",
    "{ cat | bash -s; } <<< 'COMMAND'",
    "{ false && cat; bash -s; } <<< 'COMMAND'",
    "{ true || cat; bash -s; } <<< 'COMMAND'",
    "{ cat & bash -s; } <<< 'COMMAND'",
    "{ false &&\n cat; bash -s; } <<'D'\nCOMMAND\nD",
    "{ true ||\n # skipped\n cat; bash -s; } <<< 'COMMAND'",
    "time (bash -s) <<'D'\nCOMMAND\nD",
    "time -p { bash -s; } <<< 'COMMAND'",
    "if true; then bash -s; fi <<'D'\nCOMMAND\nD",
    "if true; then if true; then bash -s; fi; fi <<< 'COMMAND'",
    "while true; do bash -s; break; done <<< 'COMMAND'",
    "cat <<'D' | if true; then bash -s; fi\nCOMMAND\nD",
    "{ false &&\n (cat); bash -s; } <<< 'COMMAND'",
    "if false; then (cat); else bash -s; fi <<< 'COMMAND'",
    "if false; then\ncat\nelse\nbash -s\nfi <<< 'COMMAND'",
    "for x in a; do bash -s; done <<< 'COMMAND'",
    "until false; do bash -s; break; done <<< 'COMMAND'",
    "{ false &&\n cat | cat -s; bash -s; } <<'D'\nCOMMAND\nD",
    "{ true ||\n # skipped\n cat | cat | cat; bash -s; } <<< 'COMMAND'",
    "{ false && cat |\n cat; bash -s; } <<< 'COMMAND'",
    "bash <<-'OUT'\n\tcat <<'IN'\n\tmessage\n\tIN\n\tCOMMAND\nOUT",
    "cat <<-'OUT' | bash\n\tcat <<'IN'\n\tmessage\n\tIN\n\tCOMMAND\nOUT",
    "bash <<-OUT\n\t\tcat <<'IN'\n\t\tmessage\n\t\tIN\n\t\tCOMMAND\n\tOUT",
    'echo "$(time -- case x in x) : ;; esac; COMMAND)"',
    'echo "$(time -p -- case x in x) : ;; esac; COMMAND)"',
    "time -- { bash -s; } <<'D'\nCOMMAND\nD",
    "time -p -- { bash -s; } <<'D'\nCOMMAND\nD",
    "time -p -- (bash -s) <<< 'COMMAND'",
    'echo "$(ca\\\nse x in x) : ;; esac; COMMAND)"',
    'echo "$(c\\\na\\\nse x in x) : ;; esac; COMMAND)"',
    'echo "$(time -p -\\\n- case x in x) : ;; esac; COMMAND)"',
    'echo "$(ti\\\nme -\\\np -- case x in x) : ;; esac; COMMAND)"',
    "ca\\\nse x in x) bash -s ;; es\\\nac <<'D'\nCOMMAND\nD",
    'echo "$(time case x in x) : ;; esac\nCOMMAND\n)"',
    'echo "$(time -p case x in x) : ;; esac\nCOMMAND\n)"',
    'echo "$(\\\ncase x in x) : ;; esac\nCOMMAND\n)"',
    'echo "$(time \\\n -p \\\n case x in x) : ;; esac\nCOMMAND\n)"',
    'echo "$(echo time case)"; COMMAND',
    'echo "$(case x in x) : ;; esac\nCOMMAND\n)"',
    'echo "$(case x in (x) : ;; esac\nCOMMAND\n)"',
    "echo $(case x in a|b) : ;; x) COMMAND ;; esac)",
    'echo "$(case x in x) case y in y) : ;; esac ;; esac\nCOMMAND\n)"',
    "case x in x) bash -s ;; esac <<'D'\nCOMMAND\nD",
    "{\\\n bash -s; } <<'D'\nCOMMAND\nD",
    "time -p -- {\\\n\\\n bash -s; } <<'D'\nCOMMAND\nD",
    "case x in\n if) : ;;\n x) bash -s ;;\nesac <<'D'\nCOMMAND\nD",
    "case x in\n case|while|until|for) : ;;\n x) bash -s ;;\nesac <<'D'\nCOMMAND\nD",
    "case x in\n (if) : ;;\n x) if true; then bash -s; fi ;;\nesac <<'D'\nCOMMAND\nD",
    "if(true); then bash -s; fi <<'D'\nCOMMAND\nD",
    "if((1)); then bash -s; fi <<'D'\nCOMMAND\nD",
    "while(true); do bash -s; break; done <<'D'\nCOMMAND\nD",
    "until(false); do bash -s; break; done <<'D'\nCOMMAND\nD",
    "case z in a|esac) : ;; z) bash -s ;; esac <<'D'\nCOMMAND\nD",
    'echo "$(case z in a|esac) : ;; z) : ;; esac; COMMAND)"',
    "case z in (esac) : ;; z) bash -s ;; esac <<'D'\nCOMMAND\nD",
    "{ echo }; bash -s; } <<'D'\nCOMMAND\nD",
    "{ echo {; bash -s; } <<'D'\nCOMMAND\nD",
    "time -p -- {\\\n echo }; bash -s; } <<'D'\nCOMMAND\nD",
    "{ bash -s; }\\\n <<'D'\nCOMMAND\nD",
    "time -p -- { bash -s; }\\\n\\\n <<'D'\nCOMMAND\nD",
    "case x in x) (if true; then bash -s; fi) ;; esac <<'D'\nCOMMAND\nD",
    "case x in x) (while true; do bash -s; break; done) ;; esac <<'D'\nCOMMAND\nD",
    "case x in x) if true; then bash -s; fi | cat ;; esac <<'D'\nCOMMAND\nD",
    "{ case x in a|}) : ;; x) bash -s ;; esac; } <<'D'\nCOMMAND\nD",
    "{ case x in a|{) : ;; x) bash -s ;; esac; } <<'D'\nCOMMAND\nD",
    "{ case x in a) : ;;& (b|}) : ;& x) bash -s ;; esac; } <<'D'\nCOMMAND\nD",
    "case x in x) case y in a|fi) : ;; y) bash -s ;; esac ;; esac <<'D'\nCOMMAND\nD",
    "case x in a) : ;\\\n; x) bash -s ;; esac <<'D'\nCOMMAND\nD",
    "case x in a) : ;\\\n& x) bash -s ;; esac <<'D'\nCOMMAND\nD",
    "case x in a) : ;\\\n;\\\n& x) bash -s ;; esac <<'D'\nCOMMAND\nD",
    'echo "$(case x in a) : ;\\\n; x) : ;; esac; COMMAND)"',
    "cat <<D\n$\\\n(COMMAND)\nD",
    "cat <<D\n$\\\n\\\n(COMMAND)\nD",
    "cat <<D\n\\\\$\\\n(COMMAND)\nD",
    'echo "result=$\\\n(COMMAND)"',
    'echo "result=$\\\n\\\n(echo "inner"; COMMAND)"',
    'echo "result=\\\\$\\\n(COMMAND)"',
    "sudo -nu root COMMAND",
    "sudo -nu root bash -s <<'END'\nCOMMAND\nEND",
    "sudo -n -u root COMMAND",
    "sudo -nug COMMAND",
    "echo x | xargs -rI % npx COMMAND",
    "echo x | xargs -rn 1 bash -c 'COMMAND'",
    "echo x | xargs -r -n 1 bash -c 'COMMAND'",
    "echo x | xargs -rIu COMMAND",
    "npm --silent exec --package=wrangler -- bash -s <<'D'\nCOMMAND\nD",
    "npm --silent exec --package=wrangler -- bash -c 'COMMAND'",
    "npm --prefix . --silent exec -- COMMAND",
    "npm --loglevel=warn --offline false exec -- COMMAND",
    "npm -s x -- COMMAND",
    "npm --call 'COMMAND' exec",
    "exec -la tool COMMAND",
    "exec -cla tool bash -s <<'D'\nCOMMAND\nD",
    "exec -latool COMMAND",
    "sudo -T 60 COMMAND",
    "sudo -nT 60 COMMAND",
    "sudo --command-timeout 60 COMMAND",
    "sudo -nT60 COMMAND",
    "npm -n exec -c 'COMMAND'",
    "npm -sn exec --package=wrangler -- bash -c 'COMMAND'",
    "npm -n exec -- bash -s <<'D'\nCOMMAND\nD",
    "npx -n value COMMAND",
    "cat <<\\\n-EOF\n\thello\n\tEOF\nCOMMAND",
    "cat <\\\n<\\\n-'EOF'\n\thello\n\tEOF\nCOMMAND",
    "cat <<\\\n< 'hello'\nCOMMAND",
    "cat <\\\n<< 'hello'\nCOMMAND",
    'echo "$(cat <<\\\n-EOF\n\t)\n\tEOF\nCOMMAND)"',
    "bash 00<<D\nCOMMAND\nD",
    "cat 00<<D | bash\nCOMMAND\nD",
    "bash 000<<< 'COMMAND'",
    "bash 00<<'D' 00</dev/stdin\nCOMMAND\nD",
    "bash 0\\\n<<'D'\nCOMMAND\nD",
    "bash 0\\\n0\\\n<<< 'COMMAND'",
    "cat 0\\\n<<'D' | bash\nCOMMAND\nD",
    "npm exec -sc 'COMMAND'",
    "npm -nc 'COMMAND' exec",
    "npm exec --package=wrangler -yc 'COMMAND'",
    "npm exec -sc='COMMAND'",
    "cat <<$'END'\nordinary data\nEND\nCOMMAND",
    "cat <<$'E\\x4eD'\nordinary data\nEND\nCOMMAND",
    "echo \"$(cat <<$'END'\n)\nEND\nCOMMAND)\"",
    "case x in bash) : ;; x) bash -s ;; esac <<'D'\nCOMMAND\nD",
    "case x in $(COMMAND)) : ;; esac",
    "cat <<E$'ND'\nordinary data\nEND\nCOMMAND",
    "cat <<E$'N'D\nordinary data\nEND\nCOMMAND",
    "cat <<E$'\\x4e'D | bash\nCOMMAND\nEND",
    "bash <<E$'ND'\nCOMMAND\nEND",
    "echo \"$(cat <<E$'ND'\n)\nEND\nCOMMAND)\"",
    "cat <<$'E\\?D'\nordinary data\nE?D\nCOMMAND",
    "cat <<E$'\\?D'\nordinary data\nE?D\nCOMMAND",
    "cat <<$'E\\cAD'\nordinary data\nE\u0001D\nCOMMAND",
    "cat <<$'E\\0ignored'ND\nordinary data\nEND\nCOMMAND",
    "{ cat <<E$'N'\\\nD\nEND\nbash -s; } <<'OUT'\nCOMMAND\nOUT",
    "{ cat <<'E'\\\nND\nEND\nbash -s; } <<'OUT'\nCOMMAND\nOUT",
    "{ cat <<\"E\"\\\n\\\nND\n}\nEND\nbash -s; } <<'OUT'\nCOMMAND\nOUT",
    "echo \"$(cat <<'E'\\\nND\n)\nEND\nCOMMAND)\"",
    "if(true); then cat <<'D'\nfi\nD\nbash -s; fi <<'OUT'\nCOMMAND\nOUT",
    "if((1)); then cat <<'D'\nfi\nD\nbash -s; fi <<'OUT'\nCOMMAND\nOUT",
    "while(true); do cat <<'D'\ndone\nD\nbash -s; break; done <<'OUT'\nCOMMAND\nOUT",
    "until(false); do cat <<'D'\ndone\nD\nbash -s; break; done <<'OUT'\nCOMMAND\nOUT",
    "if((1 << 2)); then cat <<'D'\nfi\nD\nbash -s; fi <<'OUT'\nCOMMAND\nOUT",
    "{ false &\\\n& cat; bash -s; } <<'D'\nCOMMAND\nD",
    "{ false &\\\n\\\n& cat; bash -s; } <<'D'\nCOMMAND\nD",
    "{ true |\\\n| cat; bash -s; } <<'D'\nCOMMAND\nD",
    "cat <<'D' |\\\n& bash -s\nCOMMAND\nD",
    "cat <<'D' |\\\n\\\n& bash -s\nCOMMAND\nD",
    "echo \"$(cat <<'D' |\\\n& bash -s\nCOMMAND\nD\n)\"",
    "bash <<'D'\n(\\\n( x = 1 << 2\n))\nCOMMAND\nD",
    "cat <<'D' | bash\n(\\\n\\\n( x = 1 << 2\n))\nCOMMAND\nD",
    "{ (\\\n( x = 1 << 2\n)); bash -s; } <<'D'\nCOMMAND\nD",
    'echo "$((1 << 2))"; COMMAND',
    'echo "$(\\\n(1 << 2\n))"; COMMAND',
    "echo $(\\\n(1 << 2\n)); COMMAND",
    'echo "$( (\\\n( x = 1 << 2\n)); COMMAND)"',
    "{ cat; } <<'D' | bash\nCOMMAND\nD",
    "(cat) <<'D' | bash\nCOMMAND\nD",
    "bash -c 'cat' <<'D' | bash\nCOMMAND\nD",
    "bash -c 'cat -s' <<'D' | bash\nCOMMAND\nD",
    "cat <<'D' | sh -c 'cat -u' | bash\nCOMMAND\nD",
    "bash -c 'cat' <<< 'COMMAND' | bash",
    "{ false && bash >/dev/null; bash; } <<'OUT' | bash\ncat <<'IN'\nCOMMAND\nIN\nOUT",
    "{ true || bash >/dev/null; bash; } <<'OUT' | bash\ncat <<'IN'\nCOMMAND\nIN\nOUT",
    "{ false && bash | cat >/dev/null; bash; } <<'OUT' | bash\ncat <<'IN'\nCOMMAND\nIN\nOUT",
    "bash -c 'false && bash >out; bash' <<'OUT' | bash\ncat <<'IN'\nCOMMAND\nIN\nOUT",
    "{ if false; then bash >out; fi; bash; } <<'OUT' | bash\ncat <<'IN'\nCOMMAND\nIN\nOUT",
    "{ false && bash; bash; } <<'OUT' | bash\ncat <<'IN'\nCOMMAND\nIN\nOUT",
    "bash <<'OUT' | bash\ncat <<'IN'\nCOMMAND\nIN\nOUT",
    "cat <<'OUT' | bash | bash\ncat <<'IN'\nCOMMAND\nIN\nOUT",
    "bash <<'OUT' | cat | bash\ncat <<'IN'\nCOMMAND\nIN\nOUT",
    "bash <<'OUT' | { bash; }\ncat <<'IN'\nCOMMAND\nIN\nOUT",
    "bash <<'OUT' | bash | bash\nbash <<'MID'\ncat <<'IN'\nCOMMAND\nIN\nMID\nOUT",
    "bash <<< \"cat <<'IN'\nCOMMAND\nIN\" | bash",
    "bash -s -- {} <<'D'\nCOMMAND\nD",
    "bash -s -- } <<'D'\nCOMMAND\nD",
    "bash -s -- { <<< 'COMMAND'",
    "bash -s -- '{}' <<'D'\nCOMMAND\nD",
    "bash -s -- \\{\\} <<'D'\nCOMMAND\nD",
    "echo $(bash -s -- {} <<'D'\nCOMMAND\nD\n)",
    "{ bash -s -- {}; } <<'D'\nCOMMAND\nD",
    "echo $(bash <<{}\nCOMMAND\n{}\n)",
    "cat <<'D' | bash -s -- {} </dev/stdin\nCOMMAND\nD",
    "{<<'D' bash;\nCOMMAND\nD\n}",
    "{<<<'COMMAND' bash; }",
    "{>out bash; } <<'D'\nCOMMAND\nD",
    "{ if true; then cat; fi } <<'D' | bash\nCOMMAND\nD",
    "{ case x in x) cat;; esac } <<'D' | bash\nCOMMAND\nD",
    "if { true; } then bash; fi <<'D'\nCOMMAND\nD",
    "if (true) then bash; fi <<'D'\nCOMMAND\nD",
    "if</dev/null true; then bash; fi <<'D'\nCOMMAND\nD",
    "bash -s -- 'file'2<<'D'\nCOMMAND\nD",
    "bash -s -- {}2<<'D'\nCOMMAND\nD",
    "bash -s -- 'file'\\\n2<<'D'\nCOMMAND\nD",
    "bash -s -- file\\\n2<<'D'\nCOMMAND\nD",
    "bash -s -- 'file'2<<<'COMMAND'",
    "echo $(bash -s -- 'file'2<<'D'\nCOMMAND\nD\n)",
    "bash <<'E'2>out\nCOMMAND\nE2",
    "npm exec --ye COMMAND",
    "npm exec --ye null -- COMMAND",
    "npm exec --yes null -- COMMAND",
    "npm exec --yes null COMMAND",
    "npm exec -y null COMMAND",
    "npm exec -n null COMMAND",
    "npm exec --ws null COMMAND",
    "npm exec --opt null COMMAND",
    "npm exec --prod null COMMAND",
    "npm exec --offl COMMAND",
    "npm --offl exec -- bash -c 'COMMAND'",
    "npm exec --qui COMMAND",
    "npm exec --sil COMMAND",
    "npm exec --col COMMAND",
    "npm exec --col always COMMAND",
    "npm exec --ye true COMMAND",
    "npm exec --NO-ye COMMAND",
    "npm exec --logl warn COMMAND",
    "npx --ye COMMAND",
    "npx --offl COMMAND",
    "npx --ye -- COMMAND",
    "npx --ye null COMMAND",
    "npx --ye true COMMAND",
    "npx --browser COMMAND",
    "npm exec --call= -- COMMAND",
    "npx --call= COMMAND",
    "npx -c '' -- COMMAND",
    "npm exec -c '' -- COMMAND",
    "npm exec -c -y COMMAND",
    "npm exec --call 'echo ok' --call= -- COMMAND",
    "npm exe -c 'COMMAND'",
    "npm exe -- bash -c 'COMMAND'",
    "npm exe -- bash <<'D'\nCOMMAND\nD",
    "npm --silent exe -- COMMAND",
    "npm -- exe COMMAND",
    "npm exec --call=' ' -- COMMAND",
    "npx -c ' ' COMMAND",
    "npx --call=' ' COMMAND",
    "npm exec --call=-y -- COMMAND",
    "npm exec --call=-y COMMAND",
    "npm exec --call=--package=wrangler COMMAND",
    "npm exec --call=' ' -- bash <<'D'\nCOMMAND\nD",
    "npm exec --call='echo ok' --call=' ' -- COMMAND",
    "cat <<'D' | bash < /dev/stdin > /dev/null\nCOMMAND\nD",
    "cat <<'D' | bash < /dev/stdin >/dev/null\nCOMMAND\nD",
    "cat <<'D' | bash -s < /dev/stdin > /dev/null\nCOMMAND\nD",
    "bash <<'D'\nfunction publish { COMMAND; }\npublish\nD",
    "cat <<'D' | bash\nfunction publish { COMMAND; }\npublish\nD",
    "function publish { COMMAND; }\npublish",
    "function publish() { COMMAND; }\npublish",
    "function publish () { COMMAND; }\npublish",
    "cat <<'D' | bash\nfunction publish() { COMMAND; }\npublish\nD",
    "function publish() { bash; } <<'D'\nCOMMAND\nD\npublish",
    "{ function publish() { COMMAND; }; publish; }",
    "echo $(function publish() { COMMAND; }; publish)",
    "if true; then function publish() { COMMAND; }; publish; fi",
    "{ function publish { COMMAND; }; publish; }",
    "{ function publish { cat; }; bash; } <<'D'\nCOMMAND\nD",
    "echo $(function publish { COMMAND; }; publish)",
    "if true; then function publish { COMMAND; }; publish; fi",
    "function publish { bash; } <<'D'\nCOMMAND\nD\npublish",
    "{ (cat -s); } <<'D' | bash\nCOMMAND\nD",
    "cat <<'D' | { cat -u; } | bash\nCOMMAND\nD",
    "{ cat | cat; } <<'D' | bash\nCOMMAND\nD",
    "{ cat; } <<< 'COMMAND' | bash",
    "cat <<'D' | { time -p cat </dev/null; cat; } | bash\nCOMMAND\nD",
    "cat <<'D' | { env -i cat </dev/null; cat; } | bash\nCOMMAND\nD",
    "cat <<'D' | { false && time -p cat >/dev/null; cat; } | bash\nCOMMAND\nD",
    "pnpm --logl warn exec bash -c 'COMMAND'",
    "pnpm --logl warn exec bash -s <<'D'\nCOMMAND\nD",
    "pnpm --logl=warn exec bash -c 'COMMAND'",
    "pnpm --pref . exec bash -c 'COMMAND'",
    "pnpm --filter-p app exec bash -c 'COMMAND'",
    "pnpm dlx --pack wrangler bash -c 'COMMAND'",
    "{ cat <<'D'\nCOMMAND\nD\n} | bash",
    "(cat <<'D'\nCOMMAND\nD\n) | bash",
    "{ cat <<'D'\nCOMMAND\nD\n} | cat | bash",
    "cat <<'D' | { LC_ALL=C cat </dev/null; cat; } | bash\nCOMMAND\nD",
    "{ cat <<'A'\necho ok\nA\ncat <<'B'\nCOMMAND\nB\n} | bash",
    "{ cat <<'A'\nCOMMAND\nA\ncat <<'B'\necho ok\nB\n} | bash",
    "pnpm dlx --rep silent --package=wrangler -- bash -s <<'D'\nCOMMAND\nD",
    "pnpm dlx --rep silent --package=wrangler -- COMMAND",
    "pnpm --rep silent dlx --package=wrangler -- COMMAND",
    "corepack pnpm@10.20.0 dlx --repo silent --package=wrangler -- COMMAND",
    "cat <<'D' | { cat </dev/null | cat; cat; } | bash\nCOMMAND\nD",
    "cat <<'D' | { false && cat >/dev/null | cat; cat; } | bash\nCOMMAND\nD",
    "pnpm -c --config.shell-mode=false exec COMMAND",
    "corepack pnpm COMMAND",
    "corepack pnpm@10.20.0 COMMAND",
    "corepack pnpm@10.0.0 -C . COMMAND",
    "case\\\n x in x) bash -s ;; esac <<'D'\nCOMMAND\nD",
    "if\\\n true; then bash -s; fi <<'D'\nCOMMAND\nD",
    "while\\\n true; do bash -s; break; done <<'D'\nCOMMAND\nD",
    "ca\\\nse\\\n\\\n x in x) bash -s ;; esac <<< 'COMMAND'",
    "coproc COMMAND",
    "cat <<'OUT' | cat <<INNER\nCOMMAND\nOUT\n$(bash -s)\nINNER",
    "cat <<'OUT' | cat <<INNER\nCOMMAND\nOUT\n`bash -s`\nINNER",
    "cat <<'OUT' <<INNER\nCOMMAND\nOUT\n$(bash -s)\nINNER",
    "cat <<< 'COMMAND' <<INNER\n$(bash -s)\nINNER",
    "cat <<'OUT' <<< \"$(bash -s)\"\nCOMMAND\nOUT",
    "cat <<'OUT' <<< $(bash -s)\nCOMMAND\nOUT",
    "cat <<< 'COMMAND' <<< \"`bash -s`\"",
    "cat <<'OUT' 3<<< \"$(bash -s)\"\nCOMMAND\nOUT",
    "cat <<'OUT' > \"$(bash -s)\"\nCOMMAND\nOUT",
    "bash -c -- 'COMMAND'",
    "bash -c -e 'COMMAND'",
    "bash -n -c +n 'COMMAND'",
    "cat <<'OUT' | bash -c -- 'bash -s'\nCOMMAND\nOUT",
    "bash -n +n -s <<'EOF'\nCOMMAND\nEOF",
    "bash -o noexec +o noexec -c 'COMMAND'",
    "bash -c 'cat <<INNER\n$(bash -s)\nINNER' <<'OUTER'\nCOMMAND\nOUTER",
    "bash -c 'echo \"$(bash -s)\"' <<'EOF'\nCOMMAND\nEOF",
    "bash -c 'echo \"`bash -s`\"' <<'EOF'\nCOMMAND\nEOF",
    "cat <<'EOF' | bash -c 'v=$(bash -s)'\nCOMMAND\nEOF",
    "bash -c 'v=$(bash -s)' <<< 'COMMAND'",
    "bash -c 'v=`bash -s`' <<< 'COMMAND'",
    "cat <<'EOF' | echo \"$(bash -s)\"\nCOMMAND\nEOF",
    "bash <<'EOF'\ncoproc COMMAND\nEOF",
    "flock /tmp/deploy.lock COMMAND",
    "flock -xw 2 /tmp/l COMMAND",
    "flock -xw2 /tmp/l COMMAND",
    "flock -xE 75 /tmp/l COMMAND",
    "flock -xw 2 /tmp/l -c 'COMMAND'",
    "flock -xE 75 /tmp/l bash -s <<'EOF'\nCOMMAND\nEOF",
    "flock /tmp/l -c 'bash -s' <<'EOF'\nCOMMAND\nEOF",
    "bash -c 'bash -s' <<'EOF'\nCOMMAND\nEOF",
    "cat <<'EOF' | flock /tmp/l -c 'bash -s'\nCOMMAND\nEOF",
    "bash -c 'cat | bash -s' <<'EOF'\nCOMMAND\nEOF",
    "bash -c 'bash -s' <<< 'COMMAND'",
    "flock -w 2 -E 75 /tmp/deploy.lock COMMAND",
    "flock -- /tmp/deploy.lock -c 'COMMAND'",
    "flock /tmp/deploy.lock --command 'COMMAND'",
  ])("checks executable commands in %s", (wrapper) => {
    const audit = (command: string) =>
      checkMarkdownText(`~~~bash\n${wrapper.replace("COMMAND", command)}\n~~~`, "guide.md");
    const missing = audit("wrangler deploy --config tail/wrangler.jsonc");
    expect(missing.commandsChecked).toBe(1);
    expect(missing.errors).toHaveLength(1);
    expect(audit("wrangler deploy --env staging")).toEqual({ commandsChecked: 1, errors: [] });
    expect(audit("echo wrangler deploy")).toEqual({ commandsChecked: 0, errors: [] });
  });

  it.each([
    "npx --package=wrangler --shell /bin/bash wrangler deploy",
    "npx --package=wrangler --fetch-retries 2 wrangler deploy",
    "npx --package=wrangler --logs-dir ./logs wrangler deploy",
    "npx --package=wrangler --user-agent guide wrangler deploy",
    "npx --package=wrangler --maxsockets 5 wrangler deploy",
    'npx --package=wrangler "--fetch-retries" 2 wrangler deploy',
    'npx --package=wrangler "--package" esbuild wrangler deploy',
    "npx --prefer-offline --no-audit --package wrangler wrangler deploy",
    "npx --package=wrangler -ys wrangler deploy",
    "npx --package=wrangler --shrinkwrap wrangler deploy",
    "npm exec --package=wrangler --logs-dir ./logs -- wrangler deploy",
    "npm exec --package=wrangler --color always -- wrangler deploy",
    "corepack pnpm@10.0.0 dlx wrangler deploy",
    "corepack pnpm@10.20.0 -- exec wrangler deploy",
    "pnpm recursive -- exec wrangler deploy",
    "corepack pnpm@10.20.0 dlx --allow-build esbuild wrangler deploy",
    "pnpm dlx --os linux --cpu x64 --libc glibc wrangler deploy",
    "pnpm dlx --reporter silent --loglevel warn --dir . -- wrangler deploy",
    "pnpm dlx --color always --prefix . -- wrangler deploy",
    "pnpm dlx --color wrangler deploy",
    "pnpm dlx --color true wrangler deploy",
    "pnpm dlx --color false wrangler deploy",
    "pnpm dlx --color=always wrangler deploy",
    "pnpm --color -- exec wrangler deploy",
    "pnpm -- exec -- wrangler deploy",
    "pnpm --color -- exec -- wrangler deploy",
    "pnpm recursive -- exec -- wrangler deploy",
    "corepack pnpm@10.20.0 --color -- exec -- wrangler deploy",
    "corepack pnpm@10.20.0 --color exec wrangler deploy",
    "pnpm dlx --test-pattern tests --changed-files-ignore-pattern docs --workspace-packages packages -- wrangler deploy",
    "pnpm dlx -p wrangler deploy",
    "corepack npm@11.0.0 exec -- wrangler deploy",
    "corepack yarn@4.0.0 dlx --package wrangler wrangler deploy",
  ])("checks and accepts literal targets in %s", (command) => {
    const audit = (line: string) => checkMarkdownText(`~~~bash\n${line}\n~~~`, "guide.md");
    const missing = audit(command);
    expect(missing.commandsChecked).toBe(1);
    expect(missing.errors).toHaveLength(1);
    expect(audit(`${command} --env staging`)).toEqual({ commandsChecked: 1, errors: [] });
  });

  it.each([
    "corepack pnpm@10.20.0 --shell- exec",
    "pnpm --shell- exec",
    "pnpm --shell exec",
    "pnpm --shel=true exec",
    "pnpm --she exec",
    "pnpm dlx --shell- --package=wrangler --",
    "pnpm --no-shell=false exec",
    "pnpm --c exec",
    "pnpm --sc exec",
    "pnpm --cC . exec",
    "corepack pnpm@10.20.0 --c exec",
    "pnpm dlx --sc --pack wrangler --",
    "pnpm --no-sh=false exec",
    "pnpm --no-sh false exec",
    "pnpm --no-no-sh exec",
    "pnpm dlx --no-sh=false --package=wrangler --",
    "corepack pnpm@10.20.0 --config.SHELL_MODE=true exec",
    "pnpm dlx --config.ShellMode=true --package=wrangler --",
    "pnpm --config.shell--mode exec",
    "pnpm --config.shell-mode=false --shell-mode=true --config.shell-mode=false exec",
    "pnpm --config.shell-mode=false --config.SHELL_MODE=true -c=false exec",
    "corepack pnpm@10.20.0 --config.shell-mode=true exec",
    "pnpm dlx --config.shell-mode=true --package=wrangler --",
    "pnpm --config.shellMode true exec",
    "pnpm --config.shell_mode exec",
    "pnpm --NO-config.shell-mode=false exec",
    "corepack pnpm@10.20.0 --NO-shell-mode=false exec",
    "pnpm --No-sh false exec",
    "pnpm --nO-No-sh exec",
    "pnpm dlx --NO-sh=false --package=wrangler --",
    "corepack pnpm@10.20.0 --shell-m exec",
    "pnpm --shell-mo=true exec",
    "pnpm --shell-mod true exec",
    "pnpm dlx --shell-m --package=wrangler --",
    "pnpm --no-shell-m=false exec",
    "pnpm --shell-mode exec",
    "pnpm -c exec",
    "pnpm -rc exec",
    "pnpm --color -rc exec",
    "pnpm --color always -sc exec",
    "pnpm dlx --color -c --package=wrangler --",
    "pnpm -sc exec",
    "pnpm -cs exec",
    "pnpm -cr false exec",
    "pnpm -cC . exec",
    "pnpm -rcF workspace exec",
    "corepack pnpm@10.20.0 -rc exec",
    "pnpm dlx -sc --package=wrangler --",
    "pnpm -c -- exec",
    "pnpm -c -- exec --",
    "corepack pnpm@10.20.0 --color -rc -- exec --",
    "pnpm -c -- recursive exec",
    "pnpm --shell-mode=true exec",
    "pnpm --stream true -c exec",
    "pnpm --ignore-workspace false --shell-mode exec",
    "pnpm dlx --stream true -c --package=wrangler --",
    "pnpm recursive -c exec",
    "pnpm --shell-mode recursive exec",
    "pnpm multi --stream false -c exec",
    "pnpm m -c exec",
    "corepack pnpm@10.20.0 recursive --shell-mode exec",
    "pnpm dlx --package=wrangler --shell-mode",
    "pnpm dlx -c --package wrangler --",
    "corepack pnpm@10.20.0 --shell-mode exec",
  ])("interprets shell scripts in %s", (prefix) => {
    const audit = (script: string) =>
      checkMarkdownText(`~~~bash\n${prefix} '${script}'\n~~~`, "guide.md");
    const missing = audit("wrangler deploy");
    expect(missing.commandsChecked).toBe(1);
    expect(missing.errors).toHaveLength(1);
    expect(audit("wrangler deploy --env staging")).toEqual({ commandsChecked: 1, errors: [] });
    expect(audit("echo wrangler deploy")).toEqual({ commandsChecked: 0, errors: [] });
  });

  it.each([
    ["substitution reads file", "bash -c 'v=$(bash -s <input)' <<< 'wrangler deploy'"],
    ["substitution data consumer", "bash -c 'v=$(cat)' <<< 'wrangler deploy'"],
    ["substitution replacement pipe", "bash -c 'v=$(echo ok | bash -s)' <<< 'wrangler deploy'"],
    ["redirect after expansion", "echo \"$(bash -s)\" <<'EOF'\nwrangler deploy\nEOF"],
    ["redirect before expansion", "echo <<'EOF' \"$(bash -s)\"\nwrangler deploy\nEOF"],
    ["here-string after file", "cat <<< 'wrangler deploy' | cat </dev/null <<< \"$(bash -s)\""],
    ["syntax check after command flag", "bash -c -n 'wrangler deploy'"],
    ["command arguments", "bash -c -- 'echo ok' 'wrangler deploy'"],
    ["source file", "source other.sh /dev/stdin <<'EOF'\nwrangler deploy\nEOF"],
    ["data in substitution", "echo \"$(cat <<'EOF'\n)\nwrangler deploy\nEOF\n)\""],
    ["builtin cannot run external command", "builtin wrangler deploy"],
    ["env unset argument", "env -uS 'wrangler deploy'"],
    ["continued case with cat", "case x in a) : ;\\\n; x) cat ;; esac <<'D'\nwrangler deploy\nD"],
    ["quoted heredoc opener", "cat <<'D'\n$\\\n(wrangler deploy)\nD"],
    ["escaped dollar before continuation", "cat <<D\n\\$\\\n(wrangler deploy)\nD"],
    ["even trailing escapes", "cat <<D\n$\\\\\n(wrangler deploy)\nD"],
    ["single quoted continued opener", "echo 'result=$\\\n(wrangler deploy)'"],
    ["escaped quoted dollar", 'echo "result=\\$\\\n(wrangler deploy)"'],
    ["even quoted trailing escapes", 'echo "result=$\\\\\n(wrangler deploy)"'],
    ["grouped sudo user", "sudo -nu wrangler echo deploy"],
    ["grouped xargs placeholder", "echo x | xargs -rI wrangler echo deploy"],
    ["npm run script", "npm --silent run exec -- bash -c 'wrangler deploy'"],
    ["npm prefix named exec", "npm --prefix exec run -- bash -c 'wrangler deploy'"],
    ["npm call without exec", "npm --call 'wrangler deploy' run example"],
    ["exec argument name", "exec -la wrangler echo deploy"],
    ["nonstdin padded descriptor", "bash 01<<D\nwrangler deploy\nD"],
    ["padded stdin override", "bash <<D 00</dev/null\nwrangler deploy\nD"],
    ["continued heredoc data", "cat <<\\\n-'EOF'\n\twrangler deploy\n\tEOF"],
    ["npx node argument", "npx -n wrangler echo deploy"],
    ["continued nonstdin", "bash 1\\\n<<'D'\nwrangler deploy\nD"],
    ["quoted delimiter data", "cat <<$'END'\n$(wrangler deploy)\nEND"],
    ["case shell pattern", "case x in\n x) cat ;;\n bash) : ;;\nesac <<'D'\nwrangler deploy\nD"],
    [
      "case alternate shell pattern",
      "case x in (a|bash) : ;; x) cat ;; esac <<'D'\nwrangler deploy\nD",
    ],
    ["mixed delimiter data", "cat <<E$'ND'\n$(wrangler deploy)\nEND"],
    ["escaped question delimiter data", "cat <<$'E\\?D'\nwrangler deploy\nE?D"],
    ["escaped dollar delimiter", "cat <<E\\$'ND'\nwrangler deploy\nE$ND"],
    [
      "continued inner delimiter with cat",
      "{ cat <<E$'N'\\\nD\nEND\ncat; } <<'OUT'\nwrangler deploy\nOUT",
    ],
    [
      "adjacent condition with cat",
      "if(true); then cat <<'D'\nfi\nD\ncat; fi <<'OUT'\nwrangler deploy\nOUT",
    ],
    [
      "literal inner commands",
      "if((1)); then cat <<'D'\nfi\nwrangler deploy\nD\nbash -s; fi <<'OUT'\necho ok\nOUT",
    ],
    ["continued conditional with cat", "{ false &\\\n& cat; cat; } <<'D'\nwrangler deploy\nD"],
    ["continued pipeline with cat", "cat <<'D' |\\\n& cat\nwrangler deploy\nD"],
    ["continued redirected output", "cat <<'D' &\\\n>log | bash -s\nwrangler deploy\nD"],
    ["continued arithmetic as data", "cat <<'D'\n(\\\n( x = 1 << 2\n))\nwrangler deploy\nD"],
    [
      "continued arithmetic without script",
      "{ (\\\n( x = 1 << 2\n)); cat; } <<'D'\nwrangler deploy\nD",
    ],
    ["grouped cat to data consumer", "{ cat; } <<'D' | cat\nwrangler deploy\nD"],
    ["grouped cat replaced input", "{ cat; } <<'D' | bash </dev/null\nwrangler deploy\nD"],
    ["grouped cat redirected", "{ cat >/dev/null; } <<'D' | bash\nwrangler deploy\nD"],
    ["grouped cat file", "(cat file) <<'D' | bash\nwrangler deploy\nD"],
    ["grouped cat with input replaced", "{ cat </dev/null; } <<'D' | bash\nwrangler deploy\nD"],
    ["abbreviation disabled", "pnpm --shell-m=false exec 'wrangler deploy'"],
    ["abbreviation negated", "pnpm -c --no-shell-mod exec 'wrangler deploy'"],
    ["short shell prefix disabled", "pnpm --shell-=false exec 'wrangler deploy'"],
    ["short shell prefix negated", "pnpm -c --no-shell exec 'wrangler deploy'"],
    ["short flags take precedence", "pnpm --sh exec 'wrangler deploy'"],
    [
      "timed cat discards input",
      "cat <<'D' | { time -p cat >/dev/null; cat; } | bash\nwrangler deploy\nD",
    ],
    [
      "env cat discards input",
      "cat <<'D' | { env -i cat >/dev/null; cat; } | bash\nwrangler deploy\nD",
    ],
    [
      "wrapped cat discards input",
      "cat <<'D' | { time -p -- env -i cat >/dev/null; cat; } | bash\nwrangler deploy\nD",
    ],
    ["time drains input", "{ time cat; bash -s; } <<'D'\nwrangler deploy\nD"],
    ["negated cat drains input", "{ ! cat; bash -s; } <<'D'\nwrangler deploy\nD"],
    ["env cat drains input", "{ env cat; bash -s; } <<'D'\nwrangler deploy\nD"],
    ["disabled double-dash shorthand", "pnpm --c=false exec 'wrangler deploy'"],
    ["abbreviated value before echo", "pnpm --logl warn exec echo wrangler deploy"],
    ["group local data", "{ cat <<'D'\nwrangler deploy\nD\n} | cat"],
    ["group local syntax check", "{ cat <<'D'\nwrangler deploy\nD\n} | bash -n"],
    ["group local output redirected", "{ cat <<'D'\nwrangler deploy\nD\n} >/dev/null | bash"],
    [
      "assignment cat discards input",
      "cat <<'D' | { LC_ALL=C cat >/dev/null; cat; } | bash\nwrangler deploy\nD",
    ],
    [
      "invalid shell array",
      "pnpm --config.shell-mode=false --config.shell-mode=false exec 'wrangler deploy'",
    ],
    [
      "repeated true",
      "pnpm --config.shell-mode=true --config.shell-mode=true exec 'wrangler deploy'",
    ],
    ["shell drains", "{ bash >out; bash; } <<'OUT' | bash\ncat <<'IN'\nwrangler deploy\nIN\nOUT"],
    [
      "shell pipeline drains",
      "{ bash | cat >out; bash; } <<'OUT' | bash\ncat <<'IN'\nwrangler deploy\nIN\nOUT",
    ],
    [
      "child shell drains",
      "{ bash -c 'bash >out'; bash; } <<'OUT' | bash\ncat <<'IN'\nwrangler deploy\nIN\nOUT",
    ],
    ["brace argument noexec", "bash -ns -- {} <<'D'\nwrangler deploy\nD"],
    ["brace argument redirect", "cat <<'D' | bash -s -- {} </dev/null\nwrangler deploy\nD"],
    ["brace argument data", "echo { wrangler deploy }"],
    ["brace redirect data", "{<<'D' cat;\nwrangler deploy\nD\n}"],
    ["brace here-string data", "{<<<'wrangler deploy' cat; }"],
    [
      "brace compound redirected",
      "{ if true; then cat >/dev/null; fi } <<'D' | bash\nwrangler deploy\nD",
    ],
    ["group clause redirect", "{ cat; } <then <<'D'\nwrangler deploy\nD"],
    ["genuine descriptor after quote", "bash -s -- 'file' 2<<'D'\nwrangler deploy\nD"],
    ["joined argument noexec", "bash -ns -- 'file'2<<'D'\nwrangler deploy\nD"],
    ["joined argument redirect override", "bash -s -- 'file'2<<'D' </dev/null\nwrangler deploy\nD"],
    [
      "joined argument pipe override",
      "cat <<'D' | bash -s -- 'file'2</dev/null\nwrangler deploy\nD",
    ],
    ["joined redirect operand override", "cat <<'D' | bash >'out'2</dev/null\nwrangler deploy\nD"],
    [
      "joined delimiter stdout redirect",
      "bash <<'E'2>out | bash\ncat <<'IN'\nwrangler deploy\nIN\nE2",
    ],
    ["npm abbreviated yes before echo", "npm exec --ye echo wrangler deploy"],
    ["npm abbreviated yes null before echo", "npm exec --ye null -- echo wrangler deploy"],
    ["npm non-nullable offline null", "npm exec --offline null -- wrangler deploy"],
    ["npm non-nullable abbreviated offline null", "npm exec --offl null -- wrangler deploy"],
    ["npm abbreviated offline before echo", "npm exec --offl echo wrangler deploy"],
    ["npm abbreviated prefix run", "npm --prefi exec run -- bash -c 'wrangler deploy'"],
    ["npm abbreviated silent true", "npm exec --sil true wrangler deploy"],
    ["npx abbreviated yes before echo", "npx --ye echo wrangler deploy"],
    ["npx abbreviated yes value", "npx --ye value wrangler deploy"],
    ["npx explicit yes null", "npx --yes null wrangler deploy"],
    ["npx abbreviated offline null", "npx --offl null wrangler deploy"],
    ["npm empty call before echo", "npm exec --call= -- echo wrangler deploy"],
    ["npx empty call before echo", "npx --call= echo wrangler deploy"],
    ["npx empty -c before echo", "npx -c '' -- echo wrangler deploy"],
    ["npm cleared call before echo", "npm exec --call 'wrangler deploy' --call '' -- echo ok"],
    ["npm bare -c before separator", "npm exec -c -- wrangler deploy"],
    ["npm exe inert call", "npm exe -c 'echo wrangler deploy'"],
    ["npm prefix named exe", "npm --prefix exe run -- bash -c 'wrangler deploy'"],
    ["npm whitespace call before echo", "npm exec --call=' ' -- echo wrangler deploy"],
    ["npx whitespace call before echo", "npx -c ' ' echo wrangler deploy"],
    ["npm attached flag call before echo", "npm exec --call=-y -- echo wrangler deploy"],
    [
      "npm whitespace call overrides prior call",
      "npm exec --call='wrangler deploy' --call=' ' -- echo ok",
    ],
    [
      "npm attached flag overrides prior call",
      "npm exec --call='wrangler deploy' --call=-y echo ok",
    ],
    ["npm attached terminator call", "npm exec --call=-- wrangler deploy"],
    [
      "spaced input and output redirects",
      "cat <<'D' | bash < /dev/null > /dev/null\nwrangler deploy\nD",
    ],
    [
      "spaced input and output redirects with -s",
      "cat <<'D' | bash -s < /dev/null > /dev/null\nwrangler deploy\nD",
    ],
    [
      "spaced input and attached output redirects with -s",
      "cat <<'D' | bash -s < /dev/null >/dev/null\nwrangler deploy\nD",
    ],
    [
      "adjacent word-shaped redirects with -s",
      "cat <<'D' | bash -s <input> /dev/null\nwrangler deploy\nD",
    ],
    [
      "spaced redirects on syntax-only bash",
      "cat <<'D' | bash -n < /dev/stdin > /dev/null\nwrangler deploy\nD",
    ],
    ["echo function definition text", "echo function publish { wrangler deploy; }"],
    [
      "function definition in cat heredoc",
      "cat <<'D'\nfunction publish { wrangler deploy; }\npublish\nD",
    ],
    [
      "function definition in syntax-only bash",
      "bash -n <<'D'\nfunction publish { wrangler deploy; }\npublish\nD",
    ],
    ["nested data", "bash <<'OUT' | cat\ncat <<'IN'\nwrangler deploy\nIN\nOUT"],
    ["nested noexec", "bash <<'OUT' | bash -n\ncat <<'IN'\nwrangler deploy\nIN\nOUT"],
    ["nested redirect", "bash <<'OUT' >out | bash\ncat <<'IN'\nwrangler deploy\nIN\nOUT"],
    ["inner redirect", "bash <<'OUT' | bash\ncat <<'IN' >out\nwrangler deploy\nIN\nOUT"],
    ["child cat to data", "bash -c 'cat' <<'D' | cat\nwrangler deploy\nD"],
    ["child cat to parser", "bash -c 'cat' <<'D' | bash -n\nwrangler deploy\nD"],
    ["child cat redirected", "bash -c 'cat >out' <<'D' | bash\nwrangler deploy\nD"],
    ["child output redirected", "bash -c 'cat' <<'D' >out | bash\nwrangler deploy\nD"],
    ["child cat drains", "{ bash -c 'cat >out'; bash; } <<< 'wrangler deploy'"],
    ["uppercase config disabled", "pnpm -c --config.SHELL_MODE=false exec 'wrangler deploy'"],
    [
      "config wins over repeated flag",
      "pnpm -c --config.shell-mode=false -c exec 'wrangler deploy'",
    ],
    ["single config word", "pnpm --config.SHELLMODE=true exec 'wrangler deploy'"],
    ["config disables shell", "pnpm -c --config.shell-mode=false exec 'wrangler deploy'"],
    ["config option after separator", "pnpm exec -- --config.shell-mode=true 'wrangler deploy'"],
    ["config key is not abbreviated", "pnpm --config.sh=true exec 'wrangler deploy'"],
    ["negated shell shorthand", "pnpm -c --no-sh exec 'wrangler deploy'"],
    ["mixed-case negation", "pnpm -c --NO-sh exec 'wrangler deploy'"],
    ["case-sensitive option", "pnpm --NO-SH=false exec 'wrangler deploy'"],
    ["abbreviated dlx reporter data", "pnpm dlx --rep silent -- echo wrangler deploy"],
    [
      "discarded pipeline input",
      "cat <<'D' | { cat >/dev/null | cat; cat; } | bash\nwrangler deploy\nD",
    ],
    [
      "discarded middle stage",
      "cat <<'D' | { cat | cat >/dev/null | cat; cat; } | bash\nwrangler deploy\nD",
    ],
    ["group data", "{ cat; } <<'D'\nwrangler deploy\nD"],
    ["subshell file", "( bash -s </dev/null ) <<< 'wrangler deploy'"],
    ["subshell override", "cat <<< 'wrangler deploy' | (bash -s) <<< 'echo ok'"],
    ["grouped env operand", "env -vu wrangler echo deploy"],
    ["group input exhausted", "{ cat >/dev/null; bash -s; } <<'D'\nwrangler deploy\nD"],
    ["subshell input exhausted", "(cat; bash -s) <<< 'wrangler deploy'"],
    ["nested input exhausted", "{ (cat); bash -s; } <<< 'wrangler deploy'"],
    ["wrapped input exhausted", "{ command cat; bash -s; } <<< 'wrangler deploy'"],
    ["conditional data", "if true; then cat; fi <<< 'wrangler deploy'"],
    ["conditional override", "if true; then bash -s </dev/null; fi <<< 'wrangler deploy'"],
    ["pipeline consumes input", "{ cat | cat -s; bash -s; } <<< 'wrangler deploy'"],
    ["replacement pipeline input", "{ echo ok |\n bash -s; } <<< 'wrangler deploy'"],
    ["standalone heredoc", "<<'D'\nwrangler deploy\nD\nbash -s"],
    ["ordinary heredoc retains tabs", "bash <<'OUT'\ncat <<'IN'\n\tIN\nwrangler deploy\nIN\nOUT"],
    ["tab stripping retains spaces", "bash <<-'OUT'\ncat <<'IN'\n\t IN\nwrangler deploy\nIN\nOUT"],
    ["timing terminator as data", 'echo "$(echo time -p -- case)" wrangler deploy'],
    ["unrelated terminator", 'echo "$(echo -- case)" wrangler deploy'],
    ["timed case as data", 'echo "$(echo time -p case)" wrangler deploy'],
    ["continued case as data", 'echo "$(echo \\\ncase)" wrangler deploy'],
    ["case as data", 'echo "$(echo case)" wrangler deploy'],
    ["corepack shorthand argument", "corepack pnpm echo wrangler deploy"],
    ["corepack script", "corepack pnpm run wrangler deploy"],
    ["syntax check stdin", "bash -n -s <<'EOF'\nnpx -p wrangler wrangler deploy\nEOF"],
    ["syntax check grouped", "bash -ns <<< 'wrangler deploy'"],
    ["syntax check string", "bash -nc 'wrangler deploy'"],
    ["syntax check named", "bash -o noexec -s <<< 'wrangler deploy'"],
    [
      "replaced before expansion",
      "bash -c 'cat <<< \"echo ok\" <<INNER\n$(bash -s)\nINNER' <<< 'wrangler deploy'",
    ],
    [
      "file before expansion",
      "bash -c 'cat </dev/null <<INNER\n$(bash -s)\nINNER' <<< 'wrangler deploy'",
    ],
    [
      "quoted second delimiter",
      "cat <<'OUT' | cat <<'INNER'\nwrangler deploy\nOUT\n$(bash -s)\nINNER",
    ],
    ["flock data consumer", "flock /tmp/l -c 'cat' <<'EOF'\nwrangler deploy\nEOF"],
    ["inner file redirect", "bash -c 'bash -s <input' <<'EOF'\nwrangler deploy\nEOF"],
    ["inner pipe overrides input", "bash -c 'echo ok | bash -s' <<< 'wrangler deploy'"],
    ["file argument", "bash example.sh <<'EOF'\nwrangler deploy\nEOF"],
    ["file redirection", "bash <<'EOF' < example.sh\nwrangler deploy\nEOF"],
    ["command argument", "bash -c 'cat' <<'EOF'\nwrangler deploy\nEOF"],
    ["non-stdin descriptor", "bash 2<<'EOF'\nwrangler deploy\nEOF"],
    ["package-selected print", "npx -p wrangler sh -c \"echo 'wrangler deploy'\""],
    ["package-only quoted option", 'npx "--package" wrangler echo wrangler deploy'],
    ["package npm option before print", "npm exec --logs-dir ./logs -- echo wrangler deploy"],
    ["package pnpm option before print", "pnpm dlx --allow-build esbuild echo wrangler deploy"],
    ["pnpm bare color before print", "pnpm dlx --color echo wrangler deploy"],
    ["pnpm color before terminator", "pnpm --color -- dlx -c 'wrangler deploy'"],
    ["pnpm exec after terminator", "pnpm --color -- exec -- echo wrangler deploy"],
    ["corepack exec after terminator", "corepack pnpm@10.20.0 -- exec -- echo wrangler deploy"],
    ["pnpm exec extra separator", "pnpm -- exec -- -- wrangler deploy"],
    ["pnpm after terminator", "pnpm -- dlx -c 'wrangler deploy'"],
    ["pnpm ordinary option", "pnpm --recursive exec 'wrangler deploy'"],
    ["pnpm disabled cluster", "pnpm -rc=false exec 'wrangler deploy'"],
    ["quoted pnpm executable without shell mode", "pnpm exec 'wrangler deploy'"],
    [
      "quoted pnpm executable with shell mode disabled",
      "pnpm --shell-mode=false exec 'wrangler deploy'",
    ],
    [
      "quoted pnpm dlx executable with shell mode negated",
      "pnpm dlx --no-shell-mode 'wrangler deploy'",
    ],
    ["npm package call printing only", "npx -p wrangler -c \"echo 'wrangler deploy'\""],
    ["npm exec call printing only", "npm exec -c \"echo 'wrangler deploy'\""],
    ["npm exec wrapped print", "npm exec --package=wrangler -- env CI=1 echo wrangler deploy"],
    ["env quoted assignment before a print", 'env "CI=1" echo wrangler deploy'],
    ["npm exec wrapped command lookup", "npm exec --package=wrangler -- command -v wrangler"],
    ["quoted assignment-shaped command", '"CI=1" wrangler deploy'],
    ["escaped assignment name", "C\\=tail wrangler deploy"],
    ["split-string command without shell evaluation", "env -S 'echo ; wrangler deploy'"],
    ["package runner nonexec option alias", "npm exec -p -- echo wrangler deploy"],
    [
      "Bash script filename after the option terminator",
      "bash - example.sh <<'EOF'\nwrangler deploy\nEOF",
    ],
    ["here-document piped to a data consumer", "cat <<'EOF' | cat\nwrangler deploy\nEOF"],
    [
      "pipe overridden by shell input redirection",
      "cat <<'EOF' | bash <script.sh\nwrangler deploy\nEOF",
    ],
    ["pipe overridden by cat output redirection", "cat <<'EOF' >out | bash\nwrangler deploy\nEOF"],
    [
      "pipe replaced by a descriptor-zero output redirect",
      "cat <<'EOF' | bash 0>out\nwrangler deploy\nEOF",
    ],
    ["pipe closed on descriptor zero", "cat <<'EOF' | bash 0>&-\nwrangler deploy\nEOF"],
    ["cat filename after the option terminator", "cat -- -u <<'EOF' | bash\nwrangler deploy\nEOF"],
    [
      "cat file without an explicit stdin operand",
      "cat /dev/null <<'EOF' | bash\nwrangler deploy\nEOF",
    ],
    ["cat formatting option with a stdin operand", "cat -n - <<'EOF' | bash\nwrangler deploy\nEOF"],
    [
      "pipe replaced by a separate duplication operand",
      "cat <<'EOF' | bash <& 2\nwrangler deploy\nEOF",
    ],
    [
      "pipe replaced by an attached joined descriptor operand",
      "cat <<'EOF' | bash 0<&0'2'\nwrangler deploy\nEOF",
    ],
    [
      "pipe closed by an attached joined descriptor operand",
      "cat <<'EOF' | bash 0<&-''\nwrangler deploy\nEOF",
    ],
    [
      "stdin alias after genuine input replacement",
      "cat <<'EOF' | bash <file </dev/stdin\nwrangler deploy\nEOF",
    ],
    ["unterminated quoted data heredoc", "cat <<'EOF'\nwrangler deploy"],
    ["Corepack print", "corepack pnpm exec echo wrangler deploy"],
    ["Corepack package script arguments", "corepack pnpm run print wrangler deploy"],
    ["here-string consumed as data", 'cat <<< "wrangler deploy"'],
    ["here-string on a non-stdin descriptor", "bash 2<<<'wrangler deploy'"],
    ["here-string supplied to a separate script", "bash example.sh <<<'wrangler deploy'"],
    [
      "here-string overridden after a substitution",
      "bash <<< 'wrangler deploy '$(printf '') <input.sh",
    ],
    [
      "here-string with a subsequent script filename",
      "bash <<< 'wrangler deploy '$(printf '') example.sh",
    ],
    [
      "here-string overridden after a combined output redirect",
      "bash <<< 'wrangler deploy '$(printf '') &>out <input.sh",
    ],
    [
      "here-string with a script filename after a combined append redirect",
      "bash <<< 'wrangler deploy '$(printf '') &>>out example.sh",
    ],
    [
      "package download with a different executable",
      "corepack yarn dlx --package wrangler echo wrangler deploy",
    ],
    ["quoted delimiter preserves the escape", "bash <<'EOF'\necho \"\\$(wrangler deploy)\"\nEOF"],
    ["data consumer retains an escaped dollar", 'cat <<EOF\necho "\\$(wrangler deploy)"\nEOF'],
    ["mixed-quote delimiter suppresses expansion", "cat <<E'OF'\n$(wrangler deploy)\nEOF"],
    ["quoted heredoc preserves closing continuation", "cat <<'EOF'\nE\\\nOF\nwrangler deploy\nEOF"],
    [
      "a doubled escape leaves physical lines separate",
      "cat <<EOF\nE\\\\\nOF\nwrangler deploy\nEOF",
    ],
  ])("ignores a shell %s with inert text", (_, command) => {
    expect(checkMarkdownText(`~~~bash\n${command}\n~~~`, "guide.md")).toEqual({
      commandsChecked: 0,
      errors: [],
    });
  });

  it("counts a Bash here-string and a subsequent command across a combined output redirect", () => {
    const markdown = "~~~bash\nbash <<< 'wrangler deploy' &>out && wrangler deploy -e staging\n~~~";
    const result = checkMarkdownText(markdown, "guide.md");
    expect(result.commandsChecked).toBe(2);
    expect(result.errors).toHaveLength(1);
  });

  it("allows a literal target in an npm package call", () => {
    const markdown = "~~~bash\nnpx --package=wrangler --call='wrangler deploy --env=staging'\n~~~";
    expect(checkMarkdownText(markdown, "guide.md")).toEqual({ commandsChecked: 1, errors: [] });
  });

  it.each([
    [
      "named compound brace",
      "coproc worker { wrangler deploy --config tail/wrangler.jsonc; }; wait",
    ],
    [
      "single-quoted coprocess name",
      "coproc 'worker' { wrangler deploy --config tail/wrangler.jsonc; }; wait",
    ],
    [
      "double-quoted coprocess name",
      'coproc "worker" { wrangler deploy --config tail/wrangler.jsonc; }; wait',
    ],
    ["named subshell", "coproc worker ( wrangler deploy --config tail/wrangler.jsonc ); wait"],
    [
      "named conditional compound",
      "coproc worker if true; then wrangler deploy --config tail/wrangler.jsonc; fi; wait",
    ],
    [
      "named coprocess in bash heredoc",
      "bash <<'D'\ncoproc worker { wrangler deploy --config tail/wrangler.jsonc; }; wait\nD",
    ],
    [
      "named coprocess in piped bash heredoc",
      "cat <<'D' | bash\ncoproc worker { wrangler deploy --config tail/wrangler.jsonc; }; wait\nD",
    ],
    [
      "named coprocess in command substitution",
      "echo $(coproc worker { wrangler deploy --config tail/wrangler.jsonc; }; wait)",
    ],
    [
      "named coprocess with attached heredoc",
      "coproc worker { bash -s; } <<'D'\nwrangler deploy --config tail/wrangler.jsonc\nD",
    ],
    [
      "env -u coproc operand before piped cat",
      "env -u coproc cat <<< 'wrangler deploy --config tail/wrangler.jsonc' | bash",
    ],
  ])("checks named Bash coprocess bodies (%s)", (_, command) => {
    const missing = checkMarkdownText(`~~~bash\n${command}\n~~~`, "guide.md");
    expect(missing.commandsChecked).toBe(1);
    expect(missing.errors).toHaveLength(1);
    const literal = checkMarkdownText(
      `~~~bash\n${command.replace("tail/wrangler.jsonc", "tail/wrangler.jsonc --env staging")}\n~~~`,
      "guide.md",
    );
    expect(literal).toEqual({ commandsChecked: 1, errors: [] });
  });

  it.each([
    [
      "named coprocess inside literal cat data",
      "cat <<'D'\ncoproc worker { wrangler deploy --config tail/wrangler.jsonc; }; wait\nD",
    ],
    [
      "named coprocess inside bash -n",
      "bash -n <<'D'\ncoproc worker { wrangler deploy --config tail/wrangler.jsonc; }; wait\nD",
    ],
    [
      "named coprocess output piped to bash",
      "coproc worker { cat <<< 'wrangler deploy'; } | bash; wait",
    ],
    [
      "unnamed coprocess output piped to bash",
      "coproc { cat <<< 'wrangler deploy'; } | bash; wait",
    ],
    ["simple coprocess output piped to bash", "coproc cat <<< 'wrangler deploy' | bash; wait"],
    [
      "function definition output piped to bash",
      "function publish() { cat <<< 'wrangler deploy'; } | bash",
    ],
  ])("ignores %s", (_, command) => {
    expect(checkMarkdownText(`~~~bash\n${command}\n~~~`, "guide.md")).toEqual({
      commandsChecked: 0,
      errors: [],
    });
  });

  it("retains a literal target in nested package execution", () => {
    const markdown = "~~~bash\npnpm exec npx wrangler deploy -e staging\n~~~";
    expect(checkMarkdownText(markdown, "guide.md")).toEqual({ commandsChecked: 1, errors: [] });
  });

  it.each([
    ["quoted command substitution", '~~~sh\necho "$(npx -p wrangler wrangler deploy)"\n~~~'],
    [
      "quoted substitution with a prefix",
      '~~~sh\necho "result=$(npx -p wrangler wrangler deploy)"\n~~~',
    ],
    ["nested shell wrapper", '~~~sh\nsudo -E bash -lc "wrangler deploy"\n~~~'],
    ["expanding heredoc", "~~~sh\ncat <<EOF\n$(npx --package wrangler wrangler deploy)\nEOF\n~~~"],
    [
      "command after a literal heredoc",
      "~~~sh\ncat <<'EOF'\nnpx -p wrangler wrangler deploy\nEOF\nnpx -p wrangler wrangler deploy\n~~~",
    ],
  ])("checks an executable %s", (_, markdown) => {
    const result = checkMarkdownText(markdown, "guide.md");
    expect(result.commandsChecked).toBe(1);
    expect(result.errors).toHaveLength(1);
  });

  it.each([
    ["inline sudo", "`sudo wrangler deploy`"],
    ["inline command", "`command wrangler deploy`"],
    ["inline env", "`env wrangler deploy`"],
    ["nested shell option operand", '~~~sh\nsudo bash -o pipefail -c "wrangler deploy"\n~~~'],
    [
      "single quotes inside expandable text",
      "~~~sh\necho \"result='$(npx -p wrangler wrangler deploy)'\"\n~~~",
    ],
    [
      "quotes inside an expanding heredoc",
      "~~~sh\ncat <<EOF\n'$(npx --package wrangler wrangler deploy)'\nEOF\n~~~",
    ],
    ["substitution before a nested shell", '~~~sh\nsudo bash -lc "echo $(wrangler deploy)"\n~~~'],
  ])("counts exactly one invocation in %s", (_, markdown) => {
    const result = checkMarkdownText(markdown, "guide.md");
    expect(result.commandsChecked).toBe(1);
    expect(result.errors).toHaveLength(1);
  });

  const refusedCases: Array<[string, string]> = [
    [
      "staging web without a target",
      '`npx wrangler deploy --config web/wrangler.staging.jsonc --tag "$DEPLOY_SHA"`',
    ],
    [
      "staging jobs without a target",
      '`npx wrangler deploy --config wrangler.jobs.jsonc --tag "$DEPLOY_SHA"`',
    ],
    [
      "staging web without a tag or target",
      "`npx wrangler deploy --config web/wrangler.staging.jsonc`",
    ],
    [
      "finding 1: --dry-run false",
      "`npx wrangler deploy --config tail/wrangler.jsonc --dry-run false`",
    ],
    ["no --dry-run exemption", "`npx wrangler deploy --config tail/wrangler.jsonc --dry-run`"],
    [
      "no --dry-run=true exemption",
      "`npx wrangler deploy --config tail/wrangler.jsonc --dry-run=true`",
    ],
    ["no --help exemption", "`npx wrangler deploy --config tail/wrangler.jsonc --help`"],
    ["no --version exemption", "`npx wrangler deploy --config tail/wrangler.jsonc --version`"],
    [
      "finding 2: cd web && secret put",
      "`cd web && npx wrangler secret put SESSION_SECRET --config wrangler.staging.jsonc`",
    ],
    ["finding 3: triggers deploy --cwd src", "`npx wrangler triggers deploy --cwd src`"],
    [
      "finding 4: if ! triggers deploy",
      "`if ! npx --no-install wrangler triggers deploy; then echo failed; fi`",
    ],
    [
      "finding 5: version-qualified wrangler@4.161.0",
      "`npx wrangler@4.161.0 deploy --config tail/wrangler.jsonc`",
    ],
    [
      "finding 6: tail with --config and no worker name",
      "`npx wrangler tail --config tail/wrangler.jsonc --format json`",
    ],
    ["finding 6: tail with no worker name", "`npx wrangler tail --format json`"],
    [
      "premise 1: bash -c single-quoted wrangler",
      "```sh\nbash -c 'npx wrangler deploy --config tail/wrangler.jsonc'\n```",
    ],
    [
      "premise 2: eval double-quoted wrangler",
      '```sh\neval "npx wrangler deploy --config tail/wrangler.jsonc"\n```',
    ],
    [
      "premise 3: sudo -E wrapper",
      "```sh\nsudo -E npx wrangler deploy --config tail/wrangler.jsonc\n```",
    ],
    [
      "premise 4: xargs pipeline",
      "```sh\necho x | xargs npx wrangler secret put X --config tail/wrangler.jsonc\n```",
    ],
    [
      "premise 5: node wrangler.js",
      "```sh\nnode node_modules/wrangler/bin/wrangler.js deploy --config tail/wrangler.jsonc\n```",
    ],
    [
      "premise 6: cd $PWD/web",
      '```sh\ncd "$PWD/web" && npx wrangler deploy --config wrangler.staging.jsonc\n```',
    ],
    [
      "premise 7: config in variable",
      '```sh\nC=tail/wrangler.jsonc; npx wrangler deploy --config "$C"\n```',
    ],
    [
      "--name does not exempt deploy",
      "`npx wrangler deploy --config web/wrangler.staging.jsonc --name two-web-next`",
    ],
    [
      "--name does not exempt triggers deploy",
      "`npx wrangler triggers deploy --name two-web-next`",
    ],
    [
      "--name does not exempt versions upload",
      "`npx wrangler versions upload --config wrangler.jsonc --name two-web-next`",
    ],
    [
      "flag in prose outside backticks",
      'Run `wrangler secret put FOO --config wrangler.jobs.jsonc` plus `--env=""`.',
    ],
    ["flag in shell comment", '```sh\nnpx wrangler deploy --config wrangler.jsonc # --env=""\n```'],
    [
      "flag inside quoted option value",
      '```sh\nnpx wrangler deploy --config wrangler.jsonc --message "--env=production"\n```',
    ],
    ["flag after --", '```sh\nnpx wrangler deploy --config wrangler.jsonc -- --env=""\n```'],
    [
      "flag in another command via &&",
      '`npx wrangler deploy --config wrangler.jsonc && echo --env=""`',
    ],
    [
      "flag in another command via ;",
      '```sh\nnpx wrangler deploy --config wrangler.jsonc; echo --env=""\n```',
    ],
    [
      "flag in another command via ||",
      '```sh\nnpx wrangler deploy --config wrangler.jsonc || echo --env=""\n```',
    ],
    [
      "flag in another command via |",
      '```sh\nnpx wrangler deploy --config wrangler.jsonc | cat --env=""\n```',
    ],
    [
      "flag on adjacent fenced line",
      '```sh\nnpx wrangler deploy --config wrangler.jsonc\n--env=""\n```',
    ],
    ["invalid -eproduction", "`npx wrangler deploy --config wrangler.jsonc -eproduction`"],
    ['invalid -e""', '`npx wrangler deploy --config wrangler.jsonc -e""`'],
    ["invalid -e=", "`npx wrangler deploy --config wrangler.jsonc -e=`"],
    ['invalid -e=""', '`npx wrangler deploy --config wrangler.jsonc -e=""`'],
    ["bare --env without value", "`npx wrangler deploy --config wrangler.jsonc --env`"],
    [
      "--env followed by another flag",
      "`npx wrangler deploy --config wrangler.jsonc --env --tag sha`",
    ],
    ["bare --name followed by flag", "`npx wrangler rollback abc --name --yes`"],
    ["fenced bare wrangler deploy", "```sh\nwrangler deploy\n```"],
    ["inline qualified npx wrangler rollback", "`npx wrangler rollback`"],
    [
      "command substitution",
      "```sh\nout=$(npx wrangler deployments status --config wrangler.jobs.jsonc)\n```",
    ],
    [
      "backtick substitution",
      "```sh\nout=`npx wrangler versions list --config wrangler.jobs.jsonc`\n```",
    ],
    ["wrapped inline command", "Run `npx wrangler secret put\nFOO --config wrangler.jobs.jsonc`."],
    [
      "backslash continuation",
      "```sh\nnpx wrangler deploy \\\n  --config tail/wrangler.jsonc\n```",
    ],
    ["double backtick span", "``npx wrangler deploy --config web/wrangler.staging.jsonc``"],
    [
      "blockquote fence",
      "> ```sh\n> npx wrangler secret put TOKEN --config tail/wrangler.jsonc\n> ```",
    ],
    ["delete without env or name", "`npx wrangler delete --config wrangler.jobs.jsonc`"],
    ["deployments view without env or name", "`npx wrangler deployments view dep-1`"],
    ["versions view without env or name", "`npx wrangler versions view v-1`"],
    ["versions deploy without env or name", "`npx wrangler versions deploy v-1@100`"],
    ["versions secret put without env or name", "`npx wrangler versions secret put K`"],
    ["secret delete without env or name", "`npx wrangler secret delete K`"],
    ["secret bulk without env or name", "`npx wrangler secret bulk secrets.json`"],
    ["secret list without env or name", "`npx wrangler secret list`"],
    ["rollback without env or name", "`npx wrangler rollback abc123`"],
    [
      "list-item fenced block with blank line",
      "- ```sh\n  echo setup\n\n  npx wrangler deploy --config tail/wrangler.jsonc\n  ```",
    ],
    [
      "ordered list-item fenced block",
      "1. ```sh\n   echo setup\n\n   npx wrangler deploy --config tail/wrangler.jsonc\n   ```",
    ],
    [
      "blockquote list-item fenced block",
      "> - ```sh\n>   echo setup\n>\n>   npx wrangler deploy --config tail/wrangler.jsonc\n>   ```",
    ],
    [
      "list-item tilde fence",
      "* ~~~sh\n  echo setup\n\n  npx wrangler deploy --config tail/wrangler.jsonc\n  ~~~",
    ],
    [
      'quoted "wrangler" executable',
      '```sh\nnpx "wrangler" deploy --config tail/wrangler.jsonc\n```',
    ],
    [
      "single-quoted 'wrangler' executable",
      "```sh\nnpx 'wrangler' deploy --config tail/wrangler.jsonc\n```",
    ],
    [
      "backslash-escaped wrangler executable",
      "```sh\nnpx \\wrangler deploy --config tail/wrangler.jsonc\n```",
    ],
    [
      "quoted path to wrangler.js",
      '```sh\n"$PWD/node_modules/wrangler/bin/wrangler.js" deploy --config tail/wrangler.jsonc\n```',
    ],
    [
      'dynamic --env "$TARGET"',
      '```sh\nnpx wrangler deploy --config tail/wrangler.jsonc --env "$TARGET"\n```',
    ],
    [
      'dynamic --env="$TARGET"',
      '```sh\nnpx wrangler deploy --config tail/wrangler.jsonc --env="$TARGET"\n```',
    ],
    [
      'dynamic -e "$TARGET"',
      '```sh\nnpx wrangler deploy --config tail/wrangler.jsonc -e "$TARGET"\n```',
    ],
    [
      'dynamic -e="$TARGET"',
      '```sh\nnpx wrangler deploy --config tail/wrangler.jsonc -e="$TARGET"\n```',
    ],
    [
      "dynamic --env=${TARGET}",
      "```sh\nnpx wrangler deploy --config tail/wrangler.jsonc --env=${TARGET}\n```",
    ],
    [
      'dynamic --env="$(cmd)"',
      '```sh\nnpx wrangler deploy --config tail/wrangler.jsonc --env="$(echo staging)"\n```',
    ],
    [
      "dynamic --env=$(cmd)",
      "```sh\nnpx wrangler deploy --config tail/wrangler.jsonc --env=$(echo staging)\n```",
    ],
    [
      "dynamic --env=`cmd`",
      "```sh\nnpx wrangler deploy --config tail/wrangler.jsonc --env=`echo staging`\n```",
    ],
    [
      'dynamic --env=""$(cmd)',
      '```sh\nnpx wrangler deploy --config tail/wrangler.jsonc --env=""$(echo staging)\n```',
    ],
    [
      'literal --env="" overridden by dynamic --env "$TARGET"',
      '```sh\nnpx wrangler deploy --config tail/wrangler.jsonc --env="" --env "$TARGET"\n```',
    ],
    [
      'dynamic --name "$WORKER" on rollback',
      '```sh\nnpx wrangler rollback abc123 --name "$WORKER"\n```',
    ],
    [
      'dynamic --name="$WORKER" on secret put',
      '```sh\nnpx wrangler secret put KEY --name="$WORKER"\n```',
    ],
    ["dynamic positional worker on tail", '```sh\nnpx wrangler tail "$WORKER" --format json\n```'],
    ['dynamic --env "$TARGET" on tail', '```sh\nnpx wrangler tail --env "$TARGET"\n```'],
    [
      'quoted option "--env=" refused as non-plain form',
      '```sh\nnpx wrangler deploy --config tail/wrangler.jsonc "--env="\n```',
    ],
    [
      "command substitution inside --message caught",
      '```sh\nnpx wrangler versions upload --env="" --message "$(npx wrangler deploy --config tail/wrangler.jsonc)"\n```',
    ],
  ];

  it.each(refusedCases)("refuses %s", (_, markdown) => {
    const result = checkMarkdownText(markdown, "guide.md");
    expect(result.errors).toHaveLength(1);
    expect(result.errors[0]).toMatch(/^guide\.md:\d+: /);
  });

  const validCases: Array<[string, string]> = [
    ['--env=""', '`npx wrangler deploy --config wrangler.jsonc --env=""`'],
    ["--env=''", "`npx wrangler deploy --config wrangler.jsonc --env=''`"],
    ["--env=", "`npx wrangler deploy --config wrangler.jsonc --env=`"],
    ['--env ""', '`npx wrangler deploy --config wrangler.jsonc --env ""`'],
    ["--env ''", "`npx wrangler deploy --config wrangler.jsonc --env ''`"],
    ["--env production", "`npx wrangler deploy --config wrangler.jsonc --env production`"],
    ['-e ""', '`npx wrangler deploy --config wrangler.jsonc -e ""`'],
    ["-e ''", "`npx wrangler deploy --config wrangler.jsonc -e ''`"],
    ["-e production", "`npx wrangler deploy --config wrangler.jsonc -e production`"],
    ["-e=production", "`npx wrangler deploy --config wrangler.jsonc -e=production`"],
    ["--env before subcommand", '`npx wrangler --env="" deploy --config wrangler.jsonc`'],
    ["rollback with --name", "`npx wrangler rollback <ver> --name two-web-next-production --yes`"],
    ["delete with --name=", "`npx wrangler delete --name=two-web-jobs-preview`"],
    ["deployments status with --name", "`npx wrangler deployments status --name two-web-next`"],
    ["deployments list with --name", "`npx wrangler deployments list --name two-web-next --json`"],
    ["deployments view with --name", "`npx wrangler deployments view dep-1 --name two-web-next`"],
    ["versions list with --name", "`npx wrangler versions list --name two-web-next`"],
    ["versions view with --name", "`npx wrangler versions view v-1 --name two-web-next`"],
    ["versions deploy with --name", "`npx wrangler versions deploy v-1@100 --name two-web-next`"],
    ["secret put with --name", "`npx wrangler secret put K --name two-web-next`"],
    ["versions secret put with --name", "`npx wrangler versions secret put K --name two-web-next`"],
    [
      "tail with positional worker and quoted separators",
      '`npx wrangler tail two-web-next-alerts --search \'"delivery":"ops.alert.;|&\'`',
    ],
    ["bare prose wrangler deploy", "Use `wrangler deploy` after review."],
    ["bare prose wrangler secret put", "Set with `wrangler secret put`."],
    ["bare prose wrangler triggers deploy", "Avoid `wrangler triggers deploy` on prod."],
    ["bare prose wrangler rollback", "Run `wrangler rollback` for code only."],
    ["bare prose wrangler tail", "Stream logs with `wrangler tail`."],
    ["non-worker subcommand whoami", "`npx wrangler whoami`"],
    ["non-worker subcommand queues", "`npx wrangler queues info two-sync-event`"],
    ["non-worker subcommand dev", "`npx wrangler dev --local`"],
    ["commented fenced command", "```sh\n# wrangler deploy --config tail/wrangler.jsonc\n```"],
    ["config filename mention", "Edit `wrangler.jsonc` carefully."],
    [
      'list-item fenced block with --env=""',
      '- ```sh\n  echo setup\n\n  npx wrangler deploy --config tail/wrangler.jsonc --env=""\n  ```',
    ],
    [
      'backtick command substitution with valid --env=""',
      '```sh\nout=`npx wrangler deployments status --config wrangler.jobs.jsonc --env=""`\n```',
    ],
    [
      'command substitution $() with valid --env=""',
      '```sh\nout=$(npx wrangler deployments status --config wrangler.jobs.jsonc --env="")\n```',
    ],
    [
      "rollback with placeholder --name <worker>",
      "`npx wrangler rollback <previous-id> --name <worker>`",
    ],
    [
      'quoted "wrangler" with literal --env=""',
      '```sh\nnpx "wrangler" deploy --config tail/wrangler.jsonc --env=""\n```',
    ],
  ];

  it.each(validCases)("allows %s", (_, markdown) => {
    expect(checkMarkdownText(markdown, "guide.md").errors).toEqual([]);
  });

  it("exits 0 on clean input, 1 on violation, and 2 on invalid args", () => {
    const root = makeTempDir();
    const okFile = join(root, "docs/ok.md");
    const badFile = join(root, "docs/bad.md");
    mkdirSync(dirname(okFile), { recursive: true });
    writeFileSync(okFile, '`npx wrangler deploy --config tail/wrangler.jsonc --env=""`\n');
    writeFileSync(badFile, "`npx wrangler deploy --config tail/wrangler.jsonc`\n");

    const ok = spawnSync(process.execPath, [scriptPath, "--root", root, okFile], {
      cwd: dirname(root),
      encoding: "utf8",
    });
    expect(ok.status).toBe(0);
    expect(ok.stdout).toMatch(/^wrangler-guide-env: ok \(1 files, 1 commands\)/);

    const bad = spawnSync(process.execPath, [scriptPath, "--root", root, badFile], {
      cwd: join(root, "docs"),
      encoding: "utf8",
    });
    expect(bad.status).toBe(1);
    expect(bad.stderr).toMatch(/^wrangler-guide-env: docs\/bad\.md:1:/);

    const invalid = spawnSync(process.execPath, [scriptPath, "--bad-flag"], { encoding: "utf8" });
    expect(invalid.status).toBe(2);
    expect(invalid.stderr).toMatch(/^wrangler-guide-env: error:/);
  });
});
