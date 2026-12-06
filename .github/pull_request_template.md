## What and why

<!-- One paragraph: what changes for the user, and why. -->

## Verification

<!-- Commands actually run and their results. Do not claim a check you did not run. -->
- [ ] `npm run pr:check` (typecheck, whole test suite, production build, risk scan)
- [ ] E2E run (which script, which engines), if UI/audio/storage changed

## Pre-PR review

<!-- From `npm run pr:risk` and .claude/skills/pre-pr-review/SKILL.md.
     One line per case checked: the case, then the test that pins it (or why none applies). -->
- [ ] §1 Async work that can outlive its screen (cancel before first await, token after it, no double start, guards check current state, leaving stops what it started, bounded waits, results tagged with their inputs, on-disk data reachable)
- [ ] §2 One value, one source (sample rate from the buffer, counters advance by what was delivered, version gates refuse only what changed)
- [ ] §3 Invalid numbers do not vanish (NaN in min/max/compare)
- [ ] §4 Strings another program parses (optional CLI flags, byte-exact paths)
- [ ] §5 Data that outlives the build (old stored runs still open)

## Limits / not done

<!-- What this does not do, and anything measured only as an estimate. -->
