import { describe, it, expect, beforeEach, afterEach, afterAll, vi } from "vitest";
import * as childProcess from "node:child_process";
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
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { crc32 } from "node:zlib";

// Pass-through spies: every test still spawns for real, but test 8 can prove
// planProvision spawns nothing.
vi.mock("node:child_process", async (importOriginal) => {
  const actual = await importOriginal();
  return {
    ...actual,
    spawn: vi.fn(actual.spawn),
    spawnSync: vi.fn(actual.spawnSync),
    execFile: vi.fn(actual.execFile),
    execFileSync: vi.fn(actual.execFileSync),
    execSync: vi.fn(actual.execSync),
    exec: vi.fn(actual.exec),
  };
});

const tools = await import("../skills/deslop/deslop-tools.mjs");
const { detect, resolve, planProvision, provision, removeToolsRoot } = tools;

const HERE = dirname(fileURLToPath(import.meta.url));
const REGISTRY = JSON.parse(
  readFileSync(join(HERE, "..", "skills", "deslop", "registry.json"), "utf8"),
);
const GIT = childProcess.execFileSync("sh", ["-c", "command -v git"], { encoding: "utf8" }).trim();

const scratch = [];
const temporary = (prefix) => {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  scratch.push(dir);
  return dir;
};

const savedEnv = { ...process.env };
let root;
let pathDir;
let gitDir;

beforeEach(() => {
  root = join(temporary("deslop-root-"), "tools");
  pathDir = temporary("deslop-path-");
  gitDir = temporary("deslop-git-");
  symlinkSync(GIT, join(gitDir, "git"));
  process.env.SLYNK_TOOLS_DIR = root;
  process.env.PATH = [pathDir, gitDir].join(":");
  delete process.env.SLYNK_DESLOP_REGISTRY;
  delete process.env.SLYNK_PLATFORM;
});
afterEach(() => {
  process.env = { ...savedEnv };
  while (scratch.length > 0) rmSync(scratch.pop(), { recursive: true, force: true });
});
afterAll(() => {
  process.env = savedEnv;
});

const git = (dir, ...args) =>
  childProcess.execFileSync(GIT, ["-c", "user.name=t", "-c", "user.email=t@t", ...args], {
    cwd: dir,
    encoding: "utf8",
  });

function makeRepo(files) {
  const dir = temporary("deslop-repo-");
  git(dir, "init", "-q");
  for (const [name, body] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, name)), { recursive: true });
    writeFileSync(join(dir, name), body);
  }
  git(dir, "add", "-A");
  git(dir, "commit", "-qm", "init");
  return dir;
}

function executable(file, body = "#!/bin/sh\nexit 0\n") {
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, body);
  chmodSync(file, 0o755);
  return file;
}

function useRegistry(registry) {
  const file = join(temporary("deslop-reg-"), "registry.json");
  writeFileSync(file, JSON.stringify(registry));
  process.env.SLYNK_DESLOP_REGISTRY = file;
}

describe("detect", () => {
  it("finds ts from tsconfig.json, py from pyproject.toml, lua from a tracked .lua", () => {
    expect(detect(makeRepo({ "tsconfig.json": "{}" })).languages).toEqual(["ts"]);
    expect(detect(makeRepo({ "pyproject.toml": "" })).languages).toEqual(["py"]);
    expect(detect(makeRepo({ "nvim/plugin.lua": "return {}\n" })).languages).toEqual(["lua"]);
  });

  it("reports no language for a repo with only README.md and package.json", () => {
    const result = detect(makeRepo({ "README.md": "# hi\n", "package.json": "{}" }));
    expect(result.languages).toEqual([]);
    expect(result.tools).toEqual([]);
  });

  it("matches a root-relative glob marker", () => {
    expect(detect(makeRepo({ "foo-1.0-1.rockspec": "" })).languages).toEqual(["lua"]);
  });
});

describe("detect chains", () => {
  it("stops each chain at its first resolved tool", () => {
    const repo = makeRepo({ "pyproject.toml": "" });
    executable(join(pathDir, "deadcode"));
    const keys = detect(repo)
      .tools.filter((entry) => entry.lang === "py" && entry.category === "dead")
      .map((entry) => `${entry.key}:${entry.status}`);
    expect(keys).toEqual(["deadcode:resolved", "ruff:skipped"]);
  });
});

