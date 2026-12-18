import assert from "node:assert/strict";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { formatTokens } from "../extensions/workflow-usage.ts";
import { codeWrite, fixture, git, isUI, notice, qualityRoleOf, qualitySubmit, recordUsed, stageTurn, textOf, toolCall } from "./fixture.mjs";

const checkpoint = 'return await tools.workflow_checkpoint({outcome:"completed"});';

test("real Pi /finish runs simplify, review and push in isolated sessions and pushes to the remote", { timeout: 120_000 }, async (t) => {
  const stages = [];
  const stageModels = {};
  const roleModels = {};
  const qualityRoles = [];
  let reviewSawSimplifyReport = false;
  let modelRequests = 0;
  const simplifyReport = ".ai/quality/simplify-20261215-000001.md";
  const project = await fixture(t, (request) => {
    modelRequests += 1;
    const { prompt, results } = stageTurn(request, "Finish chain stage ");
    const qualityRole = qualityRoleOf(prompt);
    if (qualityRole) {
      qualityRoles.push(qualityRole);
      recordUsed(roleModels, qualityRole, request.model);
      return qualitySubmit(request, qualityRole, prompt);
    }
    const stage = /Finish chain stage ([a-z-]+)\./.exec(prompt)?.[1];
    assert.ok(stage, prompt);
    // Isolation proof: the stage session carries only the finish prompt and only the codemode tool.
    assert.equal(request.messages.filter((item) => item.role === "user").length, 1, "only the finish prompt reaches the stage session");
    assert.deepEqual(request.tools.map((tool) => tool.function.name), ["codemode"]);
    recordUsed(stageModels, stage, request.model);
    if (!results.length) stages.push(stage);
    const last = results.at(-1) ?? "";
    if (last.includes("Gate passed") || last.includes("Finish paused")) return { content: "Stage turn finished." };

    let script;
    switch (stage) {
      case "simplify": {
        if (!results.length) {
          const tasks = ["Reuse", "Simplification", "Efficiency", "Altitude"].map((handoff) => ({ role: "simplify-reviewer", handoff }));
          script = `return await tools.workflow_review_agents(${JSON.stringify({ tasks })});`;
          break;
        }
        assert.match(last, /Altitude/);
        script = codeWrite(simplifyReport, "## 结论\nSimplified the changes") +
          `return await tools.workflow_checkpoint({outcome:"completed", report:${JSON.stringify(simplifyReport)}});`;
        break;
      }
      case "review": {
        if (!results.length) {
          reviewSawSimplifyReport = prompt.includes(`Preceding simplify report to read before reviewing: ${JSON.stringify(simplifyReport)}`);
          script = 'return await tools.workflow_review_agents({tasks:[{role:"review-finder",handoff:"A"},{role:"review-finder",handoff:"B"}]});';
          break;
        }
        if (results.length === 1) {
          script = 'return await tools.workflow_review_agents({tasks:[{role:"review-verifier",handoff:"Verify the batch"}]});';
          break;
        }
        script = codeWrite(".ai/quality/review-20261215-000001.md", "## 结论\nReview complete\n\n## Fixes\nNone") +
          'return await tools.workflow_checkpoint({outcome:"completed", report:".ai/quality/review-20261215-000001.md"});';
        break;
      }
      case "push": {
        if (!results.length) {
          script = 'return await tools.workflow_push({message:"feat: finish chain fixture"});';
          break;
        }
        assert.match(last, /confirmed remote commit/);
        script = checkpoint;
        break;
      }
      default:
        throw new Error(`Unexpected finish stage: ${stage}`);
    }
    return toolCall(request, "codemode", { code: script });
  }, {}, {
    modelIds: ["workflow-test", "workflow-strong"],
    // Workflow-only model keys share the machine-local models file and must not block /finish.
    source: { models: { stages: { simplify: "fixture/workflow-strong", design: "fixture/workflow-test" }, roles: { accept: "fixture/workflow-test" } } },
  });

  // The developer-style uncommitted change /finish consumes.
  await writeFile(join(project.project, "app.txt"), "changed by the developer\n");

  const client = project.open("finish-happy");
  client.send({ type: "prompt", message: "/finish" });
  const finished = await client.next(notice("passed the quality chain"));
  const head = git(project.project, "rev-parse", "HEAD");
  assert.ok(finished.message.includes(` and pushed ${head}.`), finished.message);
  // Every fixture response reports 150 tokens, so the completion notice totals every child-session request.
  assert.ok(finished.message.includes(`total ${formatTokens(modelRequests * 150)}/$0.00.`), finished.message);
  assert.match(finished.message, /Usage: simplify \d+(?:\.\d+)?[kM]?\/\$0\.00/);
  assert.match(finished.message, /simplify-20261215-000001\.md, \.ai\/quality\/review-20261215-000001\.md/);
  await client.close();

  assert.equal(reviewSawSimplifyReport, true, "the review stage prompt must carry the simplify report path");
  assert.deepEqual(stages, ["simplify", "review", "push"]);
  assert.deepEqual(stageModels, { simplify: "workflow-strong", review: "workflow-test", push: "workflow-test" });
  assert.deepEqual(roleModels, { "simplify-reviewer": "workflow-strong", "review-finder": "workflow-test", "review-verifier": "workflow-test" });
  assert.equal(qualityRoles.filter((role) => role === "simplify-reviewer").length, 4);
  assert.equal(qualityRoles.filter((role) => role === "review-finder").length, 2);
  assert.equal(qualityRoles.filter((role) => role === "review-verifier").length, 1);
  assert.equal(head, git(project.project, "ls-remote", "origin", "refs/heads/main").split(/\s+/)[0]);
  assert.match(await readFile(join(project.project, simplifyReport), "utf8"), /结论/);
});

