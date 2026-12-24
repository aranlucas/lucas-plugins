# Sync

`scripts/sync.py` checks the portable manifests and writes the Claude and Cursor files from them. A maintainer runs it after each edit.

## Sub-features

- A changed description reaches every generated file
- `--check` reports drift and writes nothing
- Bad input is refused before any file is written

## How to get to it (user POV)

Edit a plugin's `plugin.json`, `mcp.json` or skill, then run `python3 scripts/sync.py`.

## Driving it with a shell

Preconditions: the shell and baseline from [README.md](README.md). Every step gets a fresh copy, so nothing is restored with Git.

1. Set up the helper. `try <edit> [flag]` copies the checkout, runs the edit there, runs the script, and says whether the script changed any file.

   ```sh
   try() { (T=$(mktemp -d "${RUN:?}/try.XXXXXX") && git ls-files | tar -cf - -T - | tar -xf - -C "$T" && cd "$T" || exit 9
     echo "== $1"; eval "$1"; sums() { find . -type f ! -path '*/__pycache__/*' -exec shasum {} + | sort; }; sums > "$T.a"
     python3 -B scripts/sync.py ${2:+"$2"}; echo "exit $?"; sums > "$T.b"; diff "$T.a" "$T.b" > "$T.d" && echo 'wrote nothing' || grep '^>' "$T.d" | cut -c45-) 2>&1 | tee -a "$EVIDENCE/sync.txt"; }
   edit() { jq "$2" "$1" > "${1}.new" && mv "${1}.new" "$1"; }
   ```

2. Change a plugin description. Expect `exit 0` and exactly two files: the Claude and the Cursor `plugin.json` of travel.

   ```sh
   try 'edit plugins/travel/plugin.json ".description = \"Changed\""'
   ```

3. Break five things. Expect `exit 1` and `wrote nothing` each time, with a message about: the version, the tool `buy_everything`, a stale `.mcp.json`, invalid JSON in `mcp.json`, and a missing `SKILL.md`. No message is a traceback.

   ```sh
   try 'edit plugins/travel/plugin.json ".version = \"9.9.9\""'
   try 'echo "Use \`buy_everything\`." >> plugins/groceries/skills/shopping-assistant/SKILL.md'
   try 'echo "{}" > plugins/travel/.mcp.json' --check
   try 'echo "{bad" > plugins/travel/mcp.json'
   try 'rm plugins/workset/skills/workset-coach/SKILL.md'
   grep -c Traceback "$EVIDENCE/sync.txt"
   ```

## Gotchas

- The generated files are committed. After a real edit, commit them with the source.
- The copy holds tracked files as they are on disk, so uncommitted edits are tested too. A new file must be added to Git first.
