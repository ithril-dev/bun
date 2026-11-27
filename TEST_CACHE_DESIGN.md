# `bun test --cache`: Go-style test result cache

Status: phases 1 to 4 implemented (flags, cache dir, scan, key computation; clean passes are stored and replayed, with and without `--parallel`, under `--watch`, `--shard` and `--changed`, and into JUnit reports; the key covers every input that can be known before a file runs, and a file whose inputs cannot all be named is never cached; unused entries are trimmed and `bun test --clear-cache` removes them all). Phase 5 is not: what a test reads at run time (files, env vars outside the list) is not tracked (§7). Branch `test-cache`.

Code references were last checked against the tree at the merge with upstream main `6d8b00cba6` (Rust nightly 2026-11-14, `bun_test_schedule`, the rewritten `--parallel` coordinator).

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
| `[test] cacheEnv = ["DATABASE_URL", "FEATURE_*"]` | Extra env vars that join the key, by name or glob (`bun_glob`), on top of the built-in list (§4.5). |
| `BUN_DEBUG_TEST_CACHE=1` (testing/debugging hook, all builds) | With caching on, print to stderr `cache dir <dir>`, one `cache key <relative path> <hex or ->` line per test file, and why each file did what it did: `cache skip <path> (<why it has no key>)`, `cache hit <path>`, `cache miss <path> (no entry \| the entry is not valid \| the run would count too many tests)`, `cache store <path>`, `cache nostore <path> (<why>)`; `cache trim <entries removed>` when the run trimmed (§5.4); or, when a flag bypasses the cache (§6), only `cache bypass <flag>`. Nothing is printed when caching is off, and normal output is unchanged. |
| `bun test --clear-cache` | Remove every stored result and exit 0 without running a test, like `go clean -testcache` and Jest's `--clearCache`. Works with or without `--cache`. Prints `Removed N cached test results from <dir>`. |

`TestOptions` has `cache: Option<bool>` (CLI sets `Some`, bunfig fills only `None`), `cache_env: Vec<Box<[u8]>>`, `clear_cache` and `test_worker_records`. A `--parallel` worker ignores `cache`: only the coordinator touches the cache. The coordinator starts its workers with the internal flag `--test-worker-records` when it has a cache, so that every `TestDone` frame carries the structured result of the test (§5.2).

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

`--dots` and `--only-failures` print nothing for cached files (decided again in phase 4: a dot per test of a file that did not run would say that something ran).

With more than 20 passes the summary repeats the lines of skipped/todo tests ("N tests skipped:"). For a cached file those lines are written again from its stored test records (`CommandLineReporter::repeat_cached_test`, which shares `write_test_title` with `print_test_line`), so the lists are as long as the counts say.

## 4. Key derivation

### 4.1 Structure

Each input is hashed with SHA-256 (`bun_sha_hmac::sha::SHA256`; collision resistance matters because a false hit hides a failure, and the cache is meant to be shareable between machines; xxhash64/wyhash are fine for in-memory memoization only). Every field is length-prefixed, so two different input lists cannot produce the same byte stream.

```
global_key = H("bun-test-cache v3"
               , bun version + GIT_SHA
               , os, arch
               , self-exe size + mtime                       [debug builds only]
               , execution flags (§4.3), end
               , bunfig: H(./bunfig.toml or the --config file) or "absent", H(global .bunfig.toml) or "absent"
               , lockfiles: [(name, H(contents))] of the nearest directory that has one, end
               , --tsconfig-override: [(relpath, H or "absent")] of the file and its `extends` chain, end
               , per preload: its dependency record (below), or a marker if it is a file in node_modules, end
               , .env files: (name, H or "absent") for the 8 default names, then for each --env-file, end
               , sorted [(name, value)] of the tracked env vars (§4.5), end)

dependency record of an entry point =
                 its path relative to the project root
               , sorted [(relpath, H(contents))] of its static import closure (itself included)
               , sorted [(relpath, H or "absent")] of the configuration files of that closure (§4.6), end

file_key   = H(global_key
               , dependency record of the test file
               , H(__snapshots__/<file>.snap) or "absent")
```

`"absent"` is a marker no hash can equal, so a file that appears or disappears changes the key. Changing the layout means bumping `KEY_FORMAT` (`v1` → `v2` in phase 3, → `v3` in phase 4 for the project-root bound of §4.6); old entries are simply never looked up again, and the trim removes them.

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

