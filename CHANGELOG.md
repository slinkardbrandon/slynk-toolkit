# Changelog

All notable changes to this project are documented here. Versions follow
[semver](https://semver.org/); tagged releases (`vX.Y.Z`) mark each cut.

## [Unreleased]

### Added

- **deslop** skill (`slynk-deslop`): audits a repo for AI slop (dead code, duplicates,
  outlier-size files and methods, junk-drawer folders) across TS, Python, and Lua. Pinned
  detectors from `registry.json` provision lazily into a toolkit tools dir; findings normalize
  into one ranked audit file; the tl;dr and a `slynk-spec` seed come from the helper. Never
  edits code. `--uninstall` removes the tools dir (guarded by an owner mark).
- **drift** skill (`slynk-drift`): doc-drift detection driven by a `drift:` manifest in
  `.slynk.yml`. `drift-check.mjs` sweeps the full repo for fact drift (dead paths, removed
  package scripts, broken links/anchors, docs older than their sources) with a planted-stale
  self-test as a positive control; `drift-run.mjs` owns the watermark, finding-ID dedupe, the
  rolling tracking-issue comment, and the optional notify POST. Report-only.
- **`.slynk.yml`**: one toolkit config file with per-skill sections. `readSpecConfig` reads
  its `spec:` section; a legacy `.spec.yml` still works.

- **Voice snippet** (`lib/voice.md`): shared Chat + Artifact voice rules, expanded by the
  installer into every skill's `## Voice` section via `{{SLYNK_VOICE}}`.

### Fixed

- `create-pr`: the secrets scan no longer reports clean when it never ran. Piping a diff
  into `gitleaks detect --pipe` exits 127 with empty stdout when gitleaks isn't installed,
  which is indistinguishable from a clean scan, so Step 4 passed silently on any machine
  without it. New `scan-secrets.mjs` separates clean (exit 0) from could-not-scan (exit 2),
  and the pattern fallback always reports `coverage: "partial"`.
- `create-pr`: the secret scan no longer silently skips when invoked through a symlink.
  Its "was I run directly?" guard compared `argv[1]` lexically against the module's
  realpath, so any symlinked path component made them differ and the script exited 0
  having printed nothing. Both sides are realpath'd now, and the CLI has tests (one
  through a symlink) where before every test imported the module and never ran it.

- `create-pr`: the gitleaks scan no longer blocks every clean branch on Linux. It wrote
  its report to `/dev/stdout`, which is a socket under `spawnSync`, so gitleaks failed to
  open it and exited 1, which the helper read as "found something". The report now goes
  to a temp file, and gitleaks is run with `--exit-code 99` so a real finding can't be
  confused with gitleaks crashing.

### Changed

- **spec** buildability gate (Phase 5b) hands off to **one** fresh reviewer instead of fanning
  out ~3 flavored ones. One agent that has never seen the conversation is as uncontaminated as
  three, and the gate's job is buildability, not lens diversity. The spawn prompt now carries the
  spec path, the requirement text, the behavior list and test paths inline, and tells the reviewer
  not to fetch tickets or explore the repo, since each of its tool calls re-reads its whole
  context. Adds three explicit questions in priority order: cold-build, test-intent, TDD-order.
  `slynk-spec-review` is unchanged and still takes an optional lens flavor for standalone use.

- **spec** buildability gate fixes spec gaps and re-reviews without asking. It stops only for
  findings that need a user decision, a blocker that survives a fix, or a third BLOCKED review.
  Standalone `slynk-spec-review` still asks before editing.

- `create-pr`: tighter PR descriptions. Notable Changes is opt-in (max 3 one-line
  bullets, omitted when nothing a reviewer could get burned by qualifies), the body
  budget is ~15 lines and binds sections a template or calling skill adds, notes
  sections drop FYIs, and test/coverage framing is banned everywhere including a Test
  plan section a template asks for.
- `slynk-spec`: slimmer Phase 3 plan format (one-line items, ~40-line target) and terser
  buildability-gate reports (blockers first, one summary on PASS).
- `slynk-spec-review`: the tone rubric is now the Voice section's Artifacts block; voice findings
  are nits, contradictory duplication blocks.

## [1.1.0] -- 2026-05-30

npx-based distribution. Single install path; marketplace and the dual-path
helper machinery removed.

### Added

- **`npx slynk-toolkit`** installer: copies skills into every detected agent
  (Claude, Copilot, Codex, OpenCode), templating each skill's helper paths to
  absolute. `--link` for dev installs from a clone, `--uninstall` to remove,
  `--help` for flags. Bin entry only -- no postinstall hook.
- **`lib/installer.mjs`** importable core (`renderSkill`, `resolveRuntimes`,
  `install`, `uninstall`) with injectable `home`/`env`/`runtimes`, plus vitest
  specs (`test/installer.test.mjs`) that drive it against a scratch HOME.
