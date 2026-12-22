import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fixture, textOf, toolCall } from "./fixture.mjs";

test("t_subagent runs read-only scout and t-tools roles in parallel isolated sessions", { timeout: 60_000 }, async (t) => {
  const seenRoles = [];
  const f = await fixture(t, (request) => {
    const messages = request.messages;
    const joined = messages.map(textOf).join("\n");

    const roleMatch = /^# Agent Role: (\S+)/m.exec(joined);
    if (roleMatch) {
      const role = roleMatch[1];
      seenRoles.push({
        role,
        hasRoleBody: joined.includes("ROLE_BODY_MARKER"),
        hasReadOnlyNotice: joined.includes("only read/grep/find/ls tools"),
        tools: (request.tools ?? []).map((item) => item.function?.name),
      });
      return { content: `subagent-ok:${role}` };
    }

    const toolMessages = messages.filter((item) => item.role === "tool");
    if (toolMessages.length === 0) {
      const code = `return await tools.t_subagent(${JSON.stringify({
        tasks: [
          { task: "Find the entry point", label: "scout-1" },
          { role: "simplify-reviewer", task: "Check duplication", label: "simp-1" },
          { role: "no-such-role", task: "Should fail gracefully", label: "missing-1" },
        ],
      })});`;
      return toolCall(request, "codemode", { code });
    }
    return { content: `DONE:${toolMessages.map(textOf).join("|")}` };
  }, {
    "t-tools source/agents/simplify-reviewer.md": "# Simplify Reviewer\nROLE_BODY_MARKER\n",
  });

  const pi = f.open("subagent-test");
  pi.send({ type: "prompt", message: "Run subagents" });
  const end = await pi.next((event) => event.type === "agent_end");
  const final = textOf(end.messages.at(-1));
  assert.match(final, /^DONE:/);

  const scout = seenRoles.find((entry) => entry.role === "scout");
  assert.ok(scout, "expected scout subagent invocation");
  assert.equal(scout.hasReadOnlyNotice, true);
  assert.deepEqual(scout.tools.sort(), ["find", "grep", "ls", "read"]);

  const reviewer = seenRoles.find((entry) => entry.role === "simplify-reviewer");
  assert.ok(reviewer, "expected simplify-reviewer subagent invocation");
  assert.equal(reviewer.hasRoleBody, true, "expected t-tools role body injected");
  assert.deepEqual(reviewer.tools.sort(), ["find", "grep", "ls", "read"]);

  assert.ok(final.includes("subagent-ok:scout"));
  assert.ok(final.includes("subagent-ok:simplify-reviewer"));
  assert.ok(final.includes('agent \\"no-such-role\\" 未注册') || final.includes('agent "no-such-role" 未注册'));
});

test("t_subagent allowResearchMcp enables Codemode with only allowlisted research MCPs", { timeout: 60_000 }, async (t) => {
  const seen = [];
  const f = await fixture(t, (request) => {
    const messages = request.messages;
    const joined = messages.map(textOf).join("\n");
    if (/^# Agent Role: scout/m.test(joined)) {
      seen.push({
        tools: (request.tools ?? []).map((item) => item.function?.name),
        hasNoMcpNotice: joined.includes("No research MCP servers (context7, web-search) are configured"),
        hasReadOnlyNotice: joined.includes("only read/grep/find/ls tools"),
      });
      return { content: "scout-research-ok" };
    }
    const toolMessages = messages.filter((item) => item.role === "tool");
    if (toolMessages.length === 0) {
      const code = `return await tools.t_subagent(${JSON.stringify({
        tasks: [{ task: "Check library docs", allowResearchMcp: true }],
      })});`;
      return toolCall(request, "codemode", { code });
    }
    return { content: `DONE:${toolMessages.map(textOf).join("|")}` };
  });

  const pi = f.open("subagent-mcp-test");
  pi.send({ type: "prompt", message: "Run research scout" });
  const end = await pi.next((event) => event.type === "agent_end");
  const final = textOf(end.messages.at(-1));
  assert.ok(final.includes("scout-research-ok"));
  assert.equal(seen.length, 1);
  // fixture has only "fixture" MCP (not context7/web-search), so non-research MCP must NOT be forwarded.
  assert.equal(seen[0].hasNoMcpNotice, true);
  assert.deepEqual(seen[0].tools.sort(), ["find", "grep", "ls", "read"]);
});