Not detected (phase 5, run-time module tracking): `import.meta.resolve()`, `Bun.resolveSync()`, `createRequire()(x)`, `require` passed around as a value, `mock.module(x)` with a computed name, plugins.

### 4.5 Environment (decided in phase 3)

Hashing every variable would make the cache useless across shells and CI jobs; hashing none is unsafe. So:

- **Always tracked:** `NODE_ENV`, `TZ`, `CI`, `LANG`, `LC_*`, `FORCE_COLOR`, `NO_COLOR`, `NODE_*` (`NODE_PATH`, `NODE_OPTIONS`, …) and `BUN_*`, except `BUN_TEST_CACHE_DIR` and `BUN_DEBUG_TEST_CACHE`, which say where the cache is and not what a test does.
- **User list:** `[test] cacheEnv`, names or globs.
- **Values come from the loader's map** (`vm.transpiler.env`), i.e. the process environment after the `.env` files were applied, so a tracked variable set in `.env` counts with its effective value. A variable that is unset differs from one set to `""`.
- **`.env` files:** all eight names Bun can auto-load (`.env`, `.env.local`, `.env.{development,production,test}`, `.env.{…}.local`) are hashed, present or absent, whatever `NODE_ENV` is, plus every `--env-file` (`Loader::custom_file_names`). This is a superset of what one run loads: a file that appears is seen without re-deriving the loader's rules, at the price of a miss when an unused `.env.production` changes. A variable defined in a `.env` file is therefore tracked through the file even if its name is not in the list.
- **Not tracked until phase 5:** a variable that tests read but that is neither in the built-in list nor in `cacheEnv` nor defined in a `.env` file. The user docs say so.

### 4.6 Configuration files

Per dependency record, not global: for every directory that holds a module of the closure, and every directory above it **up to the project root**, `package.json`, `tsconfig.json` and `jsconfig.json` are hashed when they exist, plus every file in the `extends` chain of those tsconfigs (`Resolver::tsconfig_extends_chain`, which repeats what `load_tsconfig` merges; an extended file that is missing is hashed as absent). So editing `packages/a/tsconfig.json` misses only the test files with a module under `packages/a`. The whole file is hashed, not just `type` / `imports` / `exports` / `paths`: simpler, and a false miss on a `scripts` edit is cheap. `--tsconfig-override` replaces per-directory tsconfigs at run time and is global (above).

The project root (phase 4, `Inputs::project_root`) is the directory of the lockfile (§4.7), or the working directory of the run when no directory from there up has one. A directory that *contains* the project root is never looked at, whether the walk started inside the project or at a module outside it (`../shared/x.ts` stops at `../shared`). The resolver does read further up, so a `package.json` `type` or a `tsconfig.json` above the root that the project relies on is not an input (R11); in exchange the same project checked out at any depth, under any parent, has the same keys.

Bunfig is global: the project file (or `--config`) and the user's `.bunfig.toml`.

### 4.7 Packages, workspaces and links

