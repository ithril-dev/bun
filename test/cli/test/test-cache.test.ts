import { spawnSync } from "bun";
import { describe, expect, test } from "bun:test";
import { bunEnv, bunExe, isWindows, tempDir } from "harness";
import {
  appendFileSync,
  cpSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";

const fixture = {
  "a.test.ts": `
    import { test, expect } from "bun:test";
    import { twice } from "./lib";
    test("a", () => expect(twice(2)).toBe(4));
  `,
  "b.test.ts": `
    import { test, expect } from "bun:test";
    test("b", () => expect(1).toBe(1));
  `,
  "lib.ts": `
    import { two } from "./deep";
    export const twice = (n: number) => n * two;
  `,
  "deep.ts": `export const two = 2;`,
  "unrelated.ts": `export const unrelated = 1;`,
};

type Run = {
  /** What `cache dir` said, or undefined when nothing was said. */
  dir: string | undefined;
  /** Test file (relative to the project) -> key. */
  keys: Record<string, string>;
  /** Test file -> why it has no key (`cache skip`). */
  skips: Record<string, string>;
  /** Test file -> why it ran although it has a key (`cache miss`). */
  misses: Record<string, string>;
  /** Test file -> why its result was not stored (`cache nostore`). */
  unstored: Record<string, string>;
  stderr: string;
  exitCode: number;
};

function run(cwd: string, args: string[] = ["--cache"], env: Record<string, string | undefined> = {}): Promise<Run> {
  return runWith(cwd, ["test", ...args], env);
}

/** `argv` has `test`: the flags of Bun itself go before it. */
async function runWith(cwd: string, argv: string[], env: Record<string, string | undefined> = {}): Promise<Run> {
  await using proc = Bun.spawn({
    cmd: [bunExe(), ...argv],
    cwd,
    env: { ...bunEnv, BUN_DEBUG_TEST_CACHE: "1", BUN_TEST_CACHE_DIR: join(cwd, ".test-cache"), ...env },
    stdout: "pipe",
    stderr: "pipe",
    stdin: "ignore",
  });
  const [stderr, exitCode] = await Promise.all([proc.stderr.text(), proc.exited]);
  const keys: Record<string, string> = {};
  const why = { skip: {}, miss: {}, nostore: {} } as Record<string, Record<string, string>>;
  let dir: string | undefined;
  for (const line of stderr.split(/\r?\n/)) {
    const key = /^cache key (.+) (\S+)$/.exec(line);
    if (key) keys[key[1]] = key[2];
    const reason = /^cache (skip|miss|nostore) (\S+) \((.*)\)$/.exec(line);
    if (reason) why[reason[1]][reason[2]] = reason[3];
    const cacheDir = /^cache dir (.+)$/.exec(line);
    if (cacheDir) dir = cacheDir[1];
  }
  return { dir, keys, skips: why.skip, misses: why.miss, unstored: why.nostore, stderr, exitCode };
}

const sha256Hex = /^[0-9a-f]{64}$/;

describe.concurrent("bun test --cache key", () => {
  test("is stable across identical runs", async () => {
    using dir = tempDir("test-cache-stable", fixture);
    const first = await run(String(dir));
    const second = await run(String(dir));

    expect(Object.keys(first.keys).sort()).toEqual(["a.test.ts", "b.test.ts"]);
    expect(first.keys["a.test.ts"]).toMatch(sha256Hex);
    expect(first.keys["b.test.ts"]).toMatch(sha256Hex);
    expect(first.keys["a.test.ts"]).not.toBe(first.keys["b.test.ts"]);
    expect(second.keys).toEqual(first.keys);
    expect(first.stderr).toContain("a.test.ts:");
    expect(first.stderr).toContain("b.test.ts:");
    expect(second.stderr).toContain(" 2 pass");
    expect(second.exitCode).toBe(0);
  });

  test("changes when the test file changes", async () => {
    using dir = tempDir("test-cache-self", fixture);
    const before = await run(String(dir));
    writeFileSync(join(String(dir), "a.test.ts"), fixture["a.test.ts"] + "\n// edited\n");
    const after = await run(String(dir));

    expect(after.keys["a.test.ts"]).toMatch(sha256Hex);
    expect(after.keys["a.test.ts"]).not.toBe(before.keys["a.test.ts"]);
    expect(after.keys["b.test.ts"]).toBe(before.keys["b.test.ts"]);
    expect(after.exitCode).toBe(0);
  });

  test("changes when a direct import changes", async () => {
    using dir = tempDir("test-cache-direct", fixture);
    const before = await run(String(dir));
    writeFileSync(join(String(dir), "lib.ts"), fixture["lib.ts"] + "\n// edited\n");
    const after = await run(String(dir));

    expect(after.keys["a.test.ts"]).toMatch(sha256Hex);
    expect(after.keys["a.test.ts"]).not.toBe(before.keys["a.test.ts"]);
    expect(after.keys["b.test.ts"]).toBe(before.keys["b.test.ts"]);
    expect(after.exitCode).toBe(0);
  });

  test("changes when a transitive import changes", async () => {
    using dir = tempDir("test-cache-transitive", fixture);
    const before = await run(String(dir));
    writeFileSync(join(String(dir), "deep.ts"), `export const two = 2; // edited`);
    const after = await run(String(dir));

    expect(after.keys["a.test.ts"]).toMatch(sha256Hex);
    expect(after.keys["a.test.ts"]).not.toBe(before.keys["a.test.ts"]);
    expect(after.keys["b.test.ts"]).toBe(before.keys["b.test.ts"]);
    expect(after.exitCode).toBe(0);
  });

  test("does not change when an unrelated file changes or appears", async () => {
    using dir = tempDir("test-cache-unrelated", fixture);
    const before = await run(String(dir));
    writeFileSync(join(String(dir), "unrelated.ts"), `export const unrelated = 2;`);
    writeFileSync(join(String(dir), "new.ts"), `export const fresh = 1;`);
    const after = await run(String(dir));

    expect(before.keys["a.test.ts"]).toMatch(sha256Hex);
    expect(after.keys).toEqual(before.keys);
    expect(after.exitCode).toBe(0);
  });

  test("is the same for a copy of the project in another directory", async () => {
    using original = tempDir("test-cache-original", fixture);
    using elsewhere = tempDir("test-cache-copy", {});
    const copy = join(String(elsewhere), "nested", "project");
    cpSync(String(original), copy, { recursive: true });

    const [here, there] = await Promise.all([run(String(original)), run(copy)]);

    expect(here.keys["a.test.ts"]).toMatch(sha256Hex);
    expect(there.keys).toEqual(here.keys);
    expect(there.dir).not.toBe(here.dir);
    expect(there.exitCode).toBe(0);
  });

  test("changes with a flag that changes what runs", async () => {
    using dir = tempDir("test-cache-flag", fixture);
    const plain = await run(String(dir));
    const todo = await run(String(dir), ["--cache", "--todo"]);

    expect(todo.keys["a.test.ts"]).toMatch(sha256Hex);
    expect(todo.keys["a.test.ts"]).not.toBe(plain.keys["a.test.ts"]);
    expect(todo.keys["b.test.ts"]).not.toBe(plain.keys["b.test.ts"]);
    expect(todo.exitCode).toBe(0);
  });

  test("--changed narrows the files first: same keys, only for the files it keeps", async () => {
    using dir = tempDir("test-cache-changed", fixture);
    using config = tempDir("test-cache-gitconfig", { "empty.gitconfig": "" });
    const cwd = String(dir);
    const gitEnv = {
      ...bunEnv,
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_CONFIG_GLOBAL: join(String(config), "empty.gitconfig"),
    };
    for (const args of [
      ["init", "-q"],
      ["add", "-A"],
      [
        "-c",
        "user.name=Test",
        "-c",
        "user.email=test@example.com",
        "-c",
        "commit.gpgsign=false",
        "commit",
        "-q",
        "-m",
        "initial",
      ],
    ]) {
      const git = spawnSync({ cmd: ["git", ...args], cwd, env: gitEnv, stdout: "pipe", stderr: "pipe" });
      expect({ args, stderr: git.stderr.toString(), exitCode: git.exitCode }).toEqual({
        args,
        stderr: "",
        exitCode: 0,
      });
    }
    writeFileSync(join(cwd, "deep.ts"), `export const two = 2; // edited`);

    const all = await run(cwd, ["--cache"], gitEnv);
    const changed = await run(cwd, ["--cache", "--changed"], gitEnv);

    expect(all.keys["a.test.ts"]).toMatch(sha256Hex);
    expect(changed.keys).toEqual({ "a.test.ts": all.keys["a.test.ts"] });
    expect(changed.stderr).toContain(" 1 pass");
    expect(changed.exitCode).toBe(0);
  });

  test("a file that imports something missing has no key", async () => {
    using dir = tempDir("test-cache-broken", {
      "broken.test.ts": `
        import { test } from "bun:test";
        import "./missing";
        test("never runs", () => {});
      `,
    });
    const result = await run(String(dir));

    expect(result.keys).toEqual({ "broken.test.ts": "-" });
    expect(result.skips).toEqual({ "broken.test.ts": 'cannot resolve "./missing" from broken.test.ts' });
    expect(result.exitCode).toBe(1);
  });
});

describe.concurrent("bun test --cache configuration", () => {
  test("is off by default: no key is printed", async () => {
    using dir = tempDir("test-cache-off", fixture);
    const result = await run(String(dir), []);

    expect(result.keys).toEqual({});
    expect(result.dir).toBeUndefined();
    expect(result.stderr).not.toContain("cache key");
    expect(result.stderr).toContain(" 2 pass");
    expect(result.exitCode).toBe(0);
  });

  test("[test] cache = true turns it on, and --no-cache wins over it", async () => {
    using dir = tempDir("test-cache-bunfig-on", { ...fixture, "bunfig.toml": `[test]\ncache = true\n` });
    const fromBunfig = await run(String(dir), []);
    const fromFlag = await run(String(dir), ["--cache"]);
    const off = await run(String(dir), ["--no-cache"]);
    const offTwice = await run(String(dir), ["--cache", "--no-cache"]);

    expect(Object.keys(fromBunfig.keys).sort()).toEqual(["a.test.ts", "b.test.ts"]);
    expect(fromBunfig.keys["a.test.ts"]).toMatch(sha256Hex);
    expect(fromFlag.keys).toEqual(fromBunfig.keys);
    expect({ keys: off.keys, dir: off.dir }).toEqual({ keys: {}, dir: undefined });
    expect({ keys: offTwice.keys, dir: offTwice.dir }).toEqual({ keys: {}, dir: undefined });
    expect(off.stderr).toContain(" 2 pass");
    expect(off.exitCode).toBe(0);
  });

  test("--cache wins over [test] cache = false", async () => {
    using dir = tempDir("test-cache-bunfig-off", { ...fixture, "bunfig.toml": `[test]\ncache = false\n` });
    const fromBunfig = await run(String(dir), []);
    const fromFlag = await run(String(dir), ["--cache"]);

    expect(fromBunfig.keys).toEqual({});
    expect(Object.keys(fromFlag.keys).sort()).toEqual(["a.test.ts", "b.test.ts"]);
    expect(fromFlag.exitCode).toBe(0);
  });

  test("[test] cache must be a boolean", async () => {
    using dir = tempDir("test-cache-bunfig-bad", { ...fixture, "bunfig.toml": `[test]\ncache = "yes"\n` });
    const result = await run(String(dir), []);

    expect(result.stderr).toContain("expected boolean");
    expect(result.exitCode).toBe(1);
  });

  test("BUN_TEST_CACHE_DIR names the cache directory", async () => {
    using dir = tempDir("test-cache-dir", fixture);
    using cache = tempDir("test-cache-dir-target", {});
    const absolute = await run(String(dir), ["--cache"], { BUN_TEST_CACHE_DIR: join(String(cache), "results") });
    const relative = await run(String(dir), ["--cache"], { BUN_TEST_CACHE_DIR: "relative-cache" });

    expect(absolute.dir).toBe(join(String(cache), "results"));
    expect(relative.dir).toBe(join(String(dir), "relative-cache"));
    // Where results are kept is no input of a test.
    expect(relative.keys).toEqual(absolute.keys);
    expect(absolute.keys["a.test.ts"]).toMatch(sha256Hex);
    expect(absolute.exitCode).toBe(0);
  });

  test("without BUN_TEST_CACHE_DIR it is @test@ in Bun's cache directory", async () => {
    using dir = tempDir("test-cache-default-dir", fixture);
    using xdg = tempDir("test-cache-xdg", {});
    const result = await run(String(dir), ["--cache"], { BUN_TEST_CACHE_DIR: undefined!, XDG_CACHE_HOME: String(xdg) });

    expect(result.dir).toBe(join(String(xdg), "bun", "@test@"));
    expect(result.keys["a.test.ts"]).toMatch(sha256Hex);
    expect(result.exitCode).toBe(0);
  });

  test('BUN_TEST_CACHE_DIR="0" turns the cache off: files have no key and still run', async () => {
    using dir = tempDir("test-cache-dir-zero", fixture);
    const result = await run(String(dir), ["--cache"], { BUN_TEST_CACHE_DIR: "0" });

    expect(result.dir).toBe("-");
    expect(result.keys).toEqual({ "a.test.ts": "-", "b.test.ts": "-" });
    expect(result.stderr).toContain(" 2 pass");
    expect(result.exitCode).toBe(0);
  });
});

/** A test file that leaves a line in `ran.log` each time its test runs. */
const logged = (name: string, body = "expect(1).toBe(1);") => `
  import { test, expect } from "bun:test";
  import { appendFileSync } from "node:fs";
  test("${name}", () => {
    appendFileSync(import.meta.dir + "/ran.log", "${name}\\n");
    ${body}
  });
`;

const loggedFixture = {
  "a.test.ts": `
    import { test, expect } from "bun:test";
    import { appendFileSync } from "node:fs";
    import { twice } from "./lib";
    test("a", () => {
      appendFileSync(import.meta.dir + "/ran.log", "a\\n");
      expect(twice(2)).toBe(4);
    });
  `,
  "b.test.ts": logged("b"),
  "c.test.ts": logged("c"),
  "lib.ts": fixture["lib.ts"],
  "deep.ts": fixture["deep.ts"],
  "unrelated.ts": fixture["unrelated.ts"],
};

/** The tests that ran since the last call, in order. */
function takeRan(cwd: string): string[] {
  const log = join(cwd, "ran.log");
  if (!existsSync(log)) return [];
  const names = readFileSync(log, "utf8").split("\n").filter(Boolean);
  writeFileSync(log, "");
  return names;
}

/** Every file of the cache that holds a list or a result: path relative to the cache directory -> contents. */
function cacheFiles(cacheDir: string): Record<string, string> {
  if (!existsSync(cacheDir)) return {};
  const found: Record<string, string> = {};
  for (const name of readdirSync(cacheDir, { recursive: true }) as string[]) {
    const path = join(cacheDir, name);
    if (/^[0-9a-f]{64}$/.test(name.split(/[\\/]/).at(-1)!))
      found[name.replaceAll("\\", "/")] = readFileSync(path, "utf8");
  }
  return found;
}

/**
 * The key of the result that goes with `list`, the file that a test file's key names: a hash of that key and of
 * what the list says the test file read. Each field is hashed after its length.
 */
function resultKey(list: string): string {
  const hasher = new Bun.CryptoHasher("sha256");
  const count = (n: bigint) => {
    const bytes = Buffer.alloc(8);
    bytes.writeBigUInt64LE(n);
    hasher.update(bytes);
  };
  const field = (bytes: Buffer) => {
    count(BigInt(bytes.length));
    hasher.update(bytes);
  };
  field(Buffer.from("bun-test-cache result 1"));
  field(Buffer.from(/^key ([0-9a-f]{64})$/m.exec(list)![1], "hex"));
  for (const [, kind, state, name] of list.matchAll(/^input (\S+) (\S+) (\S+)$/gm)) {
    field(Buffer.from(kind));
    field(
      Buffer.from(
        name === "%" ? "" : name.replace(/%([0-9A-F]{2})/g, (_, hex) => String.fromCharCode(parseInt(hex, 16))),
        "latin1",
      ),
    );
    field(Buffer.from(state));
  }
  count(2n ** 64n - 2n);
  return hasher.digest("hex");
}

/** Where the result of the list at `listPath` is: both paths are relative to the cache directory. */
function resultPath(cacheDir: string, listPath: string): string {
  const key = resultKey(readFileSync(join(cacheDir, listPath), "utf8"));
  return `${listPath.split("/")[0]}/${key.slice(0, 2)}/${key}`;
}

/** Every stored result: path of its list (which has the key of the test file), relative to the cache directory -> contents. */
function entries(cacheDir: string): Record<string, string> {
  const files = cacheFiles(cacheDir);
  const found: Record<string, string> = {};
  for (const [path, text] of Object.entries(files)) {
    if (!text.startsWith("bun-test-cache-inputs ")) continue;
    const result = files[resultPath(cacheDir, path)];
    if (result !== undefined) found[path] = result;
  }
  return found;
}

/** An entry without what differs from one run to the next. */
const withoutTimes = (entry: string) =>
  entry.replace(/^elapsed_ns \d+$/m, "elapsed_ns <ns>").replace(/^(test \w+ \d+) \d+ /gm, "$1 <ns> ");

/** The lines the reporter printed for cached files, and the totals. */
function report(stderr: string) {
  const lines = stderr.split(/\r?\n/);
  return {
    cached: lines.filter(line => line.includes("(cached)") && !line.startsWith("Ran ")),
    totals: lines.filter(line => /^\s*\d+ (pass|skip|todo|fail|expect\(\) calls)$/.test(line)).map(line => line.trim()),
    ran: lines.find(line => line.startsWith("Ran "))?.replace(/ \[.*$/, ""),
  };
}

describe.concurrent("bun test --cache replay", () => {
  test("a second identical run executes nothing and reports the same totals", async () => {
    using dir = tempDir("test-cache-replay", loggedFixture);
    const cwd = String(dir);

    const first = await run(cwd);
    expect(takeRan(cwd).sort()).toEqual(["a", "b", "c"]);
    expect(report(first.stderr)).toEqual({
      cached: [],
      totals: ["3 pass", "0 fail", "3 expect() calls"],
      ran: "Ran 3 tests across 3 files.",
    });
    expect(first.exitCode).toBe(0);
    const stored = entries(join(cwd, ".test-cache"));
    expect(Object.keys(stored).sort()).toEqual(
      Object.values(first.keys)
        .map(key => `v3/${key.slice(0, 2)}/${key}`)
        .sort(),
    );

    const second = await run(cwd);
    expect(takeRan(cwd)).toEqual([]);
    expect(report(second.stderr)).toEqual({
      cached: ["a.test.ts (cached) 1 pass", "b.test.ts (cached) 1 pass", "c.test.ts (cached) 1 pass"],
      totals: ["3 pass", "0 fail", "3 expect() calls"],
      ran: "Ran 3 tests across 3 files (3 cached).",
    });
    expect(second.stderr).not.toContain("a.test.ts:");
    expect(second.keys).toEqual(first.keys);
    expect(entries(join(cwd, ".test-cache"))).toEqual(stored);
    expect(second.exitCode).toBe(0);
  });

  test("an entry says what it is for and what was counted", async () => {
    using dir = tempDir("test-cache-entry", {
      "sub/counts.test.ts": `
        import { test, expect } from "bun:test";
        test("one", () => { expect(1).toBe(1); expect(2).toBe(2); });
        test("two", () => {});
        test.skip("skipped", () => {});
        test.todo("later");
      `,
    });
    const cwd = String(dir);
    const first = await run(cwd);
    const key = first.keys["sub/counts.test.ts"];
    const stored = entries(join(cwd, ".test-cache"));

    expect(Object.keys(stored)).toEqual([`v3/${key.slice(0, 2)}/${key}`]);
    expect(withoutTimes(Object.values(stored)[0])).toBe(
      [
        "bun-test-cache-entry 3",
        `key ${resultPath(join(cwd, ".test-cache"), `v3/${key.slice(0, 2)}/${key}`)
          .split("/")
          .at(-1)}`,
        "file sub/counts.test.ts",
        "pass 2",
        "skip 1",
        "todo 1",
        "expectations 2",
        "filtered 0",
        "elapsed_ns <ns>",
        "lines 0",
        "test pass 2 <ns> 0 one",
        "test pass 0 <ns> 0 two",
        "test skip 0 <ns> 0 skipped",
        "test todo 0 <ns> 0 later",
        "end",
        "",
      ].join("\n"),
    );

    const second = await run(cwd);
    expect(report(second.stderr)).toEqual({
      cached: [join("sub", "counts.test.ts") + " (cached) 2 pass, 1 skip, 1 todo"],
      totals: ["2 pass", "1 skip", "1 todo", "0 fail", "2 expect() calls"],
      ran: "Ran 4 tests across 1 file (1 cached).",
    });
    expect(report(first.stderr).totals).toEqual(report(second.stderr).totals);
    expect(second.exitCode).toBe(0);
  });

  test("an edit runs only the files it reaches", async () => {
    using dir = tempDir("test-cache-edit", loggedFixture);
    const cwd = String(dir);
    await run(cwd);
    takeRan(cwd);

    writeFileSync(join(cwd, "b.test.ts"), loggedFixture["b.test.ts"] + "\n// edited\n");
    const afterTestFile = await run(cwd);
    expect(takeRan(cwd)).toEqual(["b"]);
    expect(report(afterTestFile.stderr)).toEqual({
      cached: ["a.test.ts (cached) 1 pass", "c.test.ts (cached) 1 pass"],
      totals: ["3 pass", "0 fail", "3 expect() calls"],
      ran: "Ran 3 tests across 3 files (2 cached).",
    });
    expect(afterTestFile.stderr).toContain("b.test.ts:");

    writeFileSync(join(cwd, "lib.ts"), loggedFixture["lib.ts"] + "\n// edited\n");
    await run(cwd);
    expect(takeRan(cwd)).toEqual(["a"]);

    writeFileSync(join(cwd, "deep.ts"), `export const two = 2; // edited`);
    await run(cwd);
    expect(takeRan(cwd)).toEqual(["a"]);

    writeFileSync(join(cwd, "unrelated.ts"), `export const unrelated = 2;`);
    writeFileSync(join(cwd, "new.ts"), `export const fresh = 1;`);
    const afterUnrelated = await run(cwd);
    expect(takeRan(cwd)).toEqual([]);
    expect(report(afterUnrelated.stderr).ran).toBe("Ran 3 tests across 3 files (3 cached).");
    expect(afterUnrelated.exitCode).toBe(0);
  });

  test("an edit that breaks a dependency is seen: the file runs and fails", async () => {
    using dir = tempDir("test-cache-break", loggedFixture);
    const cwd = String(dir);
    await run(cwd);
    takeRan(cwd);

    writeFileSync(join(cwd, "deep.ts"), `export const two = 3;`);
    const broken = await run(cwd);
    expect(takeRan(cwd)).toEqual(["a"]);
    expect(report(broken.stderr).totals).toEqual(["2 pass", "1 fail", "3 expect() calls"]);
    expect(broken.exitCode).toBe(1);
  });

  test("a failing file is never stored, and is stored once it passes", async () => {
    using dir = tempDir("test-cache-fail", {
      "good.test.ts": logged("good"),
      "bad.test.ts": logged("bad", "expect(1).toBe(2);"),
    });
    const cwd = String(dir);

    const first = await run(cwd);
    expect(takeRan(cwd).sort()).toEqual(["bad", "good"]);
    expect(first.exitCode).toBe(1);
    expect(Object.keys(entries(join(cwd, ".test-cache")))).toHaveLength(1);

    for (let i = 0; i < 2; i++) {
      const again = await run(cwd);
      expect(takeRan(cwd)).toEqual(["bad"]);
      expect(report(again.stderr)).toEqual({
        cached: ["good.test.ts (cached) 1 pass"],
        totals: ["1 pass", "1 fail", "2 expect() calls"],
        ran: "Ran 2 tests across 2 files (1 cached).",
      });
      expect(again.exitCode).toBe(1);
    }

    writeFileSync(join(cwd, "bad.test.ts"), logged("bad"));
    const fixed = await run(cwd);
    expect(takeRan(cwd)).toEqual(["bad"]);
    expect(report(fixed.stderr).cached).toEqual(["good.test.ts (cached) 1 pass"]);
    expect(fixed.exitCode).toBe(0);

    const cached = await run(cwd);
    expect(takeRan(cwd)).toEqual([]);
    expect(report(cached.stderr).ran).toBe("Ran 2 tests across 2 files (2 cached).");
    expect(cached.exitCode).toBe(0);
  });

  test("a file that fails to load is not stored", async () => {
    using dir = tempDir("test-cache-load", {
      "throws.test.ts": `
        import { test } from "bun:test";
        test("never fails by itself", () => {});
        throw new Error("at the top level");
      `,
    });
    const cwd = String(dir);
    for (let i = 0; i < 2; i++) {
      const result = await run(cwd);
      expect(result.stderr).toContain("at the top level");
      expect(report(result.stderr).cached).toEqual([]);
      expect(result.exitCode).toBe(1);
    }
    expect(entries(join(cwd, ".test-cache"))).toEqual({});
  });

  test("a copy of the project elsewhere is served from the same cache directory", async () => {
    using original = tempDir("test-cache-shared", loggedFixture);
    using elsewhere = tempDir("test-cache-shared-copy", {});
    using cache = tempDir("test-cache-shared-dir", {});
    const copy = join(String(elsewhere), "nested", "project");
    cpSync(String(original), copy, { recursive: true });
    const env = { BUN_TEST_CACHE_DIR: String(cache) };

    const here = await run(String(original), ["--cache"], env);
    expect(takeRan(String(original)).sort()).toEqual(["a", "b", "c"]);
    const there = await run(copy, ["--cache"], env);

    expect(takeRan(copy)).toEqual([]);
    expect(there.keys).toEqual(here.keys);
    expect(report(there.stderr).ran).toBe("Ran 3 tests across 3 files (3 cached).");
    expect(there.exitCode).toBe(0);
  });

  test("a result is only for the flags it ran with", async () => {
    using dir = tempDir("test-cache-pattern", {
      "names.test.ts": `
        import { test } from "bun:test";
        import { appendFileSync } from "node:fs";
        for (const name of ["alpha", "beta"]) test(name, () => appendFileSync(import.meta.dir + "/ran.log", name + "\\n"));
      `,
    });
    const cwd = String(dir);

    await run(cwd);
    expect(takeRan(cwd)).toEqual(["alpha", "beta"]);

    const alpha = await run(cwd, ["--cache", "-t", "alpha"]);
    expect(takeRan(cwd)).toEqual(["alpha"]);
    expect(report(alpha.stderr).cached).toEqual([]);

    const beta = await run(cwd, ["--cache", "-t", "beta"]);
    expect(takeRan(cwd)).toEqual(["beta"]);
    expect(report(beta.stderr).cached).toEqual([]);

    const alphaAgain = await run(cwd, ["--cache", "-t", "alpha"]);
    expect(takeRan(cwd)).toEqual([]);
    expect(alphaAgain.stderr).toContain("names.test.ts (cached) 1 pass");
    expect(alphaAgain.stderr).toContain("1 filtered out");
    expect(alphaAgain.stderr).toContain("Ran 1 test across 1 file (1 cached).");
    expect(alpha.stderr).toContain("1 filtered out");

    const timeout = await run(cwd, ["--cache", "--timeout", "4321"]);
    expect(takeRan(cwd)).toEqual(["alpha", "beta"]);
    expect(timeout.exitCode).toBe(0);

    // A `--parallel` worker does not get the first two: `flags_for_test_cache`.
    for (const flag of ["--expose-gc", "--tls-min-v1.3", "--no-deprecation"]) {
      await run(cwd, ["--cache", flag]);
      expect({ flag, ran: takeRan(cwd) }).toEqual({ flag, ran: ["alpha", "beta"] });
    }

    const plain = await run(cwd);
    expect(takeRan(cwd)).toEqual([]);
    expect(plain.exitCode).toBe(0);
  });

  test("a pattern that matches no test is an error every time", async () => {
    using dir = tempDir("test-cache-no-match", { "b.test.ts": logged("b") });
    const cwd = String(dir);
    for (let i = 0; i < 2; i++) {
      const result = await run(cwd, ["--cache", "-t", "nothing has this name"]);
      expect(result.stderr).toContain("matched 0 tests");
      expect(result.exitCode).toBe(1);
    }
    expect(entries(join(cwd, ".test-cache"))).toEqual({});
  });

  test.each([
    ["garbage", () => "not an entry"],
    ["empty", () => ""],
    ["cut short", (entry: string) => entry.replace(/end\n$/, "")],
    ["of another format", (entry: string) => entry.replace("bun-test-cache-entry 3", "bun-test-cache-entry 1")],
    ["of another key", (entry: string) => entry.replace(/^key ../m, "key zz")],
    ["without a count", (entry: string) => entry.replace(/^pass \d+\n/m, "")],
    ["with a count that is no number", (entry: string) => entry.replace(/^pass \d+$/m, "pass many")],
    ["with a count above u32", (entry: string) => entry.replace(/^pass \d+$/m, "pass 4294967296")],
    ["with a count that would overflow the totals", (entry: string) => entry.replace(/^pass \d+$/m, "pass 4294967295")],
    ["without one of its tests", (entry: string) => entry.replace(/^test pass .*\n/m, "")],
    ["with a test too many", (entry: string) => entry.replace(/^(test pass .*\n)/m, "$1$1")],
    ["with a test that ended otherwise", (entry: string) => entry.replace(/^test pass /m, "test fail ")],
    ["with a test that has no name", (entry: string) => entry.replace(/^(test pass \d+ \d+ \d+) .*$/m, "$1")],
    ["with a test name that is cut", (entry: string) => entry.replace(/^(test pass .*)$/m, "$1%4")],
    [
      "with counts that add up to too much",
      (entry: string) => entry.replace(/^pass \d+$/m, "pass 1500000000").replace(/^skip \d+$/m, "skip 1500000000"),
    ],
  ])("an entry that is %s is a miss and is written again", async (_, corrupt) => {
    using dir = tempDir("test-cache-corrupt", loggedFixture);
    const cwd = String(dir);
    const cacheDir = join(cwd, ".test-cache");
    const first = await run(cwd);
    takeRan(cwd);
    const stored = entries(cacheDir);
    const key = first.keys["b.test.ts"];
    const path = `v3/${key.slice(0, 2)}/${key}`;
    writeFileSync(join(cacheDir, resultPath(cacheDir, path)), corrupt(stored[path]));

    const second = await run(cwd);
    expect(takeRan(cwd)).toEqual(["b"]);
    expect(second.misses).toEqual({ "b.test.ts": "the entry is not valid" });
    expect(report(second.stderr)).toEqual({
      cached: ["a.test.ts (cached) 1 pass", "c.test.ts (cached) 1 pass"],
      totals: ["3 pass", "0 fail", "3 expect() calls"],
      ran: "Ran 3 tests across 3 files (2 cached).",
    });
    expect(second.exitCode).toBe(0);
    expect(withoutTimes(entries(cacheDir)[path])).toBe(withoutTimes(stored[path]));

    const third = await run(cwd);
    expect(takeRan(cwd)).toEqual([]);
    expect(third.exitCode).toBe(0);
  });

  test("--dots prints nothing for a cached file but counts it", async () => {
    using dir = tempDir("test-cache-dots", loggedFixture);
    const cwd = String(dir);
    await run(cwd);
    takeRan(cwd);
    const dots = await run(cwd, ["--cache", "--dots"]);

    expect(takeRan(cwd)).toEqual([]);
    expect(report(dots.stderr)).toEqual({
      cached: [],
      totals: ["3 pass", "0 fail", "3 expect() calls"],
      ran: "Ran 3 tests across 3 files (3 cached).",
    });
    expect(dots.exitCode).toBe(0);
  });

  test("a cache directory that cannot be written is a warning, not a failure", async () => {
    using dir = tempDir("test-cache-unwritable", { ...loggedFixture, "a-file": "" });
    const cwd = String(dir);
    const env = { BUN_TEST_CACHE_DIR: join(cwd, "a-file", "cache") };
    for (let i = 0; i < 2; i++) {
      const result = await run(cwd, ["--cache"], env);
      expect(takeRan(cwd).sort()).toEqual(["a", "b", "c"]);
      expect(result.stderr.match(/test cache: results are not stored/g)).toHaveLength(1);
      expect(report(result.stderr).ran).toBe("Ran 3 tests across 3 files.");
      expect(result.exitCode).toBe(0);
    }
  });
});

describe.concurrent("bun test --cache and what a result depends on", () => {
  test("preload hooks run for the files that run, and not at all when every file is cached", async () => {
    using dir = tempDir("test-cache-preload", {
      ...loggedFixture,
      "preload.ts": `
        import { beforeAll, afterAll, beforeEach } from "bun:test";
        import { appendFileSync } from "node:fs";
        const log = (line: string) => appendFileSync(import.meta.dir + "/ran.log", line + "\\n");
        log("preload");
        beforeAll(() => log("beforeAll"));
        beforeEach(() => log("beforeEach"));
        afterAll(() => log("afterAll"));
      `,
    });
    const cwd = String(dir);
    const args = ["--cache", "--preload", "./preload.ts"];

    const first = await run(cwd, args);
    expect(takeRan(cwd)).toEqual([
      "preload",
      "beforeAll",
      "beforeEach",
      "a",
      "beforeEach",
      "b",
      "beforeEach",
      "c",
      "afterAll",
    ]);
    expect(first.exitCode).toBe(0);

    // The last file is cached: the hooks of the end of the run still run, after the last file that runs.
    writeFileSync(join(cwd, "a.test.ts"), loggedFixture["a.test.ts"] + "\n// edited\n");
    const some = await run(cwd, args);
    expect(takeRan(cwd)).toEqual(["preload", "beforeAll", "beforeEach", "a", "afterAll"]);
    expect(report(some.stderr).ran).toBe("Ran 3 tests across 3 files (2 cached).");
    expect(some.exitCode).toBe(0);

    const none = await run(cwd, args);
    expect(takeRan(cwd)).toEqual([]);
    expect(report(none.stderr).ran).toBe("Ran 3 tests across 3 files (3 cached).");
    expect(none.exitCode).toBe(0);

    // Under --isolate each file that runs gets the hooks, and a cached one does not.
    const isolated = [...args, "--isolate"];
    await run(cwd, isolated);
    expect(takeRan(cwd).filter(line => line === "beforeAll" || line === "afterAll")).toHaveLength(6);
    writeFileSync(join(cwd, "b.test.ts"), loggedFixture["b.test.ts"] + "\n// edited\n");
    await run(cwd, isolated);
    expect(takeRan(cwd)).toEqual(["preload", "beforeAll", "beforeEach", "b", "afterAll"]);
  });

  test("--bail stops at a failure after cached files, and what did not run is not stored", async () => {
    using dir = tempDir("test-cache-bail", {
      "a.test.ts": logged("a"),
      "b.test.ts": logged("b", "expect(1).toBe(2);"),
      "c.test.ts": logged("c"),
    });
    const cwd = String(dir);

    const first = await run(cwd, ["--cache", "--bail"]);
    expect(takeRan(cwd)).toEqual(["a", "b"]);
    expect(first.stderr).toContain("Bailed out after 1 failure");
    expect(first.exitCode).toBe(1);
    expect(Object.keys(entries(join(cwd, ".test-cache")))).toEqual([
      `v3/${first.keys["a.test.ts"].slice(0, 2)}/${first.keys["a.test.ts"]}`,
    ]);

    const second = await run(cwd, ["--cache", "--bail"]);
    expect(takeRan(cwd)).toEqual(["b"]);
    expect(second.stderr).toContain("a.test.ts (cached) 1 pass");
    expect(second.stderr).toContain("Ran 2 tests across 2 files (1 cached).");
    expect(second.stderr).toContain("Bailed out after 1 failure");
    expect(second.exitCode).toBe(1);

    const third = await run(cwd);
    expect(takeRan(cwd)).toEqual(["b", "c"]);
    expect(third.exitCode).toBe(1);
  });

  test("a snapshot file is part of the key of its test file", async () => {
    using dir = tempDir("test-cache-snapshot", {
      "snap.test.ts": logged("snap", `expect({ a: 1 }).toMatchSnapshot();`),
      "b.test.ts": logged("b"),
    });
    const cwd = String(dir);
    const snapshot = join(cwd, "__snapshots__", "snap.test.ts.snap");
    // Writes the snapshot: bunEnv has CI set, where that needs --update-snapshots.
    await run(cwd, ["--cache", "--update-snapshots"]);
    takeRan(cwd);
    const written = readFileSync(snapshot, "utf8");
    expect(written).toContain('"a": 1');

    const stores = await run(cwd);
    expect(takeRan(cwd).sort()).toEqual(["b", "snap"]);
    expect(stores.unstored).toEqual({});
    const cached = await run(cwd);
    expect(takeRan(cwd)).toEqual([]);
    expect(report(cached.stderr).cached).toEqual(["b.test.ts (cached) 1 pass", "snap.test.ts (cached) 1 pass"]);
    expect(cached.keys).toEqual(stores.keys);

    // What the test compares with is no longer what it passed against.
    writeFileSync(snapshot, written.replace('"a": 1', '"a": 2'));
    const mismatch = await run(cwd);
    expect(takeRan(cwd)).toEqual(["snap"]);
    expect(mismatch.keys["snap.test.ts"]).not.toBe(stores.keys["snap.test.ts"]);
    expect(mismatch.keys["b.test.ts"]).toBe(stores.keys["b.test.ts"]);
    expect(mismatch.exitCode).toBe(1);

    writeFileSync(snapshot, written);
    const restored = await run(cwd);
    expect(takeRan(cwd)).toEqual([]);
    expect(restored.exitCode).toBe(0);

    // Without the file the test fails where a snapshot may not be created, and would write one elsewhere.
    rmSync(snapshot);
    const missing = await run(cwd);
    expect(takeRan(cwd)).toEqual(["snap"]);
    expect(missing.keys["snap.test.ts"]).not.toBe(stores.keys["snap.test.ts"]);
    expect(missing.exitCode).toBe(1);
  });

  test("a run that writes a snapshot is not stored: the next one is", async () => {
    using dir = tempDir("test-cache-snapshot-new", {
      "snap.test.ts": logged("snap", `expect({ a: 1 }).toMatchSnapshot();`),
    });
    const cwd = String(dir);
    const env = { CI: "false", GITHUB_ACTIONS: undefined };

    const writes = await run(cwd, ["--cache"], env);
    expect(takeRan(cwd)).toEqual(["snap"]);
    expect(writes.unstored).toEqual({ "snap.test.ts": "a snapshot was written" });
    expect(entries(join(cwd, ".test-cache"))).toEqual({});
    expect(writes.exitCode).toBe(0);

    const stores = await run(cwd, ["--cache"], env);
    expect(takeRan(cwd)).toEqual(["snap"]);
    expect(stores.keys["snap.test.ts"]).not.toBe(writes.keys["snap.test.ts"]);
    expect(stores.unstored).toEqual({});
    const cached = await run(cwd, ["--cache"], env);
    expect(takeRan(cwd)).toEqual([]);
    expect(cached.exitCode).toBe(0);
  });

  test("a file that calls toMatchFileSnapshot() runs every time", async () => {
    using dir = tempDir("test-cache-file-snapshot", {
      "file.test.ts": logged(
        "file",
        `await expect("text").toMatchFileSnapshot(import.meta.dir + "/saved.txt");`,
      ).replace("() => {", "async () => {"),
      "saved.txt": "text",
      "b.test.ts": logged("b"),
    });
    const cwd = String(dir);
    const first = await run(cwd);
    expect(takeRan(cwd).sort()).toEqual(["b", "file"]);
    expect(first.unstored).toEqual({ "file.test.ts": "toMatchFileSnapshot() reads a file that is not in the key" });
    const second = await run(cwd);
    expect(takeRan(cwd)).toEqual(["file"]);
    expect(report(second.stderr).cached).toEqual(["b.test.ts (cached) 1 pass"]);
    expect(second.exitCode).toBe(0);
  });

  test("a file with inline snapshots is cached once they are written", async () => {
    using dir = tempDir("test-cache-inline", {
      "inline.test.ts": logged("inline", `expect({ a: 1 }).toMatchInlineSnapshot();`),
    });
    const cwd = String(dir);
    // The run writes the snapshot into the test file, so the key it ran under is of a file that is gone.
    const writes = await run(cwd, ["--cache"], { CI: "false", GITHUB_ACTIONS: undefined! });
    expect(takeRan(cwd)).toEqual(["inline"]);
    expect(readFileSync(join(cwd, "inline.test.ts"), "utf8")).toContain("toMatchInlineSnapshot(`");
    expect(entries(join(cwd, ".test-cache"))).toEqual({});
    expect(writes.exitCode).toBe(0);

    await run(cwd);
    expect(takeRan(cwd)).toEqual(["inline"]);
    const cached = await run(cwd);
    expect(takeRan(cwd)).toEqual([]);
    expect(cached.stderr).toContain("inline.test.ts (cached) 1 pass");
    expect(cached.exitCode).toBe(0);
  });

  test("describe.shuffle is cached only under a seed that was given", async () => {
    using dir = tempDir("test-cache-shuffle", {
      "shuffled.test.ts": `
        import { describe, test } from "bun:test";
        import { appendFileSync } from "node:fs";
        describe.shuffle("shuffled", () => {
          for (const name of ["one", "two", "three"]) test(name, () => appendFileSync(import.meta.dir + "/ran.log", name + "\\n"));
        });
      `,
    });
    const cwd = String(dir);
    for (let i = 0; i < 2; i++) {
      const drawn = await run(cwd);
      expect(takeRan(cwd)).toHaveLength(3);
      expect(report(drawn.stderr).cached).toEqual([]);
      expect(drawn.exitCode).toBe(0);
    }
    expect(entries(join(cwd, ".test-cache"))).toEqual({});

    await run(cwd, ["--cache", "--seed=7"]);
    expect(takeRan(cwd)).toHaveLength(3);
    const given = await run(cwd, ["--cache", "--seed=7"]);
    expect(takeRan(cwd)).toEqual([]);
    expect(given.stderr).toContain("shuffled.test.ts (cached) 3 pass");
    await run(cwd, ["--cache", "--seed=8"]);
    expect(takeRan(cwd)).toHaveLength(3);
  });
});

describe.concurrent("bun test --cache bypass", () => {
  test.each([
    ["--coverage", ["--coverage", "--coverage-reporter=lcov", "--coverage-dir=coverage"]],
    ["--update-snapshots", ["--update-snapshots"]],
    ["--update-snapshots", ["-u"]],
    ["--rerun-each", ["--rerun-each=2"]],
    ["--randomize", ["--randomize"]],
    ["--cpu-prof", ["--cpu-prof", "--cpu-prof-dir=profiles"]],
    ["--cpu-prof", ["--heap-prof", "--heap-prof-dir=profiles"]],
  ])("%s: %j runs every file and leaves the cache alone", async (reason, flags) => {
    using dir = tempDir("test-cache-bypass", loggedFixture);
    const cwd = String(dir);
    const cacheDir = join(cwd, ".test-cache");
    const repeats = flags[0].startsWith("--rerun-each") ? 2 : 1;
    const everything = ["a", "b", "c"].flatMap(name => Array(repeats).fill(name));

    const fresh = await run(cwd, ["--cache", ...flags]);
    expect(takeRan(cwd).sort()).toEqual(everything);
    expect(fresh.stderr).toContain(`cache bypass ${reason}`);
    expect(fresh.keys).toEqual({});
    expect(existsSync(cacheDir)).toBe(false);
    expect(fresh.exitCode).toBe(0);

    await run(cwd);
    takeRan(cwd);
    const stored = entries(cacheDir);
    expect(Object.keys(stored)).toHaveLength(3);

    const bypassed = await run(cwd, ["--cache", ...flags]);
    expect(takeRan(cwd).sort()).toEqual(everything);
    expect(bypassed.stderr).not.toContain("(cached)");
    expect(entries(cacheDir)).toEqual(stored);
    expect(bypassed.exitCode).toBe(0);

    // The same run without --cache prints the same, save for the times.
    const without = await run(cwd, flags);
    const lines = (stderr: string) =>
      stderr
        .split(/\r?\n/)
        .filter(line => !line.startsWith("cache bypass ") && !line.includes("--seed=") && !/^\s*(PID|\d+):/.test(line))
        .map(line => line.replace(/\[[\d.]+m?s\]/g, "[time]"));
    if (reason !== "--randomize" && reason !== "--cpu-prof")
      expect(lines(bypassed.stderr)).toEqual(lines(without.stderr));
  });

  test("--inspect runs every file and leaves the cache alone", async () => {
    using dir = tempDir("test-cache-bypass-inspect", loggedFixture);
    const cwd = String(dir);
    const cacheDir = join(cwd, ".test-cache");
    const flags = ["--cache", "--inspect=127.0.0.1:0"];

    const fresh = await run(cwd, flags);
    expect(takeRan(cwd).sort()).toEqual(["a", "b", "c"]);
    expect(fresh.stderr).toContain("cache bypass --inspect");
    expect(fresh.keys).toEqual({});
    expect(existsSync(cacheDir)).toBe(false);
    expect(fresh.exitCode).toBe(0);

    await run(cwd);
    takeRan(cwd);
    const stored = entries(cacheDir);
    expect(Object.keys(stored)).toHaveLength(3);

    const bypassed = await run(cwd, flags);
    expect(takeRan(cwd).sort()).toEqual(["a", "b", "c"]);
    expect(bypassed.stderr).not.toContain("(cached)");
    expect(entries(cacheDir)).toEqual(stored);
    expect(bypassed.exitCode).toBe(0);
  });

  test("--hot runs every file and leaves the cache alone", async () => {
    using dir = tempDir("test-cache-bypass-hot", loggedFixture);
    const cwd = String(dir);
    const cacheDir = join(cwd, ".test-cache");
    await run(cwd);
    takeRan(cwd);
    const stored = entries(cacheDir);
    expect(Object.keys(stored)).toHaveLength(3);

    await using proc = Bun.spawn({
      cmd: [bunExe(), "--hot", "test", "--cache"],
      cwd,
      env: { ...bunEnv, BUN_DEBUG_TEST_CACHE: "1", BUN_TEST_CACHE_DIR: cacheDir },
      stdout: "ignore",
      stderr: "pipe",
      stdin: "ignore",
    });
    // The process stays to watch: read until the run is over, or until it exits without saying so.
    let stderr = "";
    const decoder = new TextDecoder();
    for await (const chunk of proc.stderr) {
      stderr += decoder.decode(chunk, { stream: true });
      if (/^Ran \d+ tests? across/m.test(stderr)) break;
    }
    proc.kill();

    expect(stderr).toContain("cache bypass --hot");
    expect(report(stderr)).toEqual({
      cached: [],
      totals: ["3 pass", "0 fail", "3 expect() calls"],
      ran: "Ran 3 tests across 3 files.",
    });
    expect(takeRan(cwd).sort()).toEqual(["a", "b", "c"]);
    expect(entries(cacheDir)).toEqual(stored);
  });

  test("an explicit --seed with --randomize uses the cache", async () => {
    using dir = tempDir("test-cache-seed", loggedFixture);
    const cwd = String(dir);
    const args = ["--cache", "--randomize", "--seed=42"];
    await run(cwd, args);
    expect(takeRan(cwd).sort()).toEqual(["a", "b", "c"]);
    const second = await run(cwd, args);
    expect(takeRan(cwd)).toEqual([]);
    expect(report(second.stderr).ran).toBe("Ran 3 tests across 3 files (3 cached).");
    expect(second.exitCode).toBe(0);
  });

  test("with the cache off, nothing is read or created", async () => {
    using dir = tempDir("test-cache-untouched", { ...loggedFixture, "bunfig.toml": `[test]\ncache = true\n` });
    const cwd = String(dir);
    const cacheDir = join(cwd, ".test-cache");

    const off = await run(cwd, ["--no-cache"]);
    expect(takeRan(cwd).sort()).toEqual(["a", "b", "c"]);
    expect(existsSync(cacheDir)).toBe(false);
    expect(off.exitCode).toBe(0);

    await run(cwd, []);
    takeRan(cwd);
    const stored = entries(cacheDir);
    expect(Object.keys(stored)).toHaveLength(3);

    const offAgain = await run(cwd, ["--no-cache"]);
    expect(takeRan(cwd).sort()).toEqual(["a", "b", "c"]);
    expect(report(offAgain.stderr)).toEqual({
      cached: [],
      totals: ["3 pass", "0 fail", "3 expect() calls"],
      ran: "Ran 3 tests across 3 files.",
    });
    expect(entries(cacheDir)).toEqual(stored);
    expect(offAgain.exitCode).toBe(0);
  });

  test("without --cache or bunfig, no cache directory appears", async () => {
    using dir = tempDir("test-cache-default-off", loggedFixture);
    const cwd = String(dir);
    const result = await run(cwd, []);
    expect(takeRan(cwd).sort()).toEqual(["a", "b", "c"]);
    expect(existsSync(join(cwd, ".test-cache"))).toBe(false);
    expect(report(result.stderr).ran).toBe("Ran 3 tests across 3 files.");
    expect(result.exitCode).toBe(0);
  });
});

/**
 * Stores the results of `cwd`, checks that the same run again executes nothing, and returns the run that
 * follows `change`: whatever its log says ran did so because of the change.
 */
async function runAfter(
  cwd: string,
  change: () => void,
  args: string[] = ["--cache"],
  env: Record<string, string | undefined> = {},
  envAfter: Record<string, string | undefined> = env,
): Promise<Run & { ran: string[]; before: Run }> {
  const before = await run(cwd, args, env);
  expect({ unstored: before.unstored, skips: before.skips, exitCode: before.exitCode }).toEqual({
    unstored: {},
    skips: {},
    exitCode: 0,
  });
  takeRan(cwd);
  const same = await run(cwd, args, env);
  expect({ ran: takeRan(cwd), keys: same.keys }).toEqual({ ran: [], keys: before.keys });
  change();
  const after = await run(cwd, args, envAfter);
  return { ...after, ran: takeRan(cwd).sort(), before };
}

const edit = (path: string, change: (text: string) => string) =>
  writeFileSync(path, change(readFileSync(path, "utf8")));

/** `a.test.ts` imports the package `dep` from node_modules; `b.test.ts` imports nothing. */
const withPackage = {
  "a.test.ts": `
    import { test, expect } from "bun:test";
    import { appendFileSync } from "node:fs";
    import { one } from "dep";
    test("a", () => {
      appendFileSync(import.meta.dir + "/ran.log", "a\\n");
      expect(one).toBe(1);
    });
  `,
  "b.test.ts": logged("b"),
  "package.json": JSON.stringify({ name: "project", dependencies: { dep: "1.0.0" } }),
  "node_modules/dep/package.json": JSON.stringify({ name: "dep", version: "1.0.0", main: "index.js" }),
  "node_modules/dep/index.js": `exports.one = 1;`,
};

describe.concurrent("bun test --cache and packages", () => {
  test.each(["bun.lock", "bun.lockb", "package-lock.json", "yarn.lock", "pnpm-lock.yaml"])(
    "a change to %s runs every file again",
    async lockfile => {
      using dir = tempDir("test-cache-lockfile", { ...withPackage, [lockfile]: "# dep 1.0.0\n" });
      const cwd = String(dir);
      const after = await runAfter(cwd, () => writeFileSync(join(cwd, lockfile), "# dep 1.0.1\n"));

      expect(after.ran).toEqual(["a", "b"]);
      const why = `no entry: ${lockfile} changed`;
      expect(after.misses).toEqual({ "a.test.ts": why, "b.test.ts": why });
      expect(after.exitCode).toBe(0);
    },
  );

  test("the lockfile is the one of the nearest directory above that has any", async () => {
    using dir = tempDir("test-cache-lockfile-above", {
      "bun.lock": "# root\n",
      "packages/app/b.test.ts": logged("b"),
      "packages/app/package.json": JSON.stringify({ name: "app" }),
    });
    const cwd = join(String(dir), "packages", "app");
    const after = await runAfter(cwd, () => writeFileSync(join(String(dir), "bun.lock"), "# root, edited\n"));

    expect(after.ran).toEqual(["b"]);
    expect(after.exitCode).toBe(0);
  });

  test("without a lockfile, a file that imports a package is not cached", async () => {
    using dir = tempDir("test-cache-no-lockfile", withPackage);
    const cwd = String(dir);
    for (let i = 0; i < 2; i++) {
      const result = await run(cwd);
      expect(result.keys["a.test.ts"]).toBe("-");
      expect(result.keys["b.test.ts"]).toMatch(sha256Hex);
      expect(result.skips).toEqual({ "a.test.ts": 'a.test.ts imports "dep" and there is no lockfile' });
      expect(takeRan(cwd).sort()).toEqual(i === 0 ? ["a", "b"] : ["a"]);
      expect(result.exitCode).toBe(0);
    }

    // The lockfile says which "dep" it is.
    writeFileSync(join(cwd, "bun.lock"), "# dep 1.0.0\n");
    await run(cwd);
    takeRan(cwd);
    const cached = await run(cwd);
    expect(takeRan(cwd)).toEqual([]);
    expect(cached.skips).toEqual({});
    expect(cached.exitCode).toBe(0);
  });

  test("without a lockfile, a file that imports what the test runner itself stands in for is cached", async () => {
    const body = (name: string) => `test("${name}", () => {
      require("node:fs").appendFileSync(import.meta.dir + "/ran.log", "${name}\\n");
      expect(1).toBe(1);
    });`;
    using dir = tempDir("test-cache-no-lockfile-runner", {
      "package.json": JSON.stringify({ name: "project" }),
      "vitest.test.ts": `import { test, expect } from "vitest";\n${body("vitest")}`,
      "jest.test.ts": `import { test, expect } from "@jest/globals";\n${body("jest")}`,
      "required.test.ts": `const { test, expect } = require("vitest");\n${body("required")}`,
      // `assert` and `should` of "vitest" are imported from the package "chai".
      "chai.test.ts": `import { test, expect, assert } from "vitest";\nassert.ok(true);\n${body("chai")}`,
      // Not what the runner stands in for: a path in the package.
      "config.test.ts": `import { test, expect } from "bun:test";\nimport "vitest/config";\n${body("config")}`,
      "node_modules/chai/package.json": JSON.stringify({ name: "chai", version: "1.0.0", main: "index.js" }),
      "node_modules/chai/index.js": `exports.assert = { ok() {} };`,
      "node_modules/vitest/package.json": JSON.stringify({ name: "vitest", version: "1.0.0", main: "index.js" }),
      "node_modules/vitest/index.js": `throw new Error("the package was loaded");`,
      "node_modules/vitest/config.js": ``,
    });
    const cwd = String(dir);
    const skips = {
      "chai.test.ts": 'chai.test.ts imports "chai" and there is no lockfile',
      "config.test.ts": 'config.test.ts imports "vitest/config" and there is no lockfile',
    };
    const first = await run(cwd);
    expect({ skips: first.skips, unstored: first.unstored }).toEqual({ skips, unstored: {} });
    expect(takeRan(cwd).sort()).toEqual(["chai", "config", "jest", "required", "vitest"]);
    expect(first.exitCode).toBe(0);

    const second = await run(cwd);
    expect(second.skips).toEqual(skips);
    expect(takeRan(cwd).sort()).toEqual(["chai", "config"]);
    expect(second.exitCode).toBe(0);
  });

  /** `packages/app` depends on the workspace package `shared`, which node_modules links to. */
  function workspace(cwd: string) {
    symlinkSync(join(cwd, "packages", "shared"), join(cwd, "node_modules", "shared"), "junction");
  }
  const workspaceFixture = {
    "package.json": JSON.stringify({ name: "root", workspaces: ["packages/*"] }),
    "node_modules/.keep": "",
    "packages/shared/package.json": JSON.stringify({ name: "shared", version: "1.0.0", module: "index.ts" }),
    "packages/shared/index.ts": `export { two } from "./impl";`,
    "packages/shared/impl.ts": `export const two = 2;`,
    "packages/shared/unused.ts": `export const unused = 0;`,
    "packages/app/package.json": JSON.stringify({ name: "app", dependencies: { shared: "workspace:*" } }),
    "packages/app/app.test.ts": `
      import { test, expect } from "bun:test";
      import { appendFileSync } from "node:fs";
      import { two } from "shared";
      test("app", () => {
        appendFileSync(import.meta.dir + "/../../ran.log", "app\\n");
        expect(two).toBe(2);
      });
    `,
    "packages/app/b.test.ts": `
      import { test } from "bun:test";
      import { appendFileSync } from "node:fs";
      test("b", () => appendFileSync(import.meta.dir + "/../../ran.log", "b\\n"));
    `,
  };

  test("a change to the source of a workspace package runs the files that import it", async () => {
    using dir = tempDir("test-cache-workspace", workspaceFixture);
    const cwd = String(dir);
    workspace(cwd);

    // No lockfile is needed: the package is source of the project, and its files are hashed.
    const after = await runAfter(cwd, () =>
      writeFileSync(join(cwd, "packages", "shared", "impl.ts"), `export const two = 2; // edited`),
    );
    expect(after.ran).toEqual(["app"]);
    expect(after.keys["packages/app/b.test.ts"]).toBe(after.before.keys["packages/app/b.test.ts"]);
    expect(after.exitCode).toBe(0);

    writeFileSync(join(cwd, "packages", "shared", "unused.ts"), `export const unused = 1;`);
    await run(cwd);
    expect(takeRan(cwd)).toEqual([]);

    // A change that breaks the package is seen.
    writeFileSync(join(cwd, "packages", "shared", "impl.ts"), `export const two = 3;`);
    const broken = await run(cwd);
    expect(takeRan(cwd)).toEqual(["app"]);
    expect(broken.exitCode).toBe(1);
  });

  test("a workspace package is followed from the directory of the package that runs the tests", async () => {
    using dir = tempDir("test-cache-workspace-app", workspaceFixture);
    workspace(String(dir));
    const cwd = join(String(dir), "packages", "app");
    const ranLog = () => {
      const names = takeRan(String(dir));
      return names.sort();
    };
    await run(cwd);
    ranLog();
    const cached = await run(cwd);
    expect(ranLog()).toEqual([]);
    expect(cached.skips).toEqual({});

    writeFileSync(join(String(dir), "packages", "shared", "impl.ts"), `export const two = 2; // edited`);
    const after = await run(cwd);
    expect(ranLog()).toEqual(["app"]);
    expect(after.exitCode).toBe(0);
  });

  test('a change to a file behind package.json "imports" or tsconfig "paths" runs the files that import it', async () => {
    using dir = tempDir("test-cache-aliases", {
      "package.json": JSON.stringify({ name: "project", imports: { "#util": "./src/util.ts" } }),
      "tsconfig.json": JSON.stringify({ compilerOptions: { paths: { "@/*": ["./src/*"] } } }),
      "src/util.ts": `export const util = 1;`,
      "src/aliased.ts": `export const aliased = 1;`,
      "a.test.ts": logged("a").replace("import { test", `import "#util";\n  import { test`),
      "b.test.ts": logged("b").replace("import { test", `import "@/aliased";\n  import { test`),
      "c.test.ts": logged("c"),
    });
    const cwd = String(dir);
    const subpath = await runAfter(cwd, () => writeFileSync(join(cwd, "src", "util.ts"), `export const util = 2;`));
    expect(subpath.ran).toEqual(["a"]);
    const paths = await runAfter(cwd, () => writeFileSync(join(cwd, "src", "aliased.ts"), `export const aliased = 2;`));
    expect(paths.ran).toEqual(["b"]);
    expect(paths.exitCode).toBe(0);
  });
});

describe.concurrent("bun test --cache and configuration files", () => {
  test("a change to bunfig.toml runs every file again", async () => {
    using dir = tempDir("test-cache-bunfig", { ...loggedFixture, "bunfig.toml": `[test]\ncache = true\n` });
    const cwd = String(dir);
    const after = await runAfter(
      cwd,
      () => writeFileSync(join(cwd, "bunfig.toml"), `[test]\ncache = true\ntimeout = 4000\n`),
      [],
    );
    expect(after.ran).toEqual(["a", "b", "c"]);
    expect(after.exitCode).toBe(0);
  });

  test("a bunfig.toml that appears runs every file again", async () => {
    using dir = tempDir("test-cache-bunfig-new", loggedFixture);
    const cwd = String(dir);
    const after = await runAfter(cwd, () => writeFileSync(join(cwd, "bunfig.toml"), `[test]\n`));
    expect(after.ran).toEqual(["a", "b", "c"]);
    expect(after.exitCode).toBe(0);
  });

  test("a change to the file that --config names runs every file again", async () => {
    using dir = tempDir("test-cache-config-flag", { ...loggedFixture, "ci.toml": `[test]\n` });
    const cwd = String(dir);
    const args = ["--cache", "--config=ci.toml"];
    const after = await runAfter(cwd, () => writeFileSync(join(cwd, "ci.toml"), `[test]\ntimeout = 4000\n`), args);
    expect(after.ran).toEqual(["a", "b", "c"]);
    expect(after.exitCode).toBe(0);
  });

  const configFixture = {
    "tsconfig.json": JSON.stringify({ extends: "./base.json" }),
    "base.json": JSON.stringify({ extends: "./configs/root.json", compilerOptions: {} }),
    "configs/root.json": JSON.stringify({ compilerOptions: {} }),
    "package.json": JSON.stringify({ name: "project" }),
    "a.test.ts": logged("a"),
    "nested/package.json": JSON.stringify({ name: "nested" }),
    "nested/tsconfig.json": JSON.stringify({ compilerOptions: {} }),
    "nested/b.test.ts": `
      import { test } from "bun:test";
      import { appendFileSync } from "node:fs";
      import "../other/c";
      test("b", () => appendFileSync(import.meta.dir + "/../ran.log", "b\\n"));
    `,
    "other/c.ts": `export {};`,
    "other/package.json": JSON.stringify({ name: "other" }),
    "elsewhere/package.json": JSON.stringify({ name: "elsewhere" }),
    "elsewhere/tsconfig.json": JSON.stringify({}),
  };

  test.each([
    ["tsconfig.json", { extends: "./base.json", compilerOptions: {} }, ["a", "b"]],
    ["base.json", { extends: "./configs/root.json" }, ["a", "b"]],
    ["configs/root.json", { compilerOptions: { jsx: "react" } }, ["a", "b"]],
    ["package.json", { name: "project", type: "module" }, ["a", "b"]],
    ["nested/tsconfig.json", { compilerOptions: { jsx: "react" } }, ["b"]],
    ["nested/package.json", { name: "nested", type: "module" }, ["b"]],
    // The directory of a module that a file imports counts as the file's own does.
    ["other/package.json", { name: "other", type: "module" }, ["b"]],
    ["other/jsconfig.json", {}, ["b"]],
    // Above no module of any test file.
    ["elsewhere/tsconfig.json", { compilerOptions: {} }, []],
    ["elsewhere/package.json", { name: "moved" }, []],
  ])("a change to %s runs the files it is a configuration of: %j -> %j", async (path, contents, runs) => {
    using dir = tempDir("test-cache-config-files", configFixture);
    const cwd = String(dir);
    const after = await runAfter(cwd, () => writeFileSync(join(cwd, path), JSON.stringify(contents)));
    expect(after.ran).toEqual(runs);
    expect(after.exitCode).toBe(0);
  });

  test("the JSX options of the working directory's tsconfig.json are an input of a test file outside it", async () => {
    using dir = tempDir("test-cache-tsconfig-of-cwd", {
      "bun.lock": JSON.stringify({ lockfileVersion: 1, workspaces: { "": { name: "root" } }, packages: {} }),
      "package.json": JSON.stringify({ name: "root" }),
      "app/tsconfig.json": JSON.stringify({ compilerOptions: { jsx: "react", jsxFactory: "one" } }),
      "other/a.test.tsx": `
        import { expect, test } from "bun:test";
        const one = () => 1, two = () => 2;
        test("a", () => expect(<div />).toBe(1));
      `,
    });
    const cwd = join(String(dir), "app");
    const args = ["--cache", "../other/a.test.tsx"];
    const env = { BUN_TEST_CACHE_DIR: join(String(dir), "cache") };
    expect((await run(cwd, args, env)).exitCode).toBe(0);
    const again = await run(cwd, args, env);
    expect(again.stderr).toContain("(1 cached)");
    writeFileSync(join(cwd, "tsconfig.json"), JSON.stringify({ compilerOptions: { jsx: "react", jsxFactory: "two" } }));
    const changed = await run(cwd, args, env);
    expect(changed.stderr).toContain("1 fail");
    expect(changed.exitCode).toBe(1);
  });

  test("a change to the file of --tsconfig-override, or to what it extends, runs every file again", async () => {
    using dir = tempDir("test-cache-tsconfig-override", {
      ...loggedFixture,
      "tsconfig.test.json": JSON.stringify({ extends: "./tsconfig.base.json" }),
      "tsconfig.base.json": JSON.stringify({ compilerOptions: {} }),
    });
    const cwd = String(dir);
    const args = ["--cache", "--tsconfig-override=tsconfig.test.json"];
    const own = await runAfter(
      cwd,
      () =>
        writeFileSync(
          join(cwd, "tsconfig.test.json"),
          JSON.stringify({ extends: "./tsconfig.base.json", compilerOptions: {} }),
        ),
      args,
    );
    expect(own.ran).toEqual(["a", "b", "c"]);
    const base = await runAfter(
      cwd,
      () => writeFileSync(join(cwd, "tsconfig.base.json"), JSON.stringify({ compilerOptions: { jsx: "react" } })),
      args,
    );
    expect(base.ran).toEqual(["a", "b", "c"]);
    expect(base.exitCode).toBe(0);
  });
});

describe.concurrent("bun test --cache and preloads", () => {
  const preloadFixture = {
    ...loggedFixture,
    "setup.ts": `import "./setup-helper";`,
    "setup-helper.ts": `globalThis.helped = true;`,
  };

  test.each([
    ["--preload", ["--cache", "--preload", "./setup.ts"], {}],
    ["[test] preload", ["--cache"], { "bunfig.toml": `[test]\npreload = ["./setup.ts"]\n` }],
  ])("a change to a file of %s, or to what it imports, runs every file again", async (_, args, files) => {
    using dir = tempDir("test-cache-preload-change", { ...preloadFixture, ...files });
    const cwd = String(dir);
    const own = await runAfter(
      cwd,
      () => writeFileSync(join(cwd, "setup.ts"), `import "./setup-helper"; // edited`),
      args,
    );
    expect(own.ran).toEqual(["a", "b", "c"]);
    const imported = await runAfter(
      cwd,
      () => writeFileSync(join(cwd, "setup-helper.ts"), `globalThis.helped = 1;`),
      args,
    );
    expect(imported.ran).toEqual(["a", "b", "c"]);
    const unrelated = await runAfter(
      cwd,
      () => writeFileSync(join(cwd, "unrelated.ts"), `export const unrelated = 3;`),
      args,
    );
    expect(unrelated.ran).toEqual([]);
    expect(unrelated.exitCode).toBe(0);
  });

  test("a preload that the cache cannot follow leaves every file uncached", async () => {
    using dir = tempDir("test-cache-preload-dynamic", {
      ...loggedFixture,
      "setup.ts": `const name = "./setup-helper"; await import(name);`,
      "setup-helper.ts": `globalThis.helped = true;`,
    });
    const cwd = String(dir);
    for (let i = 0; i < 2; i++) {
      const result = await run(cwd, ["--cache", "--preload", "./setup.ts"]);
      expect(takeRan(cwd).sort()).toEqual(["a", "b", "c"]);
      expect(result.keys).toEqual({ "a.test.ts": "-", "b.test.ts": "-", "c.test.ts": "-" });
      expect(result.skips["b.test.ts"]).toBe("import() or require() of a computed specifier in setup.ts");
      expect(result.exitCode).toBe(0);
    }
    expect(existsSync(join(cwd, ".test-cache"))).toBe(false);
  });
});

describe.concurrent("bun test --cache and the environment", () => {
  test.each([".env", ".env.test", ".env.local", ".env.test.local", ".env.production"])(
    "a change to %s, or its appearing, runs every file again",
    async name => {
      using dir = tempDir("test-cache-dotenv", loggedFixture);
      const cwd = String(dir);
      const appears = await runAfter(cwd, () => writeFileSync(join(cwd, name), "FROM_FILE=1\n"));
      expect(appears.ran).toEqual(["a", "b", "c"]);
      const changes = await runAfter(cwd, () => writeFileSync(join(cwd, name), "FROM_FILE=2\n"));
      expect(changes.ran).toEqual(["a", "b", "c"]);
      expect(changes.exitCode).toBe(0);
    },
  );

  test("a change to a file of --env-file runs every file again", async () => {
    using dir = tempDir("test-cache-env-file", {
      ...loggedFixture,
      "custom.env": "FROM_FILE=1\n",
      "other.env": "OTHER=1\n",
    });
    const cwd = String(dir);
    const args = ["--env-file=custom.env", "test", "--cache"];
    const viaRun = (env?: Record<string, string>) => runWith(cwd, args, env);
    await viaRun();
    takeRan(cwd);
    await viaRun();
    expect(takeRan(cwd)).toEqual([]);
    writeFileSync(join(cwd, "other.env"), "OTHER=2\n");
    await viaRun();
    expect(takeRan(cwd)).toEqual([]);
    writeFileSync(join(cwd, "custom.env"), "FROM_FILE=2\n");
    const after = await viaRun();
    expect(takeRan(cwd).sort()).toEqual(["a", "b", "c"]);
    expect(after.exitCode).toBe(0);
  });

  test.each([
    ["TZ", "UTC", "America/New_York"],
    ["NODE_ENV", "test", "production"],
    ["CI", "true", "false"],
    ["LANG", "C", "en_US.UTF-8"],
    ["LC_ALL", "C", "en_US.UTF-8"],
    ["FORCE_COLOR", "0", "1"],
    ["NO_COLOR", "1", "0"],
    ["NODE_PATH", "/nowhere", "/elsewhere"],
    ["BUN_CONFIG_VERBOSE_FETCH", "0", "false"],
  ])("%s is tracked: a change runs every file again", async (name, before, after) => {
    using dir = tempDir("test-cache-env-tracked", loggedFixture);
    const cwd = String(dir);
    const changed = await runAfter(cwd, () => {}, ["--cache"], { [name]: before }, { [name]: after });
    expect(changed.ran).toEqual(["a", "b", "c"]);
    expect(changed.exitCode).toBe(0);
  });

  // Bun's own clients read these where no hook sees it, so they are in every key.
  test.each([
    ["REDIS_URL", "redis://localhost:6379", "redis://localhost:6380"],
    ["VALKEY_URL", "valkey://localhost:6379", "valkey://localhost:6380"],
    ["S3_BUCKET", "one", "two"],
    ["S3_ENDPOINT", "http://localhost:9000", "http://localhost:9001"],
    ["AWS_REGION", "us-east-1", "eu-west-1"],
    ["HTTP_PROXY", "http://localhost:3128", "http://localhost:3129"],
    ["https_proxy", "http://localhost:3128", "http://localhost:3129"],
    ["ALL_PROXY", "http://localhost:3128", "http://localhost:3129"],
    ["NO_PROXY", "localhost", "localhost,example.com"],
    ["no_proxy", "localhost", "localhost,example.com"],
    ["SSL_CERT_FILE", "/nowhere/one.pem", "/nowhere/two.pem"],
  ])("%s, which a client of Bun reads natively, is tracked", async (name, before, after) => {
    using dir = tempDir("test-cache-env-native", loggedFixture);
    const cwd = String(dir);
    const changed = await runAfter(cwd, () => {}, ["--cache"], { [name]: before }, { [name]: after });
    expect(changed.ran).toEqual(["a", "b", "c"]);
    expect(changed.misses["b.test.ts"]).toBe(`no entry: env ${name} changed`);
    expect(changed.exitCode).toBe(0);
  });

  test("a tracked variable that is not set is not one that is set to anything", async () => {
    using dir = tempDir("test-cache-env-unset", loggedFixture);
    const cwd = String(dir);
    const unset = await runAfter(cwd, () => {}, ["--cache"], { TZ: "" }, { TZ: undefined });
    expect(unset.ran).toEqual(["a", "b", "c"]);
    expect(unset.exitCode).toBe(0);
  });

  // `Bun.s3` reads them, but a token that rotates says nothing of what a test talks to.
  test.each(["AWS_SESSION_TOKEN", "S3_SESSION_TOKEN"])("%s is not tracked: a new token does not miss", async name => {
    using dir = tempDir("test-cache-env-session-token", loggedFixture);
    const cwd = String(dir);
    const rotated = await runAfter(cwd, () => {}, ["--cache"], { [name]: "one" }, { [name]: "two" });
    expect(rotated.ran).toEqual([]);
    expect(rotated.keys).toEqual(rotated.before.keys);
    expect(rotated.exitCode).toBe(0);
  });

  test("a variable that is not tracked does not miss, and neither do the cache's own", async () => {
    using dir = tempDir("test-cache-env-untracked", loggedFixture);
    const cwd = String(dir);
    const other = await runAfter(cwd, () => {}, ["--cache"], { MY_API_URL: "one" }, { MY_API_URL: "two" });
    expect(other.ran).toEqual([]);
    expect(other.keys).toEqual(other.before.keys);

    // Where the cache is does not change what a file is: the copy is served.
    const moved = join(cwd, "moved-cache");
    cpSync(join(cwd, ".test-cache"), moved, { recursive: true });
    const elsewhere = await run(cwd, ["--cache"], { BUN_TEST_CACHE_DIR: moved, MY_API_URL: "two" });
    expect(takeRan(cwd)).toEqual([]);
    expect(elsewhere.keys).toEqual(other.before.keys);
    expect(elsewhere.exitCode).toBe(0);
  });

  test.each([
    ["API_URL", ["a", "b", "c"]],
    ["FEATURE_X", ["a", "b", "c"]],
    ["FEATURE_NEW", ["a", "b", "c"]],
    ["API_URL_2", []],
    ["UNLISTED", []],
  ])('with [test] cacheEnv = ["API_URL", "FEATURE_*"], a change to %s runs %j', async (name, runs) => {
    using dir = tempDir("test-cache-env-list", {
      ...loggedFixture,
      "bunfig.toml": `[test]\ncacheEnv = ["API_URL", "FEATURE_*"]\n`,
    });
    const cwd = String(dir);
    const env = { API_URL: "one", FEATURE_X: "on", API_URL_2: "one", UNLISTED: "one" };
    const after = await runAfter(cwd, () => {}, ["--cache"], env, { ...env, [name]: "changed" });
    expect(after.ran).toEqual(runs);
    expect(after.exitCode).toBe(0);
  });

  test("[test] cacheEnv must be an array of strings", async () => {
    using dir = tempDir("test-cache-env-list-invalid", { ...fixture, "bunfig.toml": `[test]\ncacheEnv = "API_URL"\n` });
    const result = await run(String(dir));
    expect(result.stderr).toContain("cacheEnv must be an array of strings");
    expect(result.exitCode).toBe(1);
  });

  test("a variable that a tracked .env file sets is tracked through the file, whatever its name", async () => {
    using dir = tempDir("test-cache-env-through-file", { ...loggedFixture, ".env": "SECRET_FROM_FILE=1\n" });
    const cwd = String(dir);
    const after = await runAfter(cwd, () => writeFileSync(join(cwd, ".env"), "SECRET_FROM_FILE=2\n"));
    expect(after.ran).toEqual(["a", "b", "c"]);
  });
});

describe.concurrent("bun test --cache and what it cannot follow", () => {
  const computed = (statement: string) => ({
    "a.test.ts": logged("a").replace("import { test", `import "./loader";\n  import { test`),
    "loader.ts": statement,
    "plugin.ts": `export const plugin = 1;`,
    "broken.ts": `export const broken = ;`,
    "b.test.ts": logged("b"),
  });

  test.each([
    [
      "import() of a variable",
      `const name = "./plugin"; await import(name);`,
      "import() or require() of a computed specifier in loader.ts",
    ],
    [
      "import() of a template",
      "const name = 'plugin'; await import(`./${name}`);",
      "import() or require() of a computed specifier in loader.ts",
    ],
    [
      "import() of a path with NODE_ENV, which a test can set",
      "try { await import(`./plugin.${process.env.NODE_ENV}.ts`); } catch {}",
      "import() or require() of a computed specifier in loader.ts",
    ],
    [
      "require() of a variable",
      `const name = "./plugin"; require(name);`,
      "import() or require() of a computed specifier in loader.ts",
    ],
    [
      "require.resolve() of a variable",
      `const name = "./plugin"; require.resolve(name);`,
      "import() or require() of a computed specifier in loader.ts",
    ],
    [
      "import.meta.glob()",
      `export const found = import.meta.glob("./plug*.ts");`,
      "macro or import.meta.glob() in loader.ts",
    ],
    [
      "an import that is not found",
      `try { require("./missing"); } catch {}`,
      'cannot resolve "./missing" from loader.ts',
    ],
    ["a module that does not parse", `try { require("./broken"); } catch {}`, "broken.ts could not be parsed"],
  ])("a file whose graph has %s is never cached", async (_, statement, why) => {
    using dir = tempDir("test-cache-computed", computed(statement));
    const cwd = String(dir);
    for (let i = 0; i < 3; i++) {
      const result = await run(cwd);
      // The glob lists the directory that the first run makes the cache and the log in: while that is new,
      // b.test.ts, which runs after it in the same global, is not stored.
      const ran = takeRan(cwd).filter(name => i === 0 || name !== "b" || !statement.includes("import.meta.glob"));
      expect({
        ran: ran.sort(),
        skips: result.skips,
        key: result.keys["a.test.ts"],
        exitCode: result.exitCode,
      }).toEqual({
        ran: i === 0 ? ["a", "b"] : ["a"],
        skips: { "a.test.ts": why },
        key: "-",
        exitCode: 0,
      });
      expect(result.keys["b.test.ts"]).toMatch(sha256Hex);
    }
  });

  test.each([
    ["import() of a string", `await import("./plugin");`],
    ["require() of a string", `require("./plugin");`],
    ["import() in a branch on NODE_ENV", `if (process.env.NODE_ENV === "production") await import("./plugin");`],
    ["import() of a string chosen by a condition", `await import(process.env.NEVER ? "./plugin" : "./plugin");`],
  ])("%s is followed: a change to the module runs the file", async (_, statement) => {
    using dir = tempDir("test-cache-literal", computed(statement));
    const cwd = String(dir);
    const after = await runAfter(cwd, () => writeFileSync(join(cwd, "plugin.ts"), `export const plugin = 2;`));
    expect(after.ran).toEqual(["a"]);
    expect(after.exitCode).toBe(0);
  });
});

describe.concurrent("bun test --cache says why", () => {
  test("a file with no stored result is a miss with no entry, and a stored one a hit", async () => {
    using dir = tempDir("test-cache-why", loggedFixture);
    const cwd = String(dir);
    const first = await run(cwd);
    expect(first.misses).toEqual({ "a.test.ts": "no entry", "b.test.ts": "no entry", "c.test.ts": "no entry" });
    expect(first.stderr.match(/^cache store .*$/gm)).toEqual([
      "cache store a.test.ts",
      "cache store b.test.ts",
      "cache store c.test.ts",
    ]);
    const second = await run(cwd);
    expect(second.misses).toEqual({});
    expect(second.stderr.match(/^cache hit .*$/gm)).toEqual([
      "cache hit a.test.ts",
      "cache hit b.test.ts",
      "cache hit c.test.ts",
    ]);
  });

  const explained = {
    ...loggedFixture,
    "package.json": JSON.stringify({ name: "explained" }),
    "bun.lock": "{}",
    "bunfig.toml": `[test]\npreload = ["./setup.ts"]\ncacheInputs = ["migrations"]\n`,
    "setup.ts": `import "./setup-helper";`,
    "setup-helper.ts": `export {};`,
    "migrations/0001.sql": "create table a (id int);",
    ".env": "FROM_FILE=1\n",
  };

  test.each([
    ["a module", "deep.ts", `export const two = 2; // edited`, { "a.test.ts": "imports changed: deep.ts" }],
    ["the test file", "b.test.ts", logged("b") + "// edited\n", { "b.test.ts": "imports changed: b.test.ts" }],
    ["package.json", "package.json", JSON.stringify({ name: "explained", version: "2" }), "package.json changed"],
    ["the lockfile", "bun.lock", `{ "lockfileVersion": 1 }`, "bun.lock changed"],
    ["a preload", "setup.ts", `import "./setup-helper"; // edited`, "preload ./setup.ts changed: setup.ts"],
    [
      "what a preload imports",
      "setup-helper.ts",
      `export {}; // edited`,
      "preload ./setup.ts changed: setup-helper.ts",
    ],
    [
      "a file of cacheInputs",
      "migrations/0001.sql",
      "create table b (id int);",
      "cacheInputs migrations/0001.sql changed",
    ],
    [
      "a new file of cacheInputs",
      "migrations/0002.sql",
      "create table c (id int);",
      "cacheInputs migrations/0002.sql changed",
    ],
    [".env", ".env", "FROM_FILE=2\n", ".env changed"],
    [".env.local, which was not there", ".env.local", "FROM_FILE=3\n", ".env.local changed"],
    ["tsconfig.json, which was not there", "tsconfig.json", "{}", "tsconfig.json changed"],
  ] as [string, string, string, string | Record<string, string>][])(
    "a miss after a change to %s says so",
    async (_, file, contents, why) => {
      using dir = tempDir("test-cache-why-key", explained);
      const cwd = String(dir);
      const after = await runAfter(cwd, () => writeFileSync(join(cwd, file), contents));
      const everyFile = (why: string) => ({ "a.test.ts": why, "b.test.ts": why, "c.test.ts": why });
      const expected = typeof why === "string" ? everyFile(why) : why;
      expect(after.misses).toEqual(Object.fromEntries(Object.entries(expected).map(([k, v]) => [k, `no entry: ${v}`])));
      expect(after.ran).toEqual(Object.keys(expected).map(name => name[0]));
      expect(after.exitCode).toBe(0);
      // What is stored now is what the next miss is compared with.
      const back = await run(cwd);
      expect(back.misses).toEqual({});
    },
  );

  test("a miss says which flag-like part of the key changed: flags, bunfig, a variable", async () => {
    using dir = tempDir("test-cache-why-flags", explained);
    const cwd = String(dir);
    const flags = await runAfter(cwd, () => {}, ["--cache", "--timeout=4000"]);
    expect(flags.misses).toEqual({});
    const other = await run(cwd, ["--cache", "--timeout=3000"], { TZ: "UTC" });
    expect(other.misses["b.test.ts"]).toBe("no entry: flags changed; env TZ changed");
    const unset = await run(cwd, ["--cache", "--timeout=3000"]);
    expect(unset.misses["b.test.ts"]).toBe("no entry: env TZ changed");
    writeFileSync(join(cwd, "bunfig.toml"), explained["bunfig.toml"] + "# edited\n");
    const bunfig = await run(cwd, ["--cache", "--timeout=3000"]);
    expect(bunfig.misses["b.test.ts"]).toBe("no entry: bunfig.toml changed");
    expect(bunfig.exitCode).toBe(0);
  });

  test("a miss names three of the files that changed and counts the others, and a snapshot", async () => {
    const modules = ["m1", "m2", "m3", "m4", "m5"];
    using dir = tempDir("test-cache-why-many", {
      "package.json": JSON.stringify({ name: "many" }),
      ...Object.fromEntries(modules.map(name => [`${name}.ts`, `export const ${name} = 1;`])),
      "many.test.ts": `
        import { test, expect } from "bun:test";
        ${modules.map(name => `import { ${name} } from "./${name}";`).join("\n")}
        test("many", () => {
          expect(${modules.join(" + ")}).toBe(5);
          expect("kept").toMatchSnapshot();
        });
      `,
    });
    const cwd = String(dir);
    // Writes the snapshot: bunEnv has CI set, where that needs --update-snapshots.
    await run(cwd, ["--cache", "--update-snapshots"]);
    const stored = await run(cwd);
    expect(stored.unstored).toEqual({});
    expect((await run(cwd)).misses).toEqual({});
    for (const name of modules) writeFileSync(join(cwd, `${name}.ts`), `export const ${name} = 1; // edited`);
    const after = await run(cwd);
    expect(after.misses).toEqual({ "many.test.ts": "no entry: imports changed: m1.ts, m2.ts, m3.ts and 2 more" });
    const snapshot = join(cwd, "__snapshots__", "many.test.ts.snap");
    writeFileSync(snapshot, readFileSync(snapshot, "utf8") + "\n// edited\n");
    const edited = await run(cwd);
    expect(edited.misses).toEqual({ "many.test.ts": "no entry: __snapshots__/many.test.ts.snap changed" });
    expect(edited.exitCode).toBe(0);
  });

  test("a file that changed before another test file last passed is not named, and the part is", async () => {
    using dir = tempDir("test-cache-why-stale", {
      ...loggedFixture,
      "b.test.ts": loggedFixture["a.test.ts"].replaceAll('"a', '"b'),
    });
    const cwd = String(dir);
    await run(cwd);
    writeFileSync(join(cwd, "deep.ts"), `export const two = 2; // edited`);
    // Only b.test.ts is stored with the new deep.ts.
    const one = await run(cwd, ["--cache", "b.test.ts"]);
    expect(one.misses).toEqual({ "b.test.ts": "no entry: imports changed: deep.ts" });
    const all = await run(cwd);
    expect(all.misses).toEqual({ "a.test.ts": "no entry: imports changed" });
    expect(all.exitCode).toBe(0);
  });

  test("what explains a miss is kept apart for runs with and without --isolate, and --clear-cache removes it", async () => {
    using dir = tempDir("test-cache-why-mode", loggedFixture);
    const cwd = String(dir);
    const cacheDir = join(cwd, ".test-cache");
    await run(cwd);
    const isolated = await run(cwd, ["--cache", "--isolate"]);
    expect(isolated.misses).toEqual({ "a.test.ts": "no entry", "b.test.ts": "no entry", "c.test.ts": "no entry" });
    writeFileSync(join(cwd, "b.test.ts"), logged("b") + "// edited\n");
    expect((await run(cwd, ["--cache", "--parallel=2"])).misses).toEqual({
      "b.test.ts": "no entry: imports changed: b.test.ts",
    });
    expect((await run(cwd)).misses).toEqual({ "b.test.ts": "no entry: imports changed: b.test.ts" });

    const kinds = Object.values(cacheFiles(cacheDir)).map(text => text.split("\n")[0]);
    expect(kinds.filter(kind => kind === "bun-test-cache-parts 1")).toHaveLength(6);
    expect(kinds.filter(kind => kind === "bun-test-cache-files 1")).toHaveLength(2);
    const parts = Object.values(cacheFiles(cacheDir)).find(
      text => /^file a\.test\.ts$/m.test(text) && text.startsWith("bun-test-cache-parts"),
    )!;
    expect(
      parts
        .replace(/^(key|part) [0-9a-f]+/gm, "$1 <hash>")
        .split("\n")
        .filter(line => !line.includes(" env%20")),
    ).toEqual([
      "bun-test-cache-parts 1",
      "key <hash>",
      "file a.test.ts",
      "part <hash> the%20build%20of%20Bun",
      "part <hash> flags",
      "part <hash> bunfig.toml",
      "part <hash> lockfile",
      "part <hash> .env%20files",
      "part <hash> cacheInputs",
      "part <hash> imports",
      "part <hash> configuration",
      "part <hash> snapshot",
      "end",
      "",
    ]);
    const cleared = await run(cwd, ["--clear-cache"]);
    expect(cleared.stderr).toContain("Removed 8 cached test results from");
    expect(existsSync(cacheDir)).toBe(false);
  });

  test("a file that fails, or in which no test ran, says why it is not stored", async () => {
    using dir = tempDir("test-cache-why-not", {
      "fails.test.ts": logged("fails", "expect(1).toBe(2);"),
      "empty.test.ts": `import "bun:test";`,
      "b.test.ts": logged("b"),
    });
    const result = await run(String(dir));
    expect(result.unstored).toEqual({ "fails.test.ts": "it did not pass", "empty.test.ts": "no test ran" });
    expect(result.exitCode).toBe(1);
  });

  test("without BUN_DEBUG_TEST_CACHE nothing of it is printed", async () => {
    using dir = tempDir("test-cache-quiet", {
      ...loggedFixture,
      "dynamic.test.ts": logged("d", "await import(String('./lib'));").replace("() => {", "async () => {"),
    });
    const cwd = String(dir);
    const quiet = { BUN_DEBUG_TEST_CACHE: undefined };
    const first = await run(cwd, ["--cache"], quiet);
    const second = await run(cwd, ["--cache"], quiet);
    expect(takeRan(cwd).sort()).toEqual(["a", "b", "c", "d", "d"]);
    expect(first.stderr + second.stderr).not.toMatch(/^cache /m);
    expect(report(second.stderr).ran).toBe("Ran 4 tests across 4 files (3 cached).");
    expect(second.exitCode).toBe(0);
  });
});

describe.concurrent("bun test --cache and --retry", () => {
  /** Fails the first time it runs in a process, and passes when it is retried. */
  const flaky = `
    import { test, expect } from "bun:test";
    import { appendFileSync } from "node:fs";
    let attempts = 0;
    test("flaky", () => {
      appendFileSync(import.meta.dir + "/ran.log", "flaky\\n");
      expect(++attempts).toBe(2);
    });
  `;

  test("a file that passed only because a test was retried is not stored", async () => {
    using dir = tempDir("test-cache-retry", { "flaky.test.ts": flaky, "b.test.ts": logged("b") });
    const cwd = String(dir);
    for (let i = 0; i < 2; i++) {
      const result = await run(cwd, ["--cache", "--retry=2"]);
      expect(takeRan(cwd).sort()).toEqual(i === 0 ? ["b", "flaky", "flaky"] : ["flaky", "flaky"]);
      expect(result.unstored).toEqual({ "flaky.test.ts": "a test passed only when it was retried" });
      expect(report(result.stderr).totals.slice(0, 2)).toEqual(["2 pass", "0 fail"]);
      expect(result.exitCode).toBe(0);
    }
  });

  test("{ retry } on a test counts as --retry does", async () => {
    using dir = tempDir("test-cache-retry-option", {
      "flaky.test.ts": flaky.replace(`test("flaky", () => {`, `test("flaky", { retry: 2 }, () => {`),
    });
    const cwd = String(dir);
    for (let i = 0; i < 2; i++) {
      const result = await run(cwd);
      expect(takeRan(cwd)).toEqual(["flaky", "flaky"]);
      expect(result.unstored).toEqual({ "flaky.test.ts": "a test passed only when it was retried" });
      expect(result.exitCode).toBe(0);
    }
  });
});

// Not concurrent, and one run of one file: `--aot` compiles before it runs, which takes seconds in a debug build.
test("bun test --cache --aot bypasses the cache", async () => {
  using dir = tempDir("test-cache-bypass-aot", {
    "a.test.ts": `import { test, expect } from "bun:test";\ntest("a", () => expect(1).toBe(1));\n`,
  });
  const cwd = String(dir);
  const result = await run(cwd, ["--cache", "--aot"]);
  expect(result.stderr).toContain("cache bypass --aot");
  expect({ keys: result.keys, cacheDir: existsSync(join(cwd, ".test-cache")) }).toEqual({ keys: {}, cacheDir: false });
  expect(report(result.stderr).ran).toBe("Ran 1 test across 1 file.");
  expect(result.exitCode).toBe(0);
});

/** The files that were served from the cache, by what `(cached)` lines say. */
const cachedFiles = (stderr: string) =>
  report(stderr)
    .cached.map(line => line.split(" (cached)")[0])
    .sort();

describe.concurrent("bun test --cache --parallel", () => {
  test("prints for a cached file what a run without workers prints, and nothing when only failures are shown", async () => {
    using dir = tempDir("test-cache-parallel-lines", {
      ...loggedFixture,
      "skips.test.ts": `
        import { test, expect } from "bun:test";
        test("runs", () => expect(1).toBe(1));
        test.skip("skipped", () => {});
        test.todo("later");
      `,
    });
    const cwd = String(dir);
    // The block of cached files, and the line before and after it.
    const block = (stderr: string) => {
      const lines = stderr.split(/\r?\n/);
      const first = lines.findIndex(line => line.includes("(cached)"));
      const last = lines.findLastIndex(line => line.includes("(cached)") && !line.startsWith("Ran "));
      return first < 0 ? [] : lines.slice(first - 1, last + 2);
    };
    const lines = [
      "",
      "a.test.ts (cached) 1 pass",
      "c.test.ts (cached) 1 pass",
      "skips.test.ts (cached) 1 pass, 1 skip, 1 todo",
      "",
    ];
    for (const args of [
      ["--cache", "--isolate"],
      ["--cache", "--parallel=2"],
    ]) {
      await run(cwd, args);
      writeFileSync(join(cwd, "b.test.ts"), logged("b") + `// edited for ${args[1]}\n`);
      const mixed = await run(cwd, args, { BUN_DEBUG_TEST_CACHE: undefined });
      expect(block(mixed.stderr)).toEqual(lines);
      expect(mixed.stderr).toContain("b.test.ts:");
      const all = await run(cwd, args, { BUN_DEBUG_TEST_CACHE: undefined });
      expect(block(all.stderr)).toEqual([...lines.slice(0, 2), "b.test.ts (cached) 1 pass", ...lines.slice(2)]);
      // An agent is shown failures only, with or without workers.
      for (const quiet of [["--only-failures"], ["--dots"]]) {
        const silent = await run(cwd, [...args, ...quiet], { BUN_DEBUG_TEST_CACHE: undefined });
        expect(report(silent.stderr)).toEqual({
          cached: [],
          totals: ["4 pass", "1 skip", "1 todo", "0 fail", "4 expect() calls"],
          ran: "Ran 6 tests across 4 files (4 cached).",
        });
      }
      const agent = await run(cwd, args, { BUN_DEBUG_TEST_CACHE: undefined, AGENT: "1" });
      expect(report(agent.stderr).cached).toEqual([]);
      expect(report(agent.stderr).ran).toBe("Ran 6 tests across 4 files (4 cached).");
    }
  });

  test("stores what the workers ran, and then starts no worker for a file that is cached", async () => {
    using dir = tempDir("test-cache-parallel", loggedFixture);
    const cwd = String(dir);
    const args = ["--cache", "--parallel=2"];

    const first = await run(cwd, args);
    expect(takeRan(cwd).sort()).toEqual(["a", "b", "c"]);
    expect({ unstored: first.unstored, skips: first.skips, misses: first.misses }).toEqual({
      unstored: {},
      skips: {},
      misses: { "a.test.ts": "no entry", "b.test.ts": "no entry", "c.test.ts": "no entry" },
    });
    expect(report(first.stderr)).toEqual({
      cached: [],
      totals: ["3 pass", "0 fail", "3 expect() calls"],
      ran: "Ran 3 tests across 3 files.",
    });
    expect(first.exitCode).toBe(0);
    const stored = entries(join(cwd, ".test-cache"));
    expect(Object.keys(stored).sort()).toEqual(
      Object.values(first.keys)
        .map(key => `v3/${key.slice(0, 2)}/${key}`)
        .sort(),
    );

    const second = await run(cwd, args);
    expect(takeRan(cwd)).toEqual([]);
    expect(report(second.stderr)).toEqual({
      cached: ["a.test.ts (cached) 1 pass", "b.test.ts (cached) 1 pass", "c.test.ts (cached) 1 pass"],
      totals: ["3 pass", "0 fail", "3 expect() calls"],
      ran: "Ran 3 tests across 3 files (3 cached).",
    });
    expect(second.stderr).not.toContain("a.test.ts:");
    expect(entries(join(cwd, ".test-cache"))).toEqual(stored);
    expect(second.exitCode).toBe(0);

    // Two files miss, so two workers run them; the third is not sent to either.
    writeFileSync(join(cwd, "deep.ts"), `export const two = 2; // edited`);
    writeFileSync(join(cwd, "b.test.ts"), logged("b") + "// edited\n");
    const mixed = await run(cwd, args);
    expect(takeRan(cwd).sort()).toEqual(["a", "b"]);
    expect(report(mixed.stderr)).toEqual({
      cached: ["c.test.ts (cached) 1 pass"],
      totals: ["3 pass", "0 fail", "3 expect() calls"],
      ran: "Ran 3 tests across 3 files (1 cached).",
    });
    expect(mixed.stderr).toContain("a.test.ts:");
    expect(mixed.stderr).toContain("b.test.ts:");
    expect(mixed.stderr).not.toContain("c.test.ts:");
    expect(mixed.exitCode).toBe(0);

    const third = await run(cwd, args);
    expect(takeRan(cwd)).toEqual([]);
    expect(report(third.stderr).ran).toBe("Ran 3 tests across 3 files (3 cached).");
    expect(third.exitCode).toBe(0);
  });

  test("what the workers stored serves a run without workers that isolates as they do", async () => {
    using dir = tempDir("test-cache-parallel-serial", loggedFixture);
    const cwd = String(dir);
    const parallel = await run(cwd, ["--cache", "--parallel=2"]);
    expect(takeRan(cwd).sort()).toEqual(["a", "b", "c"]);

    const serial = await run(cwd, ["--cache", "--isolate"]);
    expect(takeRan(cwd)).toEqual([]);
    expect(serial.keys).toEqual(parallel.keys);
    expect(report(serial.stderr).ran).toBe("Ran 3 tests across 3 files (3 cached).");
    expect(serial.exitCode).toBe(0);
  });

  test.each([["--isolate"], ["--isolate=modules"], ["--parallel=3", "--bail=1"]])(
    "with %s a second run is served from the cache",
    async (...flags) => {
      using dir = tempDir("test-cache-parallel-flags", loggedFixture);
      const cwd = String(dir);
      const args = ["--cache", "--parallel=2", ...flags];
      const first = await run(cwd, args);
      expect(takeRan(cwd).sort()).toEqual(["a", "b", "c"]);
      expect(first.unstored).toEqual({});
      const second = await run(cwd, args);
      expect(takeRan(cwd)).toEqual([]);
      expect(report(second.stderr).ran).toBe("Ran 3 tests across 3 files (3 cached).");
      expect(second.exitCode).toBe(0);
    },
  );

  test("a file that fails in a worker is never stored", async () => {
    using dir = tempDir("test-cache-parallel-fail", {
      ...loggedFixture,
      "fails.test.ts": logged("fails", "expect(1).toBe(2);"),
    });
    const cwd = String(dir);
    const args = ["--cache", "--parallel=2"];

    const first = await run(cwd, args);
    expect(takeRan(cwd).sort()).toEqual(["a", "b", "c", "fails"]);
    expect(first.unstored).toEqual({ "fails.test.ts": "it did not pass" });
    expect(first.exitCode).toBe(1);

    const second = await run(cwd, args);
    expect(takeRan(cwd)).toEqual(["fails"]);
    expect(cachedFiles(second.stderr)).toEqual(["a.test.ts", "b.test.ts", "c.test.ts"]);
    expect(report(second.stderr)).toMatchObject({
      totals: ["3 pass", "1 fail", "4 expect() calls"],
      ran: "Ran 4 tests across 4 files (3 cached).",
    });
    expect(second.unstored).toEqual({ "fails.test.ts": "it did not pass" });
    expect(second.exitCode).toBe(1);

    writeFileSync(join(cwd, "fails.test.ts"), logged("fails"));
    const fixed = await run(cwd, args);
    expect(takeRan(cwd)).toEqual(["fails"]);
    expect(fixed.exitCode).toBe(0);
    const cached = await run(cwd, args);
    expect(takeRan(cwd)).toEqual([]);
    expect(report(cached.stderr).ran).toBe("Ran 4 tests across 4 files (4 cached).");
    expect(cached.exitCode).toBe(0);
  });

  test("a file whose worker dies is not stored, and the files of the worker that replaces it are", async () => {
    using dir = tempDir("test-cache-parallel-crash", {
      ...loggedFixture,
      // A second file that is never stored: with one file left to run, no worker is started.
      "fails.test.ts": logged("fails", "expect(1).toBe(2);"),
      "dies.test.ts": `
        import { test } from "bun:test";
        import { appendFileSync } from "node:fs";
        test("dies", () => {
          appendFileSync(import.meta.dir + "/ran.log", "dies\\n");
          process.exit(7);
        });
      `,
    });
    const cwd = String(dir);
    const args = ["--cache", "--parallel=2"];

    const first = await run(cwd, args);
    expect(takeRan(cwd).sort()).toEqual(["a", "b", "c", "dies", "fails"]);
    expect(first.stderr).toContain("(worker crashed: exit code 7)");
    expect(Object.keys(entries(join(cwd, ".test-cache"))).sort()).toEqual(
      ["a.test.ts", "b.test.ts", "c.test.ts"]
        .map(file => `v3/${first.keys[file].slice(0, 2)}/${first.keys[file]}`)
        .sort(),
    );
    expect(first.exitCode).toBe(1);

    const second = await run(cwd, args);
    expect(takeRan(cwd).sort()).toEqual(["dies", "fails"]);
    expect(cachedFiles(second.stderr)).toEqual(["a.test.ts", "b.test.ts", "c.test.ts"]);
    expect(second.stderr).toContain("(worker crashed: exit code 7)");
    expect(second.exitCode).toBe(1);
  });

  test("--bail: the file that fails is not stored, and no file that is cached is run to get there", async () => {
    using dir = tempDir("test-cache-parallel-bail", {
      ...loggedFixture,
      "fails.test.ts": logged("fails", "expect(1).toBe(2);"),
    });
    const cwd = String(dir);
    await run(cwd, ["--cache", "--parallel=2"]);
    takeRan(cwd);

    const bailed = await run(cwd, ["--cache", "--parallel=2", "--bail=1"]);
    expect(takeRan(cwd)).toEqual(["fails"]);
    expect(cachedFiles(bailed.stderr)).toEqual(["a.test.ts", "b.test.ts", "c.test.ts"]);
    expect(bailed.exitCode).toBe(1);
    expect(Object.keys(entries(join(cwd, ".test-cache")))).toHaveLength(3);
  });

  test("what a worker did with snapshots, retries and a drawn seed keeps a file from being stored", async () => {
    using dir = tempDir("test-cache-parallel-nostore", {
      "b.test.ts": logged("b"),
      "c.test.ts": logged("c"),
      "snap.test.ts": logged("snap", `expect({ a: 1 }).toMatchSnapshot();`),
      "filesnap.test.ts": logged("filesnap", `expect("text").toMatchFileSnapshot(import.meta.dir + "/saved.txt");`),
      "saved.txt": "text",
      "flaky.test.ts": `
        import { test, expect } from "bun:test";
        let attempts = 0;
        test("flaky", () => {
          expect(++attempts).toBe(2);
        });
      `,
      "shuffled.test.ts": `
        import { describe, test, expect } from "bun:test";
        describe.shuffle("shuffled", () => {
          test("one", () => expect(1).toBe(1));
          test("two", () => expect(2).toBe(2));
        });
      `,
    });
    const cwd = String(dir);
    const args = ["--cache", "--parallel=2", "--retry=2"];
    const env = { CI: "false", GITHUB_ACTIONS: undefined };

    const first = await run(cwd, args, env);
    expect(first.unstored).toEqual({
      "snap.test.ts": "a snapshot was written",
      "filesnap.test.ts": "toMatchFileSnapshot() reads a file that is not in the key",
      "flaky.test.ts": "a test passed only when it was retried",
      "shuffled.test.ts": "describe.shuffle() used a seed that was not given",
    });
    expect(takeRan(cwd).sort()).toEqual(["b", "c", "filesnap", "snap"]);
    expect(first.exitCode).toBe(0);

    // The snapshot file is there now, and it is what the key of this run has.
    const second = await run(cwd, args, env);
    expect(second.unstored).toEqual({
      "filesnap.test.ts": "toMatchFileSnapshot() reads a file that is not in the key",
      "flaky.test.ts": "a test passed only when it was retried",
      "shuffled.test.ts": "describe.shuffle() used a seed that was not given",
    });
    expect(takeRan(cwd).sort()).toEqual(["filesnap", "snap"]);
    expect(cachedFiles(second.stderr)).toEqual(["b.test.ts", "c.test.ts"]);

    const third = await run(cwd, args, env);
    expect(takeRan(cwd).sort()).toEqual(["filesnap"]);
    expect(cachedFiles(third.stderr)).toEqual(["b.test.ts", "c.test.ts", "snap.test.ts"]);
    expect(third.exitCode).toBe(0);
  });

  test("processes that share a cache directory leave whole entries, whichever of them wrote last", async () => {
    const files: Record<string, string> = { "lib.ts": fixture["lib.ts"], "deep.ts": fixture["deep.ts"] };
    const names = ["a", "b", "c", "d", "e", "f", "g", "h"];
    for (const name of names) files[`${name}.test.ts`] = logged(name);
    using dir = tempDir("test-cache-concurrent", { "one/package.json": "{}" });
    const cacheDir = join(String(dir), "cache");
    // The same project four times: no absolute path is in a key, so all four write the same entries.
    const copies = ["one", "two", "three", "four"].map(copy => join(String(dir), copy));
    for (const copy of copies) {
      mkdirSync(copy, { recursive: true });
      writeFileSync(join(copy, "package.json"), "{}");
      for (const [name, contents] of Object.entries(files)) writeFileSync(join(copy, name), contents);
    }
    const env = { BUN_TEST_CACHE_DIR: cacheDir };

    const cold = await Promise.all(
      copies.map((copy, i) => run(copy, i % 2 ? ["--cache", "--parallel=2"] : ["--cache", "--isolate"], env)),
    );
    for (const result of cold) {
      expect(result.keys).toEqual(cold[0].keys);
      // Each either ran a file or was served what another had stored by then.
      expect(report(result.stderr).totals).toEqual(["8 pass", "0 fail", "8 expect() calls"]);
      expect(result.stderr).not.toContain("the entry is not valid");
      expect(result.stderr).not.toContain("results are not stored");
      expect(result.exitCode).toBe(0);
    }
    const stored = entries(cacheDir);
    expect(Object.keys(stored)).toHaveLength(8);
    for (const entry of Object.values(stored)) expect(entry).toMatch(/^bun-test-cache-entry 3\n[^]*\nend\n$/);
    // Nothing is left of the files that were renamed into place.
    expect((readdirSync(cacheDir, { recursive: true }) as string[]).filter(name => name.endsWith(".tmp"))).toEqual([]);

    for (const copy of copies) takeRan(copy);
    const warm = await Promise.all(copies.map(copy => run(copy, ["--cache", "--parallel=2"], env)));
    for (const [i, result] of warm.entries()) {
      expect(takeRan(copies[i])).toEqual([]);
      expect(report(result.stderr).ran).toBe("Ran 8 tests across 8 files (8 cached).");
      expect(result.exitCode).toBe(0);
    }
  });
});

describe.concurrent("bun test --cache with --shard and --changed", () => {
  const sharded: Record<string, string> = {};
  for (const name of ["a", "b", "c", "d", "e", "f"]) sharded[`${name}.test.ts`] = logged(name);

  test("a shard has the same files whatever is cached", async () => {
    using dir = tempDir("test-cache-shard", sharded);
    const cwd = String(dir);

    const cold = [await run(cwd, ["--cache", "--shard=1/2"]), null!];
    const firstShard = takeRan(cwd).sort();
    expect(firstShard).toHaveLength(3);
    expect(cold[0].stderr).toContain("--shard=1/2: running 3/6 test files");

    // The first shard is cached and the second is not.
    cold[1] = await run(cwd, ["--cache", "--shard=2/2"]);
    const secondShard = takeRan(cwd).sort();
    expect([...firstShard, ...secondShard].sort()).toEqual(["a", "b", "c", "d", "e", "f"]);
    expect(cachedFiles(cold[1].stderr)).toEqual([]);

    // Everything is cached: each shard is served the files it ran, and no other.
    for (const [index, files] of [firstShard, secondShard].entries()) {
      const warm = await run(cwd, ["--cache", `--shard=${index + 1}/2`]);
      expect(takeRan(cwd)).toEqual([]);
      expect(warm.stderr).toContain(`--shard=${index + 1}/2: running 3/6 test files`);
      expect(cachedFiles(warm.stderr)).toEqual(files.map(name => `${name}.test.ts`));
      expect(Object.keys(warm.keys).sort()).toEqual(files.map(name => `${name}.test.ts`));
      expect(report(warm.stderr).ran).toBe("Ran 3 tests across 3 files (3 cached).");
      expect(warm.exitCode).toBe(0);
    }

    // One file of the first shard is stale: the shard runs that file and is served the others.
    writeFileSync(join(cwd, `${firstShard[1]}.test.ts`), logged(firstShard[1]) + "// edited\n");
    const partial = await run(cwd, ["--cache", "--shard=1/2"]);
    expect(takeRan(cwd)).toEqual([firstShard[1]]);
    expect(cachedFiles(partial.stderr)).toEqual([firstShard[0], firstShard[2]].map(name => `${name}.test.ts`));
    const other = await run(cwd, ["--cache", "--shard=2/2"]);
    expect(takeRan(cwd)).toEqual([]);
    expect(cachedFiles(other.stderr)).toEqual(secondShard.map(name => `${name}.test.ts`));
  });

  test("--changed chooses the files, and the cache serves the ones among them that it has", async () => {
    using dir = tempDir("test-cache-changed-replay", loggedFixture);
    using config = tempDir("test-cache-gitconfig", { "empty.gitconfig": "" });
    const cwd = String(dir);
    const gitEnv = { GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: join(String(config), "empty.gitconfig") };
    writeFileSync(join(cwd, ".gitignore"), ".test-cache\nran.log\n");
    for (const args of [
      ["init", "-q"],
      ["add", "-A"],
      [
        "-c",
        "user.name=Test",
        "-c",
        "user.email=test@example.com",
        "-c",
        "commit.gpgsign=false",
        "commit",
        "-q",
        "-m",
        "initial",
      ],
    ]) {
      const git = spawnSync({
        cmd: ["git", ...args],
        cwd,
        env: { ...bunEnv, ...gitEnv },
        stdout: "pipe",
        stderr: "pipe",
      });
      expect({ args, stderr: git.stderr.toString(), exitCode: git.exitCode }).toEqual({
        args,
        stderr: "",
        exitCode: 0,
      });
    }
    writeFileSync(join(cwd, "deep.ts"), `export const two = 2; // edited`);
    writeFileSync(join(cwd, "b.test.ts"), logged("b") + "// edited\n");

    const first = await run(cwd, ["--cache", "--changed"], gitEnv);
    expect(takeRan(cwd).sort()).toEqual(["a", "b"]);
    expect(Object.keys(first.keys).sort()).toEqual(["a.test.ts", "b.test.ts"]);
    expect(first.exitCode).toBe(0);

    // Still changed as git sees it, and unchanged since it passed.
    const second = await run(cwd, ["--cache", "--changed"], gitEnv);
    expect(takeRan(cwd)).toEqual([]);
    expect(cachedFiles(second.stderr)).toEqual(["a.test.ts", "b.test.ts"]);
    expect(report(second.stderr).ran).toBe("Ran 2 tests across 2 files (2 cached).");
    expect(second.exitCode).toBe(0);

    writeFileSync(join(cwd, "b.test.ts"), logged("b") + "// edited again\n");
    const third = await run(cwd, ["--cache", "--changed"], gitEnv);
    expect(takeRan(cwd)).toEqual(["b"]);
    expect(cachedFiles(third.stderr)).toEqual(["a.test.ts"]);
    expect(report(third.stderr).ran).toBe("Ran 2 tests across 2 files (1 cached).");

    // What --changed left out was never run, so a run of everything runs it.
    const all = await run(cwd, ["--cache"], gitEnv);
    expect(takeRan(cwd)).toEqual(["c"]);
    expect(cachedFiles(all.stderr)).toEqual(["a.test.ts", "b.test.ts"]);
    expect(all.exitCode).toBe(0);
  });
});

// As for `--changed --watch`: on Windows a parent process starts the run again, and what it prints cannot be told apart.
describe.skipIf(isWindows)("bun test --cache --watch", () => {
  test("a change runs the files that depend on what changed, also on a file that is no module", async () => {
    using dir = tempDir("test-cache-watch", {
      ...loggedFixture,
      "package.json": JSON.stringify({ name: "watched" }),
      "tsconfig.json": JSON.stringify({ compilerOptions: {} }),
    });
    const cwd = String(dir);
    await using proc = Bun.spawn({
      cmd: [bunExe(), "test", "--cache", "--watch", "--no-clear-screen"],
      cwd,
      env: { ...bunEnv, BUN_TEST_CACHE_DIR: join(cwd, ".test-cache") },
      stdout: "ignore",
      stderr: "pipe",
      stdin: "ignore",
    });
    const reader = proc.stderr.getReader();
    const decoder = new TextDecoder();
    let buf = "";
    /** What was printed from `from` on, once it has the summary of a run. */
    async function nextRun(from: number): Promise<string> {
      while (!/^Ran \d+ tests? across .*\]$/m.test(buf.slice(from))) {
        const { value, done } = await reader.read();
        if (done) throw new Error(`the stream closed before a run ended\n${buf}`);
        buf += decoder.decode(value, { stream: true });
      }
      return buf.slice(from);
    }

    const first = await nextRun(0);
    expect({ ran: takeRan(cwd).sort(), cached: cachedFiles(first) }).toEqual({ ran: ["a", "b", "c"], cached: [] });

    // Only a.test.ts imports it. The others were stored by the run before.
    let from = buf.length;
    writeFileSync(join(cwd, "deep.ts"), `export const two = 2; // edited`);
    const afterModule = await nextRun(from);
    expect({ ran: takeRan(cwd), cached: cachedFiles(afterModule) }).toEqual({
      ran: ["a"],
      cached: ["b.test.ts", "c.test.ts"],
    });
    expect(report(afterModule).ran).toBe("Ran 3 tests across 3 files (2 cached).");

    // No file was loaded in this run or the last that would have made the watcher watch what follows:
    // deep.ts again while every file is cached, and then a file that no module loader reads.
    from = buf.length;
    writeFileSync(join(cwd, "deep.ts"), `export const two = 2; // edited again`);
    const afterSecondEdit = await nextRun(from);
    expect({ ran: takeRan(cwd), cached: cachedFiles(afterSecondEdit) }).toEqual({
      ran: ["a"],
      cached: ["b.test.ts", "c.test.ts"],
    });

    from = buf.length;
    writeFileSync(join(cwd, "tsconfig.json"), JSON.stringify({ compilerOptions: { jsx: "react" } }));
    const afterConfig = await nextRun(from);
    expect({ ran: takeRan(cwd).sort(), cached: cachedFiles(afterConfig) }).toEqual({
      ran: ["a", "b", "c"],
      cached: [],
    });

    proc.kill();
    reader.releaseLock();
  });
});

describe.concurrent("bun test --cache and reporters", () => {
  const reported = {
    "a.test.ts": `
      import { describe, test, expect } from "bun:test";
      describe("outer", () => {
        describe("inner & <co>", () => {
          test("adds  two spaces % and \\"quotes\\"", () => {
            expect(1 + 1).toBe(2);
            expect(2).toBe(2);
          });
          test.skip("is skipped", () => {});
        });
        test.todo("is for later");
      });
      test("at the top", () => expect(1).toBe(1));
    `,
    "b.test.ts": `
      import { test, expect } from "bun:test";
      test.each([1, 2])("b %d", n => expect(n).toBe(n));
    `,
    "sub/c.test.ts": `
      import { describe, test, expect } from "bun:test";
      describe("", () => {
        test("in a block without a name", () => expect(1).toBe(1));
      });
    `,
  };
  /** A report without what differs between two runs, and without what marks a file as cached. */
  const comparable = (xml: string) =>
    xml
      .replace(/ time="[^"]*"/g, "")
      .replace(/ timestamp="[^"]*"/g, "")
      .replace(/ +<property name="bun.cached" value="true" \/>\n/g, "")
      .replace(/ +<properties>\n +<\/properties>\n/g, "");
  const junit = (file: string) => ["--cache", "--reporter=junit", `--reporter-outfile=${file}`];

  test.each([
    ["without workers", []],
    ["with --parallel", ["--parallel=2"]],
    ["with flat suites", ["--reporter-junit-suites=flat"]],
  ])("a JUnit report has the tests of a cached file as when they ran: %s", async (_, flags) => {
    using dir = tempDir("test-cache-junit", reported);
    const cwd = String(dir);

    const ran = await run(cwd, [...junit("ran.xml"), ...flags]);
    expect({ unstored: ran.unstored, exitCode: ran.exitCode }).toEqual({ unstored: {}, exitCode: 0 });
    const ranXml = readFileSync(join(cwd, "ran.xml"), "utf8");
    expect(ranXml).not.toContain("bun.cached");
    expect(ranXml).toContain('<testsuites name="bun test" tests="7" assertions="6" failures="0" skipped="2"');

    const cached = await run(cwd, [...junit("cached.xml"), ...flags]);
    expect(report(cached.stderr).ran).toBe("Ran 7 tests across 3 files (3 cached).");
    const cachedXml = readFileSync(join(cwd, "cached.xml"), "utf8");
    expect(comparable(cachedXml)).toBe(comparable(ranXml));
    expect(cachedXml.match(/<property name="bun.cached" value="true" \/>/g)).toHaveLength(3);
    // The times are those of the run that was stored.
    const times = (xml: string) =>
      [...xml.matchAll(/<testcase name="([^"]*)"[^>]* time="([^"]*)"/g)].map(m => m.slice(1));
    expect(times(cachedXml)).toEqual(times(ranXml));
    expect(cached.exitCode).toBe(0);

    // One file runs and two are cached: the report still has all three.
    writeFileSync(join(cwd, "b.test.ts"), reported["b.test.ts"] + "// edited\n");
    const mixed = await run(cwd, [...junit("mixed.xml"), ...flags]);
    expect(cachedFiles(mixed.stderr)).toEqual(["a.test.ts", join("sub", "c.test.ts")]);
    const mixedXml = readFileSync(join(cwd, "mixed.xml"), "utf8");
    expect(mixedXml.match(/<property name="bun.cached" value="true" \/>/g)).toHaveLength(2);
    const suites = (xml: string) =>
      [...comparable(xml).matchAll(/^  <testsuite name="([^"]*)"/gm)].map(m => m[1]).sort();
    expect(suites(mixedXml)).toEqual(suites(ranXml));
    expect(mixedXml).toContain('<testsuites name="bun test" tests="7" assertions="6" failures="0" skipped="2"');
    expect(mixed.exitCode).toBe(0);
  });

  test("a result that was stored without a report is run again for one, and then serves both", async () => {
    using dir = tempDir("test-cache-junit-lines", loggedFixture);
    const cwd = String(dir);
    await run(cwd);
    expect(takeRan(cwd).sort()).toEqual(["a", "b", "c"]);

    const first = await run(cwd, junit("report.xml"));
    expect(takeRan(cwd).sort()).toEqual(["a", "b", "c"]);
    expect(first.misses).toEqual({
      "a.test.ts": "the entry has no line numbers for the JUnit report",
      "b.test.ts": "the entry has no line numbers for the JUnit report",
      "c.test.ts": "the entry has no line numbers for the JUnit report",
    });

    const second = await run(cwd, junit("report.xml"));
    expect(takeRan(cwd)).toEqual([]);
    expect(readFileSync(join(cwd, "report.xml"), "utf8")).toMatch(/<testcase name="b"[^>]* line="4"/);
    const plain = await run(cwd);
    expect(takeRan(cwd)).toEqual([]);
    expect(second.keys).toEqual(plain.keys);
    expect(plain.exitCode).toBe(0);
  });

  test.each([
    ["without workers", []],
    ["with --parallel", ["--parallel=2"]],
  ])("the skipped and todo tests of a cached file are listed after a long run: %s", async (_, flags) => {
    const many = Array.from({ length: 11 }, (_, i) => `test("passes ${i}", () => expect(${i}).toBe(${i}));`).join("\n");
    const file = (name: string) => `
      import { describe, test, expect } from "bun:test";
      describe("${name} block", () => {
        ${many}
        test.skip("${name} is skipped", () => {});
        describe("deeper", () => {
          test.todo("${name} is for later");
        });
      });
    `;
    using dir = tempDir("test-cache-recap", { "a.test.ts": file("a"), "b.test.ts": file("b") });
    const cwd = String(dir);
    /** The two lists, sorted: workers end in any order. */
    const lists = (stderr: string) => {
      const lines = stderr.split(/\r?\n/);
      const from = lines.indexOf("2 tests skipped:");
      const to = lines.findIndex(line => line.trim() === "22 pass");
      return from < 0 ? undefined : lines.slice(from, to).sort();
    };

    const ran = await run(cwd, ["--cache", ...flags]);
    expect(lists(ran.stderr)).toEqual(
      [
        "",
        "",
        "",
        "(skip) a block > a is skipped",
        "(skip) b block > b is skipped",
        "(todo) a block > deeper > a is for later",
        "(todo) b block > deeper > b is for later",
        "2 tests skipped:",
        "2 tests todo:",
      ].sort(),
    );
    const cached = await run(cwd, ["--cache", ...flags]);
    expect(report(cached.stderr).ran).toBe("Ran 26 tests across 2 files (2 cached).");
    expect(lists(cached.stderr)).toEqual(lists(ran.stderr));

    // Dots have no such lists, cached or not.
    const dots = await run(cwd, ["--cache", "--dots", ...flags]);
    expect(dots.stderr).not.toContain("is skipped");
    expect(report(dots.stderr)).toEqual({
      cached: [],
      totals: ["22 pass", "2 skip", "2 todo", "0 fail", "22 expect() calls"],
      ran: "Ran 26 tests across 2 files (2 cached).",
    });
    expect(cached.exitCode).toBe(0);
  });
});

describe.concurrent("bun test --cache and where the project is", () => {
  const project = {
    "package.json": JSON.stringify({ name: "project" }),
    "tsconfig.json": JSON.stringify({ compilerOptions: {} }),
    "pkg/a.test.ts": logged("a"),
    "pkg/package.json": JSON.stringify({ name: "pkg" }),
  };

  test.each([
    ["the directory of the lockfile", { "bun.lock": "{}" }, "pkg"],
    ["the working directory when there is no lockfile", {}, "."],
  ])("configuration files above %s are not part of a key", async (_, lockfile, from) => {
    using dir = tempDir("test-cache-root", {
      "package.json": JSON.stringify({ name: "above" }),
      "tsconfig.json": JSON.stringify({ compilerOptions: { jsx: "react" } }),
    });
    const above = String(dir);
    const env = { BUN_TEST_CACHE_DIR: join(above, "cache") };
    const [shallow, deep] = [join(above, "one"), join(above, "a", "b", "c", "two")];
    for (const root of [shallow, deep]) {
      for (const [name, contents] of Object.entries({ ...project, ...lockfile })) {
        mkdirSync(join(root, name, ".."), { recursive: true });
        writeFileSync(join(root, name), contents);
      }
    }

    const first = await run(join(shallow, from), ["--cache"], env);
    expect(takeRan(join(shallow, "pkg"))).toEqual(["a"]);
    expect(first.unstored).toEqual({});

    // The same project, deeper in the file system: the same keys, so it is served what the other stored.
    const second = await run(join(deep, from), ["--cache"], env);
    expect(takeRan(join(deep, "pkg"))).toEqual([]);
    expect(second.keys).toEqual(first.keys);
    expect(report(second.stderr).ran).toBe("Ran 1 test across 1 file (1 cached).");

    // What is above the project is not the project's.
    writeFileSync(join(above, "package.json"), JSON.stringify({ name: "above", type: "module" }));
    const third = await run(join(deep, from), ["--cache"], env);
    expect(takeRan(join(deep, "pkg"))).toEqual([]);
    expect(third.keys).toEqual(first.keys);

    // What is in the project is, also above the working directory.
    writeFileSync(join(deep, "tsconfig.json"), JSON.stringify({ compilerOptions: { jsx: "preserve" } }));
    const fourth = await run(join(deep, from), ["--cache"], env);
    expect(takeRan(join(deep, "pkg"))).toEqual(["a"]);
    expect(fourth.keys).not.toEqual(first.keys);
    expect(fourth.exitCode).toBe(0);
  });
});

describe.concurrent("bun test --cache housekeeping", () => {
  const day = 24 * 60 * 60;
  const entryPath = (cacheDir: string, key: string) => join(cacheDir, "v3", key.slice(0, 2), key);
  const age = (path: string, seconds: number) => {
    const then = Date.now() / 1000 - seconds;
    utimesSync(path, then, then);
  };
  /** Of what is stored for the test file with `key`: the list of what it read, and the result beside it. */
  const ageStored = (cacheDir: string, key: string, seconds: number) => {
    age(join(cacheDir, resultPath(cacheDir, `v3/${key.slice(0, 2)}/${key}`)), seconds);
    age(entryPath(cacheDir, key), seconds);
  };

  test("the cache directory says what it is", async () => {
    using dir = tempDir("test-cache-readme", loggedFixture);
    const cwd = String(dir);
    await run(cwd);
    const readme = readFileSync(join(cwd, ".test-cache", "README"), "utf8");
    expect(readme).toContain("bun test --cache");
    expect(readme).toContain("bun test --clear-cache");

    // It is the user's to edit.
    writeFileSync(join(cwd, ".test-cache", "README"), "mine");
    writeFileSync(join(cwd, "b.test.ts"), logged("b") + "// edited\n");
    await run(cwd);
    expect(readFileSync(join(cwd, ".test-cache", "README"), "utf8")).toBe("mine");
  });

  test("an entry that no run has used for five days is removed, at most once a day", async () => {
    using dir = tempDir("test-cache-trim", loggedFixture);
    const cwd = String(dir);
    const cacheDir = join(cwd, ".test-cache");
    const trimFile = join(cacheDir, "v3", "trim.txt");

    const first = await run(cwd);
    expect(first.stderr).toContain("cache trim 0");
    const trimmedAt = Number(readFileSync(trimFile, "utf8"));
    expect(Math.abs(trimmedAt - Date.now() / 1000)).toBeLessThan(day);

    // The last trim was a minute ago: nothing is looked at, however old.
    for (const key of Object.values(first.keys)) ageStored(cacheDir, key, 30 * day);
    writeFileSync(join(cwd, "b.test.ts"), logged("b") + "// edited\n");
    const second = await run(cwd);
    expect(second.stderr).not.toContain("cache trim");
    expect(takeRan(cwd).sort()).toEqual(["a", "b", "b", "c"]);
    expect(Object.keys(entries(cacheDir))).toHaveLength(4);
    // A hit says that the entry is in use.
    for (const file of ["a.test.ts", "c.test.ts"])
      expect(Date.now() - statSync(entryPath(cacheDir, first.keys[file])).mtimeMs).toBeLessThan(day * 1000);
    expect(Date.now() - statSync(entryPath(cacheDir, first.keys["b.test.ts"])).mtimeMs).toBeGreaterThan(
      29 * day * 1000,
    );

    // The last trim was two days ago. The entry of the b.test.ts that is gone is six days old, and so are a
    // file that never became an entry and an entry of an earlier format. The entries in use are as old, until they are used.
    for (const key of [...Object.values(first.keys), second.keys["b.test.ts"]]) ageStored(cacheDir, key, 6 * day);
    const abandoned = entryPath(cacheDir, first.keys["a.test.ts"]) + ".1f-2e.tmp";
    writeFileSync(abandoned, "");
    age(abandoned, 6 * day);
    const earlier = join(cacheDir, "v1", "ab", Buffer.alloc(64, "ab").toString());
    mkdirSync(join(earlier, ".."), { recursive: true });
    writeFileSync(earlier, "bun-test-cache-entry 1\n");
    age(earlier, 6 * day);
    // Not an entry: it stays, whatever its age.
    const foreign = join(cacheDir, "v3", "notes.txt");
    writeFileSync(foreign, "");
    age(foreign, 6 * day);
    writeFileSync(trimFile, `${Math.floor(Date.now() / 1000) - 2 * day}\n`);

    const third = await run(cwd);
    expect(takeRan(cwd)).toEqual([]);
    expect(third.stderr).toContain("cache trim 2");
    expect(Object.keys(entries(cacheDir)).sort()).toEqual(
      Object.values(second.keys)
        .map(key => `v3/${key.slice(0, 2)}/${key}`)
        .sort(),
    );
    expect({ abandoned: existsSync(abandoned), earlier: existsSync(earlier), foreign: existsSync(foreign) }).toEqual({
      abandoned: false,
      earlier: false,
      foreign: true,
    });
    expect(Math.abs(Number(readFileSync(trimFile, "utf8")) - Date.now() / 1000)).toBeLessThan(day);
    expect(third.exitCode).toBe(0);

    // An entry that is younger than five days stays.
    ageStored(cacheDir, second.keys["a.test.ts"], 4 * day);
    writeFileSync(join(cwd, "a.test.ts"), logged("a") + "// edited\n");
    writeFileSync(trimFile, `${Math.floor(Date.now() / 1000) - 2 * day}\n`);
    const fourth = await run(cwd);
    expect(fourth.stderr).toContain("cache trim 0");
    expect(existsSync(entryPath(cacheDir, second.keys["a.test.ts"]))).toBe(true);
  });

  test("--clear-cache removes every result and nothing else, and runs no test", async () => {
    using dir = tempDir("test-cache-clear", loggedFixture);
    const cwd = String(dir);
    const cacheDir = join(cwd, ".test-cache");
    await run(cwd);
    expect(takeRan(cwd).sort()).toEqual(["a", "b", "c"]);
    expect(Object.keys(entries(cacheDir))).toHaveLength(3);

    const cleared = await run(cwd, ["--clear-cache"]);
    expect(cleared.stderr).toContain(`Removed 3 cached test results from ${cacheDir}`);
    expect(cleared.stderr).not.toContain("pass");
    expect(takeRan(cwd)).toEqual([]);
    expect(existsSync(cacheDir)).toBe(false);
    expect(cleared.exitCode).toBe(0);

    const again = await run(cwd, ["--clear-cache", "--cache"]);
    expect(again.stderr).toContain("Removed 0 cached test results");
    expect(again.exitCode).toBe(0);

    const after = await run(cwd);
    expect(takeRan(cwd).sort()).toEqual(["a", "b", "c"]);
    expect(after.exitCode).toBe(0);

    // What the cache did not put there stays, and so does the directory that holds it.
    writeFileSync(join(cacheDir, "mine.txt"), "");
    writeFileSync(join(cacheDir, "v3", "notes.txt"), "");
    const kept = await run(cwd, ["--clear-cache"]);
    expect(kept.stderr).toContain("Removed 3 cached test results");
    expect((readdirSync(cacheDir, { recursive: true }) as string[]).sort()).toEqual([
      "mine.txt",
      "v3",
      join("v3", "notes.txt"),
    ]);
    expect(kept.exitCode).toBe(0);
  });

  test("--clear-cache says so when there is no cache directory", async () => {
    using dir = tempDir("test-cache-clear-none", loggedFixture);
    const cleared = await run(String(dir), ["--clear-cache"], { BUN_TEST_CACHE_DIR: "0" });
    expect(cleared.stderr).toContain("There is no test cache directory.");
    expect(takeRan(String(dir))).toEqual([]);
    expect(cleared.exitCode).toBe(0);
  });
});
