import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { readFile, realpath, stat } from "node:fs/promises";
import { join, resolve } from "node:path";
import { parseJson } from "./t-tools-source.ts";

export type Project = { cwd: string; source: string };
// Real t-tools scripts/push.py emits "sha256:<64 hex>"; accept bare 64-hex for older checkouts.
const fingerprintPattern = /^(?:sha256:)?[a-f0-9]{64}$/;
const fixesHeadingPattern = /^##\s+Fixes(?:\s*[（(][^）)\r\n]*[）)])?\s*$/im;

async function git(pi: ExtensionAPI, cwd: string, args: string[], signal?: AbortSignal) {
  const result = await pi.exec("git", args, { cwd, signal, timeout: 15_000 });
  if (result.code !== 0) throw new Error(result.stderr.trim() || `git ${args[0]} failed.`);
  return result.stdout.trim();
}

export async function worktreeFingerprint(pi: ExtensionAPI, run: Project, signal?: AbortSignal): Promise<string> {
  // Use the push script's own snapshot rules, including its exclusions and file mode handling.
  const code = [
    "import runpy, sys", "from pathlib import Path", "script = Path(sys.argv[1])",
    "sys.path.insert(0, str(script.parent))", "push = runpy.run_path(str(script))",
    "assert push['REPO_ROOT'].resolve() == Path.cwd().resolve(), 't-push must target the current project root'",
    "print(push['worktree_fingerprint']())",
  ].join("\n");
  const result = await pi.exec("uv", ["run", "python", "-B", "-c", code, join(run.source, "scripts", "push.py")], {
    cwd: run.cwd, signal, timeout: 120_000, maxBuffer: 64_000,
  });
  const fingerprint = result.stdout.trim();
  if (result.code !== 0 || !fingerprintPattern.test(fingerprint)) {
    throw new Error(`Unable to fingerprint t-push inputs. ${(result.stderr || result.stdout).trim().slice(0, 1400)}`);
  }
  return fingerprint;
}

