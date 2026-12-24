# Agent notes

- Verify with `make -k -j2 ci`.
- Claude and Cursor manifests and catalogs are generated. Edit the portable inputs (see README), then run `python3 scripts/sync.py`.
- Use the Python standard library: `json` for manifests, `argparse` for arguments, `pathlib` and `urllib.parse` for paths and URLs. Tests use `unittest`.
- A new script (`scripts/`, `bin/`, `tools/`, root scripts) is the last resort. First try a flag of a tool already in use, then its declarative config, a maintained plugin, a one-line workflow step, or a test in the existing runner. A custom script's first comment names the native option that could not do it and why. It has a test, and its PR quotes that comment.
- For general-purpose code, use a well-maintained, typed library, starting with existing dependencies. A PR that adds a dependency says why; a PR that hand-writes what a library covers names the library and why it did not fit.
- Each test names a specific behavior, a credible mistake it catches, and an independently justified expected result. Test contracts, not internal structure, and do not repeat implementation logic in assertions or mocks.
- Never delete or weaken a failing test just to make the suite pass.
