import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { execFileSync, spawnSync } from "node:child_process";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import {
  normalize,
  luaRefs as luaReferences,
  findJunk,
  fileOutliers,
  rank,
  renderTldr,
  renderSeed,
  isPathLocated,
  validateMove,
  runAudit,
  loadAudit,
  triage,
  runSelfTest,
} from "../skills/deslop/deslop-audit.mjs";
import { resolve } from "../skills/deslop/deslop-tools.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const FIXTURES = join(HERE, "fixtures", "deslop");
const AUDIT = join(HERE, "..", "skills", "deslop", "deslop-audit.mjs");
const SELF_TEST_FIXTURE = join(HERE, "..", "skills", "deslop", "fixtures", "self-test");
const DEFAULTS = {
  method_lines: 24,
  file_floor: 400,
  junk_min_files: 6,
  pr_line_cap: 400,
  exclude: [],
};
const GIT = execFileSync("sh", ["-c", "command -v git"], { encoding: "utf8" }).trim();

const fixture = (name) => readFileSync(join(FIXTURES, name), "utf8");
const expected = (name) => JSON.parse(fixture(name));
const run = (format, text, config = DEFAULTS) => normalize(format, text, { repo: "/repo", config });

const scratch = [];
const temporary = (prefix) => {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  scratch.push(dir);
  return dir;
};

const savedEnv = { ...process.env };
let pathDir;
beforeEach(() => {
  pathDir = temporary("deslop-audit-path-");
  symlinkSync(GIT, join(pathDir, "git"));
  process.env.SLYNK_TOOLS_DIR = join(temporary("deslop-audit-root-"), "tools");
  process.env.PATH = pathDir;
  delete process.env.SLYNK_DESLOP_REGISTRY;
  delete process.env.SLYNK_PLATFORM;
});
afterEach(() => {
  process.env = { ...savedEnv };
  while (scratch.length > 0) rmSync(scratch.pop(), { recursive: true, force: true });
});

const git = (dir, ...args) =>
  execFileSync(GIT, ["-c", "user.name=t", "-c", "user.email=t@t", ...args], {
    cwd: dir,
    encoding: "utf8",
  });

function makeRepo(files) {
  const dir = temporary("deslop-audit-repo-");
  git(dir, "init", "-q");
  for (const [name, body] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, name)), { recursive: true });
    writeFileSync(join(dir, name), body);
  }
  git(dir, "add", "-A");
  git(dir, "commit", "-qm", "init");
  return dir;
}

function stub(name, body) {
  const file = join(pathDir, name);
  writeFileSync(file, `#!/bin/sh\n${body}`);
  chmodSync(file, 0o755);
}

const item = (fields) => ({
  id: fields.id ?? `${fields.file}:${fields.line}`,
  category: "dead",
  kind: "unused-export",
  lang: "ts",
  detector: "knip",
  line: 1,
  symbol: null,
  lines: 1,
  related: [],
  confidence: "high",
  message: "m",
  ...fields,
});

const row = (nloc, name) =>
  `${nloc},1,100,0,${nloc},"${name}@1-${nloc}@src/a.ts","src/a.ts","${name}","${name}( )",1,${nloc}`;

function stubRegistry() {
  const file = join(temporary("deslop-audit-reg-"), "registry.json");
  writeFileSync(
    file,
    JSON.stringify({
      languages: {
        ts: {
          markers: ["tsconfig.json"],
          extensions: [".ts"],
          categories: { dead: [["stub"]] },
        },
      },
      tools: {
        stub: {
          version: "1.0.0",
          install: { method: "npm", package: "stub" },
          bin: "stubtool",
          args: [],
          output: "stdout",
          ok_exit: [0, 1],
          timeout_s: 30,
          format: "knip",
          confidence: "high",
        },
      },
    }),
  );
  process.env.SLYNK_DESLOP_REGISTRY = file;
}

const drawer = (count) =>
  Array.from({ length: count }, (_, index) => ({
    file: `src/utils/f${index}.ts`,
    lang: "ts",
    text: "export const a = 1;\n",
  }));

const makeAudit = (overrides = {}) => ({
  id: "x",
  detectors: { knip: { status: "ok" }, junk: { status: "ok" } },
  coverage: {},
  findings: [],
  dismissed: [],
  proposals: [],
  path_located: [],
  ...overrides,
});

