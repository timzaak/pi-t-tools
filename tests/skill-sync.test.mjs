import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "node:test";

const read = (path) => readFile(new URL(path, import.meta.url), "utf8");

test("the two t-tool dispatcher SKILL.md copies stay identical", async () => {
  assert.equal(await read("../.agents/skills/t-tool/SKILL.md"), await read("../.claude/skills/t-tool/SKILL.md"));
});
