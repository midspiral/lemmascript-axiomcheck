# lemmascript-axiomcheck

Standalone consistency checker for Dafny `{:axiom}` declarations emitted or included by [LemmaScript](https://github.com/midspiral/LemmaScript) (addressing [#310](https://github.com/midspiral/LemmaScript/issues/310)).

## How it works

1. Calls `lsc info --typed <file.ts>` to read the active `dafny.axioms` list (covering explicit `//@ extern`s, lifted cross-file contracts, built-in preambles such as `StringSplit`/`SeqSortBy`, and `dafny-preambles` overrides), along with `dafny.genPath` / `dafny.dfyPath` and `dafny.verifyFlags`.
2. Generates a temporary `.dfy` file that `include`s the emitted Dafny artifact and defines `AxiomProbe_*` `lemma`s (or `method`s for impure `method {:axiom}`s) attempting to prove `ensures false`:
   - **Symbolic `requires`-only probe** — detects vacuously unsatisfiable preconditions (`unsatisfiable-requires`).
   - **Symbolic call probe** — detects axioms whose `ensures` contradict the active verification model for all valid inputs (`unsatisfiable-ensures`), e.g. a lone surrogate under `unicode-scalar`.
   - **Edge-value probes** — instantiates primitive parameters (`int`, `nat`, `bool`, `string`, `real`) on boundary values (`0`, `±1`, `0xD800`, `0xDFFF`, `0x10000`, `0x10FFFF`, `0x110000`, `""`, `"a"`, `":"`, ...) guarded by `assert <requires>;`, catching partial contradictions such as `codePointText(0x10000)` without false-positiving on out-of-domain inputs.
3. Runs `dafny verify --filter-symbol=AxiomProbe_ <verifyFlags>` on the probe file alone (typically 1–2s per file):
   - Any probe that **verifies** (`Correct`) proved `false` → reported as an inconsistent axiom (exit 1).
   - Any probe that fails verification or times out is inconclusive (exit 0).
   - Parse/resolution errors fail closed (exit 1).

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
