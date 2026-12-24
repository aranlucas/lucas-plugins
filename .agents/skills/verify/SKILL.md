---
name: verify
description: Verify the Lucas Plugins marketplace the way a user gets it. Adds this checkout as a marketplace in an isolated Claude Code config, installs every plugin, and checks that each MCP address answers. Use after changing a manifest, `mcp.json`, a skill or `scripts/sync.py`. Skip for changes to repo docs or tests only.
---

# Verify the plugin marketplace

`make -k -j2 ci` is the repo's own gate. It checks files. This skill installs the plugins.

## Launch

Needs Python 3, `jq`, `curl` and the `claude` CLI. No secrets, no ports, no sign-in. `CLAUDE_CONFIG_DIR` keeps your own Claude Code setup untouched, so do not skip it. Run everything in one shell, from the repo root.

```sh
python3 scripts/sync.py --check
OUT=$(mktemp -d); export CLAUDE_CONFIG_DIR=$OUT/claude; mkdir "$OUT/claude"
claude plugin validate . && claude plugin marketplace add "$PWD"
```

Ready when the marketplace is added. A warning about `metadata.targets` is known: Claude Code ignores that field.

## Drive

1. Install every plugin in the catalog. Each one succeeds, the versions match `marketplace.json`, and each shows its skill and its MCP server.

```sh
for p in $(jq -r '.plugins[].name' marketplace.json); do
  claude plugin validate "plugins/$p" | tail -1; claude plugin install "$p@lucas-plugins"
  claude plugin details "$p" | grep -E "^$p|Skills|MCP servers"
done
jq -r '.plugins[] | .name + " " + .version' marketplace.json
```

2. Every MCP address answers. This sends no token and calls no tool. All five answered `401` when this was written, which means the server is up and wants a sign-in. `404`, `000` or `5xx` means the plugin is broken for users.

```sh
for f in plugins/*/mcp.json; do for url in $(jq -r '.mcpServers[].url' $f); do
  echo "$(curl -s -m 20 -o /dev/null -w '%{http_code}' -X POST -H 'content-type: application/json' -H 'accept: application/json, text/event-stream' -d '{"jsonrpc":"2.0","id":1,"method":"tools/list"}' $url) $f $url"
done; done
```

3. Read the changed `SKILL.md` as the agent that gets it: each step can be done with the tools it names.

Then try to break it, in a copy:

```sh
git clone -q . "$OUT/copy" && cd "$OUT/copy"
sync() { python3 scripts/sync.py "$@"; echo "exit $?"; git checkout -q .; }
jq '.version = "9.9.9"' plugins/travel/plugin.json > "$OUT/p" && cp "$OUT/p" plugins/travel/plugin.json; sync             # 4
echo 'Use `buy_everything`.' >> plugins/groceries/skills/shopping-assistant/SKILL.md; sync --check                       # 5
echo '{"mcpServers":{}}' > plugins/travel/.mcp.json; sync --check                                                        # 6
echo '{bad' > plugins/travel/mcp.json; sync                                                                              # 7
cd - > /dev/null
```

4. A version that differs from the catalog exits 1 and writes nothing.
5. A skill that names a tool the server does not have exits 1.
6. A hand-edited generated file exits 1 as out of date.
7. Broken JSON exits 1 with the file name, not a traceback.

Signing in, and any tool call on groceries, travel, workset or shipshape, uses a real account. Carts, bookings and logs are real. Ask first.

## Clean up

```sh
unset CLAUDE_CONFIG_DIR; rm -rf "${OUT:?}"
```

## Report

Give the install result per plugin, the status code per address, and the result of each break attempt. Say that sign-in and tool calls were not tested, and that Cursor was not opened.
