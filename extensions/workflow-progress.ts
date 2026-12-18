import type { AgentSessionEvent, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { addStageUsage as mergeStageUsage, formatTokens, messageUsage, type StageUsage } from "./workflow-usage.ts";

/** Shared by the status line (setStatus) and this widget (setWidget) so both slots name the same workflow. */
export const workflowStatusKey = "t-tools-workflow";

/** The host TUI does not width-truncate widget lines, so every rendered line must cap itself. */
const maxWidgetLine = 100;
const maxSubagentRows = 3;

/** One identity-line format for the status line and the widget header; callers append their own suffixes. */
export function formatWorkflowHeader(title: string, stage: string, status: string, model?: string): string {
  return `${title} · ${stage} · ${status}${model ? ` · ${model}` : ""}`;
}

export type SubagentHandle = {
  onEvent: (event: AgentSessionEvent) => void;
  finish: () => void;
  fail: (error: string) => void;
};

type SubagentState = {
  label: string;
  model?: string;
  status: "running" | "done" | "failed";
  activity: string;
  startedAt: number;
  endedAt?: number;
};

function compactWhitespace(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

/** Raw length cap with surrogate-safe cutting; for callers that must not alter the text content. */
export function capText(text: string, max: number): string {
  if (text.length <= max) return text;
  let cut = text.slice(0, Math.max(0, max - 1));
  // Do not end on an orphaned high surrogate; astral characters would render as replacement chars.
  if (/[\uD800-\uDBFF]$/.test(cut)) cut = cut.slice(0, -1);
  return `${cut}…`;
}

function truncate(text: string, max: number): string {
  return capText(compactWhitespace(text), max);
}

function formatClock(ms: number): string {
  const totalSeconds = Math.max(0, Math.floor(ms / 1000));
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  return minutes === 0 ? `${seconds}s` : `${minutes}m${String(seconds).padStart(2, "0")}`;
}

function formatShortDuration(ms?: number): string {
  if (ms === undefined || !Number.isFinite(ms)) return "";
  if (ms < 1000) return `${Math.round(ms)}ms`;
  return `${(ms / 1000).toFixed(1)}s`;
}

/** One capped summary per tool event: realistic commands and paths stay intact, pasted dumps cannot flood the widget. */
export function summarizeToolCall(toolName: string, args: unknown): string {
  return truncate(summarizeToolCallParts(toolName, args), 240);
}

function summarizeToolCallParts(toolName: string, args: unknown): string {
  const input = typeof args === "object" && args !== null ? args as Record<string, unknown> : undefined;
  switch (toolName) {
    case "read":
    case "write":
    case "edit": {
      const path = typeof input?.path === "string" ? compactWhitespace(input.path) : undefined;
      return path ? `${toolName} ${path}` : toolName;
    }
    case "grep": {
      const pattern = typeof input?.pattern === "string" ? compactWhitespace(input.pattern) : undefined;
      const path = typeof input?.path === "string" ? compactWhitespace(input.path) : undefined;
      if (pattern && path) return `grep ${pattern} in ${path}`;
      return pattern ? `grep ${pattern}` : "grep";
    }
    case "find":
    case "ls": {
      const target = typeof input?.pattern === "string" ? compactWhitespace(input.pattern)
        : typeof input?.path === "string" ? compactWhitespace(input.path) : undefined;
      return target ? `${toolName} ${target}` : toolName;
    }
    case "bash": {
      const command = typeof input?.command === "string" ? compactWhitespace(input.command) : undefined;
      return command ? `bash ${command}` : "bash";
    }
    case "codemode": {
      const code = typeof input?.code === "string" ? input.code : "";
      const calls = [...code.matchAll(/\btools\.([a-zA-Z0-9_]+)\s*\(/g)].map((m) => m[1]);
      if (calls.length) {
        const unique = [...new Set(calls)];
        return `codemode → ${unique.join(", ")}`;
      }
      const firstLine = code.split(/\r?\n/).find((line) => line.trim() && !line.trim().startsWith("//"));
      return firstLine ? `codemode: ${compactWhitespace(firstLine)}` : "codemode";
    }
    case "workflow_agent": {
      const kind = typeof input?.kind === "string" ? input.kind : "agent";
      const target = typeof input?.module === "string" ? input.module : undefined;
      return target ? `workflow_agent (${kind}: ${target})` : `workflow_agent (${kind})`;
    }
    case "workflow_review_agents": {
      const tasks = Array.isArray(input?.tasks) ? input.tasks.length : 0;
      return tasks ? `workflow_review_agents (${tasks} workers)` : "workflow_review_agents";
    }
    case "workflow_checkpoint": {
      const outcome = typeof input?.outcome === "string" ? input.outcome : "";
      return outcome ? `workflow_checkpoint (${outcome})` : "workflow_checkpoint";
    }
    case "workflow_ask": {
      const question = typeof input?.question === "string" ? compactWhitespace(input.question) : "";
      return question ? `workflow_ask: ${question}` : "workflow_ask";
    }
    case "workflow_push":
      return "workflow_push";
    case "workflow_submit":
      return "workflow_submit";
    default:
      return compactWhitespace(toolName);
  }
}

export class WorkflowProgress {
  private readonly ctx: ExtensionContext;
  private readonly title: string;
  private stage = "";
  private model?: string;
  private status: "starting" | "running" | "waiting" = "starting";
  private stageStartedAt = Date.now();
  private turn = 0;
  private stageUsage?: StageUsage;
  private activity = "Starting...";
  private streamBuffer = "";
  private activeTools = new Map<string, string>();
  private recent: string[] = [];
  private subagents: SubagentState[] = [];
  private timer?: ReturnType<typeof setInterval>;
  private throttleTimer?: ReturnType<typeof setTimeout>;
  private dirty = false;
  private disposed = false;

  constructor(ctx: ExtensionContext, title: string) {
    this.ctx = ctx;
    this.title = title;
  }

  startAnchor(stage: string) {
    this.stage = stage;
    this.status = "starting";
    this.stageStartedAt = Date.now();
    this.stageUsage = undefined;
    this.activity = "Initializing Pi session...";
    this.ensureTimer();
    this.renderNow();
  }

  startStage(stage: string, model?: string) {
    this.stage = stage;
    this.model = model;
    this.status = "running";
    this.stageStartedAt = Date.now();
    this.turn = 0;
    this.stageUsage = undefined;
    this.activity = "Starting isolated stage session...";
    this.streamBuffer = "";
    this.activeTools.clear();
    this.recent = [];
    this.subagents = [];
    this.ensureTimer();
    this.renderNow();
  }

  setWaiting(question: string, stage?: string) {
    // A resumed pending question renders before any startStage; supply the stage so the header is not blank.
    if (stage !== undefined && stage !== this.stage) {
      this.stage = stage;
      this.stageStartedAt = Date.now();
    }
    this.status = "waiting";
    this.activity = `Waiting for answer: ${truncate(question, 64)}`;
    this.renderNow();
  }

  setResumed() {
    this.status = "running";
    this.activity = "Answer received, resuming stage...";
    this.renderNow();
  }

  /** Surface a mid-run user note in the widget without clobbering an open question. */
  userNote(text: string) {
    if (this.status !== "waiting") this.activity = `User guidance: ${truncate(text, 48)}`;
    this.pushRecent(`✎ guidance ${truncate(text, 28)}`);
    this.renderNow();
  }

  /** Fold a finished worker session's usage into the stage display; the stage session itself reports live through onStageEvent. */
  addStageUsage(usage: StageUsage) {
    this.stageUsage = mergeStageUsage(this.stageUsage, usage);
    this.renderNow();
  }

  onStageEvent = (event: AgentSessionEvent) => {
    if (this.disposed) return;
    switch (event.type) {
      case "turn_start":
        this.turn += 1;
        this.streamBuffer = "";
        if (!this.activeTools.size) this.activity = "Thinking...";
        this.renderNow();
        break;
      case "message_end": {
        const { message } = event;
        if (message.role === "assistant") {
          this.stageUsage = mergeStageUsage(this.stageUsage, messageUsage(message.usage));
          this.scheduleRender();
        }
        break;
      }
      case "message_update": {
        const sub = event.assistantMessageEvent;
        if (sub.type === "thinking_delta" && !this.activeTools.size) {
          this.activity = "Thinking...";
          this.scheduleRender();
        } else if (sub.type === "text_delta" && !this.activeTools.size) {
          const buffered = (this.streamBuffer + sub.delta).slice(-200);
          // Do not start the window on an orphaned low surrogate left by the code-unit slice.
          this.streamBuffer = /^[\uDC00-\uDFFF]/.test(buffered) ? buffered.slice(1) : buffered;
          const line = this.streamBuffer.split(/\r?\n/).filter((part) => part.trim()).at(-1);
          if (line) {
            this.activity = truncate(line, 72);
            this.scheduleRender();
          }
        }
        break;
      }
      case "tool_execution_start": {
        const summary = summarizeToolCall(event.toolName, event.args);
        this.activeTools.set(event.toolCallId, summary);
        this.activity = summary;
        this.renderNow();
        break;
      }
      case "tool_execution_end": {
        const label = this.activeTools.get(event.toolCallId) ?? event.toolName;
        this.activeTools.delete(event.toolCallId);
        const dur = formatShortDuration(event.durationMs);
        const tag = event.isError ? "✗" : "✓";
        this.pushRecent(`${tag} ${truncate(label, 34)}${dur ? ` (${dur})` : ""}`);
        const remaining = [...this.activeTools.values()].at(-1);
        this.activity = remaining ?? "Thinking...";
        this.renderNow();
        break;
      }
      case "auto_retry_start":
        this.activity = `Retrying model request (${event.attempt}/${event.maxAttempts})...`;
        this.renderNow();
        break;
      case "compaction_start":
        this.activity = "Compacting stage context...";
        this.renderNow();
        break;
      case "compaction_end":
        this.activity = "Context compacted, continuing...";
        this.renderNow();
        break;
    }
  };

  startSubagent(info: { label: string; model?: string }): SubagentHandle {
    // Each wave starts from an empty list once nothing is running, so counts and rows describe the current batch only.
    if (this.subagents.length && this.subagents.every((item) => item.status !== "running")) {
      this.subagents = [];
    }
    const state: SubagentState = {
      label: info.label,
      model: info.model,
      status: "running",
      activity: "Starting...",
      startedAt: Date.now(),
    };
    this.subagents.push(state);
    this.renderNow();

    return {
      onEvent: (event) => {
        if (this.disposed || state.status !== "running") return;
        switch (event.type) {
          case "turn_start":
            state.activity = "Thinking...";
            this.scheduleRender();
            break;
          case "message_update":
            if (event.assistantMessageEvent.type === "thinking_delta") {
              state.activity = "Thinking...";
              this.scheduleRender();
            }
            break;
          case "tool_execution_start":
            state.activity = summarizeToolCall(event.toolName, event.args);
            this.renderNow();
            break;
          case "tool_execution_end":
            state.activity = event.isError ? `${event.toolName} failed` : "Thinking...";
            this.scheduleRender();
            break;
          case "auto_retry_start":
            state.activity = `Retrying (${event.attempt}/${event.maxAttempts})...`;
            this.renderNow();
            break;
        }
      },
      finish: () => {
        state.status = "done";
        state.endedAt = Date.now();
        state.activity = "Done";
        // Completed workers land in the chat stream so the widget does not have to keep their rows.
        if (this.ctx.hasUI) this.ctx.ui.notify(`✓ ${state.label} · ${formatClock(state.endedAt - state.startedAt)}`, "info");
        this.renderNow();
      },
      fail: (error) => {
        state.status = "failed";
        state.endedAt = Date.now();
        state.activity = truncate(error, 52);
        if (this.ctx.hasUI) this.ctx.ui.notify(`✗ ${state.label} · ${truncate(error, 80)}`, "error");
        this.renderNow();
      },
    };
  }

  dispose() {
    this.disposed = true;
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = undefined;
    }
    if (this.throttleTimer) {
      clearTimeout(this.throttleTimer);
      this.throttleTimer = undefined;
    }
    if (this.ctx.hasUI) {
      this.ctx.ui.setWidget(workflowStatusKey, undefined);
    }
  }

  private pushRecent(entry: string) {
    this.recent.push(entry);
    if (this.recent.length > 3) this.recent.shift();
  }

  private ensureTimer() {
    if (this.timer || !this.ctx.hasUI) return;
    this.timer = setInterval(() => {
      // Waiting on a human answer has no live progress to refresh; setWaiting already rendered that line.
      if (!this.disposed && this.status !== "waiting") this.renderNow();
    }, 1000);
    this.timer.unref?.();
  }

  private scheduleRender() {
    if (this.disposed || !this.ctx.hasUI) return;
    this.dirty = true;
    if (this.throttleTimer) return;
    this.throttleTimer = setTimeout(() => {
      this.throttleTimer = undefined;
      if (this.dirty && !this.disposed) {
        this.dirty = false;
        this.renderNow();
      }
    }, 150);
    this.throttleTimer.unref?.();
  }

  private renderNow() {
    if (this.disposed || !this.ctx.hasUI) return;
    this.dirty = false;
    const now = Date.now();
    const elapsed = formatClock(now - this.stageStartedAt);
    const turnPart = this.turn > 0 ? ` · turn ${this.turn}` : "";
    const usagePart = this.stageUsage ? ` · ${formatTokens(this.stageUsage.total)} · $${this.stageUsage.cost.toFixed(2)}` : "";
    // The widget header omits the model: the footer status line already names it, and rows tag deviations.
    const header = `${formatWorkflowHeader(this.title, this.stage, this.status)} (${elapsed}${turnPart}${usagePart})`;
    const lines: string[] = [header, `  Stage: ${this.activity}`];

    if (this.recent.length) {
      lines.push(truncate(`  Recent: ${this.recent.join(" | ")}`, maxWidgetLine));
    }

    if (this.subagents.length) {
      const running = this.subagents.filter((s) => s.status === "running");
      const done = this.subagents.filter((s) => s.status === "done").length;
      const failed = this.subagents.filter((s) => s.status === "failed");
      const summaryParts = [];
      if (running.length) summaryParts.push(`${running.length} running`);
      if (done) summaryParts.push(`${done} done`);
      if (failed.length) summaryParts.push(`${failed.length} failed`);
      lines.push(`  Subagents: ${summaryParts.join(" · ")}`);
      const row = (sub: SubagentState, icon: string) => {
        // Only deviations from the stage model earn a per-row tag; a parallel wave usually shares one model.
        const subModel = sub.model && sub.model !== this.model ? ` [${sub.model}]` : "";
        const dur = formatClock((sub.endedAt ?? now) - sub.startedAt);
        return truncate(`    ${icon} ${sub.label}${subModel} (${dur}) · ${sub.activity}`, maxWidgetLine);
      };
      const capped = (subs: SubagentState[], icon: string) => {
        for (const sub of subs.slice(0, maxSubagentRows)) lines.push(row(sub, icon));
        if (subs.length > maxSubagentRows) lines.push(`    … +${subs.length - maxSubagentRows} more`);
      };
      capped(running, "●");
      capped(failed, "✗");
    }

    this.ctx.ui.setWidget(workflowStatusKey, lines);
  }
}