describe("resolve", () => {
  it("prefers node_modules/.bin/knip over <root>/npm/node_modules/.bin/knip over PATH", () => {
    const repo = makeRepo({ "tsconfig.json": "{}" });
    const local = executable(join(repo, "node_modules", ".bin", "knip"));
    const managed = executable(join(root, "npm", "node_modules", ".bin", "knip"));
    const onPath = executable(join(pathDir, "knip"));

    expect(resolve("knip", repo)).toMatchObject({ resolved: true, path: local });
    rmSync(local);
    expect(resolve("knip", repo)).toMatchObject({ resolved: true, path: managed });
    rmSync(managed);
    expect(resolve("knip", repo)).toMatchObject({ resolved: true, path: onPath });
    rmSync(onPath);
    expect(resolve("knip", repo)).toMatchObject({ resolved: false });
  });

  it("marks an absent tool with nothing after it skipped, with a hint", () => {
    const repo = makeRepo({ "tsconfig.json": "{}" });
    const knip = detect(repo).tools.find((tool) => tool.key === "knip");
    expect(knip).toMatchObject({ status: "skipped", hint: "npm i -g knip@6.49.0" });
  });

  it("skips a release tool on an unsupported platform, naming the platform", () => {
    process.env.SLYNK_PLATFORM = "sunos-x64";
    const repo = makeRepo({ "a.lua": "" });
    expect(resolve("selene", repo)).toMatchObject({
      resolved: false,
      hint: "no selene build for sunos-x64",
    });
    const selene = detect(repo).tools.find((tool) => tool.key === "selene");
    expect(selene).toMatchObject({ status: "skipped", hint: "no selene build for sunos-x64" });
  });

  it("skips a zip release tool with hint install unzip when no extractor is on PATH", () => {
    process.env.SLYNK_PLATFORM = "linux-x64";
    const repo = makeRepo({ "a.lua": "" });
    expect(resolve("selene", repo)).toMatchObject({ resolved: false, hint: "install unzip" });
  });

  it("resolves builtins without a path", () => {
    expect(resolve("junk", makeRepo({ "a.lua": "" }))).toEqual({ resolved: true, builtin: true });
  });
});

describe("planProvision", () => {
  it("plans only unresolved, non-builtin tools at registry versions; no dirs, no spawns", () => {
    const repo = makeRepo({ "tsconfig.json": "{}" });
    executable(join(pathDir, "npm"));
    executable(join(pathDir, "uv"));
    executable(join(repo, "node_modules", ".bin", "jscpd"));
    for (const spy of Object.values(childProcess)) if (vi.isMockFunction(spy)) spy.mockClear();

    const result = planProvision(["ts"], repo);

    expect(result.plan.map((entry) => entry.key).toSorted()).toEqual([
      "depcruise",
      "knip",
      "lizard",
    ]);
    for (const entry of result.plan) {
      expect(entry.version).toBe(REGISTRY.tools[entry.key].version);
    }
    expect(result.plan.find((entry) => entry.key === "knip")).toMatchObject({
      method: "npm",
      command: expect.stringContaining("knip@6.49.0"),
    });
    expect(result.skipped).toEqual([]);
    expect(existsSync(root)).toBe(false);
    for (const spy of Object.values(childProcess)) {
      if (vi.isMockFunction(spy)) expect(spy).not.toHaveBeenCalled();
    }
  });

  it("plans nothing for a chain whose first tool already resolves", () => {
    const repo = makeRepo({ "pyproject.toml": "" });
    executable(join(pathDir, "uv"));
    executable(join(pathDir, "deadcode"));
    executable(join(pathDir, "ruff"));
    executable(join(pathDir, "lizard"));
    executable(join(pathDir, "npm"));
    executable(join(pathDir, "jscpd"));

    const result = planProvision(["py"], repo);

    expect(result.plan.map((entry) => entry.key)).not.toContain("vulture");
    expect(result.plan).toEqual([]);
  });

  it("puts a chain with no available method in skipped", () => {
    const repo = makeRepo({ "tsconfig.json": "{}" });
    const result = planProvision(["ts"], repo);
    expect(result.plan).toEqual([]);
    expect(result.skipped).toContainEqual({ key: "knip", hint: "npm i -g knip@6.49.0" });
  });
});

