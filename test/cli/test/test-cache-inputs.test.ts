// What a test file reads while it runs is an input of its cached result (`bun test --cache`).
// Apart from test-cache.test.ts, which is about what is known before a file runs and is 2,500 lines long.
import { suffix } from "bun:ffi";
import { Database } from "bun:sqlite";
import { beforeAll, describe, expect, test } from "bun:test";
import { bunEnv, bunExe, isASAN, isLinux, isWindows, tempDir } from "harness";
import {
  chmodSync,
  cpSync,
  existsSync,
  lutimesSync,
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

type Run = {
  /** Test file -> why it has no key (`cache skip`). */
  skips: Record<string, string>;
  /** Test file -> why it ran although it has a key (`cache miss`). */
  misses: Record<string, string>;
  /** Test file -> why its result was not stored (`cache nostore`). */
  unstored: Record<string, string>;
  /** The test files whose result was shown and not run. */
  cached: string[];
  /** The names that the tests which ran left in `ran.log`, sorted. */
  ran: string[];
  stderr: string;
  exitCode: number;
};

/**
 * A file that was modified just before a test file ran is not stored as something it read: the test may have
 * written it. So what a fixture holds is made an hour old, and so are the directories, which a new file modifies.
 */
function age(dir: string) {
  const anHourAgo = new Date(Date.now() - 3_600_000);
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === ".test-cache") continue;
    const path = join(dir, entry.name);
    if (entry.isDirectory()) age(path);
    else if (entry.isSymbolicLink()) lutimesSync(path, anHourAgo, anHourAgo);
    else utimesSync(path, anHourAgo, anHourAgo);
  }
  utimesSync(dir, anHourAgo, anHourAgo);
}

async function run(cwd: string, args: string[] = [], env: Record<string, string | undefined> = {}): Promise<Run> {
  age(cwd);
  await using proc = Bun.spawn({
    cmd: [bunExe(), "test", "--cache", ...args],
    cwd,
    env: { ...bunEnv, BUN_DEBUG_TEST_CACHE: "1", BUN_TEST_CACHE_DIR: join(cwd, ".test-cache"), ...env },
    stdout: "pipe",
    stderr: "pipe",
    stdin: "ignore",
  });
  const [stderr, exitCode] = await Promise.all([proc.stderr.text(), proc.exited]);
  const why = { skip: {}, miss: {}, nostore: {} } as Record<string, Record<string, string>>;
  const cached: string[] = [];
  for (const line of stderr.split(/\r?\n/)) {
    const reason = /^cache (skip|miss|nostore) (\S+) \((.*)\)$/.exec(line);
    if (reason) why[reason[1]][reason[2]] = reason[3];
    const hit = /^cache hit (\S+)$/.exec(line);
    if (hit) cached.push(hit[1]);
  }
  const log = join(cwd, "ran.log");
  const ran = existsSync(log) ? readFileSync(log, "utf8").split("\n").filter(Boolean).sort() : [];
  rmSync(log, { force: true });
  return { skips: why.skip, misses: why.miss, unstored: why.nostore, cached: cached.sort(), ran, stderr, exitCode };
}

/** What of a run says whether files ran, and why: `misses` has the files that ran because of something they read. */
const outcome = ({ ran, cached, misses, unstored, skips, exitCode }: Run) => ({
  ran,
  cached,
  // "no entry" is every file of a first run, and a file whose key has changed ("no entry: <what changed>").
  misses: Object.fromEntries(Object.entries(misses).filter(([, why]) => !why.startsWith("no entry"))),
  unstored,
  skips,
  exitCode,
});

const stored = (ran: string[]) => ({ ran, cached: [], misses: {}, unstored: {}, skips: {}, exitCode: 0 });
const hit = (...cached: string[]) => ({ ran: [], cached, misses: {}, unstored: {}, skips: {}, exitCode: 0 });

/** A test file whose one test leaves `name` in `ran.log` and then runs `body`. Its log is outside what it reads. */
const testFile = (name: string, body: string, imports = "") => `
  import { test, expect } from "bun:test";
  import fs from "node:fs";
  import { join } from "node:path";
  ${imports}
  const dir = import.meta.dir;
  test("${name}", async () => {
    fs.appendFileSync(join(process.cwd(), "ran.log"), "${name}\\n");
    ${body}
  });
`;

/** No lockfile is needed: the fixtures import no package. The name keeps `bun test` from looking above the directory. */
const project = { "package.json": JSON.stringify({ name: "inputs" }) };

describe.concurrent("bun test --cache and a file that a test reads", () => {
  test("a test that reads data.txt runs again when it changes, and only then (oven-sh/bun#49342)", async () => {
    using dir = tempDir("test-cache-inputs-49342", {
      ...project,
      "data.txt": "expected",
      "reads.test.ts": `
        import { test, expect } from "bun:test";
        import { appendFileSync, readFileSync } from "node:fs";
        test("reads", () => {
          appendFileSync(import.meta.dir + "/ran.log", "reads\\n");
          expect(readFileSync(import.meta.dir + "/data.txt", "utf8")).toBe("expected");
        });
      `,
    });
    const cwd = String(dir);
    expect(outcome(await run(cwd))).toEqual(stored(["reads"]));
    expect(outcome(await run(cwd))).toEqual(hit("reads.test.ts"));

    writeFileSync(join(cwd, "data.txt"), "changed");
    const broken = await run(cwd);
    expect(broken.stderr).toContain('Expected: "expected"');
    expect(outcome(broken)).toEqual({
      ran: ["reads"],
      cached: [],
      misses: { "reads.test.ts": "data.txt changed" },
      unstored: { "reads.test.ts": "it did not pass" },
      skips: {},
      exitCode: 1,
    });

    // Both states of the file have a result once each has passed: going back is a hit.
    writeFileSync(join(cwd, "data.txt"), "expected");
    expect(outcome(await run(cwd))).toEqual(hit("reads.test.ts"));
  });

  type Change = "edit" | "add" | "add nested" | "remove";
  const families: [name: string, body: string, change: Change, imports?: string][] = [
    ["fs.readFileSync", `fs.readFileSync(join(dir, "data/input.txt"), "utf8");`, "edit"],
    [
      "fs.readFile with a callback",
      `await new Promise((resolve, reject) =>
         fs.readFile(join(dir, "data/input.txt"), (err, data) => (err ? reject(err) : resolve(data))));`,
      "edit",
    ],
    ["fs.promises.readFile", `await fs.promises.readFile(join(dir, "data/input.txt"));`, "edit"],
    ["a relative path", `fs.readFileSync("data/input.txt");`, "edit"],
    [
      "fs.openSync and fs.readSync",
      `const fd = fs.openSync(join(dir, "data/input.txt"), "r");
       fs.readSync(fd, Buffer.alloc(16));
       fs.closeSync(fd);`,
      "edit",
    ],
    [
      "fs.promises.open",
      `const handle = await fs.promises.open(join(dir, "data/input.txt"));
       await handle.readFile();
       await handle.close();`,
      "edit",
    ],
    [
      "fs.createReadStream",
      `for await (const chunk of fs.createReadStream(join(dir, "data/input.txt"))) expect(chunk.length).toBeGreaterThan(0);`,
      "edit",
    ],
    ["Bun.file().text()", `await Bun.file(join(dir, "data/input.txt")).text();`, "edit"],
    ["Bun.file().stream()", `await new Response(Bun.file(join(dir, "data/input.txt")).stream()).text();`, "edit"],
    ["Bun.file().exists()", `await Bun.file(join(dir, "data/input.txt")).exists();`, "remove"],
    ["Bun.file().size", `expect(Bun.file(join(dir, "data/input.txt")).size).toBeGreaterThan(0);`, "edit"],
    ["Bun.file().stat()", `await Bun.file(join(dir, "data/input.txt")).stat();`, "edit"],
    ["fetch() of a file: URL", `await (await fetch(Bun.pathToFileURL(join(dir, "data/input.txt")))).text();`, "edit"],
    ["fs.statSync", `fs.statSync(join(dir, "data/input.txt"));`, "edit"],
    ["fs.lstatSync", `fs.lstatSync(join(dir, "data/input.txt"));`, "edit"],
    ["fs.promises.stat", `await fs.promises.stat(join(dir, "data/input.txt"));`, "edit"],
    ["fs.existsSync", `fs.existsSync(join(dir, "data/input.txt"));`, "remove"],
    ["fs.accessSync", `fs.accessSync(join(dir, "data/input.txt"));`, "remove"],
    [
      "fs.copyFileSync",
      `fs.copyFileSync(join(dir, "data/input.txt"), join(os.tmpdir(), "copy-" + process.pid));`,
      "edit",
      `import os from "node:os";`,
    ],
    ["fs.readdirSync", `fs.readdirSync(join(dir, "data"));`, "add"],
    ["fs.promises.readdir", `await fs.promises.readdir(join(dir, "data"), { withFileTypes: true });`, "add"],
    ["fs.readdirSync, recursive", `fs.readdirSync(join(dir, "data"), { recursive: true });`, "add nested"],
    [
      "fs.promises.readdir, recursive",
      `await fs.promises.readdir(join(dir, "data"), { recursive: true });`,
      "add nested",
    ],
    [
      "fs.opendirSync",
      `const opened = fs.opendirSync(join(dir, "data")); while (opened.readSync()); opened.closeSync();`,
      "add",
    ],
    ["Bun.Glob.scanSync", `Array.from(new Bun.Glob("**/*.txt").scanSync({ cwd: join(dir, "data") }));`, "add nested"],
    ["Bun.Glob.scan", `await Array.fromAsync(new Bun.Glob("*.txt").scan({ cwd: join(dir, "data") }));`, "add"],
    ["fs.globSync", `fs.globSync("*.txt", { cwd: join(dir, "data") });`, "add"],
    [
      "fs.promises.glob",
      `await Array.fromAsync(fs.promises.glob("**/*.txt", { cwd: join(dir, "data") }));`,
      "add nested",
    ],
    ["Bun.mmap", `Bun.mmap(join(dir, "data/input.txt"), { shared: false });`, "edit"],
    [
      "fs.watchFile",
      `fs.watchFile(join(dir, "data/input.txt"), () => {}); fs.unwatchFile(join(dir, "data/input.txt"));`,
      "edit",
    ],
    ["fs.watch", `fs.watch(join(dir, "data/input.txt")).close();`, "edit"],
    ["fs.watch of a directory", `fs.watch(join(dir, "data")).close();`, "add"],
    [
      "fs.promises.watch",
      `const events = fs.promises.watch(join(dir, "data"), { signal: AbortSignal.timeout(1) });
       expect(Array.fromAsync(events)).rejects.toThrow();`,
      "add",
    ],
    ["fs.statfsSync", `fs.statfsSync(join(dir, "data/input.txt"));`, "remove"],
    ["Module._stat", `Module._stat(join(dir, "data/input.txt"));`, "remove", `import Module from "node:module";`],
    [
      "an operation that fails: fs.mkdirSync",
      `expect(() => fs.mkdirSync(join(dir, "data/input.txt"))).toThrow();`,
      "remove",
    ],
    [
      "an operation that fails: fs.promises.open to make a file",
      `expect(fs.promises.open(join(dir, "data/input.txt"), "wx")).rejects.toThrow();`,
      "remove",
    ],
    [
      "Database.setCustomSQLite",
      `try { Database.setCustomSQLite(join(dir, "data/input.txt")); } catch {}`,
      "edit",
      `import { Database } from "bun:sqlite";`,
    ],
    [
      "bun:sqlite, ATTACH",
      `new Database(":memory:").run("attach ? as other", [join(dir, "data/input.sqlite")]);`,
      "edit",
      `import { Database } from "bun:sqlite";`,
    ],
    [
      "node:sqlite, ATTACH",
      `new DatabaseSync(":memory:").exec("attach '" + join(dir, "data/input.sqlite").replaceAll("'", "''") + "' as other");`,
      "edit",
      `import { DatabaseSync } from "node:sqlite";`,
    ],
    // What was read is no image, no certificate and no library: each of these has read it before it says so.
    ["Bun.Image of a path", `expect(new Bun.Image(join(dir, "data/input.txt")).metadata()).rejects.toThrow();`, "edit"],
    [
      "the certificate of Bun.serve by its path",
      `const file = join(dir, "data/input.txt");
       expect(() => Bun.serve({ port: 0, fetch: () => new Response(), tls: { certFile: file, keyFile: file } })).toThrow();`,
      "edit",
    ],
    [
      "loadExtension() of a database",
      `expect(() => new Database(":memory:").loadExtension(join(dir, "data/input.txt"))).toThrow();`,
      "edit",
      `import { Database } from "bun:sqlite";`,
    ],
    [
      "a file of a directory route of Bun.serve",
      `using server = Bun.serve({ port: 0, routes: { "/files/*": { dir: join(dir, "data") } } });
       expect((await fetch(new URL("/files/input.txt", server.url))).status).toBe(200);`,
      "edit",
    ],
    [
      "Bun.FileSystemRouter",
      `new Bun.FileSystemRouter({ style: "nextjs", dir: join(dir, "data"), fileExtensions: [".txt"] });`,
      "add nested",
    ],
    [
      "require() of a file that is not in the module graph",
      `createRequire(import.meta.url)("./data/input.json");`,
      "edit",
      `import { createRequire } from "node:module";`,
    ],
    [
      "bun:sqlite",
      `new Database(join(dir, "data/input.sqlite"), { readonly: true }).query("select 1").get();`,
      "edit",
      `import { suffix } from "bun:ffi";
import { Database } from "bun:sqlite";`,
    ],
    [
      "node:sqlite",
      `new DatabaseSync(join(dir, "data/input.sqlite"), { readOnly: true }).close();`,
      "edit",
      `import { DatabaseSync } from "node:sqlite";`,
    ],
  ];

  // A row that is shorter than the parameters would get the `done` callback for the last of them.
  // Bun.mmap does not exist on Windows.
  const here = families.filter(([name]) => !isWindows || name !== "Bun.mmap");
  test.each(here.map(([name, body, change, imports = ""]) => [name, body, change, imports] as const))(
    "%s",
    async (name, body, change, imports) => {
      using dir = tempDir("test-cache-inputs-family", {
        ...project,
        "data/input.txt": "one",
        "data/input.json": `{ "value": 1 }`,
        "data/nested/kept.txt": "kept",
        "other/unrelated.txt": "unrelated",
        "t.test.ts": testFile("t", body, imports),
      });
      const cwd = String(dir);
      const database = join(cwd, "data/input.sqlite");
      {
        using db = new Database(database);
        db.run("create table rows (value text)");
      }
      expect(outcome(await run(cwd))).toEqual(stored(["t"]));
      expect(outcome(await run(cwd))).toEqual(hit("t.test.ts"));

      // What it did not read is not its input: a file that changes, one that appears and a directory that does.
      writeFileSync(join(cwd, "other/unrelated.txt"), "unrelated, edited");
      writeFileSync(join(cwd, "other/new.txt"), "new");
      mkdirSync(join(cwd, "elsewhere"));
      expect(outcome(await run(cwd))).toEqual(hit("t.test.ts"));

      let input = "data/input.txt";
      if (name.includes("sqlite")) {
        input = "data/input.sqlite";
        using db = new Database(database);
        db.run("insert into rows values ('a')");
      } else if (name.startsWith("require()")) {
        input = "data/input.json";
        writeFileSync(join(cwd, input), `{ "value": 22 }`);
      } else if (change === "edit") {
        writeFileSync(join(cwd, input), "three!");
      } else if (change === "remove") {
        rmSync(join(cwd, input));
        // The test throws without it: what matters is that it ran.
      } else if (change === "add") {
        input = "data";
        writeFileSync(join(cwd, "data/added.txt"), "added");
      } else {
        input = "data/nested";
        writeFileSync(join(cwd, "data/nested/added.txt"), "added");
      }
      const after = await run(cwd);
      expect({ ran: after.ran, cached: after.cached, misses: after.misses }).toEqual({
        ran: ["t"],
        cached: [],
        misses: { "t.test.ts": `${input} changed` },
      });
    },
  );

  test("what the names of a directory that is listed are is an input", async () => {
    using dir = tempDir("test-cache-inputs-kinds", {
      ...project,
      "data/entry": "",
      "t.test.ts": testFile("t", `fs.readdirSync(join(dir, "data"), { withFileTypes: true });`),
    });
    const cwd = String(dir);
    expect(outcome(await run(cwd))).toEqual(stored(["t"]));
    expect(outcome(await run(cwd))).toEqual(hit("t.test.ts"));
    rmSync(join(cwd, "data/entry"));
    mkdirSync(join(cwd, "data/entry"));
    expect((await run(cwd)).misses).toEqual({ "t.test.ts": "data changed" });
  });

  test.skipIf(isWindows)("where a symbolic link leads is an input", async () => {
    using dir = tempDir("test-cache-inputs-links", {
      ...project,
      "one/data.txt": "same size",
      "two/data.txt": "same size",
      "link.test.ts": testFile("link", `fs.readlinkSync(join(dir, "to-file"));`),
      "above.test.ts": testFile("above", `fs.realpathSync(join(dir, "to-dir/data.txt"));`),
      "neither.test.ts": testFile("neither", `fs.readFileSync(join(dir, "one/data.txt"));`),
    });
    const cwd = String(dir);
    const link = (to: string) => {
      rmSync(join(cwd, "to-file"), { force: true });
      rmSync(join(cwd, "to-dir"), { force: true });
      symlinkSync(join(to, "data.txt"), join(cwd, "to-file"));
      symlinkSync(to, join(cwd, "to-dir"));
    };
    link("one");
    expect(outcome(await run(cwd, ["--isolate"]))).toEqual(stored(["above", "link", "neither"]));
    expect(outcome(await run(cwd, ["--isolate"]))).toEqual(hit("above.test.ts", "link.test.ts", "neither.test.ts"));
    link("two");
    expect(outcome(await run(cwd, ["--isolate"]))).toEqual({
      ...stored(["above", "link"]),
      cached: ["neither.test.ts"],
      misses: { "above.test.ts": "to-dir changed", "link.test.ts": "to-file changed" },
    });
  });

  test.skipIf(isWindows)(
    "Bun.which: an executable that appears earlier in PATH, and one that is no longer executable",
    async () => {
      using dir = tempDir("test-cache-inputs-which", {
        ...project,
        "first/keep.txt": "",
        "last/tool": "#!/bin/sh\n",
        "path.test.ts": testFile(
          "path",
          `expect(Bun.which("tool", { PATH: [join(dir, "first"), "last"].join(":"), cwd: dir })).toBeString();`,
        ),
        "slash.test.ts": testFile("slash", `Bun.which("./last/tool", { cwd: dir });`),
      });
      const cwd = String(dir);
      chmodSync(join(cwd, "last/tool"), 0o755);
      expect(outcome(await run(cwd, ["--isolate"]))).toEqual(stored(["path", "slash"]));
      expect(outcome(await run(cwd, ["--isolate"]))).toEqual(hit("path.test.ts", "slash.test.ts"));
      writeFileSync(join(cwd, "first/tool"), "#!/bin/sh\n", { mode: 0o755 });
      expect(outcome(await run(cwd, ["--isolate"]))).toEqual({
        ...stored(["path"]),
        cached: ["slash.test.ts"],
        misses: { "path.test.ts": "first/tool changed" },
      });
      chmodSync(join(cwd, "last/tool"), 0o644);
      expect(outcome(await run(cwd, ["--isolate"]))).toEqual({
        ...stored(["path", "slash"]),
        misses: { "path.test.ts": "last/tool changed", "slash.test.ts": "last/tool changed" },
      });
    },
  );

  test.skipIf(!isWindows)("Bun.which on Windows: an executable that appears earlier in PATH", async () => {
    using dir = tempDir("test-cache-inputs-which-windows", {
      ...project,
      "first/keep.txt": "",
      "last/tool.exe": "",
      "t.test.ts": testFile(
        "t",
        `expect(Bun.which("tool", { PATH: [join(dir, "first"), join(dir, "last")].join(";"), cwd: dir })).toBeString();`,
      ),
    });
    const cwd = String(dir);
    expect(outcome(await run(cwd))).toEqual(stored(["t"]));
    expect(outcome(await run(cwd))).toEqual(hit("t.test.ts"));
    writeFileSync(join(cwd, "first/tool.exe"), "");
    expect((await run(cwd)).misses).toEqual({ "t.test.ts": "first changed" });
  });

  test("process.chdir: whether the directory is there", async () => {
    using dir = tempDir("test-cache-inputs-chdir", {
      ...project,
      "data/keep.txt": "",
      "t.test.ts": testFile("t", `expect(() => process.chdir(join(dir, "data/sub"))).toThrow();`),
    });
    const cwd = String(dir);
    expect(outcome(await run(cwd))).toEqual(stored(["t"]));
    expect(outcome(await run(cwd))).toEqual(hit("t.test.ts"));
    mkdirSync(join(cwd, "data/sub"));
    expect((await run(cwd)).misses).toEqual({ "t.test.ts": "data/sub changed" });
  });

  // Until a checkpoint, what was committed is in the -wal file and the database file is as it was.
  test("what another process has committed to a database in WAL mode is an input", async () => {
    using dir = tempDir("test-cache-inputs-wal", {
      ...project,
      "t.test.ts": testFile(
        "t",
        `using db = new Database(join(dir, "data.sqlite")); db.query("select count(*) from rows").get();`,
        `import { Database } from "bun:sqlite";`,
      ),
    });
    const cwd = String(dir);
    const path = join(cwd, "data.sqlite");
    {
      using db = new Database(path);
      db.run("pragma journal_mode = wal");
      db.run("create table rows (value text)");
    }
    // SQLite makes the -wal and removes it: that alone does not keep the result from being stored.
    expect(outcome(await run(cwd))).toEqual(stored(["t"]));
    expect(outcome(await run(cwd))).toEqual(hit("t.test.ts"));
    using other = new Database(path);
    other.run("pragma wal_autocheckpoint = 0");
    const before = readFileSync(path);
    other.run("insert into rows values ('a')");
    expect(readFileSync(path).equals(before)).toBe(true);
    const after = await run(cwd);
    expect({ ran: after.ran, misses: after.misses }).toEqual({
      ran: ["t"],
      misses: { "t.test.ts": "data.sqlite-wal changed" },
    });
  });

  // If one of these is implemented, it needs a hook.
  test('process.binding("fs") reads nothing', () => {
    const binding = (process as any).binding("fs");
    const works = Object.keys(binding).filter(name => {
      if (typeof binding[name] !== "function") return false;
      try {
        binding[name](import.meta.path);
        return true;
      } catch (error) {
        return !(error as Error).message.includes("not implemented");
      }
    });
    expect(works).toEqual([]);
  });

  test("a file that is not there is an input: making it runs the test again", async () => {
    using dir = tempDir("test-cache-inputs-absent", {
      ...project,
      "data/present.txt": "present",
      "t.test.ts": testFile(
        "t",
        `expect(fs.existsSync(join(dir, "data/optional.json"))).toBe(false);
         expect(await Bun.file(join(dir, "data/other.json")).exists()).toBe(false);`,
      ),
    });
    const cwd = String(dir);
    expect(outcome(await run(cwd))).toEqual(stored(["t"]));
    expect(outcome(await run(cwd))).toEqual(hit("t.test.ts"));

    writeFileSync(join(cwd, "data/optional.json"), "{}");
    expect(outcome(await run(cwd))).toEqual({
      ran: ["t"],
      cached: [],
      misses: { "t.test.ts": "data/optional.json changed" },
      unstored: { "t.test.ts": "it did not pass" },
      skips: {},
      exitCode: 1,
    });
  });

  test("what is outside the project, in node_modules or in the cache is not an input", async () => {
    using outside = tempDir("test-cache-inputs-outside", { "data.txt": "outside" });
    using dir = tempDir("test-cache-inputs-scope", {
      ...project,
      "bun.lock": "",
      "node_modules/dep/data.txt": "installed",
      "t.test.ts": testFile(
        "t",
        `fs.readFileSync(${JSON.stringify(join(String(outside), "data.txt"))});
         fs.readFileSync(join(dir, "node_modules/dep/data.txt"));
         fs.readdirSync(join(dir, ".test-cache"));`,
      ),
    });
    const cwd = String(dir);
    mkdirSync(join(cwd, ".test-cache"));
    expect(outcome(await run(cwd))).toEqual(stored(["t"]));
    writeFileSync(join(String(outside), "data.txt"), "outside, edited");
    writeFileSync(join(cwd, "node_modules/dep/data.txt"), "installed, edited");
    expect(outcome(await run(cwd))).toEqual(hit("t.test.ts"));
    const lists = Object.values(records(cwd));
    // The test writes `ran.log` in the project.
    expect(lists.map(list => list.match(/^input .*$/gm))).toEqual([["input access dir:rwx ."]]);
  });

  test("a file that the test writes and then reads keeps its result from being stored", async () => {
    using dir = tempDir("test-cache-inputs-written", {
      ...project,
      "out/keep.txt": "",
      "writes.test.ts": testFile(
        "writes",
        `fs.writeFileSync(join(dir, "out/made.txt"), String(Math.random()));
         expect(fs.readFileSync(join(dir, "out/made.txt"), "utf8")).not.toBe("");`,
      ),
      "only-writes.test.ts": testFile("only-writes", `fs.writeFileSync(join(dir, "out/log.txt"), "written");`),
    });
    const cwd = String(dir);
    const expected = {
      ran: ["only-writes", "writes"],
      cached: [],
      misses: {},
      unstored: { "writes.test.ts": "out/made.txt was modified while it ran, or just before" },
      skips: {},
      exitCode: 0,
    };
    expect(outcome(await run(cwd, ["--isolate"]))).toEqual(expected);
    // Every time: it is never a file that the test did not just write.
    expect(outcome(await run(cwd, ["--isolate"]))).toEqual({
      ...expected,
      ran: ["writes"],
      cached: ["only-writes.test.ts"],
    });
  });

  test("a file that is not older than the run is not stored as something that was read", async () => {
    using dir = tempDir("test-cache-inputs-fresh", {
      ...project,
      "data/input.txt": "one",
      "t.test.ts": testFile("t", `fs.readFileSync(join(dir, "data/input.txt"));`),
    });
    const cwd = String(dir);
    age(cwd);
    // As new as a file that the test would write, however long the test takes to start.
    const later = new Date(Date.now() + 3_600_000);
    utimesSync(join(cwd, "data/input.txt"), later, later);
    // `run` would make it old.
    await using proc = Bun.spawn({
      cmd: [bunExe(), "test", "--cache"],
      cwd,
      env: { ...bunEnv, BUN_DEBUG_TEST_CACHE: "1", BUN_TEST_CACHE_DIR: join(cwd, ".test-cache") },
      stdout: "ignore",
      stderr: "pipe",
      stdin: "ignore",
    });
    const [stderr, exitCode] = await Promise.all([proc.stderr.text(), proc.exited]);
    expect(stderr).toContain("cache nostore t.test.ts (data/input.txt was modified while it ran, or just before)");
    expect(exitCode).toBe(0);
    rmSync(join(cwd, "ran.log"));
    expect(outcome(await run(cwd))).toEqual(stored(["t"]));
    expect(outcome(await run(cwd))).toEqual(hit("t.test.ts"));
  });

  test("a test file that reads thousands of files is cached, and one that reads too many is not", async () => {
    const files: Record<string, string> = {};
    for (let i = 0; i < 3000; i++) files[`data/${i}.txt`] = String(i);
    using dir = tempDir("test-cache-inputs-many", {
      ...project,
      ...files,
      "many.test.ts": testFile(
        "many",
        `for (let i = 0; i < 3000; i++) fs.readFileSync(join(dir, "data", i + ".txt"));`,
      ),
      "too-many.test.ts": testFile(
        "too-many",
        `for (let i = 0; i < 10001; i++) fs.existsSync(join(dir, "data", "none-" + i));`,
      ),
    });
    const cwd = String(dir);
    expect(outcome(await run(cwd, ["--isolate"]))).toEqual({
      ...stored(["many", "too-many"]),
      unstored: { "too-many.test.ts": "it read too many files or variables" },
    });
    const list = Object.values(records(cwd)).join("");
    expect(list.match(/^input read file:[0-9a-f]{64} data\/\d+\.txt$/gm)?.length).toBe(3000);
    expect((await run(cwd, ["--isolate"])).cached).toEqual(["many.test.ts"]);

    writeFileSync(join(cwd, "data/2999.txt"), "edited");
    const after = await run(cwd, ["--isolate"]);
    expect({ ran: after.ran, miss: after.misses["many.test.ts"] }).toEqual({
      ran: ["many", "too-many"],
      miss: "data/2999.txt changed",
    });
    // Four runs over 13,000 files: next to the other tests of this file, a debug build needs more than the default.
  }, 30_000);

  // `dereference` keeps macOS from cloning the directory in one system call, which is not followed (and not stored).
  test.each([
    ["fs.cpSync", `fs.cpSync(join(dir, "data"), to, { recursive: true, dereference: true })`],
    ["fs.promises.cp", `await fs.promises.cp(join(dir, "data"), to, { recursive: true, dereference: true })`],
  ])("%s of a directory is followed file by file", async (_, call) => {
    using dir = tempDir("test-cache-inputs-cp", {
      ...project,
      "data/nested/input.txt": "one",
      "t.test.ts": testFile(
        "t",
        `const to = join(os.tmpdir(), "test-cache-cp-" + process.pid + "-" + Math.random());
         ${call};
         fs.rmSync(to, { recursive: true });`,
        `import os from "node:os";`,
      ),
    });
    const cwd = String(dir);
    expect(outcome(await run(cwd))).toEqual(stored(["t"]));
    expect(outcome(await run(cwd))).toEqual(hit("t.test.ts"));
    writeFileSync(join(cwd, "data/nested/input.txt"), "two");
    expect((await run(cwd)).misses).toEqual({ "t.test.ts": "data/nested/input.txt changed" });
  });
});

