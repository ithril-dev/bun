# `bun test --cache`: Go-style test result cache

Status: all five phases are implemented. Flags, cache directory, scan and keys (1); clean passes stored and replayed (2); the key covers every input that can be known before a file runs, and a file whose inputs cannot all be named is never cached (3); `--parallel`, `--watch`, `--shard`, `--changed`, JUnit, trim and `bun test --clear-cache` (4); what a test file reads while it runs (files, directory listings, environment variables) is recorded, stored with the result and checked before the result is used, Go's `testlog` model (5, §7). After phase 5: the variables that Bun's native clients read are in every key, a miss on a new key says which part of the key changed (§5.5), and `--isolate=modules` no longer makes every file depend on the whole environment (§7, "After phase 5"). A module that an earlier test file of the same process had loaded was missing from the list of a later, isolated file (a false hit); fixed, with input list format 2 (§7, "After phase 5"). Formats: key `v6`, directory `v3/`, entry format 3, input list format 2, key-parts format 1, known-files format 1. A native addon, and a library that `dlopen()` of `bun:ffi` opens by a path, are inputs of the test file that loads them; a test file that calls `cc()` of `bun:ffi` is not stored; the session tokens of `Bun.s3` are no longer in the key (§7, decisions 31 to 34; no format changed). A miss of a file that lists the environment names the variables, fourteen more variables of a session are left out of that listing, and `vitest` and `@jest/globals` are not packages to the scan (decisions 35 to 37; no format changed). With `--isolate=modules`, a module that code outside every module imports (`new Function()`, an indirect eval) is loaded once per process, by the loader of the shared global: it was missing from the list of every later file (a false hit); such a load is now handed on to the files after it (§7, decision 39; no format changed). What is still not an input is in §9 (R10) and in the user docs. A phase 6 was proposed, measured on a large project and is not planned (§7). Linux only was run; Windows and macOS compiled (`rust:check-all`) before the merge below and are untested. Branch `test-cache`, and `claude/test-cache-main` for the merge with Bun 1.5.1 (decisions 40 to 45).

Code references were last checked against the tree at the merge with upstream main `6d8b00cba6` (Rust nightly 2026-11-14, `bun_test_schedule`, the rewritten `--parallel` coordinator). A later merge (upstream `c43e176916`) built without changes to this code; on that build `test-cache.test.ts` passed (153) and `test-cache-inputs.test.ts` passed but for one test that ran into its 5 s limit while the machine was busy (the 3,000-inputs test, which passed in every later run).