describe("normalizers", () => {
  it("knip deep-equals knip.expected.json", () => {
    expect(run("knip", fixture("knip.json"))).toEqual({
      status: "ok",
      findings: expected("knip.expected.json"),
    });
  });

  it("sarif: one finding per clone pair, lexically first location as file", () => {
    const result = run("sarif", fixture("jscpd.sarif"));
    expect(result.findings).toEqual(expected("jscpd.expected.json"));
    expect(result.findings).toHaveLength(3);

    // Swap each pair's sides: the lexically first file still wins.
    const sarif = JSON.parse(fixture("jscpd.sarif"));
    for (const entry of sarif.runs[0].results) {
      [entry.locations[0], entry.relatedLocations[0]] = [
        entry.relatedLocations[0],
        entry.locations[0],
      ];
    }
    const swapped = run("sarif", JSON.stringify(sarif)).findings;
    expect(swapped.map((f) => [f.file, f.related[0].file])).toEqual(
      result.findings.map((f) => [f.file, f.related[0].file]),
    );
  });

  const pinned = {
    "depcruise-json": "depcruise",
    "lizard-csv": "lizard",
    "deadcode-text": "deadcode",
    "vulture-text": "vulture",
    "ruff-json": "ruff",
    "selene-json2": "selene",
    "luals-check": "luals",
  };
  const inputs = {
    depcruise: "depcruise.json",
    lizard: "lizard.csv",
    deadcode: "deadcode.txt",
    vulture: "vulture.txt",
    ruff: "ruff.json",
    selene: "selene.jsonl",
    luals: "luals.json",
  };
  for (const [format, name] of Object.entries(pinned)) {
    it(`${format} deep-equals ${name}.expected.json`, () => {
      expect(run(format, fixture(inputs[name]))).toEqual({
        status: "ok",
        findings: expected(`${name}.expected.json`),
      });
    });
  }

  it("lizard-csv flags a 25-NLOC method and not a 24-NLOC one", () => {
    const { findings } = run("lizard-csv", `${row(25, "long")}\n${row(24, "fits")}\n`);
    expect(findings.map((f) => [f.symbol, f.lines])).toEqual([["long", 1]]);
  });

  it("returns status error with zero findings on malformed input", () => {
    for (const format of ["knip", "sarif", "lizard-csv", "ruff-json", "vulture-text"]) {
      const result = run(format, "{not json, not csv");
      expect(result).toMatchObject({ status: "error", findings: [] });
      expect(result.error).toBeTruthy();
    }
  });

  it("drops findings on files matching no registry language extension", () => {
    const sarif = JSON.parse(fixture("jscpd.sarif"));
    for (const entry of sarif.runs[0].results) {
      for (const location of [entry.locations[0], entry.relatedLocations[0]]) {
        const artifact = location.physicalLocation.artifactLocation;
        if (artifact.uri.startsWith("src/")) artifact.uri = artifact.uri.replace(".ts", ".js");
      }
    }
    const files = run("sarif", JSON.stringify(sarif)).findings.map((f) => f.file);
    expect(files).toEqual(["luamod/clone_one.lua", "pyapp/clone_one.py"]);
  });
});

describe("detector exit codes", () => {
  it("a tool exiting 1 with valid output is ok; exiting 3 is error", () => {
    stubRegistry();
    process.env.PATH = [pathDir, "/usr/bin", "/bin"].join(":");
    const repo = makeRepo({
      "tsconfig.json": "{}",
      "src/utils/strings.ts": "export const x = 1;\n",
    });
    const output = fixture("knip.json").replaceAll("'", "");
    stub("stubtool", `cat <<'EOF'\n${output}EOF\nexit "$STUB_EXIT"\n`);

    process.env.STUB_EXIT = "1";
    const ok = runAudit(repo);
    expect(ok.detectors.stub).toMatchObject({ status: "ok" });
    expect(ok.coverage["ts:dead"]).toEqual({ status: "checked", hints: [] });
    expect(ok.counts.dead).toBe(1);

    process.env.STUB_EXIT = "3";
    const bad = runAudit(repo);
    expect(bad.detectors.stub).toMatchObject({ status: "error", hint: "stub exited 3" });
    expect(bad.coverage["ts:dead"]).toEqual({
      status: "not-checked",
      hints: ["stub exited 3"],
    });
    expect(bad.counts.dead).toBe(0);
  });
});