/** The lists of what test files read, as stored: path in the cache -> text. */
function records(cwd: string): Record<string, string> {
  const found: Record<string, string> = {};
  const cache = join(cwd, ".test-cache");
  for (const name of readdirSync(cache, { recursive: true }) as string[]) {
    const path = join(cache, name);
    if (!statSync(path).isFile()) continue;
    const text = readFileSync(path, "utf8");
    if (text.startsWith("bun-test-cache-inputs ")) found[name] = text;
  }
  return found;
}

describe.concurrent("bun test --cache and the environment that a test reads", () => {
  const reads = (expression: string) => testFile("t", `expect(${expression}).not.toBe("never");`);

  test.skipIf(!isWindows)("a variable that is read with other capitals is the same variable", async () => {
    using dir = tempDir("test-cache-inputs-env-capitals", {
      ...project,
      "t.test.ts": reads("process.env.Api_Url"),
    });
    const cwd = String(dir);
    expect(outcome(await run(cwd, [], { API_URL: "http://one" }))).toEqual(stored(["t"]));
    expect(outcome(await run(cwd, [], { API_URL: "http://one" }))).toEqual(hit("t.test.ts"));
    expect((await run(cwd, [], { API_URL: "http://two" })).ran).toEqual(["t"]);
  });

  test.each([
    ["process.env.NAME", "process.env.API_URL"],
    ["process.env[name]", `process.env["API" + "_URL"]`],
    ["Bun.env", "Bun.env.API_URL"],
    ["import.meta.env", "import.meta.env.API_URL"],
    ["the in operator", `"API_URL" in process.env`],
    ["hasOwnProperty", `Object.hasOwn(process.env, "API_URL")`],
    ["destructuring", `(({ API_URL }) => API_URL)(process.env)`],
  ])("a variable read through %s is an input, and one that is not read is not", async (_, expression) => {
    using dir = tempDir("test-cache-inputs-env", { ...project, "t.test.ts": reads(expression) });
    const cwd = String(dir);
    const env = { API_URL: "http://one", UNREAD: "1" };
    expect(outcome(await run(cwd, [], env))).toEqual(stored(["t"]));
    expect(outcome(await run(cwd, [], env))).toEqual(hit("t.test.ts"));
    expect(outcome(await run(cwd, [], { ...env, UNREAD: "2", ALSO_UNREAD: "3" }))).toEqual(hit("t.test.ts"));

    const changed = await run(cwd, [], { ...env, API_URL: "http://two" });
    expect(outcome(changed)).toEqual({ ...stored(["t"]), misses: { "t.test.ts": "env API_URL changed" } });
    // Unset is not empty.
    const empty = await run(cwd, [], { ...env, API_URL: "" });
    expect(outcome(empty)).toEqual({ ...stored(["t"]), misses: { "t.test.ts": "env API_URL changed" } });
    const unset = await run(cwd, [], { ...env, API_URL: undefined });
    expect(outcome(unset)).toEqual({ ...stored(["t"]), misses: { "t.test.ts": "env API_URL changed" } });
    // Each of the four has its result.
    expect(outcome(await run(cwd, [], env))).toEqual(hit("t.test.ts"));
  });

  test("process.env behaves as it does without the cache", async () => {
    using dir = tempDir("test-cache-inputs-env-semantics", {
      ...project,
      "t.test.ts": testFile(
        "t",
        `process.env.ASSIGNED = 1;
         expect(process.env.ASSIGNED).toBe("1");
         expect(Object.keys(process.env)).toContain("ASSIGNED");
         expect(execFileSync(process.execPath, ["-e", "console.log(process.env.ASSIGNED)"]).toString()).toBe("1\\n");
         expect(delete process.env.ASSIGNED).toBe(true);
         expect(process.env.ASSIGNED).toBeUndefined();
         expect("ASSIGNED" in process.env).toBe(false);
         process.env.TZ = "Asia/Tokyo";
         expect(new Date(0).getHours()).toBe(9);
         process.env.TZ = "UTC";
         expect(new Date(0).getHours()).toBe(0);
         const inherits = Object.create(process.env);
         inherits.OWN = "own";
         expect(process.env.OWN).toBeUndefined();
         expect(() => { process.env[Symbol("s")] = 1; }).toThrow(TypeError);
         expect(process.env.toString()).toBe("[object Object]");
         expect(Bun.env).toBe(process.env);
         expect(import.meta.env.ASSIGNED).toBeUndefined();
         process.env.ASSIGNED = "again";
         expect(import.meta.env.ASSIGNED).toBe("again");`,
        `import { execFileSync } from "node:child_process";`,
      ),
    });
    const result = await run(String(dir));
    expect(result.stderr).toContain(" 1 pass");
    expect({ ran: result.ran, exitCode: result.exitCode }).toEqual({ ran: ["t"], exitCode: 0 });
  });

  test("the value of a variable is not written to the cache", async () => {
    using dir = tempDir("test-cache-inputs-env-secret", { ...project, "t.test.ts": reads("process.env.API_TOKEN") });
    const cwd = String(dir);
    expect(outcome(await run(cwd, [], { API_TOKEN: "hunter2-secret" }))).toEqual(stored(["t"]));
    const lists = Object.values(records(cwd));
    expect(lists).toEqual([expect.stringMatching(/^input env set:[0-9a-f]{64} API_TOKEN$/m)]);
    expect(lists.join("")).not.toContain("hunter2");
  });

  test.each([
    ["Object.keys()", "Object.keys(process.env).length"],
    ["a spread", "({ ...process.env }).PATH"],
    ["for-in", `(() => { let n = 0; for (const name in process.env) n++; return n; })()`],
    ["JSON.stringify()", "JSON.stringify(Bun.env)"],
    // These read the target of the proxy.
    ["Bun.inspect()", "Bun.inspect(process.env)"],
    ["Bun.inspect() of an object that has it", "Bun.inspect({ env: process.env })"],
    ["util.inspect()", `require("node:util").inspect(process.env)`],
    ["util.format()", `require("node:util").format("%o", process.env)`],
    // On Windows process.env is a proxy without the cache too, and cannot be cloned.
    ["structuredClone()", isWindows ? "({ ...process.env })" : "structuredClone(process.env)"],
    ["toEqual()", `(expect(process.env).not.toEqual({ ANY_VARIABLE: "never" }), 1)`],
    ["Bun.deepEquals()", `Bun.deepEquals(process.env, { ANY_VARIABLE: "never" })`],
    ["Object.assign()", "Object.assign({}, process.env)"],
    ["Object.entries()", "Object.entries(process.env).length"],
    [
      "a matcher that prints it",
      `(() => { try { expect(process.env).toBeNull(); } catch (e) { return String(e); } })()`,
    ],
  ])("a test that lists the variables with %s depends on all of them", async (_, expression) => {
    using dir = tempDir("test-cache-inputs-env-all", { ...project, "t.test.ts": reads(expression) });
    const cwd = String(dir);
    const env = { ANY_VARIABLE: "1" };
    expect(outcome(await run(cwd, [], env))).toEqual(stored(["t"]));
    expect(outcome(await run(cwd, [], env))).toEqual(hit("t.test.ts"));
    const changed = await run(cwd, [], { ANY_VARIABLE: "2" });
    expect(outcome(changed)).toEqual({ ...stored(["t"]), misses: { "t.test.ts": "env ANY_VARIABLE changed" } });
    // Against what the last pass found, which is what the list holds.
    const added = await run(cwd, [], { ANY_VARIABLE: "2", ANOTHER: "" });
    expect(outcome(added)).toEqual({ ...stored(["t"]), misses: { "t.test.ts": "env ANOTHER added" } });
    // Where the cache is says nothing of a test.
    const moved = await run(cwd, [], { ...env, BUN_DEBUG_TEST_CACHE: "true" });
    expect(outcome(moved)).toEqual(hit("t.test.ts"));
  });

  test("a test that lists the variables does not depend on the ones that a shell sets for each session", async () => {
    using dir = tempDir("test-cache-inputs-env-volatile", {
      ...project,
      "lists.test.ts": testFile("lists", `expect(Object.keys(process.env).length).toBeGreaterThan(0);`),
      "reads.test.ts": testFile("reads", `expect(process.env.COLUMNS).not.toBe("never");`),
    });
    const cwd = String(dir);
    const env = {
      ...{ OLDPWD: "/one", SHLVL: "1", COLUMNS: "80", LINES: "24", _: "/usr/bin/one", TMUX_PANE: "%1" },
      ...{ KITTY_PUBLIC_KEY: "1", ATUIN_SESSION: "1", I3SOCK: "/run/one", SYSTEMD_EXEC_PID: "1", CLAUDE_PID: "1" },
    };
    const args = ["--isolate"];
    expect(outcome(await run(cwd, args, env))).toEqual(stored(["lists", "reads"]));
    const elsewhere = {
      ...{ OLDPWD: "/two", SHLVL: "2", COLUMNS: "80", LINES: "50", _: "/usr/bin/two", TMUX_PANE: "%2" },
      ...{ KITTY_PUBLIC_KEY: "2", ATUIN_SESSION: "2", SYSTEMD_EXEC_PID: "2", CLAUDE_CODE_SESSION_ID: "2" },
    };
    expect(outcome(await run(cwd, args, elsewhere))).toEqual(hit("lists.test.ts", "reads.test.ts"));
    // Read by its name, in a file that does not list them, such a variable is an input like any other.
    expect(outcome(await run(cwd, args, { ...env, COLUMNS: "120" }))).toEqual({
      ...stored(["reads"]),
      cached: ["lists.test.ts"],
      misses: { "reads.test.ts": "env COLUMNS changed" },
    });
    expect(outcome(await run(cwd, args, { ...env, SOMETHING_ELSE: "1" }))).toEqual({
      ...stored(["lists"]),
      cached: ["reads.test.ts"],
      misses: { "lists.test.ts": "env SOMETHING_ELSE added" },
    });
  });

  test("a miss names the variables that a test file which lists them found changed, added and removed", async () => {
    using dir = tempDir("test-cache-inputs-env-named", {
      ...project,
      "t.test.ts": testFile("t", `expect(Object.keys(process.env).length).toBeGreaterThan(0);`),
    });
    const cwd = String(dir);
    const env = { A_CHANGED: "hunter2-secret", B_REMOVED: "1", D_MORE: "1", E_MORE: "1", SHLVL: "1" };
    expect(outcome(await run(cwd, [], env))).toEqual(stored(["t"]));
    const [list] = Object.values(records(cwd));
    // A name and the first bytes of the hash of the value, and not for what a shell sets for each session.
    expect(list).toMatch(/^var [0-9a-f]{16} A_CHANGED$/m);
    expect(list).toMatch(/^var [0-9a-f]{16} PATH$/m);
    expect(list).not.toMatch(/^var \S+ (SHLVL|BUN_DEBUG_TEST_CACHE|BUN_TEST_CACHE_DIR)$/m);
    expect(list).not.toContain("hunter2");

    const one = await run(cwd, [], { ...env, B_REMOVED: undefined });
    expect(outcome(one)).toEqual({ ...stored(["t"]), misses: { "t.test.ts": "env B_REMOVED removed" } });
    const elsewhere = { A_CHANGED: "2", C_ADDED: "1", D_MORE: "2", E_MORE: "2", SHLVL: "2" };
    expect(outcome(await run(cwd, [], elsewhere))).toEqual({
      ...stored(["t"]),
      misses: { "t.test.ts": "env A_CHANGED changed, env C_ADDED added, env D_MORE changed and 1 more" },
    });
    // The result of each environment is still there.
    expect(outcome(await run(cwd, [], elsewhere))).toEqual(hit("t.test.ts"));

    // A list that an earlier build wrote has no names: the result is found as before, and a miss has no name.
    for (const [name, text] of Object.entries(records(cwd))) {
      writeFileSync(join(cwd, ".test-cache", name), text.replace(/^var .*\n/gm, ""));
    }
    expect(outcome(await run(cwd, [], elsewhere))).toEqual(hit("t.test.ts"));
    expect(outcome(await run(cwd, [], { ...elsewhere, C_ADDED: "2" }))).toEqual({
      ...stored(["t"]),
      misses: { "t.test.ts": "the environment changed" },
    });
  });

  test("the variables that Bun.SQL reads are inputs of the test file that makes the client, and of no other", async () => {
    using dir = tempDir("test-cache-inputs-env-sql", {
      ...project,
      "sql.test.ts": testFile("sql", `expect(new Bun.SQL().options.hostname).toBe("localhost");`),
      "plain.test.ts": testFile("plain", `expect(1).toBe(1);`),
    });
    const cwd = String(dir);
    const args = ["--isolate"];
    const env = { DATABASE_URL: "postgres://user@localhost:5432/one", PGHOST: undefined, PGPORT: undefined };
    expect(outcome(await run(cwd, args, env))).toEqual(stored(["plain", "sql"]));
    expect(outcome(await run(cwd, args, env))).toEqual(hit("plain.test.ts", "sql.test.ts"));
    const changed = await run(cwd, args, { ...env, DATABASE_URL: "postgres://user@localhost:5432/two" });
    expect(outcome(changed)).toEqual({
      ...stored(["sql"]),
      cached: ["plain.test.ts"],
      misses: { "sql.test.ts": "env DATABASE_URL changed" },
    });
    // Without a URL the parts of one are read.
    const parts = { DATABASE_URL: undefined, PGHOST: "localhost", PGPORT: "5432" };
    expect(outcome(await run(cwd, args, parts)).misses).toEqual({ "sql.test.ts": "env DATABASE_URL changed" });
    expect(outcome(await run(cwd, args, { ...parts, PGPORT: "5433" }))).toEqual({
      ...stored(["sql"]),
      cached: ["plain.test.ts"],
      misses: { "sql.test.ts": "env PGPORT changed" },
    });
  });

  test("a variable that a module reads when it is loaded is an input of the test file", async () => {
    using dir = tempDir("test-cache-inputs-env-module", {
      ...project,
      "config.ts": `export const url = process.env.SERVICE_URL ?? "http://localhost";`,
      "t.test.ts": testFile("t", `expect(url).toStartWith("http");`, `import { url } from "./config";`),
    });
    const cwd = String(dir);
    expect(outcome(await run(cwd, [], { SERVICE_URL: "http://one" }))).toEqual(stored(["t"]));
    expect(outcome(await run(cwd, [], { SERVICE_URL: "http://one" }))).toEqual(hit("t.test.ts"));
    expect((await run(cwd, [], { SERVICE_URL: "http://two" })).misses).toEqual({
      "t.test.ts": "env SERVICE_URL changed",
    });
  });

  test("a Worker's reads are inputs of the test file that started it", async () => {
    using dir = tempDir("test-cache-inputs-worker", {
      ...project,
      "data/input.txt": "one",
      "worker.ts": `
        import { readFileSync } from "node:fs";
        postMessage(readFileSync(import.meta.dir + "/data/input.txt", "utf8") + ":" + process.env.FOR_WORKER);
      `,
      "t.test.ts": testFile(
        "t",
        `const worker = new Worker(join(dir, "worker.ts"));
         const { promise, resolve, reject } = Promise.withResolvers();
         worker.onmessage = event => resolve(event.data);
         worker.onerror = reject;
         expect(await promise).toContain(":");
         await worker.terminate();`,
      ),
    });
    const cwd = String(dir);
    const env = { FOR_WORKER: "1" };
    expect(outcome(await run(cwd, [], env))).toEqual(stored(["t"]));
    expect(outcome(await run(cwd, [], env))).toEqual(hit("t.test.ts"));
    expect((await run(cwd, [], { FOR_WORKER: "2" })).ran).toEqual(["t"]);
    expect(outcome(await run(cwd, [], env))).toEqual(hit("t.test.ts"));
    writeFileSync(join(cwd, "data/input.txt"), "two");
    expect((await run(cwd, [], env)).misses).toEqual({ "t.test.ts": "data/input.txt changed" });
    expect(outcome(await run(cwd, [], env))).toEqual(hit("t.test.ts"));
    writeFileSync(join(cwd, "worker.ts"), `postMessage("edited:");`);
    expect((await run(cwd, [], env)).misses).toEqual({ "t.test.ts": "worker.ts changed" });
  });
});

