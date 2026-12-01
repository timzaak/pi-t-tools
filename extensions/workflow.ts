import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { join } from "node:path";
import { Type } from "typebox";
import { hasSkill, isFile, resolveSource, skillPrompt, toPosix } from "./t-tools-source.ts";
import { draftModule, reviewPhase, type ReviewReceipt } from "./workflow-agent.ts";
import { designDocuments, nextStage, type Phase, type Stage } from "./workflow-gates.ts";

type Question = { question: string; options?: string[] };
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
  lastAnswer?: { question: string; answer: string };
  reason?: string;
};

const entryType = "t-tools-workflow-v1";
const statusKey = "t-tools-workflow";
const skills: Record<Stage, string> = {
  decision: "t-decision", research: "t-tech-research", prd: "t-prd", design: "t-design",
  implementation: "t-super-run", "web-demo": "t-super-run",
};
const phaseGuide = {
  decision: "Read the Decision Brief and decision log. Research First routes to technical research, and Proceed routes to PRD.",
  research: "Save the technical research report and resolve any blocking decisions before returning to the Decision Brief.",
  prd: "Create or update the draft, close decisions, and run the skill's required validation.",
  design: "Determine the applicable delivery phases with the task-phase-execution protocol. Use workflow_agent with kind design for independent module design where the skill requires it.",
  implementation: "Use workflow_agent with kind accept for independent acceptance. Include the real command, exit status, raw evidence and source/test version evidence from the run. If a phase was already completed, independently re-review its current evidence and append the new report to the accept task evidence.",
  "web-demo": "Use workflow_agent with kind accept to independently review the Web Demo, including all upstream verification scenarios.",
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

export function registerWorkflow(pi: ExtensionAPI) {
  let active: Run | undefined;
  let busy = false;
  let advancing = false;
  let failure: string | undefined;

  function save(run: Run, updates: Partial<Run>) {
    const snapshot = { ...run, ...updates };
    pi.appendEntry(entryType, snapshot);
    Object.assign(run, snapshot);
  }

  function show(run: Run, ctx: ExtensionContext) {
    ctx.ui.setStatus(statusKey, run.status === "finished" ? undefined : `Workflow ${run.id} · ${run.stage} · ${run.status}`);
  }

  function pause(run: Run, ctx: ExtensionContext, reason: string) {
    save(run, { status: "paused", reason });
    show(run, ctx);
    ctx.ui.notify(`Workflow ${run.id} paused at ${run.stage}: ${reason} Resume with /workflow ${run.id}.`, "warning");
  }

  async function startStage(run: Run, ctx: ExtensionContext) {
    const skill = skills[run.stage];
    if (!await hasSkill(run.source, skill)) throw new Error(`Missing t-tools skill: ${skill}.`);
    const args = skill === "t-super-run" ? `${run.id} --phase ${run.stage}` : run.id;
    const readme = toPosix(join(run.source, "README.md"));
    save(run, { status: "running", reason: undefined });
    advancing = false;
    failure = undefined;
    show(run, ctx);
    pi.sendUserMessage([
      skillPrompt(run.source, skill, args),
      `Workflow ${run.id}, stage ${run.stage}. User goal: ${JSON.stringify(run.goal)}.`,
      `Consult the t-tools workflow in ${JSON.stringify(readme)} and follow the active skill and its protocols. Work only on this explicitly requested stage.`,
      phaseGuide[run.stage],
      ...(run.lastAnswer ? [`Latest user decision to reconcile against the decision log: ${JSON.stringify(run.lastAnswer)}.`] : []),
      "Use Codemode tools.workflow_ask({ question, options }) for required user decisions. Put the decision context and tradeoffs in the question. An unanswered question blocks its dependent work.",
      "To delegate, call tools.workflow_agent({ kind, handoff, module }). Use kind accept with the phase plan, design paths, verification responsibilities, and raw evidence. Use kind design with the module ID, design requirements, source contracts and intended output.",
      'After carrying out this skill, call tools.workflow_checkpoint({ outcome: "completed" }) and finish the turn. For a genuine blocker call tools.workflow_checkpoint({ outcome: "blocked", reason }). The extension advances only after checking the results.',
      "This workflow ends at local implementation, tests and independent acceptance. Leave publishing, commit and push to separate user commands.",
    ].join("\n\n"), { deliverAs: "followUp" });
  }

  async function operate<T>(ctx: ExtensionContext, fn: (run: Run) => Promise<T>): Promise<T> {
    const run = active;
    if (!run || run.cwd !== ctx.cwd || run.status !== "running") throw new Error("Start or resume /workflow first.");
    if (busy) throw new Error("Another workflow operation is active.");
    busy = true;
    try { return await fn(run); }
    finally { busy = false; }
  }

  pi.registerCommand("workflow", {
    description: "Run or resume the t-tools development workflow",
    async handler(args, ctx) {
      const [id = ""] = args.trim().split(/\s+/, 1);
      const goal = args.trim().slice(id.length).trim();
      if (!/^[\p{L}\p{N}][\p{L}\p{N}_-]{0,79}$/u.test(id) || /^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/i.test(id)) {
        ctx.ui.notify("Usage: /workflow <task-id> <goal>; resume with /workflow <task-id>.", "info");
        return;
      }
      if (busy || !ctx.isIdle()) {
        ctx.ui.notify("Wait for the current Pi turn or interrupt it before resuming a workflow.", "warning");
        return;
      }
      if (active?.status === "running") {
        ctx.ui.notify(`Workflow ${active.id} is already running stage ${active.stage}; wait for it to finish or interrupt it first.`, "warning");
        return;
      }
      busy = true;
      try {
        const branch = [...ctx.sessionManager.getBranch()].reverse();
        const entry = branch.find((item) => item.type === "custom" && item.customType === entryType &&
          typeof item.data === "object" && item.data !== null && "id" in item.data && item.data.id === id);
        const saved = entry?.type === "custom" ? entry.data as Run : undefined;
        if ((saved && goal && goal !== saved.goal) || (!saved && !goal)) {
          throw new Error(saved ? `Resume the saved task with /workflow ${id}.` : "Provide a goal for a new workflow.");
        }
        if (!ctx.model) throw new Error("Select a configured Pi model.");
        const source = await resolveSource(ctx.cwd);
        if (!await isFile(join(source, "README.md"))) throw new Error("The t-tools source README.md is missing.");
        if (saved && (saved.cwd !== ctx.cwd || saved.source !== source || !Object.hasOwn(skills, saved.stage))) {
          throw new Error("The saved workflow refers to a different project, source or stage.");
        }
        if (saved?.status === "finished") {
          ctx.ui.notify(`Workflow ${id} previously passed local acceptance.`, "info");
          return;
        }
        if (!pi.getAllTools().some((tool) => tool.name === "codemode")) throw new Error("Enable Pi Codemode.");
        const activeTools = pi.getActiveTools();
        if (!activeTools.includes("codemode")) pi.setActiveTools([...activeTools, "codemode"]);
        const run: Run = saved ? { ...saved } : {
          id, goal, cwd: ctx.cwd, source, stage: "decision", status: "paused", researched: false, reviews: {},
        };
        active = run;
        if (run.stage === "implementation" || run.stage === "web-demo") {
          try {
            await designDocuments(pi, run);
          } catch (error) {
            pause(run, ctx, `${message(error)}. Repair the design with /t-tool t-design ${id} first.`);
            return;
          }
        }
        if (run.pending) {
          const pending = run.pending;
          const answer = await ask(ctx, pending);
          if (!answer) {
            show(run, ctx);
            ctx.ui.notify(`Unanswered: ${pending.question} Resume with /workflow ${id}.`, "warning");
            return;
          }
          save(run, { pending: undefined, lastAnswer: { question: pending.question, answer } });
        }
        await startStage(run, ctx);
      } catch (error) {
        if (active?.id === id && active.status === "running") pause(active, ctx, message(error));
        else ctx.ui.notify(`Workflow: ${message(error)}`, "error");
      } finally {
        busy = false;
      }
    },
  });

  pi.registerTool({
    name: "workflow_ask", label: "Ask for a workflow decision",
    description: "Ask one real person for a decision in the active t-tools workflow.",
    exposure: "codemode", executionMode: "sequential",
    parameters: Type.Object({
      question: Type.String({ minLength: 1 }),
      options: Type.Optional(Type.Array(Type.String({ minLength: 1 }), { minItems: 2, maxItems: 3 })),
    }),
    execute(_id, pending, signal, _update, ctx) {
      return operate(ctx, async (run) => {
        save(run, { status: "waiting", pending, reason: undefined });
        show(run, ctx);
        const answer = await ask(ctx, pending, signal);
        if (!answer || signal?.aborted) {
          ctx.ui.notify(`Unanswered: ${pending.question} Resume with /workflow ${run.id}.`, "warning");
          ctx.abort();
          return { content: [{ type: "text", text: "Waiting for the user." }], details: { status: "unanswered" } };
        }
        save(run, { status: "running", pending: undefined, lastAnswer: { question: pending.question, answer } });
        show(run, ctx);
        return { content: [{ type: "text", text: answer }], details: { status: "answered", answer } };
      });
    },
  });

  pi.registerTool({
    name: "workflow_agent", label: "Run an independent workflow role",
    description: "Delegate the active skill's module design or independent acceptance to a fresh read-only Pi session.",
    exposure: "codemode", executionMode: "sequential",
    parameters: Type.Object({
      kind: Type.Union([Type.Literal("design"), Type.Literal("accept")]),
      handoff: Type.String({ minLength: 1 }),
      module: Type.Optional(Type.String({ pattern: "^[a-z][a-z0-9]*(-[a-z0-9]+)*$" })),
    }),
    execute(_id, { kind, handoff, module }, signal, _update, ctx) {
      return operate(ctx, async (run) => {
        if (kind === "design") {
          if (run.stage !== "design" || !module) throw new Error("Provide a module ID during the design stage.");
          const result = await draftModule(ctx, run.source, run.id, module, handoff, signal);
          return { content: [{ type: "text", text: JSON.stringify(result) }], details: result };
        }
        const phase = run.stage;
        if (phase !== "implementation" && phase !== "web-demo") throw new Error("Acceptance runs in a delivery phase.");
        const prior = phase === "web-demo" ? run.reviews.implementation : undefined;
        const { receipt, output } = await reviewPhase(ctx, run.source, run.id, phase, handoff, prior, signal);
        save(run, { reviews: { ...run.reviews, [phase]: receipt } });
        return { content: [{ type: "text", text: JSON.stringify(output) }], details: output };
      });
    },
  });

  pi.registerTool({
    name: "workflow_checkpoint", label: "Check the current workflow stage",
    description: "Request progress after checking a completed stage, or record a genuine blocker.",
    exposure: "codemode", executionMode: "sequential",
    parameters: Type.Object({
      outcome: Type.Union([Type.Literal("completed"), Type.Literal("blocked")]),
      reason: Type.Optional(Type.String({ minLength: 1 })),
    }),
    execute(_id, { outcome, reason }, signal, _update, ctx) {
      return operate(ctx, async (run) => {
        advancing = false;
        if (outcome === "blocked") {
          pause(run, ctx, reason?.trim() || "The active t-tools skill reported a blocker.");
        } else {
          try {
            await nextStage(pi, run, signal);
            signal?.throwIfAborted();
            advancing = true;
            failure = undefined;
          } catch (error) {
            failure = message(error);
            throw error;
          }
        }
        return {
          content: [{ type: "text", text: advancing ? "Gate passed. Finish this turn." : "Workflow paused." }],
          details: { advancing },
        };
      });
    },
  });

  pi.on("agent_before_settle", (event) => { if (event.outcome !== "completed") advancing = false; });
  pi.on("agent_settled", async (event, ctx) => {
    const run = active;
    if (run?.status !== "running") return;
    if (event.aborted || !advancing) {
      pause(run, ctx, event.aborted ? "The turn was interrupted." : failure || "The stage has not passed its gate.");
      return;
    }
    advancing = false;
    try {
      const next = await nextStage(pi, run);
      if (active !== run) return;
      if (next) {
        save(run, { stage: next, researched: run.researched || run.stage === "research" });
        await startStage(run, ctx);
      } else {
        save(run, { status: "finished", reason: undefined });
        show(run, ctx);
        const reports = Object.values(run.reviews).flatMap((receipt) => receipt ? [receipt.path] : []);
        ctx.ui.notify(`Workflow ${run.id} passed local acceptance. ${reports.join(", ")}`, "info");
      }
    } catch (error) {
      pause(run, ctx, message(error));
    }
  });
  pi.on("session_tree", (_event, ctx) => {
    active = undefined;
    advancing = false;
    ctx.ui.setStatus(statusKey, undefined);
  });
  pi.on("session_shutdown", () => {
    active = undefined;
    advancing = false;
  });
}
