import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import type { Selection } from "./workflow-models.ts";

/**
 * What `AgentSession.getSessionStats()` returns, read structurally so the extension does not
 * depend on the package root exporting `SessionStats`.
 */
export type ChildSessionStats = {
  tokens: { input: number; output: number; cacheRead: number; cacheWrite: number; total: number };
  cost: number;
};

/** Usage of one assistant message, structurally compatible with pi-ai's `Usage`. */
export type MessageUsage = {
  input: number; output: number; cacheRead: number; cacheWrite: number;
  totalTokens: number;
  cost: { total: number };
};

/** Accumulated usage of one stage; repeated runs of the same stage id merge into a single entry. */
export type StageUsage = {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  total: number;
  cost: number;
  model?: string;
};

export function toStageUsage(stats: ChildSessionStats, model?: string): StageUsage {
  return { ...stats.tokens, cost: stats.cost, ...(model ? { model } : {}) };
}

/**
 * Report one child stage session's usage on the documented subagent channel so the parent
 * session's footer and /session totals count it. The per-field provider cost stays zero
 * because the session's own cost is already carried in stats.cost.
 */
export function appendChildUsage(pi: ExtensionAPI, selection: Selection, note: string, stats: ChildSessionStats): void {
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
}

export function messageUsage(usage: MessageUsage): StageUsage {
  return {
    input: usage.input, output: usage.output, cacheRead: usage.cacheRead, cacheWrite: usage.cacheWrite,
    total: usage.totalTokens, cost: usage.cost.total,
  };
}

export function addStageUsage(a: StageUsage | undefined, b: StageUsage): StageUsage {
  if (!a) return b;
  return {
    input: a.input + b.input, output: a.output + b.output,
    cacheRead: a.cacheRead + b.cacheRead, cacheWrite: a.cacheWrite + b.cacheWrite,
    total: a.total + b.total, cost: a.cost + b.cost,
    model: a.model ?? b.model,
  };
}

export function totalUsage(usage: Partial<Record<string, StageUsage>>): StageUsage {
  const entries = Object.values(usage).filter((entry): entry is StageUsage => entry !== undefined);
  return entries.reduce<StageUsage | undefined>((sum, entry) => addStageUsage(sum, entry), undefined)
    ?? { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0, cost: 0 };
}

/** Compact token count the way Pi's footer does: 999, 1.5k, 12k, 1.5M. */
export function formatTokens(count: number): string {
  if (!Number.isFinite(count) || count <= 0) return "0";
  if (count < 1000) return String(Math.round(count));
  if (count < 1_000_000) return `${(count / 1000).toFixed(count < 10_000 ? 1 : 0)}k`;
  return `${(count / 1_000_000).toFixed(count < 10_000_000 ? 1 : 0)}M`;
}

/** One-line per-stage summary for the completion notice; empty when nothing was recorded. */
export function formatUsageSummary(usage: Partial<Record<string, StageUsage>> | undefined): string {
  const entries = Object.entries(usage ?? {}).filter((entry): entry is [string, StageUsage] => entry[1] !== undefined);
  if (!entries.length) return "";
  const stages = entries.map(([stage, entry]) => `${stage} ${formatTokens(entry.total)}/$${entry.cost.toFixed(2)}`);
  const total = totalUsage(Object.fromEntries(entries));
  return ` Usage: ${stages.join(" · ")} · total ${formatTokens(total.total)}/$${total.cost.toFixed(2)}.`;
}
