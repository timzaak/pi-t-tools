import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { once } from "node:events";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { openPiClient, packageRoot } from "./pi-rpc.mjs";

export const defaultProjectConfig = JSON.stringify({
  $schema_version: 1,
  domains: ["core"],
  supported_phases: ["implementation", "pi", "web-demo"],
  guides: {},
  protocols: {},
});

export function codeWrite(path, content) {
  return `await tools.write(${JSON.stringify({ path, content })});`;
}

export function textOf(message) {
  if (typeof message.content === "string") return message.content;
  return message.content?.map((part) => part.text ?? "").join("\n") ?? "";
}

export function toolCall(request, name, input) {
  const id = `fixture-${request.messages.length}`;
  return { tool_calls: [{ index: 0, id, type: "function", function: { name, arguments: JSON.stringify(input) } }] };
}

// Stage-turn slice shared by the RPC tests: the last stage/role prompt and the tool results after it.
// Each entry passes its own marker so its turns never parse as another entry's prompts.
export function stageTurn(request, marker) {
  const messages = request.messages;
  const start = messages.map(textOf).findLastIndex((text) =>
    text.includes(marker) || text.includes("# Agent Role:"));
  return {
    prompt: textOf(messages[start]),
    results: messages.slice(start + 1).filter((item) => item.role === "tool").map(textOf),
  };
}

/** The quality review role announced in a stage prompt, if any. */
export const qualityRoleOf = (prompt) => /^# Agent Role: (simplify-reviewer|review-finder|review-verifier)/.exec(prompt)?.[1];

function sendModelResponse(res, delta, model = "workflow-test") {
  const metadata = { id: "fixture", object: "chat.completion.chunk", model };
  res.writeHead(200, { "Content-Type": "text/event-stream" });
  const chunks = [[{ role: "assistant", ...delta }, null], [{}, delta.tool_calls ? "tool_calls" : "stop"]];
  for (const [change, finish] of chunks) {
    // The closing chunk carries usage so per-stage token accounting has deterministic data to sum.
    const usage = finish ? { prompt_tokens: 100, completion_tokens: 50, total_tokens: 150 } : undefined;
    res.write(`data: ${JSON.stringify({
      ...metadata, choices: [{ index: 0, delta: change, finish_reason: finish }], ...(usage ? { usage } : {}),
    })}\n\n`);
  }
  res.end("data: [DONE]\n\n");
}

function openPi(project, agent, sessionId) {
  return openPiClient({
    cwd: project,
    env: { PI_CODING_AGENT_DIR: agent },
    args: ["--session-id", sessionId, "--provider", "fixture", "--model", "workflow-test"],
  });
}

export const isUI = (method) => (event) => event.type === "extension_ui_request" && event.method === method;
export const notice = (text) => (event) => isUI("notify")(event) && event.message.includes(text);

export function qualitySubmit(request, role, prompt) {
  const angle = prompt.split("Handoff:\n").at(-1);
  const answer = role === "simplify-reviewer" ? { angle, findings: [] }
    : role === "review-finder" ? { angle, candidates: [] } : { results: [], unverified: [] };
  return toolCall(request, "workflow_submit", answer);
}

export function git(cwd, ...args) {
  return execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
}

export function recordUsed(used, key, value) {
  if (key in used) assert.equal(used[key], value, `${key} switched models mid-run`);
  else used[key] = value;
}

