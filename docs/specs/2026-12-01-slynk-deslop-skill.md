# slynk-deslop: audit AI slop, seed the cleanup spec

> Spec session -- 2026-12-01
> Issue: none (brainstorm in session)

## Summary

`slynk-deslop` audits a repo for AI-era slop (dead code, duplicates, outlier-size files and methods, junk-drawer folders) and shows a short tl;dr. The user picks which groups to clean; deslop emits a seed that `slynk-spec` hardens into a plan. deslop never edits code: deterministic tools find, the model triages, `slynk-spec` plans, implementation happens downstream.

## Key Decisions

- **Audit and seed only; no apply loop.** Cuts the riskiest half; `slynk-spec` already owns planning.
- **Hand-off mirrors brainstorm's Phase 5.** Continue into `slynk-spec` inline (default) or print the seed.
- **Safety rules travel in the seed as constraints.** `slynk-spec` turns them into test cases.
- **Four categories, fixed order: dead, duplicate, size, structure.** Deleting first shrinks later work; dedupe before reorg.
- **Language support is a data registry.** Adding a language is a `registry.json` edit; new code only for an output format with no normalizer.
- **SARIF is the preferred tool output.** One SARIF normalizer covers most future tools.
- **Detectors provision lazily per detected language.** One confirmation, pinned versions, toolkit tools dir. Helpers stay dependency-free glue.
- **Never reported clean when not checked.** A language+category with no `ok` tool shows as "Not checked"; one where only some chains ran shows as "Partly checked". Both appear in the audit, tl;dr, and seed.
- **Size flags outliers only.** Methods over `method_lines`; files over `max(file_floor, p95)`. No folder caps (no evidence).
- **Structure proposals are model judgment, helper-validated.** `validate-move` rejects any move from or into a path-located location.
- **tl;dr first, detail on request.** One line per non-empty category (1-4), plus "Not checked" lines.
- **Issue-type selection and `lines` math are the implementer's call.** Decide from each tool's docs, record in the normalizer's header comment, pin with an expected-output fixture.
- **Interactive only.** No headless mode in v1.
- **JS-only repos are out of v1.** `ts` needs `tsconfig.json` or tracked `.ts` files; a `js` registry entry is a follow-up.

## Terms Clarified

- **Slop**: structural debt typical of agent-written code: dead code, duplicates, outlier-size units, junk-drawer folders. _Avoid_: style nits (comment tone, `any` casts).
- **Finding**: one normalized detector or builtin result (schema below).
- **Kind**: a finding's subtype within its category (`unused-export`, `clone`, `long-method`, `long-file`, `junk-drawer`, `cycle`, `orphan`, ...); tl;dr counts by kind.
- **Group**: all findings of one category; one tl;dr line; what the user picks. _Avoid_: "step".
- **Chain**: an ordered list of registry tools for one language+category; the first that resolves runs, the rest are fallbacks.
- **Registry**: `skills/deslop/registry.json`, the language -> chains -> tool install/invoke/format lookup.
- **Normalizer**: code that turns one tool output `format` into findings.
- **Junk drawer**: a dir whose basename matches `utils|helpers|common|misc|shared` (case-insensitive, any depth) with `>= junk_min_files` direct child files having a detected-language extension.
- **Path-located file**: a file a runtime or tool finds by its path; never moved from or into (list below).
- **Seed** (CONTEXT.md, broadened): paste-ready input another skill produces for `slynk-spec`. Brainstorm's and deslop's seeds have different fixed sections.

## Registry (`skills/deslop/registry.json`)

```json
{
  "languages": {
    "py": {
      "markers": ["pyproject.toml", "setup.py", "setup.cfg"],
      "extensions": [".py"],
      "categories": {
        "dead": [["deadcode", "vulture"], ["ruff"]],
        "duplicate": [["jscpd"]],
        "size": [["lizard"], ["filesize"]],
        "structure": [["junk"]]
      }
    }
  },
  "tools": {
    "knip": {
      "version": "6.49.0",
      "install": { "method": "npm", "package": "knip" },
      "local": ["node_modules/.bin/knip"],
      "bin": "knip",
      "args": ["--reporter", "json"],
      "output": "stdout",
      "ok_exit": [0, 1],
      "timeout_s": 120,
      "format": "knip",
      "confidence": "high"
    },
    "selene": {
      "version": "0.33.0",
      "install": {
        "method": "release",
        "assets": {
          "linux-x64": { "url": "...", "sha256": "...", "archive": "zip", "bin_path": "selene" },
          "win32-x64": { "url": "...", "sha256": "...", "archive": "zip", "bin_path": "selene.exe" }
        }
      },
      "bin": "selene",
      "args": ["--display-style=json2", "{repo}"],
      "output": "stdout",
      "ok_exit": [0, 1],
      "format": "selene-json2",
      "confidence": "high"
    },
    "filesize": { "install": { "method": "builtin" }, "format": "builtin", "confidence": "high" }
  }
}
```

