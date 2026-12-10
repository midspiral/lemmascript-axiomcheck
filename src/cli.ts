#!/usr/bin/env node
/**
 * lemmascript-axiomcheck — consistency checker for LemmaScript Dafny {:axiom}s.
 *
 * Consumes `lsc info --typed` and probes every active `{:axiom}` (externs,
 * built-in preambles, and `dafny-preambles` overrides) with Dafny `ensures false`
 * symbolic and edge-value probes. Any probe that verifies indicates an
 * unsatisfiable axiom under the active verification model.
 */

import { existsSync, readFileSync } from "node:fs";
import { checkFile } from "./runner.ts";
import type { FileCheckReport } from "./types.ts";

function usage(): never {
  console.error("Usage: lemmascript-axiomcheck [options] [<file.ts> ...]");
  console.error("  --lsc=<cmd>        Path or command for lsc (default: $LSC_BIN or 'lsc')");
  console.error("  --config=<path>    Pin lemmascript.json (forwarded to lsc)");
  console.error("  --symbolic-only    Run symbolic probes only (skip concrete edge-value probes)");
  console.error("  --time-limit=<sec> Per-probe Dafny verification time limit (default: 10)");
  console.error("  --gen              Run `lsc gen --backend=dafny` if .dfy.gen is absent");
  console.error("  --json             Print machine-readable JSON report");
  console.error("With no file arguments, reads entries from LemmaScript-files.txt.");
  process.exit(1);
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

function main() {
  const args = process.argv.slice(2);
  let lscBin: string | undefined;
  let configPath: string | undefined;
  let edgeValues = true;
  let timeLimit = 10;
  let autoGen = false;
  let json = false;
  const files: string[] = [];

  for (const arg of args) {
    if (arg === "-h" || arg === "--help") usage();
    else if (arg.startsWith("--lsc=")) lscBin = arg.slice("--lsc=".length);
    else if (arg.startsWith("--config=")) configPath = arg.slice("--config=".length);
    else if (arg === "--symbolic-only") edgeValues = false;
    else if (arg === "--gen") autoGen = true;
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
    checkFile(file, { lscBin, configPath, edgeValues, timeLimit, autoGen }),
  );

  if (json) {
    console.log(JSON.stringify(reports, null, 2));
  } else {
    for (const r of reports) {
      const timeoutNote = r.probesTimedOut > 0 ? `, ${r.probesTimedOut} timed out (inconclusive)` : "";
      const unprobedNote = r.unprobedAxioms.length > 0
        ? `, ${r.unprobedAxioms.length} unprobed override axiom(s)`
        : "";
      if (r.error) {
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
    }
  }

  if (reports.some(r => !r.ok)) process.exit(1);
}

main();
