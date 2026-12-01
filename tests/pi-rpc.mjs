import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";

export const packageRoot = fileURLToPath(new URL("..", import.meta.url));
export const piCli = join(packageRoot, "node_modules", "@earendil-works", "pi-coding-agent", "dist", "bundle", "cli.js");

/** Spawn Pi in RPC mode (t-tools source env vars scrubbed) and return a line-based event client. */
export function openPiClient({ cwd, args = [], env = {} }) {
  const childEnv = { ...process.env, ...env };
  delete childEnv.CLAUDE_PLUGIN_ROOT;
  delete childEnv.T_TOOLS_ROOT;
  const child = spawn(process.execPath, [piCli, "--mode", "rpc", "--approve", "--offline", ...args], {
    cwd, env: childEnv, stdio: ["pipe", "pipe", "pipe"],
  });
  const closed = once(child, "close");
  let errors = "";
  child.stderr.setEncoding("utf8").on("data", (data) => { errors += data; });
  const lines = createInterface({ input: child.stdout });
  const events = lines[Symbol.asyncIterator]();
  return {
    send(request) {
      child.stdin.write(`${JSON.stringify(request)}\n`);
    },
    async next(matches) {
      for (;;) {
        const { value, done } = await events.next();
        if (done) assert.fail(`Pi RPC closed. ${errors}`);
        const event = JSON.parse(value);
        if (matches(event)) return event;
      }
    },
    async close() {
      lines.close();
      child.kill();
      await closed;
    },
  };
}
