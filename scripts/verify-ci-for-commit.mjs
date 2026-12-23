#!/usr/bin/env node
/**
 * MeetDX GitHub Actions CI & Release Verification Helper
 *
 * Modes:
 *   --mode wait-ci          (default) Wait for and verify that `ci.yml` succeeded on ALL jobs for `--sha`
 *   --mode wait-release     Wait for `release.yml` triggered by `--tag` / `--sha` and print final release URL
 *   --mode check-release    Print "none" | "draft" | "published" for `--tag`
 *   --mode dispatch-release Trigger `workflow_dispatch` on `release.yml` for existing `--tag`
 *
 * Authentication (zero secrets stored on disk):
 *   1) process.env.GITHUB_TOKEN or process.env.GH_TOKEN
 *   2) `gh auth token` (optional, if GitHub CLI is installed & logged in)
 *   3) `git credential fill` (non-interactive lookup from Git Credential Manager / git credential store)
 *   4) Unauthenticated public read fallback (for read-only modes on public repos)
 */

import { execFileSync } from "node:child_process";

const args = process.argv.slice(2);
let mode = "wait-ci";
let repo = "salessystem-inc/meetdx";
let sha = "";
let tag = "";
let workflow = "ci.yml";
let minJobs = 10;
let appearTimeoutSec = 120;
let completeTimeoutSec = 2400; // 40 min
let pollIntervalSec = 15;

for (let i = 0; i < args.length; i += 1) {
  const a = args[i];
  if (a === "--mode" && i + 1 < args.length) mode = args[++i].trim();
  else if (a === "--repo" && i + 1 < args.length) repo = args[++i].trim();
  else if (a === "--sha" && i + 1 < args.length) sha = args[++i].trim();
  else if (a === "--tag" && i + 1 < args.length) tag = args[++i].trim();
  else if (a === "--workflow" && i + 1 < args.length) workflow = args[++i].trim();
  else if (a === "--min-jobs" && i + 1 < args.length) minJobs = Number(args[++i]) || 10;
  else if (a === "--appear-timeout" && i + 1 < args.length) appearTimeoutSec = Number(args[++i]) || 120;
  else if (a === "--complete-timeout" && i + 1 < args.length) completeTimeoutSec = Number(args[++i]) || 2400;
  else if (a === "--poll-interval" && i + 1 < args.length) pollIntervalSec = Number(args[++i]) || 15;
}

function resolveToken() {
  const envTok = process.env.GITHUB_TOKEN || process.env.GH_TOKEN || "";
  if (envTok.trim()) {
    return { token: envTok.trim(), source: "env" };
  }

  // Optional: GitHub CLI if installed & authenticated
  try {
    const out = execFileSync("gh", ["auth", "token"], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
      timeout: 5000,
    }).trim();
    if (out) {
      return { token: out, source: "gh" };
    }
  } catch {
    // gh not installed or not authenticated -> continue to git credential helper
  }

  // Non-interactive lookup from Git Credential Manager / git credential helper (never prompts!)
  try {
    const out = execFileSync("git", ["credential", "fill"], {
      input: "protocol=https\nhost=github.com\n\n",
      encoding: "utf8",
      stdio: ["pipe", "pipe", "ignore"],
      timeout: 5000,
      env: {
        ...process.env,
        GIT_TERMINAL_PROMPT: "0",
        GCM_INTERACTIVE: "never",
      },
    });
    for (const line of out.split(/\r?\n/)) {
      if (line.startsWith("password=")) {
        const pw = line.slice("password=".length).trim();
        if (pw) {
          return { token: pw, source: "git-credential" };
        }
      }
    }
  } catch {
    // No cached git credential available -> fall back to public unauthenticated read API
  }

  return { token: "", source: "public-unauthenticated" };
}

const auth = resolveToken();
const effectivePollSec = auth.token ? pollIntervalSec : Math.max(pollIntervalSec, 30);

async function ghApiFetch(apiPath, options = {}) {
  const url = `https://api.github.com${apiPath}`;
  const headers = {
    Accept: "application/vnd.github+json",
    "X-GitHub-Api-Version": "2022-11-28",
    "User-Agent": "MeetDX-Release-Verifier",
    ...(options.headers ?? {}),
  };
  if (auth.token) {
    headers.Authorization = `Bearer ${auth.token}`;
  }
  const res = await fetch(url, {
    method: options.method ?? "GET",
    headers,
    body: options.body,
  });
  return res;
}

