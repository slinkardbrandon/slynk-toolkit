#!/usr/bin/env node
/**
 * deslop helper: language detection, detector resolution, and lazy provisioning.
 *
 *   detect     which registry languages the repo uses, and each chain tool's
 *              resolution (resolved | fallback | skipped, with a hint)
 *   provision  install the unresolved detectors for the given languages into the
 *              toolkit tools dir at pinned versions (--dry-run prints the plan)
 *
 * Usage:
 *   node deslop-tools.mjs detect [--repo <path>]
 *   node deslop-tools.mjs provision --langs ts,lua [--dry-run] [--repo <path>]
 *
 * Tools dir: $SLYNK_TOOLS_DIR, else ${XDG_DATA_HOME:-~/.local/share}/slynk/tools.
 * Test seams: SLYNK_TOOLS_DIR, SLYNK_DESLOP_REGISTRY, SLYNK_PLATFORM.
 * Release zips carry no mode bits (selene's ship 0644), so provisioning chmods
 * the binary 0755 after extraction on non-win32.
 * Exit codes: 0 ok, 2 usage/config error. Detector failures are statuses.
 * Dependency-free. Resolves its own paths.
 */

import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  accessSync,
  chmodSync,
  constants,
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
import { homedir, tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { getRepoRoot, isGitWorkTree } from "../slynk-mjs-utils/spec-config.mjs";

const SELF = fileURLToPath(import.meta.url);
const HERE = path.dirname(SELF);
export const CATEGORIES = ["dead", "duplicate", "size", "structure"];
const OWNER_MARK = ".slynk-tools";

// --- environment --------------------------------------------------------------

export function loadRegistry() {
  const file = process.env.SLYNK_DESLOP_REGISTRY || path.join(HERE, "registry.json");
  return JSON.parse(readFileSync(file, "utf8"));
}

export function toolsRoot() {
  if (process.env.SLYNK_TOOLS_DIR) return path.resolve(process.env.SLYNK_TOOLS_DIR);
  const data = process.env.XDG_DATA_HOME || path.join(homedir(), ".local", "share");
  return path.join(data, "slynk", "tools");
}

export function platformKey() {
  return process.env.SLYNK_PLATFORM || `${process.platform}-${process.arch}`;
}

const isWindows = () => platformKey().startsWith("win32-");

function isExecutable(file) {
  try {
    if (!statSync(file).isFile()) return false;
    if (!isWindows()) accessSync(file, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

// PATH scan only; nothing is spawned. win32 honors PATHEXT.
export function which(bin) {
  const directories = (process.env.PATH || "").split(path.delimiter).filter(Boolean);
  const extensions = isWindows()
    ? ["", ...(process.env.PATHEXT || ".COM;.EXE;.BAT;.CMD").split(";").filter(Boolean)]
    : [""];
  for (const dir of directories) {
    for (const extension of extensions) {
      const candidate = path.join(dir, bin + extension);
      if (isExecutable(candidate)) return candidate;
    }
  }
  return null;
}

// --- language detection -------------------------------------------------------

const globToRegex = (glob) =>
  new RegExp(`^${glob.replaceAll(/[.+^${}()|[\]\\]/g, String.raw`\$&`).replaceAll("*", ".*")}$`);

export function trackedFiles(repo) {
  const out = execFileSync("git", ["ls-files", "-z"], {
    cwd: repo,
    encoding: "utf8",
    maxBuffer: 256 * 1024 * 1024,
    stdio: ["ignore", "pipe", "ignore"],
  });
  return out.split("\0").filter(Boolean);
}

export function detectLanguages(repo, registry = loadRegistry(), files = trackedFiles(repo)) {
  const rootEntries = readdirSync(repo);
  return Object.entries(registry.languages)
    .filter(([, lang]) => {
      const markers = lang.markers.map((marker) => globToRegex(marker));
      if (rootEntries.some((entry) => markers.some((regex) => regex.test(entry)))) return true;
      return files.some((file) => lang.extensions.includes(path.extname(file)));
    })
    .map(([key]) => key);
}

// --- resolution ---------------------------------------------------------------

const asset = (tool) => tool.install.assets?.[platformKey()] ?? null;

function extractorFor(archive) {
  if (archive === "tar.gz" || isWindows()) return "tar";
  return "unzip";
}

export function hintFor(key, tool) {
  const { method, package: packageName } = tool.install;
  if (method === "npm") return `npm i -g ${packageName}@${tool.version}`;
  if (method === "pipx-or-uv") return `pipx install ${packageName}==${tool.version}`;
  if (method === "release") {
    const entry = asset(tool);
    if (!entry) return `no ${key} build for ${platformKey()}`;
    const extractor = extractorFor(entry.archive);
    if (!which(extractor)) return `install ${extractor}`;
    return `provision ${key} (download ${entry.url})`;
  }
  return null;
}

/** True when the binary the install method needs is on PATH. Spawns nothing. */
export function methodAvailable(tool) {
  const { method } = tool.install;
  if (method === "npm") return Boolean(which("npm"));
  if (method === "pipx-or-uv") return Boolean(which("uv") || which("pipx"));
  if (method === "release") {
    const entry = asset(tool);
    return Boolean(entry && which(extractorFor(entry.archive)));
  }
  return false;
}

function managedCandidates(key, tool, root) {
  const exe = isWindows() ? ".exe" : "";
  const cmd = isWindows() ? ".cmd" : "";
  const candidates = [
    path.join(root, "bin", tool.bin + exe),
    path.join(root, "npm", "node_modules", ".bin", tool.bin + cmd),
  ];
  const entry = asset(tool);
  if (entry) candidates.push(path.join(root, `${key}-${tool.version}`, entry.bin_path));
  return candidates;
}

/**
 * Resolve one registry tool: project-local paths, then the tools root, then
 * PATH. Builtins always resolve. Returns { resolved, path? , builtin?, hint? }.
 */
export function resolve(key, repo, registry = loadRegistry()) {
  const tool = registry.tools[key];
  if (!tool) throw new Error(`unknown tool "${key}"`);
  if (tool.install.method === "builtin") return { resolved: true, builtin: true };

  const cmd = isWindows() ? ".cmd" : "";
  const locals = (tool.local ?? []).map((relative) => {
    const file = path.join(repo, relative);
    return relative.includes("node_modules") ? file + cmd : file;
  });
  for (const candidate of [...locals, ...managedCandidates(key, tool, toolsRoot())]) {
    if (isExecutable(candidate)) return { resolved: true, path: candidate };
  }
  const onPath = which(tool.bin);
  if (onPath) return { resolved: true, path: onPath };
  return { resolved: false, hint: hintFor(key, tool) };
}

// Every (lang, category, chain) for the given languages, in registry order.
export function chainsFor(langs, registry) {
  const chains = [];
  for (const lang of langs) {
    const categories = registry.languages[lang]?.categories ?? {};
    for (const category of CATEGORIES) {
      for (const chain of categories[category] ?? []) chains.push({ lang, category, chain });
    }
  }
  return chains;
}

/**
 * Chain-aware statuses before anything runs: `resolved`, `fallback` (unresolved
 * but a later tool resolves), `skipped` (unresolved, nothing later resolves).
 */
export function detect(repo, registry = loadRegistry()) {
  const languages = detectLanguages(repo, registry);
  const cache = new Map();
  const lookup = (key) => {
    if (!cache.has(key)) cache.set(key, resolve(key, repo, registry));
    return cache.get(key);
  };
  const result = [];
  for (const { lang, category, chain } of chainsFor(languages, registry)) {
    for (const [index, key] of chain.entries()) {
      const resolution = lookup(key);
      const entry = { key, lang, category };
      if (resolution.resolved) {
        entry.status = "resolved";
        if (resolution.path) entry.path = resolution.path;
        result.push(entry);
        break; // tools after the runner neither run nor need installing
      }
      const later = chain.slice(index + 1).some((next) => lookup(next).resolved);
      entry.status = later ? "fallback" : "skipped";
      entry.hint = resolution.hint;
      result.push(entry);
    }
  }
  return { languages, tools: result };
}

// --- provisioning -------------------------------------------------------------

function planCommand(key, tool, root) {
  const { method, package: packageName } = tool.install;
  if (method === "npm") {
    const specs = [`${packageName}@${tool.version}`, ...(tool.install.with ?? [])];
    return `npm install --prefix ${path.join(root, "npm")} ${specs.join(" ")}`;
  }
  if (method === "pipx-or-uv") {
    return which("uv")
      ? `UV_TOOL_DIR=${path.join(root, "uv")} UV_TOOL_BIN_DIR=${path.join(root, "bin")} uv tool install ${packageName}==${tool.version}`
      : `PIPX_HOME=${path.join(root, "pipx")} PIPX_BIN_DIR=${path.join(root, "bin")} pipx install ${packageName}==${tool.version}`;
  }
  return `download ${asset(tool).url} -> ${path.join(root, `${key}-${tool.version}`)}`;
}

/**
 * Per chain, the first unresolved tool whose install method is available.
 * Builtins and resolved tools are never planned. A chain with nothing
 * resolved and nothing installable lands in `skipped`. Spawns nothing and
 * creates nothing.
 */
export function planProvision(langs, repo, registry = loadRegistry()) {
  const root = toolsRoot();
  const plan = new Map();
  const skipped = new Map();
  for (const { chain } of chainsFor(langs, registry)) {
    const resolutions = chain.map((key) => [key, resolve(key, repo, registry)]);
    if (resolutions.some(([, resolution]) => resolution.resolved)) continue;
    const pick = resolutions.find(([key]) => methodAvailable(registry.tools[key]));
    if (pick) {
      const [key] = pick;
      const tool = registry.tools[key];
      plan.set(key, {
        key,
        version: tool.version,
        method: tool.install.method,
        command: planCommand(key, tool, root),
      });
      continue;
    }
    const [key, resolution] = resolutions[0];
    skipped.set(key, { key, hint: resolution.hint });
  }
  for (const key of plan.keys()) skipped.delete(key);
  return { plan: [...plan.values()], skipped: [...skipped.values()] };
}

function run(command, args, env = {}) {
  const result = spawnSync(command, args, {
    encoding: "utf8",
    env: { ...process.env, ...env },
    shell: isWindows() && /\.(cmd|bat)$/i.test(command),
    stdio: ["ignore", "pipe", "pipe"],
  });
  if (result.error) throw result.error;
  if (result.status !== 0) {
    const detail = (result.stderr || result.stdout || "").trim().split("\n").at(-1);
    throw new Error(`${path.basename(command)} exited ${result.status}: ${detail}`);
  }
}

async function installRelease(key, tool, root) {
  const entry = asset(tool);
  const scratch = mkdtempSync(path.join(tmpdir(), "slynk-deslop-dl-"));
  const archive = path.join(scratch, entry.archive === "zip" ? "asset.zip" : "asset.tar.gz");
  const target = path.join(root, `${key}-${tool.version}`);
  try {
    const response = await fetch(entry.url);
    if (!response.ok) throw new Error(`download failed: HTTP ${response.status}`);
    const body = Buffer.from(await response.arrayBuffer());
    writeFileSync(archive, body);
    const digest = createHash("sha256").update(body).digest("hex");
    if (digest !== entry.sha256.toLowerCase()) {
      throw new Error(`sha256 mismatch: expected ${entry.sha256}, got ${digest}`);
    }
    rmSync(target, { recursive: true, force: true });
    mkdirSync(target, { recursive: true });
    const extractor = which(extractorFor(entry.archive));
    try {
      if (entry.archive === "tar.gz") run(extractor, ["-xzf", archive, "-C", target]);
      else if (isWindows()) run(extractor, ["-xf", archive, "-C", target]);
      else run(extractor, ["-q", "-o", archive, "-d", target]);
      const bin = path.join(target, entry.bin_path);
      if (!existsSync(bin)) throw new Error(`bin_path ${entry.bin_path} not in archive`);
      if (!isWindows()) chmodSync(bin, 0o755);
    } catch (error) {
      rmSync(target, { recursive: true, force: true });
      throw error;
    }
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

async function installOne(key, tool, root) {
  const { method, package: packageName } = tool.install;
  if (method === "npm") {
    const specs = [`${packageName}@${tool.version}`, ...(tool.install.with ?? [])];
    run(which("npm"), ["install", "--prefix", path.join(root, "npm"), ...specs]);
  } else if (method === "pipx-or-uv") {
    const uv = which("uv");
    if (uv) {
      run(uv, ["tool", "install", `${packageName}==${tool.version}`], {
        UV_TOOL_DIR: path.join(root, "uv"),
        UV_TOOL_BIN_DIR: path.join(root, "bin"),
      });
    } else {
      run(which("pipx"), ["install", `${packageName}==${tool.version}`], {
        PIPX_HOME: path.join(root, "pipx"),
        PIPX_BIN_DIR: path.join(root, "bin"),
      });
    }
  } else {
    await installRelease(key, tool, root);
  }
}

/** Install the planned tools. Returns { installed, failed, skipped }. */
export async function provision(langs, repo, registry = loadRegistry()) {
  const { plan, skipped } = planProvision(langs, repo, registry);
  const root = toolsRoot();
  const installed = [];
  const failed = [];
  if (plan.length > 0) {
    mkdirSync(root, { recursive: true });
    const mark = path.join(root, OWNER_MARK);
    if (!existsSync(mark)) writeFileSync(mark, "slynk-deslop tools dir; safe to delete\n");
  }
  for (const { key } of plan) {
    try {
      await installOne(key, registry.tools[key], root);
      installed.push(key);
    } catch (error) {
      failed.push({ key, error: error.message });
    }
  }
  return { installed, failed, skipped };
}

/** Remove the tools root, but only if slynk created it (owner mark present). */
export function removeToolsRoot(root = toolsRoot()) {
  if (!existsSync(path.join(root, OWNER_MARK))) return false;
  rmSync(root, { recursive: true, force: true });
  return true;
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

async function main() {
  const command = process.argv[2];
  const repo = getRepoRoot();
  if (!repo || !isGitWorkTree(repo)) fail("not a git repository (pass --repo <path>)");
  let registry;
  try {
    registry = loadRegistry();
  } catch (error) {
    fail(`registry: ${error.message}`);
  }

  if (command === "detect") {
    console.log(JSON.stringify(detect(repo, registry), null, 2));
    return;
  }
  if (command === "provision") {
    const langs = (flagValue("--langs") ?? "").split(",").filter(Boolean);
    if (langs.length === 0) fail("provision needs --langs <lang,lang>");
    const unknown = langs.filter((lang) => !registry.languages[lang]);
    if (unknown.length > 0) fail(`unknown language(s): ${unknown.join(", ")}`);
    const result = process.argv.includes("--dry-run")
      ? planProvision(langs, repo, registry)
      : await provision(langs, repo, registry);
    console.log(JSON.stringify(result, null, 2));
    return;
  }
  fail("usage: deslop-tools.mjs detect|provision [--langs ts,lua] [--dry-run] [--repo P]");
}

function invokedDirectly() {
  try {
    return realpathSync(process.argv[1]) === realpathSync(SELF);
  } catch {
    return false;
  }
}

if (invokedDirectly()) await main();
