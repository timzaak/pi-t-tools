import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { Type } from "typebox";
import { hasSkill, isFile, resolveSource, skillPrompt, toPosix } from "./t-tools-source.ts";
import { draftModule, qualityRole, reviewChanges, reviewPhase, type ReviewReceipt } from "./workflow-agent.ts";
import { checkNoQualityChanges, checkQualityReport, pushRecoveryFingerprint, pushVerifiedChanges, worktreeFingerprint } from "./workflow-delivery.ts";
import { designDocuments, nextStage, type Phase, type Stage as DevelopmentStage } from "./workflow-gates.ts";
import { runStageSession } from "./workflow-session.ts";

type Stage = DevelopmentStage | "simplify" | "review" | "revalidate" | "push";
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
  reviews: Partial<Record<Phase, ReviewReceipt>>;
  pending?: Question;
  lastAnswer?: Answer;
  answers?: Answer[];
  reason?: string;
  qualitySince?: number;
  validatedFingerprint?: string;
  pushSession?: string;
  pushedCommit?: string;
};

const entryType = "t-tools-workflow-v1";
const statusKey = "t-tools-workflow";
const skills: Record<Stage, string> = {
  decision: "t-decision", research: "t-tech-research", prd: "t-prd", design: "t-design",
  implementation: "t-super-run", "web-demo": "t-super-run", revalidate: "t-super-run",
  simplify: "t-simplify", review: "t-review", push: "t-push",
};
const phaseGuide: Record<Stage, string> = {
  decision: "Read the existing Decision Brief, decision log and research report if present. Research First routes to technical research, and Proceed routes to PRD.",
  research: "Save the technical research report and resolve any blocking decisions before returning to the Decision Brief.",
  prd: "Create or update the draft, close decisions, and run the skill's required validation.",
  design: "Determine the applicable delivery phases with the task-phase-execution protocol. Use workflow_agent with kind design where independent module design is required.",
  implementation: "Run the applicable tests and use workflow_agent with kind accept for independent acceptance. Include the real command, exit status, raw evidence and source/test version evidence. If the phase was already completed, independently re-review its current evidence and append the new report to the accept task evidence.",
  "web-demo": "Use workflow_agent with kind accept to independently review the Web Demo, including all upstream verification scenarios.",
  simplify: "Dispatch all four cleanup angles in one workflow_review_agents call and follow the cleanup contract. Pass the resulting report path as report to workflow_checkpoint. Pass noChanges: true only for the skill's NO_CHANGES result.",
  review: "Dispatch each required finder wave together through workflow_review_agents and dispatch independent verifier batches using the same tool. Follow the review contract. Complete --fix and resolve any pending verification or fixes before checkpointing with the report path. Pass noChanges: true only for the skill's NO_CHANGES result.",
  revalidate: "The accepted code changed after implementation. Check the saved implementation plan and prior evidence, rerun checks whose evidence is stale against the current snapshot, then use workflow_agent with kind accept for a new independent implementation review. Record the new evidence and report in the implementation phase. Preserve the intended reviewed changes.",
  push: "Perform t-push preparation, including comment audit and summarizing the actual diff. Instead of generating a CI session or calling push.py directly, call workflow_push with the commit message. The extension runs the selected t-tools script with the saved CI session. If the tool reports changed inputs, stop so they can be revalidated. If a check fails, diagnose it and use the same tool after a fix. Checkpoint only after the tool confirms the push.",
};

export function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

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