- `.github/workflows/release.yml` -- `npm publish` on `v*` tags; `npm test`
  added to CI and as a `prepublishOnly` gate.

### Changed

- Skills moved from `plugins/slynk/skills/` to top-level `skills/`.
- SKILL.md helper calls use the `{{SLYNK_DIR}}` token (expanded to the skill's
  absolute install dir at install time) instead of the
  `${CLAUDE_PLUGIN_ROOT}` / PATH-shim dual path.
- Skills install as `slynk-<name>/` with frontmatter `name:` rewritten to match
  the dir -- uniform `slynk-<name>` invocation, and Copilot's name-equals-dirname
  contract is satisfied.
- Codex now targets `~/.agents/skills` (was `~/.codex/skills`, which Codex
  ignores); flagged experimental until helper exec under its sandbox is verified.
- `npm run install:local` is now `node bin/slynk-toolkit.mjs --link`.

### Removed

- Claude marketplace (`.claude-plugin/marketplace.json`,
  `plugins/slynk/.claude-plugin/plugin.json`), the three `slynk-*` bin shims,
  `scripts/install-local.mjs`, and all `${CLAUDE_PLUGIN_ROOT}` / `~/.local/bin`
  PATH logic.
- `handoff`'s Claude-only `argument-hint` frontmatter.

## [1.0.1] -- 2026-05-29

Robustness, portability, and discoverability pass. No new skills.

### Fixed

- **handoff:** `handoff-context.mjs` now enumerates plugin-installed skills
  (via `~/.claude/plugins/installed_plugins.json`), not just the standalone
  `~/.claude|.copilot|.agents/skills` dirs -- so "Suggested Skills" is no longer
  empty for the plugin install path.
- **spec:** `write-spec-artifact.mjs` no longer crashes (and lose the piped-in
  spec content) when git `user.name`/`user.email` are unset; it degrades to
  `unknown`.
- **spec:** `spec-context.mjs` default-branch detection is local-first
  (`git symbolic-ref refs/remotes/origin/HEAD`) and falls back to `main`, not
  `master`.
- **spec:** the config (`.spec.yml`) parser strips inline `# comments` and
  surrounding quotes from values.
- **create-pr:** secrets-scan grep uses POSIX `[[:space:]]` instead of `\s`
  (the PCRE form silently matched a literal `s` on BSD/macOS grep, missing
  secrets).
- **create-pr:** Wave-2 parallel checks capture each check's real exit code and
  no longer rely on bash-only arrays (works under `sh`/dash).
- **create-pr:** default-branch detection is local-first instead of the
  network- and locale-dependent `git remote show origin | sed`.
- **create-pr:** `require('./package.json')` for the beachball change file now
  resolves against `$REPO_ROOT`.
- **create-pr:** non-interactive commit-squash guidance replaces blind
  `git rebase -i` (which an agent runtime can't drive).
- **docs:** `docs/copilot-setup.md` now includes `create-pr` in the symlink and
  Windows-copy instructions.

### Changed

- All skill scratch files are namespaced under `/tmp/slynk/<skill>/` with a
  per-run `mktemp -d` subdir, and cleaned up with a scoped `rm` (no more greedy
  `rm -f /tmp/pr_check_*`). handoff output moved to `<os-tmp>/slynk/handoff/`.
- **spec:** writes its artifact via a scratch file + `--content <file>` instead
  of `echo '<content>' | …` (which broke on apostrophes/newlines).
- **create-pr:** GitLab MR creation documents `--description-file` as the
  preferred form.
- **Descriptions:** `spec` and `handoff` now have disjoint triggers and mutual
  "not for X -- use the other" pointers so the right one fires; `handoff` leads
  with the `/compact` contrast. Added `argument-hint` to `spec` and `create-pr`
  and shortened `handoff`'s to a noun phrase.
- **docs:** README/plugin README state **Node ≥18** and accurately describe
  Copilot path resolution (the agent substitutes the skill dir; nothing
  "computes its own directory").
- **handoff:** clipboard one-liners mention `xsel`/`wl-copy` (Wayland)
  alternatives to `xclip`.

## [1.0.0] -- 2026-05-29

Initial release: the `slynk` plugin bundling three dual-target agent skills
(Claude Code + GitHub Copilot CLI):

- **spec** -- stress-test a plan before building.
- **handoff** -- capture a session into a standalone doc for a fresh agent.
- **create-pr** -- self-review a branch, run the repo's real CI checks, and open
  a PR (GitHub) or MR (GitLab).

[1.1.0]: https://github.com/slinkardbrandon/slynk-toolkit/compare/v1.0.1...v1.1.0
[1.0.1]: https://github.com/slinkardbrandon/slynk-toolkit/compare/v1.0.0...v1.0.1
[1.0.0]: https://github.com/slinkardbrandon/slynk-toolkit/releases/tag/v1.0.0
