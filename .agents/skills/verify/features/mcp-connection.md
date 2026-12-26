# MCP connection

An installed plugin connects Claude Code to its remote MCP server. A local stand-in takes the place of the real servers here, without sign-in.

## Sub-features

- Each plugin contacts its own address
- A server that is down shows as a failure

## How to get to it (user POV)

Install a plugin, then open `/mcp` or run `claude mcp list`.

## Driving it with the claude CLI

Preconditions: the shell and baseline from [README.md](README.md). This uses its own config folder and a copy of the repo, because an install from the real catalog would contact the live servers.

1. Start a stand-in on a free port. It speaks just enough MCP to connect, offers no tools, and writes down each request. Expect `stand-in up`.

   ```sh
   start_stub() {
   owned check && [ -z "$STUB" ] || return 1
   (cd "$RUN" && exec python3 -c 'import json, sys
   from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
   class H(BaseHTTPRequestHandler):
       protocol_version = "HTTP/1.1"
       def do_POST(self):
           m = json.loads(self.rfile.read(int(self.headers["content-length"]))); print(self.path, m["method"], flush=True)
           result = {"tools": []} if m["method"] != "initialize" else {"protocolVersion": m["params"]["protocolVersion"], "capabilities": {"tools": {}}, "serverInfo": {"name": "stand-in", "version": "1"}}
           self.answer(200, json.dumps({"jsonrpc": "2.0", "id": m["id"], "result": result}).encode()) if "id" in m else self.answer(202, b"")
       def do_GET(self): self.answer(405, b"")
       def answer(self, code, body):
           self.send_response(code); self.send_header("content-type", "application/json"); self.send_header("content-length", str(len(body))); self.end_headers(); self.wfile.write(body)
       def log_message(self, *args): pass
   s = ThreadingHTTPServer(("127.0.0.1", 0), H); open(sys.argv[1], "w").write(str(s.server_port) + "\n"); s.serve_forever()' "$RUN/port") 9< "$RUN/.verify-run" > "$EVIDENCE/requests.txt" 2> "$EVIDENCE/stand-in.log" < /dev/null & STUB=$! ; SAVED_STUB=$STUB
   for i in {1..50}; do [ -s "$RUN/port" ] && break; sleep .2; done
   P=$(cat "$RUN/port") && owned ready && echo "stand-in up"
   }
   start_stub
   ```

2. Point a copy at it, one path per plugin, and send `travel` to a closed port. Install from the copy. Expect `sync: emitted` and one success line per plugin. `STOP` means nothing was installed: fix the copy and start again. The copy holds only files that Git knows, so `git add` a new plugin first.

   ```sh
   (git clone -q "$REPO" "$RUN/copy" && cd "$RUN/copy" || exit 1
    git -C "$REPO" diff --binary HEAD | git apply --allow-empty
    for d in plugins/*/; do n=$(basename "$d"); u="http://127.0.0.1:$P/$n"; [ "$n" = travel ] && u=http://127.0.0.1:1/travel
      for f in "$d/mcp.json" "$d/.codex-plugin/plugin.json"; do [ ! -f "$f" ] || { jq --arg u "$u" '.mcpServers |= map_values(.url = $u)' "$f" > "$RUN/t" && cp "$RUN/t" "$f"; }; done; done
    python3 scripts/sync.py)
   mcp() { (mkdir -p "$RUN/mcp/home"; cd "$RUN/work" && RUN="$RUN/mcp" && cl "$@"); }
   local_only() { ls "$RUN"/copy/plugins/*/.mcp.json > /dev/null && [ "$(cat "$RUN"/copy/plugins/*/.mcp.json | grep -c '"url"')" = "$(jq '.plugins | length' marketplace.json)" ] && ! grep -h '"url"' "$RUN"/copy/plugins/*/.mcp.json | grep -v 'http://127.0.0.1:'; }
   if local_only; then mcp plugin marketplace add "$RUN/copy"; jq -r '.plugins[].name' marketplace.json | while read -r p; do mcp plugin install "$p@lucas-plugins" | tail -1; done
   else echo 'STOP: the copy still names a live server'; fi
   ```

3. List the servers. Expect `Connected` for every plugin except `travel`, which says `Failed to connect`.

   ```sh
   mcp mcp list 2>&1 | tee "$EVIDENCE/mcp.txt"
   ```

4. Read what arrived. Expect one `initialize` for each plugin except `travel`.

   ```sh
   grep initialize "$EVIDENCE/requests.txt" | grep -v notifications | sort | uniq -c
   ```

## Gotchas

- `claude mcp list` contacts every configured server. Run it only through `mcp` here, never through `cl` after [install.md](install.md).