describe("builtins", () => {
  it("luaRefs flags M.unused with its span as lines and not M.used", () => {
    const files = [
      {
        file: "lua/mod.lua",
        text: [
          "local M = {}",
          "",
          "function M.used()",
          "  return 1",
          "end",
          "",
          "function M.unused()",
          "  local a = 1",
          "  return a",
          "end",
          "",
          "M.also_used = 2",
          "",
          "return M",
          "",
        ].join("\n"),
      },
      { file: "lua/caller.lua", text: 'local m = require("mod")\nm.used()\nprint(m.also_used)\n' },
    ];
    const found = luaReferences(files);
    expect(found).toHaveLength(1);
    expect(found[0]).toMatchObject({
      kind: "unused-export",
      file: "lua/mod.lua",
      line: 7,
      symbol: "M.unused",
      lines: 5,
    });
  });

  it("findJunk flags utils/ at 6 direct files and not at 5", () => {
    const importer = { file: "src/main.ts", lang: "ts", text: 'import { a } from "./utils/f0";\n' };
    const flagged = findJunk([...drawer(6), importer], { junk_min_files: 6 });
    expect(flagged).toHaveLength(1);
    expect(flagged[0]).toMatchObject({
      kind: "junk-drawer",
      file: "src/utils",
      line: null,
      lines: 6,
      related: [{ file: "src/main.ts", line: 1 }],
    });
    expect(findJunk(drawer(5), { junk_min_files: 6 })).toEqual([]);
  });

  it("fileOutliers flags above nearest-rank p95 and not at it; a high floor flags nothing", () => {
    // 25 entries: loc 1..24 plus one 100. Nearest-rank p95 = 24th value = 24.
    const entries = Array.from({ length: 24 }, (_, index) => ({
      file: `f${index + 1}.ts`,
      lang: "ts",
      loc: index + 1,
    }));
    entries.push({ file: "big.ts", lang: "ts", loc: 100 });
    const flagged = fileOutliers(entries, { file_floor: 10 });
    expect(flagged.map((f) => [f.file, f.lines])).toEqual([["big.ts", 76]]);
    expect(flagged.some((f) => f.file === "f24.ts")).toBe(false);
    expect(fileOutliers(entries, { file_floor: 1000 })).toEqual([]);
  });

  it("rank orders by lines desc, then high confidence first, then file asc", () => {
    const ranked = rank([
      item({ file: "b.ts", lines: 5, confidence: "low" }),
      item({ file: "z.ts", lines: 5, confidence: "high" }),
      item({ file: "a.ts", lines: 5, confidence: "low" }),
      item({ file: "c.ts", lines: 9 }),
    ]);
    expect(ranked.map((f) => f.file)).toEqual(["c.ts", "z.ts", "a.ts", "b.ts"]);
  });
});

describe("validate-move", () => {
  it("rejects path-located moves", () => {
    const nvim = makeRepo({ "lua/foo/init.lua": "return {}\n" });
    expect(validateMove(nvim, "lua/foo/init.lua", "src/foo.lua")).toMatchObject({ ok: false });

    const next = makeRepo({ "next.config.js": "module.exports = {}\n", "src/a.ts": "" });
    expect(validateMove(next, "src/a.ts", "app/a.ts")).toMatchObject({ ok: false });

    const python = makeRepo({
      "pyproject.toml": "",
      "src/pkg/__init__.py": "",
      "src/pkg/x.py": "",
    });
    expect(validateMove(python, "src/pkg/x.py", "src/other/x.py")).toMatchObject({ ok: false });
  });

  it("accepts ordinary moves, and src/pkg/ without a python project file", () => {
    const repo = makeRepo({ "src/utils/date.ts": "", "src/pkg/__init__.py": "" });
    expect(validateMove(repo, "src/utils/date.ts", "src/date/format.ts")).toEqual({ ok: true });
    expect(validateMove(repo, "src/pkg/x.py", "src/other/x.py")).toEqual({ ok: true });
    expect(isPathLocated(repo, "app/a.ts")).toBeNull();
  });

  it("CLI prints { ok, reason }", () => {
    const repo = makeRepo({ "lua/a.lua": "" });
    const out = spawnSync(
      process.execPath,
      [AUDIT, "validate-move", "--repo", repo, "--from", "lua/a.lua", "--to", "x/a.lua"],
      { encoding: "utf8" },
    );
    expect(out.status).toBe(0);
    expect(JSON.parse(out.stdout)).toMatchObject({ ok: false, reason: expect.any(String) });
  });
});

describe("tl;dr", () => {
  it("counts by kind, one Not checked line per not-checked coverage, clean line when empty", () => {
    const lines = renderTldr(
      makeAudit({
        findings: [
          item({ id: "a", lines: 10 }),
          item({ id: "b", lines: 5, kind: "unused-local" }),
          item({ id: "c", category: "size", kind: "long-method", lines: 3 }),
          item({ id: "d", category: "structure", kind: "cycle", lines: 0 }),
          item({ id: "e", category: "structure", kind: "orphan", lines: 0 }),
          item({ id: "f", category: "structure", kind: "orphan", lines: 0 }),
        ],
        proposals: [{ from: "a", to: "b", reason: "r" }],
        coverage: {
          "py:dead": { status: "not-checked", hints: ["pipx install deadcode==2.7.0"] },
          "lua:size": { status: "not-checked", hints: ["no lizard"] },
          "ts:dead": { status: "checked", hints: [] },
          "ts:size": { status: "partial", hints: ["no lizard"] },
        },
      }),
    );
    expect(lines).toEqual([
      "1. Dead code: 2 findings, ~15 lines removable",
      "2. Size: 1 long method",
      "3. Structure: 1 cycle, 2 orphans, 1 move proposal",
      "Not checked: py dead code (pipx install deadcode==2.7.0)",
      "Not checked: lua size (no lizard)",
      "Partly checked: ts size (no lizard)",
    ]);
    expect(renderTldr(makeAudit())).toEqual(["Clean: no slop found by knip, junk."]);
  });
});