- Registry keys (the first column below) are the names used everywhere: chains, `detectors`, Finding `detector`.
- `categories.<cat>` is a list of chains; **every chain runs**, each picks its first resolving tool.
- `markers` are root-relative globs (`*.rockspec` allowed). A language is detected if any marker matches at the root, or any `git ls-files` path has one of its `extensions`.
- `output`: `"stdout"` or `{ "file": "{tmp}/<name>" }`, read after exit; `{tmp}` is a per-run temp dir.
- `args` placeholders: `{repo}`, `{tmp}`, `{config.<key>}`.
- `install.method`: `npm | pipx-or-uv | release | builtin`.
- `release` assets: keyed `<os>-<arch>` (`process.platform`-`process.arch`); `archive` is `tar.gz` or `zip`; `bin_path` is relative to the extracted root.

### v1 contents

| Lang | Markers                                                 | dead                                | duplicate | size                     | structure               |
| ---- | ------------------------------------------------------- | ----------------------------------- | --------- | ------------------------ | ----------------------- |
| ts   | `tsconfig.json` (ext `.ts .tsx .mts .cts`)              | `[knip]`                            | `[jscpd]` | `[lizard]`, `[filesize]` | `[depcruise]`, `[junk]` |
| py   | `pyproject.toml`, `setup.py`, `setup.cfg` (ext `.py`)   | `[deadcode, vulture]`, `[ruff]`     | `[jscpd]` | `[lizard]`, `[filesize]` | `[junk]`                |
| lua  | `.luarc.json`, `selene.toml`, `*.rockspec` (ext `.lua`) | `[selene]`, `[luals]`, `[lua-refs]` | `[jscpd]` | `[lizard]`, `[filesize]` | `[junk]`                |

| Key                      | Package / binary    | Version | Method     | Args                                                                                                                 | Output                           | Format           |
| ------------------------ | ------------------- | ------- | ---------- | -------------------------------------------------------------------------------------------------------------------- | -------------------------------- | ---------------- |
| knip                     | knip                | 6.49.0  | npm        | `--reporter json`                                                                                                    | stdout                           | `knip`           |
| jscpd                    | jscpd               | 5.4.3   | npm        | `--reporters sarif --output {tmp}/jscpd --min-lines 5 --min-tokens 50 {repo}`                                        | `{tmp}/jscpd/jscpd-report.sarif` | `sarif`          |
| depcruise                | dependency-cruiser  | 18.9.0  | npm        | `--no-config --output-type json {repo}`                                                                              | stdout                           | `depcruise-json` |
| lizard                   | lizard              | 1.26.1  | pipx-or-uv | `--csv {repo}`                                                                                                       | stdout                           | `lizard-csv`     |
| deadcode                 | deadcode            | 2.7.0   | pipx-or-uv | `--dry {repo}`                                                                                                       | stdout                           | `deadcode-text`  |
| vulture                  | vulture             | 2.16    | pipx-or-uv | `{repo}`                                                                                                             | stdout                           | `vulture-text`   |
| ruff                     | ruff                | 0.17.6  | pipx-or-uv | `check --select F401,F841 --output-format json {repo}`                                                               | stdout                           | `ruff-json`      |
| selene                   | selene              | 0.33.0  | release    | `--display-style=json2 {repo}`                                                                                       | stdout                           | `selene-json2`   |
| luals                    | lua-language-server | 3.19.2  | release    | `--check={repo} --checklevel=Hint --check_format=json --check_out_path={tmp}/luals/check.json --logpath={tmp}/luals` | `{tmp}/luals/check.json`         | `luals-check`    |
| lua-refs, junk, filesize | --                  | --      | builtin    | --                                                                                                                   | --                               | `builtin`        |