describe.concurrent("bun test --cache and what outlives a test file with --isolate", () => {
  test("a variable that is read from the process.env that SHARE_ENV made is an input", async () => {
    using dir = tempDir("test-cache-inputs-share-env", {
      ...project,
      "worker.ts": `postMessage(process.env.FOR_WORKER ?? "unset");`,
      "a.test.ts": testFile(
        "a",
        `const worker = new Worker(join(dir, "worker.ts"), { env: SHARE_ENV });
         const { promise, resolve, reject } = Promise.withResolvers();
         worker.on("message", resolve);
         worker.on("error", reject);
         expect(await promise).toBeString();
         await worker.terminate();`,
        `import { SHARE_ENV, Worker } from "node:worker_threads";`,
      ),
      "b.test.ts": testFile("b", `expect(process.env.API_URL).toStartWith("http");`),
      "c.test.ts": testFile("c", `expect(1).toBe(1);`),
    });
    const cwd = String(dir);
    const env = { API_URL: "http://one", FOR_WORKER: "1" };
    expect(outcome(await run(cwd, ["--isolate"], env))).toEqual(stored(["a", "b", "c"]));
    expect(outcome(await run(cwd, ["--isolate"], env))).toEqual(hit("a.test.ts", "b.test.ts", "c.test.ts"));
    // The first file copied the variables to share them, so it depends on them all.
    expect(outcome(await run(cwd, ["--isolate"], { ...env, API_URL: "http://two" }))).toEqual({
      ...stored(["a", "b"]),
      cached: ["c.test.ts"],
      misses: { "a.test.ts": "env API_URL changed", "b.test.ts": "env API_URL changed" },
    });
  });

  const jsdom = {
    "bunfig.toml": `[test]\nenvironment = "jsdom"\n`,
    "node_modules/jsdom/package.json": JSON.stringify({ name: "jsdom", main: "index.js" }),
    "node_modules/jsdom/index.js": `
      const flavor = process.env.DOM_FLAVOR;
      const { shared } = require("../../dom/shared.js");
      class EventTarget {
        addEventListener() {}
        removeEventListener() {}
      }
      class Window extends EventTarget {
        EventTarget = EventTarget;
        AbortController = class {};
        AbortSignal = class {};
        Blob = class {};
        FormData = class {};
        location = {};
        flavor = flavor;
        shared = shared;
        document = { defaultView: this };
        close() {}
      }
      exports.JSDOM = class JSDOM {
        window = new Window();
      };`,
    "dom/shared.js": `exports.shared = "one";`,
    "a.test.ts": testFile("a", `expect(flavor + shared).toBeString();`),
    "b.test.ts": testFile("b", `expect(flavor + shared).toBeString();`),
  };

  // The package is loaded once, into a realm of its own, while the first of the files runs.
  test("what the package of a test environment read is an input of every file after it", async () => {
    using dir = tempDir("test-cache-inputs-environment", { ...project, ...jsdom, "bun.lock": "{}" });
    const cwd = String(dir);
    const env = { DOM_FLAVOR: "sweet" };
    expect(outcome(await run(cwd, ["--isolate"], env))).toEqual(stored(["a", "b"]));
    expect(outcome(await run(cwd, ["--isolate"], env))).toEqual(hit("a.test.ts", "b.test.ts"));
    expect(outcome(await run(cwd, ["--isolate"], { DOM_FLAVOR: "sour" }))).toEqual({
      ...stored(["a", "b"]),
      misses: { "a.test.ts": "env DOM_FLAVOR changed", "b.test.ts": "env DOM_FLAVOR changed" },
    });
    writeFileSync(join(cwd, "dom/shared.js"), `exports.shared = "two";`);
    expect(outcome(await run(cwd, ["--isolate"], env))).toEqual({
      ...stored(["a", "b"]),
      misses: { "a.test.ts": "dom/shared.js changed", "b.test.ts": "dom/shared.js changed" },
    });
  });

  test("what the package of a test environment reads with a file API is an input of every file after it", async () => {
    const reads = {
      // What is found last does not stand for what was read first.
      "sync.txt": `require("node:fs").readFileSync(root + "sync.txt"); require("node:fs").statSync(root + "sync.txt");`,
      "promise.txt": `require("node:fs").promises.readFile(root + "promise.txt").catch(() => {});`,
      "opened.txt": `require("node:fs").promises.open(root + "opened.txt").then(handle => handle.close());`,
      "bun.txt": `Bun.file(root + "bun.txt").text().catch(() => {});`,
      "stat.txt": `require("node:fs").existsSync(root + "stat.txt");`,
    };
    using dir = tempDir("test-cache-inputs-environment-files", {
      ...project,
      ...jsdom,
      ...Object.fromEntries(Object.keys(reads).map(name => [`dom/${name}`, "one"])),
      "node_modules/jsdom/index.js": `
        const root = __dirname + "/../../dom/";
        ${Object.values(reads).join("\n")}
        ${jsdom["node_modules/jsdom/index.js"]}`,
      // The first file waits for what the package started.
      "a.test.ts": testFile("a", `await Bun.file(join(dir, "own.txt")).text(); await Bun.sleep(50);`),
      "own.txt": "of a.test.ts alone",
      "bun.lock": "{}",
    });
    const cwd = String(dir);
    expect(outcome(await run(cwd, ["--isolate"]))).toEqual(stored(["a", "b"]));
    expect(outcome(await run(cwd, ["--isolate"]))).toEqual(hit("a.test.ts", "b.test.ts"));
    for (const name of Object.keys(reads)) {
      writeFileSync(join(cwd, "dom", name), name === "stat.txt" ? "longer" : "two");
      const why = `dom/${name} changed`;
      expect(outcome(await run(cwd, ["--isolate"]))).toEqual({
        ...stored(["a", "b"]),
        misses: { "a.test.ts": why, "b.test.ts": why },
      });
    }
    writeFileSync(join(cwd, "own.txt"), "changed");
    expect(outcome(await run(cwd, ["--isolate"]))).toEqual({
      ...stored(["a"]),
      cached: ["b.test.ts"],
      misses: { "a.test.ts": "own.txt changed" },
    });
  }, 30_000);

  test("a child process that the package of a test environment starts keeps every file after it from being stored", async () => {
    using dir = tempDir("test-cache-inputs-environment-spawn", {
      ...project,
      ...jsdom,
      "node_modules/jsdom/index.js": `
        Bun.spawnSync({ cmd: [process.execPath, "--version"] });
        ${jsdom["node_modules/jsdom/index.js"]}`,
      "bun.lock": "{}",
    });
    const why = "it spawned a child process";
    expect(outcome(await run(String(dir), ["--isolate"]))).toEqual({
      ...stored(["a", "b"]),
      unstored: { "a.test.ts": why, "b.test.ts": why },
    });
  });

  test("a test environment is a package: without a lockfile a file that has one is not cached", async () => {
    using dir = tempDir("test-cache-inputs-environment-lockfile", {
      ...project,
      ...jsdom,
      "node.test.ts": `// @vitest-environment node\n${testFile("node", `expect(1).toBe(1);`)}`,
    });
    const why = "its test environment is a package and there is no lockfile";
    const result = await run(String(dir));
    expect({ skips: result.skips, ran: result.ran }).toEqual({
      skips: { "a.test.ts": why, "b.test.ts": why },
      ran: ["a", "b", "node"],
    });
    expect((await run(String(dir))).cached).toEqual(["node.test.ts"]);
  });
});

