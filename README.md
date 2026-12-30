# Pi t-tools

[中文](README.zh.md)

This Pi extension plugs [t-tools](https://github.com/timzaak/web-dev-skills) into your Pi session. Give it a task ID and a goal, and the workflow carries the task from requirement to delivery — and pushes it to the upstream configured for the current branch.

## Why this extension

- **One command from goal to delivery.** `/workflow csv-export add CSV export to the report list` runs on-demand research, PRD, technical design, staged implementation, independent acceptance, and the push — in order, without babysitting.
- **Every stage in its own Pi context.** Stages hand off through on-disk artifacts under `.ai/`, so a long task never bloats a single session and progress survives restarts: reopen the session and `/workflow csv-export` resumes the pending question or the current stage. Stages already run outside Pi — through `/t-tool` or another agent — are adopted, not repeated.
- **Phase execution.** `/workflow` uses `t-run` and resumes from `.ai/super-run/`. For interactive demos, run `--phase ux-walkthrough` for AI browser UX verification before planning the demo. Run a phase directly with `/t-tool t-run csv-export --phase web-demo`.
- **Acceptance that re-checks the evidence.** Implementation and testing happen inside their stages; a separate read-only session verifies the original evidence instead of re-doing the work. After each implementation stage passes acceptance, the workflow runs `t-simplify`, `t-review --fix`, and `t-push` before advancing to the next stage; demo stages skip `t-review`.
- **You stay in the loop.** Questions that need a human decision appear in your original session and stay open until answered; text typed while a run is active is steered into the running stage as guidance.
- **A model per job.** Stages and roles can run on different models — cheap drafts, strong reviews; see [Per-stage models](#per-stage-models).
- **One source of truth.** Skills, stage protocols, role specs, and verification scripts all resolve from a single t-tools checkout, and the target project's `.agents/t-tools.json` declares its delivery phases and guide/protocol mapping.
- **MCP when you need it.** Context7, Figma, Chrome DevTools, web search, and friends are discovered at runtime through Codemode.
- **Wrote the code yourself?** `/finish` runs just the quality close-out chain (`t-simplify` → `t-review --fix` → `t-push`) on the current worktree changes, with the same isolated sessions and interaction model.
- **Single skill on demand.** `/t-tool <skill> [args...]` runs any t-tools skill with its raw arguments, and `/t-tool` with no arguments lists them all. What each skill does is documented in the [t-tools README](https://github.com/timzaak/web-dev-skills).

## Quick start

### Prerequisites

- Node.js 22.19 or later.
- Pi 1.8.0 or later.
- A t-tools checkout on this machine; see [Configure the t-tools source](#configure-the-t-tools-source).
- MCP services configured as needed; see [MCP setup](#mcp-setup).

### Try it in this repository

From the repository root:

```bash
npm ci --ignore-scripts
npm exec -- pi --approve
```

`--approve` makes Pi load this project's `.pi/settings.json` and `.pi/mcp.json` for the session. The project runs with `codemode.mode: "only"`: the model calls tools through the built-in Codemode. Log in to model providers with `/login`, and authorize MCP servers with `/mcp`. Then start a task:

```text
/workflow sample-feature add CSV export to the report list, keeping the current filters
```

### Use it in another project

From the target project's root, run `pi install <absolute path to this package> --local`, merge this project's Codemode settings and MCP configuration into the target project as needed, then configure the t-tools source.

### Configure the t-tools source

Clone the repository to a stable path — it is the single source for every skill, protocol, and script, and it takes the role of `${CLAUDE_PLUGIN_ROOT}` for all resource references:

```text
git clone git@github.com:timzaak/web-dev-skills.git ~/code/web-dev-skills
```

Start Pi from the target project's root. The extension resolves the source in this order: `CLAUDE_PLUGIN_ROOT`, then `T_TOOLS_ROOT`, then `.agents/t-tools-source.json` in the target project root. `t-init` writes the two `.agents/` files: `t-tools.json` — team-shared and committed to Git, declaring `supported_phases` and the guide/protocol mapping (`/workflow` requires it) — and `t-tools-source.json` — machine-local and gitignored, holding the source root and the optional `models` section.

### MCP setup

Servers are configured in `.pi/mcp.json` (project-local) or `~/.pi/agent/mcp.json` (global, shared across all projects — recommended for `context7` and `web-search`) following the tool requirements in the [t-tools README](https://github.com/timzaak/web-dev-skills). The file holds secrets and is gitignored: copy [`.pi/mcp.json.example`](.pi/mcp.json.example), fill in your keys, then open `/mcp` inside Pi to check connections and authorize.

| MCP | Enabling and verifying |
| --- | --- |
| Context7 | Use the standard remote endpoint. Have Codemode call `resolve_library_id` first, then call `query_docs` with the returned library ID. To draw on account quota, switch to the OAuth endpoint or configure an API key through environment variables as described in the official docs. |
| Zhipu Web Search | The web search MCP that comes with the Coding Plan; quota counts against plan credits. The server name is `web-search`, and the `Authorization: Bearer` key goes directly into the local `.pi/mcp.json` (the file stays out of Git; copy it from the example and fill in the key). Call `describeNamespace("mcp__web-search")` to inspect the tools, then call `web_search_prime`; use `search_recency_filter` and `search_domain_filter` to narrow results. Pi refuses to connect to this server when the key cannot be resolved. |
| Figma | Select `figma` in `/mcp` and authorize. Verify with `get_metadata` on a node you can access. Asset workflows also need the remote tool `download_assets`. Figma restricts clients and accounts, so the actual authorization result decides what works. |
| Chrome DevTools | Enabled by default. Call `list_pages` after connecting to verify; disable it in `/mcp` if you do not need it. It starts its own headless Chrome, so Chrome must be installed locally. |

Once a server is connected, Codemode discovers its tools with `describeNamespace("mcp__context7")` or `searchTools()`; hyphens become underscores in JavaScript call names (`tools.mcp__context7__resolve_library_id(...)`). Figma remote OAuth stores its authorization on your machine. Figma asset conversion additionally needs `ffmpeg`, `ffprobe`, `svgo`, and `kyz`; the t-tools asset guides handle their setup. Further reading: [Pi MCP docs](https://github.com/earendil-works/pi/blob/v1.8.0/packages/coding-agent/docs/mcp.md), [Context7 client setup docs](https://context7.com/docs/resources/all-clients), and the [Figma remote server docs](https://developers.figma.com/docs/figma-mcp-server/remote-server-installation/).

### Per-stage models

Stages can run on different models. Put a `models` section next to `root` in the target project's `.agents/t-tools-source.json`:

```json
{
  "root": "/Users/you/code/web-dev-skills",
  "models": {
    "default": "anthropic/claude-sonnet-4-5",
    "stages": {
      "decision": "openai/gpt-5:low",
      "design": "anthropic/claude-opus-4-6:high",
      "implementation": "anthropic/claude-sonnet-4-5:high",
      "review": "anthropic/claude-opus-4-6",
      "push": "anthropic/claude-haiku-4-5"
    },
    "roles": {
      "accept": "anthropic/claude-opus-4-6",
      "review-verifier": "anthropic/claude-opus-4-6"
    }
  }
}
```

Model references use Pi's `provider/id` format with a mandatory provider prefix; append `:thinking` (`off`, `minimal`, `low`, `medium`, `high`, `xhigh`, `max`) to pick a thinking level. Available models are the ones with credentials in Pi; list them with `/model`. Without `:thinking`, the session's current thinking level applies.

- `stages` keys: `decision`, `research`, `prd`, `design`, `simplify`, `review`, `push`, plus the delivery stage ids declared in the target project's `.agents/t-tools.json` `supported_phases` (such as `backend`, `frontend`, `implementation`, `pi`, `web-demo`). The `simplify`, `review`, and `push` keys also configure the `/finish` chain.
- `roles` keys: `design` (module design drafting), `accept` (independent acceptance), `scout` (read-only codebase search via `tools.scout`), `simplify-reviewer`, `review-finder`, `review-verifier` — one per read-only subsession dispatched by a stage or `/t-tool`.
- Resolution order: the role's entry in `roles`, then the stage's entry in `stages`, then `default`; if none matches, the current Pi session's model is inherited.

`/workflow` and `/finish` validate key names and model availability when they start: invalid input is reported with the specific error, and no stage starts. The status bar shows the model the current stage uses. Even when `root` comes from an environment variable, `models` is still read from this file; the file is per-machine, gitignored, and written by `t-init`, which leaves `models` untouched on rerun.

## Development

This section is for changes to the extension itself. Dev dependencies pin Pi 1.8.0. Commands, preconditions, and cleanup boundaries for type checking, isolated load smoke (`npm run smoke:pi`), the Pi RPC and workflow tests, local CI, project mapping validation, and package content checks are maintained in [scripts/index.md](scripts/index.md); read that index before running any check.
