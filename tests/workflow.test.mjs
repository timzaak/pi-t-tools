import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { checkQualityReport } from "../extensions/workflow-delivery.ts";
import { checkDeliveryPhase, inferAdoption, loadPhaseCatalog, validateActivePhases } from "../extensions/workflow-gates.ts";
import { readModelConfig, resolveReference, selectModel, validateModelConfig } from "../extensions/workflow-models.ts";
import { summarizeToolCall } from "../extensions/workflow-progress.ts";
import { addStageUsage, formatTokens, formatUsageSummary, messageUsage, toStageUsage } from "../extensions/workflow-usage.ts";
import { openPiClient, packageRoot } from "./pi-rpc.mjs";

const checkpoint = 'return await tools.workflow_checkpoint({outcome:"completed"});';

const generalProtocol = [
  "# Task Phase Execution Contract",
  "## Phases",
  "`supported_phases` 为 `implementation`, `web-demo`, `pi`。默认顺序为 `implementation -> pi -> web-demo`，不适用项跳过。pi 没有 Demo 阶段，运行时冒烟证据由 pi 阶段的 dev/accept 记录。",
  "## Role Mapping",
  "| phase | dev | test（按需） | accept |",
  "| --- | --- | --- | --- |",
  "| implementation | project-dev | project-test | project-accept |",
  "| pi | pi-dev | pi-test | pi-accept |",
  "| web-demo | web-demo-dev | 不适用 | web-demo-accept |",
].join("\n");

const multiStackProtocol = [
  "# Task Phase Execution Contract",
  "## Phases",
  "`supported_phases` 为 `backend`, `frontend`, `extension`, `miniapp`, `flutter`, `shopify-app`, `shopify-extension`, `web-demo`, `extension-demo`, `flutter-demo`。其中 Demo 阶段为 `web-demo`, `extension-demo`, `flutter-demo`，其余为实现阶段。",
  "## Role Mapping",
  "| phase | dev | test（按需） | accept |",
  "| --- | --- | --- | --- |",
  "| backend | backend-dev | backend-test | backend-accept |",
  "| frontend | frontend-dev | frontend-test | frontend-accept |",
  "| extension | extension-dev | extension-test | extension-accept |",
  "| miniapp | miniapp-dev | miniapp-test | miniapp-accept |",
  "| flutter | flutter-dev | flutter-test | flutter-accept |",
  "| shopify-app / shopify-extension | shopify-dev | shopify-test | shopify-accept |",
  "| web-demo | web-demo-dev | 不适用 | web-demo-accept |",
  "| extension-demo | extension-demo-dev | 不适用 | extension-demo-accept |",
  "| flutter-demo | flutter-demo-dev | 不适用 | flutter-demo-accept |",
].join("\n");

function codeWrite(path, content) {
  return `await tools.write(${JSON.stringify({ path, content })});`;
}

function textOf(message) {
  if (typeof message.content === "string") return message.content;
  return message.content?.map((part) => part.text ?? "").join("\n") ?? "";
}

function toolCall(request, name, input) {
  const id = `fixture-${request.messages.length}`;
  return { tool_calls: [{ index: 0, id, type: "function", function: { name, arguments: JSON.stringify(input) } }] };
}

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

function git(cwd, ...args) {
  return execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
}

function recordUsed(used, key, value) {
  if (key in used) assert.equal(used[key], value, `${key} switched models mid-run`);
  else used[key] = value;
}

function stageTurn(request, id) {
  const messages = request.messages;
  const start = messages.map(textOf).findLastIndex((text) =>
    text.includes(`Workflow ${id}, stage `) || text.includes("# Agent Role:"));
  return {
    prompt: textOf(messages[start]),
    results: messages.slice(start + 1).filter((item) => item.role === "tool").map(textOf),
  };
}

// Settled gate turns only echo the gate outcome; active turns return the parsed stage prompt.
function activeStage(request, id) {
  const { prompt, results } = stageTurn(request, id);
  const last = results.at(-1) ?? "";
  if (last.includes("Gate passed") || last.includes("Script failed") || last.includes("Workflow paused")) return undefined;
  const stage = /stage ([a-z-]+)\./.exec(prompt)?.[1];
  assert.ok(stage, prompt);
  return { prompt, results, stage };
}

function recordedGoal(prompt) {
  return JSON.parse(/User goal: (".*?")\./.exec(prompt)[1]);
}

function qualitySubmit(request, role, prompt) {
  const angle = prompt.split("Handoff:\n").at(-1);
  const answer = role === "simplify-reviewer" ? { angle, findings: [] }
    : role === "review-finder" ? { angle, candidates: [] } : { results: [], unverified: [] };
  return toolCall(request, "workflow_submit", answer);
}

