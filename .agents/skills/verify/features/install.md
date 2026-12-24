# Install

A user adds the marketplace to Claude Code and installs plugins from it by name.

## Sub-features

- The catalog and every plugin manifest pass validation
- Every plugin in the catalog installs
- Each brings its skill and its MCP server at the listed version
- An unknown name is refused

## How to get to it (user POV)

Run `/plugin marketplace add aranlucas/lucas-plugins`, then `/plugin install <name>@lucas-plugins`.

## Driving it with the claude CLI

Preconditions: the shell and baseline from [README.md](README.md).

1. Install everything in the catalog. Expect, for each plugin, `Validation passed`, a success line, its name and version, one skill and one MCP server.

   ```sh
   jq -r '.plugins[].name' marketplace.json | while read -r p; do
     cl plugin validate "plugins/$p" | tail -1; cl plugin install "$p@lucas-plugins"; cl plugin details "$p" | grep -E "^$p|Skills|MCP servers"
   done 2>&1 | tee "$EVIDENCE/install.txt"
   ```

2. Compare what was installed with this checkout. Expect `versions match` and `files match`. `files match` counts only after `versions match`, which shows that every plugin is there.

   ```sh
   jq -r '.plugins | to_entries[] | .key + " " + .value[0].version' "$RUN/home/config/plugins/installed_plugins.json" | sort > "$RUN/got"
   jq -r '.plugins[] | .name + "@lucas-plugins " + .version' marketplace.json | sort | diff - "$RUN/got" && echo 'versions match'
   (jq -r '.plugins | to_entries[] | (.key | split("@")[0]) + " " + .value[0].installPath' "$RUN/home/config/plugins/installed_plugins.json" | while read -r p at; do diff -r -x .DS_Store "plugins/$p" "$at" || exit 1; done) && echo 'files match'
   ```

3. Ask for a plugin that does not exist. Expect an error that names it, and `exit 1`.

   ```sh
   cl plugin install nope@lucas-plugins 2>&1; echo "exit $?"
   ```

## Gotchas

- The install step copies files. It does not contact any MCP server.
