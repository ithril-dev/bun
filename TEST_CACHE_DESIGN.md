# `bun test --cache`: Go-style test result cache

Status: design, nothing implemented yet. Branch `test-cache`.

## 1. Goal and model

`bun test --cache` skips a test file whose inputs have not changed since a run where that file passed, and replays the stored result instead of running it. The model is Go's (`go test` package cache, `GOCACHE`):

- **Unit = one test file.** A file is a hit or a miss as a whole. Individual tests are never cached.
- **Key = hash of every input of the file** (sources it imports, dependency versions, Bun build, flags, config, snapshots, selected env vars; later, files and env vars it read at run time).
- **Hit:** the file is not loaded. Its stored result is printed with a `(cached)` marker and its counts go into the summary as passes.
- **Store only clean passes.** A file is stored only when it loaded, had `fail == 0`, had no unhandled errors between tests, and wrote no snapshots. Failing files always run again, the same as in Go.
- **Opt-in for now:** `--cache` / `[test] cache = true`. `--no-cache` turns it off. `BUN_TEST_CACHE_DIR` moves the cache.

skip and todo: a file with `test.skip` / `test.todo` tests is still cached when nothing failed. Those tests are fixed by the file's source, which is part of the key, so a replay shows the same skip/todo counts. Go does the same with `t.Skip`. `--todo` changes which tests run, so it is part of the key.

## 2. What exists today (code map)

### 2.1 `--changed`: the module-graph scanner we reuse

- `src/runtime/cli/test/ChangedFilesFilter.rs`
  - `filter(ctx, vm, test_files, changed_since)` builds a separate `Transpiler` (`packages = External`, `ignore_module_resolution_errors = true`, `tree_shaking = false`). It then calls `BundleV2::scan_module_graph_from_cli(scan_transpiler, arena, event_loop, &entry_points)` (`src/bundler/bundle_v2.rs`), which parses every test file and its transitive local imports without linking.
  - It reads `bundle.graph.input_files.items_source()` (each `Source` has `path` and `contents`) and `bundle.graph.ast.items_import_records()`. From these it builds `path_to_index` and the reverse edges `importers`, then does a backward BFS from the changed files.
  - It returns `Result { test_files, changed_count, total_tests, module_graph_files }`. `module_graph_files` seeds the `--watch` watcher.
  - `get_changed_files` / `run_git` / `consume_watch_trigger` / `init_watch_trigger` handle git and watch. The cache does not need them.
  - Cleanup: `bundle.deinit_without_freeing_arena()` + `bundle.transpiler.deinit()`.
- Called from `TestCommand::exec` in `src/runtime/cli/test_command.rs` (around the `if let Some(changed_since) = &ctx.test_options.changed` block). This is after `Scanner` discovery and before `--shard`.
- Tests: `test/cli/test/test-changed.test.ts`. It uses `tempDir` fixtures, `Bun.spawn([bunExe(), "test", "--changed"])`, `ranFiles(stderr, names)` (checks for `name + ":"` file headers), `describe.concurrent`, and a `--watch` case.

### 2.2 CLI flags and bunfig

- Flag table: `TEST_ONLY_PARAMS` in `src/runtime/cli/Arguments.rs`. There is a `--no-isolate` precedent for a negated flag.
- Parsing: `parse_test_command_options(args, ctx)` in the same file. It is called from `parse()` (line ~1326) **before** bunfig is loaded by `load_config_with_cmd_args` (line ~1351). So bunfig runs second and must not override a value the CLI set. `[test] environment` already handles this with a check in `src/bunfig/bunfig.rs`.
- Options struct: `TestOptions` in `src/options_types/context.rs` (`changed: Option<Box<[u8]>>`, `shard`, `parallel`, `update_snapshots`, `repeat_count`, `retry`, `run_todo`, `only`, `bail`, `coverage`, `test_filter_pattern`/`test_filter_regex`, `randomize`/`seed`, `isolate`, `config_file`, `reporters`, `reporter_outfile`, …).
- bunfig `[test]`: `src/bunfig/bunfig.rs` (`if cmd == CommandTag::TestCommand { if let Some(test) = json.get(b"test") { … } }`), with keys such as `root`, `preload`, `coverage`, `rerunEach`, `retry`, `randomize`, `seed`, `pathIgnorePatterns`. `--config` is recorded in `ctx.test_options.config_file` in `src/bunfig/arguments.rs`.

