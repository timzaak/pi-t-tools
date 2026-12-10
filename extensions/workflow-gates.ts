import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { createHash } from "node:crypto";
import type { Dirent } from "node:fs";
import { readdir, readFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { isFile, parseJson, section, slugPattern } from "./t-tools-source.ts";
import type { ReviewReceipt } from "./workflow-agent.ts";

export type Phase = string;
// The four builtin stages plus the delivery phases, which stay open-ended because they come from the protocol.
export type Stage = "decision" | "research" | "prd" | "design" | Phase;
export type PhaseCatalog = {
  supported: Phase[];
  implementation: Phase[];
  demo: Phase[];
  acceptRoles: Record<Phase, string>;
  changeScope: Record<string, false>;
};

const terminal = ["completed", "skipped"];
const notApplicable = /^(?:不适用|n\/a|none|-|–|—)$/i;

type GateInput = {
  id: string;
  cwd: string;
  source: string;
  stage: Stage;
  researched: boolean;
  phases?: Phase[];
  reviews: Partial<Record<Phase, ReviewReceipt>>;
};

function isStringList(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((item) => typeof item === "string" && item.trim());
}

function backtickSlugs(text: string, exclude: Set<string> = new Set()): string[] {
  const items: string[] = [];
  for (const match of text.matchAll(/`([^`\r\n]+)`/g)) {
    const value = match[1].trim();
    if (slugPattern.test(value) && !exclude.has(value) && !items.includes(value)) items.push(value);
  }
  return items;
}

export async function loadPhaseCatalog(source: string, signal?: AbortSignal): Promise<PhaseCatalog> {
  const path = join(source, "protocols", "task-phase-execution.md");
  const text = await readFile(path, { encoding: "utf8", signal });
  const phasesSection = section(text, "Phases");
  // Sentence-bounded captures: stop at either full stop, and never start mid-word ("非Demo阶段为" must not match).
  const supportedLine = /`supported_phases`[^。.\r\n]*/i.exec(phasesSection)?.[0] ?? "";
  const supported = backtickSlugs(supportedLine, new Set(["supported_phases", "active_phases"]));
  if (!supported.length) {
    throw new Error(`Could not parse supported_phases from ${path}.`);
  }

  const demoLine = /(?<![\p{L}\p{N}\-])(?:Demo\s*阶段(?:为|是|包括|[:：])|demo\s+phases?\s*(?:are|include|[:：]))[^。.\r\n]*/iu.exec(phasesSection)?.[0] ?? "";
  const declaredDemo = new Set(backtickSlugs(demoLine));

  const acceptRoles: Record<Phase, string> = {};
  const noTest = new Set<Phase>();
  const rows = section(text, "Role Mapping").split(/\r?\n/).map((line) => line.trim())
    .filter((line) => line.startsWith("|") && line.endsWith("|"))
    .map((line) => line.slice(1, -1).split("|").map((cell) => cell.trim()))
    .filter((cells) => !cells.every((cell) => /^:?-{3,}:?$/.test(cell)));

  for (const cells of rows.slice(1)) {
    if (cells.length < 4) continue;
    const phases = cells[0].split(/[\/,]/).map((item) => item.replace(/`/g, "").trim()).filter((item) => slugPattern.test(item));
    const testRole = cells[2].replace(/`/g, "").trim();
    const acceptRole = cells[3].replace(/`/g, "").trim();
    if (!slugPattern.test(acceptRole)) continue;
    for (const phase of phases) {
      acceptRoles[phase] = acceptRole;
      if (notApplicable.test(testRole)) noTest.add(phase);
    }
  }

  for (const phase of supported) {
    const acceptRole = acceptRoles[phase];
    if (!acceptRole) {
      throw new Error(`Missing accept role mapping for phase ${phase} in ${path}.`);
    }
    if (!await isFile(join(source, "agents", `${acceptRole}.md`))) {
      throw new Error(`Missing accept role file for phase ${phase}: agents/${acceptRole}.md under ${source}.`);
    }
  }

  // Parsed once per run so each acceptance reports the same change_scope keys.
  const contractPath = join(source, "protocols", "agent-task-output-contract.md");
  const contract = await readFile(contractPath, { encoding: "utf8", signal }).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== "ENOENT") throw error;
    return "";
  });
  const block = /"change_scope"\s*:\s*\{([^}]+)\}/.exec(contract)?.[1];
  const changeScope: Record<string, false> = {};
  if (block) {
    for (const match of block.matchAll(/"([a-z][a-z0-9_]*)"\s*:/g)) changeScope[match[1]] = false;
    const missing = supported.filter((phase) => !Object.hasOwn(changeScope, phase.replace(/-/g, "_")));
    if (missing.length) {
      throw new Error(`The change_scope keys in ${contractPath} do not cover ${missing.join(", ")}.`);
    }
  }
  if (!Object.keys(changeScope).length) {
    for (const phase of supported) changeScope[phase.replace(/-/g, "_")] = false;
  }

  const demo = declaredDemo.size
    ? supported.filter((phase) => declaredDemo.has(phase))
    : supported.filter((phase) => noTest.has(phase) || phase.endsWith("-demo"));
  const demoSet = new Set(demo);
  const implementation = supported.filter((phase) => !demoSet.has(phase));
  return { supported, implementation, demo, acceptRoles, changeScope };
}