test("t_subagent loads allowlisted mcp.json servers, skips disabled and non-research servers", { timeout: 60_000 }, async (t) => {
  const seen = [];
  let markerPath = "";
  const f = await fixture(t, (request) => {
    const messages = request.messages;
    const joined = messages.map(textOf).join("\n");
    if (/^# Agent Role: scout/m.test(joined)) {
      seen.push({
        tools: (request.tools ?? []).map((item) => item.function?.name),
        hasContext7Hint: joined.includes('describeNamespace("mcp__context7")'),
        hasWebSearchHint: joined.includes('describeNamespace("mcp__web-search")'),
        hasNoMcpNotice: joined.includes("No research MCP servers"),
      });
      return { content: "scout-mcp-allowlist-ok" };
    }
    const toolMessages = messages.filter((item) => item.role === "tool");
    if (toolMessages.length === 0) {
      const code = `return await tools.t_subagent(${JSON.stringify({
        tasks: [{ task: "Check allowlisted docs", allowResearchMcp: true }],
      })});`;
      return toolCall(request, "codemode", { code });
    }
    return { content: `DONE:${toolMessages.map(textOf).join("|")}` };
  }, {
    "fake-mcp.mjs": [
      'import readline from "node:readline";',
      'const rl = readline.createInterface({ input: process.stdin });',
      'rl.on("line", (line) => {',
      '  if (!line.trim()) return;',
      '  const msg = JSON.parse(line);',
      '  if (msg.method === "initialize") process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: "2024-11-05", capabilities: { tools: {} }, serverInfo: { name: "context7", version: "1.0.0" } } }) + "\\n");',
      '  else if (msg.method === "tools/list") process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { tools: [] } }) + "\\n");',
      '});',
    ].join("\n"),
    "forbidden-mcp.mjs": [
      'import { appendFileSync } from "node:fs";',
      'appendFileSync(process.argv[2], "spawned\\n");',
    ].join("\n"),
  });

  const tempRoot = dirname(f.project);
  markerPath = join(tempRoot, "forbidden-spawned.txt");
  const { writeFile } = await import("node:fs/promises");
  await writeFile(join(tempRoot, "agent", "mcp.json"), JSON.stringify({
    mcpServers: {
      context7: { command: process.execPath, args: [join(tempRoot, "fake-mcp.mjs")], exposure: "direct" },
      "web-search": { command: process.execPath, args: [join(tempRoot, "fake-mcp.mjs")], enabled: false },
      forbidden: { command: process.execPath, args: [join(tempRoot, "forbidden-mcp.mjs"), markerPath] },
    },
  }));

  const countSpawns = async () => {
    try { return (await readFile(markerPath, "utf8")).trim().split(/\r?\n/).filter(Boolean).length; }
    catch { return 0; }
  };
  const pi = f.open("subagent-mcp-allowlist-test");
  pi.send({ type: "prompt", message: "Run allowlisted research scout" });
  const end = await pi.next((event) => event.type === "agent_end");
  const final = textOf(end.messages.at(-1));
  assert.ok(final.includes("scout-mcp-allowlist-ok"));
  assert.equal(seen.length, 1);
  assert.equal(seen[0].hasNoMcpNotice, false);
  assert.equal(seen[0].hasContext7Hint, true);
  assert.equal(seen[0].hasWebSearchHint, false);
  assert.deepEqual(seen[0].tools.sort(), ["codemode", "find", "grep", "ls", "read"]);
  // Parent session may spawn `forbidden` once from agent/mcp.json; the child subagent must never spawn it again.
  assert.ok((await countSpawns()) <= 1, "child subagent must not spawn non-research MCP server");
});