async function ghApiJson(apiPath) {
  const res = await ghApiFetch(apiPath);
  if (!res.ok) {
    const body = await res.text().catch(() => "");
    if (res.status === 403 && !auth.token && body.toLowerCase().includes("rate limit")) {
      throw new Error(
        `GitHub public API rate limit exceeded. Set GITHUB_TOKEN or authenticate with Git/GitHub CLI (\`gh auth login\`).`
      );
    }
    throw new Error(`GitHub API ${apiPath} failed (HTTP ${res.status}): ${body.slice(0, 300)}`);
  }
  return res.json();
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function listWorkflowRuns(wfFile, headSha) {
  const qs = headSha
    ? `?head_sha=${encodeURIComponent(headSha)}&per_page=20`
    : `?per_page=20`;
  const data = await ghApiJson(
    `/repos/${repo}/actions/workflows/${encodeURIComponent(wfFile)}/runs${qs}`
  );
  return Array.isArray(data.workflow_runs) ? data.workflow_runs : [];
}

async function listRunJobs(runId) {
  const data = await ghApiJson(`/repos/${repo}/actions/runs/${runId}/jobs?per_page=100`);
  return Array.isArray(data.jobs) ? data.jobs : [];
}

async function verifyAllJobsSucceeded(run, requiredMinJobs) {
  const jobs = await listRunJobs(run.id);
  const failed = jobs.filter(
    (j) => j.status !== "completed" || j.conclusion !== "success"
  );
  if (jobs.length < requiredMinJobs) {
    return {
      ok: false,
      reason: `Expected at least ${requiredMinJobs} completed jobs, found ${jobs.length}`,
      jobs,
    };
  }
  if (failed.length > 0) {
    const summary = failed
      .map((j) => `${j.name} (${j.status}/${j.conclusion ?? "none"})`)
      .join(", ");
    return {
      ok: false,
      reason: `Not all jobs succeeded: ${summary}`,
      jobs,
    };
  }
  return { ok: true, reason: "", jobs };
}

async function runCheckRelease() {
  if (!tag) {
    throw new Error("--tag <vX.Y.Z> is required for --mode check-release");
  }
  let page = 1;
  while (page <= 10) {
    const list = await ghApiJson(`/repos/${repo}/releases?per_page=100&page=${page}`);
    if (!Array.isArray(list) || list.length === 0) {
      break;
    }
    const found = list.find((r) => r && r.tag_name === tag);
    if (found) {
      process.stdout.write(found.draft ? "draft" : "published");
      return;
    }
    if (list.length < 100) {
      break;
    }
    page += 1;
  }
  process.stdout.write("none");
}

async function runDispatchRelease() {
  if (!tag) {
    throw new Error("--tag <vX.Y.Z> is required for --mode dispatch-release");
  }
  if (!auth.token) {
    throw new Error(
      `Re-triggering release.yml for existing tag ${tag} requires GitHub API auth.\n` +
        `Either run \`gh auth login\`, set GITHUB_TOKEN, or trigger manually at:\n` +
        `https://github.com/${repo}/actions/workflows/release.yml`
    );
  }
  const wfFile = workflow === "ci.yml" ? "release.yml" : workflow;
  const res = await ghApiFetch(
    `/repos/${repo}/actions/workflows/${encodeURIComponent(wfFile)}/dispatches`,
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        ref: tag,
        inputs: { tag },
      }),
    }
  );
  if (res.status !== 204) {
    const body = await res.text().catch(() => "");
    throw new Error(
      `Failed to dispatch ${wfFile} for tag ${tag} (HTTP ${res.status}): ${body.slice(0, 250)}\n` +
        `You can trigger it manually at: https://github.com/${repo}/actions/workflows/${wfFile}`
    );
  }
  console.log(`[OK] Dispatched ${wfFile} for existing tag ${tag} (auth=${auth.source}).`);
}

async function runWaitCi() {
  if (!sha) {
    throw new Error("--sha <commit_sha> is required for --mode wait-ci");
  }
  const shortSha = sha.slice(0, 12);
  console.log(
    `[CI Gate] Checking workflow "${workflow}" on ${repo} for commit ${shortSha} (auth=${auth.source})...`
  );

  const startMs = Date.now();
  let lastLoggedState = "";

  while (true) {
    const runs = await listWorkflowRuns(workflow, sha);
    const elapsedSec = Math.floor((Date.now() - startMs) / 1000);

    // 1. Check if ANY completed successful run for this EXACT SHA already passed all jobs!
    const completedSuccessRuns = runs
      .filter((r) => r.status === "completed" && r.conclusion === "success")
      .sort((a, b) => new Date(b.created_at).getTime() - new Date(a.created_at).getTime());

    for (const r of completedSuccessRuns) {
      const check = await verifyAllJobsSucceeded(r, minJobs);
      if (check.ok) {
        console.log(
          `[OK] CI passed on commit ${shortSha}: Run #${r.run_number} (${check.jobs.length}/${check.jobs.length} jobs succeeded)`
        );
        console.log(`     URL: ${r.html_url}`);
        return;
      }
      console.log(
        `[WARN] Completed run #${r.run_number} did not satisfy strict all-jobs check: ${check.reason}`
      );
    }

    // 2. Check if there is an active (queued / in_progress) run for this SHA
    const activeRun = runs
      .filter((r) => r.status !== "completed")
      .sort((a, b) => new Date(b.created_at).getTime() - new Date(a.created_at).getTime())[0];

    if (activeRun) {
      const stateKey = `${activeRun.id}:${activeRun.status}`;
      if (stateKey !== lastLoggedState) {
        console.log(
          `[WAIT] CI Run #${activeRun.run_number} is ${activeRun.status}... (${activeRun.html_url})`
        );
        lastLoggedState = stateKey;
      } else {
        console.log(
          `[WAIT] CI Run #${activeRun.run_number} still ${activeRun.status} (${elapsedSec}s elapsed)...`
        );
      }
      if (elapsedSec >= completeTimeoutSec) {
        throw new Error(
          `Timed out after ${completeTimeoutSec}s waiting for CI Run #${activeRun.run_number} (${activeRun.html_url})`
        );
      }
      await sleep(effectivePollSec * 1000);
      continue;
    }

    // 3. No active run and no passing run -> if there is a failed/cancelled completed run, fail immediately!
    const latestRun = runs.sort(
      (a, b) => new Date(b.created_at).getTime() - new Date(a.created_at).getTime()
    )[0];
    if (latestRun) {
      const check = await verifyAllJobsSucceeded(latestRun, minJobs);
      throw new Error(
        `CI failed for commit ${shortSha} (Run #${latestRun.run_number}, conclusion=${latestRun.conclusion}): ${check.reason}\nURL: ${latestRun.html_url}`
      );
    }

    // 4. Run has not appeared yet (right after git push) -> wait up to appearTimeoutSec
    if (elapsedSec >= appearTimeoutSec) {
      throw new Error(
        `No "${workflow}" workflow run found for commit ${shortSha} after ${appearTimeoutSec}s. Push to main and wait for CI before releasing.`
      );
    }
    console.log(
      `[WAIT] Waiting for CI workflow "${workflow}" to start for ${shortSha} (${elapsedSec}s)...`
    );
    await sleep(5000);
  }
}

