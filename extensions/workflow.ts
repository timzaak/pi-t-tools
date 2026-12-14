import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { Type } from "typebox";
import { loadProjectConfig, type ProjectConfig, type ProjectConfigFilter } from "./project-config.ts";
import { hasSkill, isFile, message, resolveSource, skillPrompt, toPosix } from "./t-tools-source.ts";
import { draftModule, qualityRole, qualityRoles, reviewChanges, reviewPhase, type PendingVerification, type ReviewReceipt } from "./workflow-agent.ts";
import { formatSelection, readModelConfig, selectModel, validateModelConfig, type ModelConfig, type Selection } from "./workflow-models.ts";
import { checkNoQualityChanges, checkQualityReport, pushVerifiedChanges, worktreeFingerprint } from "./workflow-delivery.ts";
import {
  checkDeliveryPhase, designDocuments, inferAdoption, isDemoPhase, loadPhaseCatalog, nextStage, validateActivePhases,
  type Phase, type PhaseCatalog,
} from "./workflow-gates.ts";
import { capText, formatWorkflowHeader, WorkflowProgress, workflowStatusKey } from "./workflow-progress.ts";
import { runStageSession, type StageSession } from "./workflow-session.ts";
import { addStageUsage, formatUsageSummary, toStageUsage, type ChildSessionStats, type StageUsage } from "./workflow-usage.ts";

type BuiltinStage = "decision" | "research" | "prd" | "design" | "simplify" | "review" | "push";
type Stage = BuiltinStage | Phase;
type DeliveryBatch = "implementation" | "demo";
type Question = { question: string; options?: string[] };
type Answer = { question: string; answer: string };
type Status = "running" | "waiting" | "paused" | "finished";
type Run = {
  id: string;
  goal: string;
  cwd: string;
  source: string;
  stage: Stage;
  status: Status;
  researched: boolean;
  phases?: Phase[];
  deliveryPhase?: Phase;
  deliveryBatch?: DeliveryBatch;
  reviews: Partial<Record<Phase, ReviewReceipt>>;
  simplifyReport?: string;
  pending?: Question;
  lastAnswer?: Answer;
  answers?: Answer[];
  notes?: string[];
  reason?: string;
  qualitySince?: number;
  pushSession?: string;
  pushedCommit?: string;
  stageModel?: string;
  usage?: Partial<Record<string, StageUsage>>;
};

const entryType = "t-tools-workflow-v1";
const builtinSkills: Record<BuiltinStage, string> = {
  decision: "t-decision", research: "t-tech-research", prd: "t-prd", design: "t-design",
  simplify: "t-simplify", review: "t-review", push: "t-push",
};

function isBuiltinStage(stage: Stage): stage is BuiltinStage {
  return Object.hasOwn(builtinSkills, stage);
}

function isDeliveryStage(stage: Stage, catalog: PhaseCatalog): boolean {
  return !isBuiltinStage(stage) && catalog.supported.includes(stage);
}

function stageSkill(stage: Stage, catalog: PhaseCatalog): string | undefined {
  if (isBuiltinStage(stage)) return builtinSkills[stage];
  return isDeliveryStage(stage, catalog) ? "t-super-run" : undefined;
}

function batchPhases(activePhases: Phase[], batch: DeliveryBatch, catalog: PhaseCatalog): Phase[] {
  return activePhases.filter((phase) => isDemoPhase(catalog, phase) === (batch === "demo"));
}

/** Delivery phases of one batch in active order; the batch defaults to the persisted one. */
function batchQueue(run: Run, catalog: PhaseCatalog, batch?: DeliveryBatch, activePhases?: Phase[]): Phase[] {
  return batchPhases(activePhases ?? resolveActivePhases(run, catalog), batch ?? run.deliveryBatch ?? "implementation", catalog);
}

function resolveActivePhases(run: Run, catalog: PhaseCatalog): Phase[] {
  if (run.phases?.length) return run.phases;
  const reviewed = Object.keys(run.reviews).filter((phase) => catalog.supported.includes(phase));
  if (reviewed.length) return reviewed;
  if (isDeliveryStage(run.stage, catalog)) return [run.stage];
  return catalog.implementation.slice(0, 1);
}

/** Delivery phase currently in simplify -> review -> push; falls back to legacy batch runs. */
function currentDeliveryPhase(run: Run, catalog: PhaseCatalog, activePhases?: Phase[]): Phase | undefined {
  if (run.deliveryPhase) return run.deliveryPhase;
  return batchQueue(run, catalog, undefined, activePhases).at(-1);
}

function isDeliveryDemo(run: Run, catalog: PhaseCatalog, activePhases?: Phase[]): boolean {
  if (run.deliveryPhase) return isDemoPhase(catalog, run.deliveryPhase);
  if (run.deliveryBatch) return run.deliveryBatch === "demo";
  const phase = currentDeliveryPhase(run, catalog, activePhases);
  return phase ? isDemoPhase(catalog, phase) : false;
}