### 2.3 Running files and aggregating results

- `TestCommand::exec` (`test_command.rs`) runs these steps in order: header → VM init → `Scanner` discovery → `--changed` filter → `--shard` (`Timings::select_shard`, `select_shard_by_reach` under `--aot`) → watcher setup → AOT/`--check` → `--randomize` shuffle → `ParallelRunner::run_as_coordinator` **or** `TestCommand::run_all_tests` → snapshot writes (`write_inline_snapshots`, `write_snapshot_file`) → the "N tests failed:" repeat buffers → summary printing (`pass`/`skip`/`todo`/`fail`, snapshots, `Ran N tests across M files`) → `write_junit_report_if_needed` / `write_timings_if_needed` → exit code.
- `TestCommand::run_all_tests` calls `TestCommand::run(reporter, vm, file, FirstLast)` for each file. It handles `--isolate` global swaps between files and records `Timings::record_since`.
- `TestCommand::run` is the per-file runner. It loops `--rerun-each` (`reporter.repeat_count`), prints the header through `reporter.jest.current_file.set(...)` (`CurrentFile::set`/`print` in `src/runtime/test_runner/jest.rs`), increments `summary().files`, handles `failed_to_load` (counts one fail), calls `--bail` (`bail_out`), and calls `junit.end_file`.
- Counters: `Summary { pass, expectations, skip, todo, fail, files, skipped_because_label, shuffled }` in `src/runtime/test_runner/jest.rs`. It is reached through `CommandLineReporter::summary()`. Unhandled errors live in `reporter.jest.unhandled_errors_between_tests`.
- **Per-file deltas already exist.** The `--parallel` worker snapshots `Summary` before each file and emits `after - before` in `WorkerCommands::emit_file_done` (`src/runtime/cli/test/parallel/runner.rs`). The serial cache store can do the same around `TestCommand::run`.
- Per-test records: `CommandLineReporter::handle_test_completed` / `test_case_report` build a `TestCaseReport` (`test_command.rs`). `runner::encode_test_case` / `decode_test_case` (`parallel/runner.rs`) serialize it, and `aggregate::replay_test_records` (`parallel/aggregate.rs`) feeds decoded records to `JunitReporter::record_test_case`. **A cache entry can store the same encoded records**, which lets JUnit replay cached files.
- Reporters: `JunitReporter` (`test_command.rs`; `begin_test_suite`, `record_test_case`, `end_file`, `write_to_file`), `ReportersConfig { dots, only_failures, junit }`, and `CurrentFile` header deferral for dots/only-failures.

### 2.4 `--parallel`, `--shard`, `--watch`, `--coverage`, snapshots, preloads

- `--parallel`: `run_as_coordinator` (`parallel/runner.rs`) sorts the files, splits them into `FileRange`s (by `Timings::partition` when `--timings` is given), and drives `Coordinator` (`parallel/Coordinator.rs`; frames `Run`, `FileStart`, `TestDone`, `FileDone`, `RepeatBufs`, `CoverageFile` in `parallel/Frame.rs`). `build_worker_argv(ctx)` lists exactly the flags that change execution. **The cache key should reuse that list** (see §4.3). Workers (`run_as_worker`, `WorkerLoop::begin`) call the same `TestCommand::run`.
- `--shard=M/N`: in `exec`, after `--changed`. It filters `test_files` with `Timings::select_shard` or round-robin.
- `--watch`: `WatchReloader::enable_hot_module_reloading` restarts the process. Under `--changed`, `exec` seeds the watcher with `module_graph_files` after the run (`add_file_by_path_slow`), because files that were filtered out are never loaded. Cached files have the same problem and the same fix.
- `--coverage`: `vm.transpiler.options.code_coverage`, `generate_code_coverage`, and in parallel `aggregate::write_coverage_report`.
- Snapshots: `src/runtime/test_runner/snapshot.rs` `Snapshots` (`update_snapshots`, `total/added/passed/failed`). The file lives at `<dir>/__snapshots__/<file>.snap` (`SNAPSHOTS_DIR_NAME`, path built near line 226). `write_inline_snapshots` rewrites the **test source** itself. `remove_obsolete`. Creating a snapshot is refused in CI (`ci_info::is_ci()`), so the `CI` env var matters.
- Preloads: `ctx.preloads` (`--preload`, `[test] preload`). `vm.preload`. `find_files_of_preloads(vm, preloads)` (`test_command.rs`) resolves them to absolute paths.