describe.concurrent("bun test --cache and where a module is", () => {
  const createRequire = `import Module, { createRequire } from "node:module"; const require = createRequire(import.meta.url);`;
  // Each asks for "./mods/<name>" in a way that the scan does not see.
  const asks: [name: string, ask: (name: string) => string][] = [
    ["Bun.resolveSync", name => `Bun.resolveSync("./mods/${name}", dir)`],
    ["Bun.resolve", name => `await Bun.resolve("./mods/${name}", dir)`],
    ["import.meta.resolveSync", name => `import.meta.resolveSync("./mods/${name}")`],
    ["require.resolve", name => `require.resolve(["./mods", "${name}"].join("/"))`],
    ["require.resolve of an absolute path", name => `require.resolve(join(dir, "mods/${name}"))`],
    ["require.resolve with paths", name => `require.resolve(["./${name}"][0], { paths: [join(dir, "mods")] })`],
    ["Module._findPath", name => `Module._findPath(join(dir, "mods/${name}"))`],
  ];
  const modes = [[], ["--isolate"], ["--parallel=2"]];

  test.each(asks)(
    "%s: a file that takes the place of what it found, and one that it did not find",
    async (_, ask) => {
      using dir = tempDir("test-cache-inputs-resolve", {
        ...project,
        "mods/there.js": "",
        "other/keep.txt": "",
        "there.test.ts": testFile("there", `expect(${ask("there")}).toBeString();`, createRequire),
        "missing.test.ts": testFile(
          "missing",
          `let found; try { found = ${ask("missing")}; } catch {}
         console.log(!!found);`,
          createRequire,
        ),
      });
      const cwd = String(dir);
      for (const args of modes) {
        rmSync(join(cwd, ".test-cache"), { recursive: true, force: true });
        for (const made of ["there.ts", "missing.ts"]) rmSync(join(cwd, "mods", made), { force: true });
        // Without --isolate, the second file has asked what the first has.
        const flags = args.length ? args : ["--isolate=modules"];
        expect(outcome(await run(cwd, flags))).toEqual(stored(["missing", "there"]));
        expect(outcome(await run(cwd, flags))).toEqual(hit("missing.test.ts", "there.test.ts"));
        writeFileSync(join(cwd, "other/new.ts"), "");
        expect(outcome(await run(cwd, flags))).toEqual(hit("missing.test.ts", "there.test.ts"));

        writeFileSync(join(cwd, "mods/there.ts"), "");
        expect(Object.keys((await run(cwd, flags)).misses)).toContain("there.test.ts");
        writeFileSync(join(cwd, "mods/missing.ts"), "");
        const found = await run(cwd, flags);
        expect(Object.keys(found.misses)).toContain("missing.test.ts");
        expect(found.misses["missing.test.ts"]).toMatch(/^the module that ".*missing" names changed$/);
        expect(found.ran).toContain("missing");
      }
    },
    30_000,
  );

  // Of a relative specifier it only makes a URL.
  test("import.meta.resolve of a package that is not installed", async () => {
    using dir = tempDir("test-cache-inputs-import-meta-resolve", {
      ...project,
      "bun.lock": "{}",
      "t.test.ts": testFile("t", `try { import.meta.resolve("optional-package"); } catch {}`),
    });
    const cwd = String(dir);
    expect(outcome(await run(cwd))).toEqual(stored(["t"]));
    expect(outcome(await run(cwd))).toEqual(hit("t.test.ts"));
    mkdirSync(join(cwd, "node_modules/optional-package"), { recursive: true });
    writeFileSync(join(cwd, "node_modules/optional-package/index.js"), "");
    expect((await run(cwd)).misses).toEqual({
      "t.test.ts": `the module that "optional-package" names changed`,
    });
  });

  test("a package that is not installed, and a file that require() did not find", async () => {
    using dir = tempDir("test-cache-inputs-optional", {
      ...project,
      "bun.lock": "{}",
      "mods/keep.txt": "",
      "package.test.ts": testFile("package", `try { Bun.resolveSync("optional-package", dir); } catch {}`),
      "require.test.ts": testFile(
        "require",
        `try { createRequire(import.meta.url)(["./mods", "optional"].join("/")); } catch {}`,
        `import { createRequire } from "node:module";`,
      ),
    });
    const cwd = String(dir);
    expect(outcome(await run(cwd, ["--isolate"]))).toEqual(stored(["package", "require"]));
    expect(outcome(await run(cwd, ["--isolate"]))).toEqual(hit("package.test.ts", "require.test.ts"));
    mkdirSync(join(cwd, "node_modules/optional-package"), { recursive: true });
    writeFileSync(join(cwd, "node_modules/optional-package/index.js"), "");
    expect(outcome(await run(cwd, ["--isolate"]))).toEqual({
      ...stored(["package"]),
      cached: ["require.test.ts"],
      misses: { "package.test.ts": `the module that "optional-package" names changed` },
    });
    writeFileSync(join(cwd, "mods/optional.js"), "");
    expect(outcome(await run(cwd, ["--isolate"]))).toEqual({
      ...stored(["require"]),
      cached: ["package.test.ts"],
      misses: { "require.test.ts": `the module that "./mods/optional" names changed` },
    });
  });

  test.each([
    ["a file", "mods/loaded.js", "mods/loaded", "mods/loaded.ts", "./loaded"],
    ["the index of a directory", "mods/loaded/index.js", "mods/loaded", "mods/loaded.js", "./loaded"],
  ])("a file that takes the place of %s that require() loaded", async (_, file, asked, inItsPlace, named) => {
    using dir = tempDir("test-cache-inputs-shadow", {
      ...project,
      [file]: "module.exports = 1;",
      "t.test.ts": testFile(
        "t",
        `expect(createRequire(import.meta.url)(["./${asked}"].join())).toBe(1);`,
        `import { createRequire } from "node:module";`,
      ),
    });
    const cwd = String(dir);
    expect(outcome(await run(cwd))).toEqual(stored(["t"]));
    expect(outcome(await run(cwd))).toEqual(hit("t.test.ts"));
    writeFileSync(join(cwd, inItsPlace), "module.exports = 2;");
    const after = await run(cwd);
    expect({ misses: after.misses, exitCode: after.exitCode }).toEqual({
      misses: { "t.test.ts": `the module that "${named}" names changed` },
      exitCode: 1,
    });
  });

  test("a file that takes the place of a loaded one while the test runs keeps the result from being stored", async () => {
    using dir = tempDir("test-cache-inputs-shadow-late", {
      ...project,
      "mods/loaded.js": "module.exports = 1;",
      "t.test.ts": testFile(
        "t",
        `expect(createRequire(import.meta.url)(["./mods", "loaded"].join("/"))).toBe(1);
         fs.writeFileSync(join(dir, "mods/loaded.ts"), "module.exports = 2;");`,
        `import { createRequire } from "node:module";`,
      ),
    });
    expect(outcome(await run(String(dir)))).toEqual({
      ...stored(["t"]),
      unstored: { "t.test.ts": "mods/loaded.ts was modified while it ran, or just before" },
    });
  });

  // Without --isolate, the second file gets each of them from the registry and loads nothing.
  test.each([[[]], [["--parallel=2", "--no-isolate"]]])(
    "a module that an earlier file of the process has loaded %j",
    async args => {
      const load = (...parts: string[]) => `createRequire(import.meta.url)(${JSON.stringify(parts)}.join("/"));`;
      const imports = `import { createRequire } from "node:module";`;
      using dir = tempDir("test-cache-inputs-registry", {
        ...project,
        "mods/hidden.js": `require("./below.js");`,
        "mods/below.js": "",
        "mods/imported.js": `require("./shared.js");`,
        "mods/shared.js": "",
        "a.test.ts": testFile("a", load(".", "mods/hidden"), `${imports} import "./mods/imported.js";`),
        "b.test.ts": testFile("b", load(".", "mods/hidden"), imports),
        "c.test.ts": testFile("c", load(".", "mods/imported"), imports),
        "d.test.ts": testFile("d", `await (0, eval)("p => import(p)")(join(dir, "mods/imported.js"));`),
        "e.test.ts": testFile("e", `expect(1).toBe(1);`),
      });
      const cwd = String(dir);
      const names = ["a", "b", "c", "d", "e"];
      expect(outcome(await run(cwd, args))).toEqual(stored(names));
      expect(outcome(await run(cwd, args))).toEqual(hit(...names.map(name => `${name}.test.ts`)));

      const ranAfter = async (path: string) => {
        writeFileSync(join(cwd, path), `${readFileSync(join(cwd, path), "utf8")}\n// changed`);
        return (await run(cwd, args)).ran;
      };
      expect(await ranAfter("mods/below.js")).toEqual(expect.arrayContaining(["a", "b"]));
      expect(await ranAfter("mods/shared.js")).toEqual(expect.arrayContaining(["a", "c", "d"]));
      expect(await ranAfter("a.test.ts")).toEqual(["a"]);
    },
    15_000,
  );

  test("the bytes of a source-phase import that two files of a process make", async () => {
    const load = (name: string) =>
      testFile(name, `await (0, eval)("p => import.source(p)")(join(dir, "module.wasm"));`);
    using dir = tempDir("test-cache-inputs-wasm-twice", {
      ...project,
      "module.wasm": Buffer.from([0, 97, 115, 109, 1, 0, 0, 0]),
      "a.test.ts": load("a"),
      "b.test.ts": load("b"),
    });
    const cwd = String(dir);
    expect(outcome(await run(cwd))).toEqual(stored(["a", "b"]));
    expect(outcome(await run(cwd))).toEqual(hit("a.test.ts", "b.test.ts"));
    writeFileSync(join(cwd, "module.wasm"), Buffer.from([0, 97, 115, 109, 1, 0, 0, 0, 0, 2, 1, 97]));
    expect((await run(cwd)).ran).toEqual(["a", "b"]);
  });

  test("the bytes of a source-phase import", async () => {
    const wasm = (name: string) => Buffer.from([0, 97, 115, 109, 1, 0, 0, 0, 0, 2, 1, name.charCodeAt(0)]);
    const check = `expect(WebAssembly.Module.customSections(module, "a").length).toBe(1);`;
    using dir = tempDir("test-cache-inputs-wasm", {
      ...project,
      "static.wasm": wasm("a"),
      "dynamic.wasm": wasm("a"),
      "hidden.wasm": wasm("a"),
      "static.test.ts": testFile("static", check, `import source module from "./static.wasm";`),
      "dynamic.test.ts": testFile("dynamic", `const module = await import.source("./dynamic.wasm"); ${check}`),
      // The scan does not see hidden.mjs, so its import is only seen when it runs.
      "hidden.mjs": `import source module from "./hidden.wasm"; export { module };`,
      "hidden.test.ts": testFile(
        "hidden",
        `const { module } = createRequire(import.meta.url)(["./hidden", "mjs"].join(".")); ${check}`,
        `import { createRequire } from "node:module";`,
      ),
    });
    const cwd = String(dir);
    const names = ["dynamic", "hidden", "static"];
    expect(outcome(await run(cwd, ["--isolate"]))).toEqual(stored(names));
    expect(outcome(await run(cwd, ["--isolate"]))).toEqual(hit(...names.map(name => `${name}.test.ts`)));
    for (const name of names) {
      writeFileSync(join(cwd, `${name}.wasm`), wasm("b"));
      const after = await run(cwd, ["--isolate"]);
      expect({ ran: after.ran, exitCode: after.exitCode }).toEqual({ ran: [name], exitCode: 1 });
      writeFileSync(join(cwd, `${name}.wasm`), wasm("a"));
    }
  }, 15_000);
});

describe.concurrent("bun test --cache and what it cannot follow", () => {
  test.each(
    (
      [
        ["Bun.spawnSync", `Bun.spawnSync({ cmd: [process.execPath, "--version"] });`, "it spawned a child process"],
        [
          "Bun.spawn",
          `await Bun.spawn({ cmd: [process.execPath, "--version"], stdout: "ignore" }).exited;`,
          "it spawned a child process",
        ],
        [
          "node:child_process",
          `execFileSync(process.execPath, ["--version"]);`,
          "it spawned a child process",
          `import { execFileSync } from "node:child_process";`,
        ],
        ["the shell", "await Bun.$`echo shell`.quiet();", "it ran a shell command"],
        [
          "Bun.build",
          `await Bun.build({ entrypoints: [join(dir, "entry.ts")] });`,
          "it called Bun.build() or served an HTML file",
        ],
        ...["true", "false"].map(development => [
          `an HTML route of Bun.serve, development: ${development}`,
          `using server = Bun.serve({ port: 0, development: ${development}, routes: { "/": page } });
           expect((await fetch(server.url)).status).toBe(200);`,
          "it called Bun.build() or served an HTML file",
          `import page from "./page.html";`,
        ]),
        [
          "a recursive fs.watch",
          `fs.watch(dir, { recursive: true }).close();`,
          "it watched a directory and all below it with fs.watch()",
        ],
        [
          "Bun.WebView",
          `try {
             using view = new Bun.WebView({ backend: { type: "chrome", path: join(dir, "no-browser"), url: false } });
             await view.navigate("about:blank");
           } catch {}`,
          "it spawned a child process",
        ],
        // TinyCC's setjmp/longjmp error handling conflicts with ASan.
        ...(isWindows || isASAN
          ? []
          : [
              [
                "cc() of bun:ffi",
                `const { symbols } = cc({ source: join(dir, "add.c"), symbols: { add: { args: ["int", "int"], returns: "int" } } });
             expect(symbols.add(1, 2)).toBe(3);`,
                "it compiled C with cc() of bun:ffi",
                `import { cc } from "bun:ffi";`,
              ],
            ]),
      ] as [name: string, body: string, why: string, imports?: string][]
    ).map(([name, body, why, imports = ""]): [string, string, string, string] => [name, body, why, imports]),
  )("a test that uses %s is not stored", async (_, body, why, imports) => {
    using dir = tempDir("test-cache-inputs-untracked", {
      ...project,
      "entry.ts": "export default 1;",
      "page.html": `<!doctype html><script type="module" src="./entry.ts"></script>`,
      "add.c": "int add(int a, int b) { return a + b; }",
      "t.test.ts": testFile("t", body, imports),
      "plain.test.ts": testFile("plain", "expect(1).toBe(1);"),
    });
    const cwd = String(dir);
    const expected = { ...stored(["plain", "t"]), unstored: { "t.test.ts": why } };
    expect(outcome(await run(cwd, ["--isolate"]))).toEqual(expected);
    expect(outcome(await run(cwd, ["--isolate"]))).toEqual({
      ...expected,
      ran: ["t"],
      cached: ["plain.test.ts"],
    });
    // A worker says the same to its coordinator.
    rmSync(join(cwd, ".test-cache"), { recursive: true });
    expect(outcome(await run(cwd, ["--parallel=2"]))).toEqual(expected);
  });

  // PATH has nothing but a crontab that refuses, so that of whoever runs this stays as it is.
  test.skipIf(!isLinux)("a test that uses Bun.cron is not stored", async () => {
    using dir = tempDir("test-cache-inputs-cron", {
      ...project,
      "bin/crontab": `#!/bin/sh\necho "$@" >> "\${0%/*}/called"\nexit 3\n`,
      "job.ts": "",
      "t.test.ts": testFile(
        "t",
        `await expect(Bun.cron(join(dir, "job.ts"), "0 0 * * *", "test-cache-inputs")).rejects.toThrow();`,
      ),
    });
    const cwd = String(dir);
    chmodSync(join(cwd, "bin/crontab"), 0o755);
    const result = await run(cwd, ["--isolate"], { PATH: join(cwd, "bin") });
    expect(outcome(result)).toEqual({ ...stored(["t"]), unstored: { "t.test.ts": "it spawned a child process" } });
    expect(readFileSync(join(cwd, "bin/called"), "utf8")).toBe("-l\n");
  });

  test("a test that talks to a local server is stored: the network is not followed", async () => {
    using dir = tempDir("test-cache-inputs-network", {
      ...project,
      "t.test.ts": testFile(
        "t",
        `using server = Bun.serve({ port: 0, fetch: () => new Response("served") });
         expect(await (await fetch(server.url)).text()).toBe("served");`,
      ),
    });
    const cwd = String(dir);
    expect(outcome(await run(cwd))).toEqual(stored(["t"]));
    expect(outcome(await run(cwd))).toEqual(hit("t.test.ts"));
  });
});

