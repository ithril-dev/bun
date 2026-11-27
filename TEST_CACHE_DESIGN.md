# `bun test --cache`: Go-style test result cache

Status: phases 1 and 2 implemented (flags, cache dir, shared scan, key computation; clean passes are stored and replayed in serial runs). Phases 3 to 5 are not: until phase 3 the key lacks the lockfile, bunfig, tsconfig, preload contents, env and `.snap` files (§7). Branch `test-cache`.

Code references were last checked against the tree at the merge with upstream main `6d8b00cba6` (Rust nightly 2026-11-14, `bun_test_schedule`, the rewritten `--parallel` coordinator).

## 1. Goal and model

`bun test --cache` skips a test file whose inputs have not changed since a run where that file passed, and replays the stored result instead of running it. The model is Go's (`go test` package cache, `GOCACHE`):

- **Unit = one test file.** A file is a hit or a miss as a whole. Individual tests are never cached.
- **Key = hash of every input of the file** (its path relative to the project root, sources it imports, dependency versions, Bun build, flags, config, snapshots, selected env vars; later, files and env vars it read at run time).
- **Hit:** the file is not loaded. One compact line is printed for it, `path/file.test.ts (cached) 12 pass`, and its counts go into the summary. The console output of its tests is not replayed.
- **Store only clean passes.** A file is stored only when it loaded, had `fail == 0`, had no unhandled errors between tests, ran at least one test, and read nothing the key lacks: no snapshot file, no inline snapshot waiting to be written, no drawn seed (`describe.shuffle` without `--seed`). Failing files always run again, the same as in Go.
- **Opt-in for now:** `--cache` / `[test] cache = true`. `--no-cache` turns it off. `BUN_TEST_CACHE_DIR` moves the cache.

skip and todo: a file with `test.skip` / `test.todo` tests is still cached when nothing failed. Those tests are fixed by the file's source, which is part of the key, so a replay shows the same skip/todo counts. Go does the same with `t.Skip`. `--todo` changes which tests run, so it is part of the key.

## 2. What exists today (code map)

### 2.1 `--changed`: the module-graph scanner we reuse

- `src/runtime/cli/test/ModuleGraphScan.rs` (phase 1, extracted from `ChangedFilesFilter.rs`)
  - `ModuleGraphScan::run(ctx, vm, entry_points, Contents)` builds a separate `Transpiler` (`packages = External`, `ignore_module_resolution_errors = true`, `tree_shaking = false`) and calls `BundleV2::scan_module_graph_from_cli(scan_transpiler, arena, event_loop, &entry_points)` (`src/bundler/bundle_v2.rs`), which parses every entry point and its transitive local imports without linking.
  - From `bundle.graph.input_files.items_source()` (each `Source` has `path` and `contents`) and `bundle.graph.ast.items_import_records()` it copies out an owned graph: `files` (absolute path per source index, `None` for virtual slots), `path_to_index`, forward edges `imports`, and, with `Contents::Hash`, a SHA-256 of each file's contents. The bundle is dropped before `run` returns.
  - `importers()` builds the reverse edges, `module_graph_files()` lists the local files.
- `src/runtime/cli/test/ChangedFilesFilter.rs`
  - `filter(ctx, vm, test_files, changed_since, contents)` asks git (or the `--watch` trigger file) for the changed set, runs the scan, and does a backward BFS from the changed files.
  - It returns `Result { test_files, changed_count, total_tests, scan: Option<ModuleGraphScan> }`. The scan seeds the `--watch` watcher and is reused for the cache keys.
  - `get_changed_files` / `run_git` / `consume_watch_trigger` / `init_watch_trigger` handle git and watch. The cache does not need them.
- Called from `TestCommand::exec` in `src/runtime/cli/test_command.rs` (the `if let Some(changed_since) = &ctx.test_options.changed` block). This is after `Scanner` discovery and before `--shard`.
- Tests: `test/cli/test/test-changed.test.ts`. It uses `tempDir` fixtures, `Bun.spawn([bunExe(), "test", "--changed"])`, `ranFiles(stderr, names)` (checks for `name + ":"` file headers), `describe.concurrent`, and a `--watch` case.

### 2.2 CLI flags and bunfig

- Flag table: `TEST_ONLY_PARAMS` in `src/runtime/cli/Arguments.rs`. There is a `--no-isolate` precedent for a negated flag.
- Parsing: `parse_test_command_options(args, ctx)` in the same file. It is called from `parse()` **before** bunfig is loaded by `load_config_with_cmd_args` (`src/bunfig/arguments.rs`). So bunfig runs second and must not override a value the CLI set. `[test] environment` already handles this with a check in `src/bunfig/bunfig.rs`.
- Options struct: `TestOptions` in `src/options_types/context.rs` (`changed: Option<Box<[u8]>>`, `shard`, `parallel`, `update_snapshots`, `repeat_count`, `retry`, `run_todo`, `only`, `bail`, `coverage`, `test_filter_pattern`/`test_filter_regex`, `randomize`/`seed`, `isolate`, `config_file`, `reporters`, `reporter_outfile`, …).
- bunfig `[test]`: `src/bunfig/bunfig.rs` (`if cmd == CommandTag::TestCommand { if let Some(test) = json.get(b"test") { … } }`), with keys such as `root`, `preload`, `coverage`, `rerunEach`, `retry`, `randomize`, `seed`, `pathIgnorePatterns`. `--config` is recorded in `ctx.test_options.config_file` in `src/bunfig/arguments.rs`.

