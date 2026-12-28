import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, test } from "node:test";

type Json = any;

const REPOSITORY_ROOT = path.resolve(import.meta.dirname, "..");
const readJson = (file: string): Json => JSON.parse(fs.readFileSync(file, "utf8"));
const PLUGIN_NAMES: string[] = readJson(path.join(REPOSITORY_ROOT, "marketplace.json")).plugins.map(
  (entry: Json) => entry.name,
);
const MCP_PLUGIN_NAMES = PLUGIN_NAMES.filter((name) =>
  fs.existsSync(path.join(REPOSITORY_ROOT, `plugins/${name}/mcp.json`)),
);
const GENERATED_FILES = [
  "marketplace.json",
  ".claude-plugin/marketplace.json",
  ".cursor-plugin/marketplace.json",
  ...PLUGIN_NAMES.flatMap((name) =>
    [".claude-plugin/plugin.json", ".cursor-plugin/plugin.json"].map((artifact) => `plugins/${name}/${artifact}`),
  ),
  ...MCP_PLUGIN_NAMES.map((name) => `plugins/${name}/.mcp.json`),
];

let tempDir: string;
let root: string;

beforeEach(() => {
  tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "sync-test-"));
  root = path.join(tempDir, "repository");
  fs.cpSync(REPOSITORY_ROOT, root, {
    recursive: true,
    verbatimSymlinks: true,
    filter: (source) => !/(^|\/)(\.git|node_modules)$/.test(source),
  });
});

afterEach(() => {
  fs.rmSync(tempDir, { recursive: true, force: true });
});

const at = (relative: string) => path.join(root, relative);
const read = (relative: string) => fs.readFileSync(at(relative), "utf8");
const write = (relative: string, content: string | Buffer) => fs.writeFileSync(at(relative), content);
const writeJson = (relative: string, value: Json) => write(relative, JSON.stringify(value));
const edit = (relative: string, change: (value: Json) => void) => {
  const value = readJson(at(relative));
  change(value);
  writeJson(relative, value);
};

function runSync(...args: string[]) {
  const result = spawnSync(process.execPath, [at("scripts/sync.ts"), ...args], {
    cwd: root,
    encoding: "utf8",
  });
  // A crash would print a Node stack instead of a diagnostic.
  assert.doesNotMatch(result.stderr, /^\s+at .*\(|node:internal|Error: /m, result.stderr);
  return result;
}

function snapshot(files: string[] = GENERATED_FILES): Map<string, Buffer> {
  return new Map(files.map((file) => [file, fs.readFileSync(at(file))]));
}

function snapshotTree(): Map<string, Buffer> {
  const files = fs
    .readdirSync(root, { recursive: true, withFileTypes: true })
    .filter((dirent) => dirent.isFile())
    .map((dirent) => path.relative(root, path.join(dirent.parentPath, dirent.name)));
  return snapshot(files);
}

const ARG_SETS = [[], ["--check"]];

test("rejects Codex manifest drift without writes", () => {
  const file = "plugins/system-design-companion/.codex-plugin/plugin.json";
  const original = read(file);
  const expected = snapshot();
  const server = "mcpServers.system-design-companion.url must match mcp.json";
  for (const [field, value, diagnostic] of [
    ["version", "9.0.0", "version must match plugin.json"],
    ["mcpServers", {}, "mcpServers.system-design-companion must match mcp.json"],
    ["mcpServers", { "system-design-companion": { type: "http", url: "https://example.invalid/mcp" } }, server],
  ] as const) {
    const updated = JSON.stringify({ ...JSON.parse(original), [field]: value });
    write(file, updated);
    const result = runSync("--check");
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, new RegExp(`\\.codex-plugin/plugin\\.json: ${diagnostic.replaceAll(".", "\\.")}`));
    assert.deepEqual(snapshot(), expected);
    assert.equal(read(file), updated);
  }
});