function stagePrompt(run: Run) {
  const skill = skills[run.stage];
  const args = skill === "t-super-run" ? `${run.id} --phase ${run.stage === "revalidate" ? "implementation" : run.stage}`
    : run.stage === "review" ? "--fix" : run.stage === "simplify" || run.stage === "push" ? "" : run.id;
  const readme = toPosix(join(run.source, "README.md"));
  const answers = run.answers ?? (run.lastAnswer ? [run.lastAnswer] : []);
  return [
    skillPrompt(run.source, skill, args),
    `Workflow ${run.id}, stage ${run.stage}. User goal: ${JSON.stringify(run.goal)}.`,
    `Read the t-tools workflow in ${JSON.stringify(readme)} and the project's on-disk .ai artifacts for this task. This session is fresh. Work only on this stage and recover any existing work from disk.`,
    phaseGuide[run.stage],
    ...(answers.length ? [`Latest user decision and other answers for this stage to reconcile with the decision log: ${JSON.stringify(answers)}.`] : []),
    ...(run.stage === "review" || run.stage === "simplify" ? [
      "workflow_review_agents replaces Agent. For each task give the role, the full angle instructions and a handoff with the exact reviewed paths and readable full diff or excerpts as required. Workers cannot run a shell. Save large diff or versioned file inputs under .ai/ when they cannot read them directly.",
    ] : []),
    "Use Codemode tools.workflow_ask({ question, options }) for required user decisions. An unanswered question blocks dependent work.",
    'After carrying out this skill, call tools.workflow_checkpoint({ outcome: "completed" }) and finish the turn. For a genuine blocker call tools.workflow_checkpoint({ outcome: "blocked", reason }).',
    run.stage === "push" ? "Use workflow_push for all commit and push operations. Leave formal document publishing to its explicit entry point."
      : "Leave commits, pushes and formal document publishing to their designated workflow steps or entry points.",
  ].join("\n\n");
}