describe.concurrent("bun test --cache and files that share what they read", () => {
  // `config.ts` reads a file when it is loaded. Without --isolate it is loaded once, for the first test file.
  const shared = {
    ...project,
    "data/config.json": `{ "value": 1 }`,
    "data/b-only.txt": "b",
    "config.ts": `
      import { readFileSync } from "node:fs";
      export const config = JSON.parse(readFileSync(import.meta.dir + "/data/config.json", "utf8"));
    `,
    "a.test.ts": testFile("a", `expect(config.value).toBeGreaterThan(0);`, `import { config } from "./config";`),
    "b.test.ts": testFile(
      "b",
      `expect(config.value).toBeGreaterThan(0); fs.readFileSync(join(dir, "data/b-only.txt"));`,
      `import { config } from "./config";`,
    ),
    "c.test.ts": testFile("c", `expect(1).toBe(1);`),
  };

  test.each([
    [[] as string[]],
    [["--isolate"]],
    [["--parallel=2"]],
    [["--isolate=modules"]],
    [["--parallel=2", "--no-isolate"]],
  ])(
    "a file that a shared module reads when it is loaded is an input of every test file that imports it %j",
    async args => {
      using dir = tempDir("test-cache-inputs-shared", shared);
      const cwd = String(dir);
      expect(outcome(await run(cwd, args))).toEqual(stored(["a", "b", "c"]));
      expect(outcome(await run(cwd, args))).toEqual(hit("a.test.ts", "b.test.ts", "c.test.ts"));

      writeFileSync(join(cwd, "data/config.json"), `{ "value": 2 }`);
      const after = await run(cwd, args);
      expect(after.ran).toContain("a");
      expect(after.ran).toContain("b");
      expect(after.misses["a.test.ts"]).toBe("data/config.json changed");
      expect(after.misses["b.test.ts"]).toBe("data/config.json changed");
      expect(after.exitCode).toBe(0);
      // With a global of its own, c.test.ts has not read what the others have.
      const sharesGlobal = args.length === 0 || args.includes("--isolate=modules") || args.includes("--no-isolate");
      if (!sharesGlobal) expect(after.cached).toEqual(["c.test.ts"]);

      expect(outcome(await run(cwd, args))).toEqual(hit("a.test.ts", "b.test.ts", "c.test.ts"));
    },
  );

  test.each([[["--isolate=modules"]], [["--isolate"]], [[] as string[]], [["--parallel=2"]]])(
    "what Bun reads of process.env between two test files is not read by them %j",
    async args => {
      using dir = tempDir("test-cache-inputs-env-between", {
        ...project,
        "a.test.ts": testFile("a", `process.env.SET_BY_A = "1"; expect(1).toBe(1);`),
        "b.test.ts": testFile("b", `expect(1).toBe(1);`),
        "c.test.ts": testFile("c", `expect(1).toBe(1);`),
      });
      const cwd = String(dir);
      const env = { UNRELATED: "1", OLDPWD: "/one" };
      expect(outcome(await run(cwd, args, env))).toEqual(stored(["a", "b", "c"]));
      // Not one of them has listed the variables, or read one that the run sets.
      expect(Object.values(records(cwd)).flatMap(list => list.match(/^input (allenv|env set).*$/gm) ?? [])).toEqual([]);
      const elsewhere = { UNRELATED: "2", OLDPWD: "/two", ADDED: "1" };
      expect(outcome(await run(cwd, args, elsewhere))).toEqual(hit("a.test.ts", "b.test.ts", "c.test.ts"));
    },
  );

  test("with --isolate=modules a test file that lists the variables still depends on all of them", async () => {
    using dir = tempDir("test-cache-inputs-env-modules-lists", {
      ...project,
      "a.test.ts": testFile("a", `expect(1).toBe(1);`),
      "b.test.ts": testFile("b", `expect(Object.keys(process.env).length).toBeGreaterThan(0);`),
    });
    const cwd = String(dir);
    const args = ["--isolate=modules"];
    expect(outcome(await run(cwd, args, { UNRELATED: "1" }))).toEqual(stored(["a", "b"]));
    expect(outcome(await run(cwd, args, { UNRELATED: "2" }))).toEqual({
      ...stored(["b"]),
      cached: ["a.test.ts"],
      misses: { "b.test.ts": "env UNRELATED changed" },
    });
  });

  test("without --isolate a file has read what the files before it have, with --isolate only its own", async () => {
    using dir = tempDir("test-cache-inputs-cumulative", shared);
    const cwd = String(dir);
    expect(outcome(await run(cwd))).toEqual(stored(["a", "b", "c"]));
    // b.test.ts reads it, and c.test.ts runs after b.test.ts in the same global.
    writeFileSync(join(cwd, "data/b-only.txt"), "b, edited");
    expect(outcome(await run(cwd))).toEqual({
      ...stored(["b", "c"]),
      cached: ["a.test.ts"],
      misses: { "b.test.ts": "data/b-only.txt changed", "c.test.ts": "data/b-only.txt changed" },
    });
    // An edit to a test file still runs that file alone.
    writeFileSync(join(cwd, "a.test.ts"), shared["a.test.ts"] + "\n// edited\n");
    expect(outcome(await run(cwd))).toEqual({
      ...stored(["a"]),
      cached: ["b.test.ts", "c.test.ts"],
    });

    expect(outcome(await run(cwd, ["--isolate"]))).toEqual(stored(["a", "b", "c"]));
    writeFileSync(join(cwd, "data/b-only.txt"), "b, edited again");
    expect(outcome(await run(cwd, ["--isolate"]))).toEqual({
      ...stored(["b"]),
      cached: ["a.test.ts", "c.test.ts"],
      misses: { "b.test.ts": "data/b-only.txt changed" },
    });
  });

  test("without --isolate, what a file cannot be followed in keeps the files after it from being stored", async () => {
    using dir = tempDir("test-cache-inputs-cumulative-spawn", {
      ...project,
      "a.test.ts": testFile("a", "expect(1).toBe(1);"),
      "b.test.ts": testFile("b", `Bun.spawnSync({ cmd: [process.execPath, "--version"] });`),
      "c.test.ts": testFile("c", "expect(1).toBe(1);"),
    });
    const why = "it, or a file that ran before it in the same process, spawned a child process";
    expect(outcome(await run(String(dir)))).toEqual({
      ...stored(["a", "b", "c"]),
      unstored: { "b.test.ts": why, "c.test.ts": why },
    });
  });

  test.each([[[] as string[]], [["--isolate"]], [["--parallel=2"]]])(
    "what a preload reads is an input of the test files %j",
    async args => {
      using dir = tempDir("test-cache-inputs-preload", {
        ...project,
        "data/seed.json": `{ "seed": 1 }`,
        "setup.ts": `
          import { readFileSync } from "node:fs";
          globalThis.seed = JSON.parse(readFileSync(import.meta.dir + "/data/seed.json", "utf8")).seed;
          globalThis.region = process.env.SETUP_REGION;
        `,
        "bunfig.toml": `[test]\npreload = ["./setup.ts"]\n`,
        "a.test.ts": testFile("a", `expect(globalThis.seed).toBeGreaterThan(0);`),
        "b.test.ts": testFile("b", `expect(globalThis.seed).toBeGreaterThan(0);`),
      });
      const cwd = String(dir);
      const env = { SETUP_REGION: "eu" };
      expect(outcome(await run(cwd, args, env))).toEqual(stored(["a", "b"]));
      expect(outcome(await run(cwd, args, env))).toEqual(hit("a.test.ts", "b.test.ts"));
      writeFileSync(join(cwd, "data/seed.json"), `{ "seed": 2 }`);
      expect(outcome(await run(cwd, args, env))).toEqual({
        ...stored(["a", "b"]),
        misses: { "a.test.ts": "data/seed.json changed", "b.test.ts": "data/seed.json changed" },
      });
      expect(outcome(await run(cwd, args, { SETUP_REGION: "us" }))).toEqual({
        ...stored(["a", "b"]),
        misses: { "a.test.ts": "env SETUP_REGION changed", "b.test.ts": "env SETUP_REGION changed" },
      });
    },
  );
});

// Isolated test files have a module registry each, but share the transpiled source of a module
// (`IsolatedModuleCache`): only the first file that loads a module has it transpiled.
describe.concurrent("bun test --cache and a module that an earlier test file of the process has loaded", () => {
  // The scan follows none of these: the specifier is computed, and `import()` is not in the source.
  const viaImport = (name: string) => `await new Function("p", "return import(p)")(join(dir, "src", "${name}"))`;
  const viaRequire = (name: string) => `createRequire(import.meta.url)(["./src/", "${name}"].join(""))`;
  const createRequire = `import { createRequire } from "node:module";`;
  const wasm = (exported: string) =>
    Buffer.from([
      ...[0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00],
      // One global, an immutable i32 that is 1, exported under a name of one letter.
      ...[0x06, 0x06, 0x01, 0x7f, 0x00, 0x41, 0x01, 0x0b],
      ...[0x07, 0x05, 0x01, 0x01, exported.charCodeAt(0), 0x03, 0x00],
    ]);
  const three = (body: string, imports = "") => ({
    ...project,
    "a.test.ts": testFile("a", body, imports),
    "b.test.ts": testFile("b", body, imports),
    "c.test.ts": testFile("c", body, imports),
  });
  const allMiss = (why: string) => ({
    ...stored(["a", "b", "c"]),
    misses: { "a.test.ts": why, "b.test.ts": why, "c.test.ts": why },
  });

  const loaders: [name: string, file: string, before: string | Buffer, after: string | Buffer, body: string][] = [
    [
      "import() of a TypeScript module",
      "hidden.ts",
      "export const h: number = 1;",
      "export const h: number = 2;",
      viaImport("hidden.ts"),
    ],
    [
      "import() of a JavaScript module",
      "hidden.mjs",
      "export const h = 1;",
      "export const h = 2;",
      viaImport("hidden.mjs"),
    ],
    [
      "import() of a module with a query",
      "hidden.ts",
      "export const h: number = 1;",
      "export const h: number = 2;",
      viaImport("hidden.ts?one"),
    ],
    [
      "require() of a TypeScript module",
      "hidden.ts",
      "export const h: number = 1;",
      "export const h: number = 2;",
      viaRequire("hidden.ts"),
    ],
    [
      "require() of a CommonJS module",
      "hidden.cjs",
      "module.exports = { h: 1 };",
      "module.exports = { h: 2 };",
      viaRequire("hidden.cjs"),
    ],
    ["require() of JSON", "hidden.json", `{ "h": 1 }`, `{ "h": 2 }`, viaRequire("hidden.json")],
    ["import() of JSON", "hidden.json", `{ "h": 1 }`, `{ "h": 2 }`, viaImport("hidden.json")],
    ["import() of TOML", "hidden.toml", "h = 1\n", "h = 2\n", viaImport("hidden.toml")],
    ["require() of text", "hidden.txt", "one", "two", viaRequire("hidden.txt")],
    ["import() of text", "hidden.txt", "one", "two", viaImport("hidden.txt")],
    ["import() of a file that no loader reads", "hidden.bin", "one", "two", viaImport("hidden.bin")],
    ["import() of WebAssembly", "hidden.wasm", wasm("a"), wasm("b"), viaImport("hidden.wasm")],
  ];

  test.each(loaders)("%s is an input of every test file that loads it", async (_, file, before, after, body) => {
    using dir = tempDir("test-cache-inputs-loaded-before", {
      ...three(body + ";", createRequire),
      [`src/${file}`]: before,
    });
    const cwd = String(dir);
    const args = ["--isolate"];
    expect(outcome(await run(cwd, args))).toEqual(stored(["a", "b", "c"]));
    expect(outcome(await run(cwd, args))).toEqual(hit("a.test.ts", "b.test.ts", "c.test.ts"));
    writeFileSync(join(cwd, "src", file), after);
    expect(outcome(await run(cwd, args))).toEqual(allMiss(`src/${file} changed`));
  });

  // Three files for two workers: two of them run in one process.
  const modes = [[["--isolate"]], [["--parallel=2"]], [["--isolate=modules"]]];

  test.each(modes)(
    "a module that every test file loads with createRequire() fails every one of them %j",
    async args => {
      using dir = tempDir("test-cache-inputs-loaded-before-require", {
        ...three(`expect(${viaRequire("hidden.ts")}.h).toBe(1);`, createRequire),
        "src/hidden.ts": "export const h = 1;",
      });
      const cwd = String(dir);
      expect(outcome(await run(cwd, args))).toEqual(stored(["a", "b", "c"]));
      expect(outcome(await run(cwd, args))).toEqual(hit("a.test.ts", "b.test.ts", "c.test.ts"));
      writeFileSync(join(cwd, "src/hidden.ts"), "export const h = 2;");
      const broken = await run(cwd, args);
      const why = "src/hidden.ts changed";
      expect(outcome(broken)).toEqual({
        ran: ["a", "b", "c"],
        cached: [],
        misses: { "a.test.ts": why, "b.test.ts": why, "c.test.ts": why },
        unstored: { "a.test.ts": "it did not pass", "b.test.ts": "it did not pass", "c.test.ts": "it did not pass" },
        skips: {},
        exitCode: 1,
      });
    },
  );

  test.each(modes)(
    "a module that the preload loads out of the scan's sight is an input of every test file %j",
    async args => {
      using dir = tempDir("test-cache-inputs-loaded-before-preload", {
        ...three(`expect(globalThis.seed).toBeGreaterThan(0);`),
        "setup.ts": `
        import { createRequire } from "node:module";
        globalThis.seed = createRequire(import.meta.url)(["./src/", "seed.ts"].join("")).seed;
      `,
        "src/seed.ts": "export const seed = 1;",
        "bunfig.toml": `[test]\npreload = ["./setup.ts"]\n`,
      });
      const cwd = String(dir);
      expect(outcome(await run(cwd, args))).toEqual(stored(["a", "b", "c"]));
      expect(outcome(await run(cwd, args))).toEqual(hit("a.test.ts", "b.test.ts", "c.test.ts"));
      writeFileSync(join(cwd, "src/seed.ts"), "export const seed = 2;");
      expect(outcome(await run(cwd, args))).toEqual(allMiss("src/seed.ts changed"));
    },
  );
});

// With `--isolate=modules` a test file has a module loader of its own, which code that was compiled outside every
// module does not use: its `import()` goes to the loader of the global, where a module stays for the next files.
describe.concurrent("bun test --cache and a module that --isolate=modules loads once for all test files", () => {
  const body = (load: string) => `expect((await ${load}(join(dir, "src", "hidden.ts"))).h).toBe(1);`;
  const viaFunction = `new Function("p", "return import(p)")`;
  const hidden = { "src/hidden.ts": "export const h: number = 1;" };
  const cases: [name: string, body: string, imports: string, files: Record<string, string>, changed: string][] = [
    ["import() in new Function()", body(viaFunction), "", hidden, "src/hidden.ts"],
    ["import() in an indirect eval", body(`(0, eval)("p => import(p)")`), "", hidden, "src/hidden.ts"],
    [
      "import() in new Function() of a CommonJS package",
      body("load"),
      `import { load } from "loader";`,
      {
        ...hidden,
        "package.json": JSON.stringify({ name: "inputs", dependencies: { loader: "1.0.0" } }),
        "bun.lock": JSON.stringify({ lockfileVersion: 1, workspaces: { "": { name: "inputs" } }, packages: {} }),
        "node_modules/loader/package.json": JSON.stringify({ name: "loader", version: "1.0.0", main: "index.js" }),
        "node_modules/loader/index.js": `const load = ${viaFunction}; exports.load = p => load(p);`,
      },
      "src/hidden.ts",
    ],
    [
      "what a module that was loaded so imports",
      body(viaFunction),
      "",
      { "src/hidden.ts": `export { h } from "./deep.ts";`, "src/deep.ts": "export const h: number = 1;" },
      "src/deep.ts",
    ],
    [
      "what a module that was loaded so requires",
      body(viaFunction),
      "",
      { "src/hidden.ts": `export const h = require("./deep.cjs").h;`, "src/deep.cjs": "module.exports = { h: 1 };" },
      "src/deep.cjs",
    ],
  ];
  // Three files for two workers: two of them run in one process.
  const modes = [["--isolate=modules"], ["--parallel=2", "--isolate=modules"]];

  test.each(cases.flatMap(([name, ...rest]) => modes.map(args => [name, args, ...rest] as const)))(
    "%s is an input of every test file %j",
    async (_, args, body, imports, files, changed) => {
      using dir = tempDir("test-cache-inputs-loaded-once", {
        ...project,
        "a.test.ts": testFile("a", body, imports),
        "b.test.ts": testFile("b", body, imports),
        "c.test.ts": testFile("c", body, imports),
        ...files,
      });
      const cwd = String(dir);
      expect(outcome(await run(cwd, args))).toEqual(stored(["a", "b", "c"]));
      expect(outcome(await run(cwd, args))).toEqual(hit("a.test.ts", "b.test.ts", "c.test.ts"));
      writeFileSync(join(cwd, changed), files[changed].replace("1", "2"));
      const why = `${changed} changed`;
      expect(outcome(await run(cwd, args))).toEqual({
        ran: ["a", "b", "c"],
        cached: [],
        misses: { "a.test.ts": why, "b.test.ts": why, "c.test.ts": why },
        unstored: { "a.test.ts": "it did not pass", "b.test.ts": "it did not pass", "c.test.ts": "it did not pass" },
        skips: {},
        exitCode: 1,
      });
    },
  );
});

// `require()` of a `.node` file goes to `process.dlopen()` without asking the module loader.
describe.concurrent("bun test --cache and a native addon", () => {
  const createRequire = `import { createRequire } from "node:module";`;
  // The scan follows neither: the specifier is computed.
  const loads: [name: string, body: string][] = [
    ["process.dlopen()", `process.dlopen({ exports: {} }, join(dir, "native", "addon.node"))`],
    ["require()", `createRequire(import.meta.url)(["./native/", "addon.node"].join(""))`],
  ];
  const modes = [["--isolate"], ["--parallel=2"], ["--isolate=modules"], [] as string[]];
  const cases = loads.flatMap(([name, body]) => modes.map(args => [name, args, body] as const));

  test.each(cases)("a file that %s cannot load is an input of the test file %j", async (_, args, body) => {
    using dir = tempDir("test-cache-inputs-addon-not-loaded", {
      ...project,
      "a.test.ts": testFile("a", `expect(() => ${body}).toThrow();`, createRequire),
      "b.test.ts": testFile("b", `expect(() => ${body}).toThrow();`, createRequire),
      "native/addon.node": "no shared object",
    });
    const cwd = String(dir);
    expect(outcome(await run(cwd, args))).toEqual(stored(["a", "b"]));
    expect(outcome(await run(cwd, args))).toEqual(hit("a.test.ts", "b.test.ts"));
    writeFileSync(join(cwd, "native/addon.node"), "still no shared object");
    const why = "native/addon.node changed";
    expect(outcome(await run(cwd, args))).toEqual({
      ...stored(["a", "b"]),
      misses: { "a.test.ts": why, "b.test.ts": why },
    });
  });

  // An addon that needs no header: Bun calls napi_register_module_v1() and takes what it returns as the exports.
  const compiler = isWindows ? null : Bun.which("cc");
  const built: Buffer[] = [];
  beforeAll(async () => {
    if (!compiler) return;
    using dir = tempDir("test-cache-inputs-addon-build", {
      "addon.c": `
        const char *version(void) { return VERSION; }
        void *napi_register_module_v1(void *env, void *exports) { return exports; }
      `,
    });
    for (const version of ["one", "two"]) {
      await using proc = Bun.spawn({
        cmd: [compiler, "-shared", "-fPIC", `-DVERSION="${version}"`, "-o", `${version}.node`, "addon.c"],
        cwd: String(dir),
        env: bunEnv,
        stderr: "pipe",
      });
      const [stderr, exitCode] = await Promise.all([proc.stderr.text(), proc.exited]);
      expect({ stderr, exitCode }).toEqual({ stderr: "", exitCode: 0 });
      built.push(readFileSync(join(String(dir), `${version}.node`)));
    }
  });

  // Only the first test file of a process that shares a global has `process.dlopen()` called for it by `require()`.
  test.skipIf(!compiler).each(cases)(
    "an addon that %s loads is an input of every test file that loads it %j",
    async (_, args, body) => {
      using dir = tempDir("test-cache-inputs-addon-loaded", {
        ...project,
        "a.test.ts": testFile("a", `expect(${body}).toBeObject();`, createRequire),
        "b.test.ts": testFile("b", `expect(${body}).toBeObject();`, createRequire),
        "native/addon.node": built[0],
      });
      const cwd = String(dir);
      expect(outcome(await run(cwd, args))).toEqual(stored(["a", "b"]));
      expect(outcome(await run(cwd, args))).toEqual(hit("a.test.ts", "b.test.ts"));
      writeFileSync(join(cwd, "native/addon.node"), built[1]);
      const why = "native/addon.node changed";
      expect(outcome(await run(cwd, args))).toEqual({
        ...stored(["a", "b"]),
        misses: { "a.test.ts": why, "b.test.ts": why },
      });
    },
  );

  // The scan follows this one: the addon is in the key of the file, as a module that it imports is.
  test.skipIf(!compiler).each(modes)("an addon that require() loads from a constant path %j", async (...args) => {
    using dir = tempDir("test-cache-inputs-addon-constant", {
      ...project,
      "a.test.ts": testFile("a", `expect(require("./native/addon.node")).toBeObject();`),
      "plain.test.ts": testFile("plain", "expect(1).toBe(1);"),
      "native/addon.node": built[0],
    });
    const cwd = String(dir);
    expect(outcome(await run(cwd, args))).toEqual(stored(["a", "plain"]));
    expect(outcome(await run(cwd, args))).toEqual(hit("a.test.ts", "plain.test.ts"));
    writeFileSync(join(cwd, "native/addon.node"), built[1]);
    const changed = await run(cwd, args);
    expect(changed.ran).toContain("a");
    expect(changed.misses["a.test.ts"]).toContain("native/addon.node");
    expect(changed.exitCode).toBe(0);
  });
});

