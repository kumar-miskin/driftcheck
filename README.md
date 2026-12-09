# driftcheck

Your AGENTS.md is drifting. driftcheck proves where.

Agent instruction files (AGENTS.md, CLAUDE.md, GEMINI.md, .cursorrules, .windsurfrules, .clinerules, .roorules) rot fast: files get moved, scripts get renamed, and the file keeps telling your agent to run things that no longer exist or edit paths that are gone. Worse, once the file grows past an agent's context budget, the tail is silently dropped.

driftcheck lints instruction files against the actual repository (.clinerules / .roorules directories are checked file by file):

- **dead-path** (error): paths and globs referenced in the file that don't exist anywhere in the repo
- **unknown-command** (warning): shell commands in fenced blocks that don't match any package.json script, Makefile/justfile target, or detected tooling (npm, uv, cargo, go, deno, ...)
- **oversize** (warning): file is past the size where agents start truncating instructions (32 KB default, 40 KB for CLAUDE.md)
- **duplicate** (info): repeated lines wasting context tokens

Zero dependencies. One file. Node 18+.

## Use it

```bash
git clone https://github.com/kumar-miskin/driftcheck
node driftcheck/bin/driftcheck.js /path/to/repo
```

Exit code is 1 when any error-severity issue is found, 0 otherwise. `--json` for machine output.

## GitHub Action

```yaml
- uses: kumar-miskin/driftcheck@v0.1.4
```

Runs on every push and fails the build when your instruction files drift.

## What it finds in the wild

Calibrated on 20 large public repos with agent instruction files. Well-maintained ones (codex, svelte, uv, pydantic, cli) come out clean. The rest drift:

- **modelcontextprotocol/servers**: AGENTS.md is 55 KB, over the budget where agents start truncating, so the tail is silently dropped
- **bun**: CLAUDE.md points at src/deps/, vendor/ and third_party/, none of which exist anymore
- **langchain**: references partners/, standard-tests/ and a root Makefile that are all gone

Paths resolve relative to the instruction file's own directory first, then the repo root. Monorepos are understood: scripts and targets are collected from every package.json, Makefile and justfile up to depth 3.

## What it skips on purpose

Placeholders (`<tool>`), npm scopes and aliases (`@org/pkg`, `@/lib`), URLs, emails, git branch names, build-output dirs (dist, target, build), sibling checkouts (`../other-repo`), slash enumerations (`read/write/deny`), entries on lines that say they were deleted/removed/replaced, anti-examples on lines that say "do not" / "avoid", and indented tree listings resolved against their parent path.

---

Built with AI assistance.