test("Codex and portable manifests must agree on stdio servers before sync writes", () => {
  const plugin = "plugins/system-design-companion";
  const file = `${plugin}/.codex-plugin/plugin.json`;
  const server = { type: "stdio", command: "example", args: ["serve"] };
  edit(`${plugin}/mcp.json`, (mcp) => {
    mcp.mcpServers.local = server;
  });
  const original = readJson(at(file));
  for (const [servers, diagnostic] of [
    [{}, "local"],
    [{ local: server, extra: server }, "extra"],
    [{ local: { ...server, command: "other" } }, "local.command"],
    [{ local: { ...server, args: [] } }, "local.args"],
  ] as const) {
    writeJson(file, { ...original, mcpServers: { ...original.mcpServers, ...servers } });
    const before = snapshotTree();
    for (const args of ARG_SETS) {
      const result = runSync(...args);
      assert.equal(result.status, 1, result.stderr);
      assert.ok(result.stderr.includes(`${file}: mcpServers.${diagnostic} must match mcp.json`), result.stderr);
      assert.deepEqual(snapshotTree(), before);
    }
  }

  edit(file, (codex) => {
    codex.mcpServers.local = server;
  });
  for (const args of ARG_SETS) {
    const result = runSync(...args);
    assert.equal(result.status, 0, result.stderr);
  }
});

test("portable version drift blocks sync before writes", () => {
  const plugin = "plugins/system-design-companion";
  edit(`${plugin}/plugin.json`, (manifest) => {
    manifest.version = "9.0.0";
  });
  const originalCodex = fs.readFileSync(at(`${plugin}/.codex-plugin/plugin.json`));
  write(`${plugin}/.claude-plugin/plugin.json`, "{}");
  const expected = snapshot();

  for (const args of ARG_SETS) {
    const result = runSync(...args);
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /\.codex-plugin\/plugin\.json: version must match plugin\.json/);
    assert.deepEqual(snapshot(), expected);
    assert.deepEqual(fs.readFileSync(at(`${plugin}/.codex-plugin/plugin.json`)), originalCodex);
  }
});

test("reports invalid UTF-8 in the Codex manifest", () => {
  write("plugins/system-design-companion/.codex-plugin/plugin.json", Buffer.from([0xff]));
  const result = runSync("--check");
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /\.codex-plugin\/plugin\.json: invalid JSON/);
});

test("sync recreates all generated artifacts without losing display names", () => {
  const original = snapshot();
  for (const file of GENERATED_FILES) if (file !== "marketplace.json") fs.unlinkSync(at(file));

  const result = runSync();

  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(snapshot(), original);
  assert.equal(runSync("--check").status, 0);
});

test("sync repairs invalid generated Cursor JSON", () => {
  const original = snapshot();
  write("plugins/workset/.cursor-plugin/plugin.json", "{broken json");
  const beforeCheck = snapshot();

  const result = runSync("--check");

  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /plugins\/workset\/\.cursor-plugin\/plugin\.json: stale/);
  assert.deepEqual(snapshot(), beforeCheck);
  const repair = runSync();
  assert.equal(repair.status, 0, repair.stderr);
  assert.deepEqual(snapshot(), original);
});

test("sync uses the maintained Cursor display name", () => {
  writeJson("plugins/workset/cursor.json", { displayName: "Updated workout planner" });
  const beforeCheck = snapshot();

  const result = runSync("--check");

  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /plugins\/workset\/\.cursor-plugin\/plugin\.json: stale/);
  assert.deepEqual(snapshot(), beforeCheck);
  const sync = runSync();
  assert.equal(sync.status, 0, sync.stderr);
  assert.equal(readJson(at("plugins/workset/.cursor-plugin/plugin.json")).displayName, "Updated workout planner");
  assert.equal(runSync("--check").status, 0);
});

test("sync defaults the Cursor display name to the plugin name", () => {
  fs.unlinkSync(at("plugins/workset/cursor.json"));

  const result = runSync();

  assert.equal(result.status, 0, result.stderr);
  assert.equal(readJson(at("plugins/workset/.cursor-plugin/plugin.json")).displayName, "workset");
  assert.equal(runSync("--check").status, 0);
});

test("sync escapes non-ASCII text like the previous generator", () => {
  edit("plugins/workset/plugin.json", (manifest) => {
    manifest.description = "Café ☃ 😀";
  });
  edit("marketplace.json", (marketplace) => {
    marketplace.plugins.find((entry: Json) => entry.name === "workset").description = "Café ☃ 😀";
  });

  const result = runSync();

  assert.equal(result.status, 0, result.stderr);
  assert.match(read("plugins/workset/.cursor-plugin/plugin.json"), /"description": "Caf\\u00e9 \\u2603 \\ud83d\\ude00"/);
  assert.equal(runSync("--check").status, 0);
});