// `dlopen()` of `bun:ffi` asks neither the module loader nor `process.dlopen()`.
describe.concurrent("bun test --cache and a library that bun:ffi opens", () => {
  const library = `native/lib.${suffix}`;
  const imports = `import { dlopen } from "bun:ffi";`;
  const symbols = `{ version: { args: [], returns: "int" } }`;
  const opens = (path: string) => `
    const lib = dlopen(${path}, ${symbols});
    expect(lib.symbols.version()).toBeNumber();
    lib.close();
  `;
  const why = `${library} changed`;

  test("a file that dlopen() cannot open is an input of the test file", async () => {
    const body = `expect(() => dlopen(join(dir, ${JSON.stringify(library)}), ${symbols})).toThrow();`;
    using dir = tempDir("test-cache-inputs-ffi-not-opened", {
      ...project,
      "a.test.ts": testFile("a", body, imports),
      "plain.test.ts": testFile("plain", "expect(1).toBe(1);"),
      [library]: "no shared object",
    });
    const cwd = String(dir);
    expect(outcome(await run(cwd, ["--isolate"]))).toEqual(stored(["a", "plain"]));
    expect(outcome(await run(cwd, ["--isolate"]))).toEqual(hit("a.test.ts", "plain.test.ts"));
    writeFileSync(join(cwd, library), "still no shared object");
    expect(outcome(await run(cwd, ["--isolate"]))).toEqual({
      ...stored(["a"]),
      cached: ["plain.test.ts"],
      misses: { "a.test.ts": why },
    });
  });

  const compiler = isWindows ? null : Bun.which("cc");
  const built: Buffer[] = [];
  beforeAll(async () => {
    if (!compiler) return;
    using dir = tempDir("test-cache-inputs-ffi-build", { "lib.c": "int version(void) { return VERSION; }" });
    for (const version of ["1", "2"]) {
      await using proc = Bun.spawn({
        cmd: [compiler, "-shared", "-fPIC", `-DVERSION=${version}`, "-o", `${version}.lib`, "lib.c"],
        cwd: String(dir),
        env: bunEnv,
        stderr: "pipe",
      });
      const [stderr, exitCode] = await Promise.all([proc.stderr.text(), proc.exited]);
      expect({ stderr, exitCode }).toEqual({ stderr: "", exitCode: 0 });
      built.push(readFileSync(join(String(dir), `${version}.lib`)));
    }
  });

  test.skipIf(!compiler).each([["--isolate"], ["--parallel=2"], ["--isolate=modules"], [] as string[]])(
    "a library that dlopen() opens is an input of every test file that opens it %j",
    async (...args) => {
      const body = opens(`join(dir, ${JSON.stringify(library)})`);
      using dir = tempDir("test-cache-inputs-ffi-opened", {
        ...project,
        "a.test.ts": testFile("a", body, imports),
        "b.test.ts": testFile("b", body, imports),
        [library]: built[0],
      });
      const cwd = String(dir);
      expect(outcome(await run(cwd, args))).toEqual(stored(["a", "b"]));
      expect(outcome(await run(cwd, args))).toEqual(hit("a.test.ts", "b.test.ts"));
      writeFileSync(join(cwd, library), built[1]);
      expect(outcome(await run(cwd, args))).toEqual({
        ...stored(["a", "b"]),
        misses: { "a.test.ts": why, "b.test.ts": why },
      });
    },
  );

  // A name without a directory is the system loader's to find first; Bun then looks in the directory it runs in.
  test.skipIf(!compiler).each([
    ["a path relative to the working directory", `./${library}`, library],
    ["a bare name that only the working directory has", `lib-of-the-fixture.${suffix}`, `lib-of-the-fixture.${suffix}`],
  ])("a library opened by %s is an input", async (_, name, file) => {
    using dir = tempDir("test-cache-inputs-ffi-relative", {
      ...project,
      "a.test.ts": testFile("a", opens(JSON.stringify(name)), imports),
      [file]: built[0],
    });
    const cwd = String(dir);
    expect(outcome(await run(cwd, ["--isolate"]))).toEqual(stored(["a"]));
    expect(outcome(await run(cwd, ["--isolate"]))).toEqual(hit("a.test.ts"));
    writeFileSync(join(cwd, file), built[1]);
    expect(outcome(await run(cwd, ["--isolate"]))).toEqual({
      ...stored(["a"]),
      misses: { "a.test.ts": `${file} changed` },
    });
  });

  test.skipIf(!isLinux)("a library that the system loader finds by its name is not an input", async () => {
    using dir = tempDir("test-cache-inputs-ffi-system", {
      ...project,
      "a.test.ts": testFile(
        "a",
        `const lib = dlopen("libc.so.6", { getpid: { args: [], returns: "int" } });
         expect(lib.symbols.getpid()).toBe(process.pid);`,
        imports,
      ),
    });
    const cwd = String(dir);
    expect(outcome(await run(cwd, ["--isolate"]))).toEqual(stored(["a"]));
    // A file of that name in the project is not what was opened.
    writeFileSync(join(cwd, "libc.so.6"), "no shared object");
    expect(outcome(await run(cwd, ["--isolate"]))).toEqual(hit("a.test.ts"));
  });
});

describe.concurrent("bun test --cache and [test] cacheInputs, cacheExclude", () => {
  test("cacheInputs: a glob, a directory, a file and a file that is not there are inputs of every test file", async () => {
    using dir = tempDir("test-cache-inputs-bunfig", {
      ...project,
      "bunfig.toml": `[test]\ncacheInputs = ["drizzle/**/*.sql", "fixtures", "schema.prisma", "./optional.json"]\n`,
      "drizzle/0001.sql": "create table a (id int);",
      "drizzle/meta/notes.md": "notes",
      "fixtures/deep/users.json": "[]",
      "schema.prisma": "model A {}",
      "unrelated/readme.md": "unrelated",
      "a.test.ts": testFile("a", "expect(1).toBe(1);"),
      "b.test.ts": testFile("b", "expect(1).toBe(1);"),
    });
    const cwd = String(dir);
    expect(outcome(await run(cwd))).toEqual(stored(["a", "b"]));
    const changes: [string, () => void, boolean][] = [
      ["nothing", () => {}, false],
      ["a file that no pattern names", () => writeFileSync(join(cwd, "unrelated/readme.md"), "edited"), false],
      ["a file beside those of the glob", () => writeFileSync(join(cwd, "drizzle/meta/notes.md"), "edited"), false],
      ["a file of the glob", () => writeFileSync(join(cwd, "drizzle/0001.sql"), "create table b (id int);"), true],
      ["a new file of the glob", () => writeFileSync(join(cwd, "drizzle/meta/0002.sql"), "drop table b;"), true],
      ["a file in the directory", () => writeFileSync(join(cwd, "fixtures/deep/users.json"), "[1]"), true],
      ["a new file in the directory", () => writeFileSync(join(cwd, "fixtures/new.json"), "{}"), true],
      ["the file", () => writeFileSync(join(cwd, "schema.prisma"), "model B {}"), true],
      ["the file that was not there", () => writeFileSync(join(cwd, "optional.json"), "{}"), true],
      ["a file that is removed", () => rmSync(join(cwd, "drizzle/meta/0002.sql")), true],
    ];
    for (const [what, change, misses] of changes) {
      change();
      const after = await run(cwd);
      expect({ what, ...outcome(after) }).toEqual({
        what,
        ...(misses ? stored(["a", "b"]) : hit("a.test.ts", "b.test.ts")),
      });
    }
  });

  test("cacheExclude: the test files that a glob names always run", async () => {
    using dir = tempDir("test-cache-inputs-exclude", {
      ...project,
      "bunfig.toml": `[test]\ncacheExclude = ["**/*.integration.test.ts", "always/**"]\n`,
      "unit.test.ts": testFile("unit", "expect(1).toBe(1);"),
      "db.integration.test.ts": testFile("db", "expect(1).toBe(1);"),
      "nested/api.integration.test.ts": testFile("api", "expect(1).toBe(1);"),
      "always/x.test.ts": testFile("x", "expect(1).toBe(1);"),
    });
    const cwd = String(dir);
    const skips = {
      "db.integration.test.ts": 'cacheExclude has "**/*.integration.test.ts"',
      "nested/api.integration.test.ts": 'cacheExclude has "**/*.integration.test.ts"',
      "always/x.test.ts": 'cacheExclude has "always/**"',
    };
    for (const args of [[], ["--parallel=2"]]) {
      expect(outcome(await run(cwd, args))).toEqual({ ...stored(["api", "db", "unit", "x"]), skips });
      expect(outcome(await run(cwd, args))).toEqual({ ...hit("unit.test.ts"), ran: ["api", "db", "x"], skips });
      rmSync(join(cwd, ".test-cache"), { recursive: true });
    }
  });

  test.each(["cacheInputs", "cacheExclude"])("%s has to be an array of strings", async key => {
    for (const value of [`"fixtures/**"`, `[1]`, `true`]) {
      using dir = tempDir("test-cache-inputs-invalid", {
        ...project,
        "bunfig.toml": `[test]\n${key} = ${value}\n`,
        "a.test.ts": testFile("a", "expect(1).toBe(1);"),
      });
      const result = await run(String(dir));
      expect(result.stderr).toContain(`${key} must be an array of strings`);
      expect({ ran: result.ran, exitCode: result.exitCode }).toEqual({ ran: [], exitCode: 1 });
    }
  });
});