- **`node_modules`** is represented by the lockfile: `bun.lock`, `bun.lockb`, `package-lock.json`, `yarn.lock`, `pnpm-lock.yaml`, all that exist in the nearest directory (from the project root upward) that has at least one. Contents of `node_modules` are assumed to match it; a package patched by hand without a lockfile change is not seen (documented).
- **Local packages are followed, not hashed by version.** The cache's scan runs the resolver with `Packages::ExternalInNodeModules` (new; `PackagesOption` has the same variant so that `sync_resolver_opts` and worker transpilers keep it): a bare specifier is resolved normally (auto-install disabled) and stays external only if it does not resolve or its real path has a `node_modules` component. A workspace package (`workspace:`), a `bun link`ed package and a package.json `imports` `#name` resolve through a symlink or a map to project source, so they enter the graph like a relative import and their files are hashed. tsconfig `paths` were already followed (#29590).
- `--changed` keeps `Packages::External` and its own scan, so its behaviour is untouched (upstream #44162 is still open for it; switching it to the new mode would fix it).

### 4.2 The scan, and `--changed`

`ModuleGraphScan` (`src/runtime/cli/test/ModuleGraphScan.rs`, §2.1) was pulled out of `ChangedFilesFilter::filter` in phase 1. Since phase 3 the two users run it differently, so **each runs its own**: `--changed` with `Contents::Ignore` over every discovered test file (exactly upstream's scan), the cache with `Contents::Hash` over the files left after `--changed` and `--shard` plus the preload files. `Contents::Hash` hashes contents, follows local packages (§4.7) and fills per-source `Notes` (`untracked`: dynamic specifier / depends on more than source / unresolved import; `package`: the first external package imported). With both flags the files that survive `--changed` are parsed twice; that set is small by construction.

Preloads are entry points of the cache's scan (the idea of upstream PR #49350, see §10), resolved by `find_files_of_preloads`. A preload that resolves into `node_modules` is not scanned: the lockfile stands for it.

### 4.3 Execution flags

`parallel/runner.rs` has `execution_flags(ctx) -> Argv`, which `build_worker_argv` calls:
- `execution_flags`: flags that change what a file does: `--isolate*`, `--timeout`, `--todo`, `--only`, `--concurrent`, `--randomize`/`--seed`, `--rerun-each`, `--retry`, `--max-concurrency`, `-t`, `--preload`, `--define`, `--loader`, `--tsconfig-override`, `--conditions`, `--drop`, `--main-fields`, `--extension-order`, `--feature`, `--preserve-symlinks`, `--smol`, `--no-addons`, `--no-ffi-cc`, `--disallow-code-generation-from-strings`, the CA store flag, `--no-macros`, jsx options, `--environment`, `--globals`, `--react-compiler`, the experimental fetch flags.
- `build_worker_argv` adds the worker-only and presentation flags around them (`--test-worker`, `--config`, `--dots`, `--only-failures`, `--reporter=junit`, `--update-snapshots`, profilers, `--coverage`, the `--aot` flags). Those are either irrelevant to the result or make the run bypass the cache (§6). `--config` is an absolute path; the *contents* of the bunfig files are in the key (§4.1).

The key hashes `execution_flags(ctx)`. A flag added there later for workers is automatically part of the key, so the two lists cannot drift apart. `--preload` values are hashed as typed (and their contents through their dependency records). `--tsconfig-override` is the one value that argument parsing makes absolute, so `global_key` hashes it relative to the project root.

### 4.4 The dependency record is a separate component

What a test file depends on is useful beyond the result cache, so it is kept apart from it:

- **Dependency record** (per test file): the list of `(project-relative path, content hash)` for its static import closure, later extended with the files it read, stat'ed or listed at run time (phase 5) and a flag "spawned a non-Bun child ⇒ always run". This is `TestCache::FileDeps`, produced by `TestCache::file_deps(scan, top_level_dir, test_file)` from a `ModuleGraphScan` (an `Err` says why the graph is not everything the file loads); it knows nothing about flags, Bun versions or results. It also carries the directories of its modules, from which `Inputs::config_files` derives the configuration files (§4.6), and the first external package it imports.
- **Result key**: `H(global_key, dependency record, snapshot file)`, computed by `TestCache::file_key`.
- **Result entry** (phase 2): counts and, later, per-test records, stored under the result key.

When records are persisted (phase 5 needs that for the two-level lookup anyway), they are stored per test file independently of the result entries, e.g. `<root>/deps/<H(relative test path)>`. The same record can then answer "which test files does this changed file affect" without a scan, which is what upstream wants for `--changed` (issue #49342) and `--since-last-run` (issue #48254): compare the recorded hashes with the tree and run the files whose record no longer matches. See §10.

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
  v2/
    trim.txt                 # unix seconds of the last trim
    <hh>/<file_key_hex>      # one entry per (file, key); hh = first 2 hex chars
  v1/                        # entries of the phase 2-3 format: never read, removed by the trim
  deps/<hex>                 # dependency records (§4.4), phase 5
```

`README` and the directories are made by the first store. The temp file is `<entry>.<random>-<ns>.tmp` beside the entry.

An entry is text, one `name value` line each, so it can be read in an editor (`TestCache::Entry::encode` / `decode`):

```
bun-test-cache-entry 2
key <file_key_hex>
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
- `file` (project-relative, for debugging) and `elapsed_ns` (duration of the run that stored it; the `time` of the file's suite in JUnit) are not needed for a hit. Unknown names are ignored, so later phases can add lines (runtime inputs) without a new format.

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

## 6. Interactions

| Feature | Behaviour |
| --- | --- |
| `--changed` | Runs first and narrows the file set. The cache then applies to what is left, with a scan of its own (§4.2). |
| `--shard` | **Shard first, then look up** (decided): `exec` selects the shard from all discovered files before `Cache::begin`, so what a shard holds never depends on what is cached and CI shards do not shift. Keys do not depend on the shard, so entries are reused when the shard layout changes. The cost: a shard whose files are all cached does nothing while another is busy; rebalancing by cache state would need every shard to see the same cache, which CI machines do not. |
| `--parallel` | `exec` calls `replay_hits` before `run_as_coordinator`, which gets only the misses, so `make_schedule` and `k = min(parallel, misses)` need no change; if nothing misses no worker is spawned, and one miss runs in the coordinator's own process as upstream does for one file. `Coordinator::on_file_done` stores through `Cache::store_from_worker` from what the `FileDone` frame says: the nine `Summary` deltas (with `retried` and `shuffled`), `unhandled`, `elapsed_ns`, and a new trailing `u32` of snapshot use (`SnapshotUse::unstorable_since`: bit 0 `toMatchFileSnapshot()` read a file, bit 1 a snapshot was written), plus the test records of the file's `TestDone` frames. A file whose worker died or that was aborted never reaches `on_file_done`. `--parallel` implies `--isolate`, which is in the key: entries are shared with serial `--isolate` runs, not with plain serial ones. |
| `--watch` | Each restart is a normal cached run, so after an edit only the files that depend on it run. A file that is not run is not loaded, so after the run `exec` adds `Cache::inputs()` to the watcher: every module of the scan and every file that a key hashed or looked for (configuration files, lockfiles, bunfig, `.env` files, `.snap` files). A file that does not exist cannot be watched, so one that *appears* is seen by the next run, not by the watcher. `--hot` **bypasses**: it reloads modules inside the process and no test file starts over. |
| `--coverage` | **Bypass** both lookup and store; a cached file has no coverage data. Storing coverage reports is future work (Go does store them). |
| `-u` / `--update-snapshots` | **Bypass** both lookup and store. Snapshot files change during the run, so the key computed earlier is stale. |
| `-t` / `--test-name-pattern` | Part of the key (via `execution_flags`). A file in which no test ran (`pass+skip+todo == 0`: all filtered out by the label, or no test at all) is not stored, so "no tests matched" is never replayed. The `filtered out` count of a stored file is replayed. |
| `--rerun-each N` | N > 1 **bypasses** lookup and store (decided): the flag is used to catch flakiness, like Go's `-count=1` idiom. |
| `--retry N` | Part of the key. A file in which an attempt failed and was run again (`--retry` or `{ retry }`) is not stored: `Summary::retried`, incremented in `Execution` where the retry is decided, and sent in the `FileDone` frame under `--parallel`. |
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

- `--parallel` (§6): lookup in `exec` before the coordinator, store in `Coordinator::on_file_done`. `Cache::after_file` and `Cache::store_from_worker` both build an `Outcome` and share `Cache::store`, which has the store rules once. The `FileDone` frame grew one trailing `u32`; a worker computes it for every file, cache or not (three counter reads).
- Test records (§5.2): `handle_test_completed` builds the `TestCaseReport` when a JUnit reporter is on, when the process has a cache (`reporter.cache`), or in a worker started with `--test-worker-records` (`TestRunner::records_tests`). The serial path hands it to `Cache::record_test`; a worker sends it in `TestDone` and the coordinator keeps it in `Coordinator::test_records` until `FileDone` (until the end of the run only when JUnit is on). Entry format 2, directory `v2/`.
- JUnit and the lists of skipped/todo tests replay from the records (§3, §6). The junit bypass is gone.
- `--watch` (§6): `Cache::inputs()`. `--shard` and `--changed`: no code change, behaviour decided and tested (§6).
- Project-root bound for configuration files (§4.6), key format `v3`.
- Trim, touch on hit, `README`, `bun test --clear-cache` (§5.4).
- Bypasses left (`TestCache::bypass_reason`): `--aot`, `--coverage`, `--update-snapshots`, `--rerun-each` > 1, `--randomize` without a seed, `--hot`, `--inspect*`, `--cpu-prof*` / `--heap-prof*`.
- Tests (`test/cli/test/test-cache.test.ts`): `--parallel` cold / warm / two misses and a hit, entries shared with serial `--isolate`, `--isolate`, `--isolate=modules`, `--parallel=3 --bail=1`, a failing file, a worker that exits mid-file, `--bail` after cached files, snapshot / file snapshot / retry / drawn seed in a worker; four processes on one cache directory; shard membership cold, warm and partly warm; `--changed` with hits and with `--parallel`; `--watch` with an edit to a module (twice, the second time with every file cached before it) and to `tsconfig.json`; JUnit nested, flat and with `--parallel` (same document as the run that stored, modulo times and the property), an entry without lines; the skipped/todo lists with and without workers, `--dots`; a project at two depths under a parent with configuration files, with and without a lockfile; README, trim (interval, age, temp files, `v1/`, foreign files), touch on hit, `--clear-cache`; five more kinds of corrupt entry.
- Not done: no dots for cached files under `--dots` (decided, §3). A JUnit run cannot use entries stored without one (§5.2). The watcher does not see a file that appears. Windows is untested: `--watch` tests are skipped there as upstream's are, and `utimens` / `rmdir` on the cache directory have not run on it. The overhead table above was not measured again; per hit there is now one `stat`, and per test one `TestCaseReport` plus a line in the entry.

### Phase 5: runtime input tracking (Go `testlog`)

- While a file runs (cache on, miss), record:
  - files opened or read, their stat results and directory listings: `node:fs` (`NodeFS::open`, `read_file`, `stat`, `exists`, `readdir` in `src/runtime/node/node_fs.rs`), `Bun.file` reads (`Blob::do_read_file*` in `src/runtime/webcore/Blob.rs`), `Bun.Glob` scans, and modules loaded at runtime that are not in the static closure (`transpile_source_code_inner` in `src/runtime/jsc_hooks.rs`, async path `src/jsc/RuntimeTranspilerStore.rs`);
  - env vars read: `process.env` / `Bun.env` (`src/jsc/bindings/JSEnvironmentVariableMap.cpp` `createEnvironmentVariablesMap`, which today copies values into plain properties, so lookups would need an exotic object or per-key accessors while tracking is on);
  - files outside the project or under `/dev`, `/proc`, and the temp dir: ignored, or the file is marked uncacheable (as Go does with paths it cannot hash).
- Tests that spawn a non-Bun child process cannot be tracked: mark the file "always run" (as upstream issue #49342 proposes) rather than only documenting it.
- What phase 4 left for this, in the code:
  - **One place for the store decision.** `Cache::store(test_file, Outcome)` has every rule. A new "do not store" reason (spawned a non-Bun child, read a path that cannot be hashed) is one more field of `Outcome` and one more row of `reasons`. The serial path fills `Outcome` in `Cache::after_file` from process state; under `--parallel` the state is in the worker, so it has to travel: either as more bits of the trailing `u32` of `FileDone` (today `SnapshotUse::READ_A_FILE | WROTE`; 30 bits are free and the reader gives 0 for a frame that lacks the field), or, for the list of runtime inputs itself, as a new string field at the end of `FileDone` or a new frame kind sent ahead of it, like `RefusedChange`. `Frame::str` truncates above 64 MB; a truncated input list must make the file unstorable, not cached with fewer inputs.
  - **Workers do not know about the cache** except through `--test-worker-records`. Tracking has to be switched on in workers the same way: a second internal flag (or widen this one), set by `build_worker_argv(ctx, stores_results)`. `reporter.cache` is `None` in a worker, so worker-side tracking code cannot hang off `Cache`.
  - **The entry can take new lines without a format bump** (`input <kind> <path> <hash>`), but the two-level lookup changes what a hit *is*: `Cache::lookup` must re-hash the listed inputs before `replay_hits` counts the file. `Inputs::file` already caches one hash per path per run and can be kept alive for that (today `Cache::begin` drops `Inputs` after taking its paths for the watcher).
  - **`fd 3` is writable from test code**, so everything in `FileDone` / `TestDone` can be forged by a test. That was already true of the counts; with runtime inputs it also means a test can hide an input. Not a new trust boundary (the test could also just not read the file), but the entry must never be *more* trusted than the frames.
  - **Trim and clear only know entries** (`sweep`: `v<digits>/<hh>/<64 hex>`). Whatever phase 5 adds to the directory (`deps/`) needs its own rule there, or it is never removed.
  - **`--watch`** takes its list from `Cache::inputs()`. Runtime inputs of cached files have to be added there, or an edit to a fixture that only a cached file reads will not start a run.
  - **`--isolate` is implied by `--parallel`** and is in the key. If run-time tracking uses per-file state in the VM (an exotic `process.env`, a read log), check that it is reset where the worker swaps globals (`run_files` in `parallel/runner.rs`) and in `run_all_tests`.
- The recorded inputs extend the file's dependency record (§4.4), stored on disk per test file.
- Two-level key, as in Go: the entry stored at `file_key` holds the list of runtime inputs plus `H(file_key, current values of those inputs)`. On lookup, re-stat or re-hash each listed input, recompute, and compare. If they differ, it is a miss.
- Spawning subprocesses, network use, and `Bun.plugin` calls from preloads: documented as not tracked (Go doesn't track network either). Optionally mark a file that called `Bun.spawn` uncacheable.
- Tests: a fixture read with `fs.readFileSync` is edited and the file misses. A `process.env.FOO` read: changing `FOO` misses, changing an unrelated var hits. A computed `import()` of a local file (now cacheable): editing that file misses.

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

Still open:

- Whether `BUN_DEBUG_TEST_CACHE` should grow into a user-facing `--cache-explain` that also lists the inputs.

## 9. Risks

- **R1, workspace / `bun link` packages.** Solved for the cache in phase 3 (§4.7): bare imports are resolved and real paths outside `node_modules` are scanned as local source. `--changed` still uses `packages = External` and has the blind spot (upstream #44162). Residual: a package under a directory literally named `node_modules` that is project source is treated as installed, and is covered only by the lockfile.
- **R2, non-literal dynamic imports** create no `ImportRecord`, so they are invisible to the scan. Phase 3 flags them in the parser and makes the file uncacheable (§4.1). Phase 5's runtime module tracking can make them cacheable and catches what the flag cannot see (`createRequire`, `import.meta.resolve`, …).
- **R3, the scan costs time on every run.** It parses every test file and its graph, which is the `--changed` cost, and since phase 3 resolves every bare import instead of marking it external. Measured in §7 (phase 3). With `--changed --cache` the surviving files are scanned twice.
- **R4, false hits are worse than misses.** Every doubtful case (unreadable input, parse failure, unknown flag) must make the file uncacheable, never cached.
- **R5, cross-file leakage without `--isolate`.** A cached file is not re-run, so state it used to leak into later files disappears. Results can differ from an uncached run.
- **R6, mutations at run time:** tests that write into the source tree (inline snapshots, generated fixtures) change their own key after the run. Do not store when `write_inline_snapshots` touched the file. Phase 5 handles the general case.
- **R7, `--aot` / compiled runs** are excluded for now. Supporting them needs the compiled program's identity in the key.
- **R9, `describe.shuffle` without `--seed`.** The seed drawn for it is not in the key. Solved in phase 2 without a parser flag: a file that shuffled under a drawn seed is not stored (`Summary::shuffled`).
- **R10, what is still not an input after phase 3:** files read at run time, env vars outside the list and `cacheEnv`, `node_modules` contents that differ from the lockfile, modules loaded through APIs the parser flag does not see, the network, the clock, child processes. The user docs list them; the feature stays opt-in and marked experimental until phase 5.
- **R11, configuration above the project is not tracked** (phase 4, §4.6). The resolver reads `package.json` and `tsconfig.json` up to the filesystem root; the key stops at the project root. A project with no `package.json` or `tsconfig.json` of its own that inherits `"type": "module"`, `paths` or JSX settings from a directory above it gets a false hit when that file changes. The user docs list it under "not tracked". A project root that is wrong has the same effect: the root is the nearest directory with a lockfile, so a stray `yarn.lock` in a home directory makes the home directory the root (then more is hashed, not less), and a monorepo package run from its own directory with no lockfile anywhere stops at that directory.
- **R8, shared caches trust their contents.** With relative keys, an entry written by another checkout or machine is replayed as a pass. That is the point of sharing, but it means the cache directory must be as trusted as the test results themselves.

## 10. Upstream context

Not implemented here; recorded so that this design does not diverge from where upstream is going.

- **PR #49350** (open): makes preloads entry points of the `--changed` module-graph scan and keeps deleted/renamed imports in the changed set. When it lands it changes `ChangedFilesFilter::filter`; the entry-point list and the changed set are both on the `--changed` side of the `ModuleGraphScan` split, so the merge should stay local to that file. Phase 3 wants preloads as scan entry points for the same reason.
- **Issue #49342**: record the paths each test file reads, stats or lists at run time (`node:fs`, `Bun.file`, `Bun.Glob`; tests that spawn non-Bun children always run) in a per-file on-disk record. This is phase 5's tracking, stored as the dependency record of §4.4.
- **Issue #48254**: `--since-last-run`. With persisted dependency records it is "run the files whose record no longer matches the tree, plus those that failed last time", with no git involved.

Because of these, the dependency record (static modules now, run-time reads later, with content hashes) is designed as a component that the result cache consumes, not one it owns (§4.4).
