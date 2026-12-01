import type { ExtensionContext } from "@earendil-works/pi-coding-agent";

export type Model = NonNullable<ExtensionContext["model"]>;
export type ThinkingLevel = NonNullable<ExtensionContext["thinkingLevel"]>;
/** The model for one child session; an omitted model keeps the session default. */
export type Selection = { model?: Model; thinkingLevel?: ThinkingLevel };
export type ModelConfig = { default?: string; stages?: Record<string, string>; roles?: Record<string, string> };

type RegistryContext = Pick<ExtensionContext, "modelRegistry" | "thinkingLevel">;

const thinkingLevels: readonly ThinkingLevel[] = ["off", "minimal", "low", "medium", "high", "xhigh", "max"];

function stringMap(value: unknown, label: string): Record<string, string> | undefined {
  if (value === undefined || value === null) return undefined;
  const valid = typeof value === "object" && !Array.isArray(value) &&
    Object.values(value).every((item) => typeof item === "string" && item.trim());
  if (!valid) throw new Error(`Workflow model config: ${label} must map names to "provider/id" strings.`);
  return value as Record<string, string>;
}

/** Validate the shape of the optional `models` section. Key names and model availability are checked separately. */
export function readModelConfig(value: unknown): ModelConfig {
  if (value === undefined || value === null) return {};
  if (typeof value !== "object" || Array.isArray(value)) {
    throw new Error('Workflow model config: "models" must be an object with optional default, stages and roles.');
  }
  const { default: fallback, stages, roles, ...rest } = value as Record<string, unknown>;
  const unknown = Object.keys(rest);
  if (unknown.length) throw new Error(`Workflow model config: unknown keys ${unknown.join(", ")}. Use default, stages and roles.`);
  if (fallback !== undefined && (typeof fallback !== "string" || !fallback.trim())) {
    throw new Error('Workflow model config: "default" must be a "provider/id" string.');
  }
  return { default: fallback, stages: stringMap(stages, "stages"), roles: stringMap(roles, "roles") };
}

/**
 * Resolve `provider/id[:thinking]` against the models with working credentials.
 * The full id wins over a `:thinking` suffix because some model ids contain colons.
 */
export function resolveReference(ctx: RegistryContext, text: string, label = "Workflow model"): Selection {
  const slash = text.indexOf("/");
  const provider = slash > 0 ? text.slice(0, slash) : "";
  const rest = slash > 0 ? text.slice(slash + 1) : "";
  if (!provider || !rest) throw new Error(`${label} "${text}" must use provider/id.`);
  const available = ctx.modelRegistry.getAvailable();
  const find = (id: string) => available.find((item) => item.provider === provider && item.id === id);
  const model = find(rest);
  if (model) return { model, thinkingLevel: ctx.thinkingLevel };
  const colon = rest.lastIndexOf(":");
  const thinkingLevel = colon > 0 ? thinkingLevels.find((level) => level === rest.slice(colon + 1)) : undefined;
  const stripped = thinkingLevel ? find(rest.slice(0, colon)) : undefined;
  if (!stripped) {
    const names = available.map((item) => `${item.provider}/${item.id}`).join(", ");
    throw new Error(`${label} "${text}" is not an available model. Available: ${names || "none"}.`);
  }
  return { model: stripped, thinkingLevel };
}

export function validateModelConfig(
  ctx: RegistryContext, config: ModelConfig, stageKeys: readonly string[], roleKeys: readonly string[],
): void {
  for (const [name, entries, keys] of [["stages", config.stages, stageKeys], ["roles", config.roles, roleKeys]] as const) {
    const unknown = entries && Object.keys(entries).filter((key) => !keys.includes(key));
    if (unknown?.length) {
      throw new Error(`Workflow model config: unknown ${name} ${unknown.join(", ")}. Valid: ${keys.join(", ")}.`);
    }
  }
  const references: [string, string][] = [];
  if (config.default) references.push(["default", config.default]);
  for (const [stage, text] of Object.entries(config.stages ?? {})) references.push([`stages.${stage}`, text]);
  for (const [role, text] of Object.entries(config.roles ?? {})) references.push([`roles.${role}`, text]);
  for (const [name, text] of references) resolveReference(ctx, text, `Workflow model for ${name}`);
}

/** Render the same `provider/id[:thinking]` reference format that resolveReference parses. */
export function formatSelection(selection: Selection): string {
  if (!selection.model) return "";
  return `${selection.model.provider}/${selection.model.id}${selection.thinkingLevel ? `:${selection.thinkingLevel}` : ""}`;
}

/** roles[x] beats the running stage, which beats default; undefined keeps the interactive session's model. */
export function selectModel(ctx: RegistryContext, config: ModelConfig, stage: string, role?: string): Selection | undefined {
  const text = (role && config.roles?.[role]) || config.stages?.[stage] || config.default;
  return text ? resolveReference(ctx, text) : undefined;
}
