# Pi t-tools

[中文](README.zh.md)

This Pi extension connects [t-tools](https://github.com/timzaak/web-dev-skills) to your Pi session. Give it a task ID and a goal, and the workflow carries the task from requirement to delivery: on-demand research, PRD, technical design, staged implementation, independent acceptance, then a push to the upstream configured for the current branch. Skills, stage protocols, role specs, and verification scripts all resolve from a single t-tools checkout on your machine. The extension passes skill paths, the source root, and the raw arguments into the current Pi session; stage rules and state stay with t-tools.

## What you can do

Daily work has three entry points.

`/workflow` runs a task end to end. Each stage (decision, on-demand research, PRD, design, then the delivery stages confirmed by the design gate) runs in its own Pi context and hands off through on-disk artifacts under `.ai/`, so a long task does not grow a single session, and progress survives restarts:

```text
/workflow csv-export add CSV export to the report list, keeping the current filters
```

When a stage needs a human decision, the question appears in the original Pi session as a choice menu or a text box and stays open until you answer it. Text typed while a run is active does not start a separate turn: it is steered into the running stage's isolated session as additional guidance, applied at the next turn boundary, and the stage re-checks its gate after incorporating it. Pause with `/workflow csv-export --pause`; reopen the same session later and run `/workflow csv-export` to resume the pending question or the current stage. Stages that already ran outside Pi — through `/t-tool` or another agent — are adopted rather than repeated: `/workflow csv-export` without a goal infers the current stage from the task's on-disk `.ai/` artifacts, and a goal is required only when no decision, PRD, or design artifacts exist.

Implementation and testing happen inside their stages. Acceptance is done by a separate read-only session that re-checks the original evidence instead of re-running the work. After each implementation stage passes acceptance, the workflow runs `t-simplify`, `t-review --fix`, and `t-push` in order and pushes to the configured upstream before advancing to the next stage (such as `frontend` or `web-demo`). Each demo stage skips `t-review` and runs `t-simplify` and `t-push` only.

`/t-tool` runs a single skill from the configured source with its raw arguments, or lists every available skill when called without arguments:

```text
/t-tool t-how
/t-tool t-decision sample-feature
```

When you plan and write the code yourself, `/finish` runs just the quality close-out chain on the current worktree changes — `t-simplify`, then `t-review --fix` (reading the preceding simplify report), then `t-push` with remote confirmation. Each stage runs in its own isolated session with the same interaction model as the workflow's quality stages: questions appear in the original session, typed text is steered into the running stage, and review roles are dispatched to read-only subsessions. The chain is stateless by design: a blocked, interrupted, or unanswered run stops with a notice, and the next `/finish` restarts from `t-simplify`. It refuses to start when the review scope (everything but `.ai/`) is clean, and `/workflow` and `/finish` reject each other while one is running:

```text
/finish
```

Stages can run on different models, assigned per stage and per role; see [Per-stage models](#per-stage-models). MCP capabilities such as Context7, Figma, and Chrome DevTools are discovered at runtime through Codemode.

## Quick start

### Prerequisites

- Node.js 22.19 or later.
- Pi 1.8.0 or later.
- A t-tools checkout on this machine as the source; see [Configure the t-tools source](#configure-the-t-tools-source).
- MCP services configured as needed; see [MCP setup](#mcp-setup).

### Try it in this repository

From the repository root:

```powershell
npm ci --ignore-scripts
npm exec -- pi --approve
```

`--approve` makes Pi load this project's `.pi/settings.json` and `.pi/mcp.json` for the session. The project runs with `codemode.mode: "only"`: the model calls tools through the built-in Codemode. Log in to model providers with `/login`, and authorize MCP servers with `/mcp`.

### Use it in another project

From the target project's root, run `pi install <absolute path to this package> --local`, merge this project's Codemode settings and MCP configuration into the target project as needed, then configure the t-tools source.

## Configuration

### Configure the t-tools source

If you do not have a checkout yet, clone the repository to a stable path — it is the single source for every skill, protocol, and script:

```text
git clone git@github.com:timzaak/web-dev-skills.git ~/code/web-dev-skills
```

Keep that path stable: it takes the role of `${CLAUDE_PLUGIN_ROOT}` for all resource references. Agents without an extension mechanism route into the same checkout through the dispatcher described in [use-in-other-agents.md](https://github.com/timzaak/web-dev-skills/blob/main/human/use-in-other-agents.md); this Pi extension registers `/t-tool` and `/workflow` natively and resolves the checkout itself, so no dispatcher skill is needed.

Start Pi from the target project's root. The extension looks for the source in this order: `CLAUDE_PLUGIN_ROOT`, `T_TOOLS_ROOT`, then `.agents/t-tools-source.json` in the target project root. On a new machine, set `T_TOOLS_ROOT` to the absolute path of your t-tools checkout, or run `t-init` to write `.agents/t-tools.json` (team-shared project config committed to Git, declaring `supported_phases`, guide/protocol mappings, and `custom.guides.overrides`, `custom.guides.append`, `custom.protocols.append`) and `.agents/t-tools-source.json` (machine-local source root, gitignored). When `.agents/t-tools.json` is present, `/t-tool`, `/workflow`, and `/finish` validate it against `protocols/project-routing-contract.md` (rejecting forbidden `custom.protocols.overrides` or missing targets) and inject its resolved mapping and local overrides into skill, stage, and read-only worker prompts. Without `.agents/t-tools.json`, `/t-tool` and `/finish` fall back to `${CLAUDE_PLUGIN_ROOT}` defaults, while `/workflow` requires `supported_phases` in `.agents/t-tools.json` and stops with a prompt to run `t-init` when missing. The `.agents/t-tools-source.json` file's `models` section assigns models to workflow stages; see [Per-stage models](#per-stage-models).

### MCP setup

Servers are configured in `.pi/mcp.json` following the tool requirements in the [t-tools README](https://github.com/timzaak/web-dev-skills). The file holds secrets and is gitignored: copy [`.pi/mcp.json.example`](.pi/mcp.json.example), fill in your keys, then open `/mcp` inside Pi to check connections and authorize.

| MCP | Enabling and verifying |
| --- | --- |
| Context7 | Use the standard remote endpoint. Have Codemode call `resolve_library_id` first, then call `query_docs` with the returned library ID. To draw on account quota, switch to the OAuth endpoint or configure an API key through environment variables as described in the official docs. |
| Zhipu Web Search | The web search MCP that comes with the Coding Plan; quota counts against plan credits. The server name is `web-search`, and the `Authorization: Bearer` key goes directly into the local `.pi/mcp.json` (the file stays out of Git; copy it from the example and fill in the key). Call `describeNamespace("mcp__web-search")` to inspect the tools, then call `web_search_prime`; use `search_recency_filter` and `search_domain_filter` to narrow results. Pi refuses to connect to this server when the key cannot be resolved. |
| Figma | Select `figma` in `/mcp` and authorize. Verify with `get_metadata` on a node you can access. Asset workflows also need the remote tool `download_assets`. Figma restricts clients and accounts, so the actual authorization result decides what works. |
| Chrome DevTools | Enabled by default. Call `list_pages` after connecting to verify; disable it in `/mcp` if you do not need it. It starts its own headless Chrome, so Chrome must be installed locally. |

Figma uses the official remote OAuth endpoint; Pi stores the authorization on your machine. Once a server is connected, Codemode can discover its tools with `describeNamespace("mcp__context7")`, `describeNamespace("mcp__figma")`, or `searchTools()`. Codemode turns hyphens into underscores in JavaScript call names, for example `tools.mcp__context7__resolve_library_id(...)`.

Asset conversion for Figma needs `ffmpeg`, `ffprobe`, `svgo`, and `kyz`; the t-tools asset guides handle their setup. See the [Pi MCP docs](https://github.com/earendil-works/pi/blob/v1.8.0/packages/coding-agent/docs/mcp.md), the [Context7 client setup docs](https://context7.com/docs/resources/all-clients), and the [Figma remote server docs](https://developers.figma.com/docs/figma-mcp-server/remote-server-installation/).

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

Model references use Pi's `provider/id` format with a mandatory provider prefix; append `:thinking` to pick a thinking level (`off`, `minimal`, `low`, `medium`, `high`, `xhigh`, `max`). Available models are the ones with credentials in Pi; list them with `/model`. Without `:thinking`, the session's current thinking level applies.

- `stages` keys: `decision`, `research`, `prd`, `design`, `simplify`, `review`, `push`, plus the delivery stage ids declared in the target project's `.agents/t-tools.json` `supported_phases` (such as `backend`, `frontend`, `implementation`, `pi`, `web-demo`). The `simplify`, `review`, and `push` keys also configure the `/finish` chain.
- `roles` keys: `design` (module design drafting), `accept` (independent acceptance), `simplify-reviewer`, `review-finder`, `review-verifier`, one per read-only subsession a stage dispatches. The three review roles apply to `/workflow` and `/finish` alike.
- Resolution order: the role's entry in `roles`, then the stage's entry in `stages`, then `default`; if none matches, the current Pi session's model is inherited.

`/workflow` and `/finish` validate key names and model availability when they start: invalid input is reported with the specific error, and no stage starts. The status bar shows the model the current stage uses. Even when `root` comes from an environment variable, `models` is still read from this file. The file is per-machine and gitignored, and `t-init` writes it; rerunning `t-init` only updates `root` and `revision` and leaves `models` untouched.

## Workflow details

Run `/workflow <task-id> <goal>` in a Pi session with Codemode enabled. The goal is required only for brand-new tasks: when no run is saved in the session, `/workflow <task-id>` adopts the task from its decision, PRD, or design artifacts, starting at the inferred stage (decision, research, PRD, or design — never past the design gate) with a goal derived from the artifacts. The extension reads the project's `supported_phases` from `.agents/t-tools.json`, resolves acceptance roles by phase category per `protocols/task-phase-execution.md`, and, after acceptance in the implementation and demo stages, commits and pushes to the upstream configured for the current branch. Pushes run the target project's local CI.

Pi creates an isolated context for each part: task setup, on-demand research, PRD, technical design, and each delivery stage, handing off through artifacts under `.ai/`. The design gate confirms the delivery stage order for this run, for example `implementation -> web-demo`, or `pi` alone for extension-package work. Questions that need a human decision are answered in the original Pi session, and any text typed while the workflow runs is steered into the running stage session as guidance (queued for the next stage when no stage session is live). Module design, acceptance, and code review can be dispatched to separate read-only subsessions.

After each implementation stage finishes implementation, testing, and independent acceptance, the workflow runs `t-simplify`, `t-review --fix` (reading the preceding `t-simplify` report when present), and `t-push` in order. Once the remote confirms the push, the workflow advances to the next applicable stage (the next implementation stage or a demo stage such as `web-demo`). After a demo stage passes acceptance, `t-review` is skipped and only `t-simplify` and `t-push` run. Target projects should ignore local `.ai/` drafts and evidence in Git. Formal PRD publishing is triggered separately through the entries in the next section.

Typing during an active run pushes guidance into the running stage instead of starting a separate turn; press Esc or use `/workflow <task-id> --pause` to pause. After cancelling, exiting, or hitting a blocker, reopen the original Pi session and run `/workflow <task-id>` to resume the pending question or the current stage. When a push fails, the t-push recovery record is kept, and the retry reuses the same push session.

## Run a single skill manually

```text
/t-tool
/t-tool t-how
/t-tool t-decision sample-feature
/t-tool t-prd sample-feature
/t-tool t-design sample-feature
/t-tool t-super-run sample-feature --phase implementation
/t-tool t-prd-publish sample-feature
```

Each command runs one stage of the same workflow: it checks the stage's inputs, handles the problems it finds, and keeps the workflow state and verification evidence under `.ai/`. Use `t-task` and `t-run` when you want to review the plan item by item. Commits and pushes correspond to `t-push`, which requires the target branch's remote tracking to be set up. `/t-tool` without arguments lists the available skills.

## Development

This section is for changes to the extension itself. Dev dependencies pin Pi 1.8.0. Commands, preconditions, and cleanup boundaries for type checking, isolated load smoke (`npm run smoke:pi`), the Pi RPC and workflow tests, local CI, project mapping validation, and package content checks are maintained in [scripts/index.md](scripts/index.md); read that index before running any check.