### 2.5 Cache directories and hashing

- Transpiler cache: `RuntimeTranspilerCache::really_get_cache_dir` (`src/jsc/RuntimeTranspilerCache.rs`). It uses `BUN_RUNTIME_TRANSPILER_CACHE_PATH` (`""`/`"0"` disables), else `$XDG_CACHE_HOME/bun/@t@`, else `~/Library/Caches/bun/@t@` on macOS, else `~/.bun/install/cache/@t@`. Atomic writes: `RuntimeTranspilerCache::save` uses `FileSystem::tmpname` + `sys::Tmpfile::create` + `Tmpfile::finish` (rename) (`src/sys/tmp.rs`).
- Install cache: `fetch_cache_directory_path` (`src/install/PackageManager/PackageManagerDirectories.rs`), `$BUN_INSTALL_CACHE_DIR` …
- Env var registry: `src/bun_core/env_var.rs` (`new!(pub BUN_RUNTIME_TRANSPILER_CACHE_PATH: string, …)`). New vars are declared here.
- Hashes: `bun_hash::XxHash64` / `XxHash64Streaming` (`src/hash/xxhash.rs`, highway-backed), wyhash (`bun_core` / `src/hash/lib.rs`), and `bun_sha_hmac::sha::SHA256` (`src/sha_hmac/sha.rs`, BoringSSL, `init`/`update`/`final`, one-shot `hash`).
- Build identity: `Global::package_json_version_with_revision` / `env::GIT_SHA` (`src/bun_core/Global.rs`).

## 3. User-facing surface

| Surface | Meaning |
| --- | --- |
| `bun test --cache` | Turn caching on for this run. |
| `bun test --no-cache` | Turn it off, even if bunfig turns it on. Wins over everything. |
| `[test] cache = true` | Turn it on from bunfig. Applies only if neither flag was given. |
| `BUN_TEST_CACHE_DIR=<dir>` | Cache root. `""` or `0` turns caching off, the same convention as `BUN_RUNTIME_TRANSPILER_CACHE_PATH`. |
| `[test] cacheEnv = ["DATABASE_URL", …]` (phase 3) | Extra env vars that join the key. |
| `BUN_DEBUG_TEST_CACHE=1` / `--cache-explain` (phase 1, debug) | Print each file's key and the inputs hashed into it. |

`TestOptions` gets `cache: Option<bool>` (CLI sets `Some`, bunfig fills only `None`) plus `cache_env: Vec<Box<[u8]>>`.

Output, default reporter:

```
a.test.ts: (cached)
(pass) a > works [cached]
…
 12 pass
  0 fail
Ran 12 tests across 3 files (2 cached). [40.00ms]
```

