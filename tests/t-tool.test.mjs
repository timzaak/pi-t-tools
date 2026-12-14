import assert from "node:assert/strict";
import { mkdtemp, mkdir, rm, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, sep } from "node:path";
import { test } from "node:test";
import { openPiClient, packageRoot } from "./pi-rpc.mjs";

test("Pi loads the package and routes t-tools commands", { timeout: 30_000 }, async (t) => {
  const temp = await mkdtemp(join(tmpdir(), "pi-t-tools-"));
  const project = join(temp, "project");
  const source = join(temp, "t-tools source");
  const skill = join(source, "skills", "t-example", "SKILL.md");
  const initSkill = join(source, "skills", "t-init", "SKILL.md");
  const sourceConfig = join(project, ".agents", "t-tools-source.json");
  const projectConfig = join(project, ".agents", "t-tools.json");
  const probe = join(temp, "probe.mjs");
  await mkdir(join(project, ".pi"), { recursive: true });
  await mkdir(join(project, ".agents"));
  await mkdir(join(project, "docs"));
  await mkdir(join(source, ".claude-plugin"), { recursive: true });
  await mkdir(join(source, "skills", "t-example"), { recursive: true });
  await mkdir(join(source, "skills", "t-init"), { recursive: true });
  await mkdir(join(source, "skills", "t-empty"));
  await mkdir(join(source, "guides", "core"), { recursive: true });
  await writeFile(join(project, ".pi", "settings.json"), JSON.stringify({ packages: [packageRoot] }));
  await writeFile(sourceConfig, JSON.stringify({ root: source }));
  await writeFile(join(project, "docs", "quality.md"), "# Local quality override\n");
  await writeFile(join(source, ".claude-plugin", "plugin.json"), '{"name":"t-tools"}');
  await writeFile(join(source, "guides", "core", "quality.md"), "# Source quality\n");
  await writeFile(skill, "---\nname: t-example\ndescription: Smoke test skill\n---\n");
  await writeFile(initSkill, "---\nname: t-init\ndescription: Init skill\n---\n");
  await writeFile(probe, [
    "export default function (pi) {",
    '  pi.on("input", (event, ctx) => {',
    '    ctx.ui.notify(event.text, "info");',
    '    return { action: "handled" };',
    "  });",
    "}",
  ].join("\n"));

  const pi = openPiClient({
    cwd: project,
    args: ["--no-session", "--agent-dir", join(temp, "agent"), "--extension", probe],
  });
  t.after(async () => {
    await pi.close();
    await rm(temp, { recursive: true, force: true });
  });

  async function prompt(message) {
    pi.send({ type: "prompt", message });
    return pi.next((event) => event.type === "extension_ui_request" && event.method === "notify");
  }

  pi.send({ type: "get_commands" });
  const commands = await pi.next((event) => event.type === "response" && event.command === "get_commands");
  assert.equal(commands.success, true);
  assert.ok(commands.data.commands.some((command) => command.name === "t-tool" && command.source === "extension"));

  assert.equal((await prompt("/t-tool")).message, "t-tools skills: t-example, t-init");
  const invalid = await prompt("/t-tool ../t-example");
  assert.match(invalid.message, /^Unknown t-tools skill/);
  assert.match(invalid.message, /Available: t-example, t-init$/);

  const routed = await prompt('/t-tool t-example "项目名称" --phase implementation');
  assert.ok(routed.message.includes(JSON.stringify(skill.split(sep).join("/"))));
  assert.ok(routed.message.includes(JSON.stringify(source.split(sep).join("/"))));
  assert.ok(routed.message.includes(JSON.stringify('"项目名称" --phase implementation')));
  assert.match(routed.message, /use Pi Codemode.*describeNamespace\(\)/);

  await writeFile(projectConfig, JSON.stringify({
    $schema_version: 1,
    domains: ["core"],
    supported_phases: ["implementation"],
    guides: { core: [{ path: "source:guides/core/quality.md", when: "before dev" }] },
    protocols: {},
    custom: { guides: { overrides: { "source:guides/core/quality.md": "local:docs/quality.md" } } },
  }));
  const mapped = await prompt("/t-tool t-example");
  assert.match(mapped.message, /Project routing config is active/);
  assert.match(mapped.message, /supported_phases: implementation/);
  assert.match(mapped.message, /source:guides\/core\/quality\.md -> ".*docs\/quality\.md"/);

  await writeFile(projectConfig, JSON.stringify({
    $schema_version: 1,
    domains: ["core"],
    supported_phases: ["implementation"],
    guides: {},
    protocols: {},
    custom: { protocols: { overrides: { "source:protocols/runtime-boundaries.md": "local:docs/quality.md" } } },
  }));
  const blocked = await prompt("/t-tool t-example");
  assert.match(blocked.message, /custom\.protocols\.overrides is forbidden/);
  const initRouted = await prompt("/t-tool t-init");
  assert.ok(initRouted.message.includes(JSON.stringify(initSkill.split(sep).join("/"))));
  await unlink(projectConfig);

  await unlink(sourceConfig);
  assert.match((await prompt("/t-tool")).message, /Set T_TOOLS_ROOT/);
});
