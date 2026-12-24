# Feature map

| File | What it covers |
| --- | --- |
| [install.md](install.md) | The marketplace and its plugins as Claude Code installs them |
| [mcp-connection.md](mcp-connection.md) | An installed plugin contacts the server in its manifest |
| [sync.md](sync.md) | `scripts/sync.py`: what it writes, and what it refuses |

## Baseline

The shell from [SKILL.md](../SKILL.md) is open, launch printed `ready` and the doctor printed `this checkout`. Edits happen only in copies under `$RUN`.

## Proof rules

- Compare versions with `marketplace.json`. An install message alone does not say which version arrived.
- A refusal must exit 1, name the file, and leave the generated files as they were.
- Not verified here: whether the live servers answer, and sign-in. That needs the owner's go-ahead.