test("real Pi /finish refuses to start on a clean review scope", { timeout: 60_000 }, async (t) => {
  const requests = [];
  const project = await fixture(t, (request) => {
    requests.push(request);
    return { content: "Unexpected model request." };
  });
  const client = project.open("finish-clean");
  client.send({ type: "prompt", message: "/finish" });
  const error = await client.next(notice("Finish:"));
  assert.match(error.message, /No changes to finish/);
  assert.equal(requests.length, 0, "no stage session starts");
  await client.close();
});

test("real Pi /finish stops the chain when the simplify gate rejects the report", { timeout: 90_000 }, async (t) => {
  const project = await fixture(t, (request) => {
    const { prompt, results } = stageTurn(request, "Finish chain stage ");
    if (qualityRoleOf(prompt)) return qualitySubmit(request, qualityRoleOf(prompt), prompt);
    const stage = /Finish chain stage ([a-z-]+)\./.exec(prompt)?.[1];
    assert.equal(stage, "simplify", prompt);
    if (!results.length) {
      return toolCall(request, "codemode", {
        code: codeWrite(".ai/quality/simplify-20261215-000000.md", "No conclusion heading here") +
          'return await tools.workflow_checkpoint({outcome:"completed", report:".ai/quality/simplify-20261215-000000.md"});',
      });
    }
    assert.match(results.at(-1), /no conclusion/);
    return { content: "The stage stops without a passed gate." };
  });
  await writeFile(join(project.project, "app.txt"), "uncommitted change\n");
  const client = project.open("finish-gate");
  client.send({ type: "prompt", message: "/finish" });
  const stopped = await client.next(notice("Finish stopped at simplify"));
  assert.match(stopped.message, /no conclusion/);
  assert.match(stopped.message, /Re-run \/finish/);
  await client.close();
  assert.equal(git(project.project, "rev-list", "--count", "HEAD"), "1");
  assert.equal(git(project.project, "rev-parse", "HEAD"), git(project.project, "ls-remote", "origin", "refs/heads/main").split(/\s+/)[0]);
});

