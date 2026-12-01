// ci.yml queue-mode (main push): reused=true only for verified exact-SHA merge-queue CI.
import { appendFileSync } from "node:fs";
import { requireSuccessfulMergeQueueCi } from "./staging-deploy-gate.mjs";

const { GITHUB_REPOSITORY: repository, GITHUB_SHA: sha, GITHUB_TOKEN: token } = process.env;
const full = (error) => console.log(`Running the full suite: ${error.message}`);
const evidence = await requireSuccessfulMergeQueueCi({ repository, sha }, { token }).catch(full);
if (evidence) console.log(`Reusing merge-queue CI run ${evidence.runId}.`);
appendFileSync(process.env.GITHUB_OUTPUT, `reused=${Boolean(evidence)}\n`);