async function fixture(t, model, extraFiles = {}, options = {}) {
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
    "project/.gitignore": ".ai/\n.pi/\n.agents/\n",
    "project/app.txt": "initial\n",
    "t-tools source/.claude-plugin/plugin.json": '{"name":"t-tools"}',
    "t-tools source/README.md": "# t-tools smoke fixture",
    "t-tools source/protocols/task-phase-execution.md": generalProtocol,
    "t-tools source/protocols/agent-task-output-contract.md": JSON.stringify({
      task_completion: { change_scope: { implementation: false, web_demo: false, pi: false } },
    }),
    "t-tools source/agents/project-accept.md": "# Review implementation evidence",
    "t-tools source/agents/pi-accept.md": "# Review pi evidence",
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

const isUI = (method) => (event) => event.type === "extension_ui_request" && event.method === method;
const notice = (text) => (event) => isUI("notify")(event) && event.message.includes(text);

test("real Pi isolates stages, resumes questions and interrupted push, and runs simplify+push for Demo", { timeout: 90_000 }, async (t) => {
  const stages = [];
  const answers = [];
  let reviewCount = 0;
  let designRuns = 0;
  let implementationRuns = 0;
  let moduleRuns = 0;
  let simplifyRuns = 0;
  let correctnessRuns = 0;
  let pushBatches = 0;
  const qualityRoles = [];
  const stageModels = {};
  const roleModels = {};
  let implementationReport;
  const id = "smoke";
  let modelRequests = 0;
  const project = await fixture(t, (request) => {
    modelRequests += 1;
    const { prompt, results } = stageTurn(request, id);
    const messages = request.messages;
    assert.equal(messages.filter((item) => item.role === "user").length, 1, "only the active session's prompt reaches the model");
    const qualityRole = /^# Agent Role: (simplify-reviewer|review-finder|review-verifier)/.exec(prompt)?.[1];
    if (qualityRole) {
      qualityRoles.push(qualityRole);
      recordUsed(roleModels, qualityRole, request.model);
      return qualitySubmit(request, qualityRole, prompt);
    }
    if (prompt.includes("# Agent Role: project-design")) {
      moduleRuns += 1;
      recordUsed(roleModels, "design", request.model);
      assert.deepEqual(request.tools.map((tool) => tool.function.name).sort(), ["find", "grep", "ls", "read", "workflow_submit"]);
      return toolCall(request, "workflow_submit", {
        document: "Isolated module draft",
        task_completion: { status: "success", summary: "Designed the module" },
        design_result: {
          doc_path: ".ai/design/smoke/module.md", decisions_applied: [], needs_user_answer: [],
          contract_summary: [], contract_dependencies: [],
          self_check: { template_complete: true, paths_verified: true, unresolved_placeholders: 0 },
        },
      });
    }
    if (prompt.includes("# Agent Role:")) {
      assert.deepEqual(request.tools.map((tool) => tool.function.name).sort(), ["find", "grep", "ls", "read", "workflow_submit"]);
      assert.ok(!messages.some((item) => textOf(item).includes("Latest user decision")));
      recordUsed(roleModels, "accept", request.model);
      if (!results.length) return toolCall(request, "read", { path: ".ai/check.log" });
      assert.match(results.at(-1), /raw verification evidence/);
      const rejected = ++reviewCount === 1;
      return toolCall(request, "workflow_submit", {
        report: rejected ? "# Rejected fixture report" : "# Accepted fixture report",
        task_completion: {
          summary: "Reviewed the raw log", status: rejected ? "failed" : "success",
          acceptance_result: rejected ? "REJECTED" : "ACCEPTED",
          gates: [{ name: "Tests", result: rejected ? "failed" : "passed", evidence: [".ai/check.log"],
            ...(rejected ? { reason: "Fix the first implementation" } : {}) }],
          findings: [], pending_verification: [],
        },
      });
    }
    const stage = /stage ([a-z-]+)\./.exec(prompt)?.[1];
    assert.ok(stage, prompt);
    recordUsed(stageModels, stage, request.model);
    if (!results.length) stages.push(stage);
    assert.deepEqual(request.tools.map((tool) => tool.function.name), ["codemode"]);
    const last = results.at(-1) ?? "";
    if (last.includes("Gate passed") || last.includes("Script failed") || last.includes("Workflow paused")) return { content: "Stage turn finished." };
    let script;
    switch (stage) {
      case "decision":
        if (!prompt.includes("Latest user decision") && !results.length) {
          script = 'return await tools.workflow_ask({question:"Which scope?",options:["Small","Large"]});';
        } else if (!results.length) {
          script = 'await describeNamespace("mcp__fixture"); return await tools.mcp__fixture__proof({});';
        } else {
          assert.match(prompt, /custom scope/);
          assert.match(last, /isolated MCP proof/);
          answers.push("custom scope");
          script = codeWrite(".ai/decision/smoke.md", "- **结论**: Proceed") +
            codeWrite(".ai/decision-log/smoke.md", "Scope: custom scope") + checkpoint;
        }
        break;
      case "prd":
        assert.doesNotMatch(prompt, /custom scope|Latest user decision/);
        if (!results.length) {
          script = 'return await tools.workflow_ask({question:"Which audience?",options:["Internal","Public"]});';
        } else {
          assert.match(last, /Internal/);
          answers.push("Internal");
          script = codeWrite(".ai/prd/core/smoke.md", "# Confirmed PRD") + checkpoint;
        }
        break;
      case "design":
        if (!results.length) {
          designRuns += 1;
          script = designRuns === 1 ? checkpoint :
            'return await tools.workflow_agent({kind:"design",module:"module",handoff:"Draft the module."});';
        } else {
          assert.match(last, /Isolated module draft/);
          script = codeWrite(".ai/design/smoke/module.md", "Isolated module draft") +
            codeWrite(".ai/design/smoke.md", "Design complete") +
            'return await tools.workflow_checkpoint({outcome:"completed", phases:["implementation","web-demo"]});';
        }
        break;
      case "implementation":
      case "web-demo": {
        if (!results.length) {
          if (stage === "implementation") implementationRuns += 1;
          script = (stage === "implementation" ? codeWrite("app.txt", "initial implementation")
            : stage === "web-demo" ? codeWrite("demo.spec.ts", "demo test") : "") +
            codeWrite(".ai/check.log", "raw verification evidence") +
            'return await tools.workflow_agent({kind:"accept",handoff:"Check .ai/check.log and the design."});';
          break;
        }
        const report = last.match(/\.ai\/quality\/[\w.-]+\.md/)?.[0];
        assert.ok(report, last);
        const phase = (path) => ({
          status: "completed", tasks: {
            dev: { status: "completed", evidence: [".ai/check.log"] },
            accept: { status: "completed", evidence: [path] },
          },
        });
        if (stage !== "web-demo") implementationReport = report;
        const state = {
          feature: id, current_phase: null, active_phases: ["implementation", "web-demo"],
          sources: { design: { documents: [".ai/design/smoke.md"] } },
          phases: { implementation: phase(implementationReport), ...(stage === "web-demo" ? { "web-demo": phase(report) } : {}) },
        };
        script = codeWrite(".ai/super-run/smoke/.state.json", JSON.stringify(state)) + checkpoint;
        break;
      }
      case "simplify": {
        if (!results.length) {
          simplifyRuns += 1;
          const tasks = ["Reuse", "Simplification", "Efficiency", "Altitude"].map((handoff) => ({ role: "simplify-reviewer", handoff }));
          script = `return await tools.workflow_review_agents(${JSON.stringify({ tasks })});`;
          break;
        }
        assert.match(last, /Altitude/);
        const report = `.ai/quality/simplify-20261201-00000${simplifyRuns}.md`;
        const edit = simplifyRuns === 1 ? codeWrite("app.txt", "simplified change") : "";
        script = edit + codeWrite(report, "## 结论\nSimplified changes") +
          `return await tools.workflow_checkpoint({outcome:"completed", report:${JSON.stringify(report)}});`;
        break;
      }
      case "review": {
        assert.match(prompt, /"--fix"/);
        if (!results.length) {
          correctnessRuns++;
          const tasks = ["A", "B", "C"].map((handoff) => ({ role: "review-finder", handoff }));
          script = `return await tools.workflow_review_agents(${JSON.stringify({ tasks })});`;
          break;
        }
        if (results.length === 1) {
          script = 'return await tools.workflow_review_agents({tasks:[{role:"review-verifier",handoff:"Independent verification batch"}]});';
          break;
        }
        if (last.includes("unresolved fixes")) return { content: "Review work remains pending." };
        const report = ".ai/quality/review-20261201-000000.md";
        const fixes = correctnessRuns === 1 ? "- R1 | app.txt:1 | pending | Needs another check" : "None";
        script = codeWrite(report, `## 结论\nReview complete\n\n## Fixes\n${fixes}`) +
          `return await tools.workflow_checkpoint({outcome:"completed", report:${JSON.stringify(report)}});`;
        break;
      }
      case "push":
        assert.match(prompt, /Use this argument string: ""/);
        if (!results.length) {
          pushBatches += 1;
          const msg = pushBatches <= 2 ? "feat: implement fixture change (interrupt-once)" : "test: add web demo";
          script = `return await tools.workflow_push({message:${JSON.stringify(msg)}});`;
        } else if (last.includes("fixture push interrupted")) {
          script = 'return await tools.workflow_checkpoint({outcome:"blocked",reason:"fixture push interrupted after commit"});';
        } else {
          assert.match(last, /confirmed remote commit/);
          script = checkpoint;
        }
        break;
      default:
        throw new Error(`Unexpected stage: ${stage}`);
    }
    return toolCall(request, "codemode", { code: script });
  }, {}, {
    modelIds: ["workflow-test", "workflow-strong"],
    source: { models: {
      default: "fixture/workflow-strong",
      stages: { decision: "fixture/workflow-test", design: "fixture/workflow-strong:low" },
      roles: { "simplify-reviewer": "fixture/workflow-test" },
    } },
  });

  let client = project.open();
  client.send({ type: "prompt", message: "/workflow smoke Add a small change" });
  let dialog = await client.next(isUI("select"));
  assert.equal(dialog.title, "Which scope?");
  client.send({ type: "extension_ui_response", id: dialog.id, cancelled: true });
  await client.next(notice("Unanswered"));
  await client.close();

  client = project.open();
  client.send({ type: "prompt", message: "/workflow smoke" });
  dialog = await client.next(isUI("select"));
  assert.equal(dialog.title, "Which scope?");
  client.send({ type: "extension_ui_response", id: dialog.id, value: dialog.options.at(-1) });
  const input = await client.next(isUI("input"));
  client.send({ type: "extension_ui_response", id: input.id, value: "custom scope" });
  dialog = await client.next(isUI("select"));
  assert.equal(dialog.title, "Which audience?");
  client.send({ type: "extension_ui_response", id: dialog.id, value: dialog.options[0] });
  await client.next(notice("paused at design"));
  client.send({ type: "prompt", message: "/workflow smoke" });
  await client.next(notice("paused at implementation"));
  client.send({ type: "prompt", message: "/workflow smoke" });
  await client.next(notice("unresolved fixes"));
  assert.equal(git(project.project, "rev-list", "--count", "HEAD"), "1");
  client.send({ type: "prompt", message: "/workflow smoke" });
  await client.next(notice("paused at push"));
  assert.equal(git(project.project, "rev-list", "--count", "HEAD"), "2");
  assert.notEqual(git(project.project, "rev-parse", "HEAD"), git(project.project, "rev-parse", "origin/main"));
  await client.close();
  client = project.open();
  client.send({ type: "prompt", message: "/workflow smoke" });
  const finished = await client.next(notice("passed local acceptance"));
  assert.ok(finished.message.includes(` and pushed ${git(project.project, "rev-parse", "HEAD")}.`), finished.message);
  // Every fixture response reports 150 tokens, so the completion notice totals every child-session request.
  assert.ok(finished.message.includes(`total ${formatTokens(modelRequests * 150)}/$0.00.`), finished.message);
  assert.match(finished.message, /Usage: decision \d+(\.\d+)?[kM]?\/\$0\.00/);

  assert.deepEqual(answers, ["custom scope", "Internal"]);
  assert.deepEqual(stageModels, {
    decision: "workflow-test", prd: "workflow-strong", design: "workflow-strong", implementation: "workflow-strong",
    simplify: "workflow-strong", review: "workflow-strong", push: "workflow-strong",
    "web-demo": "workflow-strong",
  });
  assert.deepEqual(roleModels, {
    design: "workflow-strong", accept: "workflow-strong", "simplify-reviewer": "workflow-test",
    "review-finder": "workflow-strong", "review-verifier": "workflow-strong",
  });
  assert.deepEqual(stages, [
    "decision", "decision", "prd", "design", "design",
    "implementation", "implementation", "simplify", "review", "review", "push", "push",
    "web-demo", "simplify", "push",
  ]);
  assert.equal(reviewCount, 3);
  assert.equal(moduleRuns, 1);
  assert.equal(implementationRuns, 2);
  assert.equal(qualityRoles.filter((role) => role === "simplify-reviewer").length, 8);
  assert.equal(qualityRoles.filter((role) => role === "review-finder").length, 6);
  assert.equal(qualityRoles.filter((role) => role === "review-verifier").length, 2);
  assert.equal(git(project.project, "rev-list", "--count", "HEAD"), "3");
  assert.equal(git(project.project, "rev-parse", "HEAD"), git(project.project, "ls-remote", "origin", "refs/heads/main").split(/\s+/)[0]);
  const final = JSON.parse(await readFile(join(project.project, ".ai/super-run/smoke/.state.json"), "utf8"));
  const report = final.phases["web-demo"].tasks.accept.evidence[0];
  assert.equal(await readFile(join(project.project, report), "utf8"), "# Accepted fixture report");
});

test("real Pi steers typed guidance into the running stage and clears it once the stage passes", { timeout: 90_000 }, async (t) => {
  const id = "notes";
  let prdResolve;
  const prdSeen = new Promise((resolve) => { prdResolve = resolve; });
  let steeredSeen = false;
  const project = await fixture(t, (request) => {
    const { prompt, results } = stageTurn(request, id);
    const stage = /stage ([a-z-]+)\./.exec(prompt)?.[1];
    assert.ok(stage, prompt);
    const last = results.at(-1) ?? "";
    if (stage === "decision") {
      if (last.includes("Gate passed") || last.includes("Script failed") || last.includes("Workflow paused")) {
        return { content: "Stage turn finished." };
      }
      if (!results.length) {
        return toolCall(request, "codemode", { code: 'return await tools.workflow_ask({question:"Which scope?",options:["Small","Large"]});' });
      }
      const steered = request.messages.filter((item) => item.role === "user").map(textOf)
        .find((text) => text.includes("User guidance pushed mid-run"));
      assert.ok(steered?.includes("keep the scope minimal"), "the typed guidance reaches the running stage session");
      assert.match(last, /Small/);
      steeredSeen = true;
      return toolCall(request, "codemode", { code:
        codeWrite(".ai/decision/notes.md", "- **结论**: Proceed") +
        codeWrite(".ai/decision-log/notes.md", "Scope: Small") + checkpoint });
    }
    if (stage === "prd") {
      assert.ok(steeredSeen);
      assert.doesNotMatch(prompt, /User guidance queued mid-run/);
      prdResolve();
      return { content: "prd turn without checkpoint" };
    }
    throw new Error(`Unexpected stage: ${stage}`);
  });

  const client = project.open();
  client.send({ type: "prompt", message: `/workflow ${id} Add a small change` });
  const dialog = await client.next(isUI("select"));
  assert.equal(dialog.title, "Which scope?");
  // Queue the note while the stage session waits inside workflow_ask so the steer lands before the next model call.
  client.send({ type: "prompt", message: "keep the scope minimal" });
  await client.next(notice("Guidance pushed to stage decision"));
  client.send({ type: "extension_ui_response", id: dialog.id, value: dialog.options[0] });
  await prdSeen;
  await client.next(notice("paused at prd"));
  await client.close();
});

// Artifacts as if decision, PRD and design had run outside Pi (/t-tool or another agent).
const adoptedArtifacts = {
  "project/.ai/decision/smoke.md": "# Decision\n\n- **结论**: Proceed\n",
  "project/.ai/decision-log/smoke.md": "# Ledger\n",
  "project/.ai/prd/core/smoke.md": "# Confirmed PRD\n",
  "project/.ai/design/smoke.md": "Design complete",
};

test("real Pi adopts existing artifacts without a goal and keeps the run resumable", { timeout: 90_000 }, async (t) => {
  const stages = [];
  const goals = [];
  const id = "smoke";
  const project = await fixture(t, (request) => {
    const turn = activeStage(request, id);
    if (!turn) return { content: "Stage turn finished." };
    if (!turn.results.length) {
      stages.push(turn.stage);
      goals.push(recordedGoal(turn.prompt));
    }
    if (turn.stage === "design") {
      return toolCall(request, "codemode", { code: 'return await tools.workflow_checkpoint({outcome:"completed", phases:["implementation"]});' });
    }
    assert.equal(turn.stage, "implementation");
    return toolCall(request, "codemode", { code: 'return await tools.workflow_checkpoint({outcome:"blocked", reason:"fixture pause after adoption"});' });
  }, adoptedArtifacts);

  const client = project.open();
  client.send({ type: "prompt", message: "/workflow smoke" });
  await client.next(notice("adopted at stage design from existing .ai artifacts"));
  await client.next(notice("paused at implementation"));
  client.send({ type: "prompt", message: "/workflow smoke a different goal" });
  await client.next(notice("Resume the saved task with /workflow smoke"));
  await client.close();
  assert.deepEqual(stages, ["design", "implementation"]);
  // The fixture design document has no H1, so the derived goal falls back to the PRD draft heading.
  assert.deepEqual(goals, ["Confirmed PRD", "Confirmed PRD"]);
});

test("real Pi adopts a task at the prd stage when only decision and PRD exist", { timeout: 90_000 }, async (t) => {
  const stages = [];
  const goals = [];
  const id = "smoke";
  const { "project/.ai/design/smoke.md": omitted, ...preadoption } = adoptedArtifacts;
  const project = await fixture(t, (request) => {
    const turn = activeStage(request, id);
    if (!turn) return { content: "Stage turn finished." };
    if (!turn.results.length) {
      stages.push(turn.stage);
      goals.push(recordedGoal(turn.prompt));
    }
    if (turn.stage === "prd") return toolCall(request, "codemode", { code: checkpoint });
    assert.equal(turn.stage, "design");
    return toolCall(request, "codemode", { code: 'return await tools.workflow_checkpoint({outcome:"blocked", reason:"fixture pause at design"});' });
  }, preadoption);

  const client = project.open();
  client.send({ type: "prompt", message: "/workflow smoke" });
  await client.next(notice("adopted at stage prd from existing .ai artifacts"));
  await client.next(notice("paused at design"));
  await client.close();
  assert.deepEqual(stages, ["prd", "design"]);
  assert.deepEqual(goals, ["Confirmed PRD", "Confirmed PRD"]);
});

test("real Pi still requires a goal when no .ai artifacts exist", { timeout: 90_000 }, async (t) => {
  const project = await fixture(t, () => ({ content: "unused" }));
  const client = project.open();
  client.send({ type: "prompt", message: "/workflow smoke" });
  await client.next(notice("Provide a goal for a new workflow"));
  await client.close();
});

test("real Pi prefers an explicit goal when adopting existing artifacts", { timeout: 90_000 }, async (t) => {
  const stages = [];
  const goals = [];
  const id = "smoke";
  const project = await fixture(t, (request) => {
    const turn = activeStage(request, id);
    if (!turn) return { content: "Stage turn finished." };
    assert.equal(turn.stage, "design");
    if (!turn.results.length) {
      stages.push(turn.stage);
      goals.push(recordedGoal(turn.prompt));
    }
    return toolCall(request, "codemode", { code: 'return await tools.workflow_checkpoint({outcome:"blocked", reason:"fixture pause at design"});' });
  }, adoptedArtifacts);

  const client = project.open();
  client.send({ type: "prompt", message: "/workflow smoke Keep the exported columns" });
  await client.next(notice("adopted at stage design from existing .ai artifacts"));
  await client.next(notice("paused at design"));
  await client.close();
  assert.deepEqual(stages, ["design"]);
  assert.deepEqual(goals, ["Keep the exported columns"]);
});

test("real Pi supports dynamic multi-implementation phases and flutter-demo (simplify without review, then push)", { timeout: 90_000 }, async (t) => {
  const stages = [];
  const acceptRoles = [];
  const designRoles = [];
  const reviewSimplifyReports = [];
  let designAttempts = 0;
  let simplifyRuns = 0;
  let reviewRuns = 0;
  let flutterDemoSawUpstream = false;
  const reports = {};
  const id = "flutter-app";
  const activePhases = ["backend", "flutter", "flutter-demo"];
  const project = await fixture(t, (request) => {
    assert.equal(request.model, "workflow-test", "stages inherit the session model without a models config");
    const { prompt, results } = stageTurn(request, id);

    const qualityRole = /^# Agent Role: (simplify-reviewer|review-finder|review-verifier)/.exec(prompt)?.[1];
    if (qualityRole) return qualitySubmit(request, qualityRole, prompt);
    const designRole = /^# Agent Role: ([a-z-]+-design)/.exec(prompt)?.[1];
    if (designRole) {
      designRoles.push(designRole);
      return toolCall(request, "workflow_submit", {
        document: "# Flutter module design",
        task_completion: { status: "success", summary: "Designed flutter module" },
        design_result: {
          doc_path: `.ai/design/${id}/flutter.md`, decisions_applied: [], needs_user_answer: [],
          contract_summary: [], contract_dependencies: [],
          self_check: { template_complete: true, paths_verified: true, unresolved_placeholders: 0 },
        },
      });
    }
    const acceptRole = /^# Agent Role: ([a-z-]+-accept)/.exec(prompt)?.[1];
    if (acceptRole) {
      acceptRoles.push(acceptRole);
      if (acceptRole === "flutter-demo-accept" && prompt.includes("Verify Patrol login flow")) {
        flutterDemoSawUpstream = true;
      }
      const pending = acceptRole === "flutter-accept"
        ? [{ scenario: "Verify Patrol login flow", owner: "flutter-demo-accept", location: "patrol_test/login_test.dart" }]
        : [];
      return toolCall(request, "workflow_submit", {
        report: `# Accepted by ${acceptRole}`,
        task_completion: {
          summary: `Accepted by ${acceptRole}`, status: "success", acceptance_result: "ACCEPTED",
          gates: [{ name: "Checks", result: "passed", evidence: [".ai/check.log"] }],
          findings: [], pending_verification: pending,
        },
      });
    }

    const stage = /stage ([a-z-]+)\./.exec(prompt)?.[1];
    assert.ok(stage, prompt);
    if (!results.length) {
      stages.push(stage);
      if (stage === "review") {
        const simplifyReport = /Preceding simplify report to read before reviewing: "([^"]+)"/.exec(prompt)?.[1];
        if (simplifyReport) reviewSimplifyReports.push(simplifyReport);
      }
    }
    const last = results.at(-1) ?? "";
    if (last.includes("Gate passed") || last.includes("Script failed") || last.includes("Workflow paused")) return { content: "Stage turn finished." };

    let script;
    switch (stage) {
      case "decision":
        script = codeWrite(`.ai/decision/${id}.md`, "- **结论**: Proceed") +
          codeWrite(`.ai/decision-log/${id}.md`, "Confirmed") + checkpoint;
        break;
      case "prd":
        script = codeWrite(`.ai/prd/mobile/${id}.md`, "# Mobile PRD") + checkpoint;
        break;
      case "design":
        if (!results.length) {
          designAttempts += 1;
          script = 'return await tools.workflow_agent({kind:"design",module:"flutter",handoff:"Draft flutter design."});';
        } else if (designAttempts === 1) {
          script = codeWrite(`.ai/design/${id}/flutter.md`, "# Flutter module design") +
            codeWrite(`.ai/design/${id}.md`, "Design complete") +
            'return await tools.workflow_checkpoint({outcome:"completed", phases:["flutter-demo","flutter"]});';
        } else {
          script = `return await tools.workflow_checkpoint({outcome:"completed", phases:${JSON.stringify(activePhases)}});`;
        }
        break;
      case "backend":
      case "flutter":
      case "flutter-demo": {
        const currentPhase = stage;
        if (!results.length) {
          const code = stage === "backend" ? codeWrite("api.txt", "backend v1")
            : stage === "flutter" ? codeWrite("lib.dart", "flutter v1")
              : stage === "flutter-demo" ? codeWrite("patrol_test.dart", "demo v1") : "";
          script = code + codeWrite(".ai/check.log", "passed") +
            `return await tools.workflow_agent({kind:"accept",handoff:"Accept ${currentPhase}."});`;
          break;
        }
        const report = last.match(/\.ai\/quality\/[\w.-]+\.md/)?.[0];
        assert.ok(report, last);
        if (currentPhase === "flutter") {
          assert.match(last, /"flutter":false/);
          assert.match(last, /"flutter_demo":false/);
        }
        reports[currentPhase] = report;
        const phasesObj = {};
        for (const phase of activePhases) {
          if (reports[phase]) {
            phasesObj[phase] = {
              status: "completed",
              tasks: {
                dev: { status: "completed", evidence: [".ai/check.log"] },
                accept: { status: "completed", evidence: [reports[phase]] },
              },
            };
          }
        }
        const state = {
          feature: id, current_phase: null, active_phases: activePhases,
          sources: { design: { documents: [`.ai/design/${id}.md`] } },
          phases: phasesObj,
        };
        script = codeWrite(`.ai/super-run/${id}/.state.json`, JSON.stringify(state)) + checkpoint;
        break;
      }
      case "simplify": {
        if (!results.length) {
          simplifyRuns += 1;
          script = 'return await tools.workflow_review_agents({tasks:[{role:"simplify-reviewer",handoff:"Cleanup"}]});';
          break;
        }
        const report = `.ai/quality/simplify-20261201-10000${simplifyRuns}.md`;
        const edit = simplifyRuns === 2 ? codeWrite("lib.dart", "flutter simplified")
          : simplifyRuns === 3 ? codeWrite("patrol_test.dart", "demo simplified") : "";
        script = edit + codeWrite(report, "## 结论\nCleaned up") +
          `return await tools.workflow_checkpoint({outcome:"completed", report:${JSON.stringify(report)}});`;
        break;
      }
      case "review": {
        if (!results.length) {
          reviewRuns += 1;
          script = 'return await tools.workflow_review_agents({tasks:[{role:"review-finder",handoff:"Check"}]});';
          break;
        }
        if (results.length === 1) {
          script = 'return await tools.workflow_review_agents({tasks:[{role:"review-verifier",handoff:"Verify"}]});';
          break;
        }
        const report = `.ai/quality/review-20261201-10000${reviewRuns}.md`;
        script = codeWrite(report, "## 结论\nReviewed\n\n## Fixes\nNone") +
          `return await tools.workflow_checkpoint({outcome:"completed", report:${JSON.stringify(report)}});`;
        break;
      }
      case "push":
        if (!results.length) script = 'return await tools.workflow_push({message:"feat: deliver batch"});';
        else script = checkpoint;
        break;
      default:
        throw new Error(`Unexpected stage: ${stage}`);
    }
    return toolCall(request, "codemode", { code: script });
  }, {
    "t-tools source/protocols/task-phase-execution.md": multiStackProtocol,
    "t-tools source/protocols/agent-task-output-contract.md": JSON.stringify({
      task_completion: { change_scope: {
        backend: false, frontend: false, extension: false, miniapp: false, flutter: false,
        shopify_app: false, shopify_extension: false, web_demo: false, extension_demo: false, flutter_demo: false,
      } },
    }),
    "t-tools source/agents/flutter-design.md": "# Design flutter module",
    "t-tools source/agents/backend-accept.md": "# Accept backend",
    "t-tools source/agents/flutter-accept.md": "# Accept flutter",
    "t-tools source/agents/flutter-demo-accept.md": "# Accept flutter demo",
    "t-tools source/agents/frontend-accept.md": "# Accept frontend",
    "t-tools source/agents/extension-accept.md": "# Accept extension",
    "t-tools source/agents/miniapp-accept.md": "# Accept miniapp",
    "t-tools source/agents/shopify-accept.md": "# Accept shopify",
    "t-tools source/agents/extension-demo-accept.md": "# Accept extension demo",
  });

  const client = project.open("flutter-workflow");
  client.send({ type: "prompt", message: `/workflow ${id} Build login flow with Flutter and Patrol demo` });
  await client.next(notice("Implementation phases must precede Demo phases"));
  client.send({ type: "prompt", message: `/workflow ${id}` });
  await client.next(notice("passed local acceptance"));

  assert.deepEqual(designRoles, ["flutter-design", "flutter-design"]);
  assert.deepEqual(stages, [
    "decision", "prd", "design", "design",
    "backend", "simplify", "review", "push",
    "flutter", "simplify", "review", "push",
    "flutter-demo", "simplify", "push",
  ]);
  assert.deepEqual(reviewSimplifyReports, [
    ".ai/quality/simplify-20261201-100001.md",
    ".ai/quality/simplify-20261201-100002.md",
  ]);
  assert.deepEqual(acceptRoles, [
    "backend-accept",
    "flutter-accept",
    "flutter-demo-accept",
  ]);
  assert.equal(flutterDemoSawUpstream, true);
  assert.equal(git(project.project, "rev-list", "--count", "HEAD"), "4");
  assert.equal(git(project.project, "rev-parse", "HEAD"), git(project.project, "ls-remote", "origin", "refs/heads/main").split(/\s+/)[0]);
});