- `ok_exit` is `[0, 1]` and `timeout_s` is 120 for every external tool unless the implementer finds a tool documents otherwise.
- Release platforms: `linux-x64`, `linux-arm64`, `darwin-x64`, `darwin-arm64`, `win32-x64`. Others: tool `skipped`, hint names the platform.
- The implementer records each asset's URL, SHA-256, archive type, and `bin_path` from the GitHub release.
- `luals` and `lua-refs` emit `confidence: low`; all others `high`.

## Tools dir

- Root: `$SLYNK_TOOLS_DIR`, else `${XDG_DATA_HOME:-~/.local/share}/slynk/tools`. First provision writes `<root>/.slynk-tools`.
- `npm`: `npm install --prefix <root>/npm <pkg>@<ver>`; bin at `<root>/npm/node_modules/.bin/`.
- `pipx-or-uv`: `UV_TOOL_DIR=<root>/uv UV_TOOL_BIN_DIR=<root>/bin uv tool install <pkg>==<ver>`; else `PIPX_HOME=<root>/pipx PIPX_BIN_DIR=<root>/bin pipx install <pkg>==<ver>`. Neither on PATH: `skipped`, hint `pipx install <pkg>==<ver>`.
- `release`: download to a temp file, verify SHA-256, extract the whole archive into `<root>/<key>-<ver>/`. Resolve to `<root>/<key>-<ver>/<bin_path>` directly: no links or shims, sibling files stay intact. Mismatch: delete the temp file, extract nothing, `error`.
- Extractors: `tar.gz` -> `tar -xzf` (all platforms). `zip` -> `unzip -q` on linux/darwin, `tar -xf` on win32 (bsdtar). Extractor not on PATH: tool `skipped`, hint `install <extractor>` (`install unzip` on linux/darwin).
- After extraction on non-win32, `chmod 0755 <bin_path>`: selene's zips store the binary `0644`, so `unzip` alone yields a non-executable file.
- "Method available" = the required binary (`npm`, `uv`/`pipx`, the extractor) is found by a PATH scan; nothing is spawned to check.
- Skipped hints: npm `npm i -g <pkg>@<ver>`; pipx-or-uv `pipx install <pkg>==<ver>`; release on an unsupported platform `no <key> build for <os>-<arch>`.
- Resolution order: registry `local` paths (project-local) -> `<root>/bin`, `<root>/npm/node_modules/.bin`, `<root>/<key>-<ver>/<bin_path>` -> `PATH` -> unresolved. On win32 the PATH scan honors `PATHEXT` and `local`/npm bins resolve with `.cmd`.
- Uninstall calls `removeToolsRoot(root)` (exported from `deslop-tools.mjs`), which removes `<root>` only if `<root>/.slynk-tools` exists.

### Test seams

- `SLYNK_TOOLS_DIR`: tools root.
- `SLYNK_DESLOP_REGISTRY`: path to an alternate `registry.json` (tests point asset URLs at a local HTTP server).
- `SLYNK_PLATFORM`: overrides the `<os>-<arch>` key.

## Contracts

### Finding

```json
{
  "id": "12 hex of sha1(category|kind|file|line|symbol), null as empty string",
  "category": "dead | duplicate | size | structure",
  "kind": "unused-export | unused-file | unused-local | clone | long-method | long-file | junk-drawer | cycle | orphan",
  "lang": "registry language key",
  "detector": "registry tool key",
  "file": "repo-relative path (a dir for junk-drawer)",
  "line": 1,
  "symbol": "name or null",
  "lines": 12,
  "related": [{ "file": "path", "line": 1 }],
  "confidence": "high | low",
  "message": "one line"
}
```

- `lines`: removable, duplicated, or excess lines; the rank key.
- `lang`: the registry language whose `extensions` match `file`. No match: finding dropped. Shared tools (jscpd, lizard) run once per repo and are filtered this way.
- Duplicates: `file` is the lexically first location, `related` the other.
- `junk-drawer`: `line` null, `lines` = summed LOC of its direct files, `related` = importers.
- `lua-refs`: `lines` = definition line through the line before the next top-level definition or EOF.
- `long-file`: `lines` = LOC minus the threshold.

### Detector status

`detectors` is keyed by tool key. Status per tool:

