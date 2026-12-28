import { readFile, stat } from "node:fs/promises";
import { isAbsolute, join, sep } from "node:path";
import { formatProjectConfigPrompt, type ProjectConfig, type ProjectConfigFilter } from "./project-config.ts";

export function parseJson(text: string, label: string): any {
  try {
    return JSON.parse(text);
  } catch {
    throw new Error(`${label} is not valid JSON.`);
  }
}

/** Single error-to-text policy shared by every workflow/t-tool error exit. */
export function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** Shared identifier grammar for t-tools phases, roles and modules. */
export const slugPattern = /^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/;

export async function resolveSource(
  cwd: string, options: { models?: boolean } = {},
): Promise<{ root: string; models?: unknown }> {
  // The env override only replaces root; per-machine models are still read from the config file.
  const envRoot = process.env.CLAUDE_PLUGIN_ROOT?.trim() || process.env.T_TOOLS_ROOT?.trim();
  let config: Record<string, unknown> = {};
  if (!envRoot || options.models) {
    const configPath = join(cwd, ".agents", "t-tools-source.json");
    try {
      const parsed = parseJson(await readFile(configPath, "utf8"), `The t-tools source config at ${configPath}`);
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        throw new Error(`The t-tools source config at ${configPath} must be a JSON object.`);
      }
      config = parsed as Record<string, unknown>;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
  }
  let root = envRoot;
  if (!root) {
    if (!("root" in config)) throw new Error("Set T_TOOLS_ROOT to your t-tools checkout or run t-init for this project.");
    root = typeof config.root === "string" ? config.root.trim() : config.root as string;
  }
  if (typeof root !== "string" || !isAbsolute(root)) {
    throw new Error("The t-tools source path must be an absolute path.");
  }
  // The skills tree is the source marker shared by both t-tools source layouts.
  if (!(await isDirectory(join(root, "skills")))) throw new Error(`Invalid t-tools source at ${root}.`);
  return { root, models: config.models };
}

export async function isFile(path: string): Promise<boolean> {
  try {
    return (await stat(path)).isFile();
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ENOTDIR") return false;
    throw error;
  }
}

export async function isDirectory(path: string): Promise<boolean> {
  try {
    return (await stat(path)).isDirectory();
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ENOTDIR") return false;
    throw error;
  }
}

export async function hasSkill(root: string, name: string): Promise<boolean> {
  return isFile(join(root, "skills", name, "SKILL.md"));
}

export function toPosix(path: string): string {
  return path.split(sep).join("/");
}

export function skillPrompt(
  root: string, name: string, args: string, projectConfig?: ProjectConfig, filter?: ProjectConfigFilter,
): string {
  const skillPath = toPosix(join(root, "skills", name, "SKILL.md"));
  return [
    `Run the t-tools skill ${name} in the current project.`,
    `Read the full skill at ${JSON.stringify(skillPath)} and execute it as the active skill.`,
    `Resolve \${T_TOOLS_ROOT} and \${CLAUDE_PLUGIN_ROOT} to the skill source at ${JSON.stringify(toPosix(root))}.`,
    ...(projectConfig ? [formatProjectConfigPrompt(projectConfig, filter)] : []),
    `Use this argument string: ${JSON.stringify(args)}.`,
    "For MCP tools named by the skill, use Pi Codemode. Discover the Pi namespace with describeNamespace() or searchTools(), then use the discovered tool's name and schema. Pi may normalize hyphens to underscores.",
    "Report any required capability unavailable in this Pi session.",
  ].join("\n");
}
