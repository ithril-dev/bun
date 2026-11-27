import { spawnSync } from "bun";
import { describe, expect, test } from "bun:test";
import { bunEnv, bunExe, tempDir } from "harness";
import { cpSync, existsSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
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
    ["with a count above u32", (entry: string) => entry.replace(/^pass \d+$/m, "pass 4294967296")],
    ["with a count that would overflow the totals", (entry: string) => entry.replace(/^pass \d+$/m, "pass 4294967295")],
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
    const path = `v1/${key.slice(0, 2)}/${key}`;
    writeFileSync(join(cacheDir, path), corrupt(stored[path]));

    const second = await run(cwd);
    expect(takeRan(cwd)).toEqual(["b"]);
    expect(second.misses).toEqual({ "b.test.ts": "the entry is not valid" });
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
    ["--parallel", ["--parallel=2"]],
    ["--reporter", ["--reporter=junit", "--reporter-outfile=report.xml"]],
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
    if (reason !== "--randomize" && reason !== "--parallel" && reason !== "--cpu-prof")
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

  test("--watch runs every file and leaves the cache alone", async () => {
    using dir = tempDir("test-cache-bypass-watch", loggedFixture);
    const cwd = String(dir);
    const cacheDir = join(cwd, ".test-cache");
    await run(cwd);
    takeRan(cwd);
    const stored = entries(cacheDir);
    expect(Object.keys(stored)).toHaveLength(3);

    await using proc = Bun.spawn({
      cmd: [bunExe(), "test", "--cache", "--watch"],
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

    expect(stderr).toContain("cache bypass --watch");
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
      expect(after.misses).toEqual({ "a.test.ts": "no entry", "b.test.ts": "no entry" });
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

  test("a tracked variable that is not set is not one that is set to anything", async () => {
    using dir = tempDir("test-cache-env-unset", loggedFixture);
    const cwd = String(dir);
    const unset = await runAfter(cwd, () => {}, ["--cache"], { TZ: "" }, { TZ: undefined });
    expect(unset.ran).toEqual(["a", "b", "c"]);
    expect(unset.exitCode).toBe(0);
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
      expect({
        ran: takeRan(cwd).sort(),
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