test("real Pi /finish rejects an unknown stage key in the models config before starting", { timeout: 60_000 }, async (t) => {
  const requests = [];
  const project = await fixture(t, (request) => {
    requests.push(request);
    return { content: "Unexpected model request." };
  }, {}, { source: { models: { stages: { desgin: "fixture/workflow-test" } } } });
  await writeFile(join(project.project, "app.txt"), "uncommitted change\n");
  const client = project.open("finish-models");
  client.send({ type: "prompt", message: "/finish" });
  const error = await client.next(notice("Finish:"));
  assert.match(error.message, /unknown stages desgin\. Valid: decision, research, prd, design, simplify, review, push, implementation, pi, web-demo/);
  assert.equal(requests.length, 0, "no stage session starts");
  await client.close();
});

test("real Pi /finish rejects a second /finish dispatched while the first precheck is still running", { timeout: 120_000 }, async (t) => {
  const project = await fixture(t, (request) => {
    const { prompt, results } = stageTurn(request, "Finish chain stage ");
    const qualityRole = qualityRoleOf(prompt);
    if (qualityRole) return qualitySubmit(request, qualityRole, prompt);
    const stage = /Finish chain stage ([a-z-]+)\./.exec(prompt)?.[1];
    assert.ok(stage, prompt);
    const last = results.at(-1) ?? "";
    if (last.includes("Gate passed") || last.includes("Finish paused")) return { content: "Stage turn finished." };
    if (stage === "simplify" || stage === "review") {
      return toolCall(request, "codemode", {
        code: codeWrite(`.ai/quality/${stage}-20261215-000003.md`,
          stage === "review" ? "## 结论\nReview complete\n\n## Fixes\nNone" : "## 结论\nSimplified") +
          `return await tools.workflow_checkpoint({outcome:"completed", report:".ai/quality/${stage}-20261215-000003.md"});`,
      });
    }
    if (!results.length) return toolCall(request, "codemode", { code: 'return await tools.workflow_push({message:"feat: finish race fixture"});' });
    return toolCall(request, "codemode", { code: checkpoint });
  });
  await writeFile(join(project.project, "app.txt"), "race change\n");
  const client = project.open("finish-race");
  client.send({ type: "prompt", message: "/finish" });
  client.send({ type: "prompt", message: "/finish" });
  await client.next(notice("Wait for the current Pi turn or workflow before starting another."));
  await client.next(notice("passed the quality chain"));
  await client.close();
  assert.equal(git(project.project, "rev-list", "--count", "HEAD"), "2");
  assert.equal(git(project.project, "rev-parse", "HEAD"), git(project.project, "ls-remote", "origin", "refs/heads/main").split(/\s+/)[0]);
});