| Status     | Meaning                                                              |
| ---------- | -------------------------------------------------------------------- |
| `ok`       | ran, exit in `ok_exit`, output parsed                                |
| `fallback` | unresolved, but a later tool in its chain ran                        |
| `skipped`  | unresolved, and nothing later in its chain ran                       |
| `error`    | spawn failure, exit not in `ok_exit`, timeout, or unparseable output |

`coverage` is keyed `<lang>:<category>`: `checked` if every chain has an `ok` tool, `partial` if some do, else `not-checked`. `partial` and `not-checked` carry the hints of their `skipped`/`error` tools. Each chain covers a different slice (lizard: methods, filesize: files), so one ok chain isn't full coverage.

### Audit file

Path: `<git-common-dir>/slynk/deslop/audit-<YYYYMMDDTHHMMSSmmm>-<sha7>-<4 random hex>.json`.

```json
{
  "id": "20261201T143005123-abc1234-9f2e",
  "head": "full sha",
  "languages": ["ts", "lua"],
  "detectors": { "knip": { "status": "ok", "version": "6.49.0", "hint": null } },
  "coverage": { "py:dead": { "status": "not-checked", "hints": ["pipx install deadcode==2.7.0"] } },
  "findings": [],
  "dismissed": ["finding id"],
  "proposals": [{ "from": "src/utils/date.ts", "to": "src/date/format.ts", "reason": "one line" }],
  "path_located": ["lua/", "src/pkg/"]
}
```

- `findings` are stored ranked.
- `tldr` and `seed` count `findings` minus `dismissed`.
- Newest audit: lexically greatest `id`.

### Helper CLIs

Each prints one JSON object to stdout (except `seed`, which prints text). Exit 0 ok, 2 usage/config error. Detector failures are statuses, never exit codes.

| Command                                                                   | Output                                                                                                                                                                                                |
| ------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `deslop-tools.mjs detect [--repo P]`                                      | `{ languages, tools: [{ key, lang, category, status, path?, hint? }] }`                                                                                                                               |
| `deslop-tools.mjs provision --langs ts,lua [--dry-run]`                   | dry-run: `{ plan: [{ key, version, method, command }], skipped: [{ key, hint }] }`; real: `{ installed: [key], failed: [{ key, error }], skipped }`                                                   |
| `deslop-audit.mjs run [--repo P]`                                         | `{ path, detectors, coverage, counts }`; always writes the audit file                                                                                                                                 |
| `deslop-audit.mjs normalize --format F --input FILE [--config C]`         | `{ status: "ok" \| "error", findings, error? }`; `error` carries zero findings                                                                                                                        |
| `deslop-audit.mjs triage [--audit ID] [--dismiss id,id] [--propose FILE]` | `{ dismissed: n, accepted: [proposal], rejected: [{ proposal, reason }] }`                                                                                                                            |
| `deslop-audit.mjs validate-move --repo P --from A --to B`                 | `{ ok, reason? }`                                                                                                                                                                                     |
| `deslop-audit.mjs tldr [--audit ID]`                                      | `{ lines: [] }`                                                                                                                                                                                       |
| `deslop-audit.mjs seed [--audit ID] --groups dead,duplicate`              | seed text (format below)                                                                                                                                                                              |
| `deslop-audit.mjs --self-test`                                            | copies the fixture into a temp git repo and commits it (as `drift-check.mjs` `runSelfTest` does), runs `run`; exit 0 iff the findings match `expected.json` on (`detector`, `kind`, `file`, `symbol`) |

- `--audit` omitted: newest audit.
- `--config C`: a JSON file of `deslop:` keys; defaults when omitted.
- `provision` plans, per chain, the first unresolved tool whose method is available; builtins and resolved tools never. A chain with no available method lands in `skipped`.
- `triage`: every flag optional; `--propose FILE` is a JSON array of `{from, to, reason}`; accepted proposals append; rejected ones are reported and not stored.
- Exported from `deslop-tools.mjs`: `detect(repo)`, `resolve(key, repo)`, `planProvision(langs, repo)`, `removeToolsRoot(root)`.
- Exported from `deslop-audit.mjs`: `luaRefs(files)`, `findJunk(files, opts)`, `rank(findings)`, `fileOutliers(entries, opts)` (entries `{file, lang, loc}`), `renderTldr(audit)`, `renderSeed(audit, groups)`, `isPathLocated(repo, path)`.

