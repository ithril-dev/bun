import { spawnSync } from "bun";
import { describe, expect, test } from "bun:test";
import { bunEnv, bunExe, tempDir } from "harness";
import { cpSync, existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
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
  stderr: string;
  exitCode: number;
};

async function run(cwd: string, args: string[] = ["--cache"], env: Record<string, string> = {}): Promise<Run> {
  await using proc = Bun.spawn({
    cmd: [bunExe(), "test", ...args],
    cwd,
    env: { ...bunEnv, BUN_DEBUG_TEST_CACHE: "1", BUN_TEST_CACHE_DIR: join(cwd, ".test-cache"), ...env },
    stdout: "pipe",
    stderr: "pipe",
    stdin: "ignore",
  });
  const [stderr, exitCode] = await Promise.all([proc.stderr.text(), proc.exited]);
  const keys: Record<string, string> = {};
  let dir: string | undefined;
  for (const line of stderr.split(/\r?\n/)) {
    const key = /^cache key (.+) (\S+)$/.exec(line);
    if (key) keys[key[1]] = key[2];
    const cacheDir = /^cache dir (.+)$/.exec(line);
    if (cacheDir) dir = cacheDir[1];
  }
  return { dir, keys, stderr, exitCode };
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

  test("--changed shares its module graph: same keys, only for the files it keeps", async () => {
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

  test("a file that imports something missing still has a key that follows its contents", async () => {
    using dir = tempDir("test-cache-broken", {
      "broken.test.ts": `
        import { test } from "bun:test";
        import "./missing";
        test("never runs", () => {});
      `,
    });
    const first = await run(String(dir));
    const second = await run(String(dir));

    expect(first.keys["broken.test.ts"]).toMatch(sha256Hex);
    expect(second.keys).toEqual(first.keys);
    expect(second.exitCode).toBe(1);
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

/** Every stored entry: path relative to the cache directory -> contents. */
function entries(cacheDir: string): Record<string, string> {
  if (!existsSync(cacheDir)) return {};
  const found: Record<string, string> = {};
  for (const name of readdirSync(cacheDir, { recursive: true }) as string[]) {
    const path = join(cacheDir, name);
    if (/^[0-9a-f]{64}$/.test(name.split(/[\\/]/).at(-1)!))
      found[name.replaceAll("\\", "/")] = readFileSync(path, "utf8");
  }
  return found;
}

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
        .map(key => `v1/${key.slice(0, 2)}/${key}`)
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

    expect(Object.keys(stored)).toEqual([`v1/${key.slice(0, 2)}/${key}`]);
    expect(Object.values(stored)[0].replace(/^elapsed_ns \d+$/m, "elapsed_ns <ns>")).toBe(
      [
        "bun-test-cache-entry 1",
        `key ${key}`,
        "file sub/counts.test.ts",
        "pass 2",
        "skip 1",
        "todo 1",
        "expectations 2",
        "filtered 0",
        "elapsed_ns <ns>",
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
    ["of another format", (entry: string) => entry.replace("bun-test-cache-entry 1", "bun-test-cache-entry 2")],
    ["of another key", (entry: string) => entry.replace(/^key ../m, "key zz")],
    ["without a count", (entry: string) => entry.replace(/^pass \d+\n/m, "")],
    ["with a count that is no number", (entry: string) => entry.replace(/^pass \d+$/m, "pass many")],
  ])("an entry that is %s is a miss and is written again", async (_, corrupt) => {
    using dir = tempDir("test-cache-corrupt", loggedFixture);
    const cwd = String(dir);
    const cacheDir = join(cwd, ".test-cache");
    const first = await run(cwd);
    takeRan(cwd);
    const stored = entries(cacheDir);
    const key = first.keys["b.test.ts"];
    const path = `v1/${key.slice(0, 2)}/${key}`;
    writeFileSync(join(cacheDir, path), corrupt(stored[path]));

    const second = await run(cwd);
    expect(takeRan(cwd)).toEqual(["b"]);
    expect(report(second.stderr)).toEqual({
      cached: ["a.test.ts (cached) 1 pass", "c.test.ts (cached) 1 pass"],
      totals: ["3 pass", "0 fail", "3 expect() calls"],
      ran: "Ran 3 tests across 3 files (2 cached).",
    });
    expect(second.exitCode).toBe(0);
    const strip = (entry: string) => entry.replace(/^elapsed_ns \d+$/m, "");
    expect(strip(entries(cacheDir)[path])).toBe(strip(stored[path]));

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
      `v1/${first.keys["a.test.ts"].slice(0, 2)}/${first.keys["a.test.ts"]}`,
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

  test("a file that reads a snapshot file runs every time", async () => {
    using dir = tempDir("test-cache-snapshot", {
      "snap.test.ts": logged("snap", `expect({ a: 1 }).toMatchSnapshot();`),
      "b.test.ts": logged("b"),
    });
    const cwd = String(dir);
    // Writes the snapshot: bunEnv has CI set, where that needs --update-snapshots.
    await run(cwd, ["--cache", "--update-snapshots"]);
    takeRan(cwd);
    await run(cwd);
    expect(takeRan(cwd).sort()).toEqual(["b", "snap"]);
    const again = await run(cwd);
    expect(takeRan(cwd)).toEqual(["snap"]);
    expect(report(again.stderr).cached).toEqual(["b.test.ts (cached) 1 pass"]);
    expect(again.exitCode).toBe(0);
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
    ["--parallel", ["--parallel=2"]],
    ["--reporter", ["--reporter=junit", "--reporter-outfile=report.xml"]],
    ["--cpu-prof", ["--cpu-prof", "--cpu-prof-dir=profiles"]],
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
    if (reason !== "--randomize" && reason !== "--parallel" && reason !== "--cpu-prof")
      expect(lines(bypassed.stderr)).toEqual(lines(without.stderr));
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
