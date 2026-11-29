#pragma once

#include <atomic>

// `bun test --cache` (src/sys/test_inputs.rs). Both are `AtomicBool` on the Rust side and false unless the cache
// is on: a hook tests one of them before it builds a string or calls into Rust.
extern "C" std::atomic<bool> Bun__TestInputs__isRecording;
extern "C" std::atomic<bool> Bun__TestInputs__wrapsEnv;

namespace Bun::TestInputs {

inline bool isRecording()
{
    return Bun__TestInputs__isRecording.load(std::memory_order_relaxed);
}

inline bool wrapsEnv()
{
    return Bun__TestInputs__wrapsEnv.load(std::memory_order_relaxed);
}

} // namespace Bun::TestInputs
