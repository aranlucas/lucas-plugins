// Native rungs this could not use: no tool the repo already uses generates the
// Claude/Cursor catalogs from the portable manifests, and none validates them.
//
// Validate the portable plugins and emit Claude/Cursor marketplace files.
//
// Run with Node (>= 22.18 or 24): `node scripts/sync.ts [--check]`. Use
// `--check` in CI to validate that generated files are current without
// rewriting the checkout.
//
// Source of truth:
//   marketplace.json
//   plugins/*/plugin.json
//   plugins/*/mcp.json
//   plugins/*/cursor.json (optional Cursor presentation metadata)
//   plugins/*/mcp-tools.json (optional MCP tool inventory; validation input only)
//   plugins/*/skills/*/SKILL.md
//
// When a plugin has `mcp-tools.json`, each backticked snake_case name in its
// skills must be a tool that the inventory records. The inventory names the
// upstream source each list was copied from, so a skill cannot keep sending the
// agent to a tool the server has removed.
//
// Claude Code discovers plugin MCP servers from `.mcp.json` at the plugin
// root. The portable `mcp.json` remains the source of truth; this script emits
// the Claude-compatible mirror without the portable schema extension.
//
// Claude resolves explicit `./plugins/<name>` sources from the marketplace
// root. Cursor's importer instead expects bare names and joins them with
// `metadata.pluginRoot`; the two catalogs are emitted separately below.

import fs from "node:fs";
import path from "node:path";
import { isDeepStrictEqual, parseArgs } from "node:util";

type Json = unknown;
type JsonObject = Record<string, Json>;

interface Plugin {
  name: string;
  entry: JsonObject;
  source: string;
  directory: string;
  manifest: JsonObject;
  mcp: JsonObject | null;
  cursor: JsonObject;
  hasSkills: boolean;
}

const ROOT = fs.realpathSync(path.resolve(import.meta.dirname, ".."));
const PLUGIN_SCHEMA = "https://agent-plugins.org/schemas/1.0.0/plugin.schema.json";
const MCP_SCHEMA = "https://agent-plugins.org/schemas/1.0.0/mcp.schema.json";
const MCP_TYPES = ["sse", "stdio", "streamable-http"];
const NAME_RE = /^[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?$/;
const TOOL_NAME_RE = /^[a-z][a-z0-9]*(?:_[a-z0-9]+)*$/;
// The packaged servers name tools in snake_case and response fields in
// camelCase, so a backticked snake_case span in a skill is a tool reference.
const SKILL_TOOL_REF_RE = /`([a-z][a-z0-9]*(?:_[a-z0-9]+)+)`/g;

const isObject = (value: Json): value is JsonObject =>
  typeof value === "object" && value !== null && !Array.isArray(value);
const isNonEmptyString = (value: Json): value is string =>
  typeof value === "string" && value.trim() !== "";
const rel = (target: string): string => path.relative(ROOT, target).split(path.sep).join("/");
const exists = (target: string): boolean => fs.existsSync(target);
const isFile = (target: string): boolean => fs.statSync(target, { throwIfNoEntry: false })?.isFile() ?? false;
const isDir = (target: string): boolean =>
  fs.statSync(target, { throwIfNoEntry: false })?.isDirectory() ?? false;
const sortedDirents = (dir: string): fs.Dirent[] =>
  fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));

/** Format a value the way Python's repr() does, for the diagnostics that quote one. */
function pyRepr(value: Json): string {
  if (value === null || value === undefined) return "None";
  if (typeof value === "string") {
    const quote = value.includes("'") && !value.includes('"') ? '"' : "'";
    return quote + value.replaceAll("\\", "\\\\").replaceAll(quote, "\\" + quote) + quote;
  }
  if (typeof value === "boolean") return value ? "True" : "False";
  if (Array.isArray(value)) return `[${value.map(pyRepr).join(", ")}]`;
  if (isObject(value)) return `{${Object.entries(value).map(([k, v]) => `${pyRepr(k)}: ${pyRepr(v)}`).join(", ")}}`;
  return String(value);
}

const message = (error: unknown): string => (error instanceof Error ? error.message : String(error));

// --- Strict JSON ---------------------------------------------------------
// JSON.parse silently keeps the last of two duplicate keys and reports NaN as a
// generic syntax error, so manifests are parsed with this strict reader.