test("rejects invalid maintained Cursor config without writes", () => {
  const original = snapshot();
  for (const [content, diagnostic] of [
    ["{broken json", "invalid JSON"],
    ["null", "must be an object"],
    ["{}", "displayName must be a non-empty string"],
    ['{"displayName": 12}', "displayName must be a non-empty string"],
    ['{"displayName": "  "}', "displayName must be a non-empty string"],
  ]) {
    for (const args of ARG_SETS) {
      write("plugins/workset/cursor.json", content);
      const result = runSync(...args);
      assert.notEqual(result.status, 0, content);
      assert.ok(result.stderr.includes(`plugins/workset/cursor.json: ${diagnostic}`), result.stderr);
      assert.deepEqual(snapshot(), original);
    }
  }
});

test("a removed MCP source removes the generated connection", () => {
  fs.unlinkSync(at("plugins/travel/mcp.json"));
  const before = snapshot();
  let result = runSync("--check");
  assert.equal(result.status, 1, "removed MCP must fail check");
  assert.match(result.stderr, /plugins\/travel\/\.mcp\.json: obsolete/);
  assert.deepEqual(snapshot(), before);
  result = runSync();
  assert.equal(result.status, 0, result.stderr);
  assert.equal(fs.existsSync(at("plugins/travel/.mcp.json")), false);
  assert.ok(fs.statSync(at("plugins/workset/.mcp.json")).isFile());
  assert.equal(runSync().status, 0);
  assert.equal(runSync("--check").status, 0);
});

/** A partial sync would repair the earlier catalog before hitting the conflict. */
function assertOutputConflictBeforeWrites(diagnostic: string) {
  write(".claude-plugin/marketplace.json", "stale catalog");
  for (const args of [["--check"], []]) {
    const result = runSync(...args);
    assert.equal(result.status, 1, result.stderr);
    assert.equal(read(".claude-plugin/marketplace.json"), "stale catalog");
    assert.ok(result.stderr.includes(diagnostic), result.stderr);
  }
}

test("a directory blocks a generated catalog before writes", () => {
  fs.rmSync(at(".cursor-plugin/marketplace.json"));
  fs.mkdirSync(at(".cursor-plugin/marketplace.json"));
  assertOutputConflictBeforeWrites(".cursor-plugin/marketplace.json: generated output must be a regular file");
  assert.ok(fs.statSync(at(".cursor-plugin/marketplace.json")).isDirectory());
});

test("a file blocks a generated parent before writes", () => {
  fs.rmSync(at(".cursor-plugin"), { recursive: true });
  write(".cursor-plugin", "keep me");
  assertOutputConflictBeforeWrites(".cursor-plugin/marketplace.json: .cursor-plugin must be a directory");
  assert.equal(read(".cursor-plugin"), "keep me");
});

test("a directory blocks obsolete MCP removal before writes", () => {
  fs.unlinkSync(at("plugins/travel/mcp.json"));
  fs.unlinkSync(at("plugins/travel/.mcp.json"));
  fs.mkdirSync(at("plugins/travel/.mcp.json"));
  assertOutputConflictBeforeWrites("plugins/travel/.mcp.json: generated output must be a regular file");
  assert.ok(fs.statSync(at("plugins/travel/.mcp.json")).isDirectory());
});

test("generated symlinks cannot overwrite external files", () => {
  const outside = path.join(tempDir, "external");
  fs.mkdirSync(outside);
  const sentinel = path.join(outside, "marketplace.json");
  fs.writeFileSync(sentinel, "external sentinel");
  // An earlier stale output must not be repaired before rejection.
  write(".claude-plugin/marketplace.json", "stale catalog");
  // Both leaf links and directory links used to redirect writes outside.
  for (const directoryLink of [false, true]) {
    const target = at(".cursor-plugin");
    const saved = at("cursor-backup");
    fs.renameSync(target, saved);
    if (directoryLink) {
      fs.symlinkSync(outside, target, "dir");
    } else {
      fs.mkdirSync(target);
      fs.symlinkSync(sentinel, path.join(target, "marketplace.json"));
    }
    try {
      const before = snapshot(GENERATED_FILES.filter((file) => !file.startsWith(".cursor-plugin/")));
      for (const args of ARG_SETS) {
        const result = runSync(...args);
        assert.equal(result.status, 1, "symlink output must fail");
        assert.match(result.stderr, /generated output must not use symlinks/);
        assert.equal(fs.readFileSync(sentinel, "utf8"), "external sentinel");
        assert.deepEqual(snapshot([...before.keys()]), before);
      }
    } finally {
      if (directoryLink) fs.unlinkSync(target);
      else fs.rmSync(target, { recursive: true });
      fs.renameSync(saved, target);
    }
  }
});

