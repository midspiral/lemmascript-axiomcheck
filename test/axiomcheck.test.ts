import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { checkFile, resolveLsc } from "../src/runner.ts";

const REPO_ROOT = fileURLToPath(new URL("..", import.meta.url));
const LSC_BIN = process.env.LEMMASCRIPT
  ? path.resolve(process.env.LEMMASCRIPT, "tools/dist/lsc.js")
  : path.resolve(REPO_ROOT, "../LemmaScript/tools/dist/lsc.js");
const STRING_SPLIT_CODEC = path.resolve(REPO_ROOT, "../string-split-example-lemmascript/src/codec.ts");

function withTempProject(run: (root: string) => void): void {
  const root = realpathSync(mkdtempSync(path.join(tmpdir(), "axiomcheck-test-")));
  try {
    writeFileSync(path.join(root, "tsconfig.json"), JSON.stringify({ compilerOptions: { strict: true } }));
    run(root);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

test("#310: catches loneSurrogate() contradiction under default unicode-scalar model", () => {
  withTempProject(root => {
    const tsPath = path.join(root, "surrogate.ts");
    writeFileSync(tsPath, [
      "//@ backend dafny",
      "export function loneSurrogate(): string {",
      "  //@ extern",
      "  //@ ensures \\result.length === 1 && \\result.charCodeAt(0) === 0xD800",
      "  return String.fromCharCode(0xD800);",
      "}",
      "export function width(s: string): number {",
      "  //@ verify",
      "  //@ ensures \\result === 42",
      "  return loneSurrogate().length + s.length;",
      "}",
      "",
    ].join("\n"));

    const report = checkFile(tsPath, { lscBin: LSC_BIN, autoGen: true });
    assert.equal(report.error, undefined);
    assert.equal(report.ok, false);
    assert.equal(report.findings.length, 1);
    assert.equal(report.findings[0].kind, "unsatisfiable-ensures");
    assert.equal(report.findings[0].axiom.name, "loneSurrogate");
  });
});

test("#310: accepts loneSurrogate() under javascript-utf16 model (sound twin)", () => {
  withTempProject(root => {
    const tsPath = path.join(root, "surrogate-utf16.ts");
    writeFileSync(tsPath, [
      "//@ backend dafny",
      "//@ option string-semantics javascript-utf16",
      "//@ option dafny-library local",
      "export function loneSurrogate(): string {",
      "  //@ extern",
      "  //@ ensures \\result.length === 1 && \\result.charCodeAt(0) === 0xD800",
      "  return String.fromCharCode(0xD800);",
      "}",
      "",
    ].join("\n"));

    const report = checkFile(tsPath, { lscBin: LSC_BIN, autoGen: true });
    assert.equal(report.error, undefined);
    assert.equal(report.ok, true, JSON.stringify(report.findings));
    assert.equal(report.axioms.length, 1);
  });
});

test("#310: edge-value probe catches partial codePointText(n) contradiction at astral n >= 0x10000", () => {
  withTempProject(root => {
    const tsPath = path.join(root, "codepoint.ts");
    writeFileSync(tsPath, [
      "//@ backend dafny",
      "export function codePointText(n: number): string {",
      "  //@ extern",
      "  //@ requires 0 <= n && n <= 0x10FFFF && (n < 0xD800 || n > 0xDFFF)",
      "  //@ ensures n >= 0x10000 ==> \\result.length === 2 && \\result.charCodeAt(0) === 0xD800",
      "  //@ ensures n < 0x10000 ==> \\result.length === 1",
      "  return String.fromCodePoint(n);",
      "}",
      "",
    ].join("\n"));

    // Symbolic probe alone does not catch partial contradictions (only false for n >= 0x10000).
    const symOnly = checkFile(tsPath, { lscBin: LSC_BIN, autoGen: true, edgeValues: false });
    assert.equal(symOnly.error, undefined);
    assert.equal(symOnly.ok, true);

    // Edge-value probe catches it immediately at 0x10000.
    const withEdges = checkFile(tsPath, { lscBin: LSC_BIN, autoGen: true, edgeValues: true });
    assert.equal(withEdges.error, undefined);
    assert.equal(withEdges.ok, false);
    assert.equal(withEdges.findings.length, 1);
    assert.equal(withEdges.findings[0].kind, "unsatisfiable-ensures-at-edge");
    assert.equal(withEdges.findings[0].axiom.name, "codePointText");
    assert.deepEqual(withEdges.findings[0].witness, { n: "0x10000" });
  });
});

test("#310: sound twin of codePointText(n) passes symbolic and edge-value probes", () => {
  withTempProject(root => {
    const tsPath = path.join(root, "codepoint-sound.ts");
    writeFileSync(tsPath, [
      "//@ backend dafny",
      "export function codePointText(n: number): string {",
      "  //@ extern",
      "  //@ requires 0 <= n && n <= 0x10FFFF && (n < 0xD800 || n > 0xDFFF)",
      "  //@ ensures \\result.length === 1 && \\result.charCodeAt(0) === n",
      "  return String.fromCodePoint(n);",
      "}",
      "",
    ].join("\n"));

    const report = checkFile(tsPath, { lscBin: LSC_BIN, autoGen: true });
    assert.equal(report.error, undefined);
    assert.equal(report.ok, true, JSON.stringify(report.findings));
  });
});

test("impure method {:axiom} contradiction is caught while sound twin passes", () => {
  withTempProject(root => {
    const badTs = path.join(root, "impure-bad.ts");
    writeFileSync(badTs, [
      "//@ backend dafny",
      "export function badClock(x: number): number {",
      "  //@ extern",
      "  //@ impure",
      "  //@ requires x >= 0",
      "  //@ ensures \\result > x && \\result < x",
      "  return x;",
      "}",
      "",
    ].join("\n"));

    const badReport = checkFile(badTs, { lscBin: LSC_BIN, autoGen: true });
    assert.equal(badReport.error, undefined);
    assert.equal(badReport.ok, false);
    assert.equal(badReport.findings[0].kind, "unsatisfiable-ensures");
    assert.equal(badReport.findings[0].axiom.kind, "method");

    const goodTs = path.join(root, "impure-good.ts");
    writeFileSync(goodTs, [
      "//@ backend dafny",
      "export function goodClock(x: number): number {",
      "  //@ extern",
      "  //@ impure",
      "  //@ requires x >= 0",
      "  //@ ensures \\result >= x",
      "  return x;",
      "}",
      "",
    ].join("\n"));

    const goodReport = checkFile(goodTs, { lscBin: LSC_BIN, autoGen: true });
    assert.equal(goodReport.error, undefined);
    assert.equal(goodReport.ok, true, JSON.stringify(goodReport.findings));
  });
});

test("vacuous requires is distinguished from contradictory ensures", () => {
  withTempProject(root => {
    const tsPath = path.join(root, "bad-req.ts");
    writeFileSync(tsPath, [
      "//@ backend dafny",
      "export function impossibleInput(x: number): number {",
      "  //@ extern",
      "  //@ requires x > 10 && x < 5",
      "  //@ ensures \\result === x",
      "  return x;",
      "}",
      "",
    ].join("\n"));

    const report = checkFile(tsPath, { lscBin: LSC_BIN, autoGen: true });
    assert.equal(report.error, undefined);
    assert.equal(report.ok, false);
    assert.equal(report.status, "vacuous-requires");
    assert.equal(report.findings[0].kind, "vacuous-requires");
  });
});

test("stale .dfy.gen is rejected without --gen and regenerated under --gen", () => {
  withTempProject(root => {
    const tsPath = path.join(root, "stale.ts");
    // Start with a consistent extern and generate its `.dfy.gen`.
    writeFileSync(tsPath, [
      "//@ backend dafny",
      "export function ext(x: number): number {",
      "  //@ extern",
      "  //@ requires x >= 0",
      "  //@ ensures \\result >= x",
      "  return x;",
      "}",
      "",
    ].join("\n"));

    const first = checkFile(tsPath, { lscBin: LSC_BIN, autoGen: true });
    assert.equal(first.ok, true);
    assert.equal(first.status, "no-contradiction-found");

    // Mutate TypeScript to make the extern contradictory WITHOUT regenerating `.dfy.gen`.
    writeFileSync(tsPath, [
      "//@ backend dafny",
      "export function ext(x: number): number {",
      "  //@ extern",
      "  //@ requires x >= 0",
      "  //@ ensures \\result > x && \\result < x",
      "  return x;",
      "}",
      "",
    ].join("\n"));

    // Without --gen: must reject the stale `.dfy.gen` rather than silently reporting OK.
    const stale = checkFile(tsPath, { lscBin: LSC_BIN, autoGen: false });
    assert.equal(stale.ok, false);
    assert.equal(stale.status, "error");
    assert.match(stale.error ?? "", /Stale generated Dafny artifact/);

    // With --gen alone: regenerates `.dfy.gen`, then rejects the now out-of-sync `.dfy`.
    const staleProof = checkFile(tsPath, { lscBin: LSC_BIN, autoGen: true });
    assert.equal(staleProof.ok, false);
    assert.equal(staleProof.status, "error");
    assert.match(staleProof.error ?? "", /is out of sync with/);
    assert.match(staleProof.error ?? "", /lsc regen/);

    // With --gen --gen-only: probes fresh `.dfy.gen` directly and catches the contradiction.
    const refreshed = checkFile(tsPath, { lscBin: LSC_BIN, autoGen: true, genOnly: true });
    assert.equal(refreshed.error, undefined);
    assert.equal(refreshed.ok, false);
    assert.equal(refreshed.status, "contradiction-found");
    assert.equal(refreshed.findings[0].kind, "unsatisfiable-ensures");
  });
});

test("whitespace inside string literals in requires is preserved (no false vacuous-requires)", () => {
  withTempProject(root => {
    const tsPath = path.join(root, "spaces.ts");
    writeFileSync(tsPath, [
      "//@ backend dafny",
      "export function keepTwoSpaces(s: string): number {",
      "  //@ extern",
      '  //@ requires s === "a  b" && s !== "a b"',
      "  //@ ensures \\result === s.length",
      "  return s.length;",
      "}",
      "",
    ].join("\n"));

    const report = checkFile(tsPath, { lscBin: LSC_BIN, autoGen: true });
    assert.equal(report.error, undefined);
    assert.equal(report.ok, true, JSON.stringify(report.findings));
    assert.equal(report.status, "no-contradiction-found");
    assert.equal(report.probesTimedOut, 0);
  });
});

test("built-in axiomatic preambles (StringSplit, SeqSort, SeqSortBy, StringToLower, StringToUpper) are probed and sound", () => {
  withTempProject(root => {
    const tsPath = path.join(root, "builtins.ts");
    writeFileSync(tsPath, [
      "//@ backend dafny",
      "export function useBuiltins(s: string, xs: number[]): number {",
      "  //@ verify",
      "  const parts = s.split(':');",
      "  const sorted = [...xs].sort((a, b) => a - b);",
      "  const bare = [...xs].sort();",
      "  return parts.length + sorted.length + bare.length + s.toLowerCase().length + s.toUpperCase().length;",
      "}",
      "",
    ].join("\n"));

    const report = checkFile(tsPath, { lscBin: LSC_BIN, autoGen: true });
    assert.equal(report.error, undefined);
    assert.equal(report.ok, true, JSON.stringify(report.findings));
    assert.deepEqual(
      report.axioms.map(a => a.name).sort(),
      ["SeqSort", "SeqSortBy", "StringSplit", "StringToLower", "StringToUpper"],
    );
    assert.ok(report.probesRun >= 5);
  });
});

test("#451 + #310: string-split-example-lemmascript has 0 axioms and 0 unprobedAxioms after dafny-preambles override", { skip: !existsSync(STRING_SPLIT_CODEC) }, () => {
  const report = checkFile(STRING_SPLIT_CODEC, { lscBin: LSC_BIN });
  assert.equal(report.error, undefined);
  assert.equal(report.ok, true);
  assert.equal(report.status, "no-contradiction-found");
  assert.deepEqual(report.axioms, []);
  assert.deepEqual(report.unprobedAxioms, []);
  assert.equal(report.probesRun, 0);
});

test("#451 + #310: dafny-preambles override with class static {:axiom} or module-local type reports incomplete-coverage (never silently 0)", () => {
  withTempProject(root => {
    mkdirSync(path.join(root, "dafny"));
    mkdirSync(path.join(root, "src"));
    writeFileSync(path.join(root, "lemmascript.json"), JSON.stringify({
      "proof-dir": "proofs",
      "dafny-preambles": {
        StringSplit: { include: "dafny/custom-split.dfy" },
      },
    }));

    const tsPath = path.join(root, "src", "parse.ts");
    writeFileSync(tsPath, [
      "//@ backend dafny",
      "export function count(s: string): number {",
      "  //@ verify",
      "  return s.split(':').length;",
      "}",
      "",
    ].join("\n"));

    // Case 1: {:axiom} inside a class (previously silently omitted).
    writeFileSync(path.join(root, "dafny", "custom-split.dfy"), [
      "class Helper {",
      "  static function {:axiom} Bad(): seq<string> ensures false",
      "}",
      "function StringSplit(s: string, d: string): seq<string> requires |d| > 0 { Helper.Bad() }",
      "",
    ].join("\n"));

    const classReport = checkFile(tsPath, { lscBin: LSC_BIN, autoGen: true });
    assert.equal(classReport.error, undefined);
    assert.equal(classReport.ok, false);
    assert.equal(classReport.status, "incomplete-coverage");
    assert.equal(classReport.unprobedAxioms.length, 1);
    assert.equal(classReport.unprobedAxioms[0].line, 2);

    // Case 2: {:axiom} inside a module using a module-local type alias (never crashes resolution).
    writeFileSync(path.join(root, "dafny", "custom-split.dfy"), [
      "module M {",
      "  type MyStr = string",
      "  function {:axiom} Split(s: MyStr, d: MyStr): seq<string> requires |d| > 0 ensures false",
      "}",
      "function StringSplit(s: string, d: string): seq<string> requires |d| > 0 { M.Split(s, d) }",
      "",
    ].join("\n"));

    const modReport = checkFile(tsPath, { lscBin: LSC_BIN, autoGen: true });
    assert.equal(modReport.error, undefined);
    assert.equal(modReport.ok, false);
    assert.equal(modReport.status, "incomplete-coverage");
    assert.equal(modReport.unprobedAxioms.length, 1);
    assert.equal(modReport.unprobedAxioms[0].line, 3);

    // Case 3: transitive include separated by block comment or newline containing an {:axiom} is caught.
    writeFileSync(path.join(root, "dafny", "core.dfy"), [
      "function {:axiom} BadCore(): seq<string> ensures false",
      "",
    ].join("\n"));
    for (const includeStmt of [
      'include /* model definitions */ "core.dfy"',
      'include\n  "core.dfy"',
    ]) {
      writeFileSync(path.join(root, "dafny", "custom-split.dfy"), [
        includeStmt,
        "function StringSplit(s: string, d: string): seq<string> requires |d| > 0 { BadCore() }",
        "",
      ].join("\n"));
      const transReport = checkFile(tsPath, { lscBin: LSC_BIN, autoGen: true });
      assert.equal(transReport.error, undefined);
      assert.equal(transReport.ok, false);
      assert.equal(transReport.status, "incomplete-coverage");
      assert.equal(transReport.unprobedAxioms.length, 1);
      assert.equal(transReport.unprobedAxioms[0].file, path.join(root, "dafny", "core.dfy"));
    }

    // Case 4: missing transitive include fails with explicit error (never silent success).
    writeFileSync(path.join(root, "dafny", "custom-split.dfy"), [
      'include "missing-core.dfy"',
      "function StringSplit(s: string, d: string): seq<string> requires |d| > 0 { [s] }",
      "",
    ].join("\n"));

    const missingTransReport = checkFile(tsPath, { lscBin: LSC_BIN, autoGen: true });
    assert.equal(missingTransReport.ok, false);
    assert.equal(missingTransReport.status, "error");
    assert.match(missingTransReport.error ?? "", /missing-core\.dfy/);

    // Case 5: axiom-free override passes with 0 axioms and 0 unprobedAxioms.
    writeFileSync(path.join(root, "dafny", "custom-split.dfy"), [
      "function StringSplit(s: string, d: string): seq<string> requires |d| > 0 { [s] }",
      "",
    ].join("\n"));

    const cleanReport = checkFile(tsPath, { lscBin: LSC_BIN, autoGen: true });
    assert.equal(cleanReport.error, undefined);
    assert.equal(cleanReport.ok, true);
    assert.equal(cleanReport.status, "no-contradiction-found");
    assert.deepEqual(cleanReport.unprobedAxioms, []);
  });
});

test("resolveLsc supports explicit command/script, $LEMMASCRIPT checkout, and project-local node_modules", () => {
  assert.deepEqual(resolveLsc("lsc"), { command: "lsc", prefixArgs: [] });
  assert.deepEqual(resolveLsc(LSC_BIN), { command: process.execPath, prefixArgs: [LSC_BIN] });

  withTempProject(root => {
    const localLsc = path.join(root, "node_modules/lemmascript/tools/dist/lsc.js");
    mkdirSync(path.dirname(localLsc), { recursive: true });
    writeFileSync(
      path.join(root, "node_modules/lemmascript/package.json"),
      JSON.stringify({ name: "lemmascript", version: "0.6.20" }),
    );
    writeFileSync(localLsc, "// stub\n");

    const prevLscBin = process.env.LSC_BIN;
    const prevLemma = process.env.LEMMASCRIPT;
    const prevLemmaRoot = process.env.LEMMASCRIPT_ROOT;
    try {
      delete process.env.LSC_BIN;
      delete process.env.LEMMASCRIPT;
      delete process.env.LEMMASCRIPT_ROOT;
      const fromLocal = resolveLsc(undefined, root);
      assert.equal(fromLocal.command, process.execPath);
      assert.equal(realpathSync(fromLocal.prefixArgs[0]), realpathSync(localLsc));

      const fakeCheckout = path.join(root, "fake-lemmascript");
      const fakeCheckoutLsc = path.join(fakeCheckout, "tools/dist/lsc.js");
      mkdirSync(path.dirname(fakeCheckoutLsc), { recursive: true });
      writeFileSync(fakeCheckoutLsc, "// stub checkout lsc\n");
      process.env.LEMMASCRIPT = fakeCheckout;
      const fromEnv = resolveLsc(undefined, root);
      assert.equal(fromEnv.command, process.execPath);
      assert.equal(realpathSync(fromEnv.prefixArgs[0]), realpathSync(fakeCheckoutLsc));
    } finally {
      if (prevLscBin !== undefined) process.env.LSC_BIN = prevLscBin; else delete process.env.LSC_BIN;
      if (prevLemma !== undefined) process.env.LEMMASCRIPT = prevLemma; else delete process.env.LEMMASCRIPT;
      if (prevLemmaRoot !== undefined) process.env.LEMMASCRIPT_ROOT = prevLemmaRoot; else delete process.env.LEMMASCRIPT_ROOT;
    }
  });
});

test("issue #1: probes .dfy by default to resolve proof-defined helpers, and reports not-probed under --gen-only or stale .dfy", () => {
  withTempProject(root => {
    const aTs = path.join(root, "a.ts");
    const bTs = path.join(root, "b.ts");
    const bDfy = path.join(root, "b.dfy");
    const bGen = path.join(root, "b.dfy.gen");

    writeFileSync(aTs, [
      "//@ backend dafny",
      "export function isBlank(s: string): boolean {",
      "  //@ verify",
      "  //@ ensures \\result === (s.length === 0)",
      "  return s.length === 0;",
      "}",
      "export function isOk(s: string): boolean {",
      "  //@ verify",
      "  //@ ensures \\result === !isBlank(s)",
      "  return s.length > 0;",
      "}",
      "",
    ].join("\n"));

    writeFileSync(bTs, [
      "//@ backend dafny",
      'import { isOk } from "./a";',
      "export function accepts(s: string): boolean {",
      "  //@ verify",
      "  //@ ensures \\result === isOk(s)",
      "  return isOk(s);",
      "}",
      "",
    ].join("\n"));

    // Generate b.dfy.gen and b.dfy first; without the hand-written `isBlank` helper, Dafny cannot resolve.
    const unresolved = checkFile(bTs, { lscBin: LSC_BIN, autoGen: true });
    assert.equal(unresolved.ok, false);
    assert.equal(unresolved.status, "not-probed");
    assert.equal(unresolved.probesRun, 0);
    assert.deepEqual(unresolved.axioms.map(a => a.name), ["isOk"]);
    assert.match(unresolved.error ?? "", /unresolved identifier: isBlank/);

    // Add `isBlank` to the hand-written `b.dfy` (preserving all lines of `b.dfy.gen` in order).
    const genText = readFileSync(bGen, "utf8");
    writeFileSync(bDfy, `function isBlank(s: string): bool { |s| == 0 }\n\n${genText}`);

    // Default run probes `b.dfy` and succeeds cleanly.
    const viaDfy = checkFile(bTs, { lscBin: LSC_BIN });
    assert.equal(viaDfy.error, undefined);
    assert.equal(viaDfy.ok, true);
    assert.equal(viaDfy.status, "no-contradiction-found");
    assert.equal(viaDfy.targetDfy, bDfy);
    assert.equal(viaDfy.axioms.length, 1);
    assert.ok(viaDfy.probesRun > 0);

    // --gen-only forces `b.dfy.gen` and reports `not-probed` with the unresolved helper.
    const genOnly = checkFile(bTs, { lscBin: LSC_BIN, genOnly: true });
    assert.equal(genOnly.ok, false);
    assert.equal(genOnly.status, "not-probed");
    assert.equal(genOnly.targetDfy, bGen);
    assert.equal(genOnly.probesRun, 0);
    assert.equal(genOnly.axioms.length, 1);
    assert.match(genOnly.error ?? "", /unresolved identifier: isBlank/);

    // Mutate `b.ts` and regenerate `.dfy.gen` without updating `b.dfy`:
    // out-of-sync `b.dfy` fails closed immediately as `error` (no silent fallback to `.dfy.gen`).
    writeFileSync(bTs, [
      "//@ backend dafny",
      'import { isOk } from "./a";',
      "export function accepts2(s: string): boolean {",
      "  //@ verify",
      "  //@ ensures \\result === isOk(s)",
      "  return isOk(s);",
      "}",
      "",
    ].join("\n"));

    const staleDfy = checkFile(bTs, { lscBin: LSC_BIN, autoGen: true });
    assert.equal(staleDfy.ok, false);
    assert.equal(staleDfy.status, "error");
    assert.equal(staleDfy.targetDfy, bDfy);
    assert.equal(staleDfy.probesRun, 0);
    assert.match(staleDfy.error ?? "", /is out of sync with/);
    assert.match(staleDfy.error ?? "", /lsc regen/);
    assert.match(staleDfy.error ?? "", /--gen-only/);
  });
});

test("probing .dfy with --verify-included-files still filters verification strictly to AxiomProbe_*", () => {
  withTempProject(root => {
    mkdirSync(path.join(root, "dafny"));
    writeFileSync(path.join(root, "lemmascript.json"), JSON.stringify({
      "dafny-preambles": {
        StringSplit: { include: "dafny/verified-split.dfy" },
      },
    }));
    writeFileSync(path.join(root, "dafny", "verified-split.dfy"), [
      "function StringSplit(s: string, d: string): seq<string>",
      "  requires |d| > 0",
      "{ [s] }",
      "",
    ].join("\n"));

    const tsPath = path.join(root, "mixed.ts");
    const dfyPath = path.join(root, "mixed.dfy");
    const genPath = path.join(root, "mixed.dfy.gen");
    writeFileSync(tsPath, [
      "//@ backend dafny",
      "export function ext(n: number): number {",
      "  //@ extern",
      "  //@ requires n >= 0",
      "  //@ ensures \\result >= n",
      "  return n;",
      "}",
      "export function count(s: string, n: number): number {",
      "  //@ verify",
      "  //@ requires n >= 0",
      "  return s.split(':').length + ext(n);",
      "}",
      "",
    ].join("\n"));

    const init = checkFile(tsPath, { lscBin: LSC_BIN, autoGen: true });
    assert.equal(init.ok, true);

    // Add a failing user lemma in `mixed.dfy`; axiomcheck must ignore it and probe only AxiomProbe_*.
    const genText = readFileSync(genPath, "utf8");
    writeFileSync(dfyPath, `${genText}\nlemma UnrelatedUserLemma() ensures false {}\n`);

    const report = checkFile(tsPath, { lscBin: LSC_BIN });
    assert.equal(report.error, undefined);
    assert.equal(report.ok, true);
    assert.equal(report.status, "no-contradiction-found");
    assert.equal(report.targetDfy, dfyPath);
    assert.deepEqual(report.axioms.map(a => a.name), ["ext"]);
  });
});

test("Dafny crash or invalid CLI failure reports error, not not-probed", () => {
  withTempProject(root => {
    const tsPath = path.join(root, "crash.ts");
    writeFileSync(tsPath, [
      "//@ backend dafny",
      "export function ext(n: number): number {",
      "  //@ extern",
      "  //@ requires n >= 0",
      "  //@ ensures \\result >= n",
      "  return n;",
      "}",
      "",
    ].join("\n"));

    // Overflowing --verification-time-limit triggers a Dafny internal error / signal (not exit code 2).
    const report = checkFile(tsPath, { lscBin: LSC_BIN, autoGen: true, timeLimit: 2147483648 });
    assert.equal(report.ok, false);
    assert.equal(report.status, "error");
    assert.equal(report.probesRun, 0);
    assert.match(report.error ?? "", /Dafny (failed before verification|produced no probe results)/);
  });
});

test("probing .dfy passes registered proof-files and explicit --proof-file so contradictions are not lost", () => {
  withTempProject(root => {
    const tsPath = path.join(root, "demo.ts");
    const dfyPath = path.join(root, "demo.dfy");
    const genPath = path.join(root, "demo.dfy.gen");
    const lawsPath = path.join(root, "laws.dfy");

    writeFileSync(lawsPath, [
      "lemma SharedFact()",
      "  ensures true",
      "{}",
      "",
    ].join("\n"));

    writeFileSync(tsPath, [
      "//@ backend dafny",
      "export function loneSurrogate(): string {",
      "  //@ extern",
      "  //@ ensures \\result.length === 1 && \\result.charCodeAt(0) === 0xD800",
      "  return String.fromCharCode(0xD800);",
      "}",
      "export function width(s: string): number {",
      "  //@ verify",
      "  //@ ensures \\result >= 0",
      "  return loneSurrogate().length + s.length;",
      "}",
      "",
    ].join("\n"));

    writeFileSync(path.join(root, "lemmascript.json"), JSON.stringify({
      "proof-files": {
        "demo.ts": ["laws.dfy"],
      },
    }));

    // Generate demo.dfy.gen & demo.dfy, then add an unrelated lemma calling SharedFact() from laws.dfy.
    const init = checkFile(tsPath, { lscBin: LSC_BIN, autoGen: true });
    assert.equal(init.status, "contradiction-found");

    const genText = readFileSync(genPath, "utf8");
    writeFileSync(dfyPath, `${genText}\nlemma UsesSharedFact() { SharedFact(); }\n`);

    // Case 1: registered proof-files in lemmascript.json resolves SharedFact and catches the contradiction.
    const registered = checkFile(tsPath, { lscBin: LSC_BIN });
    assert.equal(registered.error, undefined);
    assert.equal(registered.ok, false);
    assert.equal(registered.status, "contradiction-found");
    assert.equal(registered.targetDfy, dfyPath);
    assert.equal(registered.findings[0].axiom.name, "loneSurrogate");

    // Case 2: without proof-files in lemmascript.json, explicit proofFiles (--proof-file) resolves SharedFact.
    writeFileSync(path.join(root, "lemmascript.json"), JSON.stringify({}));
    const withoutExplicit = checkFile(tsPath, { lscBin: LSC_BIN });
    assert.equal(withoutExplicit.status, "not-probed");
    assert.match(withoutExplicit.error ?? "", /SharedFact/);

    const withExplicit = checkFile(tsPath, { lscBin: LSC_BIN, proofFiles: [lawsPath] });
    assert.equal(withExplicit.error, undefined);
    assert.equal(withExplicit.ok, false);
    assert.equal(withExplicit.status, "contradiction-found");
    assert.equal(withExplicit.targetDfy, dfyPath);

    // Case 3: missing explicit proof file fails closed as error (not not-probed).
    const missing = checkFile(tsPath, { lscBin: LSC_BIN, proofFiles: [path.join(root, "nope.dfy")] });
    assert.equal(missing.ok, false);
    assert.equal(missing.status, "error");
    assert.match(missing.error ?? "", /Proof file not found/);
  });
});