function parseStrictJson(text: string): Json {
  let pos = 0;
  const fail = (what: string): never => {
    throw new Error(`${what} at position ${pos}`);
  };
  const skipSpace = () => {
    while (pos < text.length && " \t\n\r".includes(text[pos])) pos++;
  };
  const parseString = (): string => {
    pos++; // opening quote
    let out = "";
    while (true) {
      if (pos >= text.length) fail("unterminated string");
      const ch = text[pos];
      if (ch === '"') {
        pos++;
        return out;
      }
      if (ch < " ") fail("invalid control character in string");
      if (ch !== "\\") {
        out += ch;
        pos++;
        continue;
      }
      const esc = text[pos + 1];
      const simple: Record<string, string> = { '"': '"', "\\": "\\", "/": "/", b: "\b", f: "\f", n: "\n", r: "\r", t: "\t" };
      if (esc in simple) {
        out += simple[esc];
        pos += 2;
      } else if (esc === "u" && /^[0-9a-fA-F]{4}$/.test(text.slice(pos + 2, pos + 6))) {
        out += String.fromCharCode(parseInt(text.slice(pos + 2, pos + 6), 16));
        pos += 6;
      } else {
        fail("invalid escape");
      }
    }
  };
  const parseValue = (): Json => {
    skipSpace();
    const ch = text[pos];
    if (ch === "{") {
      pos++;
      const result: JsonObject = {};
      skipSpace();
      if (text[pos] === "}") {
        pos++;
        return result;
      }
      while (true) {
        skipSpace();
        if (text[pos] !== '"') fail("expected a string key");
        const key = parseString();
        if (Object.hasOwn(result, key)) throw new Error(`duplicate key ${pyRepr(key)}`);
        skipSpace();
        if (text[pos] !== ":") fail("expected ':'");
        pos++;
        Object.defineProperty(result, key, {
          value: parseValue(),
          enumerable: true,
          writable: true,
          configurable: true,
        });
        skipSpace();
        if (text[pos] === ",") pos++;
        else if (text[pos] === "}") {
          pos++;
          return result;
        } else fail("expected ',' or '}'");
      }
    }
    if (ch === "[") {
      pos++;
      const result: Json[] = [];
      skipSpace();
      if (text[pos] === "]") {
        pos++;
        return result;
      }
      while (true) {
        result.push(parseValue());
        skipSpace();
        if (text[pos] === ",") pos++;
        else if (text[pos] === "]") {
          pos++;
          return result;
        } else fail("expected ',' or ']'");
      }
    }
    if (ch === '"') return parseString();
    for (const [literal, value] of [["true", true], ["false", false], ["null", null]] as const) {
      if (text.startsWith(literal, pos)) {
        pos += literal.length;
        return value;
      }
    }
    for (const constant of ["NaN", "Infinity", "-Infinity"]) {
      if (text.startsWith(constant, pos)) throw new Error(`invalid JSON constant ${constant}`);
    }
    const number = /^-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?/.exec(text.slice(pos));
    if (!number) return fail("expected a value");
    pos += number[0].length;
    return Number(number[0]);
  };

  const value = parseValue();
  skipSpace();
  if (pos < text.length) fail("extra data");
  return value;
}

/** Read a UTF-8 file, failing on invalid bytes instead of substituting. */
function readText(file: string): string {
  return new TextDecoder("utf-8", { fatal: true }).decode(fs.readFileSync(file));
}

function load(file: string): Json {
  return parseStrictJson(readText(file));
}

/** Serialize like Python's `json.dumps(data, indent=2) + "\n"`, which escapes non-ASCII. */
function render(data: Json): string {
  const json = JSON.stringify(data, null, 2).replace(
    /[\u0080-\uffff]/g,
    (ch) => `\\u${ch.charCodeAt(0).toString(16).padStart(4, "0")}`,
  );
  return `${json}\n`;
}

function save(file: string, data: Json): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, render(data));
}

/** Return a normalized, repository-relative marketplace path. */
function cleanPath(input: Json): string {
  if (!isNonEmptyString(input)) throw new Error("must be a non-empty string");
  let value = input.trim();
  while (value.startsWith("./")) value = value.slice(2);
  const parts = value.split("/").filter((part) => part !== "" && part !== ".");
  if (value.startsWith("/") || parts.includes("..") || value === "" || value === ".") {
    throw new Error(`must be a safe repository-relative path: ${pyRepr(value)}`);
  }
  return parts.join("/");
}