test("a missing required MCP pauses the active stage", { timeout: 30_000 }, async (t) => {
  const project = await fixture(t, (request) => {
    const prior = request.messages.find((item) => item.role === "tool");
    if (prior) return { content: "Blocked by service access." };
    return toolCall(request, "codemode", {
      code: 'if (!await describeNamespace("mcp__figma")) return await tools.workflow_checkpoint({outcome:"blocked",reason:"Figma MCP authorization required."});',
    });
  });
  const client = project.open();
  client.send({ type: "prompt", message: "/workflow blocked Inspect an existing Figma node" });
  const blocked = await client.next(notice("Figma MCP authorization required"));
  assert.match(blocked.message, /paused at decision/);
});

test("real Pi rejects an unusable workflow model config before starting a stage", { timeout: 60_000 }, async (t) => {
  const requests = [];
  const cases = [
    [{ models: { stages: { desgin: "fixture/workflow-test" } } }, /unknown stages desgin\. Valid: .*design.*implementation.*web-demo/],
    [{ models: { roles: { reviewer: "fixture/workflow-test" } } }, /unknown roles reviewer\. Valid: design, accept, simplify-reviewer, review-finder, review-verifier/],
    [{ models: { default: "fixture/missing-model" } }, /Workflow model for default "fixture\/missing-model" is not an available model/],
    [{ models: { stages: 3 } }, /stages must map names to "provider\/id" strings/],
  ];
  for (const [source, expected] of cases) {
    const project = await fixture(t, (request) => {
      requests.push(request);
      return { content: "Unexpected model request." };
    }, {}, { source });
    const client = project.open();
    client.send({ type: "prompt", message: "/workflow invalid Add a small change" });
    const error = await client.next(notice("Workflow:"));
    assert.match(error.message, expected);
    assert.equal(requests.length, 0, "no stage session starts");
    await client.close();
  }
});