### tl;dr

```
1. Dead code: 14 findings, ~410 lines removable
2. Duplicates: 6 clone pairs, ~180 lines
3. Size: 3 long files, 11 long methods
4. Structure: 2 junk drawers, 1 cycle, 4 orphans, 3 move proposals
Not checked: py dead code (pipx install deadcode==2.7.0)
```

- One numbered line per non-empty category, in category order; counts by `kind`, zero kinds omitted.
- One `Not checked:` line per `not-checked` coverage entry and one `Partly checked:` line per `partial` entry: `<lang> <label> (<hint>)`, labels `dead code`, `duplicates`, `size`, `structure`.
- No findings and nothing not-checked: `Clean: no slop found by <ok tool keys>.`

## Detection rules

- `lua-refs`: for each top-level `M.name = ...` assignment or `function M.name` definition in a module, zero occurrences of `name` in other tracked `.lua` files -> `dead`/`unused-export`.
- `junk`: flags junk drawers. Module path = file path without extension, trailing `/init` or `/index` or `/__init__` dropped. `related` = files whose text contains a `require`/`import`/`from` string ending in that module path (`/` or `.` separated; string match, no resolver).
- `filesize`: physical LOC per `git ls-files` path; p95 by nearest-rank per language over non-excluded files; flagged when LOC `> max(file_floor, p95)`.
- Long methods: lizard NLOC `> method_lines` (equal is not flagged).
- `exclude`: a finding is dropped if its `file` is in `git ls-files -- <exclude...>`.
- Ranking within a category: `lines` desc, `confidence` high first, `file` asc, `line` asc.

### Path-located

- Python src layout: `src/<pkg>/` when `src/<pkg>/__init__.py` exists AND `pyproject.toml` or `setup.cfg` exists at the root
- Neovim runtime dirs at the repo root: `lua/`, `plugin/`, `ftplugin/`, `after/`, `doc/`, `colors/`
- `app/`, `pages/`, `routes/` when a `next.config.*`, `remix.config.*`, or `svelte.config.*` exists at the repo root
- Root tool configs: `*.config.*`, `.*rc*`, `pyproject.toml`, `package.json`

`validate-move` rejects when `from` or `to` falls under any of these.

## Config (`deslop:` in `.slynk.yml`, scalars and inline lists only)

| Key              | Default | Meaning                                                      |
| ---------------- | ------- | ------------------------------------------------------------ |
| `method_lines`   | 24      | Long-method threshold (positive int)                         |
| `file_floor`     | 400     | Minimum LOC for a file outlier (positive int)                |
| `junk_min_files` | 6       | Direct child files before a drawer is flagged (positive int) |
| `pr_line_cap`    | 400     | Passed into the seed (positive int)                          |
| `exclude`        | `[]`    | Repo-relative pathspecs; absolute or `..` is an error        |

Unknown keys, non-integers, and bad pathspecs are config errors, reported the way `drift:` errors are (see `test/slynk-config.test.mjs`).

## Seed format (`deslop-audit.mjs seed`)

```
Spec this out -- plan the cleanup below. Findings come from slynk-deslop.

## Chosen groups
- <category>: <count> findings, ~<lines> lines (audit: <audit path>)

## Findings
- <file>:<line> <symbol> -- <message>        (top 20 per group by rank; rest in the audit file)

## Proposed moves
- <from> -> <to> -- <reason>                 (omit if none)

## Not checked
- <lang> <category>: <hint>                  (omit if none)

## Constraints (turn into test cases)
- One category per PR, <= <pr_line_cap> changed lines; stack dependent PRs.
- Moves and renames go through a tool (tsserver, rope/LibCST, LuaLS), never hand-edited imports.
- Merge a duplicate only if net lines drop.
- Characterization test first where no test references the target.
- Typecheck/build after every change; revert on red, never stack a fix on red.
- A fixer edits only its change's own files and never weakens a test.
- Never move from or into: <path_located>.
```

## Flow (SKILL.md)

0. `--self-test` when every fixture tool resolves; nonzero means the helper is broken: report and stop.
1. `detect`; if tools are unresolved, show `provision --dry-run`, provision on yes.
2. `run`; name every `not-checked` coverage entry.
3. Triage: dismiss false positives, draft structure proposals; persist with `triage`.
4. `tldr`; offer detail per group.
5. User picks groups; `seed`; continue into `slynk-spec` inline or print it.

