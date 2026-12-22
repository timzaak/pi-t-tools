import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { join } from "node:path";
import { Type } from "typebox";
import { loadProjectConfig, type ProjectConfig, type ProjectConfigFilter } from "./project-config.ts";
import { isFile, message, resolveSource } from "./t-tools-source.ts";
import { qualityRole, qualityRoles, reviewChanges } from "./workflow-agent.ts";
import { selectModel, type ModelConfig, type Selection } from "./workflow-models.ts";
import type { WorkflowProgress } from "./workflow-progress.ts";
import { toStageUsage, type ChildSessionStats } from "./workflow-usage.ts";

/** The quality stages shared by the /workflow delivery cycle and the /finish close-out chain. */
export type QualityStage = "simplify" | "review" | "push";

export const qualityStages: readonly QualityStage[] = ["simplify", "review", "push"];

export const qualitySkills: Record<QualityStage, string> = { simplify: "t-simplify", review: "t-review", push: "t-push" };

export function isQualityStage(stage: string): stage is QualityStage {
  return (qualityStages as readonly string[]).includes(stage);
}

/** Guide text for the quality stages, shared by /workflow and /finish. */
export function qualityStageGuide(stage: QualityStage): string {
  switch (stage) {
    case "simplify":
      return "Dispatch all four cleanup angles in one workflow_review_agents call and follow the cleanup contract. Pass the resulting report path as report to workflow_checkpoint. Pass noChanges: true only for the skill's NO_CHANGES result.";
    case "review":
      return "Read the preceding simplify report if present to understand recent cleanup changes and any correctness leads. Dispatch each required finder wave together through workflow_review_agents and dispatch independent verifier batches using the same tool. Follow the review contract. Complete --fix and resolve any pending verification or fixes before checkpointing with the report path. Pass noChanges: true only for the skill's NO_CHANGES result.";
    case "push":
      return "Perform t-push preparation, including comment audit and summarizing the actual diff. Instead of generating a CI session or calling push.py directly, call workflow_push with the commit message. The extension runs the selected t-tools script with the saved CI session. If a check fails, diagnose it and use the same tool after a fix. Checkpoint only after the tool confirms the push.";
  }
}

/** Project-config injection scope for the quality stages, shared by /workflow and /finish. */
export const qualityConfigFilter: ProjectConfigFilter = { guideTopics: ["core"], protocolStages: ["core", "quality"] };

/**
 * Keys every orchestration entry point accepts in the machine-local models config: the shared
 * builtin stages plus the project's delivery phases, and every role a stage session dispatches.
 * The file is shared, so a key that is valid for one entry point must not fail another.
 */
export function modelConfigKeys(catalog: { supported: readonly string[] }): { stages: string[]; roles: string[] } {
  return {
    stages: ["decision", "research", "prd", "design", ...qualityStages, ...catalog.supported],
    roles: ["design", "accept", "scout", ...qualityRoles],
  };
}

export type Question = { question: string; options?: string[] };

export async function ask(ctx: ExtensionContext, pending: Question, signal?: AbortSignal): Promise<string | undefined> {
  if (!ctx.hasUI) return;
  const dialog = { signal };
  if (pending.options?.length) {
    const items = pending.options.map((option, index) => `${index + 1}. ${option}`);
    const other = "Other — type an answer";
    const selected = await ctx.ui.select(pending.question, [...items, other], dialog);
    if (selected !== other) return pending.options[items.indexOf(selected ?? "")];
  }
  return (await ctx.ui.input(pending.question, undefined, dialog))?.trim() || undefined;
}

/** Prompt line pointing the review stage at the preceding simplify report. */
export function simplifyReportPrompt(report: string | undefined): string[] {
  return report ? [`Preceding simplify report to read before reviewing: ${JSON.stringify(report)}.`] : [];
}

/** Prompt tail shared by the quality stages of /workflow and /finish. */
export function qualityPromptTail(stage: QualityStage): string[] {
  return [
    ...(stage !== "push" ? [
      "workflow_review_agents replaces Agent. For each task give the role, the full angle instructions and a handoff with the exact reviewed paths and readable full diff or excerpts as required. Workers cannot run a shell. Save large diff or versioned file inputs under .ai/ when they cannot read them directly.",
    ] : []),
    "Use Codemode tools.workflow_ask({ question, options }) for required user decisions. An unanswered question blocks dependent work.",
    'After carrying out this skill, call tools.workflow_checkpoint({ outcome: "completed" }) and finish the turn. For a genuine blocker call tools.workflow_checkpoint({ outcome: "blocked", reason }).',
    stage === "push" ? "Use workflow_push for all commit and push operations. Leave formal document publishing to its explicit entry point."
      : "Leave commits, pushes and formal document publishing to their designated workflow steps or entry points.",
  ];
}

