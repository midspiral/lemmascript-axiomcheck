import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { generateProbes, PROBE_PREFIX, renderProbeFile } from "./probes.ts";
import type {
  AxiomFinding,
  DafnyAxiomInfo,
  FileCheckReport,
  GeneratedProbe,
  ReportStatus,
  TypedInfoOutput,
  UnprobedAxiom,
} from "./types.ts";

export interface CheckFileOptions {
  /** Command/path used to invoke `lsc` (default: `"lsc"`). */
  readonly lscBin?: string;
  /** Optional explicit `--config=<path>` forwarded to `lsc`. */
  readonly configPath?: string;
  /** Generate edge-value probes in addition to symbolic probes (default: `true`). */
  readonly edgeValues?: boolean;
  /** Per-probe Dafny verification time limit in seconds (default: `10`). */
  readonly timeLimit?: number;
  /** Run `lsc gen --backend=dafny` whenever `.dfy.gen` is absent or stale (default: `false`). */
  readonly autoGen?: boolean;
}

const TIMEOUT_OUTCOMES = new Set(["TimeOut", "OutOfResource", "OutOfMemory"]);

function sha256(text: string): string {
  return createHash("sha256").update(text).digest("hex");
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

function errorReport(
  file: string,
  error: string,
  axioms: readonly DafnyAxiomInfo[] = [],
  unprobedAxioms: readonly UnprobedAxiom[] = [],
  targetDfy: string | null = null,
  probesRun = 0,
): FileCheckReport {
  return {
    file,
    targetDfy,
    axioms,
    unprobedAxioms,
    probesRun,
    probesTimedOut: 0,
    status: "error",
    findings: [],
    ok: false,
    error,
  };
}

/**
 * Parse Dafny `--log-format text` output into per-member verification outcomes.
 */
export function parseDafnyTextLog(
  text: string,
): Map<string, { allCorrect: boolean; timedOut: boolean; outcomes: string[] }> {
  const results = new Map<string, { allCorrect: boolean; timedOut: boolean; outcomes: string[] }>();
  for (const m of text.matchAll(/^Results for (.+?) \([a-z-]+\)\r?\n\s+Overall outcome: (\S+)/gm)) {
    const name = m[1];
    const outcome = m[2];
    const entry = results.get(name) ?? { allCorrect: true, timedOut: false, outcomes: [] };
    entry.outcomes.push(outcome);
    if (outcome !== "Correct") entry.allCorrect = false;
    if (TIMEOUT_OUTCOMES.has(outcome)) entry.timedOut = true;
    results.set(name, entry);
  }
  return results;
}

function formatWitness(witness: Record<string, string>): string {
  return Object.entries(witness).map(([k, v]) => `${k} = ${v}`).join(", ");
}

/**
 * Interpret per-probe Dafny outcomes into axiom findings.
 * - A `requires` probe that verifies (`Correct`) shows a vacuous precondition
 *   (empty input domain — logically consistent, but usually a spec mistake).
 * - A `symbolic` or `edge` call probe that verifies (`Correct`) proves a
 *   genuine contradiction from the axiom's `ensures`.
 * - Failed or timed-out probes are inconclusive (no contradiction found).
 */
export function analyzeProbeResults(
  probes: readonly GeneratedProbe[],
  results: ReadonlyMap<string, { allCorrect: boolean; timedOut: boolean; outcomes: string[] }>,
): { findings: AxiomFinding[]; probesTimedOut: number } {
  const provedFalse = new Set<string>();
  let probesTimedOut = 0;
  for (const probe of probes) {
    const entry = results.get(probe.id);
    if (!entry || entry.outcomes.length === 0) continue;
    if (entry.allCorrect) provedFalse.add(probe.id);
    else if (entry.timedOut) probesTimedOut++;
  }

  // Group probes by axiom (preserving probe order).
  const byAxiom = new Map<string, GeneratedProbe[]>();
  for (const probe of probes) {
    const key = `${probe.axiom.source}:${probe.axiom.name}`;
    const list = byAxiom.get(key) ?? [];
    list.push(probe);
    byAxiom.set(key, list);
  }

  const findings: AxiomFinding[] = [];
  for (const group of byAxiom.values()) {
    const reqProbe = group.find(p => p.probeKind === "requires");
    const symProbe = group.find(p => p.probeKind === "symbolic");
    const reqVacuous = reqProbe !== undefined && provedFalse.has(reqProbe.id);
    const symContradiction = symProbe !== undefined && provedFalse.has(symProbe.id);

    if (reqVacuous) {
      findings.push({
        kind: "vacuous-requires",
        axiom: reqProbe.axiom,
        probeId: reqProbe.id,
        message: `${reqProbe.axiom.source} '${reqProbe.axiom.name}': vacuous preconditions (requires clauses are unsatisfiable under the active model; input domain is empty)`,
      });
      continue;
    }

    if (symContradiction) {
      findings.push({
        kind: "unsatisfiable-ensures",
        axiom: symProbe.axiom,
        probeId: symProbe.id,
        message: `${symProbe.axiom.source} '${symProbe.axiom.name}': contradiction found (ensures are unsatisfiable under the active model)`,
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
        message: `${edge.axiom.source} '${edge.axiom.name}': contradiction found at (${w}) (ensures are unsatisfiable under the active model)`,
      });
      break;
    }
  }

  return { findings, probesTimedOut };
}

function classifyStatus(
  findings: readonly AxiomFinding[],
  unprobedAxioms: readonly UnprobedAxiom[],
): ReportStatus {
  if (findings.some(f => f.kind !== "vacuous-requires")) return "contradiction-found";
  if (findings.length > 0) return "vacuous-requires";
  if (unprobedAxioms.length > 0) return "incomplete-coverage";
  return "no-contradiction-found";
}

/** Check all active `{:axiom}` declarations for a single LemmaScript TypeScript file. */
export function checkFile(tsPath: string, opts: CheckFileOptions = {}): FileCheckReport {
  const absTs = path.resolve(tsPath);
  const lscBin = opts.lscBin ?? process.env.LSC_BIN ?? "lsc";
  const cwd = path.dirname(absTs);
  const configArgs = opts.configPath ? [`--config=${path.resolve(opts.configPath)}`] : [];

  // 1. Ask `lsc info --typed` for active axioms, companion paths, freshness hash, and verifier flags.
  const infoRes = invokeLsc(lscBin, ["info", "--typed", ...configArgs, absTs], cwd);
  if (infoRes.error) {
    return errorReport(absTs, `Failed to invoke lsc (${lscBin}): ${infoRes.error.message}`);
  }
  if (infoRes.status !== 0) {
    return errorReport(absTs, `lsc info --typed failed (exit ${infoRes.status}): ${(infoRes.stderr || infoRes.stdout).trim()}`);
  }

  let info: TypedInfoOutput;
  try {
    info = JSON.parse(infoRes.stdout) as TypedInfoOutput;
  } catch (err) {
    return errorReport(absTs, `Invalid JSON from lsc info --typed: ${err instanceof Error ? err.message : String(err)}`);
  }

  if (info.dafny?.error) {
    return errorReport(absTs, `Dafny info error: ${info.dafny.error}`);
  }

  if (
    !Array.isArray(info.dafny?.axioms) ||
    !info.dafny.genPath ||
    !info.dafny.genHash ||
    !info.dafny.dfyPath ||
    !info.dafny.verifyFlags
  ) {
    return errorReport(absTs, "lsc info --typed did not include dafny.axioms/genPath/genHash/dfyPath/verifyFlags; upgrade lsc");
  }

  const axioms = info.dafny.axioms;
  const unprobedAxioms = info.dafny.unprobedAxioms ?? [];
  if (axioms.length === 0) {
    const status = classifyStatus([], unprobedAxioms);
    return {
      file: absTs,
      targetDfy: existsSync(info.dafny.genPath) ? info.dafny.genPath : existsSync(info.dafny.dfyPath) ? info.dafny.dfyPath : null,
      axioms: [],
      unprobedAxioms,
      probesRun: 0,
      probesTimedOut: 0,
      status,
      findings: [],
      ok: unprobedAxioms.length === 0,
    };
  }

  // 2. Ensure `.dfy.gen` exists and matches the current TypeScript emission (`genHash`).
  const genPath = info.dafny.genPath;
  const isFresh = () => existsSync(genPath) && sha256(readFileSync(genPath, "utf8")) === info.dafny.genHash;

  if (!isFresh()) {
    if (opts.autoGen) {
      const genRes = invokeLsc(lscBin, ["gen", "--backend=dafny", ...configArgs, absTs], cwd);
      if (genRes.status !== 0) {
        return errorReport(absTs, `lsc gen failed: ${(genRes.stderr || genRes.stdout).trim()}`, axioms, unprobedAxioms);
      }
      if (!isFresh()) {
        return errorReport(absTs, `Generated Dafny artifact (${genPath}) still does not match emitted hash after lsc gen`, axioms, unprobedAxioms);
      }
    } else if (!existsSync(genPath)) {
      return errorReport(absTs, `Generated Dafny artifact not found (${genPath}); run \`lsc gen\` or pass --gen`, axioms, unprobedAxioms);
    } else {
      return errorReport(
        absTs,
        `Stale generated Dafny artifact (${genPath} does not match current TypeScript); run \`lsc gen\`/\`lsc regen\` or pass --gen`,
        axioms,
        unprobedAxioms,
      );
    }
  }

  // 3. Emit probes into a temporary `.dfy` file and run Dafny only on `AxiomProbe_*`.
  const probes = generateProbes(axioms, { edgeValues: opts.edgeValues ?? true });
  const tempDir = mkdtempSync(path.join(tmpdir(), "lsc-axiomcheck-"));
  try {
    const probePath = path.join(tempDir, "probes.dfy");
    const logPath = path.join(tempDir, "results.txt");
    writeFileSync(probePath, renderProbeFile(genPath, probes));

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
      return errorReport(absTs, `Failed to run dafny: ${dafnyRes.error.message}`, axioms, unprobedAxioms, genPath, probes.length);
    }

    // Fail closed if Dafny failed to parse or resolve the probe file (no results log).
    if (!existsSync(logPath)) {
      return errorReport(
        absTs,
        `Dafny failed before verification (exit ${dafnyRes.status}): ${(dafnyRes.stdout + "\n" + dafnyRes.stderr).trim()}`,
        axioms,
        unprobedAxioms,
        genPath,
        probes.length,
      );
    }

    const logText = readFileSync(logPath, "utf8");
    const results = parseDafnyTextLog(logText);
    if (results.size === 0) {
      return errorReport(
        absTs,
        `Dafny produced no probe results (exit ${dafnyRes.status}): ${(dafnyRes.stdout + "\n" + dafnyRes.stderr).trim()}`,
        axioms,
        unprobedAxioms,
        genPath,
        probes.length,
      );
    }

    const { findings, probesTimedOut } = analyzeProbeResults(probes, results);
    const status = classifyStatus(findings, unprobedAxioms);
    return {
      file: absTs,
      targetDfy: genPath,
      axioms,
      unprobedAxioms,
      probesRun: probes.length,
      probesTimedOut,
      status,
      findings,
      ok: findings.length === 0 && unprobedAxioms.length === 0,
    };
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
  }
}