## Test Cases (TDD order)

`test/slynk-config.test.mjs`:

1. accepts a valid `deslop:` section and applies defaults for missing keys
2. reports a config error for an unknown key, a non-integer `method_lines`, and an `exclude` of `../x`

`test/deslop-tools.test.mjs` (`SLYNK_TOOLS_DIR`, `SLYNK_DESLOP_REGISTRY`, `SLYNK_PLATFORM`, `PATH` pointed at temp values):

3. `detect` finds ts from `tsconfig.json`, py from `pyproject.toml`, lua from a tracked `.lua`
4. `detect` reports no language for a repo with only `README.md` and `package.json`
5. resolution prefers `node_modules/.bin/knip` over `<root>/npm/node_modules/.bin/knip` over `PATH`
6. an absent tool with nothing after it resolves `skipped` with a hint; `SLYNK_PLATFORM=sunos-x64` resolves a release tool `skipped` naming the platform
7. with deadcode absent and vulture present, deadcode is `fallback`, vulture runs, and `py:dead` is `checked`
8. `planProvision` plans only unresolved, non-builtin tools for the given langs at registry versions; creates no dir and spawns nothing (in-process `child_process` spy)
9. a release download whose SHA-256 mismatches extracts nothing under `<root>` and reports `error` (local HTTP server)
10. a matching zip download and a matching tar.gz download each extract and resolve to `<root>/<key>-<ver>/<bin_path>`
11. with no extractor on PATH, a zip release tool resolves `skipped` with hint `install unzip`
12. `removeToolsRoot` leaves a dir without `.slynk-tools` untouched and removes one with it

`test/deslop-audit.test.mjs`:

13. `normalize --format knip` on `test/fixtures/deslop/knip.json` deep-equals `knip.expected.json`
14. `normalize --format sarif` on captured jscpd SARIF deep-equals its expected file, one finding per clone pair, lexically first as `file`
15. `normalize --format lizard-csv` flags a 25-NLOC method and not a 24-NLOC one
16. `normalize` on malformed input returns `status: "error"` with zero findings
17. a tool exiting 1 with valid output is `ok`; exiting 3 is `error` (stub tool via registry)
18. findings on files matching no registry language `extensions` are dropped
19. `luaRefs` flags `M.unused` with its span as `lines` and not `M.used`
20. `findJunk` flags `utils/` at 6 direct files and not at 5
21. `fileOutliers` over 25 entries (nearest-rank p95 below the max) with `file_floor: 10` flags a file above p95 and not one at p95; with `file_floor: 1000` flags nothing
22. `rank` orders by `lines` desc, then high confidence first, then `file` asc
23. `validate-move` rejects from `lua/foo/init.lua`, into `app/` under a root `next.config.js`, and from `src/pkg/x.py` when `src/pkg/__init__.py` and `pyproject.toml` exist
24. `validate-move` accepts `src/utils/date.ts` -> `src/date/format.ts`, and `src/pkg/x.py` -> `src/other/x.py` when no `pyproject.toml` or `setup.cfg` exists
25. `renderTldr` counts by kind, emits one `Not checked:` line per not-checked coverage, and the clean line when empty
26. two `run`s on the same HEAD write distinct audit files; `tldr` without `--audit` reads the lexically greatest id
27. `triage` removes dismissed findings from tl;dr counts, appends valid proposals, and reports a path-located proposal as rejected
28. `renderSeed` includes only chosen groups, caps findings at 20 per group in rank order, and lists `path_located`

Integration (last; skipped in `npm test` unless every fixture tool resolves):

29. `--self-test`: `run` on `fixtures/self-test/` matches `fixtures/self-test/expected.json` exactly, compared on (`detector`, `kind`, `file`, `symbol`)

## Self-test fixture

- `fixtures/self-test/.slynk.yml` lowers thresholds (`method_lines: 5`, `file_floor: 20`, `junk_min_files: 2`) to keep the fixture small.
- Plants: per language, one unused export, one clone pair, one long method, one long file, one junk drawer; plus one depcruise cycle in ts.
- `expected.json` lists every finding `run` produces on the fixture, incidental ones included. The implementer generates it once, reviews it by hand, and commits it.

