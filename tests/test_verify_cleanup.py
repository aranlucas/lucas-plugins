"""Run the verify guide's Clean up block in a fresh shell where STUB, SITE, APP
and VITE hold the PID of an unrelated process. Cleanup must not signal it,
must not report success, and must keep the run folder."""

import os
import re
import shutil
import subprocess
import tempfile
import time
import unittest
from pathlib import Path

GUIDE = Path(__file__).resolve().parents[1] / ".agents/skills/verify/SKILL.md"
SUCCESS = re.compile(r"evidence kept|checkout unchanged|all processes stopped")


def clean_up_block():
    text = GUIDE.read_text()
    section = text[text.index("## Clean up"):]
    end = section.find("\n## ", 5)
    section = section if end == -1 else section[:end]
    return re.search(r"```(?:sh|bash|zsh)\n(.*?)```", section, re.S).group(1)


def alive(pid):
    state = subprocess.run(["ps", "-o", "stat=", "-p", str(pid)], capture_output=True, text=True)
    return state.returncode == 0 and state.stdout.strip() != "" and not state.stdout.strip().startswith("Z")


class CleanUp(unittest.TestCase):
    def setUp(self):
        self.root = Path(tempfile.mkdtemp(prefix="verify-cleanup-")).resolve()
        self.run_dir = self.root / "run"
        self.evidence = self.root / "evidence"
        self.repo = self.root / "repo"
        for folder in (self.run_dir, self.evidence, self.repo):
            folder.mkdir()
        # Hooks export GIT_DIR, so initialize the stand-in checkout without inheriting it.
        subprocess.run(["git", "init", "-q", str(self.repo)], env={"PATH": os.environ["PATH"]}, check=True)
        (self.run_dir / ".verify-run").write_text(f"{self.run_dir}\n")
        # A waiting sh parent reaps the decoy, so a signal shows up as a real exit.
        record = self.root / "decoy.pid"
        self.holder = subprocess.Popen(
            ["sh", "-c", 'sleep 60 & echo $! > "$OUT"; wait'],
            cwd=self.root,
            env={"PATH": os.environ["PATH"], "OUT": str(record)},
        )
        for _ in range(100):
            if record.exists() and record.read_text().strip():
                break
            time.sleep(0.02)
        self.decoy = int(record.read_text())

    def tearDown(self):
        if alive(self.decoy):
            os.kill(self.decoy, 9)
        self.holder.kill()
        self.holder.wait()
        shutil.rmtree(self.root, ignore_errors=True)

    def test_never_signals_saved_variables_in_a_fresh_shell(self):
        block = clean_up_block()
        self.assertIn("rm -rf", block)
        for shell in ("/bin/bash", "/bin/zsh"):
            if not os.path.exists(shell):
                continue
            with self.subTest(shell=shell):
                pid = str(self.decoy)
                result = subprocess.run(
                    [shell, "-c", block],
                    cwd=self.repo,
                    capture_output=True,
                    text=True,
                    timeout=30,
                    env={
                        "PATH": os.environ["PATH"],
                        "HOME": str(self.root),
                        "REPO": str(self.repo),
                        "RUN": str(self.run_dir),
                        "EVIDENCE": str(self.evidence),
                        "STUB": pid,
                        "SITE": pid,
                        "APP": pid,
                        "VITE": pid,
                    },
                )
                time.sleep(0.2)
                self.assertTrue(alive(self.decoy), "an unrelated process was signaled")
                self.assertNotRegex(result.stdout, SUCCESS)
                self.assertTrue(self.run_dir.exists())


if __name__ == "__main__":
    unittest.main()