test("real Pi runs a pi-only delivery with project config overrides and rejects forbidden protocol overrides", { timeout: 90_000 }, async (t) => {
  const stages = [];
  const designRoles = [];
  const acceptRoles = [];
  let stageSawOverride = false;
  let workerSawOverride = false;
  const id = "pi-ext";
  const project = await fixture(t, (request) => {
    const { prompt, results } = stageTurn(request, id);
    const qualityRole = /^# Agent Role: (simplify-reviewer|review-finder|review-verifier)/.exec(prompt)?.[1];
    if (qualityRole) return qualitySubmit(request, qualityRole, prompt);
    const designRole = /^# Agent Role: ([a-z-]+-design)/.exec(prompt)?.[1];
    if (designRole) {
      designRoles.push(designRole);
      if (prompt.includes("docs/local-pi.md")) workerSawOverride = true;
      return toolCall(request, "workflow_submit", {
        document: "# Pi module design",
        task_completion: { status: "success", summary: "Designed pi module" },
        design_result: {
          doc_path: `.ai/design/${id}/pi.md`, decisions_applied: [], needs_user_answer: [],
          contract_summary: [], contract_dependencies: [],
          self_check: { template_complete: true, paths_verified: true, unresolved_placeholders: 0 },
        },
      });
    }
    const acceptRole = /^# Agent Role: ([a-z-]+-accept)/.exec(prompt)?.[1];
    if (acceptRole) {
      acceptRoles.push(acceptRole);
      assert.match(prompt, /docs\/local-pi\.md/);
      return toolCall(request, "workflow_submit", {
        report: `# Accepted by ${acceptRole}`,
        task_completion: {
          summary: `Accepted by ${acceptRole}`, status: "success", acceptance_result: "ACCEPTED",
          gates: [{ name: "Pi Checks", result: "passed", evidence: [".ai/check.log"] }],
          findings: [], pending_verification: [],
        },
      });
    }
    const stage = /stage ([a-z-]+)\./.exec(prompt)?.[1];
    assert.ok(stage, prompt);
    if (!results.length) stages.push(stage);
    if (stage === "pi" && prompt.includes("docs/local-pi.md")) stageSawOverride = true;
    const last = results.at(-1) ?? "";
    if (last.includes("Gate passed") || last.includes("Script failed") || last.includes("Workflow paused")) return { content: "Done." };

    let script;
    switch (stage) {
      case "decision":
        script = codeWrite(`.ai/decision/${id}.md`, "- **结论**: Proceed") +
          codeWrite(`.ai/decision-log/${id}.md`, "Confirmed") + checkpoint;
        break;
      case "prd":
        script = codeWrite(`.ai/prd/core/${id}.md`, "# Pi PRD") + checkpoint;
        break;
      case "design":
        if (!results.length) {
          script = 'return await tools.workflow_agent({kind:"design",module:"pi",handoff:"Draft pi design."});';
        } else {
          script = codeWrite(`.ai/design/${id}/pi.md`, "# Pi module design") +
            codeWrite(`.ai/design/${id}.md`, "Design complete") +
            'return await tools.workflow_checkpoint({outcome:"completed", phases:["pi"]});';
        }
        break;
      case "pi":
        if (!results.length) {
          script = codeWrite("extensions/feature.ts", "export default function () {}\n") +
            codeWrite(".ai/check.log", "pi checks passed") +
            'return await tools.workflow_agent({kind:"accept",handoff:"Accept pi."});';
        } else {
          const report = last.match(/\.ai\/quality\/[\w.-]+\.md/)?.[0];
          assert.ok(report, last);
          assert.match(last, /"pi":false/);
          const state = {
            feature: id, current_phase: null, active_phases: ["pi"],
            sources: { design: { documents: [`.ai/design/${id}.md`] } },
            phases: { pi: { status: "completed", tasks: {
              dev: { status: "completed", evidence: [".ai/check.log"] },
              accept: { status: "completed", evidence: [report] },
            } } },
          };
          script = codeWrite(`.ai/super-run/${id}/.state.json`, JSON.stringify(state)) + checkpoint;
        }
        break;
      case "simplify":
        if (!results.length) {
          script = 'return await tools.workflow_review_agents({tasks:[{role:"simplify-reviewer",handoff:"Cleanup"}]});';
        } else {
          const report = ".ai/quality/simplify-20261208-120000.md";
          script = codeWrite(report, "## 结论\nClean") +
            `return await tools.workflow_checkpoint({outcome:"completed", report:${JSON.stringify(report)}});`;
        }
        break;
      case "review":
        if (!results.length) {
          script = 'return await tools.workflow_review_agents({tasks:[{role:"review-finder",handoff:"Check"}]});';
        } else if (results.length === 1) {
          script = 'return await tools.workflow_review_agents({tasks:[{role:"review-verifier",handoff:"Verify"}]});';
        } else {
          const report = ".ai/quality/review-20261208-120000.md";
          script = codeWrite(report, "## 结论\nClean\n\n## Fixes（仅 --fix）\n") +
            `return await tools.workflow_checkpoint({outcome:"completed", report:${JSON.stringify(report)}});`;
        }
        break;
      case "push":
        script = !results.length ? 'return await tools.workflow_push({message:"feat: deliver pi extension"});' : checkpoint;
        break;
      default:
        throw new Error(`Unexpected stage: ${stage}`);
    }
    return toolCall(request, "codemode", { code: script });
  }, {
    "t-tools source/guides/pi/index.md": "# Source pi guide",
    "project/docs/local-pi.md": "# Local pi guide override",
    "project/.agents/t-tools.json": JSON.stringify({
      $schema_version: 1,
      domains: ["core", "pi"],
      guides: { pi: [{ path: "source:guides/pi/index.md", when: "before pi work" }] },
      protocols: {},
      custom: { guides: { overrides: { "source:guides/pi/index.md": "local:docs/local-pi.md" } } },
    }),
  });

  const client = project.open("pi-only");
  client.send({ type: "prompt", message: `/workflow ${id} Deliver a pi extension` });
  await client.next(notice("passed local acceptance"));
  assert.deepEqual(designRoles, ["pi-design"]);
  assert.deepEqual(acceptRoles, ["pi-accept"]);
  assert.deepEqual(stages, ["decision", "prd", "design", "pi", "simplify", "review", "push"]);
  assert.equal(stageSawOverride, true);
  assert.equal(workerSawOverride, true);
  await client.close();

  const requests = [];
  const bad = await fixture(t, (request) => {
    requests.push(request);
    return { content: "Unexpected" };
  }, {
    "project/docs/local.md": "# local",
    "project/.agents/t-tools.json": JSON.stringify({
      $schema_version: 1,
      domains: ["core"],
      guides: {},
      protocols: {},
      custom: { protocols: { overrides: { "source:protocols/runtime-boundaries.md": "local:docs/local.md" } } },
    }),
  });
  const badClient = bad.open("bad-config");
  badClient.send({ type: "prompt", message: "/workflow badcfg Add a change" });
  const err = await badClient.next(notice("Workflow:"));
  assert.match(err.message, /custom\.protocols\.overrides is forbidden/);
  assert.equal(requests.length, 0);
});

