# Examples

Self-contained showcase of `lemmascript-axiomcheck` across every verdict and edge case. Each example has a checked-in `.out` snapshot of the exact CLI output, verified by `npm run examples:check` on temporary copies (never modifying tracked files).

## Summary

| Example | Verdict | Exit | What it demonstrates |
|---|---|---:|---|
| [lone-surrogate-scalar.ts](lone-surrogate-scalar.ts) · [out](lone-surrogate-scalar.out) | `contradiction-found` | 1 | #310: `loneSurrogate()` under default `unicode-scalar` (`--unicode-char:true`) is unsatisfiable and lets Dafny prove `width() === 42`; caught by the arbitrary-input contradiction check. |
| [lone-surrogate-utf16.ts](lone-surrogate-utf16.ts) · [out](lone-surrogate-utf16.out) | `no-contradiction-found` | 0 | Sound twin of `loneSurrogate()` under `string-semantics: javascript-utf16` (`--unicode-char:false`), where `0xD800` is a valid UTF-16 `char`. |
| [code-point-edge.ts](code-point-edge.ts) · [out](code-point-edge.out) | `contradiction-found` | 1 | #310: partial contradiction under `unicode-scalar` (only unsatisfiable for astral `n >= 0x10000`); missed on arbitrary inputs and caught by the boundary-input check at witness `n = 0x10000`. |
| [code-point-sound.ts](code-point-sound.ts) · [out](code-point-sound.out) | `no-contradiction-found` | 0 | Sound `unicode-scalar` twin (`\result.length === 1 && \result.charCodeAt(0) === n`). |
| [impure-method.ts](impure-method.ts) · [out](impure-method.out) | `contradiction-found` | 1 | Contradictory impure `//@ extern` (`method {:axiom}`) caught via `method AxiomProbe_*`. |
| [vacuous-requires.ts](vacuous-requires.ts) · [out](vacuous-requires.out) | `vacuous-requires` | 1 | Contradictory precondition (`n > 10 && n < 5`) distinguished from an axiom contradiction (empty input domain). |
| [builtin-preambles.ts](builtin-preambles.ts) · [out](builtin-preambles.out) | `no-contradiction-found` | 0 | Probes all 5 built-in axiomatic preambles (`StringSplit`, `SeqSort`, `SeqSortBy`, `StringToLower`, `StringToUpper`). |
| [override-unprobed/parse.ts](override-unprobed/parse.ts) · [out](override-unprobed.out) | `incomplete-coverage` | 1 | User `dafny-preambles` override containing a class-nested `{:axiom}` fails closed instead of silently reporting 0 axioms, directing the user to `dafny audit`. |
| [override-axiom-free/parse.ts](override-axiom-free/parse.ts) · [out](override-axiom-free.out) | `no-contradiction-found` | 0 | Verified, axiom-free `dafny-preambles` override eliminates `StringSplit` from active axioms (`0 axioms`). |

## Running

```sh
npm run examples:check          # verify all snapshots match
npm run examples:update         # regenerate *.out snapshots after intentional output changes
node examples/run.mjs code-point-edge   # check a single example
```