async function runWaitRelease() {
  const wfFile = workflow === "ci.yml" ? "release.yml" : workflow;
  console.log(
    `[Release Monitor] Waiting for "${wfFile}" on ${repo} (tag=${tag || "n/a"}, sha=${sha ? sha.slice(0, 12) : "n/a"}, auth=${auth.source})...`
  );
  console.log(
    "                  (Even if you close this window now, GitHub Actions will continue running.)"
  );

  const startMs = Date.now();
  let targetRun = null;
  let announcedUrl = false;

  while (true) {
    const runs = await listWorkflowRuns(wfFile, sha || "");
    const elapsedSec = Math.floor((Date.now() - startMs) / 1000);

    const matching = runs
      .filter((r) => {
        if (tag && r.head_branch && r.head_branch === tag) return true;
        if (sha && r.head_sha === sha) return true;
        return false;
      })
      .sort((a, b) => new Date(b.created_at).getTime() - new Date(a.created_at).getTime());

    if (matching.length > 0) {
      targetRun = matching[0];
      if (!announcedUrl) {
        console.log(
          `[STARTED] Release Run #${targetRun.run_number}: ${targetRun.html_url}`
        );
        announcedUrl = true;
      }

      if (targetRun.status === "completed") {
        const jobs = await listRunJobs(targetRun.id);
        console.log("");
        console.log("[Release Jobs Summary]");
        for (const j of jobs) {
          console.log(`  - ${j.name}: ${j.conclusion ?? j.status}`);
        }
        if (targetRun.conclusion !== "success") {
          throw new Error(
            `Release Run #${targetRun.run_number} finished with conclusion="${targetRun.conclusion}". Draft release was NOT published.\nURL: ${targetRun.html_url}`
          );
        }
        console.log("");
        console.log(`[OK] Release workflow succeeded: ${targetRun.html_url}`);
        if (tag) {
          console.log(
            `     Release URL : https://github.com/${repo}/releases/tag/${tag}`
          );
        }
        console.log(`     All Releases: https://github.com/${repo}/releases`);
        return;
      }

      console.log(
        `[WAIT] Release Run #${targetRun.run_number} is ${targetRun.status} (${elapsedSec}s elapsed)...`
      );
      if (elapsedSec >= completeTimeoutSec) {
        throw new Error(
          `Timed out waiting for Release Run #${targetRun.run_number} after ${completeTimeoutSec}s. Check: ${targetRun.html_url}`
        );
      }
      await sleep(effectivePollSec * 1000);
      continue;
    }

    if (elapsedSec >= appearTimeoutSec) {
      throw new Error(
        `Release workflow "${wfFile}" did not appear within ${appearTimeoutSec}s. Check https://github.com/${repo}/actions`
      );
    }
    console.log(`[WAIT] Waiting for Release workflow to start (${elapsedSec}s)...`);
    await sleep(5000);
  }
}

(async () => {
  try {
    if (mode === "wait-ci") {
      await runWaitCi();
    } else if (mode === "wait-release") {
      await runWaitRelease();
    } else if (mode === "check-release") {
      await runCheckRelease();
    } else if (mode === "dispatch-release") {
      await runDispatchRelease();
    } else {
      throw new Error(`Unknown --mode: ${mode}`);
    }
  } catch (err) {
    console.error(`[ERROR] ${err instanceof Error ? err.message : String(err)}`);
    process.exit(1);
  }
})();