test("loadPhaseCatalog and validateActivePhases parse general and multi-stack protocols", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "pi-phase-catalog-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  await mkdir(join(dir, "protocols"), { recursive: true });
  await mkdir(join(dir, "agents"), { recursive: true });
  for (const role of ["project-accept", "pi-accept", "web-demo-accept", "backend-accept", "frontend-accept", "extension-accept",
    "miniapp-accept", "flutter-accept", "shopify-accept", "extension-demo-accept", "flutter-demo-accept",
    "a-accept", "b-accept", "showcase-accept"]) {
    await writeFile(join(dir, "agents", `${role}.md`), `# ${role}`);
  }

  await writeFile(join(dir, "protocols/task-phase-execution.md"), generalProtocol);
  const general = await loadPhaseCatalog(dir);
  assert.deepEqual(general.supported, ["implementation", "web-demo", "pi"]);
  assert.deepEqual(general.implementation, ["implementation", "pi"]);
  assert.deepEqual(general.demo, ["web-demo"]);
  assert.deepEqual(general.acceptRoles, { implementation: "project-accept", pi: "pi-accept", "web-demo": "web-demo-accept" });

  await writeFile(join(dir, "protocols/task-phase-execution.md"), multiStackProtocol);
  const multi = await loadPhaseCatalog(dir);
  assert.deepEqual(multi.demo, ["web-demo", "extension-demo", "flutter-demo"]);
  assert.equal(multi.acceptRoles["flutter"], "flutter-accept");
  assert.equal(multi.acceptRoles["flutter-demo"], "flutter-demo-accept");
  assert.equal(multi.acceptRoles["shopify-app"], "shopify-accept");
  assert.equal(multi.acceptRoles["shopify-extension"], "shopify-accept");

  assert.deepEqual(validateActivePhases(["backend", "flutter", "flutter-demo"], multi), ["backend", "flutter", "flutter-demo"]);
  assert.throws(() => validateActivePhases(["flutter-demo", "flutter"], multi), /precede Demo/);
  assert.throws(() => validateActivePhases(["unknown"], multi), /Unsupported delivery phases/);
  assert.throws(() => validateActivePhases(["flutter", "flutter"], multi), /without duplicates/);

  await writeFile(join(dir, "protocols/task-phase-execution.md"), [
    "# Task Phase Execution Contract",
    "## Phases",
    "`supported_phases` 为 `impl-a`, `impl-b`, `impl-a-demo`, `impl-b-demo`。非Demo阶段为 `impl-a`, `impl-b`。Demo phases are `impl-a-demo`, `impl-b-demo`. The runner is `t-super-run`.",
    "## Role Mapping",
    "| phase | dev | test（按需） | accept |",
    "| --- | --- | --- | --- |",
    "| impl-a | a-dev | | a-accept |",
    "| impl-b | b-dev | — | b-accept |",
    "| impl-a-demo | a-dev | 不适用 | a-accept |",
    "| impl-b-demo | b-dev | 不适用 | b-accept |",
  ].join("\n"));
  const hostile = await loadPhaseCatalog(dir);
  assert.deepEqual(hostile.supported, ["impl-a", "impl-b", "impl-a-demo", "impl-b-demo"]);
  assert.deepEqual(hostile.demo, ["impl-a-demo", "impl-b-demo"]);

  await writeFile(join(dir, "protocols/task-phase-execution.md"), [
    "# Task Phase Execution Contract",
    "## Phases",
    "`supported_phases` 为 `impl-a`, `showcase`。",
    "## Role Mapping",
    "| phase | dev | test（按需） | accept |",
    "| --- | --- | --- | --- |",
    "| impl-a | a-dev | | a-accept |",
    "| showcase | showcase-dev | — | showcase-accept |",
  ].join("\n"));
  const fallback = await loadPhaseCatalog(dir);
  assert.deepEqual(fallback.demo, ["showcase"]);
  assert.deepEqual(fallback.implementation, ["impl-a"]);

  await writeFile(join(dir, "protocols/task-phase-execution.md"), [
    "# Task Phase Execution Contract",
    "## Phases",
    "`supported_phases` 为 `mobile`。",
    "## Role Mapping",
    "| phase | dev | test（按需） | accept |",
    "| --- | --- | --- | --- |",
    "| mobile | mobile-dev | mobile-test | mobile-accept |",
  ].join("\n"));
  await assert.rejects(loadPhaseCatalog(dir), /Missing accept role file for phase mobile/);
});

