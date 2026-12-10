# lemmascript-axiomcheck

**Experimental diagnostic** for probing Dafny `{:axiom}` declarations emitted by [LemmaScript](https://github.com/midspiral/LemmaScript) (addressing [#310](https://github.com/midspiral/LemmaScript/issues/310)).

`lemmascript-axiomcheck` searches for contradictions and vacuous preconditions — passing runs mean *no contradiction was found*, **not** that an axiom is certified consistent or faithful to JavaScript runtime semantics.

## How it works

1. Calls `lsc info --typed <file.ts>` to read:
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
   - Parse/resolution errors and stale artifacts fail closed (exit 1).

## Usage

```sh
node src/cli.ts --lsc=../LemmaScript/tools/dist/lsc.js path/to/file.ts
node src/cli.ts --gen --json path/to/file.ts
node src/cli.ts --symbolic-only path/to/file.ts
```

## Testing

```sh
npm test
```