### 2.3 Running files and aggregating results

- `TestCommand::exec` (`test_command.rs`) runs these steps in order: header → VM init → `Scanner` discovery → `--changed` filter → `--shard` (`Timings::select_shard`, `select_shard_by_reach` under `--aot`) → watcher setup → AOT/`--check` → `--randomize` shuffle → `ParallelRunner::run_as_coordinator` (`parallel/runner.rs`) **or** `TestCommand::run_all_tests` → snapshot writes (`write_inline_snapshots`, `write_snapshot_file`) → the "N tests failed:" repeat buffers → summary printing (`pass`/`skip`/`todo`/`fail`, snapshots, `Ran N tests across M files`) → `write_junit_report_if_needed` / `write_timings_if_needed` → exit code.
- `TestCommand::run_all_tests` calls `TestCommand::run(reporter, vm, file, FirstLast)` for each file. It handles `--isolate` global swaps between files and records `Timings::record_since`.
- `TestCommand::run` is the per-file runner. It loops `--rerun-each` (`reporter.repeat_count`), prints the header through `reporter.jest.current_file.set(...)` (`CurrentFile::set`/`print` in `src/runtime/test_runner/jest.rs`), increments `summary().files`, handles `failed_to_load` (counts one fail), calls `--bail` (`bail_out`), and calls `junit.end_file`.
- Counters: `Summary { pass, expectations, skip, todo, fail, files, skipped_because_label, shuffled }` in `src/runtime/test_runner/jest.rs`. It is reached through `CommandLineReporter::summary()`. Unhandled errors live in `reporter.jest.unhandled_errors_between_tests`.
- **Per-file deltas already exist.** The `--parallel` worker snapshots `Summary` before each file and emits `after - before` (through `frame::counters`) in the `frame::Kind::FileDone` frame (`src/runtime/cli/test/parallel/runner.rs`); the coordinator adds them up in `Coordinator::on_file_done`. The serial cache store can do the same around `TestCommand::run`.
- Per-test records: `CommandLineReporter::handle_test_completed` / `test_case_report` build a `TestCaseReport` (`test_command.rs`). `runner::encode_test_case` / `decode_test_case` (`parallel/runner.rs`) serialize it, and `aggregate::replay_test_records` (`parallel/aggregate.rs`) feeds decoded records to `JunitReporter::record_test_case`. **A cache entry can store the same encoded records**, which lets JUnit replay cached files.
- Reporters: `JunitReporter` (`test_command.rs`; `begin_test_suite`, `record_test_case`, `end_file`, `write_to_file`), `ReportersConfig { dots, only_failures, junit }`, and `CurrentFile` header deferral for dots/only-failures.

### 2.4 `--parallel`, `--shard`, `--watch`, `--coverage`, snapshots, preloads

- `--parallel`: `run_as_coordinator` (`parallel/runner.rs`) builds a `bun_test_schedule::Schedule` in `make_schedule` (crate `src/test_schedule/`: files sorted by path, one queue per worker slot, split by `Timings::partition` when `--timings` is given, `Steal::BackHalf` / `Steal::Slowest` for slots that run dry) and hands it to `Coordinator` (`parallel/Coordinator.rs`). `Coordinator::drive` spawns workers lazily (`maybe_scale_up`), `assign_work` takes the next file from the schedule, `on_frame` / `on_file_done` handle the frames (`Ready`, `FileStart`, `TestDone`, `FileDone`, `RepeatBufs`, `Run`, … in `parallel/Frame.rs`). The schedule addresses files by index into its own sorted list (`schedule.path(idx)`). `build_worker_argv(ctx)` forwards the flags a worker needs; the ones that change execution come from `execution_flags(ctx)`, which the cache key hashes too (§4.3). Workers (`run_as_worker` → `run_files`) call the same `TestCommand::run`.
- `--shard=M/N`: in `exec`, after `--changed`. It filters `test_files` with `Timings::select_shard` or round-robin.
- `--watch`: `WatchReloader::enable_hot_module_reloading` restarts the process. Under `--changed`, `exec` seeds the watcher with `module_graph_files` after the run (`add_file_by_path_slow`), because files that were filtered out are never loaded. Cached files have the same problem and the same fix.
- `--coverage`: `vm.transpiler.options.code_coverage`, `generate_code_coverage`, and in parallel `aggregate::write_coverage_report`.
- Snapshots: `src/runtime/test_runner/snapshot.rs` `Snapshots` (`update_snapshots`, `total/added/passed/failed`). The file lives at `<dir>/__snapshots__/<file>.snap` (`SNAPSHOTS_DIR_NAME`). `write_inline_snapshots` rewrites the **test source** itself. `remove_obsolete`. Creating a snapshot is refused in CI (`ci_info::is_ci()`), so the `CI` env var matters.
- Preloads: `ctx.preloads` (`--preload`, `[test] preload`). `vm.preload`. `find_files_of_preloads(vm, preloads)` (`test_command.rs`) resolves them to absolute paths.