function parseFrontmatter(file: string): Record<string, string> {
  const lines = readText(file).split(/\r\n|[\n\r\v\f\x1c-\x1e\x85\u2028\u2029]/);
  if (lines.length > 0 && lines[lines.length - 1] === "") lines.pop();
  if (lines.length === 0 || lines[0] !== "---") {
    throw new Error("missing opening YAML frontmatter delimiter");
  }
  const end = lines.indexOf("---", 1);
  if (end === -1) throw new Error("missing closing YAML frontmatter delimiter");

  const values: Record<string, string> = {};
  for (const line of lines.slice(1, end)) {
    const colon = line.indexOf(":");
    if (colon !== -1) values[line.slice(0, colon).trim()] = line.slice(colon + 1).trim();
  }
  return values;
}

function isAbsoluteUrl(value: Json, schemes: string[]): boolean {
  if (typeof value !== "string") return false;
  try {
    // The URL parser also rejects invalid ports and empty hosts.
    const parsed = new URL(value);
    return schemes.includes(parsed.protocol.slice(0, -1)) && parsed.hostname !== "";
  } catch {
    return false;
  }
}

/** Return the inventoried tool names, or null when the plugin has no inventory. */
function validateToolInventory(pluginDir: string, mcp: JsonObject | null, errors: string[]): Set<string> | null {
  const file = path.join(pluginDir, "mcp-tools.json");
  if (!exists(file)) return null;
  const label = rel(file);
  let inventory: Json;
  try {
    inventory = load(file);
  } catch (error) {
    errors.push(`${label}: invalid JSON: ${message(error)}`);
    return null;
  }
  if (!isObject(inventory) || Object.keys(inventory).length === 0) {
    errors.push(`${label}: must be a non-empty object keyed by MCP server name`);
    return null;
  }

  const servers = isObject(mcp?.mcpServers) ? mcp.mcpServers : {};
  const tools = new Set<string>();
  for (const [serverName, record] of Object.entries(inventory)) {
    const prefix = `${label}: ${serverName}`;
    if (!Object.hasOwn(servers, serverName)) errors.push(`${prefix} is not a server in mcp.json`);
    if (!isObject(record)) {
      errors.push(`${prefix} must be an object`);
      continue;
    }
    if (!isAbsoluteUrl(record.source, ["https"])) {
      errors.push(`${prefix}.source must be an absolute HTTPS URL`);
    }
    const names = record.tools;
    if (
      !Array.isArray(names) ||
      names.length === 0 ||
      !names.every((tool) => typeof tool === "string" && TOOL_NAME_RE.test(tool))
    ) {
      errors.push(`${prefix}.tools must be a non-empty array of snake_case tool names`);
      continue;
    }
    if (new Set(names).size !== names.length) errors.push(`${prefix}.tools must not repeat a tool`);
    for (const tool of names) tools.add(tool);
  }
  return tools;
}

function validateCodexManifest(pluginDir: string, manifest: JsonObject, mcp: JsonObject | null, errors: string[]): void {
  const file = path.join(pluginDir, ".codex-plugin/plugin.json");
  if (!exists(file)) return;

  const label = rel(file);
  let codex: Json;
  try {
    codex = load(file);
  } catch (error) {
    errors.push(`${label}: invalid JSON: ${message(error)}`);
    return;
  }
  if (!isObject(codex)) {
    errors.push(`${label}: must be an object`);
    return;
  }

  for (const field of ["name", "version", "description", "homepage", "license", "keywords"]) {
    if (!isDeepStrictEqual(codex[field] ?? null, manifest[field] ?? null)) {
      errors.push(`${label}: ${field} must match plugin.json`);
    }
  }

  const codexServers = codex.mcpServers ?? {};
  if (!isObject(codexServers)) {
    errors.push(`${label}: mcpServers must be an object`);
    return;
  }
  const portableServers = mcp?.mcpServers ?? {};
  if (!isObject(portableServers)) return;

  const names = [...new Set([...Object.keys(portableServers), ...Object.keys(codexServers)])].sort();
  for (const name of names) {
    if (!Object.hasOwn(portableServers, name) || !Object.hasOwn(codexServers, name)) {
      errors.push(`${label}: mcpServers.${name} must match mcp.json`);
      continue;
    }
    const portableServer = portableServers[name];
    const codexServer = codexServers[name];
    if (!isObject(codexServer)) {
      errors.push(`${label}: mcpServers.${name} must be an object`);
      continue;
    }
    if (!isObject(portableServer)) continue;
    if (!isDeepStrictEqual(codexServer.url ?? null, portableServer.url ?? null)) {
      errors.push(`${label}: mcpServers.${name}.url must match mcp.json`);
    }
    if (portableServer.type === "stdio") {
      if (codexServer.command !== portableServer.command) {
        errors.push(`${label}: mcpServers.${name}.command must match mcp.json`);
      }
      if (!isDeepStrictEqual(codexServer.args ?? [], portableServer.args ?? [])) {
        errors.push(`${label}: mcpServers.${name}.args must match mcp.json`);
      }
    }
  }
}

