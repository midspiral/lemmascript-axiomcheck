import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { generateProbes, PROBE_PREFIX, renderProbeFile } from "./probes.ts";
import type { AxiomFinding, FileCheckReport, GeneratedProbe, TypedInfoOutput } from "./types.ts";

export interface CheckFileOptions {
  /** Command/path used to invoke `lsc` (default: `"lsc"`). */
  readonly lscBin?: string;
  /** Optional explicit `--config=<path>` forwarded to `lsc`. */
  readonly configPath?: string;
  /** Generate edge-value probes in addition to symbolic probes (default: `true`). */
  readonly edgeValues?: boolean;
  /** Per-probe Dafny verification time limit in seconds (default: `10`). */
  readonly timeLimit?: number;
  /** Run `lsc gen --backend=dafny` first if neither `.dfy.gen` nor `.dfy` exists (default: `false`). */
  readonly autoGen?: boolean;
}

function resolveLscBin(raw: string): string {
  return raw.includes("/") || raw.includes("\\") || raw.startsWith(".") ? path.resolve(raw) : raw;
}

function invokeLsc(lscBin: string, args: readonly string[], cwd: string) {
  const resolved = resolveLscBin(lscBin);
  // Support invoking a `.js` or `.mjs` CLI script directly via node as well as an installed binary.
  if (resolved.endsWith(".js") || resolved.endsWith(".mjs")) {
    return spawnSync(process.execPath, [resolved, ...args], { cwd, encoding: "utf8" });
  }
  return spawnSync(resolved, [...args], { cwd, encoding: "utf8" });
}

/**
 * Parse Dafny `--log-format text` output into a map from member name to whether
 * every reported check (`correctness`, `well-formedness`) had outcome `Correct`.
 */
export function parseDafnyTextLog(text: string): Map<string, { allCorrect: boolean; outcomes: string[] }> {
  const results = new Map<string, { allCorrect: boolean; outcomes: string[] }>();
  for (const m of text.matchAll(/^Results for (.+?) \([a-z-]+\)\r?\n\s+Overall outcome: (\S+)/gm)) {
    const name = m[1];
    const outcome = m[2];
    const entry = results.get(name) ?? { allCorrect: true, outcomes: [] };
    entry.outcomes.push(outcome);
    if (outcome !== "Correct") entry.allCorrect = false;
    results.set(name, entry);
  }
  return results;
}

function formatWitness(witness: Record<string, string>): string {
  return Object.entries(witness).map(([k, v]) => `${k} = ${v}`).join(", ");
}

/**
 * Interpret per-probe Dafny outcomes into axiom consistency findings.
 * A probe whose outcome is `Correct` proved `ensures false` -> contradiction!
 */
export function analyzeProbeResults(
  probes: readonly GeneratedProbe[],
  results: ReadonlyMap<string, { allCorrect: boolean; outcomes: string[] }>,
): AxiomFinding[] {
  const provedFalse = new Set<string>();
  for (const [member, entry] of results.entries()) {
    if (entry.outcomes.length > 0 && entry.allCorrect) {
      provedFalse.add(member);
    }
  }

  // Group probes by axiom index (preserving probe order).
  const byAxiom = new Map<string, GeneratedProbe[]>();
  for (const probe of probes) {
    const key = `${probe.axiom.source}:${probe.axiom.name}:${probe.axiom.file ?? ""}`;
    const list = byAxiom.get(key) ?? [];
    list.push(probe);
    byAxiom.set(key, list);
  }

  const findings: AxiomFinding[] = [];
  for (const group of byAxiom.values()) {
    const reqProbe = group.find(p => p.probeKind === "requires");
    const symProbe = group.find(p => p.probeKind === "symbolic");
    const reqContradiction = reqProbe !== undefined && provedFalse.has(reqProbe.id);
    const symContradiction = symProbe !== undefined && provedFalse.has(symProbe.id);

    if (reqContradiction) {
      findings.push({
        kind: "unsatisfiable-requires",
        axiom: reqProbe.axiom,
        probeId: reqProbe.id,
        message: `${reqProbe.axiom.source} '${reqProbe.axiom.name}': requires clauses are unsatisfiable under the active model`,
      });
      continue;
    }

    if (symContradiction) {
      findings.push({
        kind: "unsatisfiable-ensures",
        axiom: symProbe.axiom,
        probeId: symProbe.id,
        message: `${symProbe.axiom.source} '${symProbe.axiom.name}': ensures are unsatisfiable under the active model`,
      });
      continue;
    }

    // Report the first concrete edge-value witness that proves `false` for this axiom.
    for (const edge of group) {
      if (edge.probeKind !== "edge" || !provedFalse.has(edge.id)) continue;
      const w = edge.witness ? formatWitness(edge.witness) : "";
      findings.push({
        kind: "unsatisfiable-ensures-at-edge",
        axiom: edge.axiom,
        probeId: edge.id,
        witness: edge.witness,
        message: `${edge.axiom.source} '${edge.axiom.name}': ensures are unsatisfiable at (${w}) under the active model`,
      });
      break;
    }
  }

  return findings;
}

