import {
  createAgentSession, DefaultResourceLoader, defineTool, getAgentDir, SessionManager, SettingsManager,
  type ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import { createHash, randomUUID } from "node:crypto";
import { mkdir, readFile, realpath, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { Type, type Static, type TSchema } from "typebox";
import { formatProjectConfigPrompt, type ProjectConfig, type ProjectConfigFilter } from "./project-config.ts";
import { isFile, message, slugPattern, toPosix } from "./t-tools-source.ts";
import { formatSelection, type Selection } from "./workflow-models.ts";
import type { WorkflowProgress } from "./workflow-progress.ts";
import type { StageSession } from "./workflow-session.ts";
import type { ChildSessionStats } from "./workflow-usage.ts";
import { Value } from "typebox/value";

const string = Type.String({ minLength: 1 });
const strings = Type.Array(string);
const decisionGap = Type.Object({
  question: string, evidence: string, decision_point: string, blocked_action: string,
});
const designOutput = Type.Object({
  document: Type.Optional(string),
  task_completion: Type.Object({
    status: Type.Union([Type.Literal("success"), Type.Literal("partial"), Type.Literal("failed")]),
    summary: string,
  }),
  design_result: Type.Object({
    doc_path: string,
    decisions_applied: Type.Array(Type.Unknown()),
    needs_user_answer: Type.Array(decisionGap),
    contract_summary: Type.Array(Type.Unknown()),
    contract_dependencies: Type.Array(Type.Unknown()),
    self_check: Type.Object({
      template_complete: Type.Boolean(), paths_verified: Type.Boolean(),
      unresolved_placeholders: Type.Integer({ minimum: 0 }),
    }),
  }),
});
const pendingVerification = Type.Array(Type.Object({ scenario: string, owner: string, location: string }));
const reviewOutput = Type.Object({
  report: string,
  task_completion: Type.Object({
    summary: string,
    status: Type.Union([Type.Literal("success"), Type.Literal("failed")]),
    acceptance_result: Type.Union([
      Type.Literal("ACCEPTED"), Type.Literal("ACCEPTED_WITH_IMPROVEMENTS"), Type.Literal("REJECTED"),
    ]),
    gates: Type.Array(Type.Object({
      name: string,
      result: Type.Union([
        Type.Literal("passed"), Type.Literal("failed"), Type.Literal("unverified"), Type.Literal("not_applicable"),
      ]),
      evidence: strings,
      reason: Type.Optional(string),
    }), { minItems: 1 }),
    findings: Type.Array(Type.Object({
      severity: Type.Union([Type.Literal("P0"), Type.Literal("P1"), Type.Literal("P2")]),
      location: string, evidence: strings, impact: string, suggested_fix: string,
    })),
    pending_verification: pendingVerification,
  }),
});

export type PendingVerification = Static<typeof pendingVerification>;
type ReviewResult = Static<typeof reviewOutput>;

/** An acceptance is rejected when any gate failed or is unverified, or any finding is worse than P2. */
function rejectionOf(result: ReviewResult): boolean {
  const { gates, findings } = result.task_completion;
  return !gates.some((gate) => gate.result === "passed") ||
    gates.some((gate) => gate.result === "failed" || gate.result === "unverified") ||
    findings.some((finding) => finding.severity !== "P2");
}

export type ReviewReceipt = {
  path: string;
  sha256: string;
  pending: PendingVerification;
};

async function runWorker<S extends TSchema>(
  ctx: ExtensionContext, selection: Selection, source: string, role: string, instructions: string, schema: S,
  projectConfig?: ProjectConfig, filter?: ProjectConfigFilter, signal?: AbortSignal,
  progress?: WorkflowProgress, label?: string, validate?: (result: Static<S>) => void,
  onUsage?: (stats: ChildSessionStats) => void,
): Promise<Static<S>> {
  if (!selection.model) throw new Error("Select a configured Pi model before delegating a workflow role.");
  if (!slugPattern.test(role)) throw new Error(`Invalid workflow role name: ${role}.`);
  signal?.throwIfAborted();
  const handle = progress?.startSubagent({ label: label ?? role, model: formatSelection(selection) || undefined });
  let session: StageSession | undefined;
  let unsubscribe: (() => void) | undefined;
  const abort = () => { void session?.abort(); };
  try {
    const roleText = await readFile(join(source, "agents", `${role}.md`), "utf8");
    const agentDir = getAgentDir();
    const settingsManager = SettingsManager.inMemory();
    const resourceLoader = new DefaultResourceLoader({
      cwd: ctx.cwd, agentDir, settingsManager, noExtensions: true, noSkills: true,
      noPromptTemplates: true, noThemes: true, noContextFiles: true,
    });
    await resourceLoader.reload();
    let submission: Static<S> | undefined;
    const submit = defineTool({
      name: "workflow_submit", label: "Submit independent workflow result",
      description: "Return the structured findings and document to the caller without writing files.",
      parameters: schema,
      async execute(_id, result) {
        submission = result;
        return { content: [{ type: "text", text: "Independent result received." }], details: {}, terminate: true };
      },
    });
    ({ session } = await createAgentSession({
      cwd: ctx.cwd, agentDir, model: selection.model, thinkingLevel: selection.thinkingLevel,
      tools: ["read", "grep", "find", "ls", submit.name], customTools: [submit], settingsManager, resourceLoader,
      sessionManager: SessionManager.inMemory(ctx.cwd),
    }));
    signal?.addEventListener("abort", abort, { once: true });
    unsubscribe = handle ? session.subscribe(handle.onEvent) : undefined;
    signal?.throwIfAborted();
    await session.prompt([
      `# Agent Role: ${role}\n${roleText}`,
      `Resolve \${T_TOOLS_ROOT} and \${CLAUDE_PLUGIN_ROOT} to ${JSON.stringify(toPosix(source))}. Read the role's referenced protocols and project AGENTS.md as applicable.`,
      ...(projectConfig ? [formatProjectConfigPrompt(projectConfig, filter)] : []),
      "This is an independent read-only session. Do not read workflow state files or change any files. Finish by calling workflow_submit with the structured result.",
      instructions,
    ].join("\n\n"));
    for (let attempt = 0; attempt < 2; attempt++) {
      signal?.throwIfAborted();
      if (submission !== undefined) {
        if (!Value.Check(schema, submission)) throw new Error(`The ${role} session submitted an invalid structured result.`);
        // Rejecting validations run before finish() so a discarded result shows as failed, not "Done".
        validate?.(submission);
        handle?.finish();
        return submission;
      }
      const last = session.messages.at(-1);
      if (last?.role === "assistant" && last.stopReason === "error") {
        throw new Error(last.errorMessage || `The ${role} model request failed.`);
      }
      const response = session.getLastAssistantText()?.trim() || "";
      try {
        const json: unknown = JSON.parse(response.replace(/^```(?:json)?\s*|\s*```$/gi, ""));
        if (Value.Check(schema, json)) {
          validate?.(json);
          handle?.finish();
          return json;
        }
      } catch {
        // The schema-backed tool can recover the findings from a prose response.
      }
      if (attempt === 0) await session.prompt("Submit your existing findings using workflow_submit now.");
    }
    throw new Error(`The ${role} session did not submit a valid structured result.`);
  } catch (error) {
    handle?.fail(message(error));
    throw error;
  } finally {
    try {
      if (session) onUsage?.(session.getSessionStats());
    } catch {
      // Usage capture must not block worker cleanup.
    }
    unsubscribe?.();
    signal?.removeEventListener("abort", abort);
    session?.dispose();
  }
}

export async function draftModule(
  ctx: ExtensionContext, selection: Selection, source: string, feature: string, module: string, handoff: string,
  projectConfig?: ProjectConfig, signal?: AbortSignal, progress?: WorkflowProgress,
  onUsage?: (stats: ChildSessionStats) => void,
) {
  const output = `.ai/design/${feature}/${module}.md`;
  const moduleRole = `${module}-design`;
  const role = await isFile(join(source, "agents", `${moduleRole}.md`)) ? moduleRole : "project-design";
  const result = await runWorker(ctx, selection, source, role, [
    `Design only module ${JSON.stringify(module)}. Its output path is ${JSON.stringify(output)}.`,
    "Apply the Demo boundary in protocols/design-contract.md. Return task_completion and design_result per the design contract. On success return the full Markdown as document for the main session to validate and write.",
    `Handoff:\n${handoff}`,
  ].join("\n\n"), designOutput, projectConfig, { guideTopics: ["core", module], protocolStages: ["core", "design", module] }, signal, progress, `${role} (${module})`, (result) => {
    if (result.design_result.doc_path !== output) {
      throw new Error("The module designer returned an invalid result or target path.");
    }
    if (result.task_completion.status === "success") {
      const check = result.design_result.self_check;
      if (!result.document?.trim() || result.design_result.needs_user_answer.length ||
          !check.template_complete || !check.paths_verified || check.unresolved_placeholders) {
        throw new Error("The successful module draft has unresolved design checks.");
      }
    }
  }, onUsage);
  return result;
}

export async function reviewPhase(
  ctx: ExtensionContext, selection: Selection, source: string, feature: string, phase: string, role: string,
  handoff: string, upstreamPending: PendingVerification, changeScope: Record<string, false>,
  projectConfig?: ProjectConfig, signal?: AbortSignal, progress?: WorkflowProgress,
  onUsage?: (stats: ChildSessionStats) => void,
) {
  const result = await runWorker(ctx, selection, source, role, [
    `Review ${JSON.stringify(feature)} phase ${phase} under the acceptance and verification-evidence contracts. Independently check the raw logs, coverage, and applicability. Reuse valid dev/test run evidence when the contract permits. Require a new execution only for missing or invalid evidence, or a requirement for an independent rerun. Mark a missing required check unverified and explain what the caller needs to run.`,
    "Include a separate ux_acceptance gate per protocols/acceptance-contract.md. Check visible changes against PRD UX requirements and guides/product/ux.md independently of E2E results. Otherwise mark it not_applicable with scope evidence. For interactive demos verify ux-walkthrough acceptance evidence for the current flows. Return task_completion per the acceptance contract plus a Markdown string report. Omit report_path; the extension will save the report unchanged.",
    ...(upstreamPending.length ? [`Upstream scenarios to close: ${JSON.stringify(upstreamPending)}.`] : []),
    `Handoff:\n${handoff}`,
  ].join("\n\n"), reviewOutput, projectConfig, { guideTopics: ["core", phase], protocolStages: ["core", "execution", phase] }, signal, progress, `${role} (${phase})`, (result) => {
    if (!result.report.trim()) {
      throw new Error("The verifier returned an incomplete acceptance report.");
    }
    const { gates, findings } = result.task_completion;
    if (!gates.some((gate) => gate.name === "ux_acceptance")) {
      throw new Error("The verifier must report a separate ux_acceptance gate.");
    }
    const rejected = rejectionOf(result);
    const expected = rejected ? "REJECTED" : findings.length ? "ACCEPTED_WITH_IMPROVEMENTS" : "ACCEPTED";
    if (result.task_completion.acceptance_result !== expected ||
        result.task_completion.status !== (rejected ? "failed" : "success") ||
        gates.some((gate) => gate.result === "passed" ? !gate.evidence.length : !gate.reason?.trim())) {
      throw new Error("The verifier's conclusion disagrees with its gates or findings.");
    }
  }, onUsage);
  const completion = result.task_completion;
  const rejected = rejectionOf(result);

  signal?.throwIfAborted();
  const root = await realpath(ctx.cwd);
  const artifacts = join(root, ".ai");
  if ((await realpath(artifacts)).toLowerCase() !== artifacts.toLowerCase()) {
    throw new Error("Workflow .ai must be a project directory.");
  }
  const quality = join(artifacts, "quality");
  await mkdir(quality, { recursive: true });
  if ((await realpath(quality)).toLowerCase() !== quality.toLowerCase()) {
    throw new Error("Workflow reports must stay in .ai/quality.");
  }
  const timestamp = new Date().toISOString().slice(0, 19).replace(/[-:]/g, "").replace("T", "-");
  const path = `.ai/quality/${role}-${feature}-${phase}-${timestamp}-${randomUUID().slice(0, 8)}.md`;
  await writeFile(join(root, path), result.report, { encoding: "utf8", flag: "wx", signal });
  const receipt: ReviewReceipt | undefined = rejected ? undefined : {
    path, sha256: createHash("sha256").update(result.report).digest("hex"), pending: completion.pending_verification,
  };
  return {
    receipt,
    output: { task_completion: {
      ...completion, report_path: path,
      change_scope: changeScope, files_modified: [], files_created: [path],
    } },
  };
}

const location = { file: string, line: Type.Union([Type.Integer({ minimum: 1 }), string]), summary: string };
const qualityOutput = {
  "simplify-reviewer": Type.Object({
    angle: string, findings: Type.Array(Type.Object({ ...location, cost: string, fix_hint: Type.Optional(string) })),
  }),
  "review-finder": Type.Object({
    angle: string, candidates: Type.Array(Type.Object({ ...location, failure_scenario: string })),
  }),
  "review-verifier": Type.Object({
    results: Type.Array(Type.Object({
      candidate_id: string, file: string, line: location.line,
      verdict: Type.Union([Type.Literal("CONFIRMED"), Type.Literal("PLAUSIBLE"), Type.Literal("REFUTED")]),
      evidence: Type.Union([string, strings]),
    })),
    unverified: Type.Array(Type.Object({ candidate_id: string, reason: string })),
  }),
};

export const qualityRole = Type.Union([
  Type.Literal("simplify-reviewer"), Type.Literal("review-finder"), Type.Literal("review-verifier"),
]);

export const qualityRoles = Object.keys(qualityOutput);

export function reviewChanges(
  ctx: ExtensionContext, selection: Selection, source: string, role: Static<typeof qualityRole>, handoff: string,
  projectConfig?: ProjectConfig, signal?: AbortSignal, progress?: WorkflowProgress, label?: string,
  onUsage?: (stats: ChildSessionStats) => void,
) {
  return runWorker(ctx, selection, source, role,
    `Use the supplied diff, source paths and instructions to complete only the assigned review. Return your result through workflow_submit.\n\nHandoff:\n${handoff}`,
    qualityOutput[role], projectConfig, { guideTopics: ["core"], protocolStages: ["core", "quality"] }, signal, progress, label, undefined, onUsage);
}
