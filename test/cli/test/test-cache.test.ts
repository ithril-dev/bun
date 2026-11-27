import { spawnSync } from "bun";
import { describe, expect, test } from "bun:test";
import { bunEnv, bunExe, tempDir } from "harness";
import { cpSync, writeFileSync } from "node:fs";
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
  test("is stable across identical runs, and the tests still run", async () => {
    using dir = tempDir("test-cache-stable", fixture);
    const first = await run(String(dir));
    const second = await run(String(dir));

    expect(Object.keys(first.keys).sort()).toEqual(["a.test.ts", "b.test.ts"]);
    expect(first.keys["a.test.ts"]).toMatch(sha256Hex);
    expect(first.keys["b.test.ts"]).toMatch(sha256Hex);
    expect(first.keys["a.test.ts"]).not.toBe(first.keys["b.test.ts"]);
    expect(second.keys).toEqual(first.keys);
    expect(second.stderr).toContain("a.test.ts:");
    expect(second.stderr).toContain("b.test.ts:");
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
