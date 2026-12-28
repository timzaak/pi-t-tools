import {
  createAgentSession, createCodemodeExtension, createMcpExtension, DefaultResourceLoader, getAgentDir, SessionManager,
  SettingsManager, type ExtensionAPI, type ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { Type, type Static } from "typebox";
import { formatProjectConfigPrompt, loadProjectConfig } from "./project-config.ts";
import { message, parseJson, resolveSource, slugPattern, toPosix } from "./t-tools-source.ts";
import { formatSelection, readModelConfig, selectModel, type Model, type ModelConfig, type Selection } from "./workflow-models.ts";

const MAX_CONCURRENCY = 4;
const READ_ONLY_TOOLS = ["read", "grep", "find", "ls"];
const RESEARCH_MCP_SERVERS = new Set(["context7", "web-search"]);
const OVERRIDE_KEYS = new Set(["enabled", "exposure", "toolExposure"]);

const SCOUT_PROMPT = [
  "# Agent Role: scout",
  "You are a fast read-only codebase researcher.",
  "Search and read only the files needed to answer the assigned task.",
  "Return a concise, structured summary with exact file paths, relevant line ranges, key symbols/contracts, and concrete observations.",
  "Do not speculate without evidence. Do not claim to have modified files or run commands.",
].join("\n\n");

const baseTaskFields = {
  task: Type.String({ minLength: 1 }),
  label: Type.Optional(Type.String({ minLength: 1 })),
  allowResearchMcp: Type.Optional(Type.Boolean()),
};

const scoutTask = Type.Object(baseTaskFields);

const scoutParams = Type.Object({
  tasks: Type.Array(scoutTask, { minItems: 1, maxItems: 8 }),
});

const subagentTask = Type.Object({
  role: Type.String({ minLength: 1 }),
  ...baseTaskFields,
});

const subagentParams = Type.Object({
  tasks: Type.Array(subagentTask, { minItems: 1, maxItems: 8 }),
});

type TaskInput = Static<typeof subagentTask>;
type ResolvedSelection = { model: Model; thinkingLevel: Selection["thinkingLevel"] };
type ResearchServer = Pick<ReturnType<ExtensionAPI["getMcpServers"]>[number], "name" | "config">;
type DispatchKind = "scout" | "role";
const DISPATCH_MODES: Record<DispatchKind, { label: string; needsSource: boolean }> = {
  scout: { label: "Scout", needsSource: false },
  role: { label: "Subagents", needsSource: true },
};
type SharedRunContext = {
  agentDir: string;
  baseModel: Model;
  source?: string;
  modelConfig: ModelConfig;
  projectConfigPrompt?: string;
  rolePrompts: Map<string, Promise<string>>;
  researchServers: ResearchServer[];
  settings?: ReturnType<ExtensionAPI["getSettings"]>;
  projectTrusted?: boolean;
};
type TaskOutcome =
  | { index: number; role: string; label?: string; model?: string; output: string }
  | { index: number; role: string; label?: string; model?: string; error: string };

function pickModel(ctx: ExtensionContext, config: ModelConfig, baseModel: Model, role: string): ResolvedSelection {
  // Mask `stages` so an empty-string key in `models.stages` cannot shadow `models.default`.
  const selected = selectModel(ctx, { default: config.default, roles: config.roles }, "", role);
  if (selected?.model) return { model: selected.model, thinkingLevel: selected.thinkingLevel };
  return { model: baseModel, thinkingLevel: ctx.thinkingLevel };
}

async function readMcpJsonServers(path: string): Promise<Record<string, Record<string, unknown>>> {
  let raw: string;
  try {
    raw = await readFile(path, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return {};
    throw error;
  }
  const parsed = parseJson(raw, `MCP config at ${path}`);
  const servers = parsed && typeof parsed === "object" && !Array.isArray(parsed)
    ? (parsed as Record<string, unknown>).mcpServers
    : undefined;
  if (!servers || typeof servers !== "object" || Array.isArray(servers)) return {};
  const result: Record<string, Record<string, unknown>> = {};
  for (const [name, entry] of Object.entries(servers as Record<string, unknown>)) {
    if (!RESEARCH_MCP_SERVERS.has(name)) continue;
    if (entry && typeof entry === "object" && !Array.isArray(entry)) {
      result[name] = entry as Record<string, unknown>;
    }
  }
  return result;
}

function isOverrideOnly(entry: Record<string, unknown>): boolean {
  return !("command" in entry) && !("url" in entry) && !("type" in entry) &&
    Object.keys(entry).every((key) => OVERRIDE_KEYS.has(key));
}

function normalizeResearchConfig(config: ResearchServer["config"]): ResearchServer["config"] {
  const { toolExposure: _ignored, ...rest } = config as ResearchServer["config"] & { toolExposure?: unknown };
  return { ...rest, exposure: "codemode" } as ResearchServer["config"];
}

async function loadResearchMcpServers(
  pi: ExtensionAPI, agentDir: string, cwd: string, projectTrusted: boolean,
): Promise<ResearchServer[]> {
  const merged = new Map<string, ResearchServer["config"]>();
  for (const server of pi.getMcpServers()) {
    if (RESEARCH_MCP_SERVERS.has(server.name)) merged.set(server.name, server.config);
  }
  const globalServers = await readMcpJsonServers(join(agentDir, "mcp.json"));
  for (const [name, entry] of Object.entries(globalServers)) {
    merged.set(name, entry as unknown as ResearchServer["config"]);
  }
  if (projectTrusted) {
    const projectServers = await readMcpJsonServers(join(cwd, ".pi", "mcp.json"));
    for (const [name, entry] of Object.entries(projectServers)) {
      const existing = merged.get(name);
      if (existing && isOverrideOnly(entry)) {
        merged.set(name, { ...existing, ...entry } as ResearchServer["config"]);
      } else if (!isOverrideOnly(entry)) {
        merged.set(name, entry as unknown as ResearchServer["config"]);
      }
    }
  }
  const result: ResearchServer[] = [];
  for (const [name, config] of merged) {
    if ((config as { enabled?: boolean }).enabled === false) continue;
    result.push({ name, config: normalizeResearchConfig(config) });
  }
  return result;
}

function formatRolePrompt(
  body: string, source: string | undefined, projectConfigPrompt: string | undefined, readProtocols: boolean,
): string {
  const sourceHint = source
    ? [`Resolve \${CLAUDE_PLUGIN_ROOT} and \${T_TOOLS_ROOT} to ${JSON.stringify(toPosix(source))}.${readProtocols ? " Read referenced protocols and project AGENTS.md as applicable." : ""}`]
    : [];
  return [
    body,
    ...sourceHint,
    ...(projectConfigPrompt ? [projectConfigPrompt] : []),
  ].join("\n\n");
}

async function resolveRolePrompt(
  kind: DispatchKind, role: string, source: string | undefined, projectConfigPrompt: string | undefined,
): Promise<string> {
  if (kind === "scout") {
    return formatRolePrompt(SCOUT_PROMPT, source, projectConfigPrompt, false);
  }
  if (role === "scout") {
    throw new Error('"scout" is not a t-tools role; use tools.scout instead.');
  }
  if (!slugPattern.test(role)) throw new Error(`Invalid subagent role name: ${role}.`);
  if (!source) throw new Error(`Cannot load role "${role}": t-tools source is not configured.`);
  const rolePath = join(source, "agents", `${role}.md`);
  try {
    const roleText = await readFile(rolePath, "utf8");
    return formatRolePrompt(`# Agent Role: ${role}\n${roleText}`, source, projectConfigPrompt, true);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "EISDIR" || code === "ENOTDIR") {
      throw new Error(`agent "${role}" 未注册`);
    }
    throw error;
  }
}

function getRolePrompt(shared: SharedRunContext, kind: DispatchKind, role: string): Promise<string> {
  const key = `${kind}:${role}`;
  let pending = shared.rolePrompts.get(key);
  if (!pending) {
    pending = resolveRolePrompt(kind, role, shared.source, shared.projectConfigPrompt);
    shared.rolePrompts.set(key, pending);
    pending.catch(() => {
      if (shared.rolePrompts.get(key) === pending) shared.rolePrompts.delete(key);
    });
  }
  return pending;
}

async function runReadOnlyTask(
  ctx: ExtensionContext,
  shared: SharedRunContext,
  kind: DispatchKind,
  index: number,
  input: TaskInput,
  signal?: AbortSignal,
): Promise<TaskOutcome> {
  const role = input.role.trim();
  const label = input.label?.trim() || undefined;
  const researchServers = input.allowResearchMcp ? shared.researchServers : [];
  const enableResearchMcp = researchServers.length > 0;
  let selection: ResolvedSelection | undefined;
  let session: Awaited<ReturnType<typeof createAgentSession>>["session"] | undefined;
  const abort = () => { void session?.abort(); };
  try {
    signal?.throwIfAborted();
    selection = pickModel(ctx, shared.modelConfig, shared.baseModel, role);
    const rolePrompt = await getRolePrompt(shared, kind, role);
    const settingsManager = SettingsManager.inMemory(
      enableResearchMcp ? shared.settings : undefined,
      enableResearchMcp ? { projectTrusted: shared.projectTrusted } : undefined,
    );
    const resourceLoader = new DefaultResourceLoader({
      cwd: ctx.cwd, agentDir: shared.agentDir, settingsManager, noExtensions: true, noSkills: true,
      noPromptTemplates: true, noThemes: true, noContextFiles: true,
      ...(enableResearchMcp ? {
        extensionFactories: [
          { name: "codemode", factory: createCodemodeExtension({ mode: "on", models: false }) },
          // Disable default mcp.json loading so only allowlisted researchServers are connected.
          { name: "mcp", factory: createMcpExtension({ loadConfig: () => ({ servers: [], errors: [] }) }) },
          { name: "t-tools-subagent-mcp", factory: (child) => {
            for (const { name, config } of researchServers) child.registerMcpServer(name, config);
          } },
        ],
      } : {}),
    });
    await resourceLoader.reload();
    signal?.throwIfAborted();
    ({ session } = await createAgentSession({
      cwd: ctx.cwd, agentDir: shared.agentDir, model: selection.model, thinkingLevel: selection.thinkingLevel,
      tools: enableResearchMcp ? [...READ_ONLY_TOOLS, "codemode"] : READ_ONLY_TOOLS,
      settingsManager, resourceLoader,
      sessionManager: SessionManager.inMemory(ctx.cwd),
    }));
    signal?.throwIfAborted();
    signal?.addEventListener("abort", abort, { once: true });
    if (enableResearchMcp) {
      await session.bindExtensions({ uiContext: ctx.ui, mode: ctx.mode });
    }
    signal?.throwIfAborted();
    const discoverHint = researchServers.map((s) => `describeNamespace("mcp__${s.name}")`).join(" or ");
    const mcpHint = !input.allowResearchMcp ? []
      : enableResearchMcp
        ? [`Research MCP servers available through Codemode: ${researchServers.map((s) => s.name).join(", ")}. Discover tools with ${discoverHint} before calling them.`]
        : ["No research MCP servers (context7, web-search) are configured in this Pi session. Report missing external lookup capability instead of guessing."];
    await session.prompt([
      rolePrompt,
      `This is an independent read-only subagent session with only read/grep/find/ls tools${enableResearchMcp ? " plus read-only research MCP access via Codemode" : ""}. Do not attempt to modify files or run shell commands. Return a clear, self-contained answer to the caller.`,
      ...mcpHint,
      `# Task\n${input.task}`,
    ].join("\n\n"), { expandPromptTemplates: false });
    await session.waitForIdle();
    signal?.throwIfAborted();
    const last = session.messages.at(-1);
    if (last?.role === "assistant" && (last.stopReason === "error" || last.stopReason === "aborted")) {
      throw new Error(last.errorMessage || `Subagent "${role}" model request ${last.stopReason}.`);
    }
    const output = session.getLastAssistantText()?.trim() || "";
    if (!output) throw new Error(`Subagent "${role}" returned an empty response.`);
    return { index, role, ...(label ? { label } : {}), model: formatSelection(selection) || undefined, output };
  } catch (error) {
    return {
      index, role, ...(label ? { label } : {}),
      ...(selection ? { model: formatSelection(selection) || undefined } : {}),
      error: message(error),
    };
  } finally {
    signal?.removeEventListener("abort", abort);
    try {
      if (enableResearchMcp) await session?.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
    } catch {
      // Cleanup errors must not override the task outcome or reject sibling tasks.
    } finally {
      try {
        session?.dispose();
      } catch {
      }
    }
  }
}

async function mapWithConcurrency<T, R>(
  items: readonly T[], concurrency: number, worker: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  const results = new Array<R>(items.length);
  let next = 0;
  const run = async () => {
    while (next < items.length) {
      const current = next++;
      results[current] = await worker(items[current], current);
    }
  };
  await Promise.all(Array.from({ length: Math.min(concurrency, items.length) }, run));
  return results;
}

async function dispatchReadOnlyTasks(
  pi: ExtensionAPI,
  ctx: ExtensionContext,
  kind: DispatchKind,
  tasks: readonly TaskInput[],
  toolSignal: AbortSignal | undefined,
  onUpdate: Parameters<Parameters<ExtensionAPI["registerTool"]>[0]["execute"]>[3],
  expectedSource?: string,
) {
  const { label, needsSource } = DISPATCH_MODES[kind];
  const baseModel = ctx.model;
  if (!baseModel) throw new Error(`Select a configured Pi model before dispatching ${label}.`);
  let source: string | undefined;
  let modelConfig: ModelConfig = {};
  let projectConfigPrompt: string | undefined;
  let resolved: { root: string; models?: unknown } | undefined;
  try {
    resolved = await resolveSource(ctx.cwd, { models: true });
  } catch (error) {
    const missing = error instanceof Error && error.message.startsWith("Set T_TOOLS_ROOT");
    if (needsSource || !missing) throw error;
  }
  if (expectedSource && resolved?.root !== expectedSource) throw new Error("The workflow t-tools source changed.");
  if (resolved) {
    modelConfig = readModelConfig(resolved.models);
    source = resolved.root;
    const projectConfig = await loadProjectConfig(ctx.cwd, source);
    projectConfigPrompt = projectConfig ? formatProjectConfigPrompt(projectConfig) : undefined;
  }
  const agentDir = getAgentDir();
  const wantsResearchMcp = tasks.some((t) => t.allowResearchMcp);
  const projectTrusted = wantsResearchMcp ? ctx.isProjectTrusted() : undefined;
  const researchServers = wantsResearchMcp
    ? await loadResearchMcpServers(pi, agentDir, ctx.cwd, projectTrusted === true)
    : [];
  const shared: SharedRunContext = {
    agentDir,
    baseModel,
    source,
    modelConfig,
    projectConfigPrompt,
    rolePrompts: new Map(),
    researchServers,
    settings: researchServers.length > 0 ? pi.getSettings() : undefined,
    projectTrusted,
  };
  const completed: TaskOutcome[] = [];
  const outcomes = await mapWithConcurrency(tasks, MAX_CONCURRENCY, async (input, index) => {
    const outcome = await runReadOnlyTask(ctx, shared, kind, index, input, toolSignal);
    completed.push(outcome);
    onUpdate?.({
      content: [{ type: "text", text: `${label} completed: ${completed.length}/${tasks.length}` }],
      details: { completed: completed.length, total: tasks.length, last: outcome },
    });
    return outcome;
  });
  return {
    content: [{ type: "text" as const, text: JSON.stringify(outcomes) }],
    details: outcomes,
  };
}

export function registerSubagentTool(pi: ExtensionAPI, workflow?: { source: string; kind: DispatchKind }): void {
  if (!workflow || workflow.kind === "scout") pi.registerTool({
    name: "scout",
    label: "Run read-only scout",
    description:
      "Dispatch 1-8 independent read-only codebase scout sessions (read/grep/find/ls only, isolated in-memory context, max 4 concurrent) for fast search and summarization. " +
      "Model resolves from models.roles.scout, then models.default, then the current session model. " +
      "Set allowResearchMcp: true only when the task needs context7 docs or web-search via Codemode.",
    exposure: "codemode",
    executionMode: "sequential",
    parameters: scoutParams,
    async execute(_id, { tasks }, toolSignal, onUpdate, ctx) {
      return dispatchReadOnlyTasks(
        pi, ctx, "scout",
        tasks.map((task) => ({ ...task, role: "scout" })),
        toolSignal, onUpdate, workflow?.source,
      );
    },
  });

  if (!workflow || workflow.kind === "role") pi.registerTool({
    name: "t_subagent",
    label: "Run t-tools role subagents",
    description:
      "Dispatch 1-8 independent read-only t-tools role sessions (read/grep/find/ls only, isolated in-memory context, max 4 concurrent). " +
      "Pass a required t-tools role name (e.g. simplify-reviewer, review-finder, review-verifier, project-design) to load ${T_TOOLS_ROOT}/agents/<role>.md. " +
      "For general codebase search/summarization without a t-tools role, use tools.scout instead. " +
      "Set allowResearchMcp: true only when the task needs context7 docs or web-search via Codemode.",
    exposure: "codemode",
    executionMode: "sequential",
    parameters: subagentParams,
    async execute(_id, { tasks }, toolSignal, onUpdate, ctx) {
      return dispatchReadOnlyTasks(pi, ctx, "role", tasks, toolSignal, onUpdate, workflow?.source);
    },
  });
}