function validateMcp(mcpPath: string, mcp: JsonObject, errors: string[]): void {
  const file = rel(mcpPath);
  if (mcp.$schema !== MCP_SCHEMA) errors.push(`${file}: expected $schema ${MCP_SCHEMA}`);
  const servers = mcp.mcpServers;
  if (!isObject(servers)) {
    errors.push(`${file}: mcpServers must be an object`);
    return;
  }
  for (const [serverName, server] of Object.entries(servers)) {
    const label = `${file}: mcpServers.${serverName}`;
    if (!isObject(server)) {
      errors.push(`${label} must be an object`);
      continue;
    }
    const type = server.type;
    if (typeof type !== "string" || !MCP_TYPES.includes(type)) {
      errors.push(`${label}.type must be one of ${pyRepr(MCP_TYPES)}, got ${pyRepr(type)}`);
      continue;
    }
    if (type === "stdio") {
      if (!isNonEmptyString(server.command)) errors.push(`${label}.command must be a non-empty string`);
      const args = server.args ?? [];
      if (!Array.isArray(args) || !args.every((arg) => typeof arg === "string")) {
        errors.push(`${label}.args must be an array of strings`);
      }
    }
    if (type === "streamable-http" || type === "sse") {
      if (!isAbsoluteUrl(server.url, ["http", "https"])) {
        errors.push(`${label}.url must be an absolute HTTP(S) URL`);
      }
    }
  }
}