Phase 2 prints only the header line `a.test.ts: (cached) 5 pass` and adds `(N cached)` to the "Ran …" line. Phase 4 replays the per-test lines from the stored records. `--dots` prints one dot per cached pass. `--only-failures` prints nothing for cached files. Console output from the original run is **not** replayed (Go replays it; Bun's per-test console output interleaves with stderr status lines and is not captured per file today). This is an open decision (§8).

## 4. Key derivation

### 4.1 Structure

Each input is hashed with SHA-256 (`bun_sha_hmac::sha::SHA256`; collision resistance matters because a false hit hides a failure; xxhash64 is fine for in-memory memoization only):

```
global_key = H("bun-test-cache v1"
               , bun version + GIT_SHA (+ self-exe size/mtime when GIT_SHA is empty or debug build)
               , os, arch
               , execution flags (§4.3)
               , hash(bunfig files), hash(lockfile), hash(tsconfig/package.json set)  [phase 3]
               , hash(preload closure)                                              [phase 3]
               , hash(env allowlist values), hash(loaded .env files)                [phase 3])

file_key   = H(global_key
               , absolute path of the test file, top_level_dir
               , sorted [(relpath, H(contents))] of the file's static import closure
               , H(snapshot file or "absent")                                       [phase 3])
```

The closure is computed on the graph from `scan_module_graph_from_cli`, forward along `import_records[i].source_index`. Content hashes come from `Source.contents`, which the scan already has in memory, so no second read is needed. Each source is hashed once and the per-file closure is memoized. A simple per-entry DFS is fine to start with. If profiling shows it matters, condense SCCs later.

**An uncacheable file** gets `file_key = None`: it always runs and is never stored. A file is uncacheable when (phase 3):
- a local import was unresolved (`ImportRecord.flags` `WAS_UNRESOLVED` on a relative/absolute specifier);
- a dynamic `import()` / `require()` has a non-literal argument. This needs a parser flag, because `E::Import` with a non-constant `expr` creates no import record (see risk R2);
- it is not in the graph at all (the entry failed to parse);
- an imported asset is not hashable.

### 4.2 Shared scan with `--changed`

Phase 1 pulls the scanner setup out of `ChangedFilesFilter::filter` into a reusable `ModuleGraphScan` (new file `src/runtime/cli/test/ModuleGraphScan.rs`). It holds the transpiler setup, `scan_module_graph_from_cli`, the `path_to_index` / forward and reverse edges, `module_graph_files`, and cleanup. `--changed` and `--cache` then share **one** scan per run when both are given. The preload files are added as extra entry points so their closure is known.

### 4.3 Execution flags

Split `build_worker_argv` (`parallel/runner.rs`) into:
- `execution_flags(ctx) -> Vec<Box<[u8]>>`: flags that change what a file does: `--isolate*`, timeout, `--todo`, `--only`, `--concurrent`, `--randomize`/`--seed`, `--rerun-each`, `--retry`, `--max-concurrency`, `-t`, `--preload`, `--define`, `--loader`, `--tsconfig-override`, `--conditions`, `--drop`, `--main-fields`, `--extension-order`, `--feature`, `--preserve-symlinks`, `--smol`, `--no-addons`, `--no-ffi-cc`, `--disallow-code-generation-from-strings`, `--no-macros`, jsx options, `--environment`, `--globals`, `--react-compiler`, the experimental fetch flags.
- the worker-only and presentation flags (`--test-worker`, `--dots`, `--only-failures`, `--reporter=junit`, profilers, `--coverage`), which stay in `build_worker_argv`.

The key hashes `execution_flags(ctx)`. Workers keep getting the same flags. With this split, a new flag added later for workers is also part of the key, so the two lists cannot drift apart.

## 5. Storage

### 5.1 Location

1. `BUN_TEST_CACHE_DIR` if set (`""`/`0` = off).
2. Otherwise the transpiler cache's root logic with `@test@` in place of `@t@`: `$XDG_CACHE_HOME/bun/@test@`, `~/Library/Caches/bun/@test@`, or `~/.bun/install/cache/@test@`. Reuse `really_get_cache_dir` by passing a suffix. Under the install cache, `bun pm cache rm` also clears test results.

The cache is user-global and shared by worktrees, like `GOCACHE`. The absolute test path is in the key, so two checkouts never share an entry.

### 5.2 Layout and format

```
<root>/v1/
  README                     # "bun test result cache; safe to delete"
  trim.txt                   # unix seconds of last trim
  <hh>/<file_key_hex>        # one entry per (file, key); hh = first 2 hex chars
  tmp/                       # (or in-dir temp names) for atomic writes
```

An entry is a small binary or JSON record (JSON for phases 1–3 so it is easy to debug; it can switch to the `Frame` codec later):

```jsonc
{
  "v": 1,
  "file": "src/a.test.ts",            // relative, for --cache-explain / debugging
  "key": "<hex>",
  "created": 1731170000,
  "counts": { "pass": 5, "skip": 1, "todo": 0, "expectations": 9, "skipped_because_label": 0 },
  "elapsed_ns": 123456,
  "tests": ["<base64 encode_test_case payload>", …],   // phase 4, JUnit + per-test replay
  "runtime_inputs": { … }                               // phase 5
}
```

### 5.3 Concurrency and atomicity

- Writes: write a temp file in the same directory, then rename it into place (`sys::Tmpfile::create` + `finish`, as in `RuntimeTranspilerCache::save`). Readers see either a complete old entry or a complete new one. Two writers race harmlessly, because identical keys mean equivalent content. The last rename wins.
- Reads: if parsing fails, or `v`/`key` do not match, the entry counts as a miss. A corrupt entry never fails the run.
- `--parallel`: **only the coordinator touches the cache.** It looks up entries before it dispatches and stores them on `FileDone`, whose payload already carries the per-file `Summary` deltas plus `unhandled`. Workers never see cache flags. Several concurrent `bun test` processes are safe because of the atomic writes.
- If the cache directory cannot be created or written, print one warning and continue without the cache.

### 5.4 Eviction (Go's policy)

- On a hit, update the entry's mtime with `utimens`, at most once per hour per entry, so most hits do not write to disk.
- After a run, if `trim.txt` is older than 24 hours, remove entries whose mtime is older than 5 days, then rewrite `trim.txt`. This is a best-effort `readdir` over the 256 subdirectories and is not on the critical path.
- Change the format version by bumping `v1/` → `v2/`. The old directory is ignored and can be deleted by the trim.

## 6. Interactions

| Feature | Behaviour |
| --- | --- |
| `--changed` | Runs first and narrows the file set. The cache then applies to what is left. They share one scan (§4.2). |
| `--shard` | The shard is selected first and the cache applies within it. Keys do not depend on the shard, so entries are reused when the shard layout changes. |
| `--parallel` | The coordinator looks up entries before `run_as_coordinator` splits the files. Only misses are dispatched; `k = min(parallel, misses)`, and if nothing misses no worker is spawned. Stores happen on `FileDone` (§5.3). |
| `--watch` | Each restart is a normal cached run. Files not loaded because of a hit are added to the watcher from the scan's `module_graph_files`, the same way `--changed` does it. |
| `--coverage` | **Bypass** both lookup and store; a cached file has no coverage data. Print one dim note. Storing coverage reports is future work (Go does store them). |
| `-u` / `--update-snapshots` | **Bypass** both lookup and store. Snapshot files change during the run, so the key computed earlier is stale. |
| `-t` / `--test-name-pattern` | Part of the key (via `execution_flags`). A file whose tests were all filtered out by the label (`skipped_because_label > 0 && pass+fail+skip+todo == 0`) is not stored, so "no tests matched" is never replayed. |
| `--rerun-each N` | Part of the key. Open: bypass when N > 1, since that flag is used to catch flakiness, much like Go's `-count=1` idiom (§8). |
| `--retry N` | Part of the key. Do not store a file in which some test passed only after a retry (flaky). Needs a per-file "retried" counter. |
| `--bail` | Cached files cannot fail, so there is no interaction. Files bailed out before they ran are not stored. |
| `--only` | Part of the key. |
| `--todo` | Part of the key. |
| `--randomize` / `--seed` | Both are part of the key. Without `--seed` every run draws a new seed, so it misses. This is correct: a pass under one ordering does not prove a pass under another. |
| `--isolate` | Part of the key. Without isolation, files share a global, so a file's result can depend on files that ran before it. This is accepted and documented (R5). |
| JUnit (`--reporter=junit`) | Phase 4: replay stored `TestCaseReport` records through `JunitReporter::record_test_case` (as `aggregate::replay_test_records` does) and add `<property name="bun.cached" value="true"/>` to the suite. Before phase 4, a run with junit **bypasses** the cache so the report is never incomplete. |
| `--dots`, `--only-failures` | Dots: one `.` per cached pass. Only-failures: nothing. |
| `--timings` / `--update-timings` | Cached files record no timing. `--update-timings` keeps their previous measured values instead of writing ~0. |
| `--aot` / run_compiled | **Bypass** in all phases for now; it is a different pipeline (`run_compiled::is_requested`). |
| `--inspect*`, profilers | **Bypass**; the user wants the code to run. |
| Exit code | A cached file counts as passed. A run where every file is cached exits 0. |
| `test.only` in a file, CI | Part of the source (key) and of `CI` in the env allowlist. |

## 7. Phase plan (easiest → hardest)

Each phase compiles, passes `bun bd test test/cli/test/test-cache.test.ts` and `test-changed.test.ts`, and is committed on its own. New tests go in `test/cli/test/test-cache.test.ts` (a new feature, so a new file is justified). They use `tempDir` fixtures, `Bun.spawn([bunExe(), "test", "--cache", …], { env: { ...bunEnv, BUN_TEST_CACHE_DIR: <tempdir> } })`, `describe.concurrent`, and stderr assertions modelled on `ranFiles` in `test-changed.test.ts`. A **side-effect file** shows whether a test file actually ran: the test appends to `ran.log`, which beats parsing output.

### Phase 1: flags, plumbing, cache dir, key computation (no skipping yet)

- `--cache` / `--no-cache` in `TEST_ONLY_PARAMS` and `parse_test_command_options`. `[test] cache` in `bunfig.rs` (fills only `None`). `TestOptions.cache: Option<bool>`. `BUN_TEST_CACHE_DIR` in `env_var.rs`.
- New module `src/runtime/cli/test/TestCache.rs`: `cache_dir()`, `global_key(ctx)`, `file_keys(scan, test_files) -> Vec<Option<[u8; 32]>>`.
- Extract `ModuleGraphScan` from `ChangedFilesFilter.rs` (no behaviour change for `--changed`).
- Split `execution_flags` out of `build_worker_argv`.
- Debug output: with `BUN_DEBUG_TEST_CACHE=1` (or a hidden `--cache-explain`), print `cache key <file> <hex>` and the inputs used.
- Tests: the flags parse, and `--no-cache` wins over bunfig. The key is stable across two runs. It changes when the test file, a transitive import, or a flag such as `-t` changes. It does not change when an unrelated file changes. `BUN_TEST_CACHE_DIR` is honoured and created.

### Phase 2: store and replay clean passes

- Serial path: in `run_all_tests` (or right around `TestCommand::run`), skip files whose entry exists, print the `(cached)` header, and add the stored counts to `Summary` (`pass`, `skip`, `todo`, `expectations`, `files`). Snapshot `Summary` + `unhandled_errors_between_tests` before and after each miss and store an entry when `fail == 0 && unhandled delta == 0 && !failed_to_load && snapshots.added delta == 0` and the label filter did not drop every test.
- Add `(N cached)` to the "Ran N tests across M files" line.
- Bypasses: `--coverage`, `-u`, junit, `--aot`, inspector.
- Atomic writes, a cache dir that cannot be written leads to a warning and the cache is off.
- Tests: the second run does not execute (`ran.log` unchanged, `(cached)` printed, same pass counts, exit 0). Editing a dependency runs again. A failing file is never cached and runs again every time. A file that fails, then is fixed, runs, is stored, then hits. skip/todo counts are replayed. `--no-cache` always runs. `--coverage` and `-u` bypass. A corrupt entry file is treated as a miss.

### Phase 3: invalidation hardening

- Global inputs: lockfile (`bun.lock`, `bun.lockb`, `package-lock.json`, `yarn.lock`, `pnpm-lock.yaml`, found by walking up to the workspace root), bunfig files (`./bunfig.toml` or `--config`, plus the global `$XDG_CONFIG_HOME/.bunfig.toml` / `~/.bunfig.toml`), every `tsconfig.json`/`jsconfig.json` (plus its `extends` chain) and nearest `package.json` for each source in the graph (the resolver's dir info has them), the closure of preload files, loaded `.env*` files, and the env allowlist: `NODE_ENV`, `TZ`, `CI` (+ `ci_info` vars), `BUN_*` other than `BUN_TEST_CACHE_DIR` and the worker ids, `NODE_OPTIONS`, `LANG`/`LC_ALL`, and `[test] cacheEnv`.
- Per-file: the `.snap` file contents, or "absent".
- Uncacheable detection (§4.1): `WAS_UNRESOLVED` local records, and a new parser flag for non-literal `import()` / `require()`.
- Workspace and linked packages: bare imports that resolve (after realpath) outside any `node_modules` are scanned as local sources (R1).
- Tests: one each for lockfile, bunfig, tsconfig `paths`, preload change, `.snap` change, `.env` change, allowlisted env var change, a non-allowlisted env var (no miss), `import(variable)` (never cached), a workspace package source change, and a `-t` change.

### Phase 4: `--parallel`, `--shard`, `--watch`, reporters

- Coordinator-side lookup and store (§5.3, §6). Spawn no workers when everything hits.
- `--shard` and `--changed` composition tests.
- `--watch`: seed the watcher with the scan's files, then edit a dependency and check the affected file runs and the rest hit.
- Store encoded `TestCaseReport`s. Replay per-test lines in the default reporter and in JUnit (lift the junit bypass). Dots and only-failures. `--update-timings` keeps old values.
- `--retry`: do not store files that needed retries.
- Tests: `--parallel=2` second run has no worker output and correct totals. JUnit output for a cached file matches the uncached one (except timings and the `bun.cached` property). Shard plus cache. A `--watch` restart.

### Phase 5: runtime input tracking (Go `testlog`)

- While a file runs (cache on, miss), record:
  - files opened or read and their stat results: `node:fs` (`NodeFS::open`, `read_file`, `stat`, `exists`, `readdir` in `src/runtime/node/node_fs.rs`), `Bun.file` reads (`Blob::do_read_file*` in `src/runtime/webcore/Blob.rs`), and modules loaded at runtime that are not in the static closure (`transpile_source_code_inner` in `src/runtime/jsc_hooks.rs`, async path `src/jsc/RuntimeTranspilerStore.rs`);
  - env vars read: `process.env` / `Bun.env` (`src/jsc/bindings/JSEnvironmentVariableMap.cpp` `createEnvironmentVariablesMap`, which today copies values into plain properties, so lookups would need an exotic object or per-key accessors while tracking is on);
  - files outside the project or under `/dev`, `/proc`, and the temp dir: ignored, or the file is marked uncacheable (as Go does with paths it cannot hash).
- Two-level key, as in Go: the entry stored at `file_key` holds the list of runtime inputs plus `H(file_key, current values of those inputs)`. On lookup, re-stat or re-hash each listed input, recompute, and compare. If they differ, it is a miss.
- Spawning subprocesses, network use, and `Bun.plugin` calls from preloads: documented as not tracked (Go doesn't track network either). Optionally mark a file that called `Bun.spawn` uncacheable.
- Tests: a fixture read with `fs.readFileSync` is edited and the file misses. A `process.env.FOO` read: changing `FOO` misses, changing an unrelated var hits. A computed `import()` of a local file (now cacheable): editing that file misses.

## 8. Open decisions for the orchestrator

1. **Output on a hit:** compact header only (phase 2), or per-test lines (phase 4)? And should console output be stored and replayed, as Go does?
2. **`--rerun-each N>1`:** bypass the cache, or include N in the key?
3. **Absolute path in the key:** safe (proposed), but it stops sharing between identical checkouts. Alternatively use relative paths plus `top_level_dir`.
4. **Default cache root:** under the install cache (`@test@`, cleared by `bun pm cache rm`), or a separate `~/.cache/bun/test`? Do we want a `bun test --clear-cache` command (Go: `go clean -testcache`)?
5. **Non-isolated runs (R5):** cache anyway, or allow caching only with `--isolate`/`--parallel`? Proposed: allow, and document it.
6. **Debug builds:** add the self-executable size and mtime to the key when `GIT_SHA` is empty or the build is debug. Proposed: yes, otherwise a rebuilt `bun-debug` keeps replaying stale results.

## 9. Risks

- **R1, workspace / `bun link` packages.** The scan uses `packages = External`, so a workspace package that is symlinked into `node_modules` is never hashed (`--changed` has the same blind spot). The lockfile hash does not see source edits there. Phase 3 resolves bare imports and treats realpaths outside `node_modules` as local.
- **R2, non-literal dynamic imports** create no `ImportRecord`, so they are invisible to the scan. Phase 3 needs a parser flag. Phase 5's runtime module tracking catches what remains.
- **R3, the scan costs time on every run.** It parses every test file and its graph, which is the `--changed` cost. It is acceptable because a hit saves far more. Measure on a large repo in phase 2.
- **R4, false hits are worse than misses.** Every doubtful case (unreadable input, parse failure, unknown flag) must make the file uncacheable, never cached.
- **R5, cross-file leakage without `--isolate`.** A cached file is not re-run, so state it used to leak into later files disappears. Results can differ from an uncached run.
- **R6, mutations at run time:** tests that write into the source tree (inline snapshots, generated fixtures) change their own key after the run. Do not store when `write_inline_snapshots` touched the file. Phase 5 handles the general case.
- **R7, `--aot` / compiled runs** are excluded for now. Supporting them needs the compiled program's identity in the key.
