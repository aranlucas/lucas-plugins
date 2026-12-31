import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

import { expect, test } from "vitest";

function readManifest(path) {
  return JSON.parse(readFileSync(path, "utf8"));
}

const { plugins } = readManifest("marketplace.json");

test("each marketplace plugin has a unique, local source", () => {
  const names = new Set(plugins.map(({ name }) => name));

  expect(names.size).toBe(plugins.length);

  for (const { name, source } of plugins) {
    expect(source).toBe(`./plugins/${name}`);
    expect(existsSync(join(source, "plugin.json"))).toBe(true);
  }
});

test("installed MCP servers agree with the portable declarations", () => {
  const servers = plugins.filter(({ source }) => existsSync(join(source, "mcp.json")));

  expect(servers.length).toBeGreaterThan(0);

  for (const { source } of servers) {
    const { mcpServers } = readManifest(join(source, "mcp.json"));
    const installed = readManifest(join(source, ".mcp.json"));

    expect(installed.mcpServers).toEqual(mcpServers);
  }
});
