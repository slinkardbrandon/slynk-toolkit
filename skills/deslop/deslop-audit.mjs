#!/usr/bin/env node
/**
 * deslop helper: run the detectors, normalize their output into findings, and
 * render the tl;dr and the slynk-spec seed. Never edits the audited repo.
 *
 * Usage:
 *   node deslop-audit.mjs run [--repo P]
 *   node deslop-audit.mjs normalize --format F --input FILE [--config C] [--repo P]
 *   node deslop-audit.mjs triage [--audit ID] [--dismiss id,id] [--propose FILE]
 *   node deslop-audit.mjs validate-move --repo P --from A --to B
 *   node deslop-audit.mjs tldr [--audit ID]
 *   node deslop-audit.mjs seed [--audit ID] --groups dead,duplicate
 *   node deslop-audit.mjs --self-test
 *
 * Normalizer decisions (issue types kept, `lines` math), pinned by the
 * test/fixtures/deslop/*.expected.json fixtures:
 *   knip            files -> unused-file (lines = file LOC); exports, types,
 *                   enumMembers, namespaceMembers -> unused-export (lines 1:
 *                   knip reports no span). Dependency issues are skipped.
 *   sarif (jscpd)   one clone per result; lines = duplicated span; `file` is
 *                   the lexically first location, `related` the other.
 *   depcruise-json  circular deps -> one `cycle` per distinct module set
 *                   (lines 0); `orphan: true` modules -> orphan (lines = LOC).
 *   lizard-csv      NLOC > method_lines -> long-method; lines = NLOC - threshold.
 *   deadcode-text   DC01/DC07 (variable/import) -> unused-local, the rest ->
 *                   unused-export; lines 1. ANSI stripped; --dry diffs ignored.
 *   vulture-text    import/variable/attribute/argument/unreachable code ->
 *                   unused-local, the rest unused-export; lines = reported size or 1.
 *   ruff-json       F401/F841 -> unused-local; lines = reported span.
 *   selene-json2    unused_variable only -> unused-local; lines = span.
 *   luals-check     unused-* diagnostics -> unused-local; lines = span.
 * Findings on untracked files (node_modules, venvs) are dropped in `run`.
 * Exit codes: 0 ok, 2 usage/config error. Detector failures are statuses.
 * Dependency-free. Resolves its own paths.
 */

