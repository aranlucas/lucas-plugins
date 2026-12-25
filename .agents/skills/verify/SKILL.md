---
name: verify
description: Verify the Lucas Plugins marketplace the way a user gets it. Adds this checkout as a marketplace in an isolated Claude Code config, installs every plugin, checks that each one contacts its MCP address on a local stand-in, and breaks manifests in a copy. Use after changing a manifest, `mcp.json`, a skill or `scripts/sync.py`. Skip for changes to repo docs or tests only.
---

# Verify the plugin marketplace

`make -k -j2 ci` is the repo's own gate. It checks files. This skill installs the plugins.

## Launch

Needs Python 3, `jq` and the `claude` CLI. No secrets and no sign-in. Run everything in one shell, from the repo root. Two runs can go side by side.

`cl` runs Claude Code with a temporary home and config folder, so your own setup is neither read nor changed. Never call `claude plugin` without it.

```sh
RUN=$(mktemp -d) && : > "$RUN/.verify-run" && EVIDENCE=${VERIFY_EVIDENCE:-$(mktemp -d)} && REPO=$PWD && mkdir "$RUN/home" "$RUN/work" && echo "evidence: $EVIDENCE"
cl() { env HOME="${RUN:?}/home" CLAUDE_CONFIG_DIR="${RUN:?}/home/config" DISABLE_AUTOUPDATER=1 CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1 claude "$@" < /dev/null; }
snap() { { git -C "$REPO" status --porcelain; git -C "$REPO" diff --binary; } | shasum; }; BEFORE=$(snap)
python3 scripts/sync.py --check && cl plugin validate . && cl plugin marketplace add "$REPO" && echo ready
```

Ready when it prints `ready`.

## Doctor

Read-only. Expect the commit you mean to test, the tool versions, and `this checkout`: the isolated config has one marketplace, and it points here.

```sh
git log -1 --format='%h %s'; git status --short; python3 --version; jq --version; cl --version
[ "$(jq -r '.[].installLocation' "$RUN/home/config/plugins/known_marketplaces.json")" = "$REPO" ] && echo 'this checkout'
```

## Drive

Run all three, in this order. [features/README.md](features/README.md) holds the baseline and proof rules.

- [features/install.md](features/install.md): add the marketplace and install every plugin.
- [features/mcp-connection.md](features/mcp-connection.md): each installed plugin contacts its own address, on a local stand-in.
- [features/sync.md](features/sync.md): bad manifests are refused before anything is written.

For a changed `SKILL.md`, also read it as the agent that gets it: each step can be done with the tools it names.

## Evidence

`$EVIDENCE` holds `install.txt`, `mcp.txt` and `sync.txt` with what each command printed, and `requests.txt` with every request the stand-in received.

## Clean up

```sh
[ -z "${STUB:-}" ] || { kill "$STUB"; wait "$STUB" 2> /dev/null; }
cd "$REPO"; [ "$BEFORE" = "$(snap)" ] && echo 'checkout unchanged'
[ -f "${RUN:?}/.verify-run" ] && rm -rf "$RUN"; ls "$EVIDENCE"; echo "evidence kept: $EVIDENCE"
```

## Report

Give the install result per plugin, the connection line per server, and the result of each break attempt. Say that the real servers, sign-in and tool calls were not tested, and that Cursor and Codex were not opened. Those servers hold real carts, bookings and logs, so ask before you use them.