test("Claude MCP mirrors match the portable servers", () => {
  for (const plugin of MCP_PLUGIN_NAMES) {
    const portable = readJson(at(`plugins/${plugin}/mcp.json`));
    const claude = readJson(at(`plugins/${plugin}/.mcp.json`));
    assert.ok(!("$schema" in claude));
    assert.deepEqual(claude.mcpServers, portable.mcpServers);
  }
});

test("marketplace sources match each client's path model", () => {
  edit("marketplace.json", (marketplace) => {
    marketplace.metadata.pluginRoot = "./extensions";
    for (const entry of marketplace.plugins) {
      entry.source = entry.name === "travel" ? "./extensions/trip-planner" : entry.name;
    }
  });
  fs.renameSync(at("plugins"), at("extensions"));
  fs.renameSync(at("extensions/travel"), at("extensions/trip-planner"));

  const cursorCatalog = ".cursor-plugin/marketplace.json";
  const beforeCheck = fs.readFileSync(at(cursorCatalog));
  const check = runSync("--check");
  assert.equal(check.status, 1, check.stderr);
  assert.match(check.stderr, /generated artifact \.cursor-plugin\/marketplace\.json: stale/);
  assert.deepEqual(fs.readFileSync(at(cursorCatalog)), beforeCheck);

  const result = runSync();

  assert.equal(result.status, 0, result.stderr);
  const claude = readJson(at(".claude-plugin/marketplace.json"));
  const cursor = readJson(at(cursorCatalog));
  assert.equal(claude.metadata.pluginRoot, "./extensions");
  assert.equal(cursor.metadata.pluginRoot, "extensions");
  const sources = (catalog: Json) => Object.fromEntries(catalog.plugins.map((p: Json) => [p.name, p.source]));
  assert.equal(sources(claude).travel, "./extensions/trip-planner");
  assert.equal(sources(cursor).travel, "trip-planner");
  assert.equal(sources(claude).workset, "./extensions/workset");
  assert.equal(sources(cursor).workset, "workset");
  assert.ok(fs.statSync(at("extensions/trip-planner/.claude-plugin/plugin.json")).isFile());
  assert.equal(runSync("--check").status, 0);
});

test("Claude manifests declare the default skill directory", () => {
  for (const plugin of PLUGIN_NAMES) {
    const manifest = readJson(at(`plugins/${plugin}/.claude-plugin/plugin.json`));
    assert.equal(manifest.skills, "./skills/");
    assert.deepEqual(manifest.keywords, readJson(at(`plugins/${plugin}/plugin.json`)).keywords);
  }
});

test("rejects invalid marketplace shapes without writes", () => {
  const canonical = readJson(at("marketplace.json"));
  const without = (key: string) => Object.fromEntries(Object.entries(canonical).filter(([k]) => k !== key));
  const cases: [Json, string][] = [
    [null, "marketplace.json: must be an object"],
    [{ ...canonical, metadata: null }, "marketplace.json: metadata must be an object"],
    [
      { ...canonical, metadata: { ...canonical.metadata, description: null } },
      "marketplace.json: metadata.description must be a non-empty string",
    ],
    [
      { ...canonical, metadata: { ...canonical.metadata, version: "  " } },
      "marketplace.json: metadata.version must be a non-empty string",
    ],
    [without("name"), "marketplace.json: name must be a non-empty string"],
    [without("owner"), "marketplace.json: owner must be an object"],
    [
      {
        ...canonical,
        plugins: canonical.plugins.map(({ description: _description, ...entry }: Json) => entry),
      },
      "marketplace.json: plugins[0].description must be a non-empty string",
    ],
  ];
  for (const [marketplace, diagnostic] of cases) {
    for (const args of ARG_SETS) {
      writeJson("marketplace.json", marketplace);
      const before = snapshot();
      const result = runSync(...args);
      assert.equal(result.status, 1, result.stderr);
      assert.ok(result.stderr.includes(diagnostic), result.stderr);
      assert.deepEqual(snapshot(), before);
    }
  }
});