export function isDemoPhase(catalog: PhaseCatalog, phase: Phase): boolean {
  return catalog.demo.includes(phase);
}

export function validateActivePhases(phases: unknown, catalog: PhaseCatalog): Phase[] {
  if (!isStringList(phases) || !phases.length || new Set(phases).size !== phases.length) {
    throw new Error("Active phases must be a non-empty list without duplicates.");
  }
  const unsupported = phases.filter((phase) => !catalog.supported.includes(phase));
  if (unsupported.length) {
    throw new Error(`Unsupported delivery phases: ${unsupported.join(", ")}. Supported: ${catalog.supported.join(", ")}.`);
  }
  let seenDemo = false;
  for (const phase of phases) {
    if (isDemoPhase(catalog, phase)) seenDemo = true;
    else if (seenDemo) throw new Error("Implementation phases must precede Demo phases.");
  }
  return phases;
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

export async function checkDeliveryPhase(
  pi: ExtensionAPI, run: GateInput, phase: Phase, catalog: PhaseCatalog, signal?: AbortSignal,
): Promise<{ activePhases: Phase[]; next?: Phase }> {
  const documents = await designDocuments(pi, run, signal);
  const statePath = join(run.cwd, ".ai", "super-run", run.id, ".state.json");
  const state = parseJson(await readFile(statePath, "utf8"), `The t-super-run state file ${statePath}`);
  if (state?.feature !== run.id || state.current_phase !== null) {
    throw new Error("The t-super-run state does not describe a settled phase.");
  }
  const activePhases = validateActivePhases(state.active_phases, catalog);
  if (!activePhases.includes(phase)) {
    throw new Error(`The t-super-run state does not include phase ${phase}.`);
  }
  if (run.phases?.length && JSON.stringify(activePhases) !== JSON.stringify(run.phases)) {
    throw new Error(`The t-super-run active_phases (${activePhases.join(", ")}) differ from the design phases (${run.phases.join(", ")}).`);
  }
  const current = state.sources?.design?.documents;
  const normalize = (paths: string[]) => JSON.stringify(paths.map((path) => resolve(run.cwd, path)).sort());
  if (!isStringList(current) || normalize(current) !== normalize(documents)) {
    throw new Error("The recorded design differs from the current checked design.");
  }

  for (const requested of activePhases) {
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
  const next = activePhases[activePhases.indexOf(phase) + 1];
  if (!next && run.reviews[phase]?.pending.length) {
    throw new Error("Final acceptance still has pending verification scenarios.");
  }
  return { activePhases, next };
}

function verdictOf(decision: string): string | undefined {
  return /^\s*-\s*\*\*(?:结论|Verdict)\*\*[:：][ \t]*`?([^\r\n`]+)`?\s*$/im.exec(decision)?.[1]?.trim();
}

export async function nextStage(
  pi: ExtensionAPI, run: GateInput, catalog?: PhaseCatalog, signal?: AbortSignal,
): Promise<Stage | undefined> {
  switch (run.stage) {
    case "decision": {
      const decision = await readFile(join(run.cwd, ".ai", "decision", `${run.id}.md`), { encoding: "utf8", signal });
      const verdict = verdictOf(decision);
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
      const drafts = await prdDraftPaths(run.cwd, run.id);
      if (drafts.length !== 1) throw new Error("Expected one draft PRD for this task.");
      await validate(pi, run, "check-decision-closure.py", drafts, signal);
      return "design";
    }
    case "design": {
      await designDocuments(pi, run, signal);
      const resolved = catalog ?? await loadPhaseCatalog(run.source, signal);
      return validateActivePhases(run.phases, resolved)[0];
    }
    default:
      throw new Error(`nextStage handles only the builtin stages; use checkDeliveryPhase for ${run.stage}.`);
  }
}

export type Adoption = { stage: "decision" | "research" | "prd" | "design"; goal: string; researched: boolean };

async function prdDraftPaths(cwd: string, id: string): Promise<string[]> {
  const prdRoot = join(cwd, ".ai", "prd");
  let entries: Dirent[];
  try {
    entries = await readdir(prdRoot, { withFileTypes: true });
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    // A missing or non-directory .ai/prd means no drafts; anything else is a real failure worth surfacing.
    if (code !== "ENOENT" && code !== "ENOTDIR") throw error;
    return [];
  }
  const drafts: string[] = [];
  // readdir order is filesystem-dependent; sort so drafts[0] and the adoption goal chain are deterministic.
  entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  for (const entry of entries) {
    if (entry.isDirectory() && await isFile(join(prdRoot, entry.name, `${id}.md`))) {
      drafts.push(`.ai/prd/${entry.name}/${id}.md`);
    }
  }
  return drafts;
}

// Missing (ENOENT), directory-instead-of-file (EISDIR) and non-directory-parent (ENOTDIR) all mean "no
// artifact here"; real failures such as EACCES propagate so they surface to the user.
async function readMaybe(path: string, signal?: AbortSignal): Promise<string | undefined> {
  return readFile(path, { encoding: "utf8", signal }).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== "ENOENT" && error.code !== "EISDIR" && error.code !== "ENOTDIR") throw error;
    return undefined;
  });
}

function headingOf(text: string | undefined): string | undefined {
  const first = text?.trim().split(/\r?\n/, 1)[0];
  // ATX headings need a space after # (or a bare #); tag-like "#word" lines must not become the goal.
  return first === undefined ? undefined : /^#(?:[ \t][^\r\n]*)?$/.exec(first)?.[0]?.replace(/^#\s*/, "").trim() || undefined;
}

/**
 * Infers where a task whose earlier stages ran outside this workflow (via /t-tool or another agent) should
 * continue, from on-disk .ai artifacts only. File-existence based by design: apart from Research First routing
 * (which the prd/design gates never re-check), adoption does not re-validate artifact contents; the stage
 * gates validate the adopted stage's own artifacts once the run advances. Adoption reaches at most the design
 * stage; pre-existing delivery progress is resumed by the delivery stages re-reviewing its evidence.
 */
export async function inferAdoption(cwd: string, id: string, signal?: AbortSignal): Promise<Adoption | undefined> {
  const [design, drafts, decision, research] = await Promise.all([
    readMaybe(join(cwd, ".ai", "design", `${id}.md`), signal),
    prdDraftPaths(cwd, id),
    readMaybe(join(cwd, ".ai", "decision", `${id}.md`), signal),
    readMaybe(join(cwd, ".ai", "tech-research", `${id}.md`), signal),
  ]);
  const draft = drafts[0];
  // Same emptiness test as the research gate, so an empty note cannot pass as finished research.
  const researched = research !== undefined && !!research.trim();
  const title = headingOf(design)
    ?? (draft ? headingOf(await readMaybe(join(cwd, draft), signal)) : undefined)
    ?? headingOf(decision);
  const goal = title ?? `Continue task ${id} from existing .ai artifacts.`;
  // Research First routes to research before any later-stage anchor: the prd/design gates do not re-check
  // the decision verdict themselves (see nextStage), so adoption must uphold that routing.
  if (decision !== undefined && !researched && verdictOf(decision) === "Research First") {
    return { stage: "research", goal, researched };
  }
  if (design !== undefined) return { stage: "design", goal, researched };
  // The prd gate requires exactly one draft, so ambiguous draft sets must not anchor the prd stage.
  if (drafts.length === 1) return { stage: "prd", goal, researched };
  if (decision !== undefined) return { stage: "decision", goal, researched };
  return undefined;
}