// --- release provisioning against a local HTTP server -----------------------

// A stored (uncompressed) zip with no unix mode bits, like selene's real assets:
// unzip extracts it 0644, so provisioning must chmod the binary itself.
function storedZip(entries) {
  const locals = [];
  const centrals = [];
  let offset = 0;
  for (const [name, text] of Object.entries(entries)) {
    const data = Buffer.from(text);
    const nameBuf = Buffer.from(name);
    const crc = crc32(data);
    const local = Buffer.alloc(30);
    local.write("PK\u0003\u0004", 0, "latin1");
    local.writeUInt16LE(20, 4);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(data.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(nameBuf.length, 26);
    const central = Buffer.alloc(46);
    central.write("PK\u0001\u0002", 0, "latin1");
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(data.length, 20);
    central.writeUInt32LE(data.length, 24);
    central.writeUInt16LE(nameBuf.length, 28);
    central.writeUInt32LE(offset, 42);
    locals.push(local, nameBuf, data);
    centrals.push(central, nameBuf);
    offset += 30 + nameBuf.length + data.length;
  }
  const centralSize = centrals.reduce((sum, buf) => sum + buf.length, 0);
  const end = Buffer.alloc(22);
  end.write("PK\u0005\u0006", 0, "latin1");
  end.writeUInt16LE(Object.keys(entries).length, 8);
  end.writeUInt16LE(Object.keys(entries).length, 10);
  end.writeUInt32LE(centralSize, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, ...centrals, end]);
}

function tarGz(entries) {
  const source = temporary("deslop-tar-");
  for (const [name, text] of Object.entries(entries)) {
    mkdirSync(dirname(join(source, name)), { recursive: true });
    writeFileSync(join(source, name), text);
  }
  chmodSync(join(source, "bin", "tool"), 0o755);
  const out = join(temporary("deslop-tgz-"), "asset.tar.gz");
  childProcess.execFileSync("tar", ["-czf", out, "-C", source, "."]);
  return readFileSync(out);
}

const sha256 = (buf) => createHash("sha256").update(buf).digest("hex");

async function serve(files) {
  const server = createServer((request, response) => {
    const body = files[request.url];
    if (!body) {
      response.writeHead(404).end();
      return;
    }
    response.writeHead(200, { "content-type": "application/octet-stream" }).end(body);
  });
  await new Promise((done) => server.listen(0, "127.0.0.1", done));
  return { base: `http://127.0.0.1:${server.address().port}`, close: () => server.close() };
}

// A one-language registry with a release tool per chain.
function releaseRegistry(base, assets) {
  const tool = (asset) => ({
    version: "1.0.0",
    install: { method: "release", assets: { "linux-x64": { ...asset, url: base + asset.url } } },
    bin: "tool",
    args: [],
    output: "stdout",
    ok_exit: [0],
    format: "knip",
    confidence: "high",
  });
  return {
    languages: {
      ts: {
        markers: ["tsconfig.json"],
        extensions: [".ts"],
        categories: { dead: Object.keys(assets).map((key) => [key]) },
      },
    },
    tools: Object.fromEntries(Object.entries(assets).map(([key, asset]) => [key, tool(asset)])),
  };
}

const UNIX_PATH = () => [pathDir, gitDir, "/usr/bin", "/bin"].join(":");