## Files to touch

- `skills/deslop/SKILL.md` -- frontmatter (name `deslop`; triggers "deslop this repo", "audit for AI slop", "find dead code and duplicates"; not for editing code or reviewing a diff), flow above, drift's structure, `{{SLYNK_DIR}}`, `{{SLYNK_VOICE}}`, todo-list convention
- `skills/deslop/registry.json` -- v1 contents above
- `skills/deslop/deslop-tools.mjs` -- detect, provision, resolve
- `skills/deslop/deslop-audit.mjs` -- run, normalizers, builtins, rank, triage, validate-move, tldr, seed, self-test
- `skills/deslop/fixtures/self-test/` -- planted slop, `.slynk.yml`, `expected.json`
- `test/fixtures/deslop/` -- captured tool outputs and their `*.expected.json`
- `skills/slynk-mjs-utils/spec-config.mjs` -- `deslop:` section validation
- `bin/slynk-toolkit.mjs` -- uninstall removes the tools root (guarded); confirm the new skill dir installs like the others
- `docs/slynk-config.md` -- `deslop:` section
- `CONTEXT.md` -- broaden **Seed**; add **Slop**, **Registry**
- `README.md` -- add the skill to the skill list

## How to verify

- `npm test`, `npm run lint`, `npm run format:check` pass
- `npm run install:local`, then a run on a real TS repo shows a tl;dr and emits a seed `slynk-spec` accepts

## Follow-ups (separate specs)

- `slynk-spec` exit ramp that fans implementation out across worktrees.
- `js` registry entry.

## Implementation deltas (2026-12-01)

Found while building against the real tools. Each is pinned by a test or fixture.

| Change                                                                                                                                              | Why                                                                                                              |
| --------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------- |
| Release zips get `chmod 0755` on `bin_path` (non-win32)                                                                                             | selene 0.33.0 zips store `-rw-r--r--`; the unreviewed unzip fix left the binary non-executable                   |
| selene assets: `linux-x64`, `darwin-arm64`, `win32-x64` only                                                                                        | upstream ships no linux-arm64 build; `macos.zip` is arm64-only                                                   |
| jscpd output is `jscpd-report.sarif`                                                                                                                | jscpd 5.4.3's actual SARIF filename                                                                              |
| luals args use `--checklevel=Hint --check_format=json --check_out_path`                                                                             | `unused-local` is Hint severity; at Warning luals reports nothing                                                |
| vulture `ok_exit: [0, 3]`                                                                                                                           | vulture exits 3 when it finds dead code                                                                          |
| depcruise installs with `typescript@5.9.3` (`install.with`)                                                                                         | without a TS compiler depcruise cruises 0 `.ts` modules; TS 7.0.x is outside its peer range                      |
| depcruise and lizard args skip `node_modules` (and lizard `.venv`)                                                                                  | keep real-repo runs off vendored trees                                                                           |
| `run` drops findings on untracked files (junk drawers exempt)                                                                                       | tools scan the work tree; `node_modules`/venvs aren't the repo                                                   |
| Junk `related`: relative specifiers resolve against the importer dir; a module matches when its path equals the specifier or ends in `/<specifier>` | the literal "string ends in module path" rule never matches `./utils/x` or Lua `require("foo.bar")` under `lua/` |
| Findings dedupe by `id` across detectors (first chain wins)                                                                                         | ruff/deadcode and selene/luals report the same unused locals                                                     |
| `detect` statuses: `resolved` / `fallback` / `skipped`; a chain stops at its first resolved tool                                                    | `ok`/`error` describe a run; nothing runs in `detect`                                                            |
| A resolved tool after its chain's runner is omitted from `detectors`                                                                                | it neither ran nor was needed                                                                                    |
| `--self-test` prints `Self-test SKIPPED` (exit 0) when a fixture detector is unresolved; SKILL re-runs it after provisioning                        | Step 0 precedes provisioning on a first run                                                                      |
| Audit stores the normalized `config`                                                                                                                | the seed needs `pr_line_cap`                                                                                     |
| Self-test fixture pads each language to 20 files                                                                                                    | nearest-rank p95 equals the max below 20 files, so no long file can fire                                         |
| `cycle` lines 0; `orphan` and knip `unused-file` lines = file LOC                                                                                   | ranking needs a number; a cycle removes no lines                                                                 |
