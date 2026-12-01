import { readFile, stat } from "node:fs/promises";
import { isAbsolute, join, sep } from "node:path";

export function parseJson(text: string, label: string): any {
  try {
    return JSON.parse(text);
  } catch {
    throw new Error(`${label} is not valid JSON.`);
  }
}

export async function resolveSource(cwd: string): Promise<string> {
  let root = process.env.CLAUDE_PLUGIN_ROOT || process.env.T_TOOLS_ROOT;
  if (!root) {
    const configPath = join(cwd, ".agents", "t-tools-source.json");
    let config: string;
    try {
      config = await readFile(configPath, "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      throw new Error("Set T_TOOLS_ROOT to your t-tools checkout or run t-init for this project.");
    }
    root = parseJson(config, `The t-tools source config at ${configPath}`)?.root;
  }
  if (typeof root !== "string" || !isAbsolute(root)) {
    throw new Error("The t-tools source path must be an absolute path.");
  }
  const manifestPath = join(root, ".claude-plugin", "plugin.json");
  const manifest = parseJson(await readFile(manifestPath, "utf8"), `The plugin manifest at ${manifestPath}`);
  if (manifest?.name !== "t-tools") throw new Error(`Invalid t-tools source at ${root}.`);
  return root;
}

export async function isFile(path: string): Promise<boolean> {
  try {
    return (await stat(path)).isFile();
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
  }
}

export async function hasSkill(root: string, name: string): Promise<boolean> {
  return isFile(join(root, "skills", name, "SKILL.md"));
}

export function toPosix(path: string): string {
  return path.split(sep).join("/");
}

export function skillPrompt(root: string, name: string, args: string): string {
  const skillPath = toPosix(join(root, "skills", name, "SKILL.md"));
  return [
    `Run the t-tools skill ${name} in the current project.`,
    `Read the full skill at ${JSON.stringify(skillPath)} and execute it as the active skill.`,
    `Resolve \${CLAUDE_PLUGIN_ROOT} and the skill's shared resources from ${JSON.stringify(toPosix(root))}.`,
    `Use this argument string: ${JSON.stringify(args)}.`,
    "For MCP tools named by the skill, use Pi Codemode. Discover the Pi namespace with describeNamespace() or searchTools(), then use the discovered tool's name and schema. Pi may normalize hyphens to underscores.",
    "Report any required capability unavailable in this Pi session.",
  ].join("\n");
}