function targetPhaseOf(run: Run, catalog: PhaseCatalog): Phase | undefined {
  return isDeliveryStage(run.stage, catalog) ? run.stage : undefined;
}

function stageGuide(run: Run, catalog: PhaseCatalog, targetPhase?: Phase): string {
  switch (run.stage) {
    case "decision":
      return "Read the existing Decision Brief, decision log and research report if present. Research First routes to technical research, and Proceed routes to PRD.";
    case "research":
      return "Save the technical research report and resolve any blocking decisions before returning to the Decision Brief.";
    case "prd":
      return "Create or update the draft, close decisions, and run the skill's required validation.";
    case "design":
      return `Determine the applicable delivery phases in execution order from .agents/t-tools.json supported_phases and protocols/task-phase-execution.md (supported: ${catalog.supported.join(", ")}). Use workflow_agent with kind design where independent module design is required. Pass the ordered applicable phases as phases to workflow_checkpoint.`;
    case "simplify":
      return "Dispatch all four cleanup angles in one workflow_review_agents call and follow the cleanup contract. Pass the resulting report path as report to workflow_checkpoint. Pass noChanges: true only for the skill's NO_CHANGES result.";
    case "review":
      return "Read the preceding simplify report if present to understand recent cleanup changes and any correctness leads. Dispatch each required finder wave together through workflow_review_agents and dispatch independent verifier batches using the same tool. Follow the review contract. Complete --fix and resolve any pending verification or fixes before checkpointing with the report path. Pass noChanges: true only for the skill's NO_CHANGES result.";
    case "push":
      return "Perform t-push preparation, including comment audit and summarizing the actual diff. Instead of generating a CI session or calling push.py directly, call workflow_push with the commit message. The extension runs the selected t-tools script with the saved CI session. If a check fails, diagnose it and use the same tool after a fix. Checkpoint only after the tool confirms the push.";
    default:
      if (isDemoPhase(catalog, run.stage)) {
        return `Execute the ${run.stage} phase and use workflow_agent with kind accept to independently review it, including all applicable upstream verification scenarios.`;
      }
      return `Run the applicable tests for ${run.stage} and use workflow_agent with kind accept for independent acceptance. Include the real command, exit status, raw evidence and source/test version evidence. If the phase was already completed, independently re-review its current evidence and append the new report to the accept task evidence.`;
  }
}

// Re-exported for existing importers such as t-tool.ts; the implementation lives in t-tools-source.ts.
export { message };