test("workflow model references resolve provider/id[:thinking] and fall back in order", () => {
  const models = [
    { provider: "fixture", id: "workflow-test" },
    { provider: "fixture", id: "workflow-strong" },
    { provider: "openrouter", id: "qwen/qwen3-coder:exacto" },
  ];
  const ctx = { thinkingLevel: "high", modelRegistry: { getAvailable: () => models } };
  assert.deepEqual(resolveReference(ctx, "fixture/workflow-test"), { model: models[0], thinkingLevel: "high" });
  assert.deepEqual(resolveReference(ctx, "fixture/workflow-strong:low"), { model: models[1], thinkingLevel: "low" });
  assert.deepEqual(resolveReference(ctx, "openrouter/qwen/qwen3-coder:exacto"), { model: models[2], thinkingLevel: "high" });
  assert.throws(() => resolveReference(ctx, "fixture/missing"), /is not an available model\. Available: fixture\/workflow-test, fixture\/workflow-strong/);
  assert.throws(() => resolveReference(ctx, "fixture/workflow-test:sideways"), /is not an available model/);
  assert.throws(() => resolveReference(ctx, "workflow-test"), /must use provider\/id/);

  assert.deepEqual(readModelConfig(undefined), {});
  assert.deepEqual(readModelConfig(null), {});
  assert.throws(() => readModelConfig([]), /"models" must be an object/);
  assert.throws(() => readModelConfig({ stage: {} }), /unknown keys stage\. Use default, stages and roles/);
  assert.throws(() => readModelConfig({ default: "" }), /"default" must be a "provider\/id" string/);
  assert.throws(() => readModelConfig({ roles: ["accept"] }), /roles must map names/);

  const config = readModelConfig({
    default: "fixture/workflow-test", stages: { design: "fixture/workflow-strong" }, roles: { accept: "fixture/workflow-strong:low" },
  });
  assert.deepEqual(selectModel(ctx, config, "implementation"), { model: models[0], thinkingLevel: "high" });
  assert.deepEqual(selectModel(ctx, config, "design"), { model: models[1], thinkingLevel: "high" });
  assert.deepEqual(selectModel(ctx, config, "design", "accept"), { model: models[1], thinkingLevel: "low" });
  assert.deepEqual(selectModel(ctx, config, "implementation", "review-finder"), { model: models[0], thinkingLevel: "high" });
  assert.equal(selectModel(ctx, readModelConfig(undefined), "design", "accept"), undefined);

  validateModelConfig(ctx, config, ["decision", "design", "implementation"], ["accept", "review-finder"]);
  assert.throws(() => validateModelConfig(ctx, { stages: { desgin: "fixture/workflow-test" } }, ["design"], []), /unknown stages desgin\. Valid: design\./);
  assert.throws(() => validateModelConfig(ctx, { roles: { accept: "fixture/missing" } }, [], ["accept"]),
    /Workflow model for roles\.accept "fixture\/missing" is not an available model/);
});