export async function checkQualityReport(
  run: Project, stage: "simplify" | "review", report: string, since: number, signal?: AbortSignal,
) {
  if (!new RegExp(`^\\.ai/quality/${stage}-[0-9]{8}-[0-9]{6}\\.md$`).test(report)) {
    throw new Error(`Provide the ${stage} report under .ai/quality, or explicitly report NO_CHANGES.`);
  }
  const path = resolve(run.cwd, report);
  if (await realpath(path) !== join(await realpath(run.cwd), report)) throw new Error("The quality report must be a project file.");
  const info = await stat(path);
  if (!info.isFile() || info.mtimeMs < since) throw new Error(`Provide a ${stage} report from the current workflow stage.`);
  const content = await readFile(path, { encoding: "utf8", signal });
  if (!/^## (?:结论|Conclusion)\s*$/im.test(content)) throw new Error(`The ${stage} report has no conclusion.`);
  if (stage === "review") {
    const match = fixesHeadingPattern.exec(content);
    const rest = match ? content.slice(match.index + match[0].length) : "";
    const next = /^##\s+/m.exec(rest);
    const fixes = next ? rest.slice(0, next.index) : rest;
    // An empty Fixes section is the contract's "nothing to fix" output; only a missing heading fails.
    if (!match || /\|\s*`?(?:pending|blocked)`?\s*\|/i.test(fixes)) {
      throw new Error("Correctness review still has unresolved fixes or is missing the Fixes section.");
    }
  }
}

/**
 * Whether the review scope (the worktree against the merge base, excluding .ai/) still has
 * tracked or untracked changes. Shared by the NO_CHANGES gate and the /finish precheck.
 */
export async function reviewScopeDirty(pi: ExtensionAPI, cwd: string, signal?: AbortSignal): Promise<boolean> {
  let base: string | undefined;
  for (const ref of ["@{upstream}", "main", "HEAD^"]) {
    const result = await pi.exec("git", ["rev-parse", "--verify", "--quiet", ref], { cwd, signal, timeout: 15_000 });
    if (result.code === 0) {
      base = await git(pi, cwd, ["merge-base", "HEAD", result.stdout.trim()], signal);
      break;
    }
    if (result.code !== 1) throw new Error(result.stderr.trim() || `Cannot resolve the review base ${ref}.`);
  }
  const pathspec = ["--", ".", ":(top,exclude).ai/"];
  const [tracked, untracked] = await Promise.all([
    base ? git(pi, cwd, ["diff", "--no-ext-diff", "--name-only", base, ...pathspec], signal)
      : git(pi, cwd, ["ls-files", "--cached", ...pathspec], signal),
    git(pi, cwd, ["ls-files", "--others", "--exclude-standard", ...pathspec], signal),
  ]);
  return Boolean(tracked || untracked);
}

export async function checkNoQualityChanges(pi: ExtensionAPI, run: Project, signal?: AbortSignal) {
  if (await reviewScopeDirty(pi, run.cwd, signal)) {
    throw new Error("The review scope still has changes. Complete the skill and provide its report.");
  }
}

/**
 * Quality-stage gate shared by /workflow and /finish: verify the stage report (or the NO_CHANGES
 * result) for simplify/review, and the remote-confirmed push fingerprint for push.
 */
export async function checkQualityGate(
  pi: ExtensionAPI, run: Project, stage: "simplify" | "review" | "push",
  report: { report?: string; noChanges?: boolean },
  options: { qualitySince?: number; pushedFingerprint?: string },
  signal?: AbortSignal,
): Promise<void> {
  if (stage === "simplify" || stage === "review") {
    if (report.report) await checkQualityReport(run, stage, report.report, options.qualitySince!, signal);
    else if (report.noChanges) await checkNoQualityChanges(pi, run, signal);
    else throw new Error("Provide the quality report or a NO_CHANGES result.");
    return;
  }
  if (!options.pushedFingerprint) throw new Error("t-push has not confirmed a remote commit in this attempt.");
  if (await worktreeFingerprint(pi, run, signal) !== options.pushedFingerprint) {
    throw new Error("The working tree changed after the push completed.");
  }
}

async function recoveryPath(pi: ExtensionAPI, run: Project, session: string, signal?: AbortSignal) {
  return resolve(run.cwd, await git(pi, run.cwd, ["rev-parse", "--git-path", `t-tools-push-ci/${session}-push.json`], signal));
}

export async function pushVerifiedChanges(
  pi: ExtensionAPI, run: Project, session: string, message: string, fingerprint: string, signal?: AbortSignal,
) {
  const head = await git(pi, run.cwd, ["rev-parse", "HEAD"], signal);
  if (await git(pi, run.cwd, ["status", "--porcelain", "--untracked-files=all", "--", ".ai"], signal)) {
    throw new Error("t-push would include local .ai artifacts. Keep new artifacts ignored and resolve tracked .ai changes before resuming.");
  }
  const recordPath = await recoveryPath(pi, run, session, signal);
  const result = await pi.exec("uv", ["run", join(run.source, "scripts", "push.py"), "--ci-session", session, "--message", message], {
    cwd: run.cwd, signal, timeout: 1_800_000, maxBuffer: 512_000,
  });
  if (result.code !== 0) throw new Error(`t-push failed. ${(result.stderr || result.stdout).trim().slice(-6000)}`);
  const record = parseJson(await readFile(recordPath, { encoding: "utf8", signal }), "The t-push recovery record");
  const currentHead = await git(pi, run.cwd, ["rev-parse", "HEAD"], signal);
  if (record?.status !== "completed" || record.commit !== currentHead ||
      (record.base_head !== head && record.commit !== head) || record.fingerprint !== fingerprint) {
    throw new Error("t-push did not confirm the validated snapshot on the configured remote.");
  }
  return currentHead;
}