import { execFileSync, spawnSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { devNull, tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import {
  ConfigError,
  getRepoRoot,
  isGitWorkTree,
  normalizeDeslopConfig,
  readDeslopConfig,
} from "../slynk-mjs-utils/spec-config.mjs";
import {
  CATEGORIES,
  chainsFor,
  detectLanguages,
  loadRegistry,
  resolve,
  trackedFiles,
} from "./deslop-tools.mjs";

const SELF = fileURLToPath(import.meta.url);
const HERE = path.dirname(SELF);
const BUNDLED_FIXTURE = path.join(HERE, "fixtures", "self-test");
const LABELS = { dead: "dead code", duplicate: "duplicates", size: "size", structure: "structure" };
const SEED_CAP = 20;

// --- small utilities ----------------------------------------------------------

const toPosix = (file) => file.split(path.sep).join("/");
const countLines = (text) =>
  text === "" ? 0 : text.split("\n").length - (text.endsWith("\n") ? 1 : 0);

const stripAnsi = (text) => text.replaceAll(/\u001B\[[0-9;]*m/g, "");
const plural = (count, one, many = `${one}s`) => `${count} ${count === 1 ? one : many}`;

export function findingId({ category, kind, file, line, symbol }) {
  const key = [category, kind, file, line ?? "", symbol ?? ""].join("|");
  return createHash("sha1").update(key).digest("hex").slice(0, 12);
}

function langFor(file, registry) {
  const extension = path.extname(file);
  for (const [key, lang] of Object.entries(registry.languages)) {
    if (lang.extensions.includes(extension)) return key;
  }
  return null;
}

// Make a tool-reported path repo-relative (absolute, file:// URI, or relative).
function relativize(file, repo) {
  let value = file.startsWith("file://") ? fileURLToPath(file) : file;
  if (path.isAbsolute(value)) value = path.relative(repo, value);
  return toPosix(path.normalize(value)).replace(/^\.\//, "");
}

function makeLoc(repo) {
  return (file) => {
    try {
      return countLines(readFileSync(path.join(repo, file), "utf8"));
    } catch {
      return 0;
    }
  };
}

const finding = (fields) => ({
  category: fields.category,
  kind: fields.kind,
  file: fields.file,
  line: fields.line ?? null,
  symbol: fields.symbol ?? null,
  lines: fields.lines ?? 0,
  related: fields.related ?? [],
  message: fields.message,
});

// --- normalizers --------------------------------------------------------------

function normalizeKnip(text, { loc }) {
  const out = [];
  const exportKeys = ["exports", "types", "enumMembers", "namespaceMembers"];
  for (const issue of JSON.parse(text).issues) {
    for (const item of issue.files ?? []) {
      const file = item.name ?? issue.file;
      out.push(
        finding({
          category: "dead",
          kind: "unused-file",
          file,
          line: null,
          lines: loc(file),
          message: "file is never imported",
        }),
      );
    }
    for (const key of exportKeys) {
      for (const item of issue[key] ?? []) {
        out.push(
          finding({
            category: "dead",
            kind: "unused-export",
            file: issue.file,
            line: item.line ?? null,
            symbol: item.name,
            lines: 1,
            message: `unused ${key === "types" ? "type" : "export"} ${item.name}`,
          }),
        );
      }
    }
  }
  return out;
}

const sarifWhere = (location) => ({
  file: location.physicalLocation.artifactLocation.uri,
  start: location.physicalLocation.region.startLine,
  end: location.physicalLocation.region.endLine,
});

const SARIF_RULES = { "jscpd/duplicate-code": { category: "duplicate", kind: "clone" } };

function normalizeSarif(text) {
  const out = [];
  for (const run of JSON.parse(text).runs) {
    for (const result of run.results ?? []) {
      const mapped = SARIF_RULES[result.ruleId];
      if (!mapped) continue;
      const first = sarifWhere(result.locations[0]);
      const other = sarifWhere(result.relatedLocations?.[0] ?? result.locations[1]);
      const [primary, secondary] =
        `${first.file}\0${String(first.start).padStart(9, "0")}` <=
        `${other.file}\0${String(other.start).padStart(9, "0")}`
          ? [first, other]
          : [other, first];
      out.push(
        finding({
          ...mapped,
          file: primary.file,
          line: primary.start,
          lines: primary.end - primary.start + 1,
          related: [{ file: secondary.file, line: secondary.start }],
          message: `duplicated at ${secondary.file}:${secondary.start}`,
        }),
      );
    }
  }
  return out;
}

function normalizeDepcruise(text, { loc }) {
  const out = [];
  const seen = new Set();
  const modules = JSON.parse(text).modules.filter(
    (module) =>
      !module.coreModule && !module.couldNotResolve && !/node_modules/.test(module.source),
  );
  for (const module of modules) {
    if (module.orphan) {
      out.push(
        finding({
          category: "structure",
          kind: "orphan",
          file: module.source,
          lines: loc(module.source),
          message: "imports nothing and nothing imports it",
        }),
      );
    }
    for (const dependency of module.dependencies ?? []) {
      if (!dependency.circular) continue;
      const members = [
        ...new Set([module.source, ...(dependency.cycle ?? []).map((step) => step.name)]),
      ].toSorted();
      const key = members.join("\0");
      if (seen.has(key)) continue;
      seen.add(key);
      out.push(
        finding({
          category: "structure",
          kind: "cycle",
          file: members[0],
          related: members.slice(1).map((file) => ({ file, line: null })),
          message: `import cycle: ${members.join(" -> ")}`,
        }),
      );
    }
  }
  return out;
}

// Minimal RFC 4180 row split (lizard quotes fields with commas).
function csvRow(line) {
  const cells = [];
  let cell = "";
  let quoted = false;
  for (let index = 0; index < line.length; index++) {
    const char = line[index];
    if (quoted) {
      if (char === '"' && line[index + 1] === '"') {
        cell += '"';
        index++;
      } else if (char === '"') quoted = false;
      else cell += char;
    } else if (char === '"') quoted = true;
    else if (char === ",") {
      cells.push(cell);
      cell = "";
    } else cell += char;
  }
  cells.push(cell);
  return cells;
}

function normalizeLizard(text, { config }) {
  const out = [];
  for (const line of text.split(/\r?\n/)) {
    if (line.trim() === "") continue;
    const cells = csvRow(line);
    // NLOC,CCN,token,PARAM,length,location,file,function,long_name,start,end
    if (cells.length < 11 || !/^\d+$/.test(cells[0])) throw new Error(`bad lizard row: ${line}`);
    const nloc = Number(cells[0]);
    if (nloc <= config.method_lines) continue;
    out.push(
      finding({
        category: "size",
        kind: "long-method",
        file: cells[6],
        line: Number(cells[9]),
        symbol: cells[7],
        lines: nloc - config.method_lines,
        message: `${nloc} NLOC (limit ${config.method_lines})`,
      }),
    );
  }
  return out;
}

const DEADCODE_LOCAL = new Set(["DC01", "DC07"]);

function normalizeDeadcode(text) {
  const out = [];
  for (const line of stripAnsi(text).split(/\r?\n/)) {
    const match = line.match(/^(.+?):(\d+):\d+: (DC\d+) (.+)$/);
    if (!match) continue;
    const [, file, row, code, message] = match;
    out.push(
      finding({
        category: "dead",
        kind: DEADCODE_LOCAL.has(code) ? "unused-local" : "unused-export",
        file,
        line: Number(row),
        symbol: message.match(/`([^`]+)`/)?.[1] ?? null,
        lines: 1,
        message: `${code} ${message}`,
      }),
    );
  }
  return out;
}

const VULTURE_LOCAL = new Set(["import", "variable", "attribute", "argument"]);

function normalizeVulture(text) {
  const out = [];
  for (const line of text.split(/\r?\n/)) {
    if (line.trim() === "") continue;
    // `path:line: <message> (NN% confidence[, N lines])`, parsed in steps to keep regexes linear.
    const head = line.match(/^(.+?):(\d+): (.+) \((\d+)% confidence(.*)\)$/);
    if (!head) throw new Error(`bad vulture line: ${line}`);
    const [, file, row, body, , tail] = head;
    const size = tail.match(/^, (\d+) lines?$/)?.[1];
    const unused = body.match(/^unused (\w+) '([^']+)'$/);
    const unreachable = unused ? null : body;
    const [, type, name] = unused ?? [];
    const local = unreachable || VULTURE_LOCAL.has(type);
    out.push(
      finding({
        category: "dead",
        kind: local ? "unused-local" : "unused-export",
        file,
        line: Number(row),
        symbol: name ?? null,
        lines: size ? Number(size) : 1,
        message: unreachable ?? `unused ${type} ${name}`,
      }),
    );
  }
  return out;
}

function normalizeRuff(text) {
  return JSON.parse(text).map((item) =>
    finding({
      category: "dead",
      kind: "unused-local",
      file: item.filename,
      line: item.location.row,
      symbol: item.message.match(/`([^`]+)`/)?.[1] ?? null,
      lines: item.end_location.row - item.location.row + 1,
      message: `${item.code} ${item.message}`,
    }),
  );
}

function normalizeSelene(text) {
  const out = [];
  for (const line of text.split(/\r?\n/)) {
    if (line.trim() === "") continue;
    const item = JSON.parse(line);
    if (item.type !== "Diagnostic" || item.code !== "unused_variable") continue;
    const { filename, span } = item.primary_label;
    out.push(
      finding({
        category: "dead",
        kind: "unused-local",
        file: filename,
        line: span.start_line + 1,
        symbol: item.message.split(" ")[0],
        lines: span.end_line - span.start_line + 1,
        message: item.message,
      }),
    );
  }
  return out;
}

const LUALS_CODES = new Set(["unused-local", "unused-function", "unused-label", "unused-vararg"]);

function normalizeLuals(text) {
  const out = [];
  for (const [uri, diagnostics] of Object.entries(JSON.parse(text))) {
    for (const item of diagnostics) {
      if (!LUALS_CODES.has(item.code)) continue;
      out.push(
        finding({
          category: "dead",
          kind: "unused-local",
          file: uri,
          line: item.range.start.line + 1,
          symbol: item.message.match(/`([^`]+)`/)?.[1] ?? null,
          lines: item.range.end.line - item.range.start.line + 1,
          message: item.message,
        }),
      );
    }
  }
  return out;
}

// A clean LuaLS run writes `[]`; JSON.parse handles that (no entries).
const NORMALIZERS = {
  knip: normalizeKnip,
  sarif: normalizeSarif,
  "depcruise-json": normalizeDepcruise,
  "lizard-csv": normalizeLizard,
  "deadcode-text": normalizeDeadcode,
  "vulture-text": normalizeVulture,
  "ruff-json": normalizeRuff,
  "selene-json2": normalizeSelene,
  "luals-check": normalizeLuals,
};

/**
 * Turn raw findings into Findings: repo-relative paths, a registry language
 * (dropped when none matches), detector, confidence, and id.
 */
function finalize(raw, { registry, repo, detector }) {
  const tool = registry.tools[detector];
  const out = [];
  for (const item of raw) {
    const file = relativize(item.file, repo);
    const lang = item.lang ?? langFor(file, registry);
    if (!lang) continue;
    const related = item.related.map((entry) => ({ ...entry, file: relativize(entry.file, repo) }));
    const base = { ...item, file, related };
    out.push({
      id: findingId(base),
      category: base.category,
      kind: base.kind,
      lang,
      detector,
      file,
      line: base.line,
      symbol: base.symbol,
      lines: base.lines,
      related,
      confidence: item.confidence ?? tool?.confidence ?? "high",
      message: base.message,
    });
  }
  return out;
}

/** One tool output -> { status, findings, error? }. Errors carry zero findings. */
export function normalize(format, text, { registry = loadRegistry(), repo, config, detector }) {
  const normalizer = NORMALIZERS[format];
  if (!normalizer) return { status: "error", findings: [], error: `unknown format "${format}"` };
  const key =
    detector ?? Object.keys(registry.tools).find((name) => registry.tools[name].format === format);
  try {
    const raw = normalizer(text, { config, loc: makeLoc(repo) });
    return { status: "ok", findings: finalize(raw, { registry, repo, detector: key }) };
  } catch (error) {
    return { status: "error", findings: [], error: `unparseable ${format}: ${error.message}` };
  }
}

// --- builtins -----------------------------------------------------------------

const LUA_DEF = /^(?:function\s+M\.(\w+)\s*\(|M\.(\w+)\s*=)/;
const LUA_FUNCTION = /^(?:local\s)?\s*function\b/;
const isLuaTopLevel = (row) => LUA_DEF.test(row) || LUA_FUNCTION.test(row);
const escapeRegex = (text) => text.replaceAll(/[.*+?^${}()|[\]\\]/g, String.raw`\$&`);

/**
 * Top-level `M.name` definitions whose `name` appears in no other `.lua` file.
 * `files`: [{ file, text }]. lines = definition through the line before the
 * next top-level definition (or EOF).
 */
// eslint-disable-next-line unicorn/prevent-abbreviations -- spec'd export name
export function luaRefs(files) {
  const out = [];
  for (const { file, text } of files) {
    const rows = text.split("\n");
    if (rows.at(-1) === "") rows.pop();
    for (const [index, row] of rows.entries()) {
      const match = row.match(LUA_DEF);
      if (!match) continue;
      const name = match[1] ?? match[2];
      const word = new RegExp(String.raw`\b${escapeRegex(name)}\b`);
      if (files.some((other) => other.file !== file && word.test(other.text))) continue;
      let end = rows.length;
      for (let next = index + 1; next < rows.length; next++) {
        if (isLuaTopLevel(rows[next])) {
          end = next;
          break;
        }
      }
      out.push(
        finding({
          category: "dead",
          kind: "unused-export",
          file,
          line: index + 1,
          symbol: `M.${name}`,
          lines: end - index,
          message: `M.${name} is never referenced outside ${path.posix.basename(file)}`,
        }),
      );
    }
  }
  return out;
}

const JUNK_NAME = /^(?:utils|helpers|common|misc|shared)$/i;
const MODULE_SUFFIX = /\/(?:init|index|__init__)$/;
const SOURCE_EXTENSION = /\.(?:[cm]?[jt]sx?|lua|py)$/;
const IMPORT_PATTERNS = [
  /\brequire\s*\(?\s*["']([^"']+)["']/g,
  /\bimport\s*\(?\s*["']([^"']+)["']/g,
  /\bfrom\s+["']([^"']+)["']/g,
  /^\s*from\s+([\w.]+)\s+import\b/gm,
  /^\s*import\s+([\w.]+)/gm,
];

const modulePath = (file) => file.replace(/\.[^./]+$/, "").replace(MODULE_SUFFIX, "");

// Specifier -> slash path: relative specifiers resolve against the importer's
// dir; dotted names (`pkg.mod`) become `pkg/mod`. String work only, no resolver.
function specifierPath(specifier, importer) {
  let value = specifier;
  if (value.startsWith("./") || value.startsWith("../")) {
    value = path.posix.join(path.posix.dirname(importer), value);
  } else if (!value.includes("/")) {
    value = value.replaceAll(".", "/");
  }
  return value.replace(SOURCE_EXTENSION, "").replace(MODULE_SUFFIX, "");
}

function importsOf(text, importer) {
  const out = [];
  for (const pattern of IMPORT_PATTERNS) {
    for (const match of text.matchAll(pattern)) {
      const line = text.slice(0, match.index).split("\n").length;
      out.push({ target: specifierPath(match[1], importer), line });
    }
  }
  return out;
}

/**
 * Junk-drawer dirs: basename in utils|helpers|common|misc|shared with at least
 * `junk_min_files` direct child files of a detected-language extension.
 * `files`: [{ file, text, lang }] (already filtered to detected languages).
 * related = files with an import that names a module in the drawer; a
 * specifier matches when the module path equals it or ends in `/<specifier>`.
 */
export function findJunk(files, { junk_min_files: minFiles }) {
  const byDir = new Map();
  for (const entry of files) {
    const dir = path.posix.dirname(entry.file);
    if (dir === "." || !JUNK_NAME.test(path.posix.basename(dir))) continue;
    if (!byDir.has(dir)) byDir.set(dir, []);
    byDir.get(dir).push(entry);
  }
  const out = [];
  for (const [dir, members] of byDir) {
    if (members.length < minFiles) continue;
    const modules = new Set(members.map((member) => modulePath(member.file)));
    const related = [];
    for (const importer of files) {
      if (path.posix.dirname(importer.file) === dir) continue;
      const hit = importsOf(importer.text, importer.file).find(({ target }) =>
        [...modules].some((module) => module === target || module.endsWith(`/${target}`)),
      );
      if (hit) related.push({ file: importer.file, line: hit.line });
    }
    const langs = members.map((member) => member.lang);
    const lang = langs.toSorted(
      (a, b) => langs.filter((x) => x === b).length - langs.filter((x) => x === a).length,
    )[0];
    out.push({
      ...finding({
        category: "structure",
        kind: "junk-drawer",
        file: dir,
        line: null,
        lines: members.reduce((sum, member) => sum + countLines(member.text), 0),
        related: related.toSorted((a, b) => a.file.localeCompare(b.file)),
        message: `${plural(members.length, "file")} in a grab-bag dir, ${plural(related.length, "importer")}`,
      }),
      lang,
    });
  }
  return out;
}

/**
 * Long files: LOC > max(file_floor, nearest-rank p95 of the file's language).
 * `entries`: [{ file, lang, loc }] over non-excluded files. lines = excess.
 */
export function fileOutliers(entries, { file_floor: floor }) {
  const byLang = new Map();
  for (const entry of entries) {
    if (!byLang.has(entry.lang)) byLang.set(entry.lang, []);
    byLang.get(entry.lang).push(entry.loc);
  }
  const thresholds = new Map();
  for (const [lang, locs] of byLang) {
    const sorted = locs.toSorted((a, b) => a - b);
    const p95 = sorted[Math.ceil(0.95 * sorted.length) - 1];
    thresholds.set(lang, Math.max(floor, p95));
  }
  return entries
    .filter((entry) => entry.loc > thresholds.get(entry.lang))
    .map((entry) => ({
      ...finding({
        category: "size",
        kind: "long-file",
        file: entry.file,
        line: null,
        lines: entry.loc - thresholds.get(entry.lang),
        message: `${entry.loc} lines (threshold ${thresholds.get(entry.lang)})`,
      }),
      lang: entry.lang,
    }));
}

/** Category order, then lines desc, high confidence first, file asc, line asc. */
const categoryOrder = (item) => CATEGORIES.indexOf(item.category);

export function rank(findings) {
  const order = categoryOrder;
  return findings.toSorted(
    (a, b) =>
      order(a) - order(b) ||
      b.lines - a.lines ||
      (a.confidence === "high" ? 0 : 1) - (b.confidence === "high" ? 0 : 1) ||
      a.file.localeCompare(b.file) ||
      (a.line ?? Infinity) - (b.line ?? Infinity),
  );
}

// --- path-located -------------------------------------------------------------

const NVIM_DIRS = ["lua", "plugin", "ftplugin", "after", "doc", "colors"];
const ROUTE_DIRS = ["app", "pages", "routes"];
const FRAMEWORK_CONFIG = /^(?:next|remix|svelte)\.config\.[^/]+$/;
const ROOT_CONFIG = /^(?:[^/]*\.config\.[^/]*|\.[^/]*rc[^/]*|pyproject\.toml|package\.json)$/;

const rootEntries = (repo) => {
  try {
    return readdirSync(repo);
  } catch {
    return [];
  }
};
const hasPythonProject = (repo) =>
  existsSync(path.join(repo, "pyproject.toml")) || existsSync(path.join(repo, "setup.cfg"));

/** Why `target` is path-located (a string), or null when it may move. */
export function isPathLocated(repo, target) {
  const file = toPosix(path.posix.normalize(target.replaceAll("\\", "/"))).replace(/^\.\//, "");
  const [head, second] = file.split("/");
  const nested = file.includes("/");
  if (nested && NVIM_DIRS.includes(head)) return `${head}/ is a Neovim runtime dir`;
  if (nested && ROUTE_DIRS.includes(head)) {
    const config = rootEntries(repo).find((entry) => FRAMEWORK_CONFIG.test(entry));
    if (config) return `${head}/ is file-routed (${config})`;
  }
  if (
    head === "src" &&
    second &&
    file.split("/").length > 2 &&
    existsSync(path.join(repo, "src", second, "__init__.py")) &&
    hasPythonProject(repo)
  ) {
    return `src/${second}/ is a Python src-layout package`;
  }
  if (!nested && ROOT_CONFIG.test(file)) return `${file} is a root tool config`;
  return null;
}

/** The path-located locations that exist in this repo, for the audit and seed. */
export function pathLocatedList(repo) {
  const entries = rootEntries(repo);
  const isDir = (name) => {
    try {
      return statSync(path.join(repo, name)).isDirectory();
    } catch {
      return false;
    }
  };
  const out = NVIM_DIRS.filter((dir) => isDir(dir)).map((dir) => `${dir}/`);
  if (entries.some((entry) => FRAMEWORK_CONFIG.test(entry))) {
    out.push(...ROUTE_DIRS.filter((dir) => isDir(dir)).map((dir) => `${dir}/`));
  }
  if (isDir("src") && hasPythonProject(repo)) {
    for (const package_ of readdirSync(path.join(repo, "src"))) {
      if (existsSync(path.join(repo, "src", package_, "__init__.py"))) out.push(`src/${package_}/`);
    }
  }
  out.push(...entries.filter((entry) => ROOT_CONFIG.test(entry) && !isDir(entry)).toSorted());
  return out;
}

export function validateMove(repo, from, to) {
  for (const [label, target] of [
    ["from", from],
    ["to", to],
  ]) {
    if (!target || typeof target !== "string") return { ok: false, reason: `missing ${label}` };
    const reason = isPathLocated(repo, target);
    if (reason) return { ok: false, reason: `${label} ${target}: ${reason}` };
  }
  return { ok: true };
}

// --- run ----------------------------------------------------------------------

function git(repo, args) {
  return execFileSync("git", args, {
    cwd: repo,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "ignore"],
  }).trim();
}

export function auditDir(repo) {
  const common = git(repo, ["rev-parse", "--git-common-dir"]);
  return path.join(path.resolve(repo, common), "slynk", "deslop");
}

function auditId(head) {
  const stamp = new Date().toISOString().replaceAll(/[-:]/g, "").replace(".", "").replace("Z", "");
  return `${stamp}-${head.slice(0, 7)}-${randomBytes(2).toString("hex")}`;
}

function fillPlaceholders(value, { repo, temporary, config }) {
  return value
    .replaceAll("{repo}", repo)
    .replaceAll("{tmp}", temporary)
    .replaceAll(/\{config\.(\w+)\}/g, (_, key) => String(config[key]));
}

function spawnTool(command, args, options) {
  const shell = process.platform === "win32" && /\.(?:cmd|bat)$/i.test(command);
  const quote = (value) => (shell ? `"${value.replaceAll('"', '""')}"` : value);
  return spawnSync(
    shell ? quote(command) : command,
    args.map((value) => quote(value)),
    { ...options, shell },
  );
}

// Run one external tool; returns { status, findings, hint }.
function runExternal(key, tool, toolPath, context) {
  const { repo, registry, config } = context;
  const temporary = mkdtempSync(path.join(tmpdir(), `slynk-deslop-${key}-`));
  try {
    const fill = (value) => fillPlaceholders(value, { repo, temporary, config });
    const result = spawnTool(
      toolPath,
      (tool.args ?? []).map((value) => fill(value)),
      {
        cwd: repo,
        encoding: "utf8",
        timeout: (tool.timeout_s ?? 120) * 1000,
        maxBuffer: 512 * 1024 * 1024,
        stdio: ["ignore", "pipe", "pipe"],
      },
    );
    if (result.error?.code === "ETIMEDOUT" || result.signal) {
      return { status: "error", findings: [], hint: `${key} timed out after ${tool.timeout_s}s` };
    }
    if (result.error)
      return { status: "error", findings: [], hint: `${key}: ${result.error.message}` };
    if (!(tool.ok_exit ?? [0]).includes(result.status)) {
      const detail = (result.stderr || "").trim().split("\n").at(-1) ?? "";
      return {
        status: "error",
        findings: [],
        hint: `${key} exited ${result.status}${detail ? `: ${detail}` : ""}`,
      };
    }
    let text = result.stdout;
    if (tool.output !== "stdout") {
      const file = fill(tool.output.file);
      if (!existsSync(file))
        return { status: "error", findings: [], hint: `${key}: no output file` };
      text = readFileSync(file, "utf8");
    }
    const normalized = normalize(tool.format, text, { registry, repo, config, detector: key });
    return {
      status: normalized.status,
      findings: normalized.findings,
      hint: normalized.error ?? null,
    };
  } finally {
    rmSync(temporary, { recursive: true, force: true });
  }
}

function runBuiltin(key, context) {
  const { registry, sources } = context;
  let raw;
  switch (key) {
    case "lua-refs": {
      raw = luaRefs(sources.filter((source) => source.lang === "lua"));
      break;
    }
    case "junk": {
      raw = findJunk(sources, context.config);
      break;
    }
    case "filesize": {
      raw = fileOutliers(
        sources.map(({ file, lang, text }) => ({ file, lang, loc: countLines(text) })),
        context.config,
      );

      break;
    }
    default: {
      throw new Error(`unknown builtin ${key}`);
    }
  }
  return {
    status: "ok",
    findings: finalize(raw, { registry, repo: context.repo, detector: key }),
    hint: null,
  };
}

function readSources(repo, files, registry, languages) {
  const out = [];
  for (const file of files) {
    const lang = langFor(file, registry);
    if (!lang || !languages.includes(lang)) continue;
    try {
      out.push({ file, lang, text: readFileSync(path.join(repo, file), "utf8") });
    } catch {
      // A tracked file missing from the work tree (deleted, unstaged) is skipped.
    }
  }
  return out;
}

/**
 * Detect, run every chain, normalize, rank, and write the audit file.
 * Returns { path, detectors, coverage, counts }.
 */
export function runAudit(repo, registry = loadRegistry()) {
  const config = readDeslopConfig(repo);
  const head = git(repo, ["rev-parse", "HEAD"]);
  const tracked = trackedFiles(repo);
  const trackedSet = new Set(tracked);
  const excluded = new Set(
    config.exclude.length > 0
      ? git(repo, ["ls-files", "-z", "--", ...config.exclude])
          .split("\0")
          .filter(Boolean)
      : [],
  );
  const languages = detectLanguages(repo, registry, tracked);
  const sources = readSources(
    repo,
    tracked.filter((file) => !excluded.has(file)),
    registry,
    languages,
  );
  const context = { repo, registry, config, sources };

  const detectors = {};
  const results = new Map();
  const chainRuns = [];
  for (const { lang, category, chain } of chainsFor(languages, registry)) {
    const runner = chain.find((key) => resolve(key, repo, registry).resolved);
    for (const key of chain) {
      if (key === runner) break;
      if (detectors[key]?.status && detectors[key].status !== "skipped") continue;
      const tool = registry.tools[key];
      detectors[key] = {
        status: runner ? "fallback" : "skipped",
        version: tool.version ?? null,
        hint: resolve(key, repo, registry).hint ?? null,
      };
    }
    if (runner && !results.has(runner)) {
      const tool = registry.tools[runner];
      const resolution = resolve(runner, repo, registry);
      const outcome = resolution.builtin
        ? runBuiltin(runner, context)
        : runExternal(runner, tool, resolution.path, context);
      results.set(runner, outcome);
      detectors[runner] = {
        status: outcome.status,
        version: tool.version ?? null,
        hint: outcome.hint,
      };
    }
    chainRuns.push({ lang, category, chain, runner });
  }

  // Each chain checks a different slice of its category (lizard: methods, filesize: files),
  // so a category is `checked` only when every chain ran ok; some ok is `partial`.
  const tally = {};
  for (const { lang, category, chain, runner } of chainRuns) {
    const id = `${lang}:${category}`;
    tally[id] ??= { ok: 0, total: 0, hints: [] };
    tally[id].total += 1;
    if (runner && detectors[runner].status === "ok") {
      tally[id].ok += 1;
      continue;
    }
    for (const key of chain) {
      const status = detectors[key]?.status;
      if (
        (status === "skipped" || status === "error") &&
        detectors[key].hint &&
        !tally[id].hints.includes(detectors[key].hint)
      ) {
        tally[id].hints.push(detectors[key].hint);
      }
    }
  }
  const coverage = {};
  for (const [id, { ok, total, hints }] of Object.entries(tally)) {
    const gap = { status: ok > 0 ? "partial" : "not-checked", hints };
    coverage[id] = ok === total ? { status: "checked", hints: [] } : gap;
  }

  const byId = new Map();
  for (const outcome of results.values()) {
    for (const item of outcome.findings) {
      if (!languages.includes(item.lang)) continue;
      if (item.kind !== "junk-drawer" && !trackedSet.has(item.file)) continue;
      if (excluded.has(item.file)) continue;
      if (!byId.has(item.id)) byId.set(item.id, item);
    }
  }
  const findings = rank([...byId.values()]);

  const id = auditId(head);
  const audit = {
    id,
    head,
    languages,
    detectors,
    coverage,
    findings,
    dismissed: [],
    proposals: [],
    path_located: pathLocatedList(repo),
    config,
  };
  const dir = auditDir(repo);
  mkdirSync(dir, { recursive: true });
  const file = path.join(dir, `audit-${id}.json`);
  writeFileSync(file, `${JSON.stringify(audit, null, 2)}\n`);
  return { path: file, detectors, coverage, counts: countByCategory(audit) };
}

// --- audit file access --------------------------------------------------------

export function loadAudit(repo, id = null) {
  const dir = auditDir(repo);
  const ids = existsSync(dir)
    ? readdirSync(dir)
        .filter((name) => /^audit-.+\.json$/.test(name))
        .map((name) => name.slice("audit-".length, -".json".length))
        .toSorted()
    : [];
  const pick = id ?? ids.at(-1);
  if (!pick) throw new ConfigError("no audit yet: run `deslop-audit.mjs run` first");
  if (!ids.includes(pick)) throw new ConfigError(`no audit with id ${pick}`);
  const file = path.join(dir, `audit-${pick}.json`);
  const audit = JSON.parse(readFileSync(file, "utf8"));
  Object.defineProperty(audit, "path", { value: file, enumerable: false });
  return audit;
}

function saveAudit(audit) {
  writeFileSync(audit.path, `${JSON.stringify(audit, null, 2)}\n`);
}

const live = (audit) => {
  const dismissed = new Set(audit.dismissed);
  return audit.findings.filter((item) => !dismissed.has(item.id));
};

function countByCategory(audit) {
  const counts = Object.fromEntries(CATEGORIES.map((category) => [category, 0]));
  for (const item of live(audit)) counts[item.category]++;
  return counts;
}

export function triage(repo, audit, { dismiss = [], proposals = [] }) {
  const known = new Set(audit.findings.map((item) => item.id));
  const dismissed = new Set(audit.dismissed);
  let added = 0;
  for (const id of dismiss) {
    if (known.has(id) && !dismissed.has(id)) {
      dismissed.add(id);
      added++;
    }
  }
  const accepted = [];
  const rejected = [];
  for (const proposal of proposals) {
    const verdict = validateMove(repo, proposal?.from, proposal?.to);
    if (verdict.ok && typeof proposal.reason === "string" && proposal.reason.trim()) {
      accepted.push({ from: proposal.from, to: proposal.to, reason: proposal.reason });
    } else {
      rejected.push({ proposal, reason: verdict.reason ?? "missing reason" });
    }
  }
  audit.dismissed = [...dismissed];
  audit.proposals = [...(audit.proposals ?? []), ...accepted];
  return { dismissed: added, accepted, rejected };
}

// --- rendering ----------------------------------------------------------------

const kindCount = (items, kind) => items.filter((item) => item.kind === kind).length;
const sumLines = (items) => items.reduce((sum, item) => sum + item.lines, 0);

function categoryLine(category, items, proposals) {
  if (category === "dead") {
    return `Dead code: ${plural(items.length, "finding")}, ~${sumLines(items)} lines removable`;
  }
  if (category === "duplicate") {
    return `Duplicates: ${plural(items.length, "clone pair")}, ~${sumLines(items)} lines`;
  }
  const parts =
    category === "size"
      ? [
          [kindCount(items, "long-file"), "long file"],
          [kindCount(items, "long-method"), "long method"],
        ]
      : [
          [kindCount(items, "junk-drawer"), "junk drawer"],
          [kindCount(items, "cycle"), "cycle"],
          [kindCount(items, "orphan"), "orphan"],
          [proposals, "move proposal"],
        ];
  const label = category === "size" ? "Size" : "Structure";
  return `${label}: ${parts
    .filter(([count]) => count > 0)
    .map(([count, noun]) => plural(count, noun))
    .join(", ")}`;
}

function notChecked(audit, categories = CATEGORIES) {
  return Object.entries(audit.coverage ?? {})
    .filter(([, entry]) => entry.status === "not-checked" || entry.status === "partial")
    .map(([id, entry]) => {
      const [lang, category] = id.split(":");
      return {
        lang,
        category,
        partial: entry.status === "partial",
        hint: entry.hints?.[0] ?? "no detector available",
      };
    })
    .filter((entry) => categories.includes(entry.category));
}

export function renderTldr(audit) {
  const items = live(audit);
  const lines = [];
  for (const category of CATEGORIES) {
    const group = items.filter((item) => item.category === category);
    const proposals = category === "structure" ? (audit.proposals ?? []).length : 0;
    if (group.length === 0 && proposals === 0) continue;
    lines.push(`${lines.length + 1}. ${categoryLine(category, group, proposals)}`);
  }
  const unchecked = notChecked(audit);
  for (const { lang, category, partial, hint } of unchecked) {
    lines.push(
      `${partial ? "Partly checked" : "Not checked"}: ${lang} ${LABELS[category]} (${hint})`,
    );
  }
  if (lines.length === 0) {
    const ok = Object.entries(audit.detectors ?? {})
      .filter(([, entry]) => entry.status === "ok")
      .map(([key]) => key);
    lines.push(`Clean: no slop found by ${ok.join(", ")}.`);
  }
  return lines;
}

function findingLine(item) {
  const where = item.line === null ? item.file : `${item.file}:${item.line}`;
  return `- ${where}${item.symbol ? ` ${item.symbol}` : ""} -- ${item.message}`;
}

export function renderSeed(audit, groups) {
  const chosen = CATEGORIES.filter((category) => groups.includes(category));
  const items = rank(live(audit));
  const where = audit.path ?? audit.id;
  const cap = audit.config?.pr_line_cap ?? 400;
  const out = [
    "Spec this out -- plan the cleanup below. Findings come from slynk-deslop.",
    "",
    "## Chosen groups",
  ];
  for (const category of chosen) {
    const group = items.filter((item) => item.category === category);
    out.push(
      `- ${category}: ${group.length} findings, ~${sumLines(group)} lines (audit: ${where})`,
    );
  }
  out.push("", "## Findings");
  for (const category of chosen) {
    const group = items.filter((item) => item.category === category);
    out.push(...group.slice(0, SEED_CAP).map((item) => findingLine(item)));
    if (group.length > SEED_CAP) {
      out.push(`- ...${group.length - SEED_CAP} more ${category} findings in the audit file`);
    }
  }
  const proposals = chosen.includes("structure") ? (audit.proposals ?? []) : [];
  if (proposals.length > 0) {
    out.push("", "## Proposed moves");
    for (const move of proposals) out.push(`- ${move.from} -> ${move.to} -- ${move.reason}`);
  }
  const unchecked = notChecked(audit, chosen);
  if (unchecked.length > 0) {
    out.push("", "## Not checked");
    for (const { lang, category, partial, hint } of unchecked) {
      out.push(`- ${lang} ${category}${partial ? " (partly)" : ""}: ${hint}`);
    }
  }
  const located = (audit.path_located ?? []).join(", ") || "none detected";
  out.push(
    "",
    "## Constraints (turn into test cases)",
    `- One category per PR, <= ${cap} changed lines; stack dependent PRs.`,
    "- Moves and renames go through a tool (tsserver, rope/LibCST, LuaLS), never hand-edited imports.",
    "- Merge a duplicate only if net lines drop.",
    "- Characterization test first where no test references the target.",
    "- Typecheck/build after every change; revert on red, never stack a fix on red.",
    "- A fixer edits only its change's own files and never weakens a test.",
    `- Never move from or into: ${located}.`,
  );
  return `${out.join("\n")}\n`;
}

// --- self-test ----------------------------------------------------------------

const selfTestKey = (item) => [item.detector, item.kind, item.file, item.symbol ?? ""].join("|");

export function runSelfTest(fixture = BUNDLED_FIXTURE) {
  const expected = JSON.parse(readFileSync(path.join(fixture, "expected.json"), "utf8"));
  const dir = mkdtempSync(path.join(tmpdir(), "slynk-deslop-selftest-"));
  const env = { ...process.env, GIT_CONFIG_GLOBAL: devNull, GIT_CONFIG_NOSYSTEM: "1" };
  const gitHere = (...args) =>
    execFileSync(
      "git",
      [
        "-c",
        "user.name=deslop",
        "-c",
        "user.email=deslop@local",
        "-c",
        "commit.gpgsign=false",
        "-c",
        "init.defaultBranch=main",
        ...args,
      ],
      { cwd: dir, env, stdio: ["ignore", "pipe", "pipe"] },
    );
  try {
    cpSync(fixture, dir, { recursive: true });
    rmSync(path.join(dir, "expected.json"));
    gitHere("init", "-q");
    gitHere("add", "-A");
    gitHere("commit", "-qm", "fixture");

    const registry = loadRegistry();
    const needed = [...new Set(expected.map((item) => item.detector))];
    const missing = needed.filter((key) => !resolve(key, dir, registry).resolved);
    if (missing.length > 0) {
      return {
        ok: true,
        skipped: true,
        line: `Self-test SKIPPED: unresolved ${missing.join(", ")} (provision, then re-run)`,
      };
    }
    const run = spawnSync(process.execPath, [SELF, "run", "--repo", dir], {
      encoding: "utf8",
      env,
    });
    if (run.status !== 0) {
      return {
        ok: false,
        line: `Self-test FAILED: run error (${run.stdout.trim() || run.stderr.trim()})`,
      };
    }
    const { path: auditFile, detectors } = JSON.parse(run.stdout);
    const broken = Object.entries(detectors)
      .filter(([, entry]) => entry.status === "error")
      .map(([key, entry]) => `${key} (${entry.hint})`);
    const { findings } = JSON.parse(readFileSync(auditFile, "utf8"));
    const found = new Set(findings.map((item) => selfTestKey(item)));
    const planted = new Set(expected.map((item) => selfTestKey(item)));
    const missed = [...planted].filter((key) => !found.has(key));
    const extra = [...found].filter((key) => !planted.has(key));
    if (missed.length === 0 && extra.length === 0 && broken.length === 0) {
      return { ok: true, line: `Self-test OK: ${planted.size}/${planted.size} findings matched.` };
    }
    const parts = [];
    if (broken.length > 0) parts.push(`errored ${broken.join(", ")}`);
    if (missed.length > 0) parts.push(`missed ${missed.join(", ")}`);
    if (extra.length > 0) parts.push(`unexpected ${extra.join(", ")}`);
    return { ok: false, line: `Self-test FAILED: ${parts.join("; ")}` };
  } catch (error) {
    return { ok: false, line: `Self-test FAILED: ${error.message.split("\n")[0]}` };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

// --- CLI ----------------------------------------------------------------------

function fail(message) {
  console.log(JSON.stringify({ error: message }));
  process.exit(2);
}

function flagValue(name) {
  const index = process.argv.indexOf(name);
  return index === -1 ? null : (process.argv[index + 1] ?? null);
}

const listFlag = (name) => (flagValue(name) ?? "").split(",").filter(Boolean);

function requireRepo() {
  const repo = getRepoRoot();
  if (!repo || !isGitWorkTree(repo)) fail("not a git repository (pass --repo <path>)");
  return repo;
}

function cliNormalize() {
  const format = flagValue("--format");
  const input = flagValue("--input");
  if (!format || !input) fail("normalize needs --format F --input FILE");
  const configFile = flagValue("--config");
  const config = normalizeDeslopConfig(
    configFile ? JSON.parse(readFileSync(configFile, "utf8")) : {},
  );
  const repo = getRepoRoot() ?? process.cwd();
  const result = normalize(format, readFileSync(input, "utf8"), { repo, config });
  console.log(JSON.stringify(result, null, 2));
}

function main() {
  const command = process.argv[2];
  if (process.argv.includes("--self-test")) {
    const result = runSelfTest(flagValue("--fixture") ?? BUNDLED_FIXTURE);
    console.log(result.line);
    process.exit(result.ok ? 0 : 2);
  }
  try {
    switch (command) {
      case "run": {
        console.log(JSON.stringify(runAudit(requireRepo()), null, 2));
        break;
      }
      case "normalize": {
        cliNormalize();
        break;
      }
      case "triage": {
        const repo = requireRepo();
        const audit = loadAudit(repo, flagValue("--audit"));
        const proposeFile = flagValue("--propose");
        const proposals = proposeFile ? JSON.parse(readFileSync(proposeFile, "utf8")) : [];
        if (!Array.isArray(proposals)) fail("--propose must be a JSON array of {from, to, reason}");
        const result = triage(repo, audit, { dismiss: listFlag("--dismiss"), proposals });
        saveAudit(audit);
        console.log(JSON.stringify(result, null, 2));
        break;
      }
      case "validate-move": {
        const repo = requireRepo();
        console.log(JSON.stringify(validateMove(repo, flagValue("--from"), flagValue("--to"))));
        break;
      }
      case "tldr": {
        const audit = loadAudit(requireRepo(), flagValue("--audit"));
        console.log(JSON.stringify({ lines: renderTldr(audit) }, null, 2));
        break;
      }
      case "seed": {
        const groups = listFlag("--groups");
        const bad = groups.filter((group) => !CATEGORIES.includes(group));
        if (groups.length === 0 || bad.length > 0) {
          fail(`seed needs --groups from ${CATEGORIES.join(",")}`);
        }
        process.stdout.write(renderSeed(loadAudit(requireRepo(), flagValue("--audit")), groups));
        break;
      }
      default: {
        fail("usage: deslop-audit.mjs run|normalize|triage|validate-move|tldr|seed|--self-test");
      }
    }
  } catch (error) {
    if (error instanceof ConfigError) fail(`config error: ${error.message}`);
    if (error instanceof SyntaxError) fail(`bad JSON input: ${error.message}`);
    throw error;
  }
}

function invokedDirectly() {
  try {
    return realpathSync(process.argv[1]) === realpathSync(SELF);
  } catch {
    return false;
  }
}

if (invokedDirectly()) main();
