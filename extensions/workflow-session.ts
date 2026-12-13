import {
  createAgentSession, createCodemodeExtension, createMcpExtension, DefaultResourceLoader,
  getAgentDir, SessionManager, SettingsManager,
  type AgentSessionEvent, type ExtensionAPI, type ExtensionContext, type ExtensionFactory,
} from "@earendil-works/pi-coding-agent";
import type { Selection } from "./workflow-models.ts";
import type { ChildSessionStats } from "./workflow-usage.ts";

export type StageSession = Awaited<ReturnType<typeof createAgentSession>>["session"];

export async function runStageSession(
  pi: ExtensionAPI, ctx: ExtensionContext, extension: ExtensionFactory, prompt: string, selection: Selection, signal: AbortSignal,
  onEvent?: (event: AgentSessionEvent) => void,
  onSession?: (session: StageSession | undefined) => void,
  onStats?: (stats: ChildSessionStats) => void,
) {
  const agentDir = getAgentDir();
  const settingsManager = SettingsManager.inMemory(pi.getSettings(), { projectTrusted: ctx.isProjectTrusted() });
  const configuredServers = pi.getMcpServers();
  const resourceLoader = new DefaultResourceLoader({
    cwd: ctx.cwd, agentDir, settingsManager, noExtensions: true, noSkills: true, noPromptTemplates: true, noThemes: true,
    extensionFactories: [
      { name: "codemode", factory: createCodemodeExtension({ mode: "only" }) },
      { name: "mcp", factory: createMcpExtension() },
      { name: "t-tools-stage", factory: (stage) => {
        for (const { name, config } of configuredServers) stage.registerMcpServer(name, config);
        return extension(stage);
      } },
    ],
  });
  await resourceLoader.reload();
  signal.throwIfAborted();
  const { session } = await createAgentSession({
    cwd: ctx.cwd, agentDir, model: selection.model, thinkingLevel: selection.thinkingLevel, settingsManager, resourceLoader,
    tools: ["+codemode"], sessionManager: SessionManager.inMemory(ctx.cwd),
  });
  const abort = () => { void session.abort(); };
  signal.addEventListener("abort", abort, { once: true });
  const unsubscribe = onEvent ? session.subscribe(onEvent) : undefined;
  onSession?.(session);
  try {
    await session.bindExtensions({ uiContext: ctx.ui, mode: ctx.mode });
    signal.throwIfAborted();
    if (!session.getActiveToolNames().includes("codemode")) throw new Error("Enable Pi Codemode for the workflow stage.");
    await session.prompt(prompt, { expandPromptTemplates: false });
    await session.waitForIdle();
    signal.throwIfAborted();
    const last = session.messages.at(-1);
    if (last?.role === "assistant" && last.stopReason === "error") throw new Error(last.errorMessage || "The stage model request failed.");
  } finally {
    try {
      // Captured before dispose so an aborted stage still reports its partial usage.
      onStats?.(session.getSessionStats());
    } catch {
      // Usage capture must not block stage cleanup.
    }
    onSession?.(undefined);
    unsubscribe?.();
    signal.removeEventListener("abort", abort);
    try {
      await session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
    } finally {
      session.dispose();
    }
  }
}