describe("provision (release)", () => {
  it("extracts nothing and reports error when the SHA-256 mismatches", async () => {
    process.env.SLYNK_PLATFORM = "linux-x64";
    process.env.PATH = UNIX_PATH();
    const zip = storedZip({ tool: "#!/bin/sh\necho hi\n" });
    const server = await serve({ "/bad.zip": zip });
    try {
      useRegistry(
        releaseRegistry(server.base, {
          bad: { url: "/bad.zip", sha256: "0".repeat(64), archive: "zip", bin_path: "tool" },
        }),
      );
      const repo = makeRepo({ "tsconfig.json": "{}" });
      const result = await provision(["ts"], repo);
      expect(result.installed).toEqual([]);
      expect(result.failed).toEqual([{ key: "bad", error: expect.stringMatching(/sha-?256/i) }]);
      const leftovers = existsSync(root)
        ? readdirSync(root).filter((n) => n !== ".slynk-tools")
        : [];
      expect(leftovers).toEqual([]);
    } finally {
      server.close();
    }
  });

  it("extracts a matching zip and tar.gz and resolves each to <root>/<key>-<ver>/<bin_path>", async () => {
    process.env.SLYNK_PLATFORM = "linux-x64";
    process.env.PATH = UNIX_PATH();
    const zip = storedZip({ tool: "#!/bin/sh\necho zip\n", "share/data.txt": "x" });
    const tgz = tarGz({ "bin/tool": "#!/bin/sh\necho tgz\n", "share/data.txt": "y" });
    const server = await serve({ "/a.zip": zip, "/b.tar.gz": tgz });
    try {
      useRegistry(
        releaseRegistry(server.base, {
          zipped: { url: "/a.zip", sha256: sha256(zip), archive: "zip", bin_path: "tool" },
          tarred: {
            url: "/b.tar.gz",
            sha256: sha256(tgz),
            archive: "tar.gz",
            bin_path: "bin/tool",
          },
        }),
      );
      const repo = makeRepo({ "tsconfig.json": "{}" });
      const result = await provision(["ts"], repo);
      expect(result.failed).toEqual([]);
      expect(result.installed.toSorted()).toEqual(["tarred", "zipped"]);
      expect(existsSync(join(root, ".slynk-tools"))).toBe(true);

      const zipped = join(root, "zipped-1.0.0", "tool");
      const tarred = join(root, "tarred-1.0.0", "bin", "tool");
      expect(resolve("zipped", repo)).toMatchObject({ resolved: true, path: zipped });
      expect(resolve("tarred", repo)).toMatchObject({ resolved: true, path: tarred });
      expect(existsSync(join(root, "zipped-1.0.0", "share", "data.txt"))).toBe(true);
      // Executable even though the zip carried no mode bits.
      expect(() => accessSync(zipped, constants.X_OK)).not.toThrow();
      expect(childProcess.execFileSync(zipped, { encoding: "utf8" }).trim()).toBe("zip");
    } finally {
      server.close();
    }
  });
});

describe("removeToolsRoot", () => {
  it("leaves a dir without .slynk-tools untouched and removes one with it", () => {
    const plain = temporary("deslop-plain-");
    writeFileSync(join(plain, "keep.txt"), "mine");
    expect(removeToolsRoot(plain)).toBe(false);
    expect(existsSync(join(plain, "keep.txt"))).toBe(true);

    const owned = temporary("deslop-owned-");
    writeFileSync(join(owned, ".slynk-tools"), "");
    mkdirSync(join(owned, "npm"));
    expect(removeToolsRoot(owned)).toBe(true);
    expect(existsSync(owned)).toBe(false);
  });
});

describe("fallback chains", () => {
  it("with deadcode absent and vulture present, deadcode is fallback, vulture runs, py:dead checked", async () => {
    const { runAudit } = await import("../skills/deslop/deslop-audit.mjs");
    const repo = makeRepo({ "pyproject.toml": "", "lib/a.py": "import os\n" });
    executable(
      join(pathDir, "vulture"),
      "#!/bin/sh\necho \"lib/a.py:1: unused import 'os' (90% confidence)\"\nexit 3\n",
    );
    const result = runAudit(repo);
    expect(result.detectors.deadcode).toMatchObject({
      status: "fallback",
      hint: "pipx install deadcode==2.7.0",
    });
    expect(result.detectors.vulture).toMatchObject({ status: "ok" });
    expect(result.detectors.ruff).toMatchObject({ status: "skipped" });
    expect(result.coverage["py:dead"]).toEqual({
      status: "partial",
      hints: [result.detectors.ruff.hint],
    });
    expect(result.counts.dead).toBe(1);
  });
});