**Merge with upstream `43ab102b1a` (after Bun 1.5.0).** Linux x64 debug build only: Windows and macOS were not compiled after it. libuv is gone from Windows, so `uv_dispatch` and `uv_open` are too, and every operation of `node:fs` goes through `NodeFS::dispatch` and `NodeFS::open` there as well; where a section below still names them, it describes the tree before the merge. `--changed` and the cache now set `EnvBehavior::LoadAllWithoutInlining` for their scans, so a branch on `NODE_ENV` is never dead. The branch's own fix of happy-dom under `--isolate` was dropped for upstream's (#50065, #50986). That is a loss for part of it: upstream closes happy-dom as `dd78d24659` did, but still loads the package once per process, outside the files' globals. With `--isolate` and `--parallel`, `new DOMException() instanceof Error` and `element instanceof Object` are false again in a happy-dom file. Loading it into each file's global would have to be done on top of upstream's reset of the shared classes (#50065).

## 1. Goal and model

`bun test --cache` skips a test file whose inputs have not changed since a run where that file passed, and replays the stored result instead of running it. The model is Go's (`go test` package cache, `GOCACHE`):

- **Unit = one test file.** A file is a hit or a miss as a whole. Individual tests are never cached.
- **Key = hash of every input of the file** (its path relative to the project root, sources it imports, dependency versions, Bun build, flags, config, snapshots, selected env vars; later, files and env vars it read at run time).
- **Hit:** the file is not loaded. One compact line is printed for it, `path/file.test.ts (cached) 12 pass`, and its counts go into the summary. The console output of its tests is not replayed.
- **Store only clean passes.** A file is stored only when it loaded, had `fail == 0`, had no unhandled errors between tests, ran at least one test, retried no test, and read nothing the key lacks: no `toMatchFileSnapshot()` file, no snapshot written during the run (file or inline), no drawn seed (`describe.shuffle` without `--seed`). Failing files always run again, the same as in Go.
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
| `[test] cacheEnv = ["SERVICE_REGION", "FEATURE_*"]` | Extra env vars that join the key, by name or glob (`bun_glob`), on top of the built-in list (§4.5). Since phase 5 only needed for variables that are not read through `process.env`. |
| `[test] cacheInputs = ["drizzle/**/*.sql", "fixtures"]` | Files, directories or globs, relative to the working directory, whose contents are in the key of every test file (§7, phase 5). |
| `[test] cacheExclude = ["**/*.integration.test.ts"]` | Globs of test files that always run and are never stored. |
| `BUN_DEBUG_TEST_CACHE=1` (testing/debugging hook, all builds) | With caching on, print to stderr `cache dir <dir>`, one `cache key <relative path> <hex or ->` line per test file, and why each file did what it did: `cache skip <path> (<why it has no key>)`, `cache hit <path>`, `cache miss <path> (no entry \| no entry: <which parts of the key changed, §5.5> \| <input> changed \| env <NAME> changed \| env <NAME> changed\|added\|removed, … and <N> more \| the environment changed \| the list of what it read is not valid \| the entry is not valid \| the run would count too many tests)`, `cache store <path>`, `cache nostore <path> (<why>)`; `cache trim <entries removed>` when the run trimmed (§5.4); or, when a flag bypasses the cache (§6), only `cache bypass <flag>`. Nothing is printed when caching is off, and normal output is unchanged. |
| `bun test --clear-cache` | Remove every stored result and exit 0 without running a test, like `go clean -testcache` and Jest's `--clearCache`. Works with or without `--cache`. Prints `Removed N cached test results from <dir>`. |

`TestOptions` has `cache: Option<bool>` (CLI sets `Some`, bunfig fills only `None`), `cache_env`, `cache_inputs`, `cache_exclude`, `clear_cache`, `test_worker_records` and `test_worker_inputs`. A `--parallel` worker ignores `cache`: only the coordinator touches the cache. The coordinator starts its workers with the internal flags `--test-worker-records` and `--test-worker-inputs <project root>` when it has a cache, so that every `TestDone` frame carries the structured result of the test (§5.2) and every `FileDone` what the file read (§7, phase 5).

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

`--dots` and `--only-failures` print nothing for cached files (decided again in phase 4: a dot per test of a file that did not run would say that something ran). Bun turns `--only-failures` on by itself when it runs under an AI coding agent (`Output::is_ai_agent()`: `AGENT=1`, or the variable that such an agent sets), so there a run prints no line per cached file, with or without `--parallel`, and only `(N cached)` in the summary. That, and not `--parallel`, is why such a run shows no lines: `replay_hits` runs before the coordinator and prints the same block in both modes (tested).

With more than 20 passes the summary repeats the lines of skipped/todo tests ("N tests skipped:"). For a cached file those lines are written again from its stored test records (`CommandLineReporter::repeat_cached_test`, which shares `write_test_title` with `print_test_line`), so the lists are as long as the counts say.

## 4. Key derivation

### 4.1 Structure

Each input is hashed with SHA-256 (`bun_sha_hmac::sha::SHA256`; collision resistance matters because a false hit hides a failure, and the cache is meant to be shareable between machines; xxhash64/wyhash are fine for in-memory memoization only). Every field is length-prefixed, so two different input lists cannot produce the same byte stream.

```
global_key = H("bun-test-cache v6"
               , bun version + GIT_SHA
               , os, arch
               , self-exe size + mtime                       [debug builds only]
               , execution flags (§4.3), end
               , bunfig: H(./bunfig.toml or the --config file) or "absent", H(global .bunfig.toml) or "absent"
               , lockfiles: [(name, H(contents))] of the nearest directory that has one, end
               , --tsconfig-override: [(relpath, H or "absent")] of the file and its `extends` chain, end
               , per preload: its dependency record (below), or a marker if it is a file in node_modules, end
               , .env files: (name, H or "absent") for the 8 default names, then for each --env-file, end
               , cacheInputs: sorted [(relpath, H or "absent")] of the files that the patterns name, end
               , sorted [(name, value)] of the tracked env vars (§4.5), end)

dependency record of an entry point =
                 its path relative to the project root
               , sorted [(relpath, H(contents))] of its static import closure (itself included)
               , sorted [(relpath, H or "absent")] of the configuration files of that closure (§4.6), end

file_key   = H(global_key
               , dependency record of the test file
               , H(__snapshots__/<file>.snap) or "absent")
```

`"absent"` is a marker no hash can equal, so a file that appears or disappears changes the key. Changing the layout means bumping `KEY_FORMAT` (`v1` → `v2` in phase 3, → `v3` in phase 4 for the project-root bound of §4.6, → `v4` in phase 5 for `cacheInputs`); old entries are simply never looked up again, and the trim removes them.

Paths are relative to the project root (`FileSystem::top_level_dir`) and written with `/`. **No absolute path enters the key** (decided), so the same project checked out elsewhere, or on another machine with the same Bun build, produces the same keys and can share a cache. A dependency outside the root appears as `../…`. Where `--config` points is not hashed, only what the file says.

Debug builds (decided) add the size and mtime of the running executable, because a rebuilt `bun-debug` has the same version and SHA as the one before it.

The closure is computed on the owned graph of `ModuleGraphScan`, forward along `imports`. Content hashes come from `Source.contents`, which the scan already has in memory. A source whose contents the scan does not hold (it failed to parse, or the parser returned an empty AST) is read from disk instead; if that fails it has no hash. Each source is hashed once. The per-entry closure is a plain DFS; if profiling shows it matters, condense SCCs later.

**An uncacheable file** has no key: it always runs and is never stored, and `BUN_DEBUG_TEST_CACHE` prints `cache skip <file> (<reason>)`. A file is uncacheable when anything in its closure, or in the closure of a preload (then every file is):
- has an import that was not resolved (`ImportRecordFlags::WAS_UNRESOLVED`), even inside `try`/`catch`: the missing file may appear;
- has an `import()`, `require()` or `require.resolve()` whose argument is not a string literal. Such a call creates no import record. Every one of them goes through `P::check_dynamic_specifier` (or the branch of `e_import` that leaves the call as written), which now sets `Ast::has_dynamic_specifier` → `BundledAst` flag `HAS_DYNAMIC_SPECIFIER`. `cond ? "a" : "b"` is still followed: the parser splits it into two literal imports;
- uses `import.meta.glob()` or a macro: the existing `Ast::depends_on_more_than_source`, now also a `BundledAst` flag. The glob is expanded at parse time from a directory listing, which is not an input;
- imports a package that stays external (resolves into `node_modules`, or does not resolve) **and there is no lockfile** (decided: the simplest safe option; hashing `node_modules/<pkg>/package.json` versions would be a second source of truth for what the lockfile says);
- has a module for which the scan logged an error (`Untracked::HasErrors`, by the file of each error in the scan's `Log`): the scan parses as a bundler does, and if it rejects a file that the runtime accepts, that file's imports are not in the graph;
- is not in the graph at all, or a file in its closure or one of its configuration files could not be read.

The whole run is uncacheable when a preload is not found, the scan fails, or there is no cache directory.

Not detected by the scan: `import.meta.resolve()`, `Bun.resolveSync()`, `createRequire()(x)`, `require` passed around as a value, `mock.module(x)` with a computed name, plugins. Since phase 5 a module that is *loaded* in one of these ways is recorded when it is loaded and is an input of the file (§7); what `resolve` alone finds is not. The files that the scan flags stay uncacheable: making them cacheable through the run-time record is possible now, and was not done.

### 4.5 Environment (decided in phase 3)

Hashing every variable would make the cache useless across shells and CI jobs; hashing none is unsafe. So:

- **Always tracked:** `NODE_ENV`, `TZ`, `CI`, `LANG`, `LC_*`, `FORCE_COLOR`, `NO_COLOR`, `NODE_*` (`NODE_PATH`, `NODE_OPTIONS`, …) and `BUN_*`, except `BUN_TEST_CACHE_DIR` and `BUN_DEBUG_TEST_CACHE`, which say where the cache is and not what a test does.
- **Always tracked, because Bun reads them natively** (decided by the owner after phase 5; `TRACKED_NATIVE_ENV`, exact names): `REDIS_URL`, `VALKEY_URL` (`valkey::Origin::url_from_env`); `S3_ACCESS_KEY_ID`, `S3_SECRET_ACCESS_KEY`, `S3_REGION`, `S3_ENDPOINT`, `S3_BUCKET` and the same five with `AWS_` (`Loader::get_s3_credentials`); `http_proxy`, `https_proxy`, `all_proxy`, `no_proxy` and their upper-case forms (`Loader::scheme_proxy`, `all_proxy`, `no_proxy_list`); `SSL_CERT_FILE`, `SSL_CERT_DIR` (`bun_core::env_var`). These reads go to the loader's map or to the process environment and pass no hook, so a file's own list cannot have them. There is no table in the source that lists what native code reads: the names are copied from those functions, and the comment on the constant names them. Exact names rather than `AWS_*`: an `AWS_PROFILE` or a credential-helper variable that Bun does not read would only cost hits. `S3_SESSION_TOKEN` and `AWS_SESSION_TOKEN`, which `get_s3_credentials` reads too, were on the list and were taken off it (decision 34): a token that rotates per CI job or per hour cost every hit, also in suites that never touch `Bun.s3`, and it does not say which account, bucket or endpoint a test talks to (the access key id, the bucket and the endpoint do, and stay). Only variables that are set are hashed, so the key of a run without a token is what it was: no key format bump. A test that reads the token itself through `process.env` has it as an input of that file, like any other variable; `cacheEnv = ["AWS_SESSION_TOKEN"]` puts it back into every key.
- **Not in that list: the variables of `Bun.sql` / `Bun.SQL`.** In this tree the options of a SQL client are worked out in JavaScript (`src/js/internal/sql/options.ts`) from `Bun.env`, which is the recording proxy under `--cache`. So `DATABASE_URL`, `POSTGRES_URL`, `PG*`, `MYSQL_*`, `MARIADB_*`, `TLS_*_DATABASE_URL`, `USER` and the others are inputs of exactly the test files that make a client, by name, like any `process.env` read (tested: a change to `DATABASE_URL` or `PGPORT` runs the file that calls `new Bun.SQL()` and not the one beside it). Putting them in every key as well would only make every file miss when one changes.
- **User list:** `[test] cacheEnv`, names or globs.
- **Values come from the loader's map** (`vm.transpiler.env`), i.e. the process environment after the `.env` files were applied, so a tracked variable set in `.env` counts with its effective value. A variable that is unset differs from one set to `""`.
- **`.env` files:** all eight names Bun can auto-load (`.env`, `.env.local`, `.env.{development,production,test}`, `.env.{…}.local`) are hashed, present or absent, whatever `NODE_ENV` is, plus every `--env-file` (`Loader::custom_file_names`). This is a superset of what one run loads: a file that appears is seen without re-deriving the loader's rules, at the price of a miss when an unused `.env.production` changes. A variable defined in a `.env` file is therefore tracked through the file even if its name is not in the list.
- **Since phase 5** a variable that a test, or a module it loads, looks up through `process.env`, `Bun.env` or `import.meta.env` is an input of that file without being listed (§7). `cacheEnv` remains for variables that are read some other way: by a child process, by an addon, or by native code of Bun that is not on the list above.

### 4.6 Configuration files

Per dependency record, not global: for every directory that holds a module of the closure, and every directory above it **up to the project root**, `package.json`, `tsconfig.json` and `jsconfig.json` are hashed when they exist, plus every file in the `extends` chain of those tsconfigs (`Resolver::tsconfig_extends_chain`, which repeats what `load_tsconfig` merges; an extended file that is missing is hashed as absent). So editing `packages/a/tsconfig.json` misses only the test files with a module under `packages/a`. The whole file is hashed, not just `type` / `imports` / `exports` / `paths`: simpler, and a false miss on a `scripts` edit is cheap. `--tsconfig-override` replaces per-directory tsconfigs at run time and is global (above).

The project root (phase 4, `Inputs::project_root`) is the directory of the lockfile (§4.7), or the working directory of the run when no directory from there up has one. A directory that *contains* the project root is never looked at, whether the walk started inside the project or at a module outside it (`../shared/x.ts` stops at `../shared`). The resolver does read further up, so a `package.json` `type` or a `tsconfig.json` above the root that the project relies on is not an input (R11); in exchange the same project checked out at any depth, under any parent, has the same keys.

Bunfig is global: the project file (or `--config`) and the user's `.bunfig.toml`.

### 4.7 Packages, workspaces and links

- **`node_modules`** is represented by the lockfile: `bun.lock`, `bun.lockb`, `package-lock.json`, `yarn.lock`, `pnpm-lock.yaml`, all that exist in the nearest directory (from the project root upward) that has at least one. Contents of `node_modules` are assumed to match it; a package patched by hand without a lockfile change is not seen (documented).
- **Local packages are followed, not hashed by version.** The cache's scan runs the resolver with `Packages::ExternalInNodeModules` (new; `PackagesOption` has the same variant so that `sync_resolver_opts` and worker transpilers keep it): a bare specifier is resolved normally (auto-install disabled) and stays external only if it does not resolve or its real path has a `node_modules` component. A workspace package (`workspace:`), a `bun link`ed package and a package.json `imports` `#name` resolve through a symlink or a map to project source, so they enter the graph like a relative import and their files are hashed. tsconfig `paths` were already followed (#29590).
- **`vitest` and `@jest/globals` are not packages** (decision 37). Under `bun test` the two specifiers are built-in modules (`BUN_TEST_EXTRA_ALIAS_KVS` in `HardcodedModule.rs`: `bun:test/vitest` and `bun:test`), for `import` and for `require()`, also when a package of that name is installed: `VirtualMachine::_resolve` and the loader's resolve hook ask the alias table before the resolver. The scan's transpiler does not rewrite for tests, so its resolver reports them as external packages; `ModuleGraphScan` asks the same function as the run (`module_loader::bun_aliases_get`, whose answer depends on `isBunTest`) and does not note them as a package. A path inside the package (`vitest/config`) is not in the table and stays a package. One import does reach `node_modules`: the parser of the run takes `assert` and `should` out of an `import … from "vitest"` and imports them from `"chai"` (`ChaiImports::name`, `p.rs`), which the scan's parser does not do, so a file whose named imports from `"vitest"` have one of the two is noted as importing the package `chai`.
- `--changed` keeps `Packages::External` and its own scan, so its behaviour is untouched (upstream #44162 is still open for it; switching it to the new mode would fix it).

### 4.2 The scan, and `--changed`

`ModuleGraphScan` (`src/runtime/cli/test/ModuleGraphScan.rs`, §2.1) was pulled out of `ChangedFilesFilter::filter` in phase 1. Since phase 3 the two users run it differently, so **each runs its own**: `--changed` with `Contents::Ignore` over every discovered test file (exactly upstream's scan), the cache with `Contents::Hash` over the files left after `--changed` and `--shard` plus the preload files. `Contents::Hash` hashes contents, follows local packages (§4.7) and fills per-source `Notes` (`untracked`: dynamic specifier / depends on more than source / unresolved import; `package`: the first external package imported). With both flags the files that survive `--changed` are parsed twice; that set is small by construction.

Preloads are entry points of the cache's scan (the idea of upstream PR #49350, see §10), resolved by `find_files_of_preloads`. A preload that resolves into `node_modules` is not scanned: the lockfile stands for it.

### 4.3 Execution flags

`parallel/runner.rs` has `execution_flags(ctx) -> Argv`, which `build_worker_argv` calls:
- `execution_flags`: flags that change what a file does: `--isolate*`, `--timeout`, `--todo`, `--only`, `--concurrent`, `--randomize`/`--seed`, `--rerun-each`, `--retry`, `--max-concurrency`, `-t`, `--preload`, `--define`, `--loader`, `--tsconfig-override`, `--conditions`, `--drop`, `--main-fields`, `--extension-order`, `--feature`, `--preserve-symlinks`, `--smol`, `--no-addons`, `--no-ffi-cc`, `--disallow-code-generation-from-strings`, the CA store flag, `--no-macros`, jsx options, `--environment`, `--globals`, `--react-compiler`, the experimental fetch flags.
- `build_worker_argv` adds the worker-only and presentation flags around them (`--test-worker`, `--config`, `--dots`, `--only-failures`, `--reporter=junit`, `--update-snapshots`, profilers, `--coverage`, the `--aot` flags). Those are either irrelevant to the result or make the run bypass the cache (§6). `--config` is an absolute path; the *contents* of the bunfig files are in the key (§4.1).

The key hashes `execution_flags(ctx)`, and then `TestOptions::flags_for_cache` (`flags_for_test_cache` in `Arguments.rs`): flags that change what a file sees and that upstream does not forward to workers (`--expose-gc`, `--tls-min-*`, `--tls-max-*`, `--install` and its kin, `--port`, `--stack-trace-limit` and others). A flag added there later for workers is automatically part of the key, so the two lists cannot drift apart. `--preload` values are hashed as typed (and their contents through their dependency records). `--tsconfig-override` is the one value that argument parsing makes absolute, so `global_key` hashes it relative to the project root.

### 4.4 The dependency record is a separate component

What a test file depends on is useful beyond the result cache, so it is kept apart from it:

- **Dependency record** (per test file): the list of `(project-relative path, content hash)` for its static import closure, later extended with the files it read, stat'ed or listed at run time (phase 5) and a flag "spawned a non-Bun child ⇒ always run". This is `TestCache::FileDeps`, produced by `TestCache::file_deps(scan, top_level_dir, test_file)` from a `ModuleGraphScan` (an `Err` says why the graph is not everything the file loads); it knows nothing about flags, Bun versions or results. It also carries the directories of its modules, from which `Inputs::config_files` derives the configuration files (§4.6), and the first external package it imports.
- **Result key**: `H(global_key, dependency record, snapshot file)`, computed by `TestCache::file_key`.
- **Result entry** (phase 2): counts and, later, per-test records, stored under the result key.

Since phase 5 the run-time half is persisted: the list of what the file read, stored under the file's key (§5.2, §7). It is a text file that names the test file and has one `input <kind> <state> <name>` line per thing read, so a reader needs nothing of the result cache to use it. The static half is not written (the scan recomputes it each run; §7 says why). §10 says what `--changed` (issue #49342) and `--since-last-run` (issue #48254) would need on top.

## 5. Storage

### 5.1 Location

1. `BUN_TEST_CACHE_DIR` if set (`""`/`0` = off).
2. Otherwise the transpiler cache's root logic with `@test@` in place of `@t@`: `$XDG_CACHE_HOME/bun/@test@`, `~/Library/Caches/bun/@test@`, or `~/.bun/install/cache/@test@` (`RuntimeTranspilerCache::global_cache_subdir(b"@test@")`; `TestCache::cache_dir()`). `CacheEntryKind::from_name` (`src/install/PackageManager/PackageManagerDirectories.rs`) classifies `@test@` as `Other`, like `@t@`, so the install cache's package listing does not take it for a package. `bun pm cache rm` removes the whole install cache directory and with it the test results.
3. No home directory and no variable: caching is off for the run.

The cache is user-global and shared by worktrees, like `GOCACHE`. Keys hold no absolute path, so two checkouts with identical inputs share entries. That is intended: identical inputs give the same result.

### 5.2 Layout and format

```
<root>/
  README                     # what the directory is; written once, never overwritten
  v3/
    trim.txt                 # unix seconds of the last trim
    <hh>/<file_key_hex>      # what the file read when it last passed (the list); hh = first 2 hex chars
    <hh>/<result_key_hex>    # one result per (file key, state of what the list names)
    <hh>/<parts_name_hex>    # per test file: the parts of the key it last passed under (§5.5)
    <hh>/<files_name_hex>    # one: what the files of the keys were at the last store (§5.5)
  v1/, v2/                   # files of earlier formats: never read, removed by the trim
```

A list (`encode_record` / `decode_record`):

```
bun-test-cache-inputs 2
key <file_key_hex>
file src/a.test.ts
input stat size:120 fixtures/a.json
input stat absent fixtures/optional.json
input read dir:<sha256 of the names> fixtures
input read file:<sha256> fixtures/users.json
input env set:<sha256 of the value> API_URL
input env unset FEATURE_X
input allenv set:<sha256 of every name and value> *
var <first 8 bytes of the sha256 of the value, in hex> HOME
var <…> PATH
end
```

`input <kind> <state> <name>`, sorted, the name written like a test name (`%XX`). `var <digest> <name>` lines follow the inputs of a file that listed the environment, one per variable that the `allenv` state hashes (decision 35): they are only ever read to print a miss line, are not part of the result key, and a line that does not parse is left out. A reader ignores a line whose first word it does not know, so a build without `var` lines reads such a list, and this build reads a list without them. A list that does not decode (another first line, another key, an unknown kind, more than 10,000 inputs, no `end`) is a miss and is written again. `result_key = H("bun-test-cache result 1", file_key, [(kind, name, state as it is now)])` (§7, phase 5).

`README` and the directories are made by the first store. The temp file is `<entry>.<random>-<ns>.tmp` beside the entry.

An entry (a result) is text, one `name value` line each, so it can be read in an editor (`TestCache::Entry::encode` / `decode`):

```
bun-test-cache-entry 3
key <result_key_hex>
file src/a.test.ts
pass 2
skip 1
todo 0
expectations 3
filtered 0
elapsed_ns 123456
lines 1
test pass 2 51000 4 adds 3 math
test pass 1 9000 8 an%20empty%20block %
test skip 0 0 12 later
end
```

- The first line is the format. Another first line is a miss.
- `key` must equal the key being looked up, `pass` / `skip` / `todo` / `expectations` / `filtered` (`Summary::skipped_because_label`) must each appear exactly once and be a `u32`, their sum must not exceed `u32::MAX / 2` (`MAX_COUNTS`), and the last line must be `end` followed by a newline. Anything else is a miss, and the file's next clean run overwrites the entry. `replay_hits` also stops replaying (miss) once the hits of the run add up to more than `MAX_COUNTS`, so no entry or set of entries on disk can overflow the `u32` sums of the summary; a file whose own counts exceed it is not stored.
- `test <ending> <assertions> <elapsed_ns> <line> <name>` and then `<line> <name>` for each named `describe` block around it, outermost first: one line per test, in the order in which the tests ended (`TestCache::TestRecord`, made from the `TestCaseReport` that JUnit gets). `<ending>` is `pass`, `skip`, `todo` or `filtered`. In a name a space, `%` and every byte that is not printable ASCII-or-above is `%XX`, and an empty name is a lone `%`. There must be exactly as many tests of each ending as the counts say, after the counts; otherwise the entry is a miss. A file with a test that ended any other way, or with a recorded failure, is not stored.
- `lines 1`: the run that stored the entry wrote a JUnit report, so `<line>` is the source line of the test or block. Otherwise lines are 0: Bun only looks them up (`capture_test_line_number`, one stack walk per `test()` call) when a JUnit reporter is on, and the cache does not turn that on. A run that writes a JUnit report treats an entry with `lines 0` as a miss, runs the file and stores it again with lines; such an entry then serves runs with and without a report.
- `file` (project-relative, for debugging) and `elapsed_ns` (duration of the run that stored it; the `time` of the file's suite in JUnit) are not needed for a hit. Unknown names are ignored. The format went from 2 to 3 in phase 5 although the lines are the same: `key` is now the key of the result, and an entry of format 2 was stored without knowing what the file read.

### 5.3 Concurrency and atomicity

- Writes: write a temp file in the same directory, then rename it into place (`sys::Tmpfile::create` + `finish`, as in `RuntimeTranspilerCache::save`). Readers see either a complete old entry or a complete new one. Two writers race harmlessly, because identical keys mean equivalent content. The last rename wins.
- Reads: if parsing fails, or `v`/`key` do not match, the entry counts as a miss. A corrupt entry never fails the run.
- `--parallel`: **only the coordinator touches the cache.** `exec` looks up entries before it calls `run_as_coordinator` and `Coordinator::on_file_done` stores them (§6). Workers never see cache flags, only `--test-worker-records`.
- Several concurrent `bun test` processes on one directory are safe: an entry is only ever created by a rename and read with one `read` to the end of the file it opened, a hit only sets the entry's mtime, and the trim only unlinks. Two trims at once both unlink (the second gets `ENOENT`, ignored). A temp file is unlinked by the trim only when it is five days old. Tested with four processes, two of them with workers, writing the same eight keys.
- If the cache directory cannot be created or written, print one warning (`warn: test cache: results are not stored: <error>`) and stop storing for the rest of the run. The run's result is unaffected.

### 5.4 Eviction and clearing (Go's policy)

- On a hit, `Cache::touch` sets the entry's mtime to now if it is more than an hour old (`TOUCH_INTERVAL_SECONDS`), so most hits do not write to disk. That costs one `stat` per hit.
- After the files of a run have run, `Cache::trim`: if `v2/trim.txt` is missing, unreadable, or says a time more than 24 hours ago (`TRIM_INTERVAL_SECONDS`), write the current time to it first (so that runs starting meanwhile skip the work), then remove every entry whose mtime is more than 5 days old (`UNUSED_SECONDS`). Nothing happens when the directory does not exist (nothing was ever stored), and a run that bails out (`--bail`) does not trim.
- The walk (`sweep`) is one `readdir` of the root, of each `v<digits>` directory in it and of each two-hex-digit directory in those, and one `stat` per entry. It only ever unlinks files whose name is 64 lower-case hex digits, optionally followed by `.<anything>.tmp`. Whatever else is in the directory stays. Entries of earlier formats (`v1/`) are never touched by a hit, so they go five days after the upgrade.
- `bun test --clear-cache` (`TestCache::clear`) is the same walk without the age test, followed by `rmdir` of the directories it emptied, `trim.txt`, `README` and the root itself if nothing else is in it. It never removes a directory recursively: `BUN_TEST_CACHE_DIR` may point anywhere.

### 5.5 Why a key is new (after phase 5)

A miss whose *key* differs used to say `(no entry)`: a key is a hash, and nothing on disk said what the key of the last pass was made of. Now two more kinds of file are written beside the results, read only when `BUN_DEBUG_TEST_CACHE` is set:

```
bun-test-cache-parts 1                 bun-test-cache-files 1
key <file_key_hex>                     1f0c9a…(16 hex) src/a.ts
file src/a.test.ts                     absent .env.local
part <16 hex> the%20build%20of%20Bun   77aa01… package.json
part <16 hex> flags                    …
part <16 hex> bunfig.toml              end
part <16 hex> lockfile
part <16 hex> preload%20./setup.ts
part <16 hex> preload%20./setup.ts%20configuration
part <16 hex> .env%20files
part <16 hex> cacheInputs
part <16 hex> env%20TZ
part <16 hex> imports
part <16 hex> configuration
part <16 hex> snapshot
end
```

- **Parts** (`Part`, `KeyHasher::take_part`): while a key is hashed, a second SHA-256 hashes the same fields and is cut off at each boundary, so a part's hash costs no second read of anything. Parts of the run: the build (version, OS, architecture, the executable in a debug build), the flags, the two bunfig files, the lockfiles, the `--tsconfig-override` chain, two per preload (its closure; the configuration files above the closure), the `.env` files, `cacheInputs`, one per tracked variable that is set. Parts of the file: its import closure, the configuration files above it, its snapshot file. A dozen lines plus the variables: about 1 KB per test file, written with each store (a third small file beside the list and the result).
- **Known files** (`KnownFiles`): one file per (project, isolation mode), `<16 hex of the content hash or "absent"> <path>` for every file that a key hashed. Written once at the end of a run that stored something (`Cache::remember_files`, also before a `--bail` exit): the modules of the test files *that were stored in this run*, every module of the preloads, and every other file that the run's keys hashed; merged over what was there. Capped at 50,000 paths (`MAX_KNOWN_FILES`; over it, paths that this run did not hash are dropped first, and a run that alone hashes more writes nothing).
- **The explanation** (`changed_parts`, computed in `Cache::begin` when the debug variable is set): for a file whose key is not the one in its parts file, each part whose hash differs is named, and with it up to three (`MAX_NAMED`) of the part's files whose state is not the one in the known-files file, then `and N more`: `cache miss a.test.ts (no entry: imports changed: src/x.ts)`, `(no entry: package.json changed)`, `(no entry: bun.lock changed)`, `(no entry: preload ./setup.ts changed: src/db.ts, src/env.ts, src/log.ts and 2 more)`, `(no entry: cacheInputs drizzle/0003.sql changed)`, `(no entry: flags changed; env TZ changed)`. A part that the old key had and the new one lacks (a variable that is no longer set, a preload no longer given) is named too. Plain `(no entry)` is left for a file with no parts file (it never passed in this project and mode) and for a key that did not change (the result is gone, or was stored for other states of what the file read).
- **Why not the module list per test file.** That is the static half of the dependency record, which §7 decided not to write: 500 test files with 2,000-module closures are a million lines per cold run. One table for all test files costs one line per module of the project. The price is precision in one case: the table says what a file was when *some* test file was last stored with it, not when *this* one was. If `src/x.ts` changes and a run stores only `b.test.ts` (the others were not selected, or failed), the next miss of `a.test.ts` says `imports changed` without the name, because the table already has the new `src/x.ts` (tested). It never names a file that did not change. The same holds, more coarsely, for configuration and snapshot files: those are written for every file of the run, stored or not. An import that was *removed* is not in the new closure and is not named either.
- **Names.** Both files are named `SHA-256(format line, absolute path of the working directory, the isolation flags, test file path or nothing)` and live in the same two-hex directories as lists and results, so `trim`, `--clear-cache` and the atomic write needed no new code path (`sweep` now counts as results only files whose first line begins `bun-test-cache-entry `). The absolute path is in the *name* only, never in a key: two checkouts share results as before and do not explain each other's misses. The isolation flags are in the name so that alternating `bun test --cache` and `bun test --cache --parallel` runs each compare with their own last pass instead of always saying `flags changed`.
- **Kept alive:** a parts file is touched when the hit of its test file touches the list (§5.4), the known-files file once a day by a run that stores nothing. Either can be trimmed or lost in a race between two runs (read, merge, rename: the last writer wins); the cost is a less specific line.
- **Cost on the normal path:** hashing each key field twice (the fields are names and 32-byte hashes, not file contents), one more small write per stored file, and one read and one write of the known-files file per run that stores. Nothing is read for it unless the debug variable is set. Not measured separately; the release numbers of §7 were not taken again.

## 6. Interactions

| Feature | Behaviour |
| --- | --- |
| `--changed` | Runs first and narrows the file set. The cache then applies to what is left, with a scan of its own (§4.2). |
| `--shard` | **Shard first, then look up** (decided): `exec` selects the shard from all discovered files before `Cache::begin`, so what a shard holds never depends on what is cached and CI shards do not shift. Keys do not depend on the shard, so entries are reused when the shard layout changes. The cost: a shard whose files are all cached does nothing while another is busy; rebalancing by cache state would need every shard to see the same cache, which CI machines do not. |
| `--parallel` | `exec` calls `replay_hits` before `run_as_coordinator`, which gets only the misses, so `make_schedule` and `k = min(parallel, misses)` need no change; if nothing misses no worker is spawned, and one miss runs in the coordinator's own process as upstream does for one file. `Coordinator::on_file_done` stores through `Cache::store_from_worker` from what the `FileDone` frame says: the nine `Summary` deltas (with `retried` and `shuffled`), `unhandled`, `elapsed_ns`, a trailing `u32` of snapshot use (`SnapshotUse::unstorable_since`: bit 0 `toMatchFileSnapshot()` read a file, bit 1 a snapshot was written), a trailing string with what the file read (`RuntimeInputs::encode`, phase 5), plus the test records of the file's `TestDone` frames. A file whose worker died or that was aborted never reaches `on_file_done`. `--parallel` implies `--isolate`, which is in the key: entries are shared with serial `--isolate` runs, not with plain serial ones. |
| `--watch` | Each restart is a normal cached run, so after an edit only the files that depend on it run. A file that is not run is not loaded, so after the run `exec` adds `Cache::inputs()` to the watcher: every module of the scan, every file that a key hashed or looked for (configuration files, lockfiles, bunfig, `.env` files, `.snap` files, the files of `cacheInputs`), and since phase 5 every path on the list of a file that was looked up or stored, so an edit to a fixture runs the files that read it. A file that does not exist cannot be watched, so one that *appears* is seen by the next run, not by the watcher. `--hot` **bypasses**: it reloads modules inside the process and no test file starts over. |
| `--coverage` | **Bypass** both lookup and store; a cached file has no coverage data. Storing coverage reports is future work (Go does store them). |
| `-u` / `--update-snapshots` | **Bypass** both lookup and store. Snapshot files change during the run, so the key computed earlier is stale. |
| `-t` / `--test-name-pattern` | Part of the key (via `execution_flags`). A file in which no test ran (`pass+skip+todo == 0`: all filtered out by the label, or no test at all) is not stored, so "no tests matched" is never replayed. The `filtered out` count of a stored file is replayed. |
| `--rerun-each N` | N > 1 **bypasses** lookup and store (decided): the flag is used to catch flakiness, like Go's `-count=1` idiom. |
| `--retry N` | Part of the key. A file in which an attempt failed and was run again (`--retry` or `{ retry }`) is not stored: `Summary::retried`, incremented in `Execution` where the retry is decided, and sent in the `FileDone` frame under `--parallel` when the coordinator has a cache. |
| `--bail` | Not in the key. Cached files cannot fail, so they never count towards the bail. The file that bails and the files after it are not stored. Under `--parallel` a file that another worker was still running when the bail was decided, and that then passed, is stored: it is a clean pass. |
| `--only` | Part of the key. |
| `--todo` | Part of the key. |
| `--randomize` / `--seed` | Both are part of the key. `--randomize` without a given seed **bypasses**: every run draws a new seed, so no entry would ever be read again, and a pass under one ordering does not prove a pass under another. Without `--randomize`, `exec` still draws a seed for `describe.shuffle` (`TestOptions::seed_is_drawn`); that drawn seed is left out of the key, or nothing would ever hit, and a file that did shuffle under it (`Summary::shuffled` grew) is not stored. A seed the user gave is always in the key, and then both are cached. |
| `--isolate` | Part of the key. Runs without isolation may use the cache too (decided). Files then share a global, so a file's result can depend on files that ran before it, and skipping a cached file removes whatever it used to leak into later files. This caveat goes into the user docs (R5). |
| JUnit (`--reporter=junit`) | `replay_hits` feeds the stored test records of a hit through `JunitReporter::record_test_case` and `end_file` (with the stored `elapsed_ns`), so the report has the same suites and test cases as when the file ran, with the original durations. The file's `<testsuite>` gets `<property name="bun.cached" value="true" />`, inside the `<properties>` block of the CI properties when there is one (`JunitReporter::next_file_is_cached`). Cached files come first in the document. `timestamp` is the time of the replay. Needs an entry with `lines 1` (§5.2). |
| `--dots`, `--only-failures` | Nothing is printed for cached files. |
| `--hot` | **Bypass** (see `--watch`). |
| `--timings` / `--update-timings` | Cached files record no timing, and `--update-timings` merges, so their previous measured values stay. |
| Snapshots | `__snapshots__/<file>.snap` (`snapshot::snapshot_file_path_of`) is in the file's key, present or absent. A run in which a snapshot was written (`Snapshots::added` grew, or an inline snapshot is waiting to be written) is not stored: the key computed before the run is of files that have changed (R6); the next run is stored. `toMatchFileSnapshot()` reads a file of its own (`Snapshots::file_snapshots_read`), which is not in the key, so such a file is never stored. The snapshot counts of the summary are not replayed for cached files. |
| `--aot` / run_compiled | **Bypass** in all phases for now; it is a different pipeline (`run_compiled::is_requested`). |
| `--inspect*`, `--cpu-prof*`, `--heap-prof*` | **Bypass**; the user wants the code to run. The inspector is asked of the VM (`vm.is_inspector_enabled()`): VM init takes the flag out of `ctx.runtime_options`, which is why phase 2's check never fired (found by the phase 3 test). |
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

### Phase 3: invalidation hardening — done

- Key layout `v2` (§4.1): lockfiles, bunfig files, `--tsconfig-override` chain, preload dependency records, `.env` files, tracked env vars (§4.5) globally; configuration files (§4.6) and the `.snap` file per test file. `TestCache::Inputs` reads each such file once per run.
- Packages (§4.7): `Packages::ExternalInNodeModules` in the resolver, used by the cache's scan only; no lockfile + external package import ⇒ uncacheable.
- Uncacheable detection (§4.1): `Ast::has_dynamic_specifier` (new) and `Ast::depends_on_more_than_source` surfaced as `BundledAst` flags, `WAS_UNRESOLVED` records; `ModuleGraphScan::notes`.
- `[test] cacheEnv` (`TestOptions::cache_env`), `Loader::default_file_names` / `custom_file_names` in `bun_dotenv`, `bun_bunfig::arguments::get_home_config_path` made public.
- Snapshots in the key; `Summary::retried`; `Entry::decode` bound; the `--inspect` bypass fixed (§6).
- `BUN_DEBUG_TEST_CACHE` reasons: `cache skip`, `cache miss`, `cache nostore` (§3).
- The scan is no longer shared with `--changed` (§4.2); `ChangedFilesFilter::filter` is back to upstream's signature.
- Tests (`test/cli/test/test-cache.test.ts`), each "unchanged ⇒ hit, changed ⇒ the right files run": each of the five lockfile names, lockfile in a directory above, no lockfile; a workspace package through a `node_modules` symlink (from the root and from the package), package.json `imports`, tsconfig `paths`; bunfig (changed, appearing, `--config`); `tsconfig.json`, two levels of `extends`, `package.json`, `jsconfig.json` in the test's directory, above it, in the directory of an imported module, and in an unrelated directory (no miss); `--tsconfig-override` and its base; `--preload` and `[test] preload`, the file and what it imports; a preload with a computed import; five `.env*` names appearing and changing, `--env-file`; nine tracked variables, unset vs empty, an untracked variable, `BUN_TEST_CACHE_DIR` itself, `cacheEnv` names and globs; `.snap` edited / restored / removed, a run that writes a snapshot, `toMatchFileSnapshot()`; `import()` of a variable and of a template, `require()` and `require.resolve()` of a variable, `import.meta.glob()`, an unresolved import and a module that does not parse, both inside `try`; literal `import()` / `require()` / conditional still followed; `--retry` and `{ retry }`; oversized entries; bypass by `--heap-prof`, `--inspect`, `--inspect-brk`, `--aot`, `--watch`; the reasons printed and nothing printed without the variable.
- Not done: a macro is covered by the same flag as `import.meta.glob()` but has no test of its own. Windows is untested (the symlink fixture uses a junction there).

**Measured overhead (R3).** Debug build (`bun-debug`, 10 to 100 times slower than release; a release build of this branch was not made), generated project of 500 test files × 3 modules each + 1 shared module (2,001 sources in 25 directories, one `package.json` and `tsconfig.json`), on a 16-core machine with other jobs running (load average 2.5), wall time of `bun test`, median of 3:

| Run | Wall time | Note |
| --- | --- | --- |
| `bun test` (no cache) | 8.04 s | runs 500 files |
| `bun test --cache`, empty cache | 8.56 s | scan + hash + run + 500 stores: about +0.5 s (6 %) |
| `bun test --cache`, everything cached | 0.70 s | scan + hash + 500 lookups, no file loaded; includes process start |
| `bun test --changed=HEAD` with the shared module edited | 8.77 s | upstream's scan + run, for comparison: about +0.7 s |

So the scan and the hashing of 2,001 sources cost roughly 0.5 s in a debug build, in the range of the `--changed` scan, and an all-hit run is 11 times faster than running. Not measured: a release build, a project with a large `node_modules` (every bare import is now resolved, not just marked external), and a project with real-sized sources (these are 40-line files).

### Phase 4: `--parallel`, `--shard`, `--watch`, reporters, housekeeping — done

- `--parallel` (§6): lookup in `exec` before the coordinator, store in `Coordinator::on_file_done`. `Cache::after_file` and `Cache::store_from_worker` both build an `Outcome` and share `Cache::store`, which has the store rules once. The `FileDone` frame grew one trailing `u32`, which a worker computes and sends only when the coordinator has a cache (decision 38).
- Test records (§5.2): `handle_test_completed` builds the `TestCaseReport` when a JUnit reporter is on, when the process has a cache (`reporter.cache`), or in a worker started with `--test-worker-records` (`TestRunner::records_tests`). The serial path hands it to `Cache::record_test`; a worker sends it in `TestDone` and the coordinator keeps it in `Coordinator::test_records` until `FileDone` (until the end of the run only when JUnit is on). Entry format 2, directory `v2/`.
- JUnit and the lists of skipped/todo tests replay from the records (§3, §6). The junit bypass is gone.
- `--watch` (§6): `Cache::inputs()`. `--shard` and `--changed`: no code change, behaviour decided and tested (§6).
- Project-root bound for configuration files (§4.6), key format `v3`.
- Trim, touch on hit, `README`, `bun test --clear-cache` (§5.4).
- Bypasses left (`TestCache::bypass_reason`): `--aot`, `--coverage`, `--update-snapshots`, `--rerun-each` > 1, `--randomize` without a seed, `--hot`, `--inspect*`, `--cpu-prof*` / `--heap-prof*`.
- Tests (`test/cli/test/test-cache.test.ts`): `--parallel` cold / warm / two misses and a hit, entries shared with serial `--isolate`, `--isolate`, `--isolate=modules`, `--parallel=3 --bail=1`, a failing file, a worker that exits mid-file, `--bail` after cached files, snapshot / file snapshot / retry / drawn seed in a worker; four processes on one cache directory; shard membership cold, warm and partly warm; `--changed` with hits and with `--parallel`; `--watch` with an edit to a module (twice, the second time with every file cached before it) and to `tsconfig.json`; JUnit nested, flat and with `--parallel` (same document as the run that stored, modulo times and the property), an entry without lines; the skipped/todo lists with and without workers, `--dots`; a project at two depths under a parent with configuration files, with and without a lockfile; README, trim (interval, age, temp files, `v1/`, foreign files), touch on hit, `--clear-cache`; five more kinds of corrupt entry.
- Not done: no dots for cached files under `--dots` (decided, §3). A JUnit run cannot use entries stored without one (§5.2). The watcher does not see a file that appears. Windows is untested: `--watch` tests are skipped there as upstream's are, and `utimens` / `rmdir` on the cache directory have not run on it. The overhead table above was not measured again; per hit there is now one `stat`, and per test one `TestCaseReport` plus a line in the entry.

### Phase 5: runtime input tracking (Go `testlog`) — done

What a test file reads while it runs is recorded, stored with the result, and looked at again before the result is used. Formats: key `v4`, directory `v3/`, entry format 3, input list format 1 (§5.2); the list format is 2 since the fix described in "After phase 5".

#### The recorder (`src/sys/test_inputs.rs`)

One process-wide recorder in `bun_sys`, the lowest crate that every hook can reach (`bun_glob` and `bun_jsc` are below `bun_runtime`). It holds, behind one `bun_core::Mutex`: the paths that were read (absolute, normalized, each with `Kind::Stat` or `Kind::Read`), the modules that the module loader read, the names of the environment variables that were looked up, "the variables were listed", and bits for what cannot be followed (`untracked::SPAWN | SHELL | BUILD | COPY | TOO_MANY`).

- **Off by default.** Every hook is `if RECORDING.load(Relaxed) { cold_function() }`: one load of a static `AtomicBool` and a branch that is never taken, next to a system call or a module load. The hooks in C++ load the same static (`TestInputs.h`) before they build a string or call into Rust. What else runs without `--cache` is listed in decision 38 (measured, §7 "Measured").
- **Scope, applied when a path is recorded:** only paths below the project root (`Inputs::project_root`: the directory of the lockfile, else the working directory), with no `node_modules` component, and not below the cache directory or the temporary directory when those are inside the project. This is Go's rule ("do not recheck files outside the module root"). A relative path is resolved against the process's working directory at the time of the call; a path relative to a directory handle (`Bun.Glob`, recursive `readdir`) through `get_fd_path`.
- **Bounded:** 10,000 paths and names or 4 MB per file (`MAX_INPUTS`, `MAX_BYTES`); beyond that the bit `TOO_MANY` is set and the file is not stored.

#### Where the hooks are, and why there

The hooks are where a JS API names a path, not in `bun_sys::open` / `stat`. The system-call layer would also catch what Bun reads for itself: above all the resolver's directory listings, which would make "a file was added next to a module" an input of every test that imports the module (the scan already resolves afresh each run), and it has dozens of entry points per platform (`open`, `openat`, `open_a`, the libuv forms on Windows). An API hook that is missing is a false hit, so each family got the narrowest point that every call of the family goes through:

| API family | Hook | What is recorded |
| --- | --- | --- |
| `node:fs` sync, callback, promises; `fs.createReadStream`; the JS fallbacks of `cpSync`, `opendir`; compiled-code sync functions | `NodeFS::dispatch` and `uv_dispatch` (`src/runtime/node/node_fs.rs`): every operation of `NodeFSFunctionEnum` goes through them, and `FsArgument::paths()` already names the path. `record_test_inputs` maps the operation: `access`, `exists`, `stat`, `lstat`, `readlink`, `realpath` → `Stat`; `readdir`, `readFile`, `copyFile` (source), `link` (source) → `Read`. | the path |
| `fs.open` | `NodeFS::open` / `uv_open`: `Read` unless the flags say write-only | the path |
| recursive `readdir` | the root in `Binding::run_readdir`, each subdirectory where it is opened (`readdir_with_entries_recursive_async`, `..._sync`) | each directory |
| `fs.cp`, `fs.promises.cp`, `fs.cpSync` | Off macOS, and with any option that the native copy lacks, a directory is walked by the JS fallback (`internal/fs/cp*.ts`) with `stat`, `readdir` and `copyFile`, all through `dispatch`: followed file by file. The native entry (`Binding::cp`, `cp_sync` → `record_test_inputs_of_copy`) records the source, and when the source is a directory (macOS: one `clonefile()` of the tree) sets `untracked::COPY`. | each file, or not stored |
| `Bun.file(path)` and everything done with it (`text`, `stream`, `exists`, `size`, `stat`, `slice`, a `Response` body, the source of `Bun.write`) | `Blob.rs` `file()`, the constructor: one point instead of one per reader | the path, `Read` |
| `fetch("file:…")` | `fetch.rs`, where the path is made | the path, `Read` |
| `Bun.Glob`, `fs.glob` | `SyscallAccessor` in `src/glob/GlobWalker.rs`: `iterate` (a directory that is listed), `statat` / `lstatat` (a literal component that is asked about) | each directory listed, each path asked about |
| modules loaded at run time | `transpile_source_code_of_any_provenance` (`jsc_hooks.rs`) and `RuntimeTranspilerStore::transpile` (`bun_jsc`): every module the loader reads from a file. And `IsolatedModuleCache::lookup` (`IsolatedModuleCache.cpp` → `Bun__TestInputs__recordModule`): a module whose transpiled source an isolated test file gets from the cache that the files of a process share, without a transpile ("After phase 5") | the path, as a module |
| `Bun.mmap` | `BunObject.rs` `mmap` | the path, `Read` |
| native addons: `process.dlopen()`, `require()` of a `.node` file, `Module._extensions[".node"]` | `Process_functionDlopen` (`BunProcess.cpp` → `Bun__TestInputs__recordAddon`), before the library is opened ("After phase 5") | the path, `Read` |
| `dlopen()` of `bun:ffi` | `FFI::dlopen` (`ffi_body.rs`), before each of its two opens: the name as given when it has a separator, and the name below the top-level directory when the first open fails (decision 32) | the path, `Read` |
| `cc()` of `bun:ffi` | `FFI::cc`, before the options are read (decision 33) | `untracked::CC` |
| `bun:sqlite`, `node:sqlite` | before `sqlite3_open_v2` in `JSSQLStatement.cpp` and `NodeSqlite.cpp` → `Bun__TestInputs__recordDatabase` (skips `:memory:` and `""`, strips `file:` and `?…`) | the database file, `Read` |
| `process.env`, `Bun.env`, `import.meta.env` | `GlobalObject::processEnvObject()` wraps the map in a `Proxy` (`recordingEnv` in `ProcessObjectInternals.ts`) when `Bun__TestInputs__wrapsEnv()`: traps `get`, `has`, `getOwnPropertyDescriptor` (a name) and `ownKeys` (all) | names, or "all" |
| `Bun.spawn`, `Bun.spawnSync`, `node:child_process` | `spawn_maybe_sync` (`js_bun_spawn_bindings.rs`) | `untracked::SPAWN` |
| `` Bun.$ `` | `create_shell_interpreter` | `untracked::SHELL` |
| `Bun.build` | `JSBundler::build` | `untracked::BUILD` |

`process.env` is a proxy only when the cache was asked for (`TestCache::prepare`, before the first global object is made, also in a worker started with `--test-worker-inputs`). The exotic `JSEnvironmentVariableMap` was not given a `getOwnPropertySlot` of its own: reads of absent properties would have to be made uncacheable for every user of `process.env`, cache or not. With the proxy nothing changes for a run without `--cache`. A Worker gets its `process.env` as a copy that is made by listing the parent's, so a test file that starts a Worker depends on the whole environment (tested).

#### What a recorded input is, and its state

`Input { kind, name, state }` (`TestCache.rs`), `name` relative to the working directory with `/`:

| kind | state |
| --- | --- |
| `read` | `file:<SHA-256 of the bytes>`, `dir:<SHA-256 of the sorted names>`, `absent`, or `other` (a FIFO, socket or device is not read) |
| `stat` | `size:<bytes>`, `dir`, `absent`, `other` |
| `env` | `set:<SHA-256 of the value>` or `unset`. The value is never written: a cache directory may be shared |
| `allenv` | `set:<SHA-256 of every name and value>`, without `BUN_TEST_CACHE_DIR`, `BUN_DEBUG_TEST_CACHE` and the variables of the shell session (`VOLATILE_ENV`, below) |

Left out of a file's list: modules that are in its static closure or in a preload's (the key has them), variables that are in every key (§4.5), and what is outside the project root (a worker's list is filtered again by the coordinator). Environment values come from a copy of the loader's map taken in `Cache::begin`, before a test can assign to `process.env`.

Modification times are not part of a state (Go hashes them for `stat`): they differ between checkouts, and entries are shared. A test that asserts on `mtime` is not tracked (documented).

**Decided: listing the environment hashes all of it** rather than not storing. `{ ...process.env }` and `Object.keys(process.env)` are common (the `debug` package, anything that passes its environment on), and "never stored" would lose those files everywhere, while "all variables" still hits within one shell or one CI job definition. Go does not log `os.Environ()` at all.

#### Files that the test writes (decided: Go's rule, with a shorter margin)

Go does not cache a test when an input was modified less than 2 s before the check. Here: when a result is about to be stored, each input is stat'ed, and if its modification time is not older than `started − 100 ms` (`MODIFIED_MARGIN_NS`; 2 s when the time has no fraction of a second, i.e. the file system may keep whole seconds), **the result is not stored** (`cache nostore f.test.ts (out/x.json was modified while it ran, or just before)`). `started` is when the file began to run (the first file of the process when files share a global). For an input that is absent, the nearest directory above it that exists is the one looked at: whatever created or removed the file modified it.

- This needs no hook on any write API, so it also covers a file written by a child, by `bun:sqlite`, or by another process during the run.
- The margin covers the file system clock (Linux stamps files with the coarse clock, up to a tick behind `CLOCK_REALTIME`). 100 ms rather than 2 s so that "edit a fixture, run" stores on that run.
- Consequences: a test that writes a file in the project and reads it back is never stored (tested; it should write to a temporary directory). A test that only writes is stored. `fs.createWriteStream(path)` and `Bun.write(Bun.file(path), …)` count as reads of `path`, because `Bun.file()` is the hook: such a test is not stored either when `path` is in the project. `Bun.write(path, …)` and `fs.writeFile` do not.
- `ctime` is not used: a test could not make a fixture "old" (`utimes` does not set it), and the tests here need that.

#### Storage and lookup: Go's two levels (decided)

```
<root>/v3/<hh>/<file_key>      the list: what the file read when it last passed, with the states found then
<root>/v3/<hh>/<result_key>    the result (entry format 3)
result_key = H("bun-test-cache result 1", file_key, [(kind, name, state)] sorted)
```

- **Lookup** (`Cache::lookup`): read the list at `file_key` → state of each input now → `result_key` → read the entry. A hit touches both files (§5.4). On a miss, the first input whose state differs from the one written in the list is named: `cache miss a.test.ts (data/users.json changed)`, `(env API_URL changed)`; for the `allenv` input the variables whose `var` digest differs are named, sorted, up to three, each as `changed`, `added` or `removed` (`(env EDITOR changed, env GIT_PAGER added and 2 more)`), and `(the environment changed)` is left for a list without `var` lines or for a difference that the digests do not show; `(no entry)` when there is no list, or nothing on it changed.
- **Store** (`Cache::store` → `inputs_of`): the entry at `result_key` first, then the list at `file_key`, each through a temporary file and a rename. A list without its result is a miss; a result without a list is never found, and the trim removes it.
- **Why two levels and not one file per key:** results for different states of the inputs coexist, so going back and forth between two versions of a fixture, or two values of a variable, is a hit both ways (tested). The list is overwritten by the last pass, as in Go: if the file reads other things on another run (a branch not taken), the next lookup computes a key that has no result, the file runs and the list is replaced.
- Both kinds of file have 64-hex names in the same directories, so `trim`, `--clear-cache` and the concurrency rules of §5.3 needed no change.
- **Cost of a lookup:** one `stat` per input, and for a `read` input one read and SHA-256, remembered for the run by path and by `(inode, size, mtime, ctime)` (`Cache::states`), so a fixture that 500 test files read is hashed once. The same memory serves the store. A size/mtime shortcut *across* runs is not used: it could give a false hit (Go does not trust it either). Bounded by `MAX_INPUTS` per file. Measured below.

#### Files that share a global (decided: what was read is handed on, modules are not)

With `--isolate` (and so `--parallel`) each file has a new global and module registry, and the recorder is emptied between files (`InputTracker::begin_file`): a file's list is what it read. A preload is evaluated again for each file, inside the file's window, so its reads are on each list.

Without `--isolate` and with `--parallel --no-isolate`, a module is evaluated once per process. A read at import time by a shared module happens only for the first test file that imports it (the problem upstream PR #49350 names), and so does a read that a shared module does lazily and remembers. So in those modes **every file is taken to have read everything that the files before it in the same process have read** (`InputTracker { shared: true }`: files, variables and the "cannot be followed" bits accumulate; `started` is the start of the first file). No file can be a false hit for a read that an earlier file did on its behalf. `--isolate=modules` is treated the same way because its files share one global object, although it gives each file a module graph of its own and evaluates every module again for each file (checked: a module that logs when it is evaluated logs once per file); whether to treat it as `--isolate` for reads was looked at and measured, and is left as it is ("Open question: what `--isolate=modules` hands on"). Module loads are recorded per file in that mode, as with `--isolate`.

- Cost in hit rate: a change to a fixture runs its reader and every file after it; one file that spawns a child keeps every later file of the process from being stored (`cache nostore c.test.ts (it, or a file that ran before it in the same process, spawned a child process)`). The user docs recommend `--isolate` or `--parallel` with `--cache`.
- **Module loads are not handed on.** If they were, an edit to one test file would run every file after it (its own source is a module that the files after it "loaded"), which is what phase 4 fixed. The price is the leak that decision 5 already accepts (R5): without `--isolate`, a module that an earlier file loaded through `createRequire()` is in the registry, a later file that requires it the same way causes no load, and that module is not on its list. With `--isolate`, `--parallel` and `--isolate=modules` it is: this sentence was written before it was true, see "After phase 5" for the bug and its fix.
- The alternative, attributing a read to the module being evaluated and adding it to every file whose graph has the module, needs to know which module is evaluating across `await` and nested imports, and does not cover the lazy case. Not done.

#### Preloads and Workers

- A preload's static closure is in the global key (phase 3). What it reads at run time is on the list of each file as above: per file with isolation, handed on without.
- A `Worker` runs in the same process: its file reads and module loads go to the same recorder and are on the list of the test file that is running. Its `process.env` is a copy made by listing the parent's, which records "all variables". A Worker that outlives its test file adds its later reads to the next file's list (harmless).

#### `--parallel`

`build_worker_argv` adds `--test-worker-inputs <project root>` when the coordinator has a cache. The worker starts the recorder (`start_recording_in_worker`), keeps an `InputTracker` (handing on when it runs with `--no-isolate`), and appends to `FileDone`, after `retried` and the snapshot word, one string: `RuntimeInputs::encode` (`t <start>`, `u <bits>`, `c`, `E`, `e <name>`, `s|r|m <path>` lines, closed by `.`). The coordinator decodes it in `store_from_worker`, drops paths outside the project root, and computes the states itself. A string that is empty, cut short, does not end with `.`, or lists more than `MAX_INPUTS` is "what it read is not known": not stored. The recorder's 4 MB cap keeps the frame far below `Frame::str`'s 64 MB.

#### `--watch`

`Cache::inputs()` now also has every path of every list that a lookup read and every path that a store listed, so an edit to a fixture restarts the run and only its readers run (tested, for a file that was cached before the watcher started and for one that ran under it). Directories that were listed are handed to the watcher like files; whether the watcher then reports a file that is added to one was not tested. A file that appears is in any case noticed by the next run.

#### `[test] cacheInputs`, `cacheExclude`

- `cacheInputs = ["drizzle/**/*.sql", "fixtures", "schema.prisma"]`: each entry is a glob (walked from its `glob_parent`), a directory (every file below it) or a file (hashed as absent when missing), relative to the working directory. `(path, hash)` of every match, sorted, is in the global key, and the files are watched. `node_modules` and `.git` are not walked, links to directories are not followed, more than 100,000 matches makes the run uncacheable.
- `cacheExclude = ["**/*.integration.test.ts"]`: a test file whose path relative to the working directory matches has no key (`cache skip f (cacheExclude has "…")`).
- Both must be arrays of strings (bunfig error otherwise). No in-file opt-out was added: there is no existing per-file directive besides the environment docblock, and `cacheExclude` covers it.

#### Not stored, and not tracked

| Thing | Behaviour | Why |
| --- | --- | --- |
| Child processes (`Bun.spawn*`, `node:child_process`) | **not stored** | what a child reads is unknown; upstream #49342 proposes the same |
| `` Bun.$ `` | **not stored** | its builtins read files and it spawns |
| `Bun.build()`, an HTML route of `Bun.serve()` | **not stored** | the bundler reads its inputs on its own threads, unhooked |
| `cc()` of `bun:ffi` | **not stored** | TinyCC opens the sources, the headers they include and the libraries they link by itself (decision 33) |
| native `fs.cp` of a directory (macOS `clonefile`) | **not stored** (not run here: Linux walks the tree in JS, which is followed) | the tree is copied in one call |
| more than 10,000 inputs | **not stored** | bound on the cost of a lookup |
| Network, databases, Redis, S3 | not tracked, documented | as Go; most integration suites talk to a local server. `cacheInputs` and `cacheExclude` are the way out |
| Clock, randomness | not tracked, documented | as Go |
| Variables read natively (`Bun.redis`, `Bun.s3`, `fetch` proxies, TLS certificate paths) | in every key since the change after phase 5 (§4.5) | they read the loader's map, not `process.env`. `Bun.sql` reads `Bun.env` and is recorded per file |
| What an N-API addon or a `bun:ffi` library reads | not tracked, documented | foreign code. The `.node` file itself is an input since the change after phase 5 (decision 31), and so is a library that `dlopen()` of `bun:ffi` opens by a path (decision 32) |
| `import.meta.resolve()`, `Bun.resolveSync()`, plugins, `mock.module(computed)` | not tracked, documented | resolution probes are not recorded |
| `mtime` of a file | not tracked, documented | not portable between checkouts |

**A child that is Bun itself** could inherit the recorder: the parent would pass a pipe (or a file) in an environment variable, the child would start `test_inputs` with the same root and write `RuntimeInputs::encode` at exit, and the parent would merge it instead of setting `SPAWN`. It needs the child's exit to be awaited before the file ends, and a rule for children that outlive it. Not done.

#### The dependency record

The list at `<file_key>` is the run-time half of the dependency record of §4.4: a self-describing text file with the test file's path and `(kind, path or name, state)` lines. The static half (the import closure with hashes) is recomputed by the scan on every run and is not written: for a suite of 500 files with 2,000-module closures it would be a million lines per cold run. `--changed` and `--since-last-run` are unchanged; §10 says how they would read the lists.

#### Tests

`test/cli/test/test-cache-inputs.test.ts` (new file: `test-cache.test.ts` is about what is known before a file runs and is 2,500 lines). Fixtures are made an hour old before each run (`age`), because a fixture written just before the run is, by the rule above, not stored.

- the repro of oven-sh/bun#49342, including the way back to the first contents (two results under one key);
- one test per read API (32): `readFileSync`, `readFile` callback and promise, a relative path, `openSync`, `promises.open`, `createReadStream`, `Bun.file` `text` / `stream` / `exists` / `size` / `stat`, `fetch(file:)`, `statSync`, `lstatSync`, `promises.stat`, `existsSync`, `accessSync`, `copyFileSync`, `readdirSync`, `promises.readdir`, both recursive, `opendirSync`, `Bun.Glob` `scanSync` / `scan`, `fs.globSync`, `promises.glob`, `Bun.mmap`, `createRequire()` of a JSON file, `bun:sqlite`, `node:sqlite`: stored, hit, hit after unrelated files change and appear, miss that names the input after the change (an edit, an added file, an added nested file, or a removal);
- absent then created; outside the project, `node_modules` and the cache directory are not listed; write-then-read is never stored while write-only is; a file with a modification time that is not before the run; 3,000 inputs stored and re-checked, 10,001 not stored; `cpSync` and `promises.cp` of a directory followed file by file;
- variables through seven ways of reading one (changed, empty, unset, back), the value is not in the cache, four ways of listing, a module that reads at import, a Worker;
- `Bun.spawnSync`, `Bun.spawn`, `child_process`, the shell, `Bun.build` not stored, serial and under `--parallel`; a local `Bun.serve` + `fetch` is stored;
- a shared module that reads at import, in serial, `--isolate`, `--parallel`, `--isolate=modules` and `--parallel --no-isolate`; handing on without `--isolate` and not with it; an edit to a test file still runs that file alone; a spawn keeps later files from being stored; preload reads (file and variable) in three modes;
- `cacheInputs` (ten changes), `cacheExclude` (serial and parallel), validation of both;
- the exact text of a list; seven damaged lists; `--watch` with an edit to a fixture, twice.

#### Not done, not verified

- Windows and macOS were compiled (`bun run rust:check-all`, 12 targets) and not run. On Windows the names of environment variables are not case-insensitive here (`env_state` looks the name up as it was read), `uv_dispatch` / `uv_open` have the hooks but never ran, and `Bun.mmap` does not exist. On macOS the `clonefile` path of `fs.cp` (not stored) never ran.
- No audit at the system-call level that the hooks see every read (R12).
- The recorder is not inherited by a child that is Bun; files with a computed `import()` stay uncacheable; no in-file opt-out; `--changed` and `--since-last-run` do not read the lists (§10).
- The test fixtures of this repository's own suites (`test/node_modules`) are not installed in this worktree: `test/js/bun/glob/scan.test.ts` and `test/js/node/process/process.test.js` could not be loaded, before or after the change.
- `process.env` as a `Proxy` was tested for the behaviours in "process.env behaves as it does without the cache" only (R15).

#### After phase 5: `--isolate=modules`, and the variables of a shell session

- **Bug: with `--isolate=modules` every file depended on the whole environment.** In that mode the files share one global, and before each file `VirtualMachine::enter_module_graph_for_test_isolation` calls `restoreGlobals()` (`src/js/internal/test/globals.ts`), which on its first call takes a snapshot of `process.env` with `Object.getOwnPropertyNames(process.env)` and on later calls lists it again and reads every variable to put back what a file changed. Under `--cache` `process.env` is the recording proxy, so the `ownKeys` trap recorded "the variables were listed" for every file. Fix: `bun_sys::test_inputs::env_is_read_by_bun(true)` around that one call; `test_inputs::env` records nothing while it is set. The flag is process-wide, so a `Worker` that reads its own copy of the environment during those microseconds is not recorded; its copy was made by listing the parent's, which already is. Tested in four modes: trivial files have empty lists and hit when unrelated variables change, and a file that does list the variables under `--isolate=modules` still depends on all of them.
- **Decided: the variables that a shell or terminal sets per session are not part of "the whole environment"** (`VOLATILE_ENV`): `_`, `PWD`, `OLDPWD`, `SHLVL`, `COLUMNS`, `LINES`, `WINDOWID`, `WINDOW`, `STY`, `TMUX`, `TMUX_PANE`, `TERM_SESSION_ID`, `ITERM_SESSION_ID`, `KITTY_WINDOW_ID`, `KITTY_PID`, `KITTY_LISTEN_ON`, `WEZTERM_PANE`, `WEZTERM_UNIX_SOCKET`, `ALACRITTY_WINDOW_ID`, `ALACRITTY_SOCKET`, `WT_SESSION`, `VTE_VERSION`, `GPG_TTY`, `SSH_TTY`, `SSH_CLIENT`, `SSH_CONNECTION`, `SSH_AUTH_SOCK`, `XDG_SESSION_ID`, `INVOCATION_ID`, `JOURNAL_STREAM`, and the fourteen of decision 36. A file that lists the environment (`{ ...process.env }` to pass it to something, the `debug` package) would otherwise miss in every new terminal, after every `cd` (`OLDPWD`) and when a window is resized. The risk is a test whose result depends on one of them *through* a listing (`Object.entries(process.env)` and then a look at `COLUMNS`): not seen. A read by name (`process.env.COLUMNS`) in a file that does not list the environment is still an input of its own (tested). In a file that lists it, it is not: `Object.keys()`, a spread and `for…in` go through the proxy's `ownKeys` and then its `getOwnPropertyDescriptor` and `get` for every name, so a read by name cannot be told from the listing, and keeping the names would bring every volatile variable back. `PWD` is left out for the same reason that no absolute path is in a key: a checkout elsewhere is the same project. `TERM`, `COLORTERM`, `HOME`, `PATH`, `USER`, `SHELL` and `TMPDIR` are not volatile and stay in the hash.

- **Bug (a false hit): a module that an earlier test file of the same process had loaded was not on the list of a later one, with `--isolate`, `--parallel` and `--isolate=modules`.** Two test files each load `src/hidden.ts` in a way the scan cannot see (`createRequire(import.meta.url)(["./src/", "hidden.ts"].join(""))`). After an edit to `src/hidden.ts` that fails both, the first file ran and the second was a hit. The same held for what a preload loads out of the scan's sight: only the first file of a process had it.
  - *Root cause.* Isolated files have a module registry each (a new global with `--isolate`, a new module graph with `--isolate=modules`), but the transpiled source of a module is shared by the files of a process: `IsolatedModuleCache` (`clientData->isolationSourceProviderCache`, on while `VirtualMachine::use_isolation_source_provider_cache()`) keeps the `Zig::SourceProvider` by module key. `fetchESMSourceCode` and `requireFromIsolatedModuleCache` (`ModuleLoader.cpp`) look there before they call `Bun__transpileFile`, and the two hooks of phase 5 are inside the transpile. So the hook ran for the first file that loaded a module and for no later one. Confirmed, not inferred: with `BUN_FEATURE_FLAG_DISABLE_ISOLATION_SOURCE_CACHE=1` the same binary missed both files in both modes. What the cache holds (`isTagCacheable`): JavaScript and TypeScript as ESM or CommonJS, and text (the build before the fix failed the text tests the same way). JSON, TOML, the `file` loader and WebAssembly are not kept there and went through the transpile hook for every file, before and after (tested). `.node` addons were a gap of their own that predates this: `require()` of a key that ends in `.node` takes a fast path to `process.dlopen` that does not reach the transpile hook, for the first file as for the others, so an addon below the project and outside `node_modules` was on no list. Fixed since, see "Native addons" below. The other caches between a module and a realm do not skip the hook: the runtime transpiler cache on disk is consulted inside the transpile, after the hook; bytecode / `--aot` bypasses the result cache; `require.cache` and the ESM registry belong to one global or module graph, so they are empty for each isolated file. The entry point is never served from the cache (`Bun__VM__isMainModule`); a preload can be.
  - *Fix.* `IsolatedModuleCache::lookup` calls `Bun__TestInputs__recordModule(key)` when it finds a provider that was made from a file (not from a plugin's text), which strips the query of the key and calls `test_inputs::module`. Every reader of that cache goes through `lookup`, so a module is recorded for the file it is served to whichever path asked. Without `--cache` the cost is one load of `RECORDING` per cache hit (decision 38); nothing was added to a run that is not `bun test --isolate`. Builtins in that cache have keys that are not absolute paths, and `node_modules` is dropped, both by the existing rules of the recorder.
  - *Cost* (release builds, the commit before against the fix, fixture A of "Measured" below: 500 test files, 2,001 sources, each file imports one module that all share; median of 7 runs, interleaved, load average 8, milliseconds, before / after). `--isolate`: no cache 362 / 361, `--cache` cold 476 / 494, warm 53 / 38. `--parallel`: 396 / 399, 517 / 523, 53 / 48. Without isolation: 274 / 277, 387 / 385, 52 / 49. The differences are within what two runs of one binary give on this machine; with `--isolate --cache` the 499 extra records of the shared module are in there.
  - *Format.* A list written before the fix may lack modules, and nothing in it says so: `RECORD_FORMAT` is now `bun-test-cache-inputs 2`, a list of format 1 is a miss ("the list of what it read is not valid") and is written again. Keys and entries are unchanged.
  - *Without isolation* nothing changes, and the fix does not reach it: there the later file gets the module from the registry of the shared global, so no fetch and no lookup happen at all. The gap of decision 19 stays as documented. Closing it would mean handing on, to later files, the modules that an earlier file loaded outside its own static closure (not the test file itself, so that an edit to one test file still runs that file alone); the coordinator knows the closure and the worker does not, so it is a change to the list protocol. Open decision, not done.
  - *Tests* (`test-cache-inputs.test.ts`, 18): three test files load the same hidden thing, all three must miss after it changes. Per loader under `--isolate`: `import()` of TypeScript, of TypeScript with a query and of `.mjs`, `require()` of TypeScript and of `.cjs`, JSON both ways, TOML, text both ways, a file that no loader reads, WebAssembly; the `createRequire()` case that fails every file, and a module that the preload loads with `createRequire()`, each under `--isolate`, `--parallel=2` and `--isolate=modules`. `import()` is called through `new Function("p", "return import(p)")`: a file whose source has a computed `import()` is not cacheable (§4.1). On the release build before the fix 13 of the 18 fail (everything but JSON, TOML, the `file` loader and WebAssembly, which that build already recorded); the damaged-list test now writes format 1 into a list. The 3,000-inputs test got a 30 s limit: beside 18 more concurrent tests it ran into the default 5 s on the debug build every time.

- **Native addons (`.node`): the file is an input; loading one does not keep a result from being stored (decision 31).**
  - *The gap.* A test file that loads `native/addon.node` from the project was a hit after the addon was rebuilt, unless a `require()` named it with a constant path: the release build before the fix fails 16 of the 20 new tests and passes the four of the constant path.
  - *Code path, traced.* `require(id)` is `overridableRequire` (`src/js/builtins/CommonJS.ts`): after `$resolveSync`, an `id` whose path ends in `.node` goes to `internalRequire`, which calls `process.dlopen(module, filename)` and puts the module into the require cache of the global (`$requireMap`), and into that of the `Bun.ModuleGraph` when the requirer belongs to one. `Module._extensions[".node"]` is the same host function (`jsLoaderNode` is `Process_functionDlopen`, `JSCommonJSExtensions.cpp`). `import` of a `.node` file is refused (`ZigGlobalObject.cpp`, and `L::Napi` in `jsc_hooks.rs`). So every way to load an addon ends in `Process_functionDlopen` (`BunProcess.cpp`), and none passes the module loader's transpile or `IsolatedModuleCache`.
  - *Fix.* `Process_functionDlopen` calls `Bun__TestInputs__recordAddon(filename)` once the name is final (after `file:` URLs and the files of a compiled executable are resolved, before the library is opened), under `if (TestInputs::isRecording())`. It records the path as a `read` input (`test_inputs::file`), so the usual rules apply: only below the project root, not in `node_modules` (an installed addon is covered by the lockfile), hashed by content. It is recorded before the open, so a file that cannot be loaded is an input too: the test that expects the failure runs again when the file changes. Without `--cache` the cost is one load of `RECORDING` and a branch per `dlopen`, in `bun test` or not.
  - *Per realm.* With `--isolate` and `--parallel` each test file has a new global and so an empty `$requireMap`: `process.dlopen` is called again for each file (the library is already mapped; its registration runs again), and the hook with it. Without isolation and with `--isolate=modules` the global is shared, `internalRequire` answers a later file from `$requireMap` and nothing native is called: there the addon is on the later file's list only because what was read is handed on in those modes (decision 19; it is recorded as a file read, not as a module, for that reason). If `--isolate=modules` ever stops handing on (the open question below), the cached branch of `internalRequire` needs a hook of its own. A constant `require("./native/addon.node")` is also followed by the scan, which hashes the file into the key of the test file like any import; the run-time record is what covers a computed path, `createRequire()` and `process.dlopen()`.
  - *What is not covered.* What the addon itself reads (files, variables through `getenv`) passes no hook, as before: documented as not tracked, with `cacheInputs`, `cacheEnv` and `cacheExclude` as the ways out. A library that `bun:ffi` opens was not recorded by this change; it is by the next one. Windows and macOS were compiled, not run.
  - *Tests* (`test-cache-inputs.test.ts`, 20): a file that `process.dlopen()` or a computed `require()` cannot load, two test files, in four modes: stored, hit, both miss with the file named after it changes. A real addon, compiled by the test with `cc` from a three-line C file that needs no header (skipped when there is no `cc`, and on Windows): the same four modes for both ways of loading; and a `require()` of a constant path in four modes. No prebuilt addon exists in the test tree that loads without `node-gyp` and the packages of `test/node_modules`.

- **`bun:ffi`: a library that `dlopen()` opens by a path is an input; a test file that calls `cc()` is not stored (decisions 32 and 33).**
  - *The gap.* `dlopen()` of `bun:ffi` is `FFI::dlopen` (`src/runtime/ffi/ffi_body.rs`), which calls `bun_sys::DynLib::open` and passes neither the module loader nor `Process_functionDlopen`: a test file that opens `native/lib.so` from the project was a hit after the library was rebuilt. The release build before the change fails the eight new tests about it and passes the one of the system library.
  - *What `FFI::dlopen` opens.* First the name as it was given (after `normalizePath` in `src/js/bun/ffi.ts` has turned a `file:` URL or a `BunFile` into a path, and after a file embedded in a compiled executable was extracted). If that fails, the name below the top-level directory (`resolve_keeping_sep(&[top_level_dir, name])`). `linkSymbols()` takes pointers and opens nothing.
  - *Fix.* Before the first open, a name that has a path separator is recorded with `test_inputs::file(name, Read)`: the system's loader takes such a name as a path (relative to the working directory, which is what `record_file` resolves it against). Before the second open, the path below the top-level directory is recorded whatever the name was. Both before the open, as for an addon: a file that cannot be opened is an input of the test that expects the failure. The same function as for addons and every other file (`test_inputs::file`), so the same rules: below the project root, not in `node_modules`, hashed by content in the second-level key, `native/lib.so changed` as the reason of the miss. No stored format and no key changes.
  - *A bare name* (`dlopen("libc.so.6", …)`, `dlopen("libsqlite3.so", …)`) is searched for by the loader (`DT_RUNPATH`, `LD_LIBRARY_PATH`, the loader's cache, the default directories; the search order of `LoadLibrary` on Windows). When it finds one, nothing is recorded (decision 32): what it finds is outside the project root in all but contrived setups (an `LD_LIBRARY_PATH` that points into the project), so `record_file` would drop it anyway, and asking for the path is not portable (`dlinfo(RTLD_DI_LINKMAP)` on glibc, `_dyld_image_name` by index on macOS, `GetModuleFileName` on Windows) for an answer that would be thrown away. It is system state, like the Bun version's own libraries. `LD_LIBRARY_PATH` and its kin are not tracked either. When the loader finds none, the second open is of a file below the top-level directory, and that one is recorded.
  - *`cc()`: not stored.* `cc({ source })` hands the paths to TinyCC (`tcc_add_file`), which opens them, every header that they `#include` (searched in the directory of the source, `include`, the system directories, `C_INCLUDE_PATH`) and the libraries of `library` (searched in `LIBRARY_PATH` and the system directories), all inside the vendored compiler. Recording the `source` paths would be three lines, but the headers are the half that matters: a test of `native/add.c` that includes `native/add.h` would be a hit after `add.h` changed, and R4 says a doubtful case is not cached. TinyCC knows the list (`target_deps`, filled when `-MD` is given) but has no public call to read it without writing an output file; reaching into `TCCState` from Rust for it was not thought clean. So `FFI::cc` sets `untracked::CC` (after the checks that refuse `cc()` altogether, before anything is compiled) and the file is `nostore` with "it compiled C with cc() of bun:ffi". The price is the one of decision 24: without `--isolate`, and with `--isolate=modules`, the files that run after it in the same process are not stored either. Unlike addons (decision 31), no project that was measured has `cc()` in the import closure of most of its test files; if one turns up, the way to go is the dependency list of TinyCC.
  - *Cost when the cache is off.* `dlopen`: one load of `RECORDING` before the first open (the scan of the name for a separator is behind it), and a second one only on the path where the first open has failed. `cc`: one load of `RECORDING`. Next to a `dlopen(3)` or a C compilation neither can be measured, and neither was.
  - *Tests* (`test-cache-inputs.test.ts`, 8 and 1): a file that `dlopen()` cannot open (stored, hit, miss with the file named, the other test file stays a hit); a real library compiled by the test with `cc -shared` from a one-line C file (skipped without a `cc`, and on Windows), two test files in four modes; the same library opened by `./native/lib.so` and by a bare name that only the working directory has; `libc.so.6` by name on Linux, stored and a hit, also after a file of that name appears in the project. `cc()` is one more row of the "is not stored" table (`--isolate` and `--parallel`), left out under ASAN, where the existing `cc()` tests are skipped too, and on Windows.
  - *Not run.* macOS and Windows: `rust:check-all` compiles them. The embedded-library path of a compiled executable (it never runs under `bun test`).
- **Bug (a false hit): with `--isolate=modules`, a module that the loader of the shared global had loaded for an earlier test file was not on the list of a later one (decision 39).** Three test files each do `new Function("p", "return import(p)")(import.meta.dir + "/src/hidden.ts")`. After an edit to `src/hidden.ts` that fails all three, the first file ran and the other two were hits; with `--parallel=2 --isolate=modules`, the second file of one worker was. The same with `(0, eval)("p => import(p)")`, and with the idiom inside a CommonJS package of `node_modules` (how a package keeps a bundler from rewriting its `import()`). With `--isolate` and with `--parallel` alone the three were misses, before and after.
  - *Root cause.* A test file's module graph is a `Bun.ModuleGraph` (`Bun__TestFile__enterModuleGraph`, `ModuleGraph.cpp`): a `JSModuleLoader` of its own over an *overlay*, a lexical environment whose `@moduleLoader` slot is what `import()` compiles to a lookup of. Only code whose scope chain has the overlay finds that loader: the graph's modules and the wrappers of its CommonJS modules. A function made by `new Function()` or by an indirect eval has the global scope, whoever called it, so its `import()` finds the `@moduleLoader` of the global and `GlobalObject::moduleLoaderImportModule` is called with `globalObject->moduleLoader()` (`moduleGraphOfLoader()` is null). The module, and every module that it imports or requires in turn (their `import.meta` and their `JSCommonJSModule` have no graph, so `fetchESMSourceCode` and `fetchCommonJSModule` get `graph == nullptr` too), goes into the registry and the require map of the global. Nothing empties those between two files in this mode (`Bun__TestFile__leaveModuleGraph` disposes of the file's graph only). So the second file's `import()` is answered from the registry: no fetch, no transpile, no `IsolatedModuleCache::lookup`, and none of the three hooks that record a module runs.
  - *This is upstream's behaviour, and it is a hole in `--isolate=modules` itself.* A `console.log` in `src/hidden.ts` prints once for the three files with `--isolate=modules` and three times with `--isolate`, with this branch without `--cache` and with upstream's canary `1.4.6-canary.1+97931a5cd` alike: the module is evaluated once, and its state is shared by the files of the process, which is what the mode says it prevents for modules. Not fixed here: the cache has to be right for the runtime as it is. If upstream makes such an `import()` use the running file's loader, the load is recorded per file by the hooks that exist and the hook below never fires.
  - *Fix.* `recordModuleOfSharedLoader` (`ModuleLoader.cpp`), at the top of `fetchESMSourceCode`, `fetchCommonJSModule` and `fetchCommonJSModuleNonBuiltin`: when the fetch is for the loader of the global (`graph` is null) while a test file's module graph is entered (`testFileModuleGraph()`), `Bun__TestInputs__recordSharedModule` records the key's path with `test_inputs::file(path, Read)`. As a file that was read and not as a module, for the reason an addon is (decision 31): in this mode what was read is handed on to every later file of the process (`InputTracker { shared }`, decision 19) and a module is not. At the check a file and a module are the same thing (the path, its contents), and a path that is both is listed once. The file that caused the load has it both ways.
  - *Why this one of the three that were considered.* (a) "A test file whose code calls `import()` through the loader of the global is not stored" (a bit of `untracked`, handed on like `SPAWN`): sound, but it stops the storing of every file after the first one that does it in a process, for good, where naming the module costs a miss only when that module changes; and a package that hides its `import()` this way is common enough (it is how CommonJS output keeps a real `import()`). (b) Handing on every module load in this mode: an edit to one test file would run every file after it, which is what decision 19 refuses. (c) Chosen: hand on exactly the loads that outlive the file. What it costs in hits: a later file of the same process that never touches the module runs again when the module changes (it could have observed it; the cache cannot know that it did not), as for a file that an earlier file read.
  - *Cost when the cache is off.* One test of `graph` for null per fetch, and behind it one load of `RECORDING` when it is null (every fetch of a run without `--isolate=modules`); the call into Rust and the look at `testFileModuleGraph()` are behind both. Not measured.
  - *Tests* (`test-cache-inputs.test.ts`, 10): `import()` in `new Function()`, in an indirect eval and in `new Function()` of a CommonJS package of `node_modules`; a module that the module loaded so imports, and one that it requires; each under `--isolate=modules` and `--parallel=2 --isolate=modules`; three test files, all three must miss and fail after the change. The release build before the fix fails all 10 (the files after the first of a process are hits).
  - *Not covered.* A module that the loader of the global loads when no test file's graph is entered. A module of `node_modules` loaded this way (dropped by the recorder like every file there; the lockfile stands for it). The sibling upstream proposal `bun test --reuse` does not have this hole: it records each resolution (`VirtualMachine::resolve_maybe_needs_trailing_slash` → `test_input_recorder::will_resolve`), and a later file's `import()` is resolved again although the module is not fetched again.

- **Open question: what `--isolate=modules` hands on (measured; recommendation: leave it).** Today that mode is treated like a run without isolation for what was read: files, variables and the "cannot be followed" bits of the earlier files of a process are on the list of each later one.
  - *What survives between two files in that mode, from the code* (`VirtualMachine::swap_global_for_test_isolation`, `enter_module_graph_for_test_isolation`, `src/js/internal/test/globals.ts`). Not surviving: user modules and packages (each file has a module graph, every module is evaluated again, also the preloads; but see the next bullet but one for what the loader of the global itself loads), module mocks, the DOM window, timers, sockets, servers, subprocesses and watchers (closed), properties of `globalThis`, of the objects stored on it and of every function and prototype reachable from them (`restoreGlobals()`), `process.env` (put back to its state at start, with the side effects of `TZ`, `NODE_TLS_REJECT_UNAUTHORIZED` and the proxy variables), listeners on `process`. Surviving: the built-in modules and whatever they remember (`node:util` reads `NODE_DEBUG` once, `Module.globalPaths` is made from `NODE_PATH` and `HOME` by `_initPaths()` and stays on the shared `node:module`); the exports of a built-in module that a test replaced; properties of `process` and `Bun` that begin with `_` or are skipped by the restore (`stdin`, `sql`, `redis`, `s3`, …); objects below the first level of a global that is not a function or a prototype (`process.versions.x = …`); the DOM package itself, which is loaded once into the shared global; native addons, loaded once per process with their own static state; the transpiled sources (`IsolatedModuleCache`, recorded per file since the fix above); files on disk.
  - *Which earlier reads can then still reach a later file.* (1) A read that a built-in module does once and remembers. Of the variables that `src/js` reads that way, all but `HOME` / `USERPROFILE` begin with `NODE_` or `BUN_`, are `FORCE_COLOR`, or are the proxy variables: those are in every key (§4.5). Checked by a search of `src/js` for `process.env` and `Bun.env`, not by an audit of what each built-in remembers. (2) A native addon: the later file gets it from the require cache with no call that the recorder sees. (3) Test code that parks a value on purpose where the restore does not reach (the export of a built-in module, `process._x`, a nested object of a global). Such a suite depends on the order of its files, and with `--parallel` on which worker ran what. Not reaching: a read by a user module or a package, at import or lazily, since the module and its memory are gone with the file; a variable that an earlier file changed; a child that an earlier file spawned (its effect is on disk or in modules that are gone, as with `--isolate`).
  - *Conclusion on soundness.* Not sound as a whole; sound for the reads of user modules and packages, and for the spawn / shell / build / copy / too-many bits, provided that (1) is closed by putting the remaining names into the key after an audit, (2) by a hook in the cached branch of `internalRequire`, and (3) is accepted as R5 already accepts state that leaks between files.
  - *Measured* on a large project: one sub-project with 143 test files (a DOM environment, one preload, `--parallel=14 --isolate=modules`), release build, every run through the project's own runner. Method: one cold run of the suite, then every file alone with an empty cache (same flags, so the same key), and the two sets of lists compared: what is on a file's list in the suite and not on its own is handed on.
    - All 143 files are stored, in the suite and alone: no file is kept from the cache by a bit that was handed on (no file of that suite spawns, runs the shell or loads an addon).
    - The suite's lists have 1,013 entries, the files' own lists 753; 301 entries on 64 of the 143 lists are handed on (223 variables, 60 `stat`, 12 `read`, 6 "all variables"). 79 lists have nothing handed on. Per list: 9 own entries in the median, at most 13 handed on.
    - What is handed on comes from three sources: one file that lists the environment, asks about ten paths and reads two files (its 13 inputs are on 7 lists), one variable that 5 files read themselves and that is on 24 lists, and eight more variables that are on 15 to 37 lists more than read them. The preload's reads are each file's own: the preload is evaluated for every file.
    - Reruns, each from the same warm cache: an unrelated variable added to the environment runs 7 files (own lists: 1); the variable of the 5 files changed runs 31 (own: 6, the five and the file that lists the environment); a probed file created runs 7 (own: 1).
    - Three runs in a row on a warm cache: 143 hits each, no miss. Which worker ran which file does not matter for a lookup: it checks the list as it was stored. It matters for what is stored: three cold runs gave 301, 306 and 298 handed-on entries, 7 to 10 of the 143 lists differed between two of them, and the variable above was on 24, 29 and 28 lists. So how many files a change runs depends on the run that stored them, and a miss can name an input that the file never reads.
  - *Recommendation: leave it.* In the measured suite the price is small (no file unstored, at most 25 files too many for a variable that rarely changes) and the change would trade a sound over-approximation for the residual channels (1) to (3). It becomes worth doing for a suite in which one file per worker spawns a child or runs the shell: there every later file of the worker is unstored today. The change would then be: `InputTracker.shared` false for `--isolate=modules`, the names of (1) in the key, the hook of (2), and a format bump of the list. The explanations of §5.5 would also stop naming inputs that a file does not read.

- **Tests added after phase 5.** `test-cache.test.ts`: twelve natively read variables change every key and the miss names the variable; eleven kinds of change named by the miss line (a module, the test file, `package.json`, the lockfile, a preload and what it imports, a file of `cacheInputs` changed and added, `.env`, a new `.env.local`, a new `tsconfig.json`), flags / a variable set and unset / bunfig, "and N more", a snapshot file, the stale case of §5.5, the two isolation modes kept apart, the text of a parts file, `--clear-cache` removing the new files and counting only results; the block of `(cached)` lines is the same with `--isolate` and with `--parallel=2`, with hits and misses mixed and with every file cached, and is absent with `--dots`, `--only-failures` and `AGENT=1`. `test-cache-inputs.test.ts`: the `--isolate=modules` regression in four modes, a listing under `--isolate=modules`, the volatile variables, the variables of `Bun.SQL` per file. Not tested: the 50,000-path cap of the known-files table, the touch that keeps the two new kinds of file from the trim, and two runs writing the table at once.

#### Proposed phase 6: the preload part of a key from what was loaded (not implemented)

**What happens today (confirmed in `global_key`).** For each preload, `file_deps` computes its static import closure and `hash_deps` puts every module of it, with the configuration files above them, into the *global* key, which is the first field of every file key. A preload is typically a setup file that imports the application's bootstrap (database client, schema, configuration, logger). In a project where that closure is some hundreds of source files, a one-line change to any of them changes every key, and every test file runs. That is sound: with a shared global the preload is evaluated once for all files, and with `--isolate` it is evaluated again for each file, so each file really did run with that code loaded. It is also what the user docs say. The debug line of §5.5 now names it (`no entry: preload ./setup.ts changed: src/x.ts`).

**The option.** Under `--isolate` / `--parallel` each test file has its own module registry, and the phase 5 loader hook (`test_inputs::module`) already records every module that is read from a file while the test file runs, including the ones the preload pulls in. So for those modes:

1. Take the preload closures out of the global key. Keep in it only what cannot be observed at run time: the list of preload specifiers (already in the flags) and, for a preload in `node_modules`, the lockfile.
2. Stop filtering preload modules out of a file's list (`preload_modules` in `inputs_of`): every module that was loaded for the file and is not in its own static closure becomes a `read` input with its content hash, as run-time-loaded modules already do.
3. Lookup is unchanged: the list at the file key says which modules were loaded last time, their current hashes make the result key.

A preload module that is loaded for every file is then on every list and still runs every file when it changes. What is gained is everything in the static closure that is *not* loaded when the preload runs: modules behind an `import()` that is only reached on some paths, behind `mock.module()` replacements, in branches of `require()` that were not taken, type-only imports that the scan follows and the runtime drops, and re-exports through a barrel file of which only some bindings are used (ESM still evaluates the whole barrel, so this last gain is smaller than it looks). How much that is depends on the project, and has to be measured on a real one before the work is done: record the loaded set per file (a debug counter is enough) and compare it with the static closure. If the preload imports the application eagerly, the gain is close to nothing.

**Soundness argument.** A module can change the result of a test file only if it is evaluated in that file's realm, or if another module that is evaluated reads its source. The loader hook sees the first; the file hooks see the second. Under `--isolate` nothing is evaluated outside the file's window, so "loaded while the file ran" is exactly "can have affected it". A module that was *not* loaded last time but would be loaded now, because another input changed, is covered the way Go covers it: the changed input is itself on the list or in the key, the file runs, and the list is replaced.

**Risks.**
- The static closure also stands for *resolution*: a new file that shadows an import (`x.ts` next to `x/index.ts`, a new `tsconfig` path) changes what the preload loads without changing any loaded file. Today the scan resolves afresh on every run and the closure hash changes. With the loaded set this needs the configuration files of the loaded modules' directories as inputs, and still misses a shadowing file that appears. The safe variant keeps the *set of resolved paths* of the static closure in the key (a hash of the sorted paths, not of the contents) and moves only the contents to the run-time list: a new or removed module still changes every key, an edit only reaches the files that loaded it.
- Without `--isolate` (and with `--isolate=modules`, where modules are shared) the preload is evaluated once, before or during the first file, and later files load nothing: the loaded set of a later file says nothing about the preload. Those modes must keep today's behaviour, so the key layout would differ by mode (it already includes the isolation flag).
- The hook has to run for every module of every file, whichever cache serves its source. When this was written it did not: the source cache of isolated files skipped it ("After phase 5"), which today costs a redundant input at worst and with the closure out of the key would have been a false hit for every preload. Since the fix there is a test per loader that user code can reach, and for `.node` ("Native addons").
- Lists grow by the loaded part of the preload for every file (hundreds of `read` inputs per file): more to stat on a lookup (one `stat` each, hashes memoized per run) and larger list files. `MAX_INPUTS` (10,000) bounds it.
- Workers: the coordinator filters a worker's list against `preload_modules`; that filter goes away.

**Estimated work.** Two to three days: the key change behind the isolation mode (half a day), the list change and the path-set hash (half a day), a test per loader kind and for the shadowing cases (a day), measuring on a large project before and after, docs. Format bump: key `v6`.

**Measured on a large project (conclusion: phase 6 is not planned).** A project with 568 test files and one preload:

- The static closure of the preload is 651 files. The preload itself loads about 8 of them when it runs.
- That does not help most files: 486 of the 568 test files have more than 600 of those 651 files in their *own* static closure, so their keys change with them whatever the preload part of the key is made of.
- Simulated, phase 6 would spare about 13 % of the test files and about 3 to 4 % of wall time on the commits it affects, and nothing at all for a project that runs with `--isolate=modules`.
- Removing one import edge from the project's preload gave the same gain or more, under today's semantics and with no change to Bun.

So the work (a key layout per isolation mode, a path-set hash, larger lists, and a false hit instead of a redundant input wherever a hook is missing) buys no more than removing one import edge in the project that would need it. The proposal stays here for the record.

#### Measured

**Debug build** (`bun-debug`, with ASAN, 10 to 100 times slower than release), on a 16-core machine that other jobs were loading (load average 11 to 17 during the runs, so the absolute times are worse than the phase 3 table above and only the ratios within one table mean something). Wall time of `bun test`, median of 3, cache directory removed before each cold run.

Fixture A, the phase 3 shape: 500 test files (2 tests each) × 3 modules + 1 shared module = 2,001 sources in 25 directories, one `package.json`, `tsconfig.json` and lockfile; the tests read nothing.

| Run | serial | `--parallel` (16 workers) |
| --- | --- | --- |
| no cache | 16.36 s | 4.40 s |
| `--cache`, empty cache | 17.11 s (+5 %) | 5.28 s (+20 %, +0.9 s) |
| `--cache`, everything cached | 1.11 s | 1.12 s |

Fixture B: the same, and the first test of each file reads 20 of 200 JSON files of 2 KB with `readFileSync`.

| Run | serial | `--parallel` |
| --- | --- | --- |
| no cache | 19.72 s | 6.86 s |
| `--cache`, empty cache | 23.16 s (+17 %) | 8.06 s (+17 %) |
| `--cache`, everything cached | 2.76 s | 1.47 s |

- The scan, the keys and 500 lookups cost about 1.1 s here (0.7 s in phase 3's quieter measurement); each lookup now reads two small files instead of one.
- With `--parallel` every list has the 20 files that its test read: 10,000 `stat`s and 200 hashes add about 0.35 s to an all-hit run (1.47 s against 1.12 s).
- Serial without `--isolate`, the lists are cumulative (decision 19): after the first dozen files every list has all 200 fixtures, close to 100,000 inputs to `stat` over the run, and the all-hit run takes 2.76 s. That is the price of that mode, on top of its lower hit rate.
- Cold, the recorder and the store add 3.4 s to 19.7 s in serial for fixture B (10,000 recorded reads, close to 100,000 inputs stat'ed and written to 500 cumulative lists, 1,000 cache files written); the run was not profiled.

**Release build** (`bun run build:release`, 1.4.6 of this branch), same machine, load average 6 to 8, median of 5:

| Run | A, serial | A, `--parallel` | B, serial | B, `--parallel` |
| --- | --- | --- | --- | --- |
| no cache | 0.27 s | 0.39 s | 0.40 s | 0.71 s |
| `--cache`, empty cache | 0.36 s | 0.48 s | 0.69 s | 0.83 s |
| `--cache`, everything cached | 0.05 s | 0.03 s | 0.19 s | 0.07 s |

- In release the scan, the keys, the lookups and 1,000 cache files cost about 0.09 s for 2,001 sources (A, cold against no cache), and an all-hit run of 500 files takes 30 to 50 ms.
- Checking 20 files per test file adds about 40 ms to an all-hit run (B `--parallel` warm against A).
- The cumulative lists of serial without `--isolate` cost 0.29 s cold and 0.14 s warm on B: the run itself is only 0.4 s, so here that mode pays more for the cache than the tests cost. With real test files the proportion is smaller, but the lists stay as long.
- These test files are trivial. A suite whose files take 100 ms each would show the cache's cost as noise and its saving as nearly the whole run.

**The hooks with the cache off.** Each hook is `if bun_sys::test_inputs::is_recording() { … }` with `is_recording` `#[inline(always)]` over one static `AtomicBool` (in C++, `TestInputs::isRecording()` over the same static, since decision 38; before it, four hooks there called into Rust to find that out); the recording functions are `#[cold]`; `process.env` is the same object as before unless `--cache` was given; nothing allocates or locks on the off path. There is no build of this tree without the hooks to compare with, so the nearest measurement is the release build against the installed Bun 1.4.4 (two versions apart, so this bounds the cost and does not isolate it), best of 5 runs of 300,000 calls, ns per call: `fs.existsSync` 1082 against 1047, `fs.statSync` 1449 against 1432, `fs.readFileSync` 3523 against 3511, `Bun.file(p).size` 1607 against 1579, `process.env.HOME` 1 against 1. The differences (1 to 3 %) are within what two runs of one binary give on this machine. The slice of `node:fs`, `Bun.file`, glob, sqlite, spawn, worker and `process.env` test files named in the phase report ran green with the cache off (debug build).

## 8. Decisions

Made by the user:

1. **Output on a hit:** one compact line per file, Go style (`path/file.test.ts (cached) 12 pass`). Console output of the tests is not replayed.
2. **`--rerun-each N>1`:** bypasses the cache.
3. **Paths in the key:** the test file's path relative to the project root, never the absolute path, so the cache can be shared.
4. **Storage:** `@test@` under Bun's global cache directory, `BUN_TEST_CACHE_DIR` overrides it. A `--clear-cache`-style command comes later (phase 4: `bun test --clear-cache`).
5. **Non-isolated runs** may use the cache; the cross-file leak caveat is documented (R5).
6. **Debug builds** add the executable's size and mtime to the key.

Made in phase 4 by the implementer, for the user to confirm:

7. **Clear command:** `bun test --clear-cache`, the name Jest and Vitest use (`--clearCache`). `bun pm cache rm` already removes the default location with the rest of the install cache, but not a `BUN_TEST_CACHE_DIR`.
8. **`--shard`:** shard first, then look up (§6).
9. **Configuration above the project root is not an input** (§4.6, R11), so that checkouts at different depths share entries.
10. **JUnit needs entries stored by a JUnit run** (§5.2), rather than paying for line numbers in every cached run.
11. **`--dots` prints nothing for a cached file.**
12. **`--hot` bypasses; `--watch` is supported.**

Made in phase 5 by the implementer, for the user to confirm:

13. **Hooks at the JS API, not at the system call** (§7): `NodeFS::dispatch`, `Bun.file()`, the glob walker, the module loader, `Bun.mmap`, the two sqlite opens, and a `Proxy` around `process.env`. A new file API that goes around these has to be hooked, or its reads are not inputs.
14. **Only the project root is in scope**, without `node_modules`, the cache directory and the temporary directory (Go's module-root rule).
15. **A file modified during the run, or in the 100 ms before it (2 s on a file system with whole seconds), keeps the result from being stored.** Go's rule with a shorter margin. So write-then-read inside the project is never cached.
16. **Listing the environment makes every variable an input** (not "not stored").
17. **Child processes, the shell, `Bun.build()` and a native directory copy: not stored. Network, clock, randomness: not tracked, documented.** Network use does not make a file uncacheable.
18. **Two levels, as Go:** the list under the file's key (the last pass wins), results under a key of the list's states (several coexist).
19. **Without `--isolate`, what was read is handed on to every later file of the process; module loads are not** (§7). Safe for data that a shared module reads; costs hit rate; keeps "an edit to one test file runs that file". The stricter alternative (hand on module loads too) closes the `createRequire` leak of R5 at the price of running every file after an edited one.
20. **`cacheInputs` / `cacheExclude`** as the two escape hatches; no in-file directive.
21. **Modification times are not part of an input's state** (Go's `stat` hash has them): entries stay shareable between checkouts.
22. **Files that the scan flags (computed `import()`, `import.meta.glob`, macros) stay uncacheable** although the run-time record could now cover computed imports.

Made by the owner after phase 5:

23. **The write-then-read margin stays at 100 ms** (decision 15), not Go's 2 s: "edit a fixture, run" has to store on that run. The 2 s margin applies only to a file system that keeps whole seconds.
24. **Without `--isolate`, a file that spawns a child keeps blocking the storage of the files after it** in the same process (decision 19, R14). A spawn at test time is handed on like one at import time: telling them apart is not worth a second rule, and `--isolate` / `--parallel` is the mode recommended with the cache.
25. **Module loads are not inherited by later files without `--isolate`** (decision 19 confirmed): an edit to one test file runs that file, at the price of the `createRequire` leak of R5.
26. **The variables that Bun reads natively are always in the key** (§4.5): Redis, S3, the proxies, the certificate paths.

Made after phase 5 by the implementer, for the owner to confirm:

27. **The variables of `Bun.sql` are not added to the always-tracked list**, against the letter of decision 26, because they turned out to be recorded per file already (§4.5).
28. **Exact names for S3 (`S3_*` and `AWS_*` as Bun reads them), not the `AWS_*` prefix.**
29. **Shell-session variables are left out of the whole-environment hash** (`VOLATILE_ENV`, §7). They stay inputs when read by name in a file that does not list the environment.
30. **A miss on a new key is explained from two small records** (§5.5): parts per test file, one known-files table per project and mode; file names are exact only relative to the last store of *any* test file. The line starts with `no entry: `, so that it cannot be taken for a run-time input that changed.
31. **A native addon is an input, and loading one does not keep a result from being stored** (confirmed by the owner). The `.node` file that `process.dlopen()` is asked to open (so also `require()`) is recorded as a file that was read (§7 "Native addons"). The stricter choice, "a test file that loads an addon is not stored" (an addon reads what it will, as a child process does, and R4 says a doubtful case must not be cached), was built first and then dropped for its price: an addon is loaded once per process, so without `--isolate` and with `--isolate=modules` the bit is handed on to every later file, and with full isolation every file that loads the addon is lost. In the large project used for the measurements, 511 of the 602 test files of the server application have a package with a native addon in their static import closure (a password hasher and an image library, reached through the application's bootstrap; counted by a scan of the imports, not by running them): nearly the whole suite would never be stored, for addons that compute and read no file. What an addon reads stays "not tracked, documented", the same standing as the network and `bun:ffi`. Going the other way is one bit in `untracked` set in the same hook.
32. **A library that `dlopen()` of `bun:ffi` opens by a path is an input; one that the system's loader finds by a bare name is not** (§7 "`bun:ffi`"). Recorded like an addon: the path, before the open, as a file that was read. A bare name that the loader resolves is system state outside the project root, and its path is not asked for; the file of that name below the top-level directory, which Bun tries when the loader finds none, is recorded. Opening a library does not keep a result from being stored, for the reasons of decision 31.
33. **A test file that calls `cc()` of `bun:ffi` is not stored.** The alternative, recording the `source` files, leaves out the headers they include and the libraries they link, which TinyCC opens by itself: a false hit after a header changes. Handed on to later files of the process like a spawn (decision 24).
34. **`AWS_SESSION_TOKEN` and `S3_SESSION_TOKEN` are not in the key** (asked for by the owner; §4.5). The access key id, the secret, the region, the endpoint and the bucket stay. No key format bump: only variables that are set are hashed.

After the cache was run on a large project from two kinds of shell (owner's findings):

35. **A file that listed the environment stores a digest per variable, and a miss names the variables** (§5.2, §7 "Storage and lookup"). Seven files of that project missed once with `the environment changed` and nobody could tell which variable it was. The list now has a `var <digest> <name>` line for each variable that the `allenv` state hashes: the name, and the first 8 bytes of the SHA-256 of the value in hex. Never the value (tested, like the `env` state). The digest is short because nothing is decided by it: the `allenv` state, the full hash of every name and value, is still what names the result, so two values with the same 64 bits only cost a name on a miss line (`the environment changed` is printed then). It is also less of the hash than the `env` state already stores for a variable that is read by name; what is new is that it is stored for every variable of the environment and not only for those a test asked for, so a cache directory that is shared lets its readers test a guess of a short value of any of them. About 40 bytes per variable, 4 KB for an environment of 100, only in the lists of files that list the environment. **The list format stays `bun-test-cache-inputs 2`, and no other format changed**: `decode_record` has always ignored a line whose first word it does not know, so a build before this one reads the new list and finds its result, and this build reads a list without `var` lines and says `the environment changed` once. A bump would have made every stored list invalid, so every file of every project would run once, for a line that only `BUN_DEBUG_TEST_CACHE` prints. The names are compared with what the last pass found (the list is the last pass's), which is not always the run the user has in mind.
36. **Fourteen more variables are volatile** (`VOLATILE_ENV`, decision 29), from comparing the names and value hashes (never the values) of the environments of the 40 shells of one desktop session, of the processes of the terminals and of a coding agent, of `bash -c`, `bash -lc`, `bash -ic`, `setsid`, a `systemd-run --user` unit and a new tmux server. Each is an id, a process id, a key, a token or a socket of one session, window, shell or command: `SYSTEMD_EXEC_PID` and `MANAGERPID` (systemd, beside `INVOCATION_ID`); `KITTY_PUBLIC_KEY` (a key per kitty process, beside `KITTY_PID`); `DESKTOP_STARTUP_ID` (startup notification, one per launched program); `I3SOCK`, `GNOME_KEYRING_CONTROL`, `GPG_AGENT_INFO` (sockets of the login session, like `SSH_AUTH_SOCK`; absent in a shell started outside the desktop session); `ATUIN_SESSION`, `ATUIN_HISTORY_ID` (a shell-history tool: one id per shell and one per command); `CLAUDE_CODE_SESSION_ID`, `CLAUDE_CODE_BRIDGE_SESSION_ID`, `CLAUDE_CODE_MESSAGING_SOCKET`, `CLAUDE_CODE_MESSAGING_TOKEN`, `CLAUDE_PID` (a coding agent: per conversation). **Seen to differ and left in the hash, because a test may behave differently with them:** `PATH` (a login shell and an interactive shell add to it), `CLAUDECODE` and `AI_AGENT` (Bun's own reporter reads them), `TERM`, `COLORTERM`, `TERMINFO`, `TERM_PROGRAM`, `XDG_SESSION_TYPE`, `XDG_SESSION_CLASS`, `XDG_DATA_DIRS`, `GIT_EDITOR`, `LS_COLORS`, `HISTCONTROL`, the `NVM_*` and other variables of a shell's start-up files, and the cgroup paths `MEMORY_PRESSURE_WATCH` / `MEMORY_PRESSURE_WRITE`. So a file that lists the environment still misses once between a terminal and an agent's shell, and the miss now says why. No format changed: the `allenv` state of a stored list differs when one of the fourteen was set, which is one miss.
37. **The specifiers that the test runner stands in for are not packages to the scan** (§4.7). In a project without a lockfile every test file that imports `vitest` or `@jest/globals` was skipped with `imports "vitest" and there is no lockfile`, although no file of `node_modules` is loaded for it. The condition is the run's own (`bun_aliases_get`), so it cannot drift from what the loader does; `assert` / `should` of `vitest` count as the package `chai`. An `assert` that a TypeScript file imports from `"vitest"` and never uses is dropped by both parsers: the run does not load `chai` for it and the scan does not note it (checked by hand, not by a test). No format changed: a file that had no key now has one.
38. **With the cache off, a hook costs one load of a flag, in C++ too; and the 0.2 % of instructions that a count found is not the cache's.** A comparison of release builds of this branch and of its base without `--cache` found no difference in time, and two things in the instruction counts (valgrind, user space). (a) *Hooks that did more than load `RECORDING`.* `IsolatedModuleCache::lookup` built a borrowed `BunString` and called into Rust on every hit (14,707 calls and 279,433 instructions in a run of 500 files and 2,000 modules under `--isolate`); `bun:sqlite`, `node:sqlite` and `process.dlopen()` called into Rust per open; every new global called into Rust to learn that `process.env` is not wrapped; `--isolate=modules` stored `ENV_IS_BUNS` twice per file; a `--parallel` worker counted the snapshots twice per file and sent 12 more bytes in every `FileDone`. Now `RECORDING` and `WRAPS_ENV` are exported (`Bun__TestInputs__isRecording`, `Bun__TestInputs__wrapsEnv`) and C++ loads them in place (`TestInputs.h`), the stores are behind `is_recording()`, and `retried`, the snapshot word and the inputs are in `FileDone` only when the worker runs with `--test-worker-inputs`: the coordinator passes that flag exactly when it has a cache, and reads the three exactly then, so the two always agree, and without `--cache` the frame is the one of the base. After: 0 instructions in `Bun__TestInputs__recordModule` in the same run. *Left as they are, because a test of the flag would cost what they cost:* the parser stores one bool when it meets an `import()` or `require()` whose argument is not a string (`has_dynamic_specifier`), and the resolver compares `opts.packages` once per resolution that is not of an entry point; also one `OnceCell::get()` per file and per test in the runner, one increment per retried test and per `toMatchFileSnapshot()`, and at the start of `bun test` five more flags to parse and `TestCache::prepare`. (b) *`bun test ./tests/` over 500 files executed 250,000 instructions more (0.21 %) in most runs of this branch and in none of the base.* All of them are in `JSC::JSGlobalObject::getOwnPropertySlot`, which no change here touches and which is called the same 10,500 times in both (the runner asks 21 times per file whether the global has a property of its own). A `Structure` keeps a filter of the bits of the *addresses* of its property names (`m_seenProperties`); when the address of the name that is asked for has a bit that no property has, the table is not probed. The 19 of those 21 names that are allocated together sit more than 32 MB into the allocator's arena, and whether the filter rules them out is whether the arena's address, which the allocator draws at random, has that bit: 9,500 probes are skipped or none is, 500 instructions per file. Outside valgrind both binaries do both (under a debugger, the base probed in 2 runs of 4 and this branch in 1 of 3); under valgrind the base happened never to (about 30 runs) and this branch in about two of three, with the files named on the command line as well. With those instructions taken out, base, branch before and branch after execute 122.82 M, 122.84 M and 122.83 M (medians of 5; runs of one binary differ by 0.05 M). Nothing to gate. `bun run rust:check-all` was not run for this change: none of it is behind a `cfg`.
39. **With `--isolate=modules`, a module that the loader of the shared global loads is handed on to every later file of the process, as a file that was read** (§7 "After phase 5"). `import()` in code that belongs to no module (`new Function()`, an indirect eval) uses that loader in this mode: the module is evaluated once per process and stays, which is upstream's behaviour and a hole in that mode's isolation, not fixed here. The alternatives, "such a test file is not stored" and "every module load is handed on in this mode", cost more hits (the first stops every later file of the process from being stored, the second is what decision 19 refuses). Over-invalidation is accepted: a later file that does not use the module runs again when it changes. No format changed.
40. **What outlives a test file with `--isolate` is an input of every later file.** The package of a DOM environment (`jsdom`, `happy-dom`) is loaded once per process, into a realm of its own (`lastingRealm` in `TestEnvironment.cpp`). The variables that it reads there, and the modules outside `node_modules` that it loads, were on the list of the first file only: a false hit for the others. They are kept in `State::lasting` of `test_inputs.rs`, and `take()` adds them to each file from then on. The price: `debug`, which jsdom's dependencies use, lists the environment, so after a jsdom file every file of that process depends on all of it. Not covered: a file of the project that such a package reads with `node:fs` while it is loaded.
41. **A file with a DOM environment needs a lockfile.** The environment is a package that no import names, so the scan did not see it.
42. **`process.env` after `SHARE_ENV` is recorded.** A `Worker` with `env: SHARE_ENV` swaps `process.env` for a shared map, and `--isolate` hands that on to the global of the next file. The map was not behind the proxy, so the later files' reads were not seen (a false hit). `createSharedEnvironmentVariablesMap` wraps it now.
43. **More APIs that take a path have a hook** (R12): directory routes of `Bun.serve()`, `certFile`/`keyFile`/`caFile`, `new Bun.Image(path)`, `Bun.FileSystemRouter`, `loadExtension()` of both sqlite modules, `fs.watchFile()`, and the bytes of a source-phase import. HTML routes of `Bun.serve()` run the bundler, `Bun.WebView` and `Bun.cron` start a process: those files are not stored. Found by reading every open, stat and spawn in `src/runtime` and `src/jsc`, not with `strace`.
44. **`NODE_ENV` in a specifier is a computed path to the cache.** Upstream #50979 gives such a specifier the value of `NODE_ENV` in the scan of `--changed`. A test can set another one at run time, and a module that is then looked for and not found is not recorded, so `Contents::Hash` leaves the specifier computed and the file is never cached.
45. **The configuration files of the working directory are in the key of every file**, also of one outside it (`bun test ../other`): upstream now takes the JSX options of that `tsconfig.json` for files that no other one covers. Key format `v6`, with the flags of §4.3.

Still open:

- Whether `BUN_DEBUG_TEST_CACHE` should grow into a user-facing `--cache-explain` that also lists the inputs.
- Phase 6 (§7): whether to measure and build it.
- Decision 33 the other way: recording the sources and the headers of `cc()` from TinyCC's dependency list, so that a test file that compiles C can be stored.
- Whether `--isolate=modules` should stop handing on what earlier files read (§7 "Open question"; recommendation: leave it).

## 9. Risks

- **R1, workspace / `bun link` packages.** Solved for the cache in phase 3 (§4.7): bare imports are resolved and real paths outside `node_modules` are scanned as local source. `--changed` still uses `packages = External` and has the blind spot (upstream #44162). Residual: a package under a directory literally named `node_modules` that is project source is treated as installed, and is covered only by the lockfile.
- **R2, non-literal dynamic imports** create no `ImportRecord`, so they are invisible to the scan. Phase 3 flags them in the parser and makes the file uncacheable (§4.1). Phase 5's runtime module tracking can make them cacheable and catches what the flag cannot see (`createRequire`, `import.meta.resolve`, …).
- **R3, the scan costs time on every run.** It parses every test file and its graph, which is the `--changed` cost, and since phase 3 resolves every bare import instead of marking it external. Measured in §7 (phase 3). With `--changed --cache` the surviving files are scanned twice.
- **R4, false hits are worse than misses.** Every doubtful case (unreadable input, parse failure, unknown flag) must make the file uncacheable, never cached.
- **R5, cross-file leakage without `--isolate`.** A cached file is not re-run, so state it used to leak into later files disappears. Results can differ from an uncached run.
- **R6, mutations at run time:** tests that write into the source tree (inline snapshots, generated fixtures) change their own key after the run. Do not store when `write_inline_snapshots` touched the file. Phase 5 handles the general case.
- **R7, `--aot` / compiled runs** are excluded for now. Supporting them needs the compiled program's identity in the key.
- **R9, `describe.shuffle` without `--seed`.** The seed drawn for it is not in the key. Solved in phase 2 without a parser flag: a file that shuffled under a drawn seed is not stored (`Summary::shuffled`).
- **R10, what is still not an input after phase 5** (each is in the user docs): the network and what servers hold; the clock and randomness; variables read by native code of Bun other than those of §4.5 (found by reading the clients' sources, not by an audit of every `env.get` in the runtime); files that N-API addons and `bun:ffi` libraries read (the `.node` file itself is an input, decision 31, and so is a library that `bun:ffi` opens by a path, decision 32); a library that the system's loader finds by a bare name, and `LD_LIBRARY_PATH`; `S3_SESSION_TOKEN` and `AWS_SESSION_TOKEN` (decision 34); files outside the project root; `node_modules` contents that differ from the lockfile; what `import.meta.resolve()` / `Bun.resolveSync()` find; plugins; a file's `mtime`; `JEST_WORKER_ID`-style variables, which differ per worker while the coordinator's value is the one hashed.
- **R12, a file API without a hook is a false hit.** The hooks are per API family (decision 13). Known not to be hooked: `Bun.build` and the shell (both make the file not stored instead), `fs.watch`, `process.binding`, `Bun.openInEditor`, `Bun.Transpiler` (reads nothing), `Bun.write(dest, …)`'s destination (a write). Not audited: every `node:*` module outside `node:fs` that takes a path (`node:readline`'s history file, `node:tls` certificate options take contents, not paths; `node:worker_threads` goes through the module loader). A system-call-level audit (`strace` of a suite, compared with the lists) would be the way to check, and was not done.
- **R13, the modified-during-the-run rule rests on clocks.** A file system whose clock is behind the system's by more than 100 ms (NFS with a skewed server) can make a file that the test wrote look older than the run, and its state when the test read it is not the state that is stored. Go's 2 s has the same hole further out.
- **R14, handing on without `--isolate` is by process, in run order.** It is sound for reads; it is not for module loads (decision 19), nor for anything else of R5.
- **R15, `process.env` is a `Proxy` under `--cache`.** `util.types.isProxy(process.env)` is true, and code that needs the exotic object itself (structured clone has an allowlist for it) sees a proxy. On Windows it already is one. The tests of `process.env` in `test/js` were run without the cache only.
- **R11, configuration above the project is not tracked** (phase 4, §4.6). The resolver reads `package.json` and `tsconfig.json` up to the filesystem root; the key stops at the project root. A project with no `package.json` or `tsconfig.json` of its own that inherits `"type": "module"`, `paths` or JSX settings from a directory above it gets a false hit when that file changes. The user docs list it under "not tracked". A project root that is wrong has the same effect: the root is the nearest directory with a lockfile, so a stray `yarn.lock` in a home directory makes the home directory the root (then more is hashed, not less), and a monorepo package run from its own directory with no lockfile anywhere stops at that directory.
- **R8, shared caches trust their contents.** With relative keys, an entry written by another checkout or machine is replayed as a pass. That is the point of sharing, but it means the cache directory must be as trusted as the test results themselves. Since phase 5 a list also holds the names of the variables that a test read and an unsalted SHA-256 of each value: a short secret could be guessed by whoever can read a shared cache directory.

## 10. Upstream context, and how to propose this

- **Issue #48254** asks for `--since-last-run`; **issue #49342** asks for a per-file record of the paths each test file reads, stats or lists at run time (`node:fs`, `Bun.file`, `Bun.Glob`; tests that spawn non-Bun children always run) so that `--changed` can see data files. **PR #49350** (preloads as entry points of the `--changed` scan; deleted and renamed imports) declined the recorder because it needs an on-disk store and named the shared-module problem.
- What this branch has that those need:
  - the **recorder** (`src/sys/test_inputs.rs` and its hooks, §7): exactly #49342's list, plus environment variables, sqlite, mmap and run-time module loads, with "spawned a child ⇒ not stored";
  - the **store**: the list per test file, on disk, self-describing (§5.2);
  - the **answer to PR #49350's objection**: per-file lists under `--isolate` / `--parallel`, handing on without (decision 19);
  - preloads as scan entry points (phase 3, the idea of #49350).
- **How `--changed` would read the lists (not done):** today a list is found by the file's key, which needs the scan. `--changed` has the scan already (`ChangedFilesFilter::filter`), so after its backward walk from the changed files it would, for each remaining test file, read the list at the file's key and add the file to the affected set when a changed path is on it (`stat`/`read` inputs are project-relative paths, the same form as git's). No hashing is needed there: git says what changed. A file with no list (never passed under `--cache`) has to be treated as affected, or `--changed` keeps today's behaviour for it. This is a small change, but it makes `--changed` depend on a cache that may be cold or shared, so it should be its own flag or its own PR.
- **How `--since-last-run` would (not done):** it is `--cache` with a different report: run the files whose lookup misses (no list, an input changed, a module or flag changed) plus the files that failed last time, which are exactly the files that have no stored result. `bun test --cache` already runs that set; `--since-last-run` would add "and do not print the cached ones", and would want the key *without* the flags that only select tests.
- **Proposing it.** In three PRs, each useful alone: (1) `ModuleGraphScan` extraction + `--cache` for static inputs (phases 1 to 4), opt-in and marked experimental; (2) the recorder and the two-level store (phase 5), which is what #49342 asks for and can cite it; (3) `--changed` reading the lists, closing #49342, and `--since-last-run` on top, closing #48254. The questions a reviewer will ask first are decisions 13 (why not the system-call layer), 15 (the mtime rule), 19 (no `--isolate`) and the `Proxy` around `process.env` (R15); the measurements are in §7.