/** Startup checks and source/config resolution shared by /workflow and /finish. */
export async function resolveStageRuntime(
  pi: ExtensionAPI, ctx: ExtensionContext,
): Promise<{ source: string; models?: unknown; projectConfig: ProjectConfig | undefined }> {
  if (!ctx.model) throw new Error("Select a configured Pi model.");
  if (!pi.getAllTools().some((tool) => tool.name === "codemode")) throw new Error("Enable Pi Codemode.");
  const { root, models } = await resolveSource(ctx.cwd, { models: true });
  if (!await isFile(join(root, "README.md"))) throw new Error("The t-tools source README.md is missing.");
  const projectConfig = await loadProjectConfig(ctx.cwd, root);
  return { source: root, models, projectConfig };
}

/**
 * Register the workflow_ask tool shared by the stage sessions of /workflow and /finish. The ask
 * contract (schema, unanswered semantics, answer return) is identical for every stage skill;
 * onWaiting/onAnswered keep each entry point's own status persistence.
 */
export function registerAskTool(
  child: ExtensionAPI, ctx: ExtensionContext, options: {
    stage: string;
    progress: WorkflowProgress;
    signal: AbortSignal;
    onWaiting: (pending: Question) => void;
    onAnswered: (pending: Question, answer: string) => void;
  },
): void {
  child.registerTool({
    name: "workflow_ask", label: "Ask for a workflow decision", description: "Ask the user to resolve a decision.",
    exposure: "codemode", executionMode: "sequential",
    parameters: Type.Object({
      question: Type.String({ minLength: 1 }),
      options: Type.Optional(Type.Array(Type.String({ minLength: 1 }), { minItems: 2, maxItems: 3 })),
    }),
    async execute(_id, pending, toolSignal, _update, childCtx) {
      options.onWaiting(pending);
      options.progress.setWaiting(pending.question, options.stage);
      const answer = await ask(ctx, pending, toolSignal ?? options.signal);
      if (!answer || options.signal.aborted || toolSignal?.aborted) {
        childCtx.abort();
        return { content: [{ type: "text", text: "Waiting for the user." }], details: { status: "unanswered" } };
      }
      options.onAnswered(pending, answer);
      options.progress.setResumed();
      return { content: [{ type: "text", text: answer }], details: { status: "answered", answer } };
    },
  });
}

/**
 * Register the workflow_review_agents tool for a simplify or review stage session. Model
 * selection per role, project-config injection and usage recording are shared verbatim by
 * /workflow and /finish; recordUsage receives the role selection so callers keep their own books.
 */
export function registerReviewAgentsTool(
  child: ExtensionAPI, ctx: ExtensionContext, options: {
    stage: "simplify" | "review";
    source: string;
    projectConfig?: ProjectConfig;
    config: ModelConfig;
    selection: Selection;
    signal: AbortSignal;
    progress: WorkflowProgress;
    recordUsage: (stage: "simplify" | "review", selection: Selection, note: string, stats: ChildSessionStats) => void;
  },
): void {
  child.registerTool({
    name: "workflow_review_agents", label: "Run independent code reviewers",
    description: "Dispatch one wave of read-only t-tools review roles in parallel with isolated context.",
    exposure: "codemode", executionMode: "sequential",
    parameters: Type.Object({ tasks: Type.Array(Type.Object({
      role: qualityRole, handoff: Type.String({ minLength: 1 }),
    }), { minItems: 1, maxItems: 8 }) }),
    async execute(_id, { tasks }, toolSignal) {
      const allowed = options.stage === "simplify" ? ["simplify-reviewer"] : ["review-finder", "review-verifier"];
      if (tasks.some((task) => !allowed.includes(task.role))) throw new Error("Use the review roles for the active skill.");
      const results = await Promise.allSettled(tasks.map(({ role, handoff }, index) => {
        const roleSelection = selectModel(ctx, options.config, options.stage, role) ?? options.selection;
        return reviewChanges(
          ctx, roleSelection, options.source, role, handoff,
          options.projectConfig, toolSignal ?? options.signal, options.progress, `[${index + 1}/${tasks.length}] ${role}`,
          (stats) => {
            options.recordUsage(options.stage, roleSelection, role, stats);
            options.progress.addStageUsage(toStageUsage(stats));
          },
        );
      }));
      const output = results.map((result) => result.status === "fulfilled"
        ? { result: result.value } : { error: message(result.reason) });
      return { content: [{ type: "text", text: JSON.stringify(output) }], details: output };
    },
  });
}