describe("audit files", () => {
  it("two runs on the same HEAD write distinct files; tldr reads the greatest id", () => {
    const repo = makeRepo({ "a.lua": "local M = {}\nfunction M.gone() end\nreturn M\n" });
    const first = runAudit(repo);
    const second = runAudit(repo);
    expect(first.path).not.toBe(second.path);
    const ids = readdirSync(dirname(first.path)).map((name) => name.slice(6, -5));
    expect(ids).toHaveLength(2);
    expect(loadAudit(repo).id).toBe(ids.toSorted().at(-1));

    const out = spawnSync(process.execPath, [AUDIT, "tldr", "--repo", repo], {
      encoding: "utf8",
      env: process.env,
    });
    expect(out.status).toBe(0);
    expect(JSON.parse(out.stdout).lines[0]).toBe("1. Dead code: 1 finding, ~2 lines removable");
  });

  it("triage removes dismissed findings from counts, appends valid proposals, rejects path-located", () => {
    const repo = makeRepo({
      "lua/a.lua": "local M = {}\nfunction M.gone() end\nfunction M.lost() end\nreturn M\n",
    });
    runAudit(repo);
    const audit = loadAudit(repo);
    const target = audit.findings[0].id;
    const result = triage(repo, audit, {
      dismiss: [target, "not-an-id"],
      proposals: [
        { from: "src/utils/date.ts", to: "src/date/format.ts", reason: "one home" },
        { from: "lua/a.lua", to: "src/a.lua", reason: "tidy" },
      ],
    });
    expect(result.dismissed).toBe(1);
    expect(result.accepted).toEqual([
      { from: "src/utils/date.ts", to: "src/date/format.ts", reason: "one home" },
    ]);
    expect(result.rejected).toHaveLength(1);
    expect(result.rejected[0].proposal.from).toBe("lua/a.lua");
    expect(audit.proposals).toHaveLength(1);
    expect(renderTldr(audit)[0]).toMatch(/^1\. Dead code: 1 finding,/);
  });
});

describe("seed", () => {
  it("includes only chosen groups, caps at 20 per group in rank order, lists path_located", () => {
    const dead = Array.from({ length: 25 }, (_, index) =>
      item({ id: `d${index}`, file: `src/f${String(index).padStart(2, "0")}.ts`, lines: index }),
    );
    const seed = renderSeed(
      {
        id: "x",
        coverage: {},
        detectors: {},
        findings: [...dead, item({ id: "s", category: "size", kind: "long-file", file: "big.ts" })],
        dismissed: [],
        proposals: [],
        path_located: ["lua/", "package.json"],
        config: { pr_line_cap: 250 },
      },
      ["dead"],
    );
    const findingLines = seed
      .split("\n")
      .filter((line) => line.startsWith("- src/") || line.startsWith("- big"));
    expect(findingLines).toHaveLength(20);
    expect(findingLines[0]).toMatch(/^- src\/f24\.ts:1 /);
    expect(findingLines[19]).toMatch(/^- src\/f05\.ts:1 /);
    expect(seed).not.toContain("big.ts");
    expect(seed).toContain("- dead: 25 findings, ~300 lines");
    expect(seed).toContain("- ...5 more dead findings in the audit file");
    expect(seed).toContain("<= 250 changed lines");
    expect(seed).toContain("- Never move from or into: lua/, package.json.");
  });
});

// Integration: needs every fixture detector resolved (provisioned tools dir).
const fixtureTools = [
  ...new Set(
    expected("../../../skills/deslop/fixtures/self-test/expected.json").map((f) => f.detector),
  ),
];
const integrationReady = (() => {
  const env = { ...process.env };
  process.env = { ...savedEnv };
  try {
    return fixtureTools.every((key) => resolve(key, SELF_TEST_FIXTURE).resolved);
  } finally {
    process.env = env;
  }
})();

describe.skipIf(!integrationReady)("self-test (integration)", () => {
  it("run on fixtures/self-test matches expected.json", () => {
    process.env = { ...savedEnv };
    const result = runSelfTest();
    expect(result.line).toMatch(/^Self-test OK/);
  }, 300_000);
});