// These and the next two groups hold scenarios from Greg Nagy's test suite for oven-sh/bun#49703, told for this cache.
describe.concurrent("bun test --cache and what decides what a test finds at a path", () => {
  type Case = {
    files?: Record<string, string>;
    body: string;
    imports?: string;
    setup?: (cwd: string) => void;
    change: (cwd: string) => void;
    /** Why the test file runs again. */
    miss: string;
    /** With the change, the test fails. */
    fails?: true;
    /** It needs a user whom permissions bind. */
    permissions?: true;
    /** It makes symbolic links, or needs what else Windows does not have. */
    posix?: true;
  };
  const isRoot = process.getuid?.() === 0;
  const data = { "data/a.txt": "one" };
  const edit = (path: string, text: string) => (cwd: string) => writeFileSync(join(cwd, path), text);
  /** `outside` is a directory that is not in the project, for as long as `body` runs. */
  const outside = (body: string) => `
    const outside = fs.mkdtempSync(join(os.tmpdir(), "test-cache-outside-"));
    try { ${body} } finally { fs.rmSync(outside, { recursive: true, force: true }); }`;
  const link = `fs.symlinkSync(join(dir, "data"), join(outside, "link"));`;
  const taken = (cwd: string) => mkdirSync(join(cwd, "data/name"));
  const locked = (cwd: string) => chmodSync(join(cwd, "data"), 0o555);
  const unlocked = (cwd: string) => chmodSync(join(cwd, "data"), 0o755);

  const cases: Record<string, Case> = {
    // A link that is not in the project, to a file that is.
    "readFile through a link from outside": {
      body: outside(`${link} fs.readFileSync(join(outside, "link/a.txt"), "utf8");`),
      change: edit("data/a.txt", "two"),
      miss: "data/a.txt changed",
      posix: true,
    },
    "readFile through a chain of links, one of them relative and one renamed": {
      body: outside(`
        ${link}
        fs.symlinkSync("link/a.txt", join(outside, "second"));
        fs.symlinkSync(join(outside, "second"), join(outside, "third"));
        fs.renameSync(join(outside, "third"), join(outside, "fourth"));
        await fs.promises.readFile(join(outside, "fourth"));`),
      change: edit("data/a.txt", "two"),
      miss: "data/a.txt changed",
      posix: true,
    },
    "readdir through a link from outside": {
      body: outside(`${link} fs.readdirSync(join(outside, "link"));`),
      change: edit("data/b.txt", ""),
      miss: "data changed",
      posix: true,
    },
    "Bun.file through a link from outside": {
      body: outside(`${link} await Bun.file(join(outside, "link/a.txt")).text();`),
      change: edit("data/a.txt", "two"),
      miss: "data/a.txt changed",
      posix: true,
    },
    "exists through a link from outside": {
      body: outside(`${link} fs.existsSync(join(outside, "link/none.txt"));`),
      change: edit("data/none.txt", ""),
      miss: "data/none.txt changed",
      posix: true,
    },
    "a link of the project that a link from outside leads to": {
      setup: cwd => symlinkSync("data", join(cwd, "via")),
      files: { ...data, "other/a.txt": "one" },
      body: outside(`
        fs.symlinkSync(join(dir, "via"), join(outside, "link"));
        fs.readFileSync(join(outside, "link/a.txt"));`),
      change: cwd => {
        rmSync(join(cwd, "via"));
        symlinkSync("other", join(cwd, "via"));
      },
      miss: "via changed",
      posix: true,
    },
    "a hard link outside": {
      body: outside(`fs.linkSync(join(dir, "data/a.txt"), join(outside, "a.txt"));`),
      change: edit("data/a.txt", "two"),
      miss: "data/a.txt changed",
      // The directory for temporary files can be on another drive.
      posix: true,
    },
    "a workspace package that node_modules links to": {
      files: { "bun.lock": "", "node_modules/.keep": "", "packages/lib/data.txt": "one" },
      setup: cwd => symlinkSync("../packages/lib", join(cwd, "node_modules/lib")),
      body: `fs.readFileSync(join(dir, "node_modules/lib/data.txt"));`,
      change: edit("packages/lib/data.txt", "two"),
      miss: "packages/lib/data.txt changed",
      posix: true,
    },
    // After a link to a directory, `..` is the directory that holds what the link leads to.
    ...Object.fromEntries(
      [
        ["readFile", `fs.readFileSync("link/../a.txt", "utf8")`],
        ["fs.promises.readFile", `await fs.promises.readFile(dir + "/link/../a.txt", "utf8")`],
        ["Bun.file", `await Bun.file("link/../a.txt").text()`],
      ].map(([name, expression]): [string, Case] => [
        `${name} of a path with .. after a link`,
        {
          files: { "a.txt": "beside the link", "real/a.txt": "one", "real/deep/.keep": "" },
          setup: cwd => symlinkSync("real/deep", join(cwd, "link")),
          body: `expect(${expression}).not.toContain("beside");`,
          change: edit("real/a.txt", "two"),
          miss: "real/a.txt changed",
          posix: true,
        },
      ]),
    ),
    // Permissions.
    "stat().mode": {
      body: `fs.statSync(join(dir, "data/a.txt")).mode;`,
      setup: cwd => chmodSync(join(cwd, "data/a.txt"), 0o644),
      change: cwd => chmodSync(join(cwd, "data/a.txt"), 0o600),
      miss: "the mode of data/a.txt changed",
      posix: true,
    },
    "access(W_OK)": {
      body: `fs.accessSync(join(dir, "data/a.txt"), fs.constants.W_OK);`,
      change: cwd => chmodSync(join(cwd, "data/a.txt"), 0o444),
      miss: "the access to data/a.txt changed",
      fails: true,
      permissions: true,
    },
    "a file that cannot be read any more": {
      body: `fs.readFileSync(join(dir, "data/a.txt"));`,
      change: cwd => chmodSync(join(cwd, "data/a.txt"), 0),
      miss: "data/a.txt changed",
      fails: true,
      permissions: true,
    },
    "a directory in which nothing can be written any more": {
      body: `fs.writeFileSync(join(dir, "data/new.txt"), ""); fs.unlinkSync(join(dir, "data/new.txt"));`,
      change: locked,
      miss: "the access to data changed",
      fails: true,
      permissions: true,
    },
    // A write that fails says why, by what is there and by who may write.
    "writeFile that fails": {
      setup: cwd => chmodSync(join(cwd, "data/a.txt"), 0o444),
      body: `expect(() => fs.writeFileSync(join(dir, "data/a.txt"), "")).toThrow("EACCES");`,
      change: cwd => chmodSync(join(cwd, "data/a.txt"), 0o644),
      miss: "the access to data/a.txt changed",
      fails: true,
      permissions: true,
    },
    "Bun.write that fails": {
      setup: cwd => chmodSync(join(cwd, "data/a.txt"), 0o444),
      body: `await expect(Bun.write(join(dir, "data/a.txt"), "two")).rejects.toThrow("EACCES");`,
      change: cwd => chmodSync(join(cwd, "data/a.txt"), 0o644),
      miss: "the access to data/a.txt changed",
      fails: true,
      permissions: true,
    },
    "Bun.Archive.write that fails": {
      setup: cwd => chmodSync(join(cwd, "data/a.txt"), 0o444),
      body: `await expect(Bun.Archive.write(join(dir, "data/a.txt"), { "in.txt": "" })).rejects.toThrow();`,
      change: cwd => chmodSync(join(cwd, "data/a.txt"), 0o644),
      miss: "the access to data/a.txt changed",
      fails: true,
      permissions: true,
    },
    "extract() that fails": {
      setup: locked,
      body: `await expect(new Bun.Archive({ "in.txt": "" }).extract(join(dir, "data"))).rejects.toThrow();`,
      change: unlocked,
      miss: "the access to data changed",
      fails: true,
      permissions: true,
    },
    "rm that fails": {
      setup: locked,
      body: `expect(() => fs.rmSync(join(dir, "data/a.txt"))).toThrow("EACCES");`,
      change: unlocked,
      miss: "the access to data changed",
      fails: true,
      permissions: true,
    },
    "delete() of a Bun.file that fails": {
      setup: locked,
      body: `await expect(Bun.file(join(dir, "data/a.txt")).delete()).rejects.toThrow("EACCES");`,
      change: unlocked,
      miss: "the access to data changed",
      fails: true,
      permissions: true,
    },
    "a write into a directory that is not there": {
      body: `expect(() => fs.writeFileSync(join(dir, "data/none/a.txt"), "")).toThrow("ENOENT");`,
      change: cwd => mkdirSync(join(cwd, "data/none")),
      miss: "the access to data/none changed",
      fails: true,
    },
    "rmdir of a directory that is not empty": {
      body: `expect(() => fs.rmdirSync(join(dir, "data"))).toThrow();`,
      change: cwd => rmSync(join(cwd, "data/a.txt")),
      miss: "data changed",
      fails: true,
    },
    "mkdir of a directory that is there": {
      body: `expect(() => fs.mkdirSync(join(dir, "data"))).toThrow("EEXIST");`,
      change: cwd => rmSync(join(cwd, "data"), { recursive: true }),
      miss: "data changed",
      fails: true,
    },
    // A name that had to be free. The test removes what it made.
    ...Object.fromEntries(
      [
        ["mkdir", `fs.mkdirSync(name); fs.rmdirSync(name);`],
        ["writeFile with wx", `fs.writeFileSync(name, "", { flag: "wx" }); fs.unlinkSync(name);`],
        ["open with wx", `fs.closeSync(fs.openSync(name, "wx")); fs.unlinkSync(name);`],
        ["link", `fs.linkSync(join(dir, "data/a.txt"), name); fs.unlinkSync(name);`],
        [
          "copyFile with COPYFILE_EXCL",
          `fs.copyFileSync(join(dir, "data/a.txt"), name, fs.constants.COPYFILE_EXCL); fs.unlinkSync(name);`,
        ],
        ...(isWindows ? [] : [["symlink", `fs.symlinkSync("anything", name); fs.unlinkSync(name);`]]),
      ].map(([name, body]): [string, Case] => [
        `${name} under a name that is free`,
        {
          body: `const name = join(dir, "data/name"); ${body}`,
          change: taken,
          miss: "data/name changed",
          fails: true,
        },
      ]),
    ),
    "mkdir in a directory that mkdir with recursive found": {
      body: `
        fs.mkdirSync(join(dir, "data"), { recursive: true });
        fs.mkdirSync(join(dir, "data/name"));
        fs.rmdirSync(join(dir, "data/name"));`,
      change: taken,
      miss: "data/name changed",
      fails: true,
    },
    "mkdir where a link leads nowhere": {
      body: `fs.mkdirSync(join(dir, "data/name")); fs.rmdirSync(join(dir, "data/name"));`,
      change: cwd => symlinkSync("nowhere", join(cwd, "data/name")),
      miss: "data/name changed",
      fails: true,
      posix: true,
    },
    // What else is asked of a path.
    "a prefix of mkdtemp is not what is made with it": {
      files: { "run-old/a.txt": "one" },
      body: `
        fs.rmSync(fs.mkdtempSync(join(dir, "run-")), { recursive: true });
        fs.readFileSync(join(dir, "run-old/a.txt"));`,
      change: edit("run-old/a.txt", "two"),
      miss: "run-old/a.txt changed",
    },
    "an extension that a :memory: database loads": {
      files: { "ext.so": "one", [`ext.so.${suffix}`]: "" },
      body: `expect(() => new Database(":memory:").loadExtension(join(dir, "ext.so"))).toThrow();`,
      imports: `import { Database } from "bun:sqlite";`,
      change: edit("ext.so", "two"),
      miss: "ext.so changed",
    },
  };
  for (const [name, it] of Object.entries(cases)) {
    const skips = (isWindows && (it.posix || it.permissions)) || (isRoot && it.permissions);
    test.skipIf(!!skips)(name, async () => {
      using dir = tempDir("test-cache-finds", {
        ...project,
        ...(it.files ?? data),
        "t.test.ts": testFile("t", it.body, `import os from "node:os"; ${it.imports ?? ""}`),
      });
      const cwd = String(dir);
      try {
        it.setup?.(cwd);
        expect(outcome(await run(cwd))).toEqual(stored(["t"]));
        expect(outcome(await run(cwd))).toEqual(hit("t.test.ts"));
        it.change(cwd);
        expect(outcome(await run(cwd))).toEqual({
          ...stored(["t"]),
          misses: { "t.test.ts": it.miss },
          ...(it.fails && { unstored: { "t.test.ts": "it did not pass" }, exitCode: 1 }),
        });
      } finally {
        // For the removal of the directory.
        if (it.permissions && existsSync(join(cwd, "data"))) unlocked(cwd);
      }
    });
  }

  test.skipIf(!isWindows)("on Windows a .. after a link to a directory is the one that holds the link", async () => {
    using dir = tempDir("test-cache-finds-junction", {
      ...project,
      "a.txt": "one",
      "real/a.txt": "behind the link",
      "real/deep/.keep": "",
      "t.test.ts": testFile("t", `expect(fs.readFileSync("link/../a.txt", "utf8")).not.toContain("behind");`),
    });
    const cwd = String(dir);
    symlinkSync(join(cwd, "real", "deep"), join(cwd, "link"), "junction");
    expect(outcome(await run(cwd))).toEqual(stored(["t"]));
    writeFileSync(join(cwd, "real/a.txt"), "edited behind the link");
    expect(outcome(await run(cwd))).toEqual(hit("t.test.ts"));
    writeFileSync(join(cwd, "a.txt"), "two");
    expect(outcome(await run(cwd))).toEqual({ ...stored(["t"]), misses: { "t.test.ts": "a.txt changed" } });
  });

  test.skipIf(!isWindows)("on Windows a file is one input however its path is written", async () => {
    using dir = tempDir("test-cache-finds-spelling", {
      ...project,
      "a.txt": "one",
      "t.test.ts": testFile(
        "t",
        `const path = join(dir, "a.txt");
         const drive = path[0] === path[0].toLowerCase() ? path[0].toUpperCase() : path[0].toLowerCase();
         fs.readFileSync(drive + path.slice(1));
         fs.readFileSync(path.replaceAll("\\\\", "/"));`,
      ),
    });
    const cwd = String(dir);
    expect(outcome(await run(cwd))).toEqual(stored(["t"]));
    expect(outcome(await run(cwd))).toEqual(hit("t.test.ts"));
    writeFileSync(join(cwd, "a.txt"), "two");
    expect(outcome(await run(cwd))).toEqual({ ...stored(["t"]), misses: { "t.test.ts": "a.txt changed" } });
  });

  test("a name that had to be free and is not free after the run keeps the result from being stored", async () => {
    using dir = tempDir("test-cache-finds-left", {
      ...project,
      "t.test.ts": testFile("t", `fs.mkdirSync(join(dir, "made"));`),
    });
    const cwd = String(dir);
    const first = await run(cwd);
    expect(first.unstored).toEqual({ "t.test.ts": "it made made where nothing may be, and did not remove it" });
    const second = await run(cwd);
    expect([second.ran, second.exitCode]).toEqual([["t"], 1]);
  });

  test("what a test makes for itself, and removes, is no input", async () => {
    using dir = tempDir("test-cache-finds-own", {
      ...project,
      "out/.keep": "",
      "t.test.ts": testFile(
        "t",
        `fs.rmSync(join(dir, "out/own"), { recursive: true, force: true });
         fs.mkdirSync(join(dir, "out/own"));
         fs.mkdirSync(join(dir, "out/own/sub"));
         fs.writeFileSync(join(dir, "out/own/sub/a.txt"), "a");
         fs.renameSync(join(dir, "out/own/sub/a.txt"), join(dir, "out/own/sub/b.txt"));
         await Bun.write(join(dir, "out/bun.txt"), "b");
         fs.unlinkSync(join(dir, "out/bun.txt"));
         fs.rmSync(join(dir, "out/own"), { recursive: true });`,
      ),
    });
    const cwd = String(dir);
    expect(outcome(await run(cwd))).toEqual(stored(["t"]));
    mkdirSync(join(cwd, "out/own"));
    writeFileSync(join(cwd, "out/bun.txt"), "left by somebody");
    expect(outcome(await run(cwd))).toEqual(hit("t.test.ts"));
  });

  test("a file that a test removes has to be there", async () => {
    using dir = tempDir("test-cache-finds-removed", {
      ...project,
      ...data,
      "t.test.ts": testFile("t", `fs.unlinkSync(join(dir, "data/a.txt"));`),
    });
    const cwd = String(dir);
    const first = await run(cwd);
    expect(first.unstored).toEqual({
      "t.test.ts": "data/a.txt was modified while it ran, or just before",
    });
    const second = await run(cwd);
    expect([second.ran, second.exitCode]).toEqual([["t"], 1]);
  });

  test.skipIf(isWindows)("a device is not read to see whether it changed", async () => {
    using dir = tempDir("test-cache-finds-device", {
      ...project,
      "t.test.ts": testFile(
        "t",
        `fs.appendFileSync("/dev/null", "x");
         fs.symlinkSync("/dev/zero", join(dir, "zero"));
         const fd = fs.openSync(join(dir, "zero"), "r");
         expect(fs.readSync(fd, Buffer.alloc(4))).toBe(4);
         fs.closeSync(fd);
         fs.unlinkSync(join(dir, "zero"));`,
      ),
    });
    const first = await run(String(dir));
    expect([first.ran, first.exitCode]).toEqual([["t"], 0]);
  });

  // The read of a FIFO that nobody writes to does not end.
  test.skipIf(isWindows)("a read that is still going on when the test file ends is an input", async () => {
    using dir = tempDir("test-cache-finds-pending", {
      ...project,
      ...data,
      "t.test.ts": testFile(
        "t",
        `fs.promises.readFile(join(dir, "data/pipe")).catch(() => {});
         fs.promises.readFile(join(dir, "data/a.txt"));`,
      ),
    });
    const cwd = String(dir);
    await using fifo = Bun.spawn({ cmd: ["mkfifo", join(cwd, "data/pipe")] });
    expect(await fifo.exited).toBe(0);
    expect(outcome(await run(cwd))).toEqual(stored(["t"]));
    expect(outcome(await run(cwd))).toEqual(hit("t.test.ts"));
    writeFileSync(join(cwd, "data/a.txt"), "two");
    expect(outcome(await run(cwd))).toEqual({ ...stored(["t"]), misses: { "t.test.ts": "data/a.txt changed" } });
  });
});

describe.concurrent("bun test --cache and test files that change what others depend on", () => {
  const always = `Bun.spawnSync({ cmd: [process.execPath, "--version"] });`;
  const copies = (name: string, from: string, to: string) =>
    testFile(name, `fs.writeFileSync(join(dir, "${to}"), fs.readFileSync(join(dir, "${from}"), "utf8"));`);
  const reads = (name: string, path: string) =>
    testFile(name, `expect(fs.readFileSync(join(dir, "${path}"), "utf8")).toBe("hello");`);
  /** `file runs after all: why` lines. */
  const taken = (stderr: string) =>
    [...stderr.matchAll(/^cache stale (\S+) \((.*)\)$/gm)].map(it => `${it[1]}: ${it[2]}`).sort();

  /** Runs until nothing but the files that always run is left to run. */
  async function settle(cwd: string, args: string[], cached: string[]) {
    for (let runs = 0; runs < 6; runs++) {
      const last = await run(cwd, args);
      expect(last.exitCode).toBe(0);
      if (Bun.deepEquals(last.cached, cached)) return;
    }
    expect.unreachable("a file is never stored");
  }

  test.each([[["--isolate"]], [["--parallel=2"]], [[] as string[]], [["--isolate=modules"]]])(
    "a cached file whose input a file that ran has changed runs after it %j",
    async args => {
      using dir = tempDir("test-cache-chain", {
        ...project,
        "src.txt": "hello",
        "out/one.txt": "hello",
        "out/two.txt": "hello",
        "a.test.ts": copies("a", "src.txt", "out/one.txt"),
        "b.test.ts": copies("b", "out/one.txt", "out/two.txt"),
        "c.test.ts": reads("c", "out/two.txt"),
        "d.test.ts": testFile("d", ""),
      });
      const cwd = String(dir);
      const all = ["a.test.ts", "b.test.ts", "c.test.ts", "d.test.ts"];
      // Files that share a global share what they read.
      const shares = args.length === 0 || args[0] === "--isolate=modules";
      args = [...args, "--reporter=junit", "--reporter-outfile=report.xml"];
      await settle(cwd, args, all);
      writeFileSync(join(cwd, "src.txt"), "bye");
      const again = await run(cwd, args);
      expect({ misses: Object.keys(again.misses), ran: again.ran, stale: taken(again.stderr) }).toEqual({
        misses: ["a.test.ts"],
        ran: ["a", "b", "c", ...(shares ? ["d"] : [])],
        stale: [
          "b.test.ts: out/one.txt changed",
          "c.test.ts: out/two.txt changed",
          ...(shares ? ["d.test.ts: out/two.txt changed"] : []),
        ],
      });
      expect(again.stderr).toContain("b.test.ts runs after all: out/one.txt changed during this run");
      expect(again.stderr).toMatch(/^ 3 pass$/m);
      expect(again.stderr).toMatch(/^ 1 fail$/m);
      expect(again.stderr).toContain(`Ran 4 tests across 4 files${shares ? "" : " (1 cached)"}.`);
      const report = readFileSync(join(cwd, "report.xml"), "utf8");
      expect([...report.matchAll(/<testcase name="(\w+)"/g)].map(it => it[1]).sort()).toEqual(["a", "b", "c", "d"]);
      expect(again.exitCode).toBe(1);
    },
  );

  test.each([[["--isolate"]], [["--parallel=2"]]])(
    "a cached file that would import a module that a file which ran has made runs after it %j",
    async args => {
      using dir = tempDir("test-cache-made-module", {
        ...project,
        "what.txt": "nothing",
        "gen.js": `export const from = "gen.js";`,
        "a.test.ts": testFile(
          "a",
          `if (fs.readFileSync(join(dir, "what.txt"), "utf8") === "gen.ts")
             fs.writeFileSync(join(dir, "gen.ts"), 'export const from = "gen.ts";');`,
        ),
        "b.test.ts": testFile("b", `expect(from).toBeString();`, `import { from } from "./gen";`),
      });
      const cwd = String(dir);
      await settle(cwd, args, ["a.test.ts", "b.test.ts"]);
      writeFileSync(join(cwd, "what.txt"), "gen.ts");
      const made = await run(cwd, args);
      expect({ ran: made.ran, stale: taken(made.stderr), exitCode: made.exitCode }).toEqual({
        ran: ["a", "b"],
        stale: ["b.test.ts: gen.ts changed"],
        exitCode: 0,
      });
    },
  );

  test.each([[["--isolate"]], [["--parallel=2"]]])(
    "a cached file whose module a file that ran has edited runs after it %j",
    async args => {
      using dir = tempDir("test-cache-edited-module", {
        ...project,
        "what.txt": "1",
        "value.ts": "export const value = 1;",
        "a.test.ts": testFile(
          "a",
          `fs.writeFileSync(join(dir, "value.ts"), "export const value = " + fs.readFileSync(join(dir, "what.txt"), "utf8") + ";");`,
        ),
        "b.test.ts": testFile("b", `expect(value).toBe(1);`, `import { value } from "./value";`),
      });
      const cwd = String(dir);
      await settle(cwd, args, ["a.test.ts", "b.test.ts"]);
      writeFileSync(join(cwd, "what.txt"), "2");
      const edited = await run(cwd, args);
      expect({ ran: edited.ran, stale: taken(edited.stderr), exitCode: edited.exitCode }).toEqual({
        ran: ["a", "b"],
        stale: ["b.test.ts: value.ts changed"],
        exitCode: 1,
      });
    },
  );

  test("a result is not stored under the bytes that a module had before another test file edited it", async () => {
    using dir = tempDir("test-cache-old-key", {
      ...project,
      "value.ts": "export const value = 1;",
      "a.test.ts": testFile("a", `fs.writeFileSync(join(dir, "value.ts"), "export const value = 2;");`),
      "b.test.ts": testFile("b", `expect(value).toBe(2);`, `import { value } from "./value";`),
    });
    const cwd = String(dir);
    expect(outcome(await run(cwd, ["--isolate"]))).toEqual({
      ...stored(["a", "b"]),
      unstored: { "b.test.ts": "value.ts was modified while this run went on" },
    });
    // The stored result would be that of these bytes.
    writeFileSync(join(cwd, "value.ts"), "export const value = 1;");
    const reverted = await run(cwd, ["--isolate", "./b.test.ts"]);
    expect([reverted.ran, reverted.exitCode]).toEqual([["b"], 1]);
  });

  test.each([[["--isolate"]], [["--parallel=2"]]])(
    "after --bail a cached file whose input has changed does not run and is not counted %j",
    async args => {
      using dir = tempDir("test-cache-chain-bail", {
        ...project,
        "src.txt": "hello",
        "out.txt": "hello",
        "a.test.ts": testFile(
          "a",
          `const text = fs.readFileSync(join(dir, "src.txt"), "utf8");
           fs.writeFileSync(join(dir, "out.txt"), text);
           expect(text).toBe("hello");`,
        ),
        "b.test.ts": reads("b", "out.txt"),
        "c.test.ts": testFile("c", ""),
      });
      const cwd = String(dir);
      await settle(cwd, args, ["a.test.ts", "b.test.ts", "c.test.ts"]);
      writeFileSync(join(cwd, "src.txt"), "bye");
      const bailed = await run(cwd, [...args, "--bail=1"]);
      expect({ ran: bailed.ran, stale: taken(bailed.stderr) }).toEqual({
        ran: ["a"],
        stale: ["b.test.ts: out.txt changed"],
      });
      expect(bailed.stderr).toContain("b.test.ts has no result after all: out.txt changed during this run");
      expect(bailed.stderr).toContain("Ran 2 tests across 2 files (1 cached).");
      expect(bailed.exitCode).toBe(1);
    },
  );

  test("a file whose input another worker changes while it runs is not stored", async () => {
    using dir = tempDir("test-cache-two-workers", {
      ...project,
      "data/a.txt": "old",
      "a.test.ts": testFile(
        "a",
        `while (!fs.existsSync(join(dir, "data/has-read"))) await Bun.sleep(1);
         fs.writeFileSync(join(dir, "data/a.txt"), "new");`,
      ),
      "b.test.ts": testFile(
        "b",
        `const path = join(dir, "data/a.txt");
         expect(fs.readFileSync(path, "utf8")).toBe("old");
         fs.mkdirSync(join(dir, "data"), { recursive: true });
         fs.writeFileSync(join(dir, "data/has-read"), "");
         while (fs.readFileSync(path, "utf8") === "old") await Bun.sleep(1);`,
      ),
    });
    const first = await run(String(dir), ["--parallel=2"], { BUN_TEST_PARALLEL_SCALE_MS: "0" });
    expect([first.ran, first.exitCode]).toEqual([["a", "b"], 0]);
    expect(first.unstored).toMatchObject({ "b.test.ts": "data/a.txt was modified while it ran, or just before" });
  });

  test("a module that a finished file is still loading is not an input of the next one", async () => {
    using dir = tempDir("test-cache-late-module", {
      ...project,
      "late.ts": "export const late = 1;",
      "a.test.ts": testFile("a", `import("./late");`),
      "b.test.ts": testFile("b", `await Bun.sleep(0);`),
    });
    const cwd = String(dir);
    expect(outcome(await run(cwd, ["--isolate"]))).toEqual(stored(["a", "b"]));
    writeFileSync(join(cwd, "late.ts"), "export const late = 2;");
    const edited = await run(cwd, ["--isolate"]);
    expect([edited.ran, edited.cached]).toEqual([["a"], ["b.test.ts"]]);
  });

  test("the file that a cached file wrote is not written again: what reads it runs and says so", async () => {
    using dir = tempDir("test-cache-no-replay", {
      ...project,
      "src.txt": "hello",
      "out/.keep": "",
      "a.test.ts": copies("a", "src.txt", "out/one.txt"),
      "b.test.ts": reads("b", "out/one.txt"),
    });
    const cwd = String(dir);
    await settle(cwd, ["--isolate"], ["a.test.ts", "b.test.ts"]);
    rmSync(join(cwd, "out/one.txt"));
    const gone = await run(cwd, ["--isolate"]);
    expect({ ...outcome(gone), unstored: {} }).toEqual({
      ...stored(["b"]),
      cached: ["a.test.ts"],
      misses: { "b.test.ts": "out/one.txt changed" },
      exitCode: 1,
    });
  });
});

