---
name: verify
description: Verify the Lucas Plugins marketplace the way a user gets it. Adds this checkout as a marketplace in an isolated Claude Code config, installs every plugin, checks that each one contacts its MCP address on a local stand-in, and breaks manifests in a copy. Use after changing a manifest, `mcp.json`, a skill or `scripts/sync.ts`. Skip for changes to repo docs or tests only.
---

# Verify the plugin marketplace

`make -k -j2 ci` is the repo's own gate. It checks files. This skill installs the plugins.

## Launch

Use `ps` and `lsof` in the same shell throughout. Each server holds the run marker open on descriptor 9. Stop on any error. If ownership cannot be checked, keep the directories and retry after restoring inspection.

Needs Node.js 24, Python 3, `jq` and the `claude` CLI. No secrets and no sign-in. Run everything in one shell, from the repo root. Two runs can go side by side.

`cl` runs Claude Code with a temporary home and config folder, so your own setup is neither read nor changed. Never call `claude plugin` without it.

```sh
scratch_dir() { local d; d=$(mktemp -d "${TMPDIR:-/tmp}/verify.XXXXXXXX") && [ -n "$d" ] && cd "$d" && pwd -P; }
prepare() {
  umask 077
  RUN= EVIDENCE= SEAL= REPO=$PWD STUB= SAVED_STUB= P=
  EVIDENCE=${VERIFY_EVIDENCE:-$(scratch_dir)} && [ -n "$EVIDENCE" ] && [ ! -L "$EVIDENCE" ] && mkdir -p "$EVIDENCE" &&
    EVIDENCE=$(cd "$EVIDENCE" && pwd -P) && RUN=$(scratch_dir) &&
    mkdir "$RUN/home" "$RUN/work" && owned init && SEAL=$(cat "$RUN/.verify-run") && echo "evidence kept in $EVIDENCE"
}
owned() {
  [ "${STUB+x}${SAVED_STUB+x}" = xx ] && [ "$STUB" = "$SAVED_STUB" ] || return 1
  python3 - "$1" "$SEAL" "$RUN" "$EVIDENCE" "$REPO" "$STUB" "$P" <<'PYTHON'
import json, os, signal, subprocess, sys, time
from pathlib import Path
mode, seal, *args = sys.argv[1:]
run, evidence, repo = dirs = list(map(Path, args[:3]))
def need(ok):
    if not ok: sys.exit("STOP: cannot verify ownership")
for d in dirs:
    need(d.is_absolute() and d.resolve(strict=True) == d and d.is_dir())
need(len(set(dirs)) == 3 and run not in evidence.parents and run not in repo.parents)
marker = run / ".verify-run"
identity = json.dumps([(str(d), d.stat().st_dev, d.stat().st_ino) for d in dirs])
if mode == "init":
    with marker.open("x") as out: out.write(identity)
    sys.exit()
need(marker.is_file() and not marker.is_symlink() and marker.read_text() == seal == identity)
stub, port = args[3:]
record = run / "port"
need(not record.is_symlink() and (not record.exists() or record.is_file()))
if port: need(record.read_text().strip() == port)
roles = [(stub, run)]
def inspect():
    live = []
    for value, cwd in roles:
        if not value: continue
        need(value.isdecimal() and int(value) > 1)
        try: os.kill(int(value), 0)
        except ProcessLookupError: continue
        live.append((int(value), cwd))
    ids = [os.getpid(), os.getppid()] + [p for p, _ in live]
    query = ",".join(map(str, ids))
    ps = subprocess.check_output(["ps","-p",query,"-o","pid="], text=True)
    files = subprocess.check_output(["lsof","-a","-p",query,"-d","cwd,9","-Fpfni"], text=True)
    rows = {int(row.splitlines()[0]): row.splitlines() for row in ("\n"+files).split("\np")[1:]}
    need(len(ids) == len(set(ids)) and set(map(int, ps.split())) == set(ids) == rows.keys())
    for p, cwd in live:
        need({"n"+str(cwd), "f9", "n"+str(marker), "i"+str(marker.stat().st_ino)} <= set(rows[p]))
    if not live and record.exists():
        import socket
        with socket.socket() as sock:
            sock.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
            sock.bind(("127.0.0.1", int(record.read_text())))
    return live
live = inspect()
if mode == "gone": need(not live)
if mode == "ready": need(len(live) == len(roles))
if mode == "stop":
    for p, cwd in live:
        if (p, cwd) in inspect(): os.kill(p, signal.SIGTERM)
        for _ in range(100):
            try: os.kill(p, 0)
            except ProcessLookupError: break
            time.sleep(.1)
        else: sys.exit("STOP: still running")
    need(not inspect())
PYTHON
}
if prepare; then
cl() { env HOME="${RUN:?}/home" CLAUDE_CONFIG_DIR="${RUN:?}/home/config" DISABLE_AUTOUPDATER=1 CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1 claude "$@" < /dev/null; }
snap() { { git -C "$REPO" status --porcelain; git -C "$REPO" diff --binary; } | shasum; }; BEFORE=$(snap)
node scripts/sync.ts --check && cl plugin validate . && cl plugin marketplace add "$REPO" && echo ready
else echo "STOP: setup failed"; false; fi
```

Ready when it prints `ready`.

## Doctor

Read-only. Expect the commit you mean to test, the tool versions, and `this checkout`: the isolated config has one marketplace, and it points here.

```sh
owned check && git --no-pager log -1 --format='%h %s' && git status --short && node --version && python3 --version && jq --version && cl --version &&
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
clean_up() {
  owned stop &&
  cd "$REPO" && [ "$BEFORE" = "$(snap)" ] && echo 'checkout unchanged' &&
  owned gone && rm -rf "${RUN:?}" && ls "$EVIDENCE" && echo "evidence kept: $EVIDENCE"
}
clean_up
```

## Report

Give the install result per plugin, the connection line per server, and the result of each break attempt. Say that the real servers, sign-in and tool calls were not tested, and that Cursor and Codex were not opened. Those servers hold real carts, bookings and logs, so ask before you use them.