test("rejects ambiguous or invalid MCP JSON before writes", () => {
  const file = "plugins/travel/mcp.json";
  const original = fs.readFileSync(at(file), "utf8");
  for (const [content, diagnostic] of [
    [original.replace('"url":', '"url": "https://other.invalid/mcp", "url":'), "duplicate key 'url'"],
    [original.replace('"url":', '"extra": NaN, "url":'), "invalid JSON constant NaN"],
    [Buffer.from([0xff]), "invalid JSON"],
  ] as const) {
    write(file, content);
    for (const args of [["--check"], []]) {
      const before = snapshot();
      const result = runSync(...args);
      assert.equal(result.status, 1, result.stdout);
      assert.match(result.stderr, /plugins\/travel\/mcp\.json: invalid JSON/);
      assert.ok(result.stderr.includes(diagnostic), result.stderr);
      assert.deepEqual(snapshot(), before);
    }
  }
});

test("rejects malformed portable MCP without writes", () => {
  const file = "plugins/travel/mcp.json";
  const schema = readJson(at(file)).$schema;
  const withServers = (mcpServers: Json) => JSON.stringify({ $schema: schema, mcpServers });
  const cases: [string, string][] = [
    ["{broken json", "invalid JSON"],
    ["null", "must be an object"],
    [JSON.stringify({ $schema: schema }), "mcpServers must be an object"],
    [withServers([]), "mcpServers must be an object"],
    [withServers({ test: [] }), "mcpServers.test must be an object"],
  ];
  for (const server of [{}, { type: [] }, { type: "unsupported" }]) {
    cases.push([withServers({ test: server }), "mcpServers.test.type must be one of"]);
  }
  for (const [type, url] of [
    ["sse", "/mcp"],
    ["streamable-http", null],
    ["streamable-http", "/mcp"],
    ["streamable-http", "https://[invalid/mcp"],
    ["streamable-http", "https://:443/mcp"],
    ["streamable-http", "https://example.com:invalid/mcp"],
    ["streamable-http", "https://example.com:70000/mcp"],
  ]) {
    cases.push([withServers({ test: { type, url } }), "mcpServers.test.url must be an absolute HTTP(S) URL"]);
  }

  for (const [content, diagnostic] of cases) {
    for (const args of ARG_SETS) {
      write(file, content);
      const before = snapshotTree();
      const result = runSync(...args);
      assert.deepEqual(snapshotTree(), before);
      assert.equal(result.status, 1, result.stderr);
      assert.ok(result.stderr.includes(`plugins/travel/mcp.json: ${diagnostic}`), result.stderr);
      assert.match(result.stderr, /validate: failed/);
    }
  }
});

test("rejects invalid stdio configuration", () => {
  const file = "plugins/travel/mcp.json";
  for (const server of [
    { type: "stdio", args: ["mcp"] },
    { type: "stdio", command: "trvl", args: "mcp" },
  ]) {
    edit(file, (mcp) => {
      mcp.mcpServers.trvl = server;
    });
    const result = runSync("--check");
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /mcpServers\.trvl/);
  }
});

test("a registered plugin with an invalid manifest reports only the validation error", () => {
  for (const [content, diagnostic] of [
    ["{broken json", "invalid JSON"],
    ["[]", "must be an object"],
  ]) {
    write("plugins/travel/plugin.json", content);
    const before = snapshot();

    const result = runSync();

    assert.equal(result.status, 1, result.stderr);
    assert.ok(result.stderr.includes(`plugins/travel/plugin.json: ${diagnostic}`), result.stderr);
    assert.doesNotMatch(result.stderr, /plugin is not registered/);
    assert.deepEqual(snapshot(), before);
  }
});

test("rejects version drift", () => {
  edit("plugins/travel/plugin.json", (manifest) => {
    manifest.version = "9.0.0";
  });
  const result = runSync("--check");
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /version must match marketplace entry/);
});

test("rejects a missing logo and skill", () => {
  fs.unlinkSync(at("plugins/travel/assets/logo.svg"));
  fs.unlinkSync(at("plugins/travel/skills/travel-planner/SKILL.md"));
  const result = runSync("--check");
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /missing Cursor logo/);
  assert.match(result.stderr, /travel-planner\/SKILL\.md: missing/);
});

test("rejects a skill naming a tool removed from the inventory, without writes", () => {
  // The maintenance workflow: a server drops a tool, the inventory is updated
  // from upstream, and every skill that still sends the agent there must fail.
  const inventory = "plugins/shipshape/mcp-tools.json";
  edit(inventory, (value) => {
    value.shipshape.tools = value.shipshape.tools.filter((tool: string) => tool !== "maintenance_priorities");
  });
  const before = snapshot();

  for (const args of ARG_SETS) {
    const result = runSync(...args);
    assert.equal(result.status, 1, result.stderr);
    assert.ok(
      result.stderr.includes(
        "plugins/shipshape/skills/shipshape-maintainer/SKILL.md: names MCP tool " +
          "'maintenance_priorities', which plugins/shipshape/mcp-tools.json does not list",
      ),
      result.stderr,
    );
    assert.deepEqual(snapshot(), before);
  }

  // The inventory is opt-in: without one, skill text is not checked.
  fs.unlinkSync(at(inventory));
  assert.equal(runSync("--check").status, 0);
});

