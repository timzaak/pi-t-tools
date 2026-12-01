---
name: t-tool
description: Dispatcher for the t-tools plugin. Use when the user types "/t-tool <skill-name>".
---

# t-tool — t-tools Project Routing Entry

Thin routing entry installed by t-init. It does not copy plugin content; it resolves the single source root and runs the skill there.

## Invocation

```
/t-tool <skill-name> [args...]
```

No argument → run `ls <SOURCE_ROOT>/skills/` to list available sub-skills, then stop.

## Source Resolution

Resolve `<SOURCE_ROOT>` in this order; the first hit wins:

1. `${CLAUDE_PLUGIN_ROOT}` — defined when the t-tools plugin is loaded in the current session.
2. `T_TOOLS_ROOT` environment variable — absolute path to a clone of the t-tools repository.
3. `.agents/t-tools-source.json` in the project root — `{"root": "<absolute path>"}` recorded by t-init on this machine.
4. No hit → stop and tell the user: clone the t-tools repository, then either set `T_TOOLS_ROOT` or write `.agents/t-tools-source.json` with `{"root": "<clone path>"}`. That file is gitignored and per machine.

## Procedure

1. Read `<SOURCE_ROOT>/skills/<skill-name>/SKILL.md`. Missing → list the directory and stop.
2. Execute it as the active skill. Substitute `${CLAUDE_PLUGIN_ROOT}` with `<SOURCE_ROOT>`; sibling resources (`agents/`, `protocols/`, `guides/`, `templates/`, `scripts/`) resolve under the same root.
3. Complete its full flow; do not re-dispatch.