test("real Pi /finish steers typed guidance into the running stage and delivers queued notes to the next stage", { timeout: 120_000 }, async (t) => {
  const queuedNote = "also cover the fixture tests";
  const stages = [];
  let steeredSeen = false;
  const project = await fixture(t, (request) => {
    const { prompt, results } = stageTurn(request, "Finish chain stage ");
    const qualityRole = qualityRoleOf(prompt);
    if (qualityRole) return qualitySubmit(request, qualityRole, prompt);
    const stage = /Finish chain stage ([a-z-]+)\./.exec(prompt)?.[1];
    assert.ok(stage, prompt);
    const last = results.at(-1) ?? "";
    if (!results.length) stages.push(stage);
    if (last.includes("Gate passed") || last.includes("Finish paused")) return { content: "Stage turn finished." };
    let script;
    switch (stage) {
      case "simplify": {
        // The queued note arrives after this prompt is frozen, so it must not appear here.
        assert.doesNotMatch(prompt, /User guidance queued mid-run/);
        if (!results.length) {
          // The ask keeps the stage turn live so the note typed next is steered into it.
          script = 'return await tools.workflow_ask({question:"Keep the rename?",options:["Yes","No"]});';
          break;
        }
        const steered = request.messages.filter((item) => item.role === "user").map(textOf)
          .find((text) => text.includes("User guidance pushed mid-run"));
        assert.ok(steered?.includes("focus on extensions"), "the typed guidance reaches the running stage session");
        assert.match(last, /Yes/);
        steeredSeen = true;
        script = codeWrite(".ai/quality/simplify-20261215-000004.md", "## 结论\nSimplified") +
          'return await tools.workflow_checkpoint({outcome:"completed", report:".ai/quality/simplify-20261215-000004.md"});';
        break;
      }
      case "review": {
        // The note queued during the simplify setup is delivered to this stage's prompt; the steered note is not duplicated.
        assert.match(prompt, /User guidance queued mid-run/);
        assert.ok(prompt.includes(queuedNote));
        assert.doesNotMatch(prompt, /focus on extensions/);
        script = codeWrite(".ai/quality/review-20261215-000004.md", "## 结论\nReview complete\n\n## Fixes\nNone") +
          'return await tools.workflow_checkpoint({outcome:"completed", report:".ai/quality/review-20261215-000004.md"});';
        break;
      }
      case "push": {
        // The review stage consumed the queued note, so it does not carry over.
        assert.doesNotMatch(prompt, /User guidance queued mid-run/);
        if (!results.length) {
          script = 'return await tools.workflow_push({message:"feat: finish steering fixture"});';
          break;
        }
        script = checkpoint;
        break;
      }
      default:
        throw new Error(`Unexpected finish stage: ${stage}`);
    }
    return toolCall(request, "codemode", { code: script });
  });

  await writeFile(join(project.project, "app.txt"), "steering change\n");
  const client = project.open("finish-steer");
  client.send({ type: "prompt", message: "/finish" });
  // Wait for the stage-start widget: it fires after the simplify prompt is frozen and well before
  // the session starts streaming, so the typed note deterministically takes the queued path.
  const startingSession = (event) => event.type === "extension_ui_request" && event.method === "setWidget" &&
    event.widgetLines?.some((line) => line.includes("Starting isolated stage session"));
  await client.next(startingSession);
  client.send({ type: "prompt", message: queuedNote });
  await client.next(notice("Guidance queued for stage simplify"));
  const dialog = await client.next(isUI("select"));
  assert.equal(dialog.title, "Keep the rename?");
  // Typed while the ask keeps the stage turn streaming: steered into the running stage.
  client.send({ type: "prompt", message: "focus on extensions" });
  await client.next(notice("Guidance pushed to stage simplify"));
  client.send({ type: "extension_ui_response", id: dialog.id, value: dialog.options[0] });
  await client.next(notice("passed the quality chain"));
  assert.ok(steeredSeen);
  assert.deepEqual(stages, ["simplify", "review", "push"]);
  await client.close();
  assert.equal(git(project.project, "rev-parse", "HEAD"), git(project.project, "ls-remote", "origin", "refs/heads/main").split(/\s+/)[0]);
});

test("real Pi /finish is mutually exclusive with /workflow and stops on an unanswered question", { timeout: 90_000 }, async (t) => {
  const project = await fixture(t, (request) => {
    const { prompt, results } = stageTurn(request, "Finish chain stage ");
    const stage = /Finish chain stage ([a-z-]+)\./.exec(prompt)?.[1];
    assert.equal(stage, "simplify", prompt);
    if (!results.length) {
      return toolCall(request, "codemode", {
        code: 'return await tools.workflow_ask({question:"Keep the rename?",options:["Yes","No"]});',
      });
    }
    return { content: "The chain stops after the unanswered question." };
  });
  await writeFile(join(project.project, "app.txt"), "uncommitted change\n");
  const client = project.open("finish-mutex");
  client.send({ type: "prompt", message: "/finish" });
  const dialog = await client.next(isUI("select"));
  assert.equal(dialog.title, "Keep the rename?");
  client.send({ type: "prompt", message: "/workflow mux Add a small change" });
  await client.next(notice("Wait for the current Pi turn or workflow before starting another."));
  client.send({ type: "extension_ui_response", id: dialog.id, cancelled: true });
  const stopped = await client.next(notice("Finish stopped at simplify"));
  assert.match(stopped.message, /Re-run \/finish/);
  await client.close();
  assert.equal(git(project.project, "rev-list", "--count", "HEAD"), "1");
});
