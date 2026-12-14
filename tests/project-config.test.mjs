import assert from "node:assert/strict";
import { access, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { formatProjectConfigPrompt, loadProjectConfig } from "../extensions/project-config.ts";
import { resolveSource } from "../extensions/t-tools-source.ts";
import { packageRoot } from "./pi-rpc.mjs";

async function writeFiles(root, entries) {
  for (const [rel, content] of Object.entries(entries)) {
    const file = join(root, rel);
    await mkdir(dirname(file), { recursive: true });
    await writeFile(file, content, "utf8");
  }
}

test("loadProjectConfig resolves overrides, appends, and falls back when uninitialized", async (t) => {
  const temp = await mkdtemp(join(tmpdir(), "pi-project-config-"));
  t.after(() => rm(temp, { recursive: true, force: true }));
  const project = join(temp, "project");
  const source = join(temp, "source");

  await writeFiles(source, {
    "guides/core/quality.md": "# source quality\n",
    "guides/pi/index.md": "# pi index\n",
    "protocols/runtime-boundaries.md": "# runtime boundaries\n",
    "protocols/pi-project-contract.md": "# pi contract\n",
  });
  await writeFiles(project, {
    "docs/local-quality.md": "# local quality override\n",
    "docs/local-extra.md": "# extra guide\n",
    "docs/local-protocol.md": "# extra protocol rule\n",
  });

  assert.equal(await loadProjectConfig(project, source), undefined);

  await writeFiles(project, {
    ".agents/t-tools.json": JSON.stringify({
      $schema_version: 1,
      domains: ["core", "pi"],
      supported_phases: ["pi"],
      guides: {
        core: [{ path: "source:guides/core/quality.md", when: "before dev" }],
        pi: [{ path: "source:guides/pi/index.md", when: "before pi work" }],
      },
      protocols: {
        core: [{ path: "source:protocols/runtime-boundaries.md", when: "always" }],
        pi: [{ path: "source:protocols/pi-project-contract.md", when: "pi gate" }],
      },
      custom: {
        guides: {
          overrides: {
            "source:guides/core/quality.md": "local:docs/local-quality.md",
            "source:guides/core/unused.md": "local:docs/local-extra.md",
          },
          append: {
            core: [{ path: "local:docs/local-extra.md", when: "extra core check" }],
            team: [{ path: "local:docs/local-extra.md", when: "team conventions" }],
          },
        },
        protocols: {
          append: {
            pi: [{ path: "local:docs/local-protocol.md", when: "extra pi gate" }],
          },
        },
      },
    }),
  });

  const config = await loadProjectConfig(project, source);
  assert.ok(config);
  assert.deepEqual(config.domains, ["core", "pi"]);
  assert.deepEqual(config.supportedPhases, ["pi"]);
  assert.equal(config.guides.core.length, 2);
  assert.equal(config.guides.core[0].origin, "override");
  assert.equal(config.guides.core[0].overrides, "source:guides/core/quality.md");
  assert.match(config.guides.core[0].path, /docs\/local-quality\.md$/);
  assert.equal(config.guides.core[1].origin, "append");
  assert.equal(config.guides.team.length, 1);
  assert.equal(config.protocols.pi.length, 2);
  assert.equal(config.protocols.pi[1].origin, "append");
  assert.equal(config.warnings.length, 1);
  assert.match(config.warnings[0], /unused\.md/);

  const prompt = formatProjectConfigPrompt(config, { guideTopics: ["core", "pi"], protocolStages: ["core", "pi"] });
  assert.match(prompt, /supported_phases: pi/);
  assert.match(prompt, /source:guides\/core\/quality\.md -> ".*docs\/local-quality\.md"/);
  assert.match(prompt, /\[team\] \[append\]/);
  assert.match(prompt, /\[pi\] \[append\].*docs\/local-protocol\.md/);
});

test("loadProjectConfig rejects forbidden protocol overrides, invalid schema, and unsafe paths", async (t) => {
  const temp = await mkdtemp(join(tmpdir(), "pi-project-config-bad-"));
  t.after(() => rm(temp, { recursive: true, force: true }));
  const project = join(temp, "project");
  const source = join(temp, "source");

  await writeFiles(source, {
    "guides/core/quality.md": "# quality\n",
    "protocols/runtime-boundaries.md": "# runtime\n",
  });
  await writeFiles(project, {
    "docs/local.md": "# local\n",
  });

  const cases = [
    [
      "custom.protocols.overrides",
      {
        $schema_version: 1,
        domains: ["core"],
        supported_phases: ["implementation"],
        guides: {},
        protocols: { core: [{ path: "source:protocols/runtime-boundaries.md", when: "always" }] },
        custom: { protocols: { overrides: { "source:protocols/runtime-boundaries.md": "local:docs/local.md" } } },
      },
      /custom\.protocols\.overrides is forbidden/,
    ],
    [
      "deprecated source_revision",
      {
        $schema_version: 1,
        source_revision: "fff55e021f68",
        domains: ["core"],
        supported_phases: ["implementation"],
        guides: {},
        protocols: {},
      },
      /unknown keys source_revision/,
    ],
    [
      "missing supported_phases",
      { $schema_version: 1, domains: ["core"], guides: {}, protocols: {} },
      /"supported_phases" must be a non-empty array/,
    ],
    [
      "invalid phase name",
      { $schema_version: 1, domains: ["core"], supported_phases: ["Bad_Phase"], guides: {}, protocols: {} },
      /phase name must match/,
    ],
    [
      "duplicate phase name",
      { $schema_version: 1, domains: ["core"], supported_phases: ["pi", "pi"], guides: {}, protocols: {} },
      /duplicate phase name "pi"/,
    ],
    [
      "unsupported schema version",
      { $schema_version: 2, domains: ["core"], supported_phases: ["implementation"], guides: {}, protocols: {} },
      /\$schema_version.*integer 1/,
    ],
    [
      "path traversal",
      {
        $schema_version: 1,
        domains: ["core"],
        supported_phases: ["implementation"],
        guides: { core: [{ path: "source:../secret.md", when: "bad" }] },
        protocols: {},
      },
      /path traversal/,
    ],
    [
      "windows backslash",
      {
        $schema_version: 1,
        domains: ["core"],
        supported_phases: ["implementation"],
        guides: { core: [{ path: "source:guides\\core\\quality.md", when: "bad" }] },
        protocols: {},
      },
      /forward slashes/,
    ],
    [
      "missing target file",
      {
        $schema_version: 1,
        domains: ["core"],
        supported_phases: ["implementation"],
        guides: { core: [{ path: "source:guides/core/missing.md", when: "bad" }] },
        protocols: {},
      },
      /target file does not exist/,
    ],
    [
      "local prefix in standard guides",
      {
        $schema_version: 1,
        domains: ["core"],
        supported_phases: ["implementation"],
        guides: { core: [{ path: "local:docs/local.md", when: "bad" }] },
        protocols: {},
      },
      /prefix "local:" is not allowed/,
    ],
  ];

  for (const [label, payload, expected] of cases) {
    await writeFiles(project, { ".agents/t-tools.json": JSON.stringify(payload) });
    await assert.rejects(loadProjectConfig(project, source), expected, `case: ${label}`);
  }
});

test("this repository uses .agents/t-tools.json and has no legacy routing copies", async () => {
  const raw = JSON.parse(await readFile(join(packageRoot, ".agents", "t-tools.json"), "utf8"));
  assert.equal(raw.$schema_version, 1);
  assert.deepEqual(raw.domains, ["core", "product"]);
  assert.deepEqual(raw.supported_phases, ["pi"]);

  for (const legacy of [".agents/skills/t-tool/SKILL.md", ".claude/skills/t-tool/SKILL.md", ".agents/guides/index.md"]) {
    await assert.rejects(access(join(packageRoot, legacy)), { code: "ENOENT" }, `legacy artifact should be removed: ${legacy}`);
  }

  let source;
  try {
    source = await resolveSource(packageRoot);
  } catch {
    return;
  }
  const resolved = await loadProjectConfig(packageRoot, source.root);
  assert.ok(resolved);
  assert.deepEqual(resolved.warnings, []);
});
