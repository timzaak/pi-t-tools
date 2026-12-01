import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { nextStage } from "../extensions/workflow-gates.ts";
import { openPiClient, packageRoot } from "./pi-rpc.mjs";

const checkpoint = 'return await tools.workflow_checkpoint({outcome:"completed"});';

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

function sendModelResponse(res, delta) {
  const metadata = { id: "fixture", object: "chat.completion.chunk", model: "workflow-test" };
  res.writeHead(200, { "Content-Type": "text/event-stream" });
  for (const [change, finish] of [[{ role: "assistant", ...delta }, null], [{}, delta.tool_calls ? "tool_calls" : "stop"]]) {
    res.write(`data: ${JSON.stringify({ ...metadata, choices: [{ index: 0, delta: change, finish_reason: finish }] })}\n\n`);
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

async function fixture(t, model) {
  const temp = await mkdtemp(join(tmpdir(), "pi-workflow-"));
  const project = join(temp, "project");
  const source = join(temp, "t-tools source");
  const agent = join(temp, "agent");
  const children = [];
  const modelFailures = [];
  const server = createServer(async (req, res) => {
    try {
      let body = "";
      for await (const chunk of req) body += chunk;
      sendModelResponse(res, model(JSON.parse(body)));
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
    "project/.agents/t-tools-source.json": JSON.stringify({ root: source }),
    "t-tools source/.claude-plugin/plugin.json": '{"name":"t-tools"}',
    "t-tools source/README.md": "# t-tools smoke fixture",
    "t-tools source/agents/project-accept.md": "# Review implementation evidence",
    "t-tools source/agents/web-demo-accept.md": "# Review demo evidence",
    "t-tools source/agents/project-design.md": "# Design only the selected module",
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
        apiKey: "fixture", models: [{ id: "workflow-test" }],
      } },
    }),
  };
  for (const skill of ["t-decision", "t-tech-research", "t-prd", "t-design", "t-super-run"]) {
    files[`t-tools source/skills/${skill}/SKILL.md`] = `# Fixture for ${skill}`;
  }
  for (const [path, content] of Object.entries(files)) {
    const file = join(temp, path);
    await mkdir(dirname(file), { recursive: true });
    await writeFile(file, content);
  }
  return {
    project,
    open() {
      const child = openPi(project, agent, "workflow-test");
      children.push(child);
      return child;
    },
  };
}

const isUI = (method) => (event) => event.type === "extension_ui_request" && event.method === method;
const notice = (text) => (event) => isUI("notify")(event) && event.message.includes(text);

test("real Pi resumes an unanswered workflow and gates design, review, and Demo", { timeout: 90_000 }, async (t) => {
  const stages = [];
  const answers = [];
  let reviewCount = 0;
  let designRuns = 0;
  let implementationRuns = 0;
  let moduleRuns = 0;
  const id = "smoke";
  const project = await fixture(t, (request) => {
    const messages = request.messages;
    const start = messages.map(textOf).findLastIndex((text) => text.includes(`Workflow ${id}, stage `) || text.includes("# Agent Role:"));
    const prompt = textOf(messages[start]);
    const results = messages.slice(start + 1).filter((item) => item.role === "tool").map(textOf);
    if (prompt.includes("# Agent Role: project-design")) {
      moduleRuns += 1;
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
    if (!results.length) stages.push(stage);
    assert.deepEqual(request.tools.map((tool) => tool.function.name), ["codemode"]);
    const last = results.at(-1) ?? "";
    if (last.includes("Gate passed") || last.includes("Script failed") || last.includes("Workflow paused")) return { content: "Stage turn finished." };
    let script;
    switch (stage) {
      case "decision":
        if (!prompt.includes("Latest user decision") && !results.length) {
          script = 'return await tools.workflow_ask({question:"Which scope?",options:["Small","Large"]});';
        } else {
          assert.match(prompt, /custom scope/);
          answers.push("custom scope");
          script = codeWrite(".ai/decision/smoke.md", "- **结论**: Proceed") +
            codeWrite(".ai/decision-log/smoke.md", "Scope: custom scope") + checkpoint;
        }
        break;
      case "prd":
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
            codeWrite(".ai/design/smoke.md", "Design complete") + checkpoint;
        }
        break;
      case "implementation":
      case "web-demo": {
        if (!results.length) {
          if (stage === "implementation") implementationRuns += 1;
          script = codeWrite(".ai/check.log", "raw verification evidence") +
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
        const implementation = stage === "implementation" ? report : messages.map(textOf).join("\n").match(
          /\.ai\/quality\/project-accept-smoke-[\w.-]+\.md/g,
        )?.at(-1);
        const state = {
          feature: id, current_phase: null, active_phases: ["implementation", "web-demo"],
          sources: { design: { documents: [".ai/design/smoke.md"] } },
          phases: { implementation: phase(implementation), ...(stage === "web-demo" ? { "web-demo": phase(report) } : {}) },
        };
        script = codeWrite(".ai/super-run/smoke/.state.json", JSON.stringify(state)) + checkpoint;
        break;
      }
      default:
        throw new Error(`Unexpected stage: ${stage}`);
    }
    return toolCall(request, "codemode", { code: script });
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
  await client.next(notice("passed local acceptance"));

  assert.deepEqual(answers, ["custom scope", "Internal"]);
  assert.deepEqual(stages, ["decision", "decision", "prd", "design", "design", "implementation", "implementation", "web-demo"]);
  assert.equal(reviewCount, 3);
  assert.equal(moduleRuns, 1);
  assert.equal(implementationRuns, 2);
  const final = JSON.parse(await readFile(join(project.project, ".ai/super-run/smoke/.state.json"), "utf8"));
  const report = final.phases["web-demo"].tasks.accept.evidence[0];
  assert.equal(await readFile(join(project.project, report), "utf8"), "# Accepted fixture report");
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

test("implementation-only delivery stops locally and rejects altered review evidence", async (t) => {
  const cwd = await mkdtemp(join(tmpdir(), "pi-workflow-gates-"));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  const report = ".ai/quality/project-accept-smoke.md";
  const documents = [".ai/design/smoke.md"];
  const state = join(cwd, ".ai/super-run/smoke/.state.json");
  for (const path of [state, join(cwd, report)]) await mkdir(dirname(path), { recursive: true });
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
  assert.equal(await nextStage(pi, run), undefined);
  receipt.pending.push({ scenario: "Verify failure handling", owner: "accept", location: ".ai/check.log" });
  await assert.rejects(nextStage(pi, run), /pending verification/);
  await writeFile(join(cwd, report), "Changed after review");
  await assert.rejects(nextStage(pi, run), /independent report changed/);
});
