# lemmascript-axiomcheck

**Experimental diagnostic** for probing Dafny `{:axiom}` declarations emitted by [LemmaScript](https://github.com/midspiral/LemmaScript) (addressing [#310](https://github.com/midspiral/LemmaScript/issues/310)).

`lemmascript-axiomcheck` searches for contradictions and vacuous preconditions — passing runs mean *no contradiction was found*, **not** that an axiom is certified consistent or faithful to JavaScript runtime semantics.

## Install

Requires Node.js 22 or newer, Dafny 4.11, and LemmaScript `>= 0.6.20`:

```sh
npm install --save-dev lemmascript lemmascript-axiomcheck
```

## Usage

```sh
npx lemmascript-axiomcheck path/to/file.ts
npx lemmascript-axiomcheck --gen --json path/to/file.ts
npx lemmascript-axiomcheck --symbolic-only path/to/file.ts
```

With no file arguments, reads entries from `LemmaScript-files.txt`.

### Locating `lsc`

`lemmascript-axiomcheck` resolves `lsc` automatically in order:
1. `--lsc=<cmd>` flag or `$LSC_BIN`
2. `$LEMMASCRIPT` / `$LEMMASCRIPT_ROOT` checkout (`<root>/tools/dist/lsc.js`)
3. Local project or peer `node_modules/lemmascript/tools/dist/lsc.js`
4. Sibling `../LemmaScript/tools/dist/lsc.js` checkout
5. `lsc` on `PATH`

## How it works

1. Calls `lsc info --typed --axioms <file.ts>` to read:
   - `dafny.axioms` — structured Dafny signatures and `requires` for every emitted `//@ extern` (including lifted cross-file contracts) and active built-in axiomatic preamble (`StringSplit`, `SeqSort`, `SeqSortBy`, `StringToLower`, `StringToUpper`).
   - `dafny.unprobedAxioms` — file/line locations of any `{:axiom}` or `@Axiom` tokens inside user `dafny-preambles` overrides (reported as an explicit `incomplete-coverage` failure rather than attempting to parse arbitrary Dafny or silently reporting zero axioms).
   - `dafny.genPath`, `dafny.genHash`, `dafny.dfyPath`, and `dafny.verifyFlags`.
2. Verifies `.dfy.gen` freshness against `dafny.genHash` — rejecting stale artifacts by default, or regenerating them when `--gen` is passed.
3. Generates a temporary `.dfy` file that `include`s `.dfy.gen` and defines `AxiomProbe_*` `lemma`s (or `method`s for impure `method {:axiom}`s) attempting to prove `ensures false`:
   - **Symbolic `requires`-only probe** — detects vacuous preconditions (`vacuous-requires`: empty input domain, logically consistent but usually a spec mistake).
   - **Symbolic call probe** — detects axioms whose `ensures` contradict the active verification model for all valid inputs (`unsatisfiable-ensures`), e.g. a lone surrogate under `unicode-scalar`.
   - **Edge-value probes** — instantiates primitive parameters (`int`, `nat`, `bool`, `string`, `real`) on boundary values (`0`, `±1`, `0xD800`, `0xDFFF`, `0x10000`, `0x10FFFF`, `0x110000`, `""`, `"a"`, `":"`, ...) guarded by `assert <requires>;`, catching partial contradictions such as `codePointText(0x10000)` without false-positiving on out-of-domain inputs.
4. Runs `dafny verify --filter-symbol=AxiomProbe_ <verifyFlags>` on the probe file alone (typically 1–2s per file):
   - Any call probe that **verifies** (`Correct`) proved `false` → `contradiction-found` (exit 1).
   - Any `requires` probe that **verifies** (`Correct`) → `vacuous-requires` (exit 1).
   - Any `{:axiom}` / `@Axiom` inside a user `dafny-preambles` override → `incomplete-coverage` (exit 1; audit with `dafny audit`).
   - Failed or timed-out probes cannot establish consistency — reported as `no-contradiction-found` with explicit timeout counts (`probesTimedOut`, exit 0).
   - Parse/resolution errors, missing transitive includes, and stale artifacts fail closed (exit 1).

## Examples

See [examples/README.md](examples/README.md) for a browsable suite of `.ts` inputs and `.out` snapshots covering symbolic contradictions, UTF-16 vs scalar controls, edge-value witnesses, impure `method {:axiom}`s, vacuous preconditions, built-in preambles, and `dafny-preambles` overrides (`npm run examples:check`).

## Development (from source)

Run directly from source with zero build step (Node ≥22.18 / 24+):

```sh
LEMMASCRIPT=../LemmaScript node src/cli.ts --gen path/to/file.ts
npm test
```

Build and verify the publishable npm tarball locally:

```sh
npm run typecheck
npm run test:package
```