test("the implementation gate can close without Demo and rejects altered review evidence", async (t) => {
  const cwd = await mkdtemp(join(tmpdir(), "pi-workflow-gates-"));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  const report = ".ai/quality/project-accept-smoke.md";
  const documents = [".ai/design/smoke.md"];
  const state = join(cwd, ".ai/super-run/smoke/.state.json");
  const protocol = join(cwd, "protocols/task-phase-execution.md");
  for (const path of [state, join(cwd, report), protocol]) await mkdir(dirname(path), { recursive: true });
  await mkdir(join(cwd, "agents"), { recursive: true });
  await writeFile(join(cwd, "agents/project-accept.md"), "# accept");
  await writeFile(join(cwd, "agents/pi-accept.md"), "# accept");
  await writeFile(join(cwd, "agents/web-demo-accept.md"), "# accept");
  await writeFile(protocol, generalProtocol);
  await writeFile(join(cwd, report), "Independent review");
  await writeFile(state, JSON.stringify({
    feature: "smoke", current_phase: null, active_phases: ["implementation"],
    sources: { design: { documents } },
    phases: { implementation: { status: "completed", tasks: {
      dev: { status: "completed", evidence: [".ai/check.log"] },
      accept: { status: "completed", evidence: [report] },
    } } },
  }));
  const receipt = { path: report, sha256: createHash("sha256").update("Independent review").digest("hex"), pending: [] };
  const pi = { exec: async () => ({ code: 0, stdout: JSON.stringify({ status: "passed", design_documents: documents }) }) };
  const run = { id: "smoke", cwd, source: cwd, stage: "implementation", reviews: { implementation: receipt } };
  const catalog = await loadPhaseCatalog(cwd);
  assert.equal((await checkDeliveryPhase(pi, run, "implementation", catalog)).next, undefined);
  receipt.pending.push({ scenario: "Verify failure handling", owner: "accept", location: ".ai/check.log" });
  await assert.rejects(checkDeliveryPhase(pi, run, "implementation", catalog), /pending verification/);
  await writeFile(join(cwd, report), "Changed after review");
  await assert.rejects(checkDeliveryPhase(pi, run, "implementation", catalog), /independent report changed/);
});

test("the review gate accepts an empty Fixes section but rejects missing or pending ones", async (t) => {
  const cwd = await mkdtemp(join(tmpdir(), "pi-quality-report-"));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  const report = ".ai/quality/review-20261201-000000.md";
  const run = { cwd, source: cwd };
  const since = Date.now() - 1000;
  const write = async (content) => {
    await mkdir(dirname(join(cwd, report)), { recursive: true });
    await writeFile(join(cwd, report), content);
  };

  await write("## 结论\nReview complete\n\n## Fixes\n");
  await checkQualityReport(run, "review", report, since);
  await write("## 结论\nReview complete\n\n## Fixes（仅 --fix）\n");
  await checkQualityReport(run, "review", report, since);
  await write("## 结论\nReview complete\n\n## Fixes\n- R1 | app.txt:1 | pending | Needs another check\n");
  await assert.rejects(checkQualityReport(run, "review", report, since), /unresolved fixes/);
  await write("## 结论\nReview complete\n");
  await assert.rejects(checkQualityReport(run, "review", report, since), /missing the Fixes section/);
});

test("inferAdoption reads multi-line titles and requires an unambiguous PRD draft", async (t) => {
  const cwd = await mkdtemp(join(tmpdir(), "pi-adoption-"));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  await mkdir(join(cwd, ".ai", "decision"), { recursive: true });
  await writeFile(join(cwd, ".ai", "decision", "smoke.md"), "# Export CSV columns\n\n- **结论**: Research First\n");
  // A Research First verdict with an empty research slate routes a fresh adoption to the research stage,
  // with the decision brief's H1 as the derived goal.
  assert.deepEqual(await inferAdoption(cwd, "smoke"), { stage: "research", goal: "Export CSV columns", researched: false });
  // A non-empty research report satisfies the research requirement; an empty one must not (same test as the gate).
  await mkdir(join(cwd, ".ai", "tech-research"), { recursive: true });
  await writeFile(join(cwd, ".ai", "tech-research", "smoke.md"), "# Findings\n\nDetails\n");
  assert.deepEqual(await inferAdoption(cwd, "smoke"), { stage: "decision", goal: "Export CSV columns", researched: true });
  await writeFile(join(cwd, ".ai", "tech-research", "smoke.md"), "   \n");
  assert.deepEqual(await inferAdoption(cwd, "smoke"), { stage: "research", goal: "Export CSV columns", researched: false });
  // The prd gate requires exactly one draft, so two drafts cannot anchor the prd stage; the goal still comes
  // from the artifact-priority title chain, where the first draft's H1 beats the decision brief.
  await mkdir(join(cwd, ".ai", "prd", "core"), { recursive: true });
  await writeFile(join(cwd, ".ai", "prd", "core", "smoke.md"), "# First draft\n");
  await mkdir(join(cwd, ".ai", "prd", "extra"), { recursive: true });
  await writeFile(join(cwd, ".ai", "prd", "extra", "smoke.md"), "# Second draft\n");
  assert.deepEqual(await inferAdoption(cwd, "smoke"), { stage: "research", goal: "First draft", researched: false });
  await rm(join(cwd, ".ai", "prd", "extra"), { recursive: true, force: true });
  // Research First still routes to research with a single draft present: the prd gate never re-checks the verdict.
  assert.deepEqual(await inferAdoption(cwd, "smoke"), { stage: "research", goal: "First draft", researched: false });
  await writeFile(join(cwd, ".ai", "decision", "smoke.md"), "# Export CSV columns\n\n- **结论**: Proceed\n");
  assert.deepEqual(await inferAdoption(cwd, "smoke"), { stage: "prd", goal: "First draft", researched: false });
});

test("real Pi lists pre-run execution plan without Operation aborted and streams live stage and subagent progress", { timeout: 90_000 }, async (t) => {
  const id = "progress-smoke";
  const project = await fixture(t, (request) => {
    const { prompt, results } = stageTurn(request, id);
    if (prompt.includes("# Agent Role: project-design")) {
      return toolCall(request, "workflow_submit", {
        document: "# API Module\n",
        task_completion: { status: "success", summary: "API module designed." },
        design_result: {
          doc_path: `.ai/design/${id}/api.md`,
          decisions_applied: [],
          needs_user_answer: [],
          contract_summary: [],
          contract_dependencies: [],
          self_check: { template_complete: true, paths_verified: true, unresolved_placeholders: 0 },
        },
      });
    }
    const turn = activeStage(request, id);
    if (!turn) return { content: "Stage turn finished." };
    if (turn.stage === "design" && !results.length) {
      return toolCall(request, "codemode", {
        code: 'await tools.workflow_agent({ kind: "design", module: "api", handoff: "Draft api module." }); return await tools.workflow_checkpoint({ outcome: "blocked", reason: "progress test pause" });',
      });
    }
    return toolCall(request, "codemode", { code: 'return await tools.workflow_checkpoint({ outcome: "blocked", reason: "progress test pause" });' });
  }, {
    [`project/.ai/decision/${id}.md`]: "# Progress smoke\n\n- **结论**: Proceed\n",
    [`project/.ai/prd/core/${id}.md`]: "# Progress PRD\n",
    [`project/.ai/design/${id}.md`]: "# Progress Design\n",
  });

  const client = project.open();
  const widgets = [];
  const abortedAssistants = [];
  let anchorPlan = "";
  let resumedPlan = "";
  client.send({ type: "prompt", message: `/workflow ${id}` });
  await client.next((event) => {
    if (event.type === "message_end" && event.message?.role === "assistant") {
      if (event.message.stopReason === "aborted") abortedAssistants.push(event.message);
      else anchorPlan = textOf(event.message);
    }
    if (event.type === "extension_ui_request" && event.method === "setWidget" && event.widgetKey === "t-tools-workflow") {
      widgets.push(event.widgetLines);
    }
    return notice("paused at design")(event);
  });

  // Resuming in the already-persisted session should emit the pre-run plan as a display custom message.
  client.send({ type: "prompt", message: `/workflow ${id}` });
  await client.next((event) => {
    if (event.type === "message_end" && event.message?.role === "custom" && event.message.customType === "t-tools-workflow-plan") {
      resumedPlan = textOf(event.message);
    }
    return notice("paused at design")(event);
  });
  await client.close();

  assert.equal(abortedAssistants.length, 0, "anchor turn must not emit an aborted assistant message");
  assert.ok(anchorPlan.includes(`Workflow \`${id}\` (adopted from existing .ai artifacts)`), `missing adopted header: ${anchorPlan}`);
  assert.ok(anchorPlan.includes("Planned execution from `design`:"), `missing plan section: ${anchorPlan}`);
  assert.ok(anchorPlan.includes("`design` (`t-design`)") && anchorPlan.includes("`simplify` (`t-simplify`)") && anchorPlan.includes("`push` (`t-push`)"), `missing planned stages: ${anchorPlan}`);
  assert.ok(resumedPlan.includes(`Workflow \`${id}\` (resumed from saved session)`), `missing resumed plan: ${resumedPlan}`);
  const joined = widgets.filter(Array.isArray).map((lines) => lines.join("\n"));
  assert.ok(joined.some((text) => text.includes(`Workflow ${id} · design · running`)), `missing stage widget: ${joined.join("\n---\n")}`);
  assert.ok(joined.some((text) => text.includes("Subagents (") && text.includes("project-design (api)")), `missing subagent widget: ${joined.join("\n---\n")}`);
  assert.ok(joined.some((text) => / · \d+(?:\.\d+)?[kM]? · \$\d+\.\d{2}\)/.test(text)), `missing stage usage in widget: ${joined.join("\n---\n")}`);
  assert.equal(widgets.at(-1), undefined, "expected widget to be cleared when workflow pauses");
});