function validatePlugin(name: string, pluginDir: string, errors: string[], entry: JsonObject, source: string): Plugin | undefined {
  const manifestPath = path.join(pluginDir, "plugin.json");
  const mcpPath = path.join(pluginDir, "mcp.json");

  if (!isFile(manifestPath)) {
    errors.push(`${rel(manifestPath)}: missing`);
    return;
  }

  let manifest: Json;
  try {
    manifest = load(manifestPath);
  } catch (error) {
    errors.push(`${rel(manifestPath)}: invalid JSON: ${message(error)}`);
    return;
  }
  if (!isObject(manifest)) {
    errors.push(`${rel(manifestPath)}: must be an object`);
    return;
  }
  for (const field of ["version", "description"]) {
    if (!isNonEmptyString(manifest[field])) errors.push(`${rel(manifestPath)}: ${field} is required`);
  }
  if (!isDeepStrictEqual(entry.version ?? null, manifest.version ?? null)) {
    errors.push(`${rel(manifestPath)}: version must match marketplace entry`);
  }
  if (!isFile(path.join(pluginDir, "assets/logo.svg"))) {
    errors.push(`${rel(pluginDir)}/assets/logo.svg: missing Cursor logo`);
  }
  if (manifest.$schema !== PLUGIN_SCHEMA) {
    errors.push(`${rel(manifestPath)}: expected $schema ${PLUGIN_SCHEMA}`);
  }
  if (manifest.name !== name) {
    errors.push(`${rel(manifestPath)}: name must match marketplace entry ${pyRepr(name)}`);
  }

  const cursorPath = path.join(pluginDir, "cursor.json");
  let cursorConfig: JsonObject = {};
  if (exists(cursorPath)) {
    let loaded: Json;
    let ok = true;
    try {
      loaded = load(cursorPath);
    } catch (error) {
      ok = false;
      errors.push(`${rel(cursorPath)}: invalid JSON: ${message(error)}`);
    }
    if (ok) {
      if (!isObject(loaded)) {
        errors.push(`${rel(cursorPath)}: must be an object`);
      } else {
        cursorConfig = loaded;
        if (!isNonEmptyString(loaded.displayName)) {
          errors.push(`${rel(cursorPath)}: displayName must be a non-empty string`);
        }
      }
    }
  }

  let mcp: JsonObject | null = null;
  if (exists(mcpPath)) {
    try {
      const loaded = load(mcpPath);
      if (isObject(loaded)) mcp = loaded;
      else errors.push(`${rel(mcpPath)}: must be an object`);
    } catch (error) {
      errors.push(`${rel(mcpPath)}: invalid JSON: ${message(error)}`);
    }
    if (mcp !== null) validateMcp(mcpPath, mcp, errors);
  }

  validateCodexManifest(pluginDir, manifest, mcp, errors);
  const tools = validateToolInventory(pluginDir, mcp, errors);

  const skillsDir = path.join(pluginDir, "skills");
  if (exists(skillsDir)) {
    const directories = sortedDirents(skillsDir).filter((dirent) => isDir(path.join(skillsDir, dirent.name)));
    for (const directory of directories) {
      if (!isFile(path.join(skillsDir, directory.name, "SKILL.md"))) {
        errors.push(`${rel(path.join(skillsDir, directory.name))}/SKILL.md: missing`);
      }
    }
    for (const directory of directories) {
      const skill = path.join(skillsDir, directory.name, "SKILL.md");
      if (!isFile(skill)) continue;
      let frontmatter: Record<string, string>;
      try {
        frontmatter = parseFrontmatter(skill);
      } catch (error) {
        errors.push(`${rel(skill)}: ${message(error)}`);
        continue;
      }
      if (frontmatter.name !== directory.name) {
        errors.push(`${rel(skill)}: name must match directory ${pyRepr(directory.name)}`);
      }
      if (!frontmatter.description) errors.push(`${rel(skill)}: description is required`);
      if (tools !== null) {
        const cited = new Set([...readText(skill).matchAll(SKILL_TOOL_REF_RE)].map((match) => match[1]));
        for (const tool of [...cited].filter((name) => !tools.has(name)).sort()) {
          errors.push(
            `${rel(skill)}: names MCP tool ${pyRepr(tool)}, which ${rel(pluginDir)}/mcp-tools.json does not list`,
          );
        }
      }
    }
  }

  return { name, entry, source, directory: pluginDir, manifest, mcp, cursor: cursorConfig, hasSkills: isDir(skillsDir) };
}

