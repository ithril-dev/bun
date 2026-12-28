//! The module graph of a set of test files: the bundler parses every entry
//! point and its transitive local imports (packages are external, so
//! node_modules is not entered) without linking or emitting code, and the
//! graph is copied out of it.
//!
//! `bun test --changed` walks it backward from the changed files, and
//! `bun test --cache` walks it forward from each test file. For the cache
//! the scan also enters the packages that are local sources (a workspace,
//! `bun link`, package.json "imports") and notes what the graph cannot say.

use bun_bundler::mal_prelude::*;

use bun_alloc::Arena;
use bun_bundler::{BundleV2, Transpiler};
use bun_collections::StringHashMap;
use bun_collections::string_hash_map::EntryRef;
use bun_js_parser::ChaiImports;
use bun_jsc::virtual_machine::VirtualMachine;
use bun_sha_hmac::SHA256;
use bun_sys as sys;

use crate::Command;

pub(crate) type ContentHash = [u8; SHA256::DIGEST];

#[derive(Clone, Copy, PartialEq, Eq)]
pub(crate) enum Contents {
    Ignore,
    /// For the cache: hash the contents of every local file, enter the packages outside `node_modules`, and
    /// fill `Notes`.
    Hash,
}

/// Why the graph does not have everything a file loads.
#[derive(Clone, PartialEq, Eq)]
pub(crate) enum Untracked {
    /// `import()`, `require()` or `require.resolve()` of something that is not a string.
    DynamicSpecifier,
    /// A macro or `import.meta.glob()`: what the file becomes depends on more than its text.
    DependsOnMoreThanSource,
    /// The specifier of a local import that was not found.
    Unresolved(Box<[u8]>),
    /// The scan reported an error in the file: what it imports is not known.
    HasErrors,
}

/// What the graph does not say about a file.
#[derive(Clone, Default)]
pub(crate) struct Notes {
    pub(crate) untracked: Option<Untracked>,
    /// The first package it imports that the scan did not enter: only the lockfile says what it is.
    pub(crate) package: Option<Box<[u8]>>,
}

