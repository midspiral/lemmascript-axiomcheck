#!/usr/bin/env node
/**
 * lemmascript-axiomcheck — experimental consistency diagnostic for LemmaScript Dafny {:axiom}s.
 *
 * Consumes `lsc info --typed --axioms` and probes every active `{:axiom}` (externs,
 * built-in preambles, and `dafny-preambles` overrides) with Dafny `ensures false`
 * symbolic and edge-value probes. Any probe that verifies indicates an
 * unsatisfiable axiom under the active verification model.
 */

import { existsSync, readFileSync, realpathSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { checkFile } from "./runner.ts";
import type { FileCheckReport } from "./types.ts";

function readPackageVersion(): string {
  try {
    const pkgPath = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../package.json");
    const parsed = JSON.parse(readFileSync(pkgPath, "utf8")) as { version?: string };
    return parsed.version ?? "0.0.0";
  } catch {
    return "0.0.0";
  }
}

function usage(exitCode = 1): never {
  const log = exitCode === 0 ? console.log : console.error;
  log("Usage: lemmascript-axiomcheck [options] [<file.ts> ...]");
  log("  --lsc=<cmd>        Path or command for lsc (default: $LSC_BIN, $LEMMASCRIPT, local lemmascript, or 'lsc')");
  log("  --config=<path>    Pin lemmascript.json (forwarded to lsc)");
  log("  --symbolic-only    Run symbolic probes only (skip concrete edge-value probes)");
  log("  --time-limit=<sec> Per-probe Dafny verification time limit (default: 10)");
  log("  --gen              Run `lsc gen --backend=dafny` if .dfy.gen is absent or stale");
  log("  --gen-only         Always probe .dfy.gen instead of .dfy");
  log("  --proof-file=<p>   Pass an extra .dfy proof file to Dafny (repeatable)");
  log("  --json             Print machine-readable JSON report");
  log("  -v, --version      Print package version");
  log("  -h, --help         Print this help message");
  log("With no file arguments, reads entries from LemmaScript-files.txt.");
  process.exit(exitCode);
}

function readManifestFiles(): string[] {
  if (!existsSync("LemmaScript-files.txt")) {
    console.error("ERROR: no file given and no LemmaScript-files.txt found.");
    process.exit(1);
  }
  return readFileSync("LemmaScript-files.txt", "utf8")
    .split("\n")
    .map(line => line.trim())
    .filter(line => line.length > 0 && !line.startsWith("#"))
    .map(line => line.split(/\s+/)[0]);
}

export function runCli(args: readonly string[]): void {
  let lscBin: string | undefined;
  let configPath: string | undefined;
  let edgeValues = true;
  let timeLimit = 10;
  let autoGen = false;
  let genOnly = false;
  let json = false;
  const proofFiles: string[] = [];
  const files: string[] = [];

  for (const arg of args) {
    if (arg === "-h" || arg === "--help") usage(0);
    else if (arg === "-v" || arg === "--version") {
      console.log(readPackageVersion());
      return;
    } else if (arg.startsWith("--lsc=")) lscBin = arg.slice("--lsc=".length);
    else if (arg.startsWith("--config=")) configPath = arg.slice("--config=".length);
    else if (arg === "--symbolic-only") edgeValues = false;
    else if (arg === "--gen") autoGen = true;
    else if (arg === "--gen-only") genOnly = true;
    else if (arg.startsWith("--proof-file=")) {
      const pf = arg.slice("--proof-file=".length);
      if (!pf) {
        console.error("ERROR: --proof-file requires a path");
        process.exit(1);
      }
      proofFiles.push(pf);
    }
    else if (arg === "--json") json = true;
    else if (arg.startsWith("--time-limit=")) {
      const val = arg.slice("--time-limit=".length);
      if (!/^[1-9]\d*$/.test(val)) {
        console.error(`ERROR: invalid --time-limit: ${val}`);
        process.exit(1);
      }
      timeLimit = parseInt(val, 10);
    } else if (arg.startsWith("-")) {
      console.error(`ERROR: unknown flag: ${arg}`);
      process.exit(1);
    } else {
      files.push(arg);
    }
  }

  const targets = files.length > 0 ? files : readManifestFiles();
  const reports: FileCheckReport[] = targets.map(file =>
    checkFile(file, { lscBin, configPath, edgeValues, timeLimit, autoGen, genOnly, proofFiles }),
  );

  if (json) {
    console.log(JSON.stringify(reports, null, 2));
  } else {
    for (const r of reports) {
      const timeoutNote = r.probesTimedOut > 0 ? `, ${r.probesTimedOut} timed out (inconclusive)` : "";
      const unprobedNote = r.unprobedAxioms.length > 0
        ? `, ${r.unprobedAxioms.length} unprobed override axiom(s)`
        : "";
      if (r.status === "not-probed") {
        console.error(`NOT-PROBED ${r.file}: ${r.axioms.length} axiom(s) could not be probed — ${r.error}`);
      } else if (r.error) {
        console.error(`ERROR ${r.file}: ${r.error}`);
      } else if (r.findings.length > 0 || r.unprobedAxioms.length > 0) {
        const contradictions = r.findings.filter(f => f.kind !== "vacuous-requires").length;
        const vacuous = r.findings.filter(f => f.kind === "vacuous-requires").length;
        const summary = [
          contradictions > 0 ? `${contradictions} contradiction(s)` : "",
          vacuous > 0 ? `${vacuous} vacuous precondition(s)` : "",
          r.unprobedAxioms.length > 0 ? `${r.unprobedAxioms.length} unprobed override axiom(s)` : "",
        ].filter(Boolean).join(", ");
        console.error(`FAIL ${r.file}: ${summary} (${r.axioms.length} probed axiom(s), ${r.probesRun} probes${timeoutNote})`);
        for (const f of r.findings) console.error(`  - ${f.message}`);
        for (const u of r.unprobedAxioms) {
          const where = u.file ? `${u.file}:${u.line}` : `inline preamble '${u.preamble}' line ${u.line}`;
          console.error(`  - unprobed {:axiom}/@Axiom in dafny-preambles override (${where}); audit with \`dafny audit\``);
        }
      } else if (r.axioms.length === 0) {
        console.log(`OK ${r.file}: 0 axioms (nothing to probe)`);
      } else {
        console.log(`OK ${r.file}: ${r.axioms.length} axiom(s), ${r.probesRun} probe(s) — no contradiction found${timeoutNote}${unprobedNote}`);
      }
      if (r.fallbackReason && r.status !== "not-probed") {
        console.error(`  note: ${r.fallbackReason}`);
      }
    }
  }

  if (reports.some(r => !r.ok)) process.exit(1);
}

function isMainModule(): boolean {
  if (!process.argv[1]) return false;
  const selfPath = fileURLToPath(import.meta.url);
  try {
    return realpathSync(process.argv[1]) === realpathSync(selfPath);
  } catch {
    return path.resolve(process.argv[1]) === selfPath;
  }
}

if (isMainModule()) {
  runCli(process.argv.slice(2));
}