### 2.5 Cache directories and hashing

- Transpiler cache: `RuntimeTranspilerCache::find_cache_dir` (`src/jsc/RuntimeTranspilerCache.rs`), built on `global_cache_subdir(name)` since phase 1. It uses `BUN_RUNTIME_TRANSPILER_CACHE_PATH` (`""`/`"0"` disables), else `$XDG_CACHE_HOME/bun/@t@`, else `~/Library/Caches/bun/@t@` on macOS, else `~/.bun/install/cache/@t@`. Atomic writes: `RuntimeTranspilerCache::save` uses `FileSystem::tmpname` + `sys::Tmpfile::create` + `Tmpfile::finish` (rename) (`src/sys/tmp.rs`).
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
| `BUN_DEBUG_TEST_CACHE=1` (testing/debugging hook, all builds) | With caching on, print to stderr `cache dir <dir>`, one `cache key <relative path> <hex or ->` line per test file, `cache hit <relative path>` and `cache store <relative path>`; or, when a flag bypasses the cache (§6), only `cache bypass <flag>`. Nothing is printed when caching is off. |
| `bun test --clear-cache` or similar (later) | Delete the cache, like `go clean -testcache`. |

`TestOptions` has `cache: Option<bool>` (CLI sets `Some`, bunfig fills only `None`); phase 3 adds `cache_env: Vec<Box<[u8]>>`. A `--parallel` worker ignores the option: only the coordinator touches the cache.

Output on a hit, default reporter (decided: Go style, one line per file, no per-test lines and no replay of console output):

```

a.test.ts (cached) 5 pass
b.test.ts (cached) 6 pass, 1 skip

c.test.ts:
(pass) c > works [0.10ms]

 12 pass
  1 skip
  0 fail
Ran 13 tests across 3 files (2 cached). [40.00ms]
```

The line is `<path relative to the project> (cached) N pass[, N skip][, N todo]`, with `(cached)` dim and the counts in the colours of the summary. All cached files are listed first, in the order of the run, before the files that run: the lookup happens before the first file is loaded, so the first and last files that *run* get the `beforeAll` / `afterAll` hooks of the preloads, and when every file is cached no preload is loaded at all. `(N cached)` is dim and absent when nothing was cached, so output without hits is byte-identical to a run without `--cache`.

`--dots` and `--only-failures` print nothing for cached files. JUnit gets the stored per-test records in phase 4.

Known gap: with more than 20 passes the summary repeats the names of skipped/todo tests ("N tests skipped:"); the names from cached files are not stored, so the list is shorter than N.

## 4. Key derivation

### 4.1 Structure

Each input is hashed with SHA-256 (`bun_sha_hmac::sha::SHA256`; collision resistance matters because a false hit hides a failure, and the cache is meant to be shareable between machines; xxhash64/wyhash are fine for in-memory memoization only). Every field is length-prefixed, so two different input lists cannot produce the same byte stream.

```
global_key = H("bun-test-cache v1"
               , bun version + GIT_SHA
               , self-exe size + mtime                       [debug builds only]
               , os, arch
               , execution flags (§4.3)
               , hash(bunfig files), hash(lockfile), hash(tsconfig/package.json set)  [phase 3]
               , hash(preload closure)                                              [phase 3]
               , hash(env allowlist values), hash(loaded .env files)                [phase 3])

file_key   = H(global_key
               , path of the test file relative to the project root
               , sorted [(relpath, H(contents))] of the file's static import closure (the test file included)
               , H(snapshot file or "absent")                                       [phase 3])
```

Paths are relative to the project root (`FileSystem::top_level_dir`) and written with `/`. **No absolute path enters the key** (decided), so the same project checked out elsewhere, or on another machine with the same Bun build, produces the same keys and can share a cache. A dependency outside the root appears as `../…`.

Debug builds (decided) add the size and mtime of the running executable, because a rebuilt `bun-debug` has the same version and SHA as the one before it.

The closure is computed on the owned graph of `ModuleGraphScan`, forward along `imports`. Content hashes come from `Source.contents`, which the scan already has in memory. A source whose contents the scan does not hold (it failed to parse, or the parser returned an empty AST) is read from disk instead; if that fails it has no hash. Each source is hashed once. The per-entry closure is a plain DFS; if profiling shows it matters, condense SCCs later.