test("an invalid second inventory port blocks all writes", () => {
  const plugin = "plugins/shipshape";
  edit(`${plugin}/mcp.json`, (mcp) => {
    mcp.mcpServers.extra = { type: "sse", url: "https://example.invalid/mcp" };
  });
  const before = snapshot(); // The Claude MCP mirror is now stale.

  for (const port of ["70000", "invalid"]) {
    edit(`${plugin}/mcp-tools.json`, (inventory) => {
      inventory.extra = { source: `https://example.invalid:${port}/tools`, tools: ["extra_tool"] };
    });
    for (const args of ARG_SETS) {
      const result = runSync(...args);
      assert.equal(result.status, 1, result.stderr);
      assert.match(result.stderr, /extra\.source must be an absolute HTTPS URL/);
      assert.deepEqual(snapshot(), before);
    }
  }
});

test("accepts inventory sources with valid or omitted ports", () => {
  for (const host of ["example.invalid", "example.invalid:443", "[2001:db8::1]:65535"]) {
    edit("plugins/shipshape/mcp-tools.json", (inventory) => {
      inventory.shipshape.source = `https://${host}/tools`;
    });
    const result = runSync("--check");
    assert.equal(result.status, 0, result.stderr);
  }
});

test("rejects an invalid tool inventory without writes", () => {
  const file = "plugins/shipshape/mcp-tools.json";
  const valid = readJson(at(file)).shipshape;
  const prefix = "plugins/shipshape/mcp-tools.json:";
  const cases: [string, string][] = [
    ["{broken json", `${prefix} invalid JSON`],
    ["[]", `${prefix} must be a non-empty object keyed by MCP server name`],
    ["{}", `${prefix} must be a non-empty object keyed by MCP server name`],
    [JSON.stringify({ shipshape: valid, github: valid }), `${prefix} github is not a server in mcp.json`],
    [JSON.stringify({ shipshape: [] }), `${prefix} shipshape must be an object`],
    [
      JSON.stringify({ shipshape: { ...valid, tools: ["repo_practices", "repo_practices"] } }),
      `${prefix} shipshape.tools must not repeat a tool`,
    ],
  ];
  for (const source of [
    null,
    "github.com/aranlucas/shipshape-mcp",
    "http://github.com/aranlucas/shipshape-mcp",
    "https://[invalid/mcp",
  ]) {
    cases.push([
      JSON.stringify({ shipshape: { ...valid, source } }),
      `${prefix} shipshape.source must be an absolute HTTPS URL`,
    ]);
  }
  for (const tools of [null, [], "repo_practices", [1], ["RepoPractices"], ["repo-practices"]]) {
    cases.push([
      JSON.stringify({ shipshape: { ...valid, tools } }),
      `${prefix} shipshape.tools must be a non-empty array of snake_case tool names`,
    ]);
  }

  for (const [content, diagnostic] of cases) {
    for (const args of ARG_SETS) {
      write(file, content);
      const before = snapshot();
      const result = runSync(...args);
      assert.equal(result.status, 1, result.stderr);
      assert.ok(result.stderr.includes(diagnostic), `${diagnostic}\n${result.stderr}`);
      assert.deepEqual(snapshot(), before);
    }
  }
});

test("rejects an unregistered plugin", () => {
  edit("marketplace.json", (marketplace) => {
    marketplace.plugins = marketplace.plugins.filter((plugin: Json) => plugin.name !== "travel");
  });
  const result = runSync("--check");
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /plugin is not registered/);
});

test("Claude catalog contains only metadata supported by the CLI", () => {
  const metadata = readJson(at(".claude-plugin/marketplace.json")).metadata;
  assert.deepEqual(Object.keys(metadata).sort(), ["description", "pluginRoot", "version"]);
});

test("command line status tracks stale and repaired artifacts", () => {
  const file = ".cursor-plugin/marketplace.json";
  const original = read(file);
  write(file, "{}");
  assert.equal(runSync("--check").status, 1);
  assert.equal(runSync().status, 0);
  assert.equal(runSync("--check").status, 0);
  assert.equal(read(file), original);
});
