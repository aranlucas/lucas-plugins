# Lucas Plugins

[![Validation](https://img.shields.io/github/actions/workflow/status/aranlucas/lucas-plugins/ci.yml?branch=main&label=manifests)](https://github.com/aranlucas/lucas-plugins/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)

Install the grocery, workout, travel, repository maintenance and whiteboard tools you need in Claude Code, Cursor or a compatible Agent Plugins v1 client. Each plugin connects to a remote MCP service. You can use it without running a server locally.

![Five plug-in cartridges marked with a basket, barbell, plane, wrench and diagram.](assets/plugins.jpg)

## Available plugins

| Plugin | Use it for | Service source / documentation | Agent workflow |
| --- | --- | --- | --- |
| [`groceries`](plugins/groceries) | Kroger/QFC shopping, saved lists, carts, pantry, meal plans, and deals | [grocery-shopping-mcp](https://github.com/aranlucas/grocery-shopping-mcp) | [shopping-assistant](plugins/groceries/skills/shopping-assistant/SKILL.md) |
| [`workset`](plugins/workset) | Workout planning, set logging, and progress | [Set & Signal](https://github.com/aranlucas/set-and-signal) | [workset-coach](plugins/workset/skills/workset-coach/SKILL.md) |
| [`shipshape`](plugins/shipshape) | A ranked, read-only maintenance queue for your GitHub repositories | [shipshape-mcp](https://github.com/aranlucas/shipshape-mcp) | [shipshape-maintainer](plugins/shipshape/skills/shipshape-maintainer/SKILL.md) |
| [`travel`](plugins/travel) | Flights, hotels, ground transport, rental cars, and itineraries | trvl (private service) | [travel-planner](plugins/travel/skills/travel-planner/SKILL.md) |
| [`system-design-companion`](plugins/system-design-companion) | Create, join, edit, or review a shared Excalidraw architecture diagram | [System Design Companion](https://design.lucasarango.space) | [system-design-companion](plugins/system-design-companion/skills/system-design-companion/SKILL.md) |

Groceries, workset, Shipshape, and System Design Companion use OAuth; complete the
client's sign-in prompt when required. Shipshape and Travel are owner-only. To
connect Travel, open `trvl` in your client's MCP settings and choose Authenticate.
If you previously added `trvl` manually, remove that entry first.

## Install

### Claude Code

```text
/plugin marketplace add aranlucas/lucas-plugins
/plugin install groceries@lucas-plugins
```

Replace `groceries` with any plugin name in the table above.

### Cursor

Open **Settings → Plugins → Add Marketplace → Import from Repo**, enter
`aranlucas/lucas-plugins`, and enable the plugins you need.

### Other compatible clients

Point the client at an individual directory such as `plugins/travel`.
System Design Companion also includes a [Codex manifest](plugins/system-design-companion/.codex-plugin/plugin.json).
Client support beyond the generated Claude and Cursor manifests is host-specific.

## Maintaining manifests

Edit `marketplace.json` and each plugin's `plugin.json`, `mcp.json`, and optional
`cursor.json` (`displayName`), then generate the client manifests and run the checks:

```bash
node scripts/sync.ts
make -k -j2 ci
```

When you change a plugin's MCP address or skills, raise `version` in both its `plugin.json` and
`marketplace.json`. Claude Code skips an update whose version has not changed, so existing
installs would keep the old copy.

`plugins/system-design-companion/.codex-plugin/plugin.json` is maintained separately.

Optional `mcp-tools.json` lists, per MCP server, the tool names a skill may cite and
the commit-pinned `source` URL they came from. When it exists, every backticked
snake_case name in that plugin's skills must be listed, so write other values
without backticked snake_case.

License metadata remains unresolved: groceries and workset declare ISC in their
plugin manifests, while this repository has an MIT [LICENSE](LICENSE) and no
plugin-specific ISC license files. Clarify package versus upstream-service
licensing before changing those declarations.

## Local code checks

Run `pnpm run lint` for repository-wide correctness checks. Husky checks staged
source files and applies the complete Oxforge preset to new files. Use
`pnpm run lint:strict` to see outstanding findings across existing files. The manifest parser intentionally recognizes the same control characters as Python’s splitlines().