**An uncacheable file** gets `file_key = None`: it always runs and is never stored. A file is uncacheable when (phase 3):
- a local import was unresolved (`ImportRecord.flags` `WAS_UNRESOLVED` on a relative/absolute specifier);
- a dynamic `import()` / `require()` has a non-literal argument. This needs a parser flag, because `E::Import` with a non-constant `expr` creates no import record (see risk R2);
- it is not in the graph at all, or a file in its closure could not be hashed (**phase 1 already does these two**);
- an imported asset is not hashable.

### 4.2 Shared scan with `--changed`

Phase 1 pulled the scanner out of `ChangedFilesFilter::filter` into `ModuleGraphScan` (`src/runtime/cli/test/ModuleGraphScan.rs`, §2.1). `--changed` and `--cache` share **one** scan per run when both are given: `filter` returns the scan it ran (over every discovered test file, with content hashes when caching is on) and the key computation reuses it. When `--changed` did not scan (flag absent, or its early exits), the cache scans the files that are left after `--changed` and `--shard`. In phase 3 the preload files become extra entry points so their closure is known (upstream PR #49350 does the same for `--changed`, see §10).

### 4.3 Execution flags

`parallel/runner.rs` has `execution_flags(ctx) -> Argv`, which `build_worker_argv` calls:
- `execution_flags`: flags that change what a file does: `--isolate*`, `--timeout`, `--todo`, `--only`, `--concurrent`, `--randomize`/`--seed`, `--rerun-each`, `--retry`, `--max-concurrency`, `-t`, `--preload`, `--define`, `--loader`, `--tsconfig-override`, `--conditions`, `--drop`, `--main-fields`, `--extension-order`, `--feature`, `--preserve-symlinks`, `--smol`, `--no-addons`, `--no-ffi-cc`, `--disallow-code-generation-from-strings`, the CA store flag, `--no-macros`, jsx options, `--environment`, `--globals`, `--react-compiler`, the experimental fetch flags.
- `build_worker_argv` adds the worker-only and presentation flags around them (`--test-worker`, `--config`, `--dots`, `--only-failures`, `--reporter=junit`, `--update-snapshots`, profilers, `--coverage`, the `--aot` flags). Those are either irrelevant to the result or make the run bypass the cache (§6). `--config` is an absolute path; the *contents* of the bunfig files join the key in phase 3.

The key hashes `execution_flags(ctx)`. A flag added there later for workers is automatically part of the key, so the two lists cannot drift apart. `--preload` values are hashed as typed. `--tsconfig-override` is the one value that argument parsing makes absolute, so `global_key` hashes it relative to the project root.

### 4.4 The dependency record is a separate component

What a test file depends on is useful beyond the result cache, so it is kept apart from it:

- **Dependency record** (per test file): the list of `(project-relative path, content hash)` for its static import closure, later extended with the files it read, stat'ed or listed at run time (phase 5) and a flag "spawned a non-Bun child ⇒ always run". In phase 1 this is `TestCache::FileDeps`, produced by `TestCache::file_deps(scan, top_level_dir, test_file)` from a `ModuleGraphScan`; it knows nothing about flags, Bun versions or results.
- **Result key**: `H(global_key, test path, dependency record, …)`, computed by `TestCache::file_key(global_key, &FileDeps)`.
- **Result entry** (phase 2): counts and, later, per-test records, stored under the result key.

When records are persisted (phase 5 needs that for the two-level lookup anyway), they are stored per test file independently of the result entries, e.g. `<root>/v1/deps/<H(relative test path)>`. The same record can then answer "which test files does this changed file affect" without a scan, which is what upstream wants for `--changed` (issue #49342) and `--since-last-run` (issue #48254): compare the recorded hashes with the tree and run the files whose record no longer matches. See §10.

## 5. Storage

### 5.1 Location

1. `BUN_TEST_CACHE_DIR` if set (`""`/`0` = off).
2. Otherwise the transpiler cache's root logic with `@test@` in place of `@t@`: `$XDG_CACHE_HOME/bun/@test@`, `~/Library/Caches/bun/@test@`, or `~/.bun/install/cache/@test@` (`RuntimeTranspilerCache::global_cache_subdir(b"@test@")`; `TestCache::cache_dir()`). `CacheEntryKind::from_name` (`src/install/PackageManager/PackageManagerDirectories.rs`) classifies `@test@` as `Other`, like `@t@`, so the install cache's package listing does not take it for a package. `bun pm cache rm` removes the whole install cache directory and with it the test results.
3. No home directory and no variable: caching is off for the run.

The cache is user-global and shared by worktrees, like `GOCACHE`. Keys hold no absolute path, so two checkouts with identical inputs share entries. That is intended: identical inputs give the same result.

### 5.2 Layout and format

```
<root>/v1/
  README                     # "bun test result cache; safe to delete"
  trim.txt                   # unix seconds of last trim
  <hh>/<file_key_hex>        # one entry per (file, key); hh = first 2 hex chars
  deps/<hex>                 # dependency records (§4.4), phase 5
  tmp/                       # (or in-dir temp names) for atomic writes
```

Phase 2 writes only `<root>/v1/<hh>/<file_key_hex>`; `README`, `trim.txt` and `deps/` come with eviction and phase 5. The temp file is `<entry>.<random>-<ns>.tmp` beside the entry.

An entry is text, one `name value` line each, so it can be read in an editor (`TestCache::Entry::encode` / `decode`):

```
bun-test-cache-entry 1
key <file_key_hex>
file src/a.test.ts
pass 5
skip 1
todo 0
expectations 9
filtered 0
elapsed_ns 123456
end
```

- The first line is the format. Another first line is a miss.
- `key` must equal the key being looked up, `pass` / `skip` / `todo` / `expectations` / `filtered` (`Summary::skipped_because_label`) must each appear exactly once and be a `u32`, and the last line must be `end` followed by a newline. Anything else is a miss, and the file's next clean run overwrites the entry.
- `file` (project-relative, for debugging) and `elapsed_ns` (duration of the run that stored it; not shown yet) are not needed for a hit. Unknown names are ignored, so later phases can add lines (per-test records for JUnit, runtime inputs) without a new format.

### 5.3 Concurrency and atomicity

- Writes: write a temp file in the same directory, then rename it into place (`sys::Tmpfile::create` + `finish`, as in `RuntimeTranspilerCache::save`). Readers see either a complete old entry or a complete new one. Two writers race harmlessly, because identical keys mean equivalent content. The last rename wins.
- Reads: if parsing fails, or `v`/`key` do not match, the entry counts as a miss. A corrupt entry never fails the run.
- `--parallel`: **only the coordinator touches the cache.** It looks up entries before it builds the `Schedule` and stores them in `Coordinator::on_file_done`, where the `FileDone` payload already carries the per-file `Summary` deltas plus `unhandled`. Workers never see cache flags. Several concurrent `bun test` processes are safe because of the atomic writes.
- If the cache directory cannot be created or written, print one warning (`warn: test cache: results are not stored: <error>`) and stop storing for the rest of the run. The run's result is unaffected.

### 5.4 Eviction (Go's policy)

- On a hit, update the entry's mtime with `utimens`, at most once per hour per entry, so most hits do not write to disk.
- After a run, if `trim.txt` is older than 24 hours, remove entries whose mtime is older than 5 days, then rewrite `trim.txt`. This is a best-effort `readdir` over the 256 subdirectories and is not on the critical path.
- Change the format version by bumping `v1/` → `v2/`. The old directory is ignored and can be deleted by the trim.

## 6. Interactions

| Feature | Behaviour |
| --- | --- |
| `--changed` | Runs first and narrows the file set. The cache then applies to what is left. They share one scan (§4.2). |
| `--shard` | The shard is selected first and the cache applies within it. Keys do not depend on the shard, so entries are reused when the shard layout changes. |
| `--parallel` | **Bypass until phase 4.** Then: `exec` looks up entries before it calls `run_as_coordinator`, which gets only the misses, so `make_schedule` and `k = min(parallel, misses)` need no change; if nothing misses no worker is spawned. Stores happen in `Coordinator::on_file_done` (§5.3). |
| `--watch` | **Bypass until phase 4.** Then: each restart is a normal cached run. Files not loaded because of a hit are added to the watcher from the scan's `module_graph_files`, the same way `--changed` does it. |
| `--coverage` | **Bypass** both lookup and store; a cached file has no coverage data. Storing coverage reports is future work (Go does store them). |
| `-u` / `--update-snapshots` | **Bypass** both lookup and store. Snapshot files change during the run, so the key computed earlier is stale. |
| `-t` / `--test-name-pattern` | Part of the key (via `execution_flags`). A file in which no test ran (`pass+skip+todo == 0`: all filtered out by the label, or no test at all) is not stored, so "no tests matched" is never replayed. The `filtered out` count of a stored file is replayed. |
| `--rerun-each N` | N > 1 **bypasses** lookup and store (decided): the flag is used to catch flakiness, like Go's `-count=1` idiom. |
| `--retry N` | Part of the key. Phase 4: do not store a file in which some test passed only after a retry (flaky); needs a per-file "retried" counter. Today such a file is stored. |
| `--bail` | Not in the key. Cached files cannot fail, so they never count towards the bail. The file that bails and the files after it are not stored. |
| `--only` | Part of the key. |
| `--todo` | Part of the key. |
| `--randomize` / `--seed` | Both are part of the key. `--randomize` without a given seed **bypasses**: every run draws a new seed, so no entry would ever be read again, and a pass under one ordering does not prove a pass under another. Without `--randomize`, `exec` still draws a seed for `describe.shuffle` (`TestOptions::seed_is_drawn`); that drawn seed is left out of the key, or nothing would ever hit, and a file that did shuffle under it (`Summary::shuffled` grew) is not stored. A seed the user gave is always in the key, and then both are cached. |
| `--isolate` | Part of the key. Runs without isolation may use the cache too (decided). Files then share a global, so a file's result can depend on files that ran before it, and skipping a cached file removes whatever it used to leak into later files. This caveat goes into the user docs (R5). |
| JUnit (`--reporter=junit`) | Phase 4: replay stored `TestCaseReport` records through `JunitReporter::record_test_case` (as `aggregate::replay_test_records` does) and add `<property name="bun.cached" value="true"/>` to the suite. Before phase 4, a run with junit (flag or `[test.reporter] junit`) **bypasses** the cache so the report is never incomplete. |
| `--dots`, `--only-failures` | Nothing is printed for cached files. |
| `--timings` / `--update-timings` | Cached files record no timing, and `--update-timings` merges, so their previous measured values stay. |
| Snapshots | Until `.snap` files are in the key (phase 3), a file that called a snapshot-file matcher (`Snapshots::total` grew) is not stored. A file with an inline snapshot waiting to be written is not stored either: the write changes the test file, and with it the key (R6). |
| `--aot` / run_compiled | **Bypass** in all phases for now; it is a different pipeline (`run_compiled::is_requested`). |
| `--inspect*`, `--cpu-prof*`, `--heap-prof*` | **Bypass**; the user wants the code to run. |
| Exit code | A cached file counts as passed. A run where every file is cached exits 0. |
| `test.only` in a file, CI | Part of the source (key) and of `CI` in the env allowlist. |

## 7. Phase plan (easiest → hardest)

Each phase compiles, passes `bun bd test test/cli/test/test-cache.test.ts` and `test-changed.test.ts`, and is committed on its own. New tests go in `test/cli/test/test-cache.test.ts` (a new feature, so a new file is justified). They use `tempDir` fixtures, `Bun.spawn([bunExe(), "test", "--cache", …], { env: { ...bunEnv, BUN_TEST_CACHE_DIR: <tempdir> } })`, `describe.concurrent`, and stderr assertions modelled on `ranFiles` in `test-changed.test.ts`. A **side-effect file** shows whether a test file actually ran: the test appends to `ran.log`, which beats parsing output.

### Phase 1: flags, plumbing, cache dir, key computation (no skipping yet) — done

- `--cache` / `--no-cache` in `TEST_ONLY_PARAMS` and `parse_test_command_options` (`--no-cache` wins over `--cache`). `[test] cache` in `bunfig.rs` (fills only `None`). `TestOptions.cache: Option<bool>`. `BUN_TEST_CACHE_DIR` and `BUN_DEBUG_TEST_CACHE` in `env_var.rs`.
- `src/runtime/cli/test/TestCache.rs`: `cache_dir()`, `global_key(ctx)`, `file_deps(scan, top_level_dir, file) -> Option<FileDeps>`, `file_key(global, deps)`, and `compute_keys(ctx, vm, scan, test_files)`, which `TestCommand::exec` calls after `--shard` when caching is on and the process is not a worker.
- `ModuleGraphScan` extracted from `ChangedFilesFilter.rs` (no behaviour change for `--changed`).
- `execution_flags` split out of `build_worker_argv`.
- Debug output: with `BUN_DEBUG_TEST_CACHE=1`, `cache dir <dir>` and `cache key <file> <hex>` on stderr.
- Tests (`test/cli/test/test-cache.test.ts`): the key is stable across two runs and across a copy of the project in another directory; it changes with the test file, a direct import, a transitive import, and a flag (`-t`); it does not change with an unrelated file; `--no-cache` wins over bunfig; `BUN_TEST_CACHE_DIR` is honoured; no output when caching is off.
- Not in phase 1: the cache directory is resolved but not created (nothing is written yet); of the bypass rules of §6 only `--aot` is applied (`TestCache::is_enabled`), because nothing is skipped yet.

### Phase 2: store and replay clean passes — done

- `TestCache::Cache` is one run's view of the cache: `Cache::begin` (keys by absolute path; `None` when the cache is off, bypassed or has no directory), `replay_hits`, `before_file` / `after_file`, `hits`. It lives in `CommandLineReporter::cache`.
- Serial path: `exec` calls `replay_hits` right before `run_all_tests`. It reads the entry of every file with a key, adds the counts of the hits to `Summary` (`files`, `pass`, `skip`, `todo`, `skipped_because_label`, `expectations`), prints their lines (§3) and returns the misses, which are all that `run_all_tests` gets. `run_all_tests` is not called when nothing misses.
- `run_all_tests` calls `before_file` / `after_file` around `TestCommand::run`. The entry is stored when, for this file, `fail` and `unhandled_errors_between_tests` did not grow, `files` grew by one, `pass + skip + todo > 0`, no snapshot matcher ran and no inline snapshot is waiting to be written, and it did not shuffle under a drawn seed. A file that fails to load counts one `fail`, so it is not stored. `--bail` exits inside `run`, before `after_file`.
- `(N cached)` in `CommandLineReporter::print_summary` (also the summary of `--bail`).
- Bypasses (`TestCache::bypass_reason`, first match): `--aot`, `--coverage`, `--update-snapshots`, `--rerun-each` > 1, `--randomize` without a given seed, `--parallel`, a junit reporter or `--reporter-outfile`, `--watch` / `--hot`, `--inspect*`, `--cpu-prof*` / `--heap-prof*`. A bypassed run does not scan for keys and is the run without `--cache`.
- The directory is created by the first store (`Dir::make_path`), the write is `Tmpfile::create` + `finish`. A failure prints one warning and stops storing.
- Entry format: §5.2.
- Tests (`test/cli/test/test-cache.test.ts`): second run executes nothing (side-effect file), same totals, `(cached)` lines, exit 0; entry contents; edits to the test file, a direct and a transitive import, an unrelated file; a breaking edit fails; failing file never stored, then fixed, then cached; load failure; a copy of the project sharing the cache directory; `-t` and `--timeout` as part of the key; a pattern that matches nothing; seven kinds of corrupt entry; `--dots`; unwritable directory; preload hooks with and without `--isolate`; `--bail`; snapshot file; inline snapshot; `describe.shuffle`; each bypass flag except `--aot`, `--watch` and `--inspect` (prints the same as without `--cache`, cache untouched); `--randomize --seed`; `--no-cache` and cache off create nothing.
- Not done: no eviction (`trim.txt`, mtime touch on a hit), no `README` in the directory, no clear command; the retried-test rule of `--retry`; the names of skipped/todo tests of cached files (§3). The scan cost (R3) was not measured on a large repository.

### Phase 3: invalidation hardening

- Global inputs: lockfile (`bun.lock`, `bun.lockb`, `package-lock.json`, `yarn.lock`, `pnpm-lock.yaml`, found by walking up to the workspace root), bunfig files (`./bunfig.toml` or `--config`, plus the global `$XDG_CONFIG_HOME/.bunfig.toml` / `~/.bunfig.toml`), every `tsconfig.json`/`jsconfig.json` (plus its `extends` chain) and nearest `package.json` for each source in the graph (the resolver's dir info has them), the closure of preload files, loaded `.env*` files, and the env allowlist: `NODE_ENV`, `TZ`, `CI` (+ `ci_info` vars), `BUN_*` other than `BUN_TEST_CACHE_DIR` and the worker ids, `NODE_OPTIONS`, `LANG`/`LC_ALL`, and `[test] cacheEnv`.
- Per-file: the `.snap` file contents, or "absent".
- Uncacheable detection (§4.1): `WAS_UNRESOLVED` local records, and a new parser flag for non-literal `import()` / `require()`.
- Workspace and linked packages: bare imports that resolve (after realpath) outside any `node_modules` are scanned as local sources (R1).
- Tests: one each for lockfile, bunfig, tsconfig `paths`, preload change, `.snap` change, `.env` change, allowlisted env var change, a non-allowlisted env var (no miss), `import(variable)` (never cached), a workspace package source change, and a `-t` change.

### Phase 4: `--parallel`, `--shard`, `--watch`, reporters

- `--parallel`: the lookup happens in `exec` before `run_as_coordinator`, so the `Schedule` (`bun_test_schedule`) only ever holds misses and its queues, stealing and `--timings` partition are untouched. The coordinator gets the keys of the files it was given (indexed like `schedule.path(idx)`, i.e. in `make_schedule`'s sorted order, so pass a path → key map or sort alongside) and stores an entry in `Coordinator::on_file_done` from the `FileDone` deltas. A file whose worker crashed or that was aborted (`abort_file`, `abort_queued_files`, `reap_worker`) never reaches `on_file_done` with a clean delta and is not stored. Workers are unchanged and never see cache flags. Spawn no workers when everything hits (`run_as_coordinator` is not called with an empty list).
- `--shard` and `--changed` composition tests.
- `--watch`: seed the watcher with the scan's files (`ModuleGraphScan::module_graph_files`, as `--changed` does), then edit a dependency and check the affected file runs and the rest hit.
- Store encoded `TestCaseReport`s (`runner::encode_test_case`; under `--parallel` the coordinator already keeps them per file in `Coordinator::test_records` when junit is on) and replay them into JUnit as `aggregate::replay_test_records` does (lift the junit bypass). The default reporter keeps the one-line output. `--update-timings` keeps old values for cached files.
- `--retry`: do not store files that needed retries.
- Tests: `--parallel=2` second run has no worker output and correct totals. JUnit output for a cached file matches the uncached one (except timings and the `bun.cached` property). Shard plus cache. A `--watch` restart.

### Phase 5: runtime input tracking (Go `testlog`)

- While a file runs (cache on, miss), record:
  - files opened or read, their stat results and directory listings: `node:fs` (`NodeFS::open`, `read_file`, `stat`, `exists`, `readdir` in `src/runtime/node/node_fs.rs`), `Bun.file` reads (`Blob::do_read_file*` in `src/runtime/webcore/Blob.rs`), `Bun.Glob` scans, and modules loaded at runtime that are not in the static closure (`transpile_source_code_inner` in `src/runtime/jsc_hooks.rs`, async path `src/jsc/RuntimeTranspilerStore.rs`);
  - env vars read: `process.env` / `Bun.env` (`src/jsc/bindings/JSEnvironmentVariableMap.cpp` `createEnvironmentVariablesMap`, which today copies values into plain properties, so lookups would need an exotic object or per-key accessors while tracking is on);
  - files outside the project or under `/dev`, `/proc`, and the temp dir: ignored, or the file is marked uncacheable (as Go does with paths it cannot hash).
- Tests that spawn a non-Bun child process cannot be tracked: mark the file "always run" (as upstream issue #49342 proposes) rather than only documenting it.
- The recorded inputs extend the file's dependency record (§4.4), stored on disk per test file.
- Two-level key, as in Go: the entry stored at `file_key` holds the list of runtime inputs plus `H(file_key, current values of those inputs)`. On lookup, re-stat or re-hash each listed input, recompute, and compare. If they differ, it is a miss.
- Spawning subprocesses, network use, and `Bun.plugin` calls from preloads: documented as not tracked (Go doesn't track network either). Optionally mark a file that called `Bun.spawn` uncacheable.
- Tests: a fixture read with `fs.readFileSync` is edited and the file misses. A `process.env.FOO` read: changing `FOO` misses, changing an unrelated var hits. A computed `import()` of a local file (now cacheable): editing that file misses.

## 8. Decisions

Made by the user:

1. **Output on a hit:** one compact line per file, Go style (`path/file.test.ts (cached) 12 pass`). Console output of the tests is not replayed.
2. **`--rerun-each N>1`:** bypasses the cache.
3. **Paths in the key:** the test file's path relative to the project root, never the absolute path, so the cache can be shared.
4. **Storage:** `@test@` under Bun's global cache directory, `BUN_TEST_CACHE_DIR` overrides it. A `--clear-cache`-style command comes later.
5. **Non-isolated runs** may use the cache; the cross-file leak caveat is documented (R5).
6. **Debug builds** add the executable's size and mtime to the key.

Still open:

- The name and shape of the clear command (`bun test --clear-cache`, `bun pm cache rm --test`, …).
- Whether `BUN_DEBUG_TEST_CACHE` should grow into a user-facing `--cache-explain` that also lists the inputs.

## 9. Risks

- **R1, workspace / `bun link` packages.** The scan uses `packages = External`, so a workspace package that is symlinked into `node_modules` is never hashed (`--changed` has the same blind spot). The lockfile hash does not see source edits there. Phase 3 resolves bare imports and treats realpaths outside `node_modules` as local.
- **R2, non-literal dynamic imports** create no `ImportRecord`, so they are invisible to the scan. Phase 3 needs a parser flag. Phase 5's runtime module tracking catches what remains.
- **R3, the scan costs time on every run.** It parses every test file and its graph, which is the `--changed` cost. It is acceptable because a hit saves far more. Measure on a large repo in phase 2.
- **R4, false hits are worse than misses.** Every doubtful case (unreadable input, parse failure, unknown flag) must make the file uncacheable, never cached.
- **R5, cross-file leakage without `--isolate`.** A cached file is not re-run, so state it used to leak into later files disappears. Results can differ from an uncached run.
- **R6, mutations at run time:** tests that write into the source tree (inline snapshots, generated fixtures) change their own key after the run. Do not store when `write_inline_snapshots` touched the file. Phase 5 handles the general case.
- **R7, `--aot` / compiled runs** are excluded for now. Supporting them needs the compiled program's identity in the key.
- **R9, `describe.shuffle` without `--seed`.** The seed drawn for it is not in the key. Solved in phase 2 without a parser flag: a file that shuffled under a drawn seed is not stored (`Summary::shuffled`).
- **R10, phase 2 alone is easy to fool.** Until phase 3, a change to the lockfile, `node_modules`, bunfig, tsconfig, a preload's contents, the environment or a file read at run time does not invalidate an entry. The user docs say so; the feature stays opt-in and marked experimental.
- **R8, shared caches trust their contents.** With relative keys, an entry written by another checkout or machine is replayed as a pass. That is the point of sharing, but it means the cache directory must be as trusted as the test results themselves.

## 10. Upstream context

Not implemented here; recorded so that this design does not diverge from where upstream is going.

- **PR #49350** (open): makes preloads entry points of the `--changed` module-graph scan and keeps deleted/renamed imports in the changed set. When it lands it changes `ChangedFilesFilter::filter`; the entry-point list and the changed set are both on the `--changed` side of the `ModuleGraphScan` split, so the merge should stay local to that file. Phase 3 wants preloads as scan entry points for the same reason.
- **Issue #49342**: record the paths each test file reads, stats or lists at run time (`node:fs`, `Bun.file`, `Bun.Glob`; tests that spawn non-Bun children always run) in a per-file on-disk record. This is phase 5's tracking, stored as the dependency record of §4.4.
- **Issue #48254**: `--since-last-run`. With persisted dependency records it is "run the files whose record no longer matches the tree, plus those that failed last time", with no git involved.

Because of these, the dependency record (static modules now, run-time reads later, with content hashes) is designed as a component that the result cache consumes, not one it owns (§4.4).
