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
npx lemmascript-axiomcheck --gen-only path/to/file.ts
npx lemmascript-axiomcheck --proof-file=path/to/helpers.dfy path/to/file.ts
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

1. Calls `lsc info --typed --axioms <file.ts>` to collect:
   - `dafny.axioms` — Dafny signatures and `requires` clauses for every emitted `//@ extern` (including lifted cross-file contracts) and active built-in axiomatic preamble (`StringSplit`, `SeqSort`, `SeqSortBy`, `StringToLower`, `StringToUpper`).
   - `dafny.unprobedAxioms` — file/line locations of any `{:axiom}` or `@Axiom` tokens inside user `dafny-preambles` overrides.
   - `dafny.genPath`, `dafny.genHash`, `dafny.dfyPath`, and `dafny.verifyFlags`.
2. Checks that `.dfy.gen` exists and matches `dafny.genHash` — rejecting stale artifacts by default, or regenerating them when `--gen` is passed. Unless `--gen-only` is passed, if the companion `.dfy` exists it must contain every line of `.dfy.gen` in order (otherwise `axiomcheck` fails closed with `status: "error"` asking for `lsc regen` or `--gen-only`), and probes run against `.dfy` together with any `"proof-files"` configured in `lemmascript.json` (plus any explicit `--proof-file=<path>` flags) so hand-written proof helpers resolve automatically. If no `.dfy` exists (or `--gen-only` is passed), probes run against `.dfy.gen`. (Probing `.dfy` assumes `lsc check` verifies the proofs and polices `.dfy` additions.)
3. Generates a temporary `.dfy` file that `include`s the selected `.dfy` / `.dfy.gen` and attempts to derive `ensures false` for each axiom (using a `lemma` for pure functions and a `method` for impure `method {:axiom}`s):

   ```dafny
   lemma AxiomProbe_call_0_loneSurrogate()
     ensures false
   {
     var _ := loneSurrogate();
   }
   ```

   For each axiom, it runs three kinds of checks:
   - **Precondition satisfiability:** tries to prove `ensures false` assuming only `requires` (without calling the axiom). If Dafny proves `false`, the input domain is empty (`vacuous-requires`).
   - **Arbitrary-input contradiction:** assumes `requires` on universally quantified parameters, calls the axiom, and tries to prove `ensures false`. If Dafny proves `false`, the `ensures` clauses are unsatisfiable for every valid input (`unsatisfiable-ensures`), e.g. a lone surrogate under `unicode-scalar`.
   - **Concrete boundary-input contradiction:** binds primitive parameters (`int`, `nat`, `bool`, `string`, `real`) to selected boundary values (`0`, `±1`, `0xD800`, `0xDFFF`, `0x10000`, `0x10FFFF`, `0x110000`, `""`, `"a"`, `":"`, …), checks `assert <requires>;`, calls the axiom, and tries to prove `ensures false` (`unsatisfiable-ensures-at-edge`). Guarding with `assert <requires>;` ensures out-of-domain inputs fail verification rather than proving `false` vacuously, catching partial contradictions such as `codePointText(0x10000)`. (Disabled with `--symbolic-only`.)
4. Runs `dafny verify <verifyFlags> --filter-symbol=AxiomProbe_` on the generated probe file alone (typically 1–2s per file).

## Verdicts and exit codes

| `status` | `finding.kind` | Exit | Meaning |
|---|---|---:|---|
| `contradiction-found` | `unsatisfiable-ensures`, `unsatisfiable-ensures-at-edge` | 1 | A call probe verified (`ensures false` was proved), showing the axiom's postconditions contradict the active verification model. |
| `vacuous-requires` | `vacuous-requires` | 1 | A precondition probe verified — no input satisfies `requires` (logically consistent, but usually a specification bug). |
| `incomplete-coverage` | *(none; `unprobedAxioms` non-empty)* | 1 | A user `dafny-preambles` override contains `{:axiom}` or `@Axiom` tokens that are not probed here; inspect with `dafny audit`. |
| `not-probed` | *(none; `axioms` and `error` set)* | 1 | `lsc` reported the axioms, but Dafny could not parse or resolve the probe file before verification (`probesRun: 0`), e.g. missing helper context under `--gen-only` or a type mismatch. |
| `no-contradiction-found` | *(none)* | 0 | No probe proved `false` (or there were 0 axioms). Failed or timed-out probes cannot certify consistency; timeouts are reported in `probesTimedOut`. |
| `error` | *(none; `error` set)* | 1 | `lsc` failed, Dafny could not be launched, a transitive preamble `include` is missing, `.dfy.gen` is absent/stale without `--gen`, or `.dfy` is out of sync with `.dfy.gen` without `--gen-only`. |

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