async function ask(ctx: ExtensionContext, pending: Question, signal?: AbortSignal): Promise<string | undefined> {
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

function stageConfigFilter(stage: Stage, targetPhase?: Phase): ProjectConfigFilter {
  switch (stage) {
    case "decision":
    case "research":
      return { guideTopics: ["core", "product"], protocolStages: ["core"] };
    case "prd":
      return { guideTopics: ["core", "product"], protocolStages: ["core", "product"] };
    case "design":
      return {};
    case "simplify":
    case "review":
      return { guideTopics: ["core"], protocolStages: ["core", "quality"] };
    case "push":
      return { guideTopics: ["core"], protocolStages: ["core", "quality"] };
    default: {
      const phase = targetPhase ?? stage;
      return { guideTopics: ["core", phase], protocolStages: ["core", "execution", phase] };
    }
  }
}

function stagePrompt(run: Run, catalog: PhaseCatalog, projectConfig?: ProjectConfig) {
  const skill = stageSkill(run.stage, catalog)!;
  const targetPhase = targetPhaseOf(run, catalog);
  const args = skill === "t-super-run" ? `${run.id} --phase ${targetPhase}`
    : run.stage === "review" ? "--fix" : run.stage === "simplify" || run.stage === "push" ? "" : run.id;
  const readme = toPosix(join(run.source, "README.md"));
  const answers = run.answers ?? (run.lastAnswer ? [run.lastAnswer] : []);
  return [
    skillPrompt(run.source, skill, args, projectConfig, stageConfigFilter(run.stage, targetPhase)),
    `Workflow ${run.id}, stage ${run.stage}. User goal: ${JSON.stringify(run.goal)}.`,
    `Read the t-tools workflow in ${JSON.stringify(readme)} and the project's on-disk .ai artifacts for this task. This session is fresh. Work only on this stage and recover any existing work from disk.`,
    stageGuide(run, catalog, targetPhase),
    ...(run.phases?.length && isDeliveryStage(run.stage, catalog)
      ? [`Confirmed delivery phases from design (in order): ${JSON.stringify(run.phases)}.`] : []),
    ...(run.stage === "review" && run.simplifyReport
      ? [`Preceding simplify report to read before reviewing: ${JSON.stringify(run.simplifyReport)}.`] : []),
    ...(answers.length ? [`Latest user decision and other answers for this stage to reconcile with the decision log: ${JSON.stringify(answers)}.`] : []),
    ...(run.notes?.length ? [`User guidance queued mid-run; apply it to this stage and reconcile it with the decision log: ${JSON.stringify(run.notes)}.`] : []),
    ...(run.stage === "review" || run.stage === "simplify" ? [
      "workflow_review_agents replaces Agent. For each task give the role, the full angle instructions and a handoff with the exact reviewed paths and readable full diff or excerpts as required. Workers cannot run a shell. Save large diff or versioned file inputs under .ai/ when they cannot read them directly.",
    ] : []),
    "Use Codemode tools.workflow_ask({ question, options }) for required user decisions. An unanswered question blocks dependent work.",
    run.stage === "design"
      ? 'After carrying out this skill, call tools.workflow_checkpoint({ outcome: "completed", phases: [...] }) with the ordered applicable delivery phases and finish the turn. For a genuine blocker call tools.workflow_checkpoint({ outcome: "blocked", reason }).'
      : 'After carrying out this skill, call tools.workflow_checkpoint({ outcome: "completed" }) and finish the turn. For a genuine blocker call tools.workflow_checkpoint({ outcome: "blocked", reason }).',
    run.stage === "push" ? "Use workflow_push for all commit and push operations. Leave formal document publishing to its explicit entry point."
      : "Leave commits, pushes and formal document publishing to their designated workflow steps or entry points.",
  ].join("\n\n");
}

function formatWorkflowPlan(
  run: Run,
  mode: "new" | "adopted" | "resumed",
  ctx: ExtensionContext,
  config: ModelConfig,
  catalog: PhaseCatalog,
): string {
  const modeLabel = mode === "adopted" ? "adopted from existing .ai artifacts"
    : mode === "resumed" ? "resumed from saved session" : "new run";
  const modelTag = (stageName: string) => {
    const selection = selectModel(ctx, config, stageName) ?? { model: ctx.model, thinkingLevel: ctx.thinkingLevel };
    const label = formatSelection(selection);
    return label ? ` [${label}]` : "";
  };
  const steps: string[] = [];
  const qualityCycle = (demo: boolean) => demo
    ? `\`simplify\` (\`t-simplify\`)${modelTag("simplify")} → \`push\` (\`t-push\`)${modelTag("push")}`
    : `\`simplify\` (\`t-simplify\`)${modelTag("simplify")} → \`review\` (\`t-review --fix\`)${modelTag("review")} → \`push\` (\`t-push\`)${modelTag("push")}`;
  const pushPreDelivery = (from: "decision" | "research" | "prd" | "design") => {
    const pre: Array<{ stage: "decision" | "research" | "prd" | "design"; detail: string }> = [
      ...(from === "research" ? [{ stage: "research" as const, detail: "`research` (`t-tech-research`) — Technical Research" }] : []),
      { stage: "decision", detail: "`decision` (`t-decision`) — Decision Brief (routes to `research` if needed, or `prd`)" },
      { stage: "prd", detail: "`prd` (`t-prd`) — PRD" },
      { stage: "design", detail: "`design` (`t-design`) — Design & confirm delivery phases" },
    ];
    const startIdx = pre.findIndex((item) => item.stage === from);
    for (const item of pre.slice(Math.max(0, startIdx))) {
      steps.push(`${item.detail}${modelTag(item.stage)}`);
    }
    const implList = catalog.implementation.length ? catalog.implementation.join(", ") : catalog.supported.join(", ");
    steps.push(
      `Implementation phases (confirmed by \`design\` from: ${implList}): each runs \`t-super-run\` + independent acceptance → ${qualityCycle(false)}`,
    );
    if (catalog.demo.length) {
      steps.push(
        `Demo phases (if applicable, from: ${catalog.demo.join(", ")}): each runs \`t-super-run\` + independent acceptance → ${qualityCycle(true)} (skips \`review\`)`,
      );
    }
  };
  const pushPhaseCycle = (phase: Phase) => {
    if (isDemoPhase(catalog, phase)) {
      steps.push(
        `\`${phase}\` (\`t-super-run --phase ${phase}\` + independent acceptance)${modelTag(phase)} → ${qualityCycle(true)} (demo phase, skips \`review\`)`,
      );
    } else {
      steps.push(
        `\`${phase}\` (\`t-super-run --phase ${phase}\` + independent acceptance)${modelTag(phase)} → ${qualityCycle(false)}`,
      );
    }
  };

  if (run.stage === "decision" || run.stage === "research" || run.stage === "prd" || run.stage === "design") {
    pushPreDelivery(run.stage);
  } else {
    const activePhases = resolveActivePhases(run, catalog);
    if (isDeliveryStage(run.stage, catalog)) {
      const idx = Math.max(0, activePhases.indexOf(run.stage));
      for (const phase of activePhases.slice(idx)) pushPhaseCycle(phase);
    } else {
      const deliveryPhase = currentDeliveryPhase(run, catalog, activePhases);
      const demo = isDeliveryDemo(run, catalog, activePhases);
      if (run.stage === "simplify") {
        steps.push(`\`simplify\` (\`t-simplify\`)${modelTag("simplify")}`);
        if (!demo) steps.push(`\`review\` (\`t-review --fix\`)${modelTag("review")}`);
        steps.push(`\`push\` (\`t-push\`)${modelTag("push")}`);
      } else if (run.stage === "review") {
        steps.push(`\`review\` (\`t-review --fix\`)${modelTag("review")}`);
        steps.push(`\`push\` (\`t-push\`)${modelTag("push")}`);
      } else if (run.stage === "push") {
        steps.push(`\`push\` (\`t-push\`)${modelTag("push")}`);
      }
      const idx = deliveryPhase ? activePhases.indexOf(deliveryPhase) : -1;
      if (idx >= 0) {
        for (const phase of activePhases.slice(idx + 1)) pushPhaseCycle(phase);
      }
    }
  }

  return [
    `Workflow \`${run.id}\` (${modeLabel})`,
    `Goal: ${run.goal}`,
    ...(run.pending ? [`Pending decision: ${run.pending.question}`] : []),
    "",
    `Planned execution from \`${run.stage}\`:`,
    ...steps.map((step, index) => `${index + 1}. ${step}`),
    "",
    "Stages run in isolated sessions; live progress is shown below. Type to push guidance into the running stage; press Esc to pause.",
  ].join("\n");
}

export function registerWorkflow(pi: ExtensionAPI) {
  let active: {
    run: Run; controller: AbortController; task: Promise<void>;
    progress?: WorkflowProgress; session?: StageSession; invalidateGate?: () => void;
  } | undefined;
  let anchor: { prompt: string; plan: string; aborted: boolean; done: () => void } | undefined;

  function save(run: Run, updates: Partial<Run>) {
    const snapshot = { ...run, ...updates };
    pi.appendEntry(entryType, snapshot);
    Object.assign(run, snapshot);
  }

  function show(run: Run, ctx: ExtensionContext) {
    ctx.ui.setStatus(workflowStatusKey, run.status === "finished" ? undefined : formatWorkflowHeader(run.id, run.stage, run.status, run.stageModel));
  }

  function answered(run: Run, pending: Question, answer: string) {
    const decision = { question: pending.question, answer };
    const earlier = run.answers ?? (run.lastAnswer ? [run.lastAnswer] : []);
    save(run, { status: "running", pending: undefined, lastAnswer: decision, answers: [...earlier, decision] });
  }

  async function runWorkflow(
    run: Run, ctx: ExtensionContext, signal: AbortSignal, config: ModelConfig, catalog: PhaseCatalog,
    progress: WorkflowProgress, projectConfig?: ProjectConfig,
  ) {
    if (run.pending) {
      const pending = run.pending;
      progress.setWaiting(pending.question, run.stage);
      const answer = await ask(ctx, pending, signal);
      if (!answer || signal.aborted) return;
      answered(run, pending, answer);
      progress.setResumed();
    }
    const recordUsage = (stage: string, selection: Selection, note: string, stats: ChildSessionStats) => {
      run.usage = { ...run.usage, [stage]: addStageUsage(run.usage?.[stage], toStageUsage(stats, formatSelection(selection) || undefined)) };
      // Saved immediately: a pause after "waiting" writes no further snapshot, so the stage's cost must not ride it.
      save(run, {});
      // The documented subagent channel: the parent session's footer and /session totals count workflow child sessions.
      pi.appendUsage({
        kind: "workflow",
        provider: selection.model?.provider ?? "workflow",
        model: selection.model?.id ?? "unknown",
        usage: {
          input: stats.tokens.input, output: stats.tokens.output,
          cacheRead: stats.tokens.cacheRead, cacheWrite: stats.tokens.cacheWrite,
          totalTokens: stats.tokens.total,
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: stats.cost },
        },
        note,
      });
    };
    while (true) {
      signal.throwIfAborted();
      const stage = run.stage;
      const skill = stageSkill(stage, catalog);
      if (!skill) throw new Error(`Unsupported workflow stage: ${stage}.`);
      if (!await hasSkill(run.source, skill)) throw new Error(`Missing t-tools skill: ${skill}.`);

      const targetPhase = targetPhaseOf(run, catalog);
      if (targetPhase) {
        try {
          await designDocuments(pi, run, signal);
        } catch (error) {
          throw new Error(`${message(error)}. Repair the design with /t-tool t-design ${run.id} first.`);
        }
      }
      const qualitySince = run.qualitySince ?? Date.now();
      const selection = selectModel(ctx, config, stage) ?? { model: ctx.model, thinkingLevel: ctx.thinkingLevel };
      save(run, {
        status: "running", reason: undefined, stageModel: formatSelection(selection) || undefined,
        ...(stage === "simplify" || stage === "review" ? { qualitySince } : {}),
        ...(stage === "push" && !run.pushSession ? { pushSession: randomUUID() } : {}),
      });
      show(run, ctx);
      progress.startStage(stage, run.stageModel);

      let passed = false;
      let failure: string | undefined;
      let pushedFingerprint: string | undefined;
      let reviewReport: { report?: string; noChanges?: boolean } = {};
      let designPhases: Phase[] | undefined;
      const settledDeliveryPhase = () => {
        const phase = currentDeliveryPhase(run, catalog);
        if (!phase) throw new Error("No delivery phase recorded for this workflow.");
        return phase;
      };

      const check = async (): Promise<{ next?: Stage; activePhases?: Phase[] }> => {
        if (stage === "simplify" || stage === "review") {
          if (reviewReport.report) await checkQualityReport(run, stage, reviewReport.report, qualitySince, signal);
          else if (reviewReport.noChanges) await checkNoQualityChanges(pi, run, signal);
          else throw new Error("Provide the quality report or a NO_CHANGES result.");
          return {};
        }
        if (stage === "push") {
          if (!pushedFingerprint) throw new Error("t-push has not confirmed a remote commit in this attempt.");
          if (await worktreeFingerprint(pi, run, signal) !== pushedFingerprint) {
            throw new Error("The working tree changed after the push completed.");
          }
          return checkDeliveryPhase(pi, run, settledDeliveryPhase(), catalog, signal);
        }
        if (targetPhase) {
          return checkDeliveryPhase(pi, run, targetPhase, catalog, signal);
        }
        if (stage === "design") {
          const next = await nextStage(pi, { ...run, phases: designPhases }, catalog, signal);
          return { next, activePhases: designPhases };
        }
        return { next: await nextStage(pi, run, catalog, signal) };
      };

      // A steered mid-run note invalidates the settled gate so the stage must re-checkpoint before finishing.
      const trackStageSession = (session: StageSession | undefined) => {
        if (active?.run !== run) return;
        active.session = session;
        active.invalidateGate = session ? () => { passed = false; } : undefined;
      };
      await runStageSession(pi, ctx, (child) => {
        child.registerTool({
          name: "workflow_ask", label: "Ask for a workflow decision", description: "Ask the user to resolve a decision.",
          exposure: "codemode", executionMode: "sequential",
          parameters: Type.Object({
            question: Type.String({ minLength: 1 }),
            options: Type.Optional(Type.Array(Type.String({ minLength: 1 }), { minItems: 2, maxItems: 3 })),
          }),
          async execute(_id, pending, toolSignal, _update, childCtx) {
            save(run, { status: "waiting", pending });
            show(run, ctx);
            progress.setWaiting(pending.question, stage);
            const answer = await ask(ctx, pending, toolSignal ?? signal);
            if (!answer || signal.aborted || toolSignal?.aborted) {
              childCtx.abort();
              return { content: [{ type: "text", text: "Waiting for the user." }], details: { status: "unanswered" } };
            }
            answered(run, pending, answer);
            show(run, ctx);
            progress.setResumed();
            return { content: [{ type: "text", text: answer }], details: { status: "answered", answer } };
          },
        });

        if (stage === "design" || targetPhase) child.registerTool({
          name: "workflow_agent", label: "Run an independent workflow role",
          description: "Delegate module design or independent acceptance to a fresh read-only Pi session.",
          exposure: "codemode", executionMode: "sequential",
          parameters: Type.Object({
            kind: Type.Union([Type.Literal("design"), Type.Literal("accept")]),
            handoff: Type.String({ minLength: 1 }),
            // Same slug grammar as slugPattern in t-tools-source.ts.
            module: Type.Optional(Type.String({ pattern: "^[a-z][a-z0-9]*(-[a-z0-9]+)*$" })),
          }),
          async execute(_id, { kind, handoff, module }, toolSignal) {
            if (kind === "design") {
              if (stage !== "design" || !module) throw new Error("Provide a module ID during design.");
              const designSelection = selectModel(ctx, config, stage, "design") ?? selection;
              const result = await draftModule(
                ctx, designSelection, run.source, run.id, module, handoff,
                projectConfig, toolSignal ?? signal, progress,
                (stats) => {
                  recordUsage(stage, designSelection, `design:${module}`, stats);
                  progress.addStageUsage(toStageUsage(stats));
                },
              );
              return { content: [{ type: "text", text: JSON.stringify(result) }], details: null };
            }
            if (!targetPhase) throw new Error("Acceptance runs in a delivery phase.");
            const role = catalog.acceptRoles[targetPhase];
            const activePhases = resolveActivePhases(run, catalog);
            const index = activePhases.indexOf(targetPhase);
            // A resumed pre-upgrade run has no positional phases; close every reviewed phase's pending scenarios.
            const upstreamPending: PendingVerification = (index > 0 ? activePhases.slice(0, index)
              : index === -1 ? activePhases : [])
              .flatMap((phase) => run.reviews[phase]?.pending ?? []);
            const before = await worktreeFingerprint(pi, run, toolSignal ?? signal);
            const acceptSelection = selectModel(ctx, config, stage, "accept") ?? selection;
            const { receipt, output } = await reviewPhase(
              ctx, acceptSelection, run.source, run.id, targetPhase, role, handoff,
              upstreamPending, catalog.changeScope, projectConfig, toolSignal ?? signal, progress,
              (stats) => {
                recordUsage(stage, acceptSelection, `accept:${targetPhase}`, stats);
                progress.addStageUsage(toStageUsage(stats));
              },
            );
            if (await worktreeFingerprint(pi, run, toolSignal ?? signal) !== before) {
              throw new Error("The worktree changed during independent acceptance. Review the current evidence again.");
            }
            save(run, {
              reviews: { ...run.reviews, [targetPhase]: receipt },
            });
            return { content: [{ type: "text", text: JSON.stringify(output) }], details: null };
          },
        });

        if (stage === "simplify" || stage === "review") child.registerTool({
          name: "workflow_review_agents", label: "Run independent code reviewers",
          description: "Dispatch one wave of read-only t-tools review roles in parallel with isolated context.",
          exposure: "codemode", executionMode: "sequential",
          parameters: Type.Object({ tasks: Type.Array(Type.Object({
            role: qualityRole, handoff: Type.String({ minLength: 1 }),
          }), { minItems: 1, maxItems: 8 }) }),
          async execute(_id, { tasks }, toolSignal) {
            const allowed = stage === "simplify" ? ["simplify-reviewer"] : ["review-finder", "review-verifier"];
            if (tasks.some((task) => !allowed.includes(task.role))) throw new Error("Use the review roles for the active skill.");
            const results = await Promise.allSettled(tasks.map(({ role, handoff }, index) => {
              const roleSelection = selectModel(ctx, config, stage, role) ?? selection;
              return reviewChanges(
                ctx, roleSelection, run.source, role, handoff,
                projectConfig, toolSignal ?? signal, progress, `[${index + 1}/${tasks.length}] ${role}`,
                (stats) => {
                  recordUsage(stage, roleSelection, role, stats);
                  progress.addStageUsage(toStageUsage(stats));
                },
              );
            }));
            const output = results.map((result) => result.status === "fulfilled"
              ? { result: result.value } : { error: message(result.reason) });
            return { content: [{ type: "text", text: JSON.stringify(output) }], details: output };
          },
        });

        if (stage === "push") child.registerTool({
          name: "workflow_push", label: "Run t-push for this workflow",
          description: "Run t-tools CI, commit, and confirm the configured remote for the accepted source snapshot.",
          exposure: "codemode", executionMode: "sequential",
          parameters: Type.Object({ message: Type.String({ minLength: 1 }) }),
          async execute(_id, input, toolSignal) {
            const operationSignal = toolSignal ?? signal;
            if (run.status !== "running" || !run.pushSession) throw new Error("Resume the push stage before pushing.");
            await checkDeliveryPhase(pi, run, settledDeliveryPhase(), catalog, operationSignal);
            const fingerprint = await worktreeFingerprint(pi, run, operationSignal);
            try {
              const commit = await pushVerifiedChanges(pi, run, run.pushSession, input.message, fingerprint, operationSignal);
              save(run, { pushedCommit: commit });
              pushedFingerprint = fingerprint;
              return { content: [{ type: "text", text: `t-push confirmed remote commit ${commit}.` }], details: { commit } };
            } catch (error) {
              failure = message(error);
              throw error;
            }
          },
        });

        child.registerTool({
          name: "workflow_checkpoint", label: "Check the current workflow stage",
          description: "Request progress after checking the stage, or record a blocker.",
          exposure: "codemode", executionMode: "sequential",
          parameters: Type.Object({
            outcome: Type.Union([Type.Literal("completed"), Type.Literal("blocked")]),
            reason: Type.Optional(Type.String({ minLength: 1 })),
            phases: Type.Optional(Type.Array(Type.String({ minLength: 1 }), { minItems: 1 })),
            report: Type.Optional(Type.String({ minLength: 1 })),
            noChanges: Type.Optional(Type.Boolean()),
          }),
          async execute(_id, { outcome, reason, phases, report, noChanges }) {
            if (outcome === "blocked") {
              passed = false;
              save(run, { status: "paused", reason: reason?.trim() || "The active t-tools skill reported a blocker." });
            } else {
              // A repeated completed checkpoint is idempotent; it must not un-pass a settled gate.
              if (passed) {
                return { content: [{ type: "text", text: "Gate passed. Finish this turn." }], details: { advancing: true } };
              }
              reviewReport = { report, noChanges };
              if (stage === "design") {
                if (!phases?.length && !designPhases) {
                  failure = "Pass the ordered applicable delivery phases as phases to workflow_checkpoint.";
                  throw new Error(failure);
                }
                if (phases?.length) designPhases = phases;
              }
              try {
                await check();
                signal.throwIfAborted();
                passed = true;
                failure = undefined;
              } catch (error) {
                failure = message(error);
                throw error;
              }
            }
            return {
              content: [{ type: "text", text: passed ? "Gate passed. Finish this turn." : "Workflow paused." }],
              details: { advancing: passed },
            };
          },
        });
      }, stagePrompt(run, catalog, projectConfig), selection, signal, progress.onStageEvent, trackStageSession,
        (stats) => recordUsage(stage, selection, stage, stats));

      if (run.status !== "running") return;
      let next: Stage | undefined;
      const updates: Partial<Run> = {
        researched: run.researched || stage === "research",
        lastAnswer: undefined,
        answers: undefined,
        notes: undefined,
        qualitySince: undefined,
      };
      if (!passed) throw new Error(failure || "The stage has not passed its gate.");
      const result = await check();
      if (result.activePhases?.length) updates.phases = result.activePhases;
      const activePhases = result.activePhases ?? resolveActivePhases(run, catalog);

      if (isDeliveryStage(stage, catalog)) {
        next = "simplify";
        updates.deliveryPhase = stage;
      } else if (stage === "simplify") {
        updates.simplifyReport = reviewReport.report;
        next = !isDeliveryDemo(run, catalog, activePhases) ? "review" : "push";
      } else if (stage === "review") {
        next = "push";
      } else if (stage === "push") {
        updates.pushSession = undefined;
        // A finished run is terminal; keep pushedCommit so its completion notice can report it.
        if (result.next) updates.pushedCommit = undefined;
        updates.deliveryPhase = undefined;
        updates.deliveryBatch = undefined;
        updates.simplifyReport = undefined;
        next = result.next;
      } else {
        next = result.next;
      }
      signal.throwIfAborted();
      if (!next) {
        save(run, { ...updates, status: "finished", reason: undefined });
        return;
      }
      save(run, { ...updates, stage: next });
    }
  }

  pi.registerCommand("workflow", {
    description: "Run, adopt, pause, or resume the t-tools development workflow",
    async handler(args, ctx) {
      const [id = ""] = args.trim().split(/\s+/, 1);
      const goal = args.trim().slice(id.length).trim();
      if (!/^[\p{L}\p{N}][\p{L}\p{N}_-]{0,79}$/u.test(id) || /^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/i.test(id)) {
        ctx.ui.notify("Usage: /workflow <task-id> [goal]; resume or adopt with /workflow <task-id>.", "info");
        return;
      }
      if (goal === "--pause") {
        if (active?.run.id === id) active.controller.abort();
        else ctx.ui.notify(`Workflow ${id} is not running.`, "info");
        return;
      }
      if (active || !ctx.isIdle()) {
        ctx.ui.notify("Wait for the current Pi turn or workflow before starting another.", "warning");
        return;
      }
      const controller = new AbortController();
      try {
        const entry = [...ctx.sessionManager.getBranch()].reverse().find((item) =>
          item.type === "custom" && item.customType === entryType &&
          typeof item.data === "object" && item.data !== null && "id" in item.data && item.data.id === id);
        const saved = entry?.type === "custom" ? entry.data as Run : undefined;
        if (saved && goal && goal !== saved.goal) {
          throw new Error(`Resume the saved task with /workflow ${id}.`);
        }
        // Without a saved run, adopt the task from on-disk .ai artifacts when earlier stages ran via /t-tool or another agent.
        const adopted = saved ? undefined : await inferAdoption(ctx.cwd, id);
        const finalGoal = goal || adopted?.goal;
        if (!saved && !finalGoal) {
          throw new Error("Provide a goal for a new workflow.");
        }
        if (!ctx.model) throw new Error("Select a configured Pi model.");
        if (!pi.getAllTools().some((tool) => tool.name === "codemode")) throw new Error("Enable Pi Codemode.");
        const { root: source, models } = await resolveSource(ctx.cwd, { models: true });
        if (!await isFile(join(source, "README.md"))) throw new Error("The t-tools source README.md is missing.");
        const projectConfig = await loadProjectConfig(ctx.cwd, source);
        const catalog = await loadPhaseCatalog(source, projectConfig);
        const collisions = catalog.supported.filter((phase) => isBuiltinStage(phase));
        if (collisions.length) throw new Error(`Delivery phases collide with builtin stages: ${collisions.join(", ")}.`);
        const config = readModelConfig(models);
        validateModelConfig(ctx, config, [...Object.keys(builtinSkills), ...catalog.supported], ["design", "accept", ...qualityRoles]);
        if (saved && (saved.cwd !== ctx.cwd || saved.source !== source || !stageSkill(saved.stage, catalog))) {
          throw new Error("The saved workflow refers to a different project, source or stage.");
        }
        if (saved?.status === "finished") {
          ctx.ui.notify(`Workflow ${id} previously passed local acceptance.`, "info");
          return;
        }
        const run: Run = saved ? { ...saved } : {
          id, goal: finalGoal!, cwd: ctx.cwd, source,
          stage: adopted?.stage ?? "decision", status: "paused",
          researched: adopted?.researched ?? false, reviews: {},
        };
        const sessionFile = ctx.sessionManager.getSessionFile();
        const needsAnchor = sessionFile && !await isFile(sessionFile);
        if (active || !ctx.isIdle()) throw new Error("Wait for the current Pi turn or workflow before starting another.");
        const mode = saved ? "resumed" : adopted ? "adopted" : "new";
        const plan = formatWorkflowPlan(run, mode, ctx, config, catalog);
        if (adopted) {
          ctx.ui.notify(`Workflow ${id} adopted at stage ${adopted.stage} from existing .ai artifacts.`, "info");
        }
        const unsubscribe = ctx.ui.onTerminalInput((data) => {
          if (data === "\x1b" && run.status === "running") {
            controller.abort();
            return { consume: true };
          }
        });
        const progress = new WorkflowProgress(ctx, id);
        const task = Promise.resolve().then(async () => {
          if (needsAnchor) {
            // Pi persists custom entries only after the parent session has a conversation message.
            progress.startAnchor(run.stage);
            await new Promise<void>((resolve, reject) => {
              const prompt = `Start workflow ${id}.`;
              const cleanup = () => {
                clearTimeout(timer);
                controller.signal.removeEventListener("abort", stop);
                anchor = undefined;
              };
              const stop = () => { cleanup(); reject(controller.signal.reason); };
              const timer = setTimeout(() => { cleanup(); reject(new Error("Pi could not start a persistent session. Check the selected model and login.")); }, 15_000);
              controller.signal.addEventListener("abort", stop, { once: true });
              anchor = { prompt, plan, aborted: false, done: () => { cleanup(); resolve(); } };
              try {
                controller.signal.throwIfAborted();
                pi.sendUserMessage(prompt);
              } catch (error) {
                cleanup();
                reject(error);
              }
            });
          } else {
            pi.sendMessage({ customType: "t-tools-workflow-plan", content: plan, display: true });
          }
          await runWorkflow(run, ctx, controller.signal, config, catalog, progress, projectConfig);
        }).catch((error: unknown) => {
          if (run.status !== "waiting") save(run, {
            status: "paused", reason: controller.signal.aborted ? "The stage was interrupted." : message(error),
          });
        }).finally(() => {
          if (active?.controller === controller) active = undefined;
          anchor = undefined;
          progress.dispose();
          unsubscribe();
          show(run, ctx);
          if (run.status === "finished") {
            const reports = Object.values(run.reviews).flatMap((receipt) => receipt ? [receipt.path] : []);
            const push = run.pushedCommit ? ` and pushed ${run.pushedCommit}` : "";
            const usage = formatUsageSummary(run.usage);
            ctx.ui.notify(`Workflow ${run.id} passed local acceptance${push}. ${reports.join(", ")}${usage}`, "info");
          } else if (run.pending) {
            ctx.ui.notify(`Unanswered: ${run.pending.question} Resume with /workflow ${run.id}.`, "warning");
          } else if (run.status === "paused") {
            ctx.ui.notify(`Workflow ${run.id} paused at ${run.stage}: ${run.reason} Resume with /workflow ${run.id}.`, "warning");
          }
        });
        active = { run, controller, task, progress };
        save(run, {});
      } catch (error) {
        ctx.ui.notify(`Workflow: ${message(error)}`, "error");
      }
    },
  });

  pi.on("message_end", (event, ctx) => {
    if (!anchor) return;
    if (event.message.role === "user") {
      const { content } = event.message;
      if (content === anchor.prompt || (Array.isArray(content) && content.some((part) => part.type === "text" && part.text === anchor?.prompt))) {
        anchor.aborted = true;
        ctx.abort();
      }
      return;
    }
    if (anchor.aborted && event.message.role === "assistant" && event.message.stopReason === "aborted") {
      return {
        message: {
          ...event.message,
          stopReason: "stop" as const,
          errorMessage: undefined,
          content: [{ type: "text" as const, text: anchor.plan }],
        },
      };
    }
  });
  pi.on("agent_settled", () => { anchor?.done(); });
  pi.on("input", async (event, ctx) => {
    if (!active || event.text === anchor?.prompt) return;
    const text = event.text.trim();
    if (!text) return { action: "handled" };
    const { run } = active;
    // Cap the steered payload so a pasted dump cannot crowd out the stage context.
    const note = capText(text, 2000);
    save(run, { notes: [...(run.notes ?? []), note] });
    active.progress?.userNote(note);
    const suffix = note !== text ? " (truncated to 2000 characters)" : "";
    const session = active.session;
    if (session?.isStreaming) {
      active.invalidateGate?.();
      await session.steer([
        `User guidance pushed mid-run (authoritative; reconcile it with the decision log): ${JSON.stringify(note)}`,
        "Incorporate it into the current stage work now; redo any already checkpointed work it invalidates. Afterwards call tools.workflow_checkpoint again before finishing the turn.",
      ].join("\n\n"));
      ctx.ui.notify(`Guidance pushed to stage ${run.stage}.${suffix}`, "info");
    } else {
      ctx.ui.notify(`Guidance queued for stage ${run.stage}.${suffix}`, "info");
    }
    return { action: "handled" };
  });
  pi.on("session_before_tree", () => active ? { cancel: true } : undefined);
  pi.on("session_before_switch", () => active ? { cancel: true } : undefined);
  pi.on("session_before_fork", () => active ? { cancel: true } : undefined);
  pi.on("session_shutdown", async () => {
    const current = active;
    current?.controller.abort();
    await current?.task;
  });
}