test("summarizeToolCall shows full bash commands and paths without ellipsis truncation", () => {
  const longCmd = "cd C:/code/ai/cas-2 && uv run scripts/backend-test.py --filter test_user_attributes --verbose";
  assert.equal(summarizeToolCall("bash", { command: longCmd }), `bash ${longCmd}`);
  const longPath = "C:/code/ai/cas-2/services/backend/src/modules/user_attributes/service.py";
  assert.equal(summarizeToolCall("read", { path: longPath }), `read ${longPath}`);
});

test("real Pi passes simplify report to review and pushes directly after quality and push-stage edits", { timeout: 90_000 }, async (t) => {
  const id = "cap-smoke";
  const stages = [];
  let reviewSawSimplifyReport = false;
  let implementationReport;
  const project = await fixture(t, (request) => {
    const { prompt, results } = stageTurn(request, id);
    const last = results.at(-1) ?? "";
    const qualityRole = /^# Agent Role: (simplify-reviewer|review-finder|review-verifier)/.exec(prompt)?.[1];
    if (qualityRole) return qualitySubmit(request, qualityRole, prompt);
    if (prompt.includes("# Agent Role: project-accept")) {
      return toolCall(request, "workflow_submit", {
        report: "# Accepted fixture report",
        task_completion: {
          summary: "Checked evidence.", status: "success", acceptance_result: "ACCEPTED",
          gates: [{ name: "checks", result: "passed", evidence: [".ai/check.log"] }],
          findings: [], pending_verification: [],
        },
      });
    }
    const turn = activeStage(request, id);
    if (!turn) return { content: "Stage turn finished." };
    const { stage } = turn;
    if (!results.length) stages.push(stage);

    if (stage === "design") {
      return toolCall(request, "codemode", {
        code: 'return await tools.workflow_checkpoint({outcome:"completed", phases:["implementation"]});',
      });
    }
    if (stage === "implementation") {
      if (!results.length) {
        return toolCall(request, "codemode", {
          code: codeWrite("app.txt", "impl v1") + codeWrite(".ai/check.log", "ok") +
            'return await tools.workflow_agent({kind:"accept", handoff:"Check .ai/check.log."});',
        });
      }
      implementationReport = last.match(/\.ai\/quality\/[\w.-]+\.md/)?.[0];
      const state = {
        feature: id, current_phase: null, active_phases: ["implementation"],
        sources: { design: { documents: [`.ai/design/${id}.md`] } },
        phases: { implementation: { status: "completed", tasks: {
          dev: { status: "completed", evidence: [".ai/check.log"] },
          accept: { status: "completed", evidence: [implementationReport] },
        } } },
      };
      return toolCall(request, "codemode", { code: codeWrite(`.ai/super-run/${id}/.state.json`, JSON.stringify(state)) + checkpoint });
    }
    if (stage === "simplify") {
      if (!results.length) {
        return toolCall(request, "codemode", {
          code: 'return await tools.workflow_review_agents({tasks:[{role:"simplify-reviewer", handoff:"Reuse"}]});',
        });
      }
      const report = ".ai/quality/simplify-20261201-000001.md";
      return toolCall(request, "codemode", {
        code: codeWrite("app.txt", "simplified v2") + codeWrite(report, "## 结论\nSimplified") +
          `return await tools.workflow_checkpoint({outcome:"completed", report:${JSON.stringify(report)}});`,
      });
    }
    if (stage === "review") {
      if (!results.length) {
        reviewSawSimplifyReport = prompt.includes('Preceding simplify report to read before reviewing: ".ai/quality/simplify-20261201-000001.md"');
        return toolCall(request, "codemode", {
          code: 'return await tools.workflow_review_agents({tasks:[{role:"review-finder", handoff:"A"}]});',
        });
      }
      if (results.length === 1) {
        return toolCall(request, "codemode", {
          code: 'return await tools.workflow_review_agents({tasks:[{role:"review-verifier", handoff:"Verify"}]});',
        });
      }
      const report = ".ai/quality/review-20261201-000001.md";
      return toolCall(request, "codemode", {
        code: codeWrite(report, "## 结论\nReviewed\n\n## Fixes\nNone") +
          `return await tools.workflow_checkpoint({outcome:"completed", report:${JSON.stringify(report)}});`,
      });
    }
    if (stage === "push") {
      if (!results.length) {
        // Edit source during push prep (e.g., comment audit) and push directly.
        return toolCall(request, "codemode", {
          code: codeWrite("app.txt", "simplified v2 (comment cleaned)") +
            'return await tools.workflow_push({message:"feat: cap smoke"});',
        });
      }
      assert.match(last, /confirmed remote commit/);
      return toolCall(request, "codemode", { code: checkpoint });
    }
    assert.fail(`Unexpected stage ${stage}`);
  }, {
    [`project/.ai/decision/${id}.md`]: "# Cap smoke\n\n- **结论**: Proceed\n",
    [`project/.ai/prd/core/${id}.md`]: "# Cap PRD\n",
    [`project/.ai/design/${id}.md`]: "Design complete",
  });

  const client = project.open();
  client.send({ type: "prompt", message: `/workflow ${id}` });
  await client.next((event) => {
    if (isUI("notify")(event) && event.message.includes("paused")) assert.fail(`Unexpected pause: ${event.message}`);
    return notice("passed local acceptance")(event);
  });
  await client.close();

  assert.equal(reviewSawSimplifyReport, true, "expected review stage prompt to include the preceding simplify report path");
  assert.deepEqual(stages, ["design", "implementation", "simplify", "review", "push"]);
  assert.equal(await readFile(join(project.project, "app.txt"), "utf8"), "simplified v2 (comment cleaned)");
  assert.equal(git(project.project, "rev-parse", "HEAD"), git(project.project, "ls-remote", "origin", "refs/heads/main").split(/\s+/)[0]);
});

test("stage usage merges per stage id and formats the completion summary", () => {
  assert.deepEqual(
    messageUsage({ input: 7, output: 3, cacheRead: 0, cacheWrite: 0, totalTokens: 10, cost: { total: 0.5 } }),
    { input: 7, output: 3, cacheRead: 0, cacheWrite: 0, total: 10, cost: 0.5 },
  );
  const first = toStageUsage({ tokens: { input: 100, output: 50, cacheRead: 0, cacheWrite: 0, total: 150 }, cost: 0 }, "fixture/workflow-test");
  const merged = addStageUsage(
    first,
    toStageUsage({ tokens: { input: 900, output: 450, cacheRead: 10, cacheWrite: 0, total: 1360 }, cost: 0.25 }, "fixture/other"),
  );
  assert.equal(merged.model, "fixture/workflow-test", "the first writer keeps the model label");
  assert.equal(merged.total, 1510);
  assert.equal(addStageUsage(undefined, merged), merged);
  const summary = formatUsageSummary({
    decision: merged,
    push: { input: 1, output: 2, cacheRead: 0, cacheWrite: 0, total: 3, cost: 0.004 },
  });
  assert.equal(summary, " Usage: decision 1.5k/$0.25 · push 3/$0.00 · total 1.5k/$0.25.");
  assert.equal(formatUsageSummary(undefined), "");
  assert.equal(formatTokens(999), "999");
  assert.equal(formatTokens(1500), "1.5k");
  assert.equal(formatTokens(15_000), "15k");
  assert.equal(formatTokens(1_500_000), "1.5M");
});
