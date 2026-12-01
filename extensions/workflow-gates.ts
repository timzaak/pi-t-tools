import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { createHash } from "node:crypto";
import type { Dirent } from "node:fs";
import { readdir, readFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { isFile, parseJson } from "./t-tools-source.ts";
import type { ReviewReceipt } from "./workflow-agent.ts";

export type Phase = "implementation" | "web-demo";
export type Stage = "decision" | "research" | "prd" | "design" | Phase;

const phases: readonly Phase[] = ["implementation", "web-demo"];
const terminal = ["completed", "skipped"];

type GateInput = {
  id: string;
  cwd: string;
  source: string;
  stage: Stage;
  researched: boolean;
  reviews: Partial<Record<Phase, ReviewReceipt>>;
};

function isStringList(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((item) => typeof item === "string" && item.trim());
}

async function validate(pi: ExtensionAPI, run: Pick<GateInput, "cwd" | "source">, script: string, args: string[], signal?: AbortSignal) {
  const check = await pi.exec("uv", ["run", join(run.source, "scripts", script), ...args], {
    cwd: run.cwd, signal, timeout: 30_000, maxBuffer: 128_000,
  });
  if (check.code !== 0) {
    throw new Error(`${script}: ${(check.stderr || check.stdout).trim().slice(0, 1600) || "check failed"}`);
  }
  return check.stdout;
}

export async function designDocuments(pi: ExtensionAPI, run: Pick<GateInput, "id" | "cwd" | "source">, signal?: AbortSignal): Promise<string[]> {
  const script = "check-design.py";
  const output = await validate(pi, run, script, [
    `.ai/design/${run.id}.md`, "--require-complete", "--json",
  ], signal);
  const result = parseJson(output, `The ${script} output`);
  if (result?.status !== "passed" || !isStringList(result.design_documents) || !result.design_documents.length) {
    throw new Error("Design validation did not return a complete document set.");
  }
  return result.design_documents;
}

async function deliveryStage(pi: ExtensionAPI, run: GateInput, phase: Phase, signal?: AbortSignal) {
  const documents = await designDocuments(pi, run, signal);
  const statePath = join(run.cwd, ".ai", "super-run", run.id, ".state.json");
  const state = parseJson(await readFile(statePath, "utf8"), `The t-super-run state file ${statePath}`);
  if (state?.feature !== run.id || state.current_phase !== null || !isStringList(state.active_phases) ||
      !state.active_phases.includes(phase) || new Set(state.active_phases).size !== state.active_phases.length ||
      state.active_phases.some((item: string) => !phases.includes(item as Phase)) ||
      (state.active_phases.includes("implementation") && state.active_phases[0] !== "implementation")) {
    throw new Error("The t-super-run state does not describe a settled, supported phase.");
  }
  const current = state.sources?.design?.documents;
  const normalize = (paths: string[]) => JSON.stringify(paths.map((path) => resolve(run.cwd, path)).sort());
  if (!isStringList(current) || normalize(current) !== normalize(documents)) {
    throw new Error("The recorded design differs from the current checked design.");
  }

  for (const requested of state.active_phases as Phase[]) {
    const record = state.phases?.[requested];
    const receipt = run.reviews[requested];
    if (record?.status !== "completed" || !record.tasks?.dev || !record.tasks?.accept || !receipt ||
        !Object.values(record.tasks).every((task) => {
          const item = task as { status?: string; evidence?: unknown } | null;
          return item && terminal.includes(item.status ?? "") && isStringList(item.evidence) && item.evidence.length;
        })) {
      throw new Error(`${requested} must have completed tasks and an independent review before advancing.`);
    }
    const accept = record.tasks.accept;
    if (accept.status !== "completed" || !accept.evidence.includes(receipt.path)) {
      throw new Error(`${requested} accept evidence must include this workflow's independent report.`);
    }
    const report = await readFile(join(run.cwd, receipt.path), { signal });
    if (createHash("sha256").update(report).digest("hex") !== receipt.sha256) {
      throw new Error(`The independent report changed: ${receipt.path}`);
    }
    if (requested === phase) break;
  }
  const next = (state.active_phases as Phase[])[state.active_phases.indexOf(phase) + 1];
  if (!next && run.reviews[phase]?.pending.length) {
    throw new Error("Final acceptance still has pending verification scenarios.");
  }
  return next;
}

export async function nextStage(pi: ExtensionAPI, run: GateInput, signal?: AbortSignal): Promise<Stage | undefined> {
  switch (run.stage) {
    case "decision": {
      const decision = await readFile(join(run.cwd, ".ai", "decision", `${run.id}.md`), { encoding: "utf8", signal });
      const verdict = /^\s*-\s*\*\*(?:结论|Verdict)\*\*[:：][ \t]*`?([^\r\n`]+)`?\s*$/im.exec(decision)?.[1]?.trim();
      if (verdict === "Research First" && !run.researched) return "research";
      if (verdict !== "Proceed") throw new Error(`Decision Brief verdict: ${verdict || "missing"}. Continue after a Proceed verdict.`);
      if (!await isFile(join(run.cwd, ".ai", "decision-log", `${run.id}.md`))) {
        throw new Error("The decision log is missing.");
      }
      return "prd";
    }
    case "research": {
      const note = await readFile(join(run.cwd, ".ai", "tech-research", `${run.id}.md`), { encoding: "utf8", signal });
      if (!note.trim()) throw new Error("The technical research report is empty.");
      return "decision";
    }
    case "prd": {
      const prdRoot = join(run.cwd, ".ai", "prd");
      let entries: Dirent[];
      try {
        entries = await readdir(prdRoot, { withFileTypes: true });
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
        entries = [];
      }
      const drafts: string[] = [];
      for (const entry of entries) {
        if (entry.isDirectory() && await isFile(join(prdRoot, entry.name, `${run.id}.md`))) {
          drafts.push(`.ai/prd/${entry.name}/${run.id}.md`);
        }
      }
      if (drafts.length !== 1) throw new Error("Expected one draft PRD for this task.");
      await validate(pi, run, "check-decision-closure.py", drafts, signal);
      return "design";
    }
    case "design":
      await designDocuments(pi, run, signal);
      return "implementation";
    case "implementation":
    case "web-demo":
      return deliveryStage(pi, run, run.stage, signal);
  }
}