/** Check all active `{:axiom}` declarations for a single LemmaScript TypeScript file. */
export function checkFile(tsPath: string, opts: CheckFileOptions = {}): FileCheckReport {
  const absTs = path.resolve(tsPath);
  const lscBin = opts.lscBin ?? process.env.LSC_BIN ?? "lsc";
  const cwd = path.dirname(absTs);
  const configArgs = opts.configPath ? [`--config=${path.resolve(opts.configPath)}`] : [];

  // 1. Ask `lsc info --typed` for active axioms, companion paths, and verifier flags.
  const infoRes = invokeLsc(lscBin, ["info", "--typed", ...configArgs, absTs], cwd);
  if (infoRes.error) {
    return {
      file: absTs,
      targetDfy: null,
      axioms: [],
      probesRun: 0,
      findings: [],
      ok: false,
      error: `Failed to invoke lsc (${lscBin}): ${infoRes.error.message}`,
    };
  }
  if (infoRes.status !== 0) {
    return {
      file: absTs,
      targetDfy: null,
      axioms: [],
      probesRun: 0,
      findings: [],
      ok: false,
      error: `lsc info --typed failed (exit ${infoRes.status}): ${(infoRes.stderr || infoRes.stdout).trim()}`,
    };
  }

  let info: TypedInfoOutput;
  try {
    info = JSON.parse(infoRes.stdout) as TypedInfoOutput;
  } catch (err) {
    return {
      file: absTs,
      targetDfy: null,
      axioms: [],
      probesRun: 0,
      findings: [],
      ok: false,
      error: `Invalid JSON from lsc info --typed: ${err instanceof Error ? err.message : String(err)}`,
    };
  }

  if (info.dafny?.error) {
    return {
      file: absTs,
      targetDfy: null,
      axioms: [],
      probesRun: 0,
      findings: [],
      ok: false,
      error: `Dafny info error: ${info.dafny.error}`,
    };
  }

  if (!Array.isArray(info.dafny?.axioms) || !info.dafny.genPath || !info.dafny.dfyPath || !info.dafny.verifyFlags) {
    return {
      file: absTs,
      targetDfy: null,
      axioms: [],
      probesRun: 0,
      findings: [],
      ok: false,
      error: "lsc info --typed did not include dafny.axioms/genPath/dfyPath/verifyFlags; upgrade lsc",
    };
  }

  const axioms = info.dafny.axioms;
  if (axioms.length === 0) {
    return {
      file: absTs,
      targetDfy: existsSync(info.dafny.genPath) ? info.dafny.genPath : existsSync(info.dafny.dfyPath) ? info.dafny.dfyPath : null,
      axioms: [],
      probesRun: 0,
      findings: [],
      ok: true,
    };
  }

  // 2. Locate the emitted Dafny companion (prefer `.dfy.gen` so unfinished `.dfy` proofs
  //    don't block axiom checking; optionally run `lsc gen` if requested).
  let targetDfy: string | null = null;
  if (existsSync(info.dafny.genPath)) targetDfy = info.dafny.genPath;
  else if (existsSync(info.dafny.dfyPath)) targetDfy = info.dafny.dfyPath;
  else if (opts.autoGen) {
    const genRes = invokeLsc(lscBin, ["gen", "--backend=dafny", ...configArgs, absTs], cwd);
    if (genRes.status !== 0) {
      return {
        file: absTs,
        targetDfy: null,
        axioms,
        probesRun: 0,
        findings: [],
        ok: false,
        error: `lsc gen failed: ${(genRes.stderr || genRes.stdout).trim()}`,
      };
    }
    if (existsSync(info.dafny.genPath)) targetDfy = info.dafny.genPath;
  }

  if (!targetDfy) {
    return {
      file: absTs,
      targetDfy: null,
      axioms,
      probesRun: 0,
      findings: [],
      ok: false,
      error: `Generated Dafny artifact not found (${info.dafny.genPath}); run \`lsc gen\` or pass --gen`,
    };
  }

  // 3. Emit probes into a temporary `.dfy` file and run Dafny only on `AxiomProbe_*`.
  const probes = generateProbes(axioms, { edgeValues: opts.edgeValues ?? true });
  const tempDir = mkdtempSync(path.join(tmpdir(), "lsc-axiomcheck-"));
  try {
    const probePath = path.join(tempDir, "probes.dfy");
    const logPath = path.join(tempDir, "results.txt");
    writeFileSync(probePath, renderProbeFile(targetDfy, probes));

    const timeLimit = opts.timeLimit ?? 10;
    const dafnyArgs = [
      "verify",
      ...info.dafny.verifyFlags,
      `--filter-symbol=${PROBE_PREFIX}`,
      "--verification-time-limit",
      String(timeLimit),
      "--log-format",
      `text;LogFileName=${logPath}`,
      probePath,
    ];

    const dafnyRes = spawnSync("dafny", dafnyArgs, { cwd: tempDir, encoding: "utf8" });
    if (dafnyRes.error) {
      return {
        file: absTs,
        targetDfy,
        axioms,
        probesRun: probes.length,
        findings: [],
        ok: false,
        error: `Failed to run dafny: ${dafnyRes.error.message}`,
      };
    }

    // Fail closed if Dafny failed to parse or resolve the probe file (no results log).
    if (!existsSync(logPath)) {
      return {
        file: absTs,
        targetDfy,
        axioms,
        probesRun: probes.length,
        findings: [],
        ok: false,
        error: `Dafny failed before verification (exit ${dafnyRes.status}): ${(dafnyRes.stdout + "\n" + dafnyRes.stderr).trim()}`,
      };
    }

    const logText = readFileSync(logPath, "utf8");
    const results = parseDafnyTextLog(logText);
    if (results.size === 0) {
      return {
        file: absTs,
        targetDfy,
        axioms,
        probesRun: probes.length,
        findings: [],
        ok: false,
        error: `Dafny produced no probe results (exit ${dafnyRes.status}): ${(dafnyRes.stdout + "\n" + dafnyRes.stderr).trim()}`,
      };
    }

    const findings = analyzeProbeResults(probes, results);
    return {
      file: absTs,
      targetDfy,
      axioms,
      probesRun: probes.length,
      findings,
      ok: findings.length === 0,
    };
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
  }
}
