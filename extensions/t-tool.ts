import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { readdir } from "node:fs/promises";
import { join } from "node:path";
import { registerFinish } from "./finish.ts";
import { loadProjectConfig } from "./project-config.ts";
import { registerSubagentTool } from "./t-subagent.ts";
import { hasSkill, resolveSource, skillPrompt } from "./t-tools-source.ts";
import { message, registerWorkflow } from "./workflow.ts";

const skillNamePattern = /^t-[a-z0-9]+(?:-[a-z0-9]+)*$/;

async function listSkills(root: string): Promise<string> {
  const entries = await readdir(join(root, "skills"), { withFileTypes: true });
  const names = entries.filter((entry) => entry.isDirectory() && skillNamePattern.test(entry.name)).map((entry) => entry.name);
  const skills = await Promise.all(names.map(async (name) => (await hasSkill(root, name)) ? name : undefined));
  return skills.filter((name) => name !== undefined).sort().join(", ") || "No t-tools skills found.";
}

export default function tTool(pi: ExtensionAPI) {
  registerWorkflow(pi);
  registerFinish(pi);
  registerSubagentTool(pi);
  pi.registerCommand("t-tool", {
    description: "Run a t-tools skill or list available skills",
    async handler(args, ctx) {
      try {
        const { root } = await resolveSource(ctx.cwd);
        const input = args.trim();
        if (!input) {
          ctx.ui.notify(`t-tools skills: ${await listSkills(root)}`, "info");
          return;
        }

        const name = input.split(/\s+/, 1)[0];
        if (!skillNamePattern.test(name) || !(await hasSkill(root, name))) {
          ctx.ui.notify(`Unknown t-tools skill. Usage: /t-tool <skill-name> [args...]. Available: ${await listSkills(root)}`, "error");
          return;
        }

        const skillArgs = input.slice(name.length).trimStart();
        // t-init is the repair/setup entry for .agents/t-tools.json, so do not block it on invalid config.
        const projectConfig = name === "t-init"
          ? await loadProjectConfig(ctx.cwd, root).catch(() => undefined)
          : await loadProjectConfig(ctx.cwd, root);
        const hasCodemode = pi.getAllTools().some((tool) => tool.name === "codemode");
        pi.sendUserMessage(
          [
            skillPrompt(root, name, skillArgs, projectConfig),
            ...(hasCodemode
              ? ['For fast read-only codebase search/summarization, use Codemode tools.scout({ tasks: [{ task, label, allowResearchMcp }] }). For t-tools read-only roles (such as simplify-reviewer, review-finder, review-verifier, project-design), use Codemode tools.t_subagent({ tasks: [{ role, task, label, allowResearchMcp }] }), which injects ${T_TOOLS_ROOT}/agents/<role>.md automatically. Both run 1-8 isolated read-only sessions (read/grep/find/ls only, max 4 concurrent); set allowResearchMcp: true only for tasks that need context7 docs or web-search.']
              : []),
          ].join("\n"),
          { deliverAs: "followUp" },
        );
      } catch (error) {
        ctx.ui.notify(`t-tools: ${message(error)}`, "error");
      }
    },
  });
}
