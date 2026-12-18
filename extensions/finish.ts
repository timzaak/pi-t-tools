import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { Type } from "typebox";
import type { ProjectConfig } from "./project-config.ts";
import { hasSkill, message, skillPrompt, toPosix } from "./t-tools-source.ts";
import { anyRunActive, registerRunGuards, registerRunProbe } from "./workflow-busy.ts";
import { formatSelection, readModelConfig, selectModel, validateModelConfig, type ModelConfig, type Selection } from "./workflow-models.ts";
import { checkQualityGate, pushVerifiedChanges, reviewScopeDirty, worktreeFingerprint } from "./workflow-delivery.ts";
import {
  modelConfigKeys, qualityConfigFilter, qualityPromptTail, qualitySkills, qualityStageGuide, qualityStages,
  registerAskTool, registerReviewAgentsTool, resolveStageRuntime, simplifyReportPrompt,
  type Question, type QualityStage,
} from "./workflow-quality.ts";
import { capText, formatWorkflowHeader, WorkflowProgress } from "./workflow-progress.ts";
import { runStageSession, type StageSession } from "./workflow-session.ts";
import { addStageUsage, appendChildUsage, formatUsageSummary, toStageUsage, type ChildSessionStats, type StageUsage } from "./workflow-usage.ts";

type FinishUsage = Partial<Record<QualityStage, StageUsage>>;
type FinishSummary = { reports: string[]; usage: FinishUsage; pushedCommit?: string };

type FinishActive = {
  controller: AbortController;
  task: Promise<void>;
  stage: QualityStage;
  model?: string;
  status: "running" | "waiting" | "paused" | "finished";
  // Mid-run guidance lives only in this closure: /finish keeps no run state to resume.
  notes: string[];
  progress: WorkflowProgress;
  session?: StageSession;
  invalidateGate?: () => void;
};

// Command-scoped on purpose: an interrupted chain has nothing to resume, so the next /finish reruns the whole chain.
let active: FinishActive | undefined;

// A status key of its own: a paused /workflow keeps its status line while a chain runs and clears this one.
const finishStatusKey = "t-tools-finish";

function finishPrompt(
  stage: QualityStage, source: string, projectConfig: ProjectConfig | undefined,
  simplifyReport: string | undefined, notes: readonly string[],
): string {
  const readme = toPosix(join(source, "README.md"));
  return [
    skillPrompt(source, qualitySkills[stage], stage === "review" ? "--fix" : "", projectConfig, qualityConfigFilter),
    `Finish chain stage ${stage}. There is no task id or goal: run this stage skill directly on the current worktree changes.`,
    `Read the t-tools workflow in ${JSON.stringify(readme)}. This session is fresh. Work only on this stage.`,
    qualityStageGuide(stage),
    ...simplifyReportPrompt(stage === "review" ? simplifyReport : undefined),
    ...(notes.length ? [`User guidance queued mid-run; apply it to this stage: ${JSON.stringify(notes)}.`] : []),
    ...qualityPromptTail(stage),
  ].join("\n\n");
}