function buildArtifacts(marketplace: JsonObject, resolved: Plugin[]): Map<string, Json> {
  // The canonical catalog is also the Claude Code catalog. Its sources are
  // explicit paths from the marketplace root (for example,
  // `./plugins/shipshape`), which works on Claude Code versions that do not
  // yet support `metadata.pluginRoot`. Cursor gets a separate catalog below
  // with bare names under its `pluginRoot` convention.
  const artifacts = new Map<string, Json>([
    ["marketplace.json", marketplace],
    [".claude-plugin/marketplace.json", marketplace],
  ]);

  const metadata = marketplace.metadata as JsonObject;
  artifacts.set(".cursor-plugin/marketplace.json", {
    name: marketplace.name,
    owner: marketplace.owner,
    metadata: {
      description: metadata.description,
      version: metadata.version,
      pluginRoot: (metadata.pluginRoot as string).replace(/^\.\//, ""),
    },
    plugins: resolved.map((plugin) => ({
      name: plugin.name,
      source: plugin.source,
      description: plugin.entry.description,
      ...Object.fromEntries(
        ["version", "author"].filter((key) => plugin.entry[key] != null).map((key) => [key, plugin.entry[key]]),
      ),
    })),
  });

  for (const plugin of resolved) {
    const dir = rel(plugin.directory);
    const common = Object.fromEntries(
      ["name", "version", "description", "author", "homepage", "repository", "license", "keywords"]
        .filter((key) => plugin.manifest[key] != null)
        .map((key) => [key, plugin.manifest[key]]),
    );

    const claude: JsonObject = { ...common };
    if (plugin.hasSkills) {
      // Keep the component path explicit, matching Claude Code's
      // first-party marketplace template while retaining the portable
      // fixed-layout source of truth.
      claude.skills = "./skills/";
    }
    artifacts.set(`${dir}/.claude-plugin/plugin.json`, claude);

    // Agent Plugins keeps the portable MCP schema in mcp.json, while Claude
    // Code loads plugin servers from the root-level .mcp.json convention.
    if (plugin.mcp !== null) {
      artifacts.set(
        `${dir}/.mcp.json`,
        Object.fromEntries(Object.entries(plugin.mcp).filter(([key]) => key !== "$schema")),
      );
    }

    artifacts.set(`${dir}/.cursor-plugin/plugin.json`, {
      ...common,
      displayName: plugin.cursor.displayName ?? plugin.name,
      logo: "assets/logo.svg",
    });
  }

  return artifacts;
}

/** Only the generated MCP mirror is conditional within a registered plugin. */
function obsoleteArtifacts(resolved: Plugin[]): string[] {
  return resolved.filter((plugin) => plugin.mcp === null).map((plugin) => `${rel(plugin.directory)}/.mcp.json`);
}

function validateOutputPaths(paths: string[]): string[] {
  // Check from the root down so we never follow a link to inspect its children.
  // Validate both writes and removals before changing any artifact.
  const errors: string[] = [];
  for (const relativePath of paths) {
    const parts = relativePath.split("/");
    for (let i = 0; i < parts.length; i++) {
      const component = parts.slice(0, i + 1).join("/");
      let stats: fs.Stats;
      try {
        stats = fs.lstatSync(path.join(ROOT, component));
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        if (code === "ENOENT" || code === "ENOTDIR") break; // The remaining components are absent too.
        errors.push(`${relativePath}: cannot inspect ${component}: ${code}`);
        break;
      }
      if (stats.isSymbolicLink()) {
        errors.push(`${relativePath}: generated output must not use symlinks`);
        break;
      }
      if (i === parts.length - 1) {
        if (!stats.isFile()) errors.push(`${relativePath}: generated output must be a regular file`);
      } else if (!stats.isDirectory()) {
        errors.push(`${relativePath}: ${component} must be a directory`);
        break;
      }
    }
  }
  return errors;
}

function checkArtifacts(artifacts: Map<string, Json>, obsolete: string[]): boolean {
  const stale: string[] = [];
  for (const [relativePath, data] of artifacts) {
    const expected = Buffer.from(render(data));
    let actual: Buffer;
    try {
      actual = fs.readFileSync(path.join(ROOT, relativePath));
    } catch {
      stale.push(`${relativePath}: missing`);
      continue;
    }
    if (!actual.equals(expected)) stale.push(`${relativePath}: stale`);
  }
  for (const relativePath of obsolete) {
    if (exists(path.join(ROOT, relativePath))) stale.push(`${relativePath}: obsolete`);
  }

  if (stale.length > 0) {
    for (const error of stale) console.error(`error: generated artifact ${error}`);
    console.error(`check: failed (${stale.length} generated artifact(s) out of date)`);
    return false;
  }
  console.log(`check: passed (${artifacts.size} generated artifacts up to date)`);
  return true;
}

function main(argv: string[]): number {
  const { values } = parseArgs({
    args: argv,
    options: { check: { type: "boolean", default: false } },
    strict: true,
  });

  let marketplace: Json;
  try {
    marketplace = load(path.join(ROOT, "marketplace.json"));
  } catch (error) {
    console.error(`invalid marketplace.json: ${message(error)}`);
    return 1;
  }

  const errors: string[] = [];
  if (!isObject(marketplace)) {
    console.error("error: marketplace.json: must be an object");
    return 1;
  }
  if (!isNonEmptyString(marketplace.name)) errors.push("marketplace.json: name must be a non-empty string");
  if (!isObject(marketplace.owner)) errors.push("marketplace.json: owner must be an object");

  let metadata = marketplace.metadata;
  if (!isObject(metadata)) {
    errors.push("marketplace.json: metadata must be an object");
    metadata = {};
  }
  const meta = metadata as JsonObject;
  for (const field of ["description", "version"]) {
    if (!isNonEmptyString(meta[field])) errors.push(`marketplace.json: metadata.${field} must be a non-empty string`);
  }
  let pluginRoot: string;
  try {
    pluginRoot = cleanPath(meta.pluginRoot ?? "plugins");
  } catch (error) {
    errors.push(`marketplace.json: metadata.pluginRoot ${message(error)}`);
    pluginRoot = "plugins";
  }
  meta.pluginRoot = `./${pluginRoot}`;

  let entries = marketplace.plugins;
  if (!Array.isArray(entries)) {
    errors.push("marketplace.json: plugins must be an array");
    entries = [];
  }

  const seen = new Set<string>();
  const resolved: Plugin[] = [];
  const registered = new Set<string>();
  (entries as Json[]).forEach((entry, index) => {
    if (!isObject(entry)) {
      errors.push(`marketplace.json: plugins[${index}] must be an object`);
      return;
    }
    if (!isNonEmptyString(entry.description)) {
      errors.push(`marketplace.json: plugins[${index}].description must be a non-empty string`);
    }
    const name = entry.name;
    if (typeof name !== "string" || !NAME_RE.test(name)) {
      errors.push(`marketplace.json: plugins[${index}].name is not lowercase kebab-case`);
      return;
    }
    if (seen.has(name)) errors.push(`marketplace.json: duplicate plugin name ${pyRepr(name)}`);
    seen.add(name);

    let source: string;
    try {
      source = cleanPath(entry.source ?? name);
    } catch (error) {
      errors.push(`marketplace.json: plugins[${index}].source ${message(error)}`);
      return;
    }

    // Historical catalogs used source="./plugins/name" with pluginRoot="./plugins".
    // Keep only the path relative to pluginRoot so clients join it exactly once.
    const prefix = `${pluginRoot}/`;
    if (source.startsWith(prefix)) source = source.slice(prefix.length);
    entry.source = `./${pluginRoot}/${source}`;

    const pluginDir = path.join(ROOT, pluginRoot, source);
    let real: string;
    try {
      real = fs.realpathSync(pluginDir);
    } catch {
      real = path.resolve(pluginDir);
    }
    const fromRoot = path.relative(ROOT, real);
    if (fromRoot.startsWith("..") || path.isAbsolute(fromRoot)) {
      errors.push(`marketplace.json: source for ${pyRepr(name)} escapes the repository`);
      return;
    }
    if (!isDir(pluginDir)) {
      errors.push(`marketplace.json: ${pluginRoot}/${source} does not exist for plugin ${pyRepr(name)}`);
      return;
    }
    registered.add(real);
    const plugin = validatePlugin(name, pluginDir, errors, entry, source);
    if (plugin !== undefined) resolved.push(plugin);
  });

  const rootDir = path.join(ROOT, pluginRoot);
  if (isDir(rootDir)) {
    for (const dirent of sortedDirents(rootDir)) {
      const manifestPath = path.join(rootDir, dirent.name, "plugin.json");
      if (isDir(path.join(rootDir, dirent.name)) && exists(manifestPath)) {
        if (!registered.has(fs.realpathSync(path.dirname(manifestPath)))) {
          errors.push(`${rel(manifestPath)}: plugin is not registered in marketplace`);
        }
      }
    }
  }

  if (errors.length > 0) {
    for (const error of errors) console.error(`error: ${error}`);
    console.error(`validate: failed (${errors.length} error(s))`);
    return 1;
  }

  const artifacts = buildArtifacts(marketplace, resolved);
  const obsolete = obsoleteArtifacts(resolved);
  const outputErrors = validateOutputPaths([...artifacts.keys(), ...obsolete]);
  if (outputErrors.length > 0) {
    for (const error of outputErrors) console.error(`error: ${error}`);
    return 1;
  }
  if (values.check) {
    if (!checkArtifacts(artifacts, obsolete)) return 1;
    console.log("validate: passed");
    return 0;
  }

  for (const [relativePath, data] of artifacts) save(path.join(ROOT, relativePath), data);
  for (const relativePath of obsolete) fs.rmSync(path.join(ROOT, relativePath), { force: true });

  console.log(`sync: emitted marketplaces + ${resolved.length} plugin manifests`);
  console.log("validate: passed");
  return 0;
}

process.exitCode = main(process.argv.slice(2));