pub(crate) enum Error {
    /// The transpiler that scans could not be set up.
    Init(&'static str),
    Graph(&'static str),
}

pub(crate) struct ModuleGraphScan {
    /// By source index: the absolute path of a local file, `None` for the
    /// slots that are not one (the runtime, virtual modules).
    files: Vec<Option<Box<[u8]>>>,
    /// One file under two `with { type }` loaders is two source indexes; this has the first.
    path_to_index: StringHashMap<u32>,
    /// By source index: the source indexes it imports.
    imports: Vec<Vec<u32>>,
    /// By source index, and empty with `Contents::Ignore`. `None`: not a local file, or it could not be read.
    content_hashes: Vec<Option<ContentHash>>,
    /// By source index, and empty with `Contents::Ignore`.
    notes: Vec<Notes>,
}

impl ModuleGraphScan {
    /// `entry_points` are absolute paths.
    #[optimize(size)]
    pub(crate) fn run(
        ctx: &Command::Context,
        vm: &VirtualMachine,
        entry_points: &[&[u8]],
        contents: Contents,
    ) -> Result<ModuleGraphScan, Error> {
        // Build a dedicated transpiler for scanning. We do not reuse the VM's
        // transpiler because BundleV2.init takes ownership of the allocator and
        // log, and we want the runtime transpiler left untouched for actually
        // executing tests afterward.
        let arena: &'static Arena = crate::cli::cli_arena();
        let log: &'static bun_ast::Log = arena.alloc(bun_ast::Log::new());

        let mut scan_transpiler =
            Transpiler::init(arena, log, ctx.args.clone(), Some(vm.transpiler.get().env))
                .map_err(|err| Error::Init(err.name()))?;
        scan_transpiler.options.target = bun_ast::Target::Bun;
        // Do not follow bare specifiers into node_modules; changes there are not
        // considered local edits.
        scan_transpiler.options.packages = match contents {
            Contents::Ignore => bun_bundler::options::PackagesOption::External,
            Contents::Hash => bun_bundler::options::PackagesOption::ExternalInNodeModules,
        };
        // The module graph scan is best-effort. A test file that imports
        // something unresolved should still be considered, not abort the scan.
        scan_transpiler.options.ignore_module_resolution_errors = true;
        scan_transpiler.options.output_dir = Box::default();
        scan_transpiler.options.tree_shaking = false;
        // A test can set `process.env.NODE_ENV`, so no branch on it is dead.
        scan_transpiler.options.env.behavior =
            bun_bundler::options::EnvBehavior::LoadAllWithoutInlining;
        // The loader is shared with the tests, which must not get `.env.production`.
        scan_transpiler.options.env.disable_default_env_files = true;
        scan_transpiler.configure_from_tsconfig();
        let _ = scan_transpiler.configure_defines();
        // For the cache, `import(`./${process.env.NODE_ENV}.js`)` stays a computed path: which file it loads is up to
        // the value at run time.
        if contents == Contents::Ignore {
            scan_transpiler.define_node_env_in_specifiers();
        }
        // `Transpiler::init` already projected resolver.opts, so sync only the
        // fields we changed above.
        scan_transpiler.resolver.opts.target = scan_transpiler.options.target;
        scan_transpiler.resolver.opts.packages = match contents {
            Contents::Ignore => bun_resolver::options::Packages::External,
            Contents::Hash => bun_resolver::options::Packages::ExternalInNodeModules,
        };
        scan_transpiler.resolver.opts.output_dir = Box::default();
        scan_transpiler.resolver.env_loader = core::ptr::NonNull::new(scan_transpiler.env);

        // Stack-owned Mini loop so its tasks/concurrent_tasks queues drop at
        // scope exit; the arena bulk-free skips Drop.
        let event_loop = bun_event_loop::AnyEventLoop::init();

        let bundle = BundleV2::scan_module_graph_from_cli(
            &mut scan_transpiler,
            arena,
            &event_loop,
            entry_points,
        )
        .map_err(|err| Error::Graph(err.name()))?;

        let sources = bundle.graph.input_files.items_source();
        let import_records = bundle.graph.ast.items_import_records();

        let mut scan = ModuleGraphScan {
            files: Vec::with_capacity(sources.len()),
            path_to_index: StringHashMap::new(),
            imports: vec![Vec::new(); sources.len()],
            content_hashes: Vec::new(),
            notes: Vec::new(),
        };
        scan.path_to_index.reserve(sources.len());
        if contents == Contents::Hash {
            scan.content_hashes.reserve(sources.len());
            scan.notes = vec![Notes::default(); sources.len()];
        }

        for (idx, source) in sources.iter().enumerate() {
            let index = bun_ast::Index::init(u32::try_from(idx).unwrap());
            let path_text: &[u8] = source.path.text;
            // Only record real on-disk files (the bundler reserves a few
            // virtual slots whose namespace is not "file").
            let is_local_file =
                !index.is_runtime() && !path_text.is_empty() && source.path.is_file();
            if !is_local_file {
                scan.files.push(None);
                if contents == Contents::Hash {
                    scan.content_hashes.push(None);
                }
                continue;
            }
            // All scanned entry points are absolute, and the resolver emits
            // absolute file paths as well.
            if let EntryRef::Vacant(first) = scan.path_to_index.entry_ref(path_text) {
                // An entry point is enqueued first.
                first.insert(index.get());
            }
            // Copy out of the bundler's arena so the caller can use these paths
            // after the BundleV2 heap is gone.
            scan.files.push(Some(Box::<[u8]>::from(path_text)));
            if contents == Contents::Hash {
                scan.content_hashes
                    .push(hash_contents(path_text, &source.contents));
            }
        }

        if contents == Contents::Hash {
            use bun_bundler::bundled_ast::Flags;
            for (notes, flags) in scan.notes.iter_mut().zip(bundle.graph.ast.items_flags()) {
                if flags.contains(Flags::HAS_DYNAMIC_SPECIFIER) {
                    notes.untracked = Some(Untracked::DynamicSpecifier);
                } else if flags.contains(Flags::DEPENDS_ON_MORE_THAN_SOURCE) {
                    notes.untracked = Some(Untracked::DependsOnMoreThanSource);
                }
            }
            bundle.transpiler.log().msgs.with_taken(|msgs| {
                let errors = (msgs.iter())
                    .filter(|msg| msg.kind == bun_ast::Kind::Err)
                    .filter_map(|msg| msg.data.location.as_ref());
                for location in errors {
                    if let Some(&index) = scan.path_to_index.get(&*location.file) {
                        scan.notes[index as usize].untracked = Some(Untracked::HasErrors);
                    }
                }
            });
        }

        let named_imports = bundle.graph.ast.items_named_imports();
        for (idx, records) in import_records.iter().enumerate() {
            for (record_index, record) in records.as_slice().iter().enumerate() {
                if let Some(notes) = scan.notes.get_mut(idx) {
                    use bun_ast::ImportRecordFlags;
                    let specifier: &[u8] = record.path.text;
                    if record.flags.contains(ImportRecordFlags::WAS_UNRESOLVED) {
                        (notes.untracked)
                            .get_or_insert_with(|| Untracked::Unresolved(specifier.into()));
                    } else if record.flags.contains(ImportRecordFlags::IS_EXTERNAL)
                        && notes.package.is_none()
                    {
                        // "vitest" and "@jest/globals" are built-in modules to the run, whatever `node_modules`
                        // has, but the parser of the run takes `assert` and `should` of "vitest" from "chai".
                        let is_builtin =
                            bun_jsc::module_loader::bun_aliases_get(specifier).is_some();
                        let imports_chai = specifier == b"vitest"
                            && named_imports[idx].values().iter().any(|import| {
                                import.import_record_index as usize == record_index
                                    && (import.alias).is_some_and(|alias| {
                                        ChaiImports::name(alias.slice()).is_some()
                                    })
                            });
                        notes.package = match (is_builtin, imports_chai) {
                            (false, _) => Some(specifier.into()),
                            (true, true) => Some(Box::from(&b"chai"[..])),
                            (true, false) => None,
                        };
                    }
                }
                let dep = record.source_index;
                if !dep.is_valid() || dep.is_runtime() {
                    continue;
                }
                if dep.get() as usize >= sources.len() {
                    continue;
                }
                scan.imports[idx].push(dep.get());
            }
        }

        // `to_ast()` materializes `Vec<Symbol>` / `Vec<Part>` / `Vec<ImportRecord>` on the
        // global heap and the slab-only `MultiArrayList` drop never frees them, so
        // release the graph columns and the bundler-owned worker pool now that
        // everything needed has been copied out above.
        drop(bundle);

        Ok(scan)
    }

    pub(crate) fn len(&self) -> usize {
        self.files.len()
    }

    /// The absolute path of a local file.
    pub(crate) fn file(&self, index: u32) -> Option<&[u8]> {
        self.files[index as usize].as_deref()
    }

    /// An entry point that failed to resolve is not in the graph, so entry
    /// points are matched by absolute path rather than by position.
    pub(crate) fn index_of(&self, path: &[u8]) -> Option<u32> {
        self.path_to_index.get(path).copied()
    }

    pub(crate) fn imports(&self, index: u32) -> &[u32] {
        &self.imports[index as usize]
    }

    /// `None`: not a local file, it could not be read, or the scan ran with `Contents::Ignore`.
    pub(crate) fn content_hash(&self, index: u32) -> Option<&ContentHash> {
        self.content_hashes.get(index as usize)?.as_ref()
    }

    /// `None`: the scan ran with `Contents::Ignore`.
    pub(crate) fn notes(&self, index: u32) -> Option<&Notes> {
        self.notes.get(index as usize)
    }

    /// By source index: the source indexes that import it.
    pub(crate) fn importers(&self) -> Vec<Vec<u32>> {
        let mut importers: Vec<Vec<u32>> = vec![Vec::new(); self.imports.len()];
        for (importer, deps) in self.imports.iter().enumerate() {
            for &dep in deps {
                importers[dep as usize].push(u32::try_from(importer).unwrap());
            }
        }
        importers
    }

    /// Absolute paths of every local source file that participates in the
    /// module graph (the entry points and everything they transitively
    /// import, excluding node_modules), each once.
    pub(crate) fn module_graph_files(&self) -> impl Iterator<Item = &[u8]> {
        self.files.iter().enumerate().filter_map(|(idx, file)| {
            let path = file.as_deref()?;
            (self.index_of(path) == Some(u32::try_from(idx).unwrap())).then_some(path)
        })
    }
}

/// The graph has the contents of what was parsed. A file that failed to parse,
/// or that the parser found empty, is left without them, so it is read here:
/// two files that fail differently must not hash the same.
fn hash_contents(path: &[u8], scanned: &[u8]) -> Option<ContentHash> {
    let mut hash: ContentHash = [0; SHA256::DIGEST];
    if !scanned.is_empty() {
        SHA256::hash(scanned, &mut hash);
        return Some(hash);
    }
    let contents = sys::File::read_from(sys::Fd::cwd(), path).ok()?;
    SHA256::hash(&contents, &mut hash);
    Some(hash)
}
