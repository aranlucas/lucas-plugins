import contextlib
import io
import json
import shutil
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path
from unittest import mock


REPOSITORY_ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(REPOSITORY_ROOT / "scripts"))
import sync  # noqa: E402

PLUGIN_NAMES = tuple(
    entry["name"]
    for entry in json.loads((REPOSITORY_ROOT / "marketplace.json").read_text())["plugins"]
)
MCP_PLUGIN_NAMES = tuple(
    name for name in PLUGIN_NAMES
    if (REPOSITORY_ROOT / f"plugins/{name}/mcp.json").is_file()
)
GENERATED_FILES = (
    Path("marketplace.json"),
    Path(".claude-plugin/marketplace.json"),
    Path(".cursor-plugin/marketplace.json"),
    *(Path(f"plugins/{name}/{artifact}")
      for name in PLUGIN_NAMES
      for artifact in (".claude-plugin/plugin.json", ".cursor-plugin/plugin.json")),
    *(Path(f"plugins/{name}/.mcp.json") for name in MCP_PLUGIN_NAMES),
)


class SyncScriptTests(unittest.TestCase):
    def setUp(self):
        self.temp_dir = tempfile.TemporaryDirectory()
        self.root = Path(self.temp_dir.name) / "repository"
        shutil.copytree(
            REPOSITORY_ROOT,
            self.root,
            symlinks=True,
            ignore=shutil.ignore_patterns(".git", "__pycache__"),
        )

    def tearDown(self):
        self.temp_dir.cleanup()

    def run_sync(self, *args):
        # In-process: starting an interpreter per call dominated the suite's runtime.
        # An uncaught exception propagates and fails the test.
        stdout, stderr = io.StringIO(), io.StringIO()
        with (
            mock.patch.object(sync, "ROOT", self.root.resolve()),
            contextlib.redirect_stdout(stdout),
            contextlib.redirect_stderr(stderr),
        ):
            returncode = sync.main(args)
        return subprocess.CompletedProcess(
            args, returncode, stdout.getvalue(), stderr.getvalue()
        )

    def snapshot_generated_files(self):
        return {
            path: (self.root / path).read_bytes()
            for path in GENERATED_FILES
        }

    def test_command_line_exit_status_reports_stale_artifacts(self):
        # CI relies on the process status, which in-process calls cannot observe.
        catalog = self.root / ".cursor-plugin/marketplace.json"
        original = catalog.read_bytes()
        catalog.write_text("{}")
        for args, status in ((("--check",), 1), ((), 0), (("--check",), 0)):
            with self.subTest(args=args, status=status):
                result = subprocess.run(
                    [sys.executable, str(self.root / "scripts/sync.py"), *args],
                    cwd=self.root, capture_output=True, text=True, check=False,
                )
                self.assertEqual(result.returncode, status, result.stderr)
        self.assertEqual(catalog.read_bytes(), original)

    def test_rejects_codex_manifest_drift_without_writes(self):
        path = self.root / "plugins/system-design-companion/.codex-plugin/plugin.json"
        original = path.read_text()
        expected_files = self.snapshot_generated_files()

        for field, value, diagnostic in (
            ("version", "9.0.0", "version must match plugin.json"),
            ("mcpServers", {}, "mcpServers.system-design-companion.url must match mcp.json"),
            (
                "mcpServers",
                {"system-design-companion": {"type": "http", "url": "https://example.invalid/mcp"}},
                "mcpServers.system-design-companion.url must match mcp.json",
            ),
        ):
            with self.subTest(field=field, value=value):
                manifest = json.loads(original)
                manifest[field] = value
                updated = json.dumps(manifest)
                path.write_text(updated)
                result = self.run_sync("--check")
                self.assertNotEqual(result.returncode, 0)
                self.assertIn(f".codex-plugin/plugin.json: {diagnostic}", result.stderr)
                self.assertEqual(self.snapshot_generated_files(), expected_files)
                self.assertEqual(path.read_text(), updated)

    def test_portable_version_drift_blocks_sync_before_writes(self):
        plugin = self.root / "plugins/system-design-companion"
        portable = plugin / "plugin.json"
        manifest = json.loads(portable.read_text())
        manifest["version"] = "9.0.0"
        portable.write_text(json.dumps(manifest))
        codex = plugin / ".codex-plugin/plugin.json"
        original_codex = codex.read_bytes()
        (plugin / ".claude-plugin/plugin.json").write_text("{}")
        expected_files = self.snapshot_generated_files()

        for args in ((), ("--check",)):
            with self.subTest(args=args):
                result = self.run_sync(*args)
                self.assertNotEqual(result.returncode, 0)
                self.assertIn(".codex-plugin/plugin.json: version must match plugin.json", result.stderr)
                self.assertEqual(self.snapshot_generated_files(), expected_files)
                self.assertEqual(codex.read_bytes(), original_codex)

    def test_reports_invalid_utf8_in_codex_manifest(self):
        path = self.root / "plugins/system-design-companion/.codex-plugin/plugin.json"
        path.write_bytes(b"\xff")
        result = self.run_sync("--check")
        self.assertNotEqual(result.returncode, 0)
        self.assertIn(".codex-plugin/plugin.json: invalid JSON", result.stderr)
        self.assertNotIn("Traceback", result.stderr)

    def test_sync_recreates_all_generated_artifacts_without_losing_display_names(self):
        original = self.snapshot_generated_files()
        for path in GENERATED_FILES:
            if path != Path("marketplace.json"):
                (self.root / path).unlink()

        result = self.run_sync()

        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(original, self.snapshot_generated_files())
        self.assertEqual(self.run_sync("--check").returncode, 0)

    def test_sync_repairs_invalid_generated_cursor_json(self):
        target = self.root / "plugins/workset/.cursor-plugin/plugin.json"
        original = self.snapshot_generated_files()
        target.write_text("{broken json")
        before_check = self.snapshot_generated_files()

        result = self.run_sync("--check")

        self.assertNotEqual(result.returncode, 0)
        self.assertIn("plugins/workset/.cursor-plugin/plugin.json: stale", result.stderr)
        self.assertNotIn("Traceback", result.stderr)
        self.assertEqual(before_check, self.snapshot_generated_files())
        repair = self.run_sync()
        self.assertEqual(repair.returncode, 0, repair.stderr)
        self.assertEqual(original, self.snapshot_generated_files())

    def test_sync_uses_maintained_cursor_display_name(self):
        config = self.root / "plugins/workset/cursor.json"
        config.write_text(json.dumps({"displayName": "Updated workout planner"}))
        before_check = self.snapshot_generated_files()

        result = self.run_sync("--check")

        self.assertNotEqual(result.returncode, 0)
        self.assertIn("plugins/workset/.cursor-plugin/plugin.json: stale", result.stderr)
        self.assertEqual(before_check, self.snapshot_generated_files())
        result = self.run_sync()
        self.assertEqual(result.returncode, 0, result.stderr)
        manifest = json.loads(
            (self.root / "plugins/workset/.cursor-plugin/plugin.json").read_text()
        )
        self.assertEqual(manifest["displayName"], "Updated workout planner")
        self.assertEqual(self.run_sync("--check").returncode, 0)

    def test_sync_defaults_cursor_display_name_to_plugin_name(self):
        (self.root / "plugins/workset/cursor.json").unlink()

        result = self.run_sync()

        self.assertEqual(result.returncode, 0, result.stderr)
        manifest = json.loads(
            (self.root / "plugins/workset/.cursor-plugin/plugin.json").read_text()
        )
        self.assertEqual(manifest["displayName"], "workset")
        self.assertEqual(self.run_sync("--check").returncode, 0)

    def test_rejects_invalid_maintained_cursor_config_without_writes(self):
        config = self.root / "plugins/workset/cursor.json"
        original = self.snapshot_generated_files()
        for content, diagnostic in (
            ("{broken json", "invalid JSON"),
            ("null", "must be an object"),
            ("{}", "displayName must be a non-empty string"),
            ('{"displayName": 12}', "displayName must be a non-empty string"),
            ('{"displayName": "  "}', "displayName must be a non-empty string"),
        ):
            for args in ((), ("--check",)):
                with self.subTest(content=content, args=args):
                    config.write_text(content)
                    result = self.run_sync(*args)
                    self.assertNotEqual(result.returncode, 0)
                    self.assertIn(f"plugins/workset/cursor.json: {diagnostic}", result.stderr)
                    self.assertNotIn("Traceback", result.stderr)
                    self.assertEqual(original, self.snapshot_generated_files())

    def test_removed_mcp_source_removes_generated_connection(self):
        (self.root / "plugins/travel/mcp.json").unlink()
        mirror = self.root / "plugins/travel/.mcp.json"
        before = self.snapshot_generated_files()
        result = self.run_sync("--check")
        self.assertEqual(result.returncode, 1, "removed MCP must fail check")
        self.assertIn("plugins/travel/.mcp.json: obsolete", result.stderr)
        self.assertEqual(before, self.snapshot_generated_files())
        result = self.run_sync()
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertFalse(mirror.exists())
        self.assertTrue((self.root / "plugins/workset/.mcp.json").is_file())
        self.assertEqual(self.run_sync().returncode, 0)
        self.assertEqual(self.run_sync("--check").returncode, 0)

    def assert_output_conflict_before_writes(self, diagnostic):
        # A partial sync would repair this earlier catalog before hitting the conflict.
        catalog = self.root / ".claude-plugin/marketplace.json"
        catalog.write_bytes(b"stale catalog")
        for args in (("--check",), ()):
            with self.subTest(args=args):
                result = self.run_sync(*args)
                self.assertEqual(result.returncode, 1, result.stderr)
                self.assertEqual(catalog.read_bytes(), b"stale catalog")
                self.assertIn(diagnostic, result.stderr)
                self.assertNotIn("Traceback", result.stderr)

    def test_directory_blocks_generated_catalog_before_writes(self):
        target = self.root / ".cursor-plugin/marketplace.json"
        target.unlink()
        target.mkdir()
        self.assert_output_conflict_before_writes(
            ".cursor-plugin/marketplace.json: generated output must be a regular file"
        )
        self.assertTrue(target.is_dir())

    def test_file_blocks_generated_parent_before_writes(self):
        parent = self.root / ".cursor-plugin"
        shutil.rmtree(parent)
        parent.write_bytes(b"keep me")
        self.assert_output_conflict_before_writes(
            ".cursor-plugin/marketplace.json: .cursor-plugin must be a directory"
        )
        self.assertEqual(parent.read_bytes(), b"keep me")

    def test_directory_blocks_obsolete_mcp_removal_before_writes(self):
        (self.root / "plugins/travel/mcp.json").unlink()
        mirror = self.root / "plugins/travel/.mcp.json"
        mirror.unlink()
        mirror.mkdir()
        self.assert_output_conflict_before_writes(
            "plugins/travel/.mcp.json: generated output must be a regular file"
        )
        self.assertTrue(mirror.is_dir())

    def test_generated_symlinks_cannot_overwrite_external_files(self):
        outside = Path(self.temp_dir.name) / "external"
        outside.mkdir()
        sentinel = outside / "marketplace.json"
        sentinel.write_bytes(b"external sentinel")
        # An earlier stale output must not be repaired before rejection.
        (self.root / ".claude-plugin/marketplace.json").write_bytes(b"stale catalog")
        # Both leaf links and directory links used to redirect writes outside.
        for directory_link in (False, True):
            target = self.root / ".cursor-plugin"
            saved = self.root / "cursor-backup"
            target.rename(saved)
            if directory_link:
                target.symlink_to(outside, target_is_directory=True)
            else:
                target.mkdir()
                (target / "marketplace.json").symlink_to(sentinel)
            try:
                before = self.snapshot_generated_files()
                for args in ((), ("--check",)):
                    with self.subTest(directory_link=directory_link, args=args):
                        result = self.run_sync(*args)
                        self.assertEqual(result.returncode, 1, "symlink output must fail")
                        self.assertIn("generated output must not use symlinks", result.stderr)
                        self.assertEqual(sentinel.read_bytes(), b"external sentinel")
                        self.assertEqual(before, self.snapshot_generated_files())
            finally:
                if directory_link:
                    target.unlink()
                else:
                    shutil.rmtree(target)
                saved.rename(target)

    def test_claude_mcp_mirrors_match_portable_servers(self):
        for plugin in MCP_PLUGIN_NAMES:
            portable = json.loads((self.root / f"plugins/{plugin}/mcp.json").read_text())
            claude = json.loads((self.root / f"plugins/{plugin}/.mcp.json").read_text())

            self.assertNotIn("$schema", claude)
            self.assertEqual(claude["mcpServers"], portable["mcpServers"])

    def test_marketplace_sources_match_each_client_path_model(self):
        target = self.root / "marketplace.json"
        marketplace = json.loads(target.read_text())
        marketplace["metadata"]["pluginRoot"] = "./extensions"
        for entry in marketplace["plugins"]:
            entry["source"] = entry["name"]
            if entry["name"] == "travel":
                entry["source"] = "./extensions/trip-planner"
        target.write_text(json.dumps(marketplace))
        (self.root / "plugins").rename(self.root / "extensions")
        (self.root / "extensions/travel").rename(self.root / "extensions/trip-planner")

        cursor_catalog = self.root / ".cursor-plugin/marketplace.json"
        before_check = cursor_catalog.read_bytes()
        check = self.run_sync("--check")
        self.assertEqual(check.returncode, 1, check.stderr)
        self.assertIn("generated artifact .cursor-plugin/marketplace.json: stale", check.stderr)
        self.assertEqual(cursor_catalog.read_bytes(), before_check)

        result = self.run_sync()

        self.assertEqual(result.returncode, 0, result.stderr)
        claude = json.loads((self.root / ".claude-plugin/marketplace.json").read_text())
        cursor = json.loads(cursor_catalog.read_text())
        self.assertEqual(claude["metadata"]["pluginRoot"], "./extensions")
        self.assertEqual(cursor["metadata"]["pluginRoot"], "extensions")
        claude_sources = {plugin["name"]: plugin["source"] for plugin in claude["plugins"]}
        cursor_sources = {plugin["name"]: plugin["source"] for plugin in cursor["plugins"]}
        self.assertEqual(claude_sources["travel"], "./extensions/trip-planner")
        self.assertEqual(cursor_sources["travel"], "trip-planner")
        self.assertEqual(claude_sources["workset"], "./extensions/workset")
        self.assertEqual(cursor_sources["workset"], "workset")
        self.assertTrue(
            (self.root / "extensions/trip-planner/.claude-plugin/plugin.json").is_file()
        )
        self.assertEqual(self.run_sync("--check").returncode, 0)

    def test_claude_catalog_metadata_uses_only_fields_claude_code_reads(self):
        # `claude plugin validate` warns about any other field and ignores it.
        catalog = json.loads((self.root / ".claude-plugin/marketplace.json").read_text())
        self.assertLessEqual(set(catalog["metadata"]), {"description", "version", "pluginRoot"})

    def test_claude_manifests_declare_the_default_skill_directory(self):
        for plugin in PLUGIN_NAMES:
            manifest = json.loads(
                (self.root / f"plugins/{plugin}/.claude-plugin/plugin.json").read_text()
            )
            self.assertEqual(manifest["skills"], "./skills/")
            portable = json.loads((self.root / f"plugins/{plugin}/plugin.json").read_text())
            self.assertEqual(manifest["keywords"], portable["keywords"])

    def test_rejects_invalid_marketplace_shapes_without_writes(self):
        target = self.root / "marketplace.json"
        canonical = json.loads(target.read_text())
        cases = [
            (None, "marketplace.json: must be an object"),
            ({**canonical, "metadata": None}, "marketplace.json: metadata must be an object"),
            ({**canonical, "metadata": {**canonical["metadata"], "description": None}},
             "marketplace.json: metadata.description must be a non-empty string"),
            ({**canonical, "metadata": {**canonical["metadata"], "version": "  "}},
             "marketplace.json: metadata.version must be a non-empty string"),
            ({key: value for key, value in canonical.items() if key != "name"},
             "marketplace.json: name must be a non-empty string"),
            ({key: value for key, value in canonical.items() if key != "owner"},
             "marketplace.json: owner must be an object"),
            ({**canonical, "plugins": [
                {key: value for key, value in entry.items() if key != "description"}
                for entry in canonical["plugins"]
            ]}, "marketplace.json: plugins[0].description must be a non-empty string"),
        ]
        for marketplace, diagnostic in cases:
            for args in ((), ("--check",)):
                with self.subTest(marketplace=marketplace, args=args):
                    target.write_text(json.dumps(marketplace))
                    before = self.snapshot_generated_files()
                    result = self.run_sync(*args)
                    self.assertEqual(result.returncode, 1, result.stderr)
                    self.assertIn(diagnostic, result.stderr)
                    self.assertNotIn("Traceback", result.stderr)
                    self.assertEqual(before, self.snapshot_generated_files())

    def test_rejects_ambiguous_or_invalid_mcp_json_before_writes(self):
        target = self.root / "plugins/travel/mcp.json"
        original = target.read_bytes()
        for content, diagnostic in (
            (original.replace(b'"url":', b'"url": "https://other.invalid/mcp", "url":'),
             "duplicate key 'url'"),
            (original.replace(b'"url":', b'"extra": NaN, "url":'),
             "invalid JSON constant NaN"),
            (b"\xff", "invalid JSON"),
        ):
            with self.subTest(diagnostic=diagnostic):
                target.write_bytes(content)
                for args in (("--check",), ()):
                    before = self.snapshot_generated_files()
                    result = self.run_sync(*args)
                    self.assertEqual(result.returncode, 1, result.stdout)
                    self.assertIn("plugins/travel/mcp.json: invalid JSON", result.stderr)
                    self.assertIn(diagnostic, result.stderr)
                    self.assertNotIn("Traceback", result.stderr)
                    self.assertEqual(self.snapshot_generated_files(), before)

    def test_rejects_malformed_portable_mcp_without_writes(self):
        target = self.root / "plugins/travel/mcp.json"
        schema = json.loads(target.read_text())["$schema"]
        cases = [
            ("{broken json", "invalid JSON"),
            ("null", "must be an object"),
            (json.dumps({"$schema": schema}), "mcpServers must be an object"),
            (json.dumps({"$schema": schema, "mcpServers": []}), "mcpServers must be an object"),
            (json.dumps({"$schema": schema, "mcpServers": {"test": []}}),
             "mcpServers.test must be an object"),
        ]
        for server in ({}, {"type": []}, {"type": "unsupported"}):
            cases.append((json.dumps({"$schema": schema, "mcpServers": {
                "test": server
            }}), "mcpServers.test.type must be one of"))
        for server_type, url in (
            ("sse", "/mcp"),
            ("streamable-http", None),
            ("streamable-http", "/mcp"),
            ("streamable-http", "https://[invalid/mcp"),
            ("streamable-http", "https://:443/mcp"),
            ("streamable-http", "https://example.com:invalid/mcp"),
            ("streamable-http", "https://example.com:70000/mcp"),
        ):
            cases.append((json.dumps({"$schema": schema, "mcpServers": {
                "test": {"type": server_type, "url": url}
            }}), "mcpServers.test.url must be an absolute HTTP(S) URL"))

        for content, diagnostic in cases:
            for args in ((), ("--check",)):
                with self.subTest(content=content, args=args):
                    target.write_text(content)
                    before = {
                        path.relative_to(self.root): path.read_bytes()
                        for path in self.root.rglob("*") if path.is_file()
                    }
                    result = self.run_sync(*args)
                    after = {
                        path.relative_to(self.root): path.read_bytes()
                        for path in self.root.rglob("*") if path.is_file()
                    }
                    self.assertEqual(before, after)
                    self.assertEqual(result.returncode, 1, result.stderr)
                    self.assertIn(f"plugins/travel/mcp.json: {diagnostic}", result.stderr)
                    self.assertIn("validate: failed", result.stderr)
                    self.assertNotIn("Traceback", result.stderr)

    def test_rejects_invalid_stdio_configuration(self):
        target = self.root / "plugins/travel/mcp.json"
        original = json.loads(target.read_text())
        for server in (
            {"type": "stdio", "args": ["mcp"]},
            {"type": "stdio", "command": "trvl", "args": "mcp"},
        ):
            with self.subTest(server=server):
                original["mcpServers"]["trvl"] = server
                target.write_text(json.dumps(original))
                result = self.run_sync("--check")
                self.assertNotEqual(result.returncode, 0)
                self.assertIn("mcpServers.trvl", result.stderr)

    def test_registered_plugin_with_invalid_manifest_reports_only_validation_error(self):
        target = self.root / "plugins/travel/plugin.json"
        for content, diagnostic in (("{broken json", "invalid JSON"),
                                    ("[]", "must be an object")):
            with self.subTest(content=content):
                target.write_text(content)
                before = self.snapshot_generated_files()

                result = self.run_sync()

                self.assertEqual(result.returncode, 1, result.stderr)
                self.assertIn(f"plugins/travel/plugin.json: {diagnostic}", result.stderr)
                self.assertNotIn("plugin is not registered", result.stderr)
                self.assertNotIn("Traceback", result.stderr)
                self.assertEqual(before, self.snapshot_generated_files())

    def test_rejects_version_drift(self):
        target = self.root / "plugins/travel/plugin.json"
        manifest = json.loads(target.read_text())
        manifest["version"] = "9.0.0"
        target.write_text(json.dumps(manifest))
        result = self.run_sync("--check")
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("version must match marketplace entry", result.stderr)

    def test_rejects_missing_logo_and_skill(self):
        (self.root / "plugins/travel/assets/logo.svg").unlink()
        (self.root / "plugins/travel/skills/travel-planner/SKILL.md").unlink()
        result = self.run_sync("--check")
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("missing Cursor logo", result.stderr)
        self.assertIn("travel-planner/SKILL.md: missing", result.stderr)

    def test_rejects_skill_naming_tool_removed_from_inventory_without_writes(self):
        # The maintenance workflow: a server drops a tool, the inventory is updated
        # from upstream, and every skill that still sends the agent there must fail.
        inventory_path = self.root / "plugins/shipshape/mcp-tools.json"
        inventory = json.loads(inventory_path.read_text())
        inventory["shipshape"]["tools"].remove("maintenance_priorities")
        inventory_path.write_text(json.dumps(inventory))
        before = self.snapshot_generated_files()

        for args in ((), ("--check",)):
            with self.subTest(args=args):
                result = self.run_sync(*args)
                self.assertEqual(result.returncode, 1, result.stderr)
                self.assertIn(
                    "plugins/shipshape/skills/shipshape-maintainer/SKILL.md: names MCP tool "
                    "'maintenance_priorities', which plugins/shipshape/mcp-tools.json "
                    "does not list",
                    result.stderr,
                )
                self.assertNotIn("Traceback", result.stderr)
                self.assertEqual(before, self.snapshot_generated_files())

        # The inventory is opt-in: without one, skill text is not checked.
        inventory_path.unlink()
        self.assertEqual(self.run_sync("--check").returncode, 0)

    def test_invalid_second_inventory_port_blocks_all_writes(self):
        plugin = self.root / "plugins/shipshape"
        mcp_path = plugin / "mcp.json"
        mcp = json.loads(mcp_path.read_text())
        mcp["mcpServers"]["extra"] = {"type": "sse", "url": "https://example.invalid/mcp"}
        mcp_path.write_text(json.dumps(mcp))
        target = plugin / "mcp-tools.json"
        inventory = json.loads(target.read_text())
        before = self.snapshot_generated_files()  # The Claude MCP mirror is now stale.

        for port in ("70000", "invalid"):
            inventory["extra"] = {
                "source": f"https://example.invalid:{port}/tools",
                "tools": ["extra_tool"],
            }
            target.write_text(json.dumps(inventory))
            for args in ((), ("--check",)):
                with self.subTest(port=port, args=args):
                    result = self.run_sync(*args)
                    self.assertEqual(result.returncode, 1, result.stderr)
                    self.assertIn("extra.source must be an absolute HTTPS URL", result.stderr)
                    self.assertEqual(before, self.snapshot_generated_files())

    def test_accepts_inventory_sources_with_valid_or_omitted_ports(self):
        target = self.root / "plugins/shipshape/mcp-tools.json"
        inventory = json.loads(target.read_text())
        for host in ("example.invalid", "example.invalid:443", "[2001:db8::1]:65535"):
            with self.subTest(host=host):
                inventory["shipshape"]["source"] = f"https://{host}/tools"
                target.write_text(json.dumps(inventory))
                result = self.run_sync("--check")
                self.assertEqual(result.returncode, 0, result.stderr)

    def test_rejects_invalid_tool_inventory_without_writes(self):
        target = self.root / "plugins/shipshape/mcp-tools.json"
        valid = json.loads(target.read_text())["shipshape"]
        prefix = "plugins/shipshape/mcp-tools.json:"
        cases = [
            ("{broken json", f"{prefix} invalid JSON"),
            ("[]", f"{prefix} must be a non-empty object keyed by MCP server name"),
            ("{}", f"{prefix} must be a non-empty object keyed by MCP server name"),
            (json.dumps({"shipshape": valid, "github": valid}),
             f"{prefix} github is not a server in mcp.json"),
            (json.dumps({"shipshape": []}), f"{prefix} shipshape must be an object"),
            (json.dumps({"shipshape": {**valid, "tools": ["repo_practices"] * 2}}),
             f"{prefix} shipshape.tools must not repeat a tool"),
        ]
        for source in (None, "github.com/aranlucas/shipshape-mcp",
                       "http://github.com/aranlucas/shipshape-mcp", "https://[invalid/mcp"):
            cases.append((json.dumps({"shipshape": {**valid, "source": source}}),
                          f"{prefix} shipshape.source must be an absolute HTTPS URL"))
        for tools in (None, [], "repo_practices", [1], ["RepoPractices"], ["repo-practices"]):
            cases.append((json.dumps({"shipshape": {**valid, "tools": tools}}),
                          f"{prefix} shipshape.tools must be a non-empty array of "
                          "snake_case tool names"))

        for content, diagnostic in cases:
            for args in ((), ("--check",)):
                with self.subTest(content=content, args=args):
                    target.write_text(content)
                    before = self.snapshot_generated_files()
                    result = self.run_sync(*args)
                    self.assertEqual(result.returncode, 1, result.stderr)
                    self.assertIn(diagnostic, result.stderr)
                    self.assertNotIn("Traceback", result.stderr)
                    self.assertEqual(before, self.snapshot_generated_files())

    def test_rejects_unregistered_plugin(self):
        target = self.root / "marketplace.json"
        marketplace = json.loads(target.read_text())
        marketplace["plugins"] = [p for p in marketplace["plugins"] if p["name"] != "travel"]
        target.write_text(json.dumps(marketplace))
        result = self.run_sync("--check")
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("plugin is not registered", result.stderr)


if __name__ == "__main__":
    unittest.main()