export function registerWorkflow(pi: ExtensionAPI) {
  let active: { run: Run; controller: AbortController; task: Promise<void> } | undefined;
  let anchor: { prompt: string; done: () => void } | undefined;

  function save(run: Run, updates: Partial<Run>) {
    const snapshot = { ...run, ...updates };
    pi.appendEntry(entryType, snapshot);
    Object.assign(run, snapshot);
  }

  function show(run: Run, ctx: ExtensionContext) {
    ctx.ui.setStatus(statusKey, run.status === "finished" ? undefined : `Workflow ${run.id} · ${run.stage} · ${run.status}`);
  }

  function answered(run: Run, pending: Question, answer: string) {
    const decision = { question: pending.question, answer };
    const earlier = run.answers ?? (run.lastAnswer ? [run.lastAnswer] : []);
    save(run, { status: "running", pending: undefined, lastAnswer: decision, answers: [...earlier, decision] });
  }

  async function runWorkflow(run: Run, ctx: ExtensionContext, signal: AbortSignal) {
    if (run.pending) {
      const pending = run.pending;
      const answer = await ask(ctx, pending, signal);
      if (!answer || signal.aborted) return;
      answered(run, pending, answer);
    }
    while (true) {
      signal.throwIfAborted();
      const stage = run.stage;
      const skill = skills[stage];
      if (!await hasSkill(run.source, skill)) throw new Error(`Missing t-tools skill: ${skill}.`);
      if (stage === "implementation" || stage === "revalidate" || stage === "web-demo") {
        try {
          await designDocuments(pi, run, signal);
        } catch (error) {
          throw new Error(`${message(error)}. Repair the design with /t-tool t-design ${run.id} first.`);
        }
      }
      const qualitySince = run.qualitySince ?? Date.now();
      save(run, {
        status: "running", reason: undefined,
        ...(stage === "simplify" || stage === "review" ? { qualitySince } : {}),
        ...(stage === "push" && !run.pushSession ? { pushSession: randomUUID() } : {}),
      });
      show(run, ctx);

      const phase = stage === "revalidate" ? "implementation" : stage;
      let passed = false;
      let failure: string | undefined;
      let revalidate = false;
      let pushed = false;
      let reviewReport: { report?: string; noChanges?: boolean } = {};
      const check = async () => {
        if (stage === "simplify" || stage === "review") {
          if (reviewReport.report) await checkQualityReport(run, stage, reviewReport.report, qualitySince, signal);
          else if (reviewReport.noChanges) await checkNoQualityChanges(pi, run, signal);
          else throw new Error("Provide the quality report or a NO_CHANGES result.");
          return;
        }
        if (stage === "push") {
          if (!pushed) throw new Error("t-push has not confirmed a remote commit in this attempt.");
          if (await worktreeFingerprint(pi, run, signal) !== run.validatedFingerprint) {
            throw new Error("The working tree changed after the push completed.");
          }
          return nextStage(pi, { ...run, stage: "implementation" }, signal);
        }
        return nextStage(pi, { ...run, stage: phase as DevelopmentStage }, signal);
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
            const answer = await ask(ctx, pending, toolSignal ?? signal);
            if (!answer || signal.aborted || toolSignal?.aborted) {
              childCtx.abort();
              return { content: [{ type: "text", text: "Waiting for the user." }], details: { status: "unanswered" } };
            }
            answered(run, pending, answer);
            show(run, ctx);
            return { content: [{ type: "text", text: answer }], details: { status: "answered", answer } };
          },
        });

        if (stage === "design" || phase === "implementation" || phase === "web-demo") child.registerTool({
          name: "workflow_agent", label: "Run an independent workflow role",
          description: "Delegate module design or independent acceptance to a fresh read-only Pi session.",
          exposure: "codemode", executionMode: "sequential",
          parameters: Type.Object({
            kind: Type.Union([Type.Literal("design"), Type.Literal("accept")]),
            handoff: Type.String({ minLength: 1 }),
            module: Type.Optional(Type.String({ pattern: "^[a-z][a-z0-9]*(-[a-z0-9]+)*$" })),
          }),
          async execute(_id, { kind, handoff, module }, toolSignal) {
            if (kind === "design") {
              if (stage !== "design" || !module) throw new Error("Provide a module ID during design.");
              const result = await draftModule(ctx, run.source, run.id, module, handoff, toolSignal ?? signal);
              return { content: [{ type: "text", text: JSON.stringify(result) }], details: null };
            }
            if (phase !== "implementation" && phase !== "web-demo") throw new Error("Acceptance runs in a delivery phase.");
            const prior = phase === "web-demo" ? run.reviews.implementation : undefined;
            const before = phase === "implementation" ? await worktreeFingerprint(pi, run, toolSignal ?? signal) : undefined;
            const { receipt, output } = await reviewPhase(ctx, run.source, run.id, phase, handoff, prior, toolSignal ?? signal);
            if (before && await worktreeFingerprint(pi, run, toolSignal ?? signal) !== before) {
              throw new Error("The worktree changed during independent acceptance. Review the current evidence again.");
            }
            save(run, { reviews: { ...run.reviews, [phase]: receipt },
              ...(phase === "implementation" ? { validatedFingerprint: receipt ? before : undefined } : {}) });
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
            const results = await Promise.allSettled(tasks.map(({ role, handoff }) =>
              reviewChanges(ctx, run.source, role, handoff, toolSignal ?? signal)));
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
            await nextStage(pi, { ...run, stage: "implementation" }, operationSignal);
            const fingerprint = await worktreeFingerprint(pi, run, operationSignal);
            if (fingerprint !== run.validatedFingerprint) {
              revalidate = true;
              throw new Error("The push inputs changed after acceptance. Finish this turn for revalidation.");
            }
            try {
              const commit = await pushVerifiedChanges(pi, run, run.pushSession, input.message, fingerprint, operationSignal);
              save(run, { pushedCommit: commit });
              pushed = true;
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
            report: Type.Optional(Type.String({ minLength: 1 })),
            noChanges: Type.Optional(Type.Boolean()),
          }),
          async execute(_id, { outcome, reason, report, noChanges }) {
            passed = false;
            if (outcome === "blocked") {
              if (!revalidate) save(run, { status: "paused", reason: reason?.trim() || "The active t-tools skill reported a blocker." });
            } else {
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
              content: [{ type: "text", text: passed ? "Gate passed. Finish this turn." : "Workflow paused." }],
              details: { advancing: passed },
            };
          },
        });
      }, stagePrompt(run), signal);

      if (run.status !== "running") return;
      let next: Stage | undefined;
      if (revalidate) {
        next = "revalidate";
      } else {
        if (!passed) throw new Error(failure || "The stage has not passed its gate.");
        next = await check();
        if (stage === "implementation") next = "simplify";
        if (stage === "simplify") next = "review";
        if (stage === "review" || stage === "revalidate") {
          const fingerprint = await worktreeFingerprint(pi, run, signal);
          if (stage === "revalidate" && run.validatedFingerprint !== fingerprint) {
            throw new Error("The worktree changed again after independent acceptance.");
          }
          if (stage === "revalidate" && run.pushSession) {
            const prior = await pushRecoveryFingerprint(pi, run, run.pushSession, signal);
            if (prior && prior !== fingerprint) save(run, { pushSession: undefined, pushedCommit: undefined });
          }
          next = run.validatedFingerprint === fingerprint ? "push" : "revalidate";
        }
      }
      signal.throwIfAborted();
      if (!next) {
        save(run, { status: "finished", reason: undefined });
        return;
      }
      save(run, {
        stage: next, researched: run.researched || stage === "research", lastAnswer: undefined,
        answers: undefined, qualitySince: undefined,
      });
    }
  }

  pi.registerCommand("workflow", {
    description: "Run, pause, or resume the t-tools development workflow",
    async handler(args, ctx) {
      const [id = ""] = args.trim().split(/\s+/, 1);
      const goal = args.trim().slice(id.length).trim();
      if (!/^[\p{L}\p{N}][\p{L}\p{N}_-]{0,79}$/u.test(id) || /^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/i.test(id)) {
        ctx.ui.notify("Usage: /workflow <task-id> <goal>; resume with /workflow <task-id>.", "info");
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
        if ((saved && goal && goal !== saved.goal) || (!saved && !goal)) {
          throw new Error(saved ? `Resume the saved task with /workflow ${id}.` : "Provide a goal for a new workflow.");
        }
        if (!ctx.model) throw new Error("Select a configured Pi model.");
        if (!pi.getAllTools().some((tool) => tool.name === "codemode")) throw new Error("Enable Pi Codemode.");
        const source = await resolveSource(ctx.cwd);
        if (!await isFile(join(source, "README.md"))) throw new Error("The t-tools source README.md is missing.");
        if (saved && (saved.cwd !== ctx.cwd || saved.source !== source || !Object.hasOwn(skills, saved.stage))) {
          throw new Error("The saved workflow refers to a different project, source or stage.");
        }
        if (saved?.status === "finished") {
          ctx.ui.notify(`Workflow ${id} previously passed local acceptance.`, "info");
          return;
        }
        const run: Run = saved ? { ...saved } : {
          id, goal, cwd: ctx.cwd, source, stage: "decision", status: "paused", researched: false, reviews: {},
        };
        const sessionFile = ctx.sessionManager.getSessionFile();
        const needsAnchor = sessionFile && !await isFile(sessionFile);
        if (active || !ctx.isIdle()) throw new Error("Wait for the current Pi turn or workflow before starting another.");
        const unsubscribe = ctx.ui.onTerminalInput((data) => {
          if (data === "\x1b" && run.status === "running") {
            controller.abort();
            return { consume: true };
          }
        });
        const task = Promise.resolve().then(async () => {
          if (needsAnchor) {
            // Pi persists custom entries only after the parent session has a conversation message.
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
              anchor = { prompt, done: () => { cleanup(); resolve(); } };
              try {
                controller.signal.throwIfAborted();
                pi.sendUserMessage(prompt);
              } catch (error) {
                cleanup();
                reject(error);
              }
            });
          }
          await runWorkflow(run, ctx, controller.signal);
        }).catch((error: unknown) => {
          if (run.status !== "waiting") save(run, {
            status: "paused", reason: controller.signal.aborted ? "The stage was interrupted." : message(error),
          });
        }).finally(() => {
          if (active?.controller === controller) active = undefined;
          anchor = undefined;
          unsubscribe();
          show(run, ctx);
          if (run.status === "finished") {
            const reports = Object.values(run.reviews).flatMap((receipt) => receipt ? [receipt.path] : []);
            const push = run.pushedCommit ? ` and pushed ${run.pushedCommit}` : "";
            ctx.ui.notify(`Workflow ${run.id} passed local acceptance${push}. ${reports.join(", ")}`, "info");
          } else if (run.pending) {
            ctx.ui.notify(`Unanswered: ${run.pending.question} Resume with /workflow ${run.id}.`, "warning");
          } else if (run.status === "paused") {
            ctx.ui.notify(`Workflow ${run.id} paused at ${run.stage}: ${run.reason} Resume with /workflow ${run.id}.`, "warning");
          }
        });
        active = { run, controller, task };
        save(run, {});
      } catch (error) {
        ctx.ui.notify(`Workflow: ${message(error)}`, "error");
      }
    },
  });

  pi.on("message_end", (event, ctx) => {
    if (!anchor || event.message.role !== "user") return;
    const { content } = event.message;
    if (content === anchor.prompt || (Array.isArray(content) && content.some((part) => part.type === "text" && part.text === anchor?.prompt))) {
      ctx.abort();
    }
  });
  pi.on("agent_settled", () => { anchor?.done(); });
  pi.on("input", (event, ctx) => {
    if (!active || event.text === anchor?.prompt) return;
    ctx.ui.notify(`Pause the active workflow with /workflow ${active.run.id} --pause before starting a separate turn.`, "warning");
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