/** Real-Pi fixture: fake t-tools source with push.py, fake OpenAI-compatible model server, bare remote. */
export async function fixture(t, model, extraFiles = {}, options = {}) {
  const temp = await mkdtemp(join(tmpdir(), "pi-workflow-"));
  const project = join(temp, "project");
  const source = join(temp, "t-tools source");
  const agent = join(temp, "agent");
  const remote = join(temp, "remote.git");
  const children = [];
  const modelFailures = [];
  const server = createServer(async (req, res) => {
    try {
      let body = "";
      for await (const chunk of req) body += chunk;
      const request = JSON.parse(body);
      sendModelResponse(res, model(request), request.model);
    } catch (error) {
      modelFailures.push(error);
      res.writeHead(400).end(String(error));
    }
  });
  server.listen(0, "127.0.0.1");
  t.after(async () => {
    for (const child of children) await child.close();
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
    await rm(temp, { recursive: true, force: true });
    assert.deepEqual(modelFailures, []);
  });
  await once(server, "listening");
  const files = {
    "project/.pi/settings.json": JSON.stringify({ packages: [packageRoot], defaultTools: ["+codemode"], codemode: { mode: "only" } }),
    "project/.pi/mcp.json": JSON.stringify({ mcpServers: {
      fixture: { command: process.execPath, args: [join(temp, "fixture-mcp.mjs")], exposure: "codemode" },
    } }),
    "fixture-mcp.mjs": [
      'import { createInterface } from "node:readline";',
      'for await (const line of createInterface({ input: process.stdin })) {',
      '  const request = JSON.parse(line);',
      '  if (request.id === undefined) continue;',
      '  const result = request.method === "initialize"',
      '    ? { protocolVersion: request.params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: "fixture", version: "1" } }',
      '    : request.method === "tools/list"',
      '      ? { tools: [{ name: "proof", inputSchema: { type: "object", properties: {} } }] }',
      '      : { content: [{ type: "text", text: "isolated MCP proof" }] };',
      '  console.log(JSON.stringify({ jsonrpc: "2.0", id: request.id, result }));',
      '}',
    ].join("\n"),
    "project/.agents/t-tools-source.json": JSON.stringify({ root: source, ...options.source }),
    "project/.agents/t-tools.json": defaultProjectConfig,
    "project/.gitignore": ".ai/\n.pi/\n.agents/\n",
    "project/app.txt": "initial\n",
    "t-tools source/README.md": "# t-tools smoke fixture",
    "t-tools source/agents/project-accept.md": "# Review implementation evidence",
    "t-tools source/agents/web-demo-accept.md": "# Review demo evidence",
    "t-tools source/agents/project-design.md": "# Design only the selected module",
    "t-tools source/agents/pi-design.md": "# Design pi module",
    "t-tools source/agents/simplify-reviewer.md": "# Review the specified cleanup angle",
    "t-tools source/agents/review-finder.md": "# Find correctness candidates",
    "t-tools source/agents/review-verifier.md": "# Verify the candidate batch",
    "t-tools source/scripts/push.py": [
      "import argparse, hashlib, json, subprocess",
      "from pathlib import Path",
      "REPO_ROOT = Path.cwd()",
      "def git(*args):",
      "    return subprocess.check_output(['git', *args], text=True).strip()",
      "def worktree_fingerprint():",
      "    h = hashlib.sha256()",
      "    for name in sorted(p.relative_to(REPO_ROOT).as_posix() for p in REPO_ROOT.rglob('*') if p.is_file() and not any(part in {'.git', '.ai', '.pi', '.agents'} for part in p.relative_to(REPO_ROOT).parts)):",
      "        h.update(name.encode()); h.update(b'\\0'); h.update((REPO_ROOT / name).read_bytes()); h.update(b'\\0')",
      "    return 'sha256:' + h.hexdigest()",
      "if __name__ == '__main__':",
      "    parser = argparse.ArgumentParser()",
      "    parser.add_argument('--ci-session', required=True)",
      "    parser.add_argument('--message', required=True)",
      "    args = parser.parse_args()",
      "    record_path = Path(git('rev-parse', '--git-path', f't-tools-push-ci/{args.ci_session}-push.json'))",
      "    record_path.parent.mkdir(parents=True, exist_ok=True)",
      "    if record_path.is_file():",
      "        record = json.loads(record_path.read_text())",
      "    else:",
      "        git('add', '-A')",
      "        base = git('rev-parse', 'HEAD')",
      "        if git('status', '--porcelain'):",
      "            git('commit', '-m', args.message)",
      "        record = dict(status='pending', base_head=base, commit=git('rev-parse', 'HEAD'), fingerprint=worktree_fingerprint())",
      "        record_path.write_text(json.dumps(record))",
      "        if 'interrupt-once' in args.message:",
      "            raise SystemExit('fixture push interrupted after commit')",
      "    git('push', 'origin', f'{record[\"commit\"]}:refs/heads/main')",
      "    assert git('ls-remote', 'origin', 'refs/heads/main').split()[0] == record['commit']",
      "    record['status'] = 'completed'",
      "    record_path.write_text(json.dumps(record))",
    ].join("\n"),
    "t-tools source/scripts/check-decision-closure.py": "import pathlib, sys\nassert pathlib.Path(sys.argv[1]).is_file()\n",
    "t-tools source/scripts/check-design.py": [
      "import json, pathlib, sys",
      'assert "--require-complete" in sys.argv',
      'document = pathlib.Path(sys.argv[1])',
      'assert document.read_text(encoding="utf-8").strip() == "Design complete", "fixture design incomplete"',
      'print(json.dumps({"status":"passed","design_documents":[document.as_posix()]}))',
    ].join("\n"),
    "agent/models.json": JSON.stringify({
      providers: { fixture: {
        baseUrl: `http://127.0.0.1:${server.address().port}/v1`, api: "openai-completions",
        apiKey: "fixture", models: (options.modelIds ?? ["workflow-test"]).map((id) => ({ id })),
      } },
    }),
    ...extraFiles,
  };
  for (const skill of ["t-decision", "t-tech-research", "t-prd", "t-design", "t-super-run", "t-simplify", "t-review", "t-push"]) {
    files[`t-tools source/skills/${skill}/SKILL.md`] = `# Fixture for ${skill}`;
  }
  for (const [path, content] of Object.entries(files)) {
    const file = join(temp, path);
    await mkdir(dirname(file), { recursive: true });
    await writeFile(file, content);
  }
  git(temp, "init", "--bare", remote);
  git(project, "init", "-b", "main");
  git(project, "config", "user.email", "workflow@example.test");
  git(project, "config", "user.name", "Workflow Test");
  git(project, "add", ".");
  git(project, "commit", "-m", "fixture baseline");
  git(project, "remote", "add", "origin", remote);
  git(project, "push", "-u", "origin", "main");
  return {
    project,
    open(sessionId = "workflow-test") {
      const child = openPi(project, agent, sessionId);
      children.push(child);
      return child;
    },
  };
}