export function registerFinish(pi: ExtensionAPI) {
  // Shared probe/guard registry: /workflow refuses to start alongside a chain without either module importing the other.
  registerRunProbe(() => active !== undefined);
  registerRunGuards(pi, () => active);

  function showStatus(ctx: ExtensionContext) {
    ctx.ui.setStatus(finishStatusKey, active
      ? formatWorkflowHeader("Finish", active.stage, active.status, active.model)
      : undefined);
  }

  async function runFinish(
    ctx: ExtensionContext, signal: AbortSignal, source: string, config: ModelConfig,
    projectConfig: ProjectConfig | undefined, progress: WorkflowProgress,
  ): Promise<FinishSummary> {
    const usage: FinishUsage = {};
    const recordUsage = (stage: QualityStage, selection: Selection, note: string, stats: ChildSessionStats) => {
      usage[stage] = addStageUsage(usage[stage], toStageUsage(stats, formatSelection(selection) || undefined));
      appendChildUsage(pi, selection, note, stats);
    };
    const reports: string[] = [];
    let simplifyReport: string | undefined;
    let pushedCommit: string | undefined;

    for (const stage of qualityStages) {
      signal.throwIfAborted();
      const skill = qualitySkills[stage];
      if (!await hasSkill(source, skill)) throw new Error(`Missing t-tools skill: ${skill}.`);
      const qualitySince = stage === "push" ? undefined : Date.now();
      const selection = selectModel(ctx, config, stage) ?? { model: ctx.model, thinkingLevel: ctx.thinkingLevel };
      if (active) {
        active.stage = stage;
        active.model = formatSelection(selection) || undefined;
        active.status = "running";
        active.session = undefined;
        active.invalidateGate = undefined;
      }
      showStatus(ctx);
      progress.startStage(stage, active?.model);

      let passed = false;
      let failure: string | undefined;
      let pushedFingerprint: string | undefined;
      let reviewReport: { report?: string; noChanges?: boolean } = {};
      let blocked: string | undefined;
      let pendingQuestion: Question | undefined;
      const project = { cwd: ctx.cwd, source };

      const check = async (): Promise<void> => {
        await checkQualityGate(pi, project, stage, reviewReport, { qualitySince, pushedFingerprint }, signal);
      };

      // A steered mid-run note invalidates the settled gate so the stage must re-checkpoint before finishing.
      const trackStageSession = (session: StageSession | undefined) => {
        if (!active) return;
        active.session = session;
        active.invalidateGate = session ? () => { passed = false; } : undefined;
      };

      // Notes queued while no stage turn is live are consumed by the prompt of the next stage that
      // starts, so they survive this stage's completion instead of being dropped with it.
      const notes = active?.notes ?? [];
      if (active && notes.length) active.notes = [];
      await runStageSession(pi, ctx, (child) => {
        registerAskTool(child, ctx, {
          stage, progress, signal,
          // No resume: an unanswered question stops the whole chain instead of staying open for /finish.
          onWaiting: (pending) => {
            if (active) active.status = "waiting";
            pendingQuestion = pending;
            showStatus(ctx);
          },
          onAnswered: () => {
            pendingQuestion = undefined;
            if (active) active.status = "running";
            showStatus(ctx);
          },
        });

        if (stage === "simplify" || stage === "review") registerReviewAgentsTool(child, ctx, {
          stage, source, projectConfig, config, selection, signal, progress, recordUsage,
        });

        if (stage === "push") {
          const pushSession = randomUUID();
          child.registerTool({
            name: "workflow_push", label: "Run t-push for this workflow",
            description: "Run t-tools CI, commit, and confirm the configured remote for the current source snapshot.",
            exposure: "codemode", executionMode: "sequential",
            parameters: Type.Object({ message: Type.String({ minLength: 1 }) }),
            async execute(_id, input, toolSignal) {
              const operationSignal = toolSignal ?? signal;
              // Deliberately no delivery-phase check: /finish has no workflow phases behind it.
              const fingerprint = await worktreeFingerprint(pi, project, operationSignal);
              try {
                const commit = await pushVerifiedChanges(pi, project, pushSession, input.message, fingerprint, operationSignal);
                pushedCommit = commit;
                pushedFingerprint = fingerprint;
                return { content: [{ type: "text", text: `t-push confirmed remote commit ${commit}.` }], details: { commit } };
              } catch (error) {
                failure = message(error);
                throw error;
              }
            },
          });
        }

        child.registerTool({
          name: "workflow_checkpoint", label: "Check the current finish stage",
          description: "Request progress after checking the stage, or record a blocker.",
          exposure: "codemode", executionMode: "sequential",
          parameters: Type.Object({
            outcome: Type.Union([Type.Literal("completed"), Type.Literal("blocked")]),
            reason: Type.Optional(Type.String({ minLength: 1 })),
            report: Type.Optional(Type.String({ minLength: 1 })),
            noChanges: Type.Optional(Type.Boolean()),
          }),
          async execute(_id, { outcome, reason, report, noChanges }) {
            if (outcome === "blocked") {
              passed = false;
              blocked = reason?.trim() || "The active t-tools skill reported a blocker.";
            } else {
              // A repeated completed checkpoint is idempotent; it must not un-pass a settled gate.
              if (passed) {
                return { content: [{ type: "text", text: "Gate passed. Finish this turn." }], details: { advancing: true } };
              }
              reviewReport = { report, noChanges };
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
              content: [{ type: "text", text: passed ? "Gate passed. Finish this turn." : "Finish paused." }],
              details: { advancing: passed },
            };
          },
        });
      }, finishPrompt(stage, source, projectConfig, simplifyReport, notes), selection, signal,
        progress.onStageEvent, trackStageSession, (stats) => recordUsage(stage, selection, stage, stats));

      if (pendingQuestion) throw new Error("The stage question went unanswered.");
      if (blocked) throw new Error(blocked);
      if (!passed) throw new Error(failure || "The stage has not passed its gate.");
      // Re-run the gate after the session so a write landing after a passed checkpoint cannot
      // escape it (mirrors /workflow's check after each stage session).
      await check();
      if (stage === "simplify") {
        // The review stage reads this report; a NO_CHANGES result leaves it undefined and review runs without it.
        simplifyReport = reviewReport.report;
      }
      // Only the report stages contribute chain reports; the push gate ignores the checkpoint's report field.
      if ((stage === "simplify" || stage === "review") && reviewReport.report) reports.push(reviewReport.report);
    }
    return { reports, usage, pushedCommit };
  }

  pi.registerCommand("finish", {
    description: "Run the t-simplify, t-review --fix, t-push close-out chain on the current changes",
    async handler(_args, ctx) {
      if (anyRunActive() || !ctx.isIdle()) {
        ctx.ui.notify("Wait for the current Pi turn or workflow before starting another.", "warning");
        return;
      }
      const controller = new AbortController();
      // Esc cancels from the start: until this command owns the active chain there is nothing else to abort.
      const unsubscribe = ctx.ui.onTerminalInput((data) => {
        if (data !== "\x1b") return;
        if (active?.controller === controller ? active.status === "running" : active === undefined) {
          controller.abort();
          return { consume: true };
        }
      });
      const precheck = async () => {
        const { source, models, projectConfig } = await resolveStageRuntime(pi, ctx);
        const config = readModelConfig(models);
        // The models file is machine-local and shared with /workflow, so keys the workflow accepts
        // (its stages, the project's phases, its roles) must not fail this chain either.
        const keys = modelConfigKeys({ supported: projectConfig?.supportedPhases ?? [] });
        validateModelConfig(ctx, config, keys.stages, keys.roles);
        for (const skill of Object.values(qualitySkills)) {
          if (!await hasSkill(source, skill)) throw new Error(`Missing t-tools skill: ${skill}.`);
        }
        if (!await reviewScopeDirty(pi, ctx.cwd, controller.signal)) {
          throw new Error("No changes to finish: the review scope (excluding .ai/) is clean.");
        }
        // Re-checked after the precheck's async steps so a command dispatched while this one was
        // still resolving cannot also start (mirrors /workflow's second guard).
        if (anyRunActive() || !ctx.isIdle()) {
          throw new Error("Wait for the current Pi turn or workflow before starting another.");
        }
        return { source, config, projectConfig };
      };
      let resolved: Awaited<ReturnType<typeof precheck>>;
      try {
        resolved = await precheck();
      } catch (error) {
        unsubscribe();
        ctx.ui.notify(`Finish: ${message(error)}`, "error");
        return;
      }
      if (controller.signal.aborted) {
        unsubscribe();
        ctx.ui.notify("Finish: interrupted before the chain started.", "info");
        return;
      }
      const { source, config, projectConfig } = resolved;
      const progress = new WorkflowProgress(ctx, "Finish");
      ctx.ui.notify("Finish started: t-simplify → t-review --fix → t-push.", "info");
      const task = Promise.resolve().then(() =>
        runFinish(ctx, controller.signal, source, config, projectConfig, progress),
      ).then((summary) => {
        if (active) active.status = "finished";
        const push = summary.pushedCommit ? ` and pushed ${summary.pushedCommit}` : "";
        ctx.ui.notify(`Finish passed the quality chain${push}. ${summary.reports.join(", ")}${formatUsageSummary(summary.usage)}`, "info");
      }, (error) => {
        const stage = active?.stage ?? "simplify";
        const reason = controller.signal.aborted ? "The chain was interrupted." : message(error);
        if (active) active.status = "paused";
        ctx.ui.notify(`Finish stopped at ${stage}: ${reason} Re-run /finish to restart the chain.`, "warning");
      }).finally(() => {
        if (active?.controller === controller) active = undefined;
        progress.dispose();
        unsubscribe();
        showStatus(ctx);
      });
      active = { controller, task, stage: "simplify", status: "running", notes: [], progress };
    },
  });

  pi.on("input", async (event, ctx) => {
    // Extension-sourced messages (for example a /t-tool skill prompt) are not user guidance.
    if (!active || event.source === "extension") return;
    const text = event.text.trim();
    if (!text) return { action: "handled" };
    // Cap the steered payload so a pasted dump cannot crowd out the stage context.
    const note = capText(text, 2000);
    active.progress.userNote(note);
    const suffix = note !== text ? " (truncated to 2000 characters)" : "";
    const session = active.session;
    if (session?.isStreaming) {
      active.invalidateGate?.();
      await session.steer([
        `User guidance pushed mid-run (authoritative): ${JSON.stringify(note)}`,
        "Incorporate it into the current stage work now; redo any already checkpointed work it invalidates. Afterwards call tools.workflow_checkpoint again before finishing the turn.",
      ].join("\n\n"));
      ctx.ui.notify(`Guidance pushed to stage ${active.stage}.${suffix}`, "info");
    } else {
      // No live turn to steer into: queue the note for the next stage prompt instead of dropping it.
      active.notes.push(note);
      ctx.ui.notify(`Guidance queued for stage ${active.stage}.${suffix}`, "info");
    }
    return { action: "handled" };
  });
}