describe.concurrent("bun test --cache and modules that a test makes, mocks or has a plugin for", () => {
  const { "package.json": name } = project;
  const locked = {
    "package.json": name,
    "bun.lock": JSON.stringify({ lockfileVersion: 1, workspaces: {}, packages: {} }),
  };
  const plugin = (setup: string) => `Bun.plugin({ name: "fixture", setup(build) { ${setup} } });`;

  test("a plugin's answers and what it reads are inputs", async () => {
    using dir = tempDir("test-cache-plugin", {
      ...locked,
      "which.txt": "one",
      "one.ts": "export default 1;",
      "two.ts": "export default 2;",
      "resolves.test.ts": testFile(
        "resolves",
        `expect((await import("chosen")).default).toBeNumber();`,
        plugin(`build.onResolve({ filter: /^chosen$/ }, () => ({
          path: import.meta.dir + "/" + fs.readFileSync(import.meta.dir + "/which.txt", "utf8") + ".ts",
        }));`),
      ),
      "virtual.test.ts": testFile(
        "virtual",
        `expect((await import("virtual:thing")).default).toBe(1);`,
        plugin(
          `build.onLoad({ filter: /.*/, namespace: "virtual" }, () => ({ contents: "export default 1;", loader: "js" }));`,
        ),
      ),
    });
    const cwd = String(dir);
    const files = ["resolves.test.ts", "virtual.test.ts"];
    expect(outcome(await run(cwd, ["--isolate"]))).toEqual(stored(["resolves", "virtual"]));
    expect(outcome(await run(cwd, ["--isolate"]))).toEqual(hit(...files));
    writeFileSync(join(cwd, "one.ts"), "export default 3;");
    expect(outcome(await run(cwd, ["--isolate"]))).toEqual({
      ...stored(["resolves"]),
      cached: ["virtual.test.ts"],
      misses: { "resolves.test.ts": "one.ts changed" },
    });
    writeFileSync(join(cwd, "which.txt"), "two");
    expect(outcome(await run(cwd, ["--isolate"]))).toEqual({
      ...stored(["resolves"]),
      cached: ["virtual.test.ts"],
      misses: { "resolves.test.ts": "which.txt changed" },
    });
  });

  test("a manual mock is an input, also one that is not there yet", async () => {
    using dir = tempDir("test-cache-manual-mock", {
      ...project,
      "auto.ts": `export const auto = "real";`,
      "plain.ts": `export const plain = "real";`,
      "__mocks__/auto.ts": `export const auto = "mocked";`,
      "t.test.ts": testFile(
        "t",
        `vi.mock("./auto");
         vi.mock("./plain");
         await import("./auto");
         await import("./plain");`,
        `import { vi } from "bun:test";`,
      ),
    });
    const cwd = String(dir);
    expect(outcome(await run(cwd))).toEqual(stored(["t"]));
    expect(outcome(await run(cwd))).toEqual(hit("t.test.ts"));
    writeFileSync(join(cwd, "__mocks__/auto.ts"), `export const auto = "mocked, edited";`);
    expect(outcome(await run(cwd)).misses).toEqual({ "t.test.ts": "__mocks__/auto.ts changed" });
    writeFileSync(join(cwd, "__mocks__/plain.ts"), `export const plain = "mocked";`);
    expect(outcome(await run(cwd)).misses).toEqual({
      "t.test.ts": 'the module that "__mocks__/plain.ts" names changed',
    });
  });

  test("the original of a mocked module is an input of each file that asks for it", async () => {
    const original = (name: string) =>
      testFile(
        name,
        `expect(await import("./dep")).toMatchObject({ dep: expect.any(String), extra: 1 });`,
        `import { mock } from "bun:test";
         mock.module("./dep", async original => ({ ...(await original()), extra: 1 }));`,
      );
    using dir = tempDir("test-cache-original", {
      ...project,
      "dep.ts": `export const dep = "one";`,
      "a.test.ts": original("a"),
      "b.test.ts": original("b"),
    });
    const cwd = String(dir);
    expect(outcome(await run(cwd, ["--isolate"]))).toEqual(stored(["a", "b"]));
    expect(outcome(await run(cwd, ["--isolate"]))).toEqual(hit("a.test.ts", "b.test.ts"));
    writeFileSync(join(cwd, "dep.ts"), `export const dep = "two";`);
    expect((await run(cwd, ["--isolate"])).ran).toEqual(["a", "b"]);
  });

  test("what a module that the test wrote imports is an input", async () => {
    using dir = tempDir("test-cache-generated", {
      ...project,
      "dep.ts": "export const dep = 1;",
      "t.test.ts": testFile(
        "t",
        `const outside = fs.mkdtempSync(join(os.tmpdir(), "test-cache-generated-"));
         try {
           const path = join(outside, "generated.cjs");
           fs.writeFileSync(path, "module.exports = require(" + JSON.stringify(join(dir, "dep.ts")) + ");");
           expect(createRequire(import.meta.url)(path).dep).toBeNumber();
         } finally {
           fs.rmSync(outside, { recursive: true, force: true });
         }`,
        `import os from "node:os"; import { createRequire } from "node:module";`,
      ),
    });
    const cwd = String(dir);
    expect(outcome(await run(cwd))).toEqual(stored(["t"]));
    expect(outcome(await run(cwd))).toEqual(hit("t.test.ts"));
    writeFileSync(join(cwd, "dep.ts"), "export const dep = 2;");
    expect(outcome(await run(cwd))).toEqual({ ...stored(["t"]), misses: { "t.test.ts": "dep.ts changed" } });
  });

  test("an addon that Bun refuses to load is an input", async () => {
    using dir = tempDir("test-cache-refused-addon", {
      ...project,
      "build/better_sqlite3.node": "one",
      "t.test.ts": testFile("t", `expect(() => require("./build/better_sqlite3.node")).toThrow("not yet supported");`),
    });
    const cwd = String(dir);
    expect(outcome(await run(cwd))).toEqual(stored(["t"]));
    expect(outcome(await run(cwd))).toEqual(hit("t.test.ts"));
    writeFileSync(join(cwd, "build/better_sqlite3.node"), "two");
    expect((await run(cwd)).ran).toEqual(["t"]);
  });

  test("the text of an import is an input, and a pass is served again when the text is back", async () => {
    using dir = tempDir("test-cache-back", {
      ...project,
      "notes.md": "one",
      "t.test.ts": testFile("t", `expect(notes).toBe("one");`, `import notes from "./notes.md" with { type: "text" };`),
    });
    const cwd = String(dir);
    expect(outcome(await run(cwd))).toEqual(stored(["t"]));
    writeFileSync(join(cwd, "notes.md"), "two");
    const failing = await run(cwd);
    expect([failing.ran, failing.exitCode]).toEqual([["t"], 1]);
    writeFileSync(join(cwd, "notes.md"), "one");
    expect(outcome(await run(cwd))).toEqual(hit("t.test.ts"));
  });

  test("a macro that a module loaded at run time calls is no less a reason to run", async () => {
    using dir = tempDir("test-cache-macro-late", {
      ...project,
      "value.txt": "one",
      "macro.ts": `import { readFileSync } from "node:fs"; export const read = () => readFileSync("value.txt", "utf8");`,
      "calls.ts": `import { read } from "./macro" with { type: "macro" }; export const value = read();`,
      "t.test.ts": testFile("t", `expect((await import("./calls")).value).toBe("one");`),
    });
    const cwd = String(dir);
    const first = await run(cwd);
    expect([first.skips, first.exitCode]).toEqual([{ "t.test.ts": "macro or import.meta.glob() in calls.ts" }, 0]);
    writeFileSync(join(cwd, "value.txt"), "two");
    expect((await run(cwd)).exitCode).toBe(1);
  });
});

describe.concurrent("bun test --cache in a package of a monorepo", () => {
  test("what is above the package, up to the lockfile, is an input, and holds in another checkout", async () => {
    using dir = tempDir("test-cache-monorepo", {
      here: {
        "pnpm-lock.yaml": "",
        "config.txt": "one",
        "packages/lib/index.ts": "export const lib = 1;",
        "packages/app/package.json": `{ "name": "app" }`,
        "packages/app/a.test.ts": testFile(
          "a",
          `fs.readFileSync(join(dir, "../../config.txt"));`,
          `import { lib } from "../lib/index";`,
        ),
        "packages/app/b.test.ts": testFile("b", ""),
      },
    });
    const app = (checkout: string) => join(String(dir), checkout, "packages/app");
    const env = { BUN_TEST_CACHE_DIR: join(String(dir), "cache") };
    age(join(String(dir), "here"));
    expect(outcome(await run(app("here"), ["--isolate"], env))).toEqual(stored(["a", "b"]));
    cpSync(join(String(dir), "here"), join(String(dir), "there"), { recursive: true });
    expect(outcome(await run(app("there"), ["--isolate"], env))).toEqual(hit("a.test.ts", "b.test.ts"));
    writeFileSync(join(String(dir), "there/config.txt"), "two");
    const edited = await run(app("there"), ["--isolate"], env);
    expect([edited.ran, edited.cached]).toEqual([["a"], ["b.test.ts"]]);
    expect(Object.keys(edited.misses)).toEqual(["a.test.ts"]);
  });
});

describe.concurrent("bun test --cache and variables that a test writes", () => {
  test("a variable is an input if the test reads it, also after it wrote it", async () => {
    using dir = tempDir("test-cache-env-written", {
      ...project,
      "reads.test.ts": testFile("reads", `process.env.FIXTURE_A; process.env.FIXTURE_A = "own";`),
      "throws.test.ts": testFile(
        "throws",
        `expect(() => { process.env.FIXTURE_B = Symbol("x"); }).toThrow(); process.env.FIXTURE_B;`,
      ),
      "neither.test.ts": testFile("neither", `process.env.FIXTURE_OWN = "own"; delete process.env.FIXTURE_OWN;`),
    });
    const cwd = String(dir);
    expect(outcome(await run(cwd, ["--isolate"]))).toEqual(stored(["neither", "reads", "throws"]));
    const changed = await run(cwd, ["--isolate"], { FIXTURE_A: "1", FIXTURE_B: "1", FIXTURE_OWN: "1" });
    expect([changed.ran, changed.cached, changed.misses]).toEqual([
      ["reads", "throws"],
      ["neither.test.ts"],
      { "reads.test.ts": "env FIXTURE_A changed", "throws.test.ts": "env FIXTURE_B changed" },
    ]);
  });

  test.skipIf(!isWindows)("on Windows a variable that every key has is found in any case", async () => {
    using dir = tempDir("test-cache-env-case", { ...project, "t.test.ts": testFile("t", "") });
    const cwd = String(dir);
    expect(outcome(await run(cwd))).toEqual(stored(["t"]));
    expect((await run(cwd, [], { bun_fixture_option: "1" })).ran).toEqual(["t"]);
  });
});

describe.concurrent("bun test --cache and the lists of what was read", () => {
  test("the list is stored under the key and the result beside it", async () => {
    using dir = tempDir("test-cache-inputs-record", {
      ...project,
      "data/input.txt": "one",
      "data/dir/a.txt": "",
      "t.test.ts": testFile(
        "t",
        `fs.readFileSync(join(dir, "data/input.txt"));
         fs.statSync(join(dir, "data/input.txt"));
         fs.existsSync(join(dir, "data/none.txt"));
         fs.existsSync(join(dir, "data/dir"));
         fs.statSync(join(dir, "data/dir/a.txt"));
         fs.readdirSync(join(dir, "data/dir"));
         expect(process.env.FIRST).toBe("1");
         expect(process.env.SECOND).toBeUndefined();`,
      ),
    });
    const cwd = String(dir);
    expect(outcome(await run(cwd, [], { FIRST: "1" }))).toEqual(stored(["t"]));
    const [list, ...others] = Object.values(records(cwd));
    expect(others).toEqual([]);
    const hash = (text: string) => new Bun.CryptoHasher("sha256").update(text).digest("hex");
    const mode = (path: string) => statSync(join(cwd, path)).mode.toString(8);
    expect(list.replace(/^key [0-9a-f]{64}$/m, "key <key>").replace(/dir:[0-9a-f]{64}/, "dir:<names>")).toBe(
      [
        "bun-test-cache-inputs 3",
        "key <key>",
        "file t.test.ts",
        "input stat size:0 data/dir/a.txt",
        "input stat absent data/none.txt",
        "input read dir:<names> data/dir",
        `input read file:${hash("one")} data/input.txt`,
        `input env set:${hash("1")} FIRST`,
        "input env unset SECOND",
        `input mode mode:${mode("data/dir/a.txt")} data/dir/a.txt`,
        `input mode mode:${mode("data/input.txt")} data/input.txt`,
        // The test writes `ran.log` in the project.
        "input access dir:rwx .",
        "end",
        "",
      ].join("\n"),
    );
  });

  test("a list that is damaged is a miss, and is written again", async () => {
    using dir = tempDir("test-cache-inputs-corrupt", {
      ...project,
      "data/input.txt": "one",
      "t.test.ts": testFile("t", `fs.readFileSync(join(dir, "data/input.txt"));`),
    });
    const cwd = String(dir);
    expect(outcome(await run(cwd))).toEqual(stored(["t"]));
    const [[name, list]] = Object.entries(records(cwd));
    const path = join(cwd, ".test-cache", name);
    const damaged = [
      list.slice(0, -5),
      // Format 2 did not say what a test could do with a path.
      list.replace("bun-test-cache-inputs 3", "bun-test-cache-inputs 2"),
      list.replace(/^key ./m, "key z"),
      list.replace("input read", "input wrote"),
      list.replace(/ data\/input\.txt$/m, " data/input.txt extra"),
      list.replace(/^input .*\n/m, ""),
      "",
    ];
    for (const text of damaged) {
      expect(text).not.toBe(list);
      writeFileSync(path, text);
      const after = await run(cwd);
      expect({ text, ran: after.ran, exitCode: after.exitCode }).toEqual({ text, ran: ["t"], exitCode: 0 });
      expect(readFileSync(path, "utf8")).toBe(list);
    }
  });
});

describe.skipIf(isWindows)("bun test --cache --watch and a file that a test reads", () => {
  test("an edit to it runs the test files that read it", async () => {
    using dir = tempDir("test-cache-inputs-watch", {
      ...project,
      "data/input.txt": "one",
      "reads.test.ts": testFile("reads", `fs.readFileSync(join(dir, "data/input.txt"));`),
      "plain.test.ts": testFile("plain", "expect(1).toBe(1);"),
    });
    const cwd = String(dir);
    // The first run under --watch is to find every file cached: nothing is loaded that would be watched.
    expect(outcome(await run(cwd, ["--isolate"]))).toEqual(stored(["plain", "reads"]));
    age(cwd);
    await using proc = Bun.spawn({
      cmd: [bunExe(), "test", "--cache", "--isolate", "--watch", "--no-clear-screen"],
      cwd,
      env: { ...bunEnv, BUN_DEBUG_TEST_CACHE: "1", BUN_TEST_CACHE_DIR: join(cwd, ".test-cache") },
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
    const hits = (text: string) => [...text.matchAll(/^cache hit (\S+)$/gm)].map(match => match[1]).sort();
    const misses = (text: string) => [...text.matchAll(/^cache miss (\S+) \((.*)\)$/gm)].map(match => match.slice(1));

    expect(hits(await nextRun(0))).toEqual(["plain.test.ts", "reads.test.ts"]);

    let from = buf.length;
    writeFileSync(join(cwd, "data/input.txt"), "two");
    const afterEdit = await nextRun(from);
    expect({ hits: hits(afterEdit), misses: misses(afterEdit) }).toEqual({
      hits: ["plain.test.ts"],
      misses: [["reads.test.ts", "data/input.txt changed"]],
    });

    // The file ran this time: what it read is watched because it was recorded.
    from = buf.length;
    writeFileSync(join(cwd, "data/input.txt"), "three");
    const afterSecondEdit = await nextRun(from);
    expect({ hits: hits(afterSecondEdit), misses: misses(afterSecondEdit).map(([file]) => file) }).toEqual({
      hits: ["plain.test.ts"],
      misses: ["reads.test.ts"],
    });

    proc.kill();
    reader.releaseLock();
  });
});
