import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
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
  /** Explicit command or path used to invoke `lsc` (overrides `$LSC_BIN`, `$LEMMASCRIPT`, and auto-discovery). */
  readonly lscBin?: string;
  /** Optional explicit `--config=<path>` forwarded to `lsc`. */
  readonly configPath?: string;
  /** Generate edge-value probes in addition to symbolic probes (default: `true`). */
  readonly edgeValues?: boolean;
  /** Per-probe Dafny verification time limit in seconds (default: `10`). */
  readonly timeLimit?: number;
  /** Run `lsc gen --backend=dafny` whenever `.dfy.gen` is absent or stale (default: `false`). */
  readonly autoGen?: boolean;
  /** Always probe `.dfy.gen` instead of `.dfy`, even when an up-to-date `.dfy` exists (default: `false`). */
  readonly genOnly?: boolean;
  /** Extra `.dfy` proof files to pass to Dafny alongside the probed file (repeatable `--proof-file`). */
  readonly proofFiles?: readonly string[];
}

export interface LscInvocation {
  readonly command: string;
  readonly prefixArgs: readonly string[];
}

const TIMEOUT_OUTCOMES = new Set(["TimeOut", "OutOfResource", "OutOfMemory"]);

function sha256(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

/** Check that every line of `generated` appears in order in `proof` (same containment rule as `lsc`). */
function containsGeneratedLines(generated: string, proof: string): boolean {
  const genLines = generated === "" ? [] : generated.split("\n");
  const proofLines = proof.split("\n");
  let g = 0;
  for (let p = 0; p < proofLines.length && g < genLines.length; p++) {
    if (proofLines[p] === genLines[g]) g++;
  }
  return g === genLines.length;
}

/** Find `fileName` at or above `fromPath` (matching LemmaScript's `findUp`). */
function findUp(fileName: string, fromPath: string): string | null {
  let dir = path.dirname(path.resolve(fromPath));
  while (true) {
    const candidate = path.join(dir, fileName);
    if (existsSync(candidate)) return candidate;
    const parent = path.dirname(dir);
    if (parent === dir) return null;
    dir = parent;
  }
}

/**
 * Resolve `proof-files` configured for `absTs` in `lemmascript.json`
 * (preferring `info.dafny.proofFiles` when provided by `lsc`, otherwise
 * resolving `info.options["proof-files"]` relative to `lemmascript.json`).
 */
function resolveRegisteredProofFiles(
  absTs: string,
  configPath: string | undefined,
  info: TypedInfoOutput,
): string[] {
  if (Array.isArray(info.dafny.proofFiles)) {
    return info.dafny.proofFiles.map(file => path.resolve(file));
  }
  const rawMap = info.options?.["proof-files"];
  if (!rawMap || typeof rawMap !== "object" || Array.isArray(rawMap)) return [];
  const map = rawMap as Record<string, unknown>;
  const configFile = configPath ? path.resolve(configPath) : findUp("lemmascript.json", absTs);
  if (!configFile) return [];
  const configDir = path.dirname(configFile);
  const rel = path.relative(configDir, absTs);
  const relPosix = rel.replace(/\\/g, "/");
  const entry = Object.hasOwn(map, rel)
    ? map[rel]
    : Object.hasOwn(map, relPosix)
      ? map[relPosix]
      : undefined;
  if (!Array.isArray(entry)) return [];
  return entry
    .filter((f): f is string => typeof f === "string" && f.length > 0)
    .map(f => path.resolve(configDir, f));
}

function invocationForExplicit(raw: string, baseDir: string): LscInvocation {
  const isPath = raw.includes("/") || raw.includes("\\") || raw.startsWith(".");
  const resolved = isPath ? path.resolve(baseDir, raw) : raw;
  if (resolved.endsWith(".js") || resolved.endsWith(".mjs") || resolved.endsWith(".cjs")) {
    return { command: process.execPath, prefixArgs: [resolved] };
  }
  return { command: resolved, prefixArgs: [] };
}

/**
 * Resolve how to invoke LemmaScript's `lsc` CLI:
 *   1. Explicit path/command (`explicitBin` or `$LSC_BIN`)
 *   2. `$LEMMASCRIPT` or `$LEMMASCRIPT_ROOT` checkout (`<root>/tools/dist/lsc.js` or direct `.js`)
 *   3. Installed `lemmascript` in `cwd`'s `node_modules` or peer dependency tree (`lemmascript/tools/dist/lsc.js`)
 *   4. Sibling checkout (`LemmaScript/tools/dist/lsc.js` or `../LemmaScript/tools/dist/lsc.js`)
 *   5. `lsc` on `PATH`
 */
export function resolveLsc(explicitBin?: string, cwd = process.cwd()): LscInvocation {
  const explicit = explicitBin || process.env.LSC_BIN;
  if (explicit) {
    return invocationForExplicit(explicit, process.cwd());
  }

  const envRoot = process.env.LEMMASCRIPT || process.env.LEMMASCRIPT_ROOT;
  if (envRoot) {
    const candidate = envRoot.endsWith(".js") || envRoot.endsWith(".mjs") || envRoot.endsWith(".cjs")
      ? path.resolve(process.cwd(), envRoot)
      : path.resolve(process.cwd(), envRoot, "tools/dist/lsc.js");
    if (existsSync(candidate)) {
      return { command: process.execPath, prefixArgs: [candidate] };
    }
  }

  for (const base of [path.join(cwd, "package.json"), path.join(process.cwd(), "package.json"), import.meta.url]) {
    try {
      const req = createRequire(base);
      const resolved = req.resolve("lemmascript/tools/dist/lsc.js");
      return { command: process.execPath, prefixArgs: [resolved] };
    } catch {
      // try next resolution root
    }
  }

  const pkgDir = path.dirname(fileURLToPath(import.meta.url));
  for (const candidate of [
    path.resolve(cwd, "LemmaScript/tools/dist/lsc.js"),
    path.resolve(cwd, "../LemmaScript/tools/dist/lsc.js"),
    path.resolve(pkgDir, "../../LemmaScript/tools/dist/lsc.js"),
  ]) {
    if (existsSync(candidate)) {
      return { command: process.execPath, prefixArgs: [candidate] };
    }
  }

  return { command: "lsc", prefixArgs: [] };
}

function invokeLsc(inv: LscInvocation, args: readonly string[], cwd: string) {
  return spawnSync(inv.command, [...inv.prefixArgs, ...args], { cwd, encoding: "utf8" });
}

function errorReport(
  file: string,
  error: string,
  axioms: readonly DafnyAxiomInfo[] = [],
  unprobedAxioms: readonly UnprobedAxiom[] = [],
  targetDfy: string | null = null,
  probesRun = 0,
  status: "error" | "not-probed" = "error",
  fallbackReason?: string,
): FileCheckReport {
  return {
    file,
    targetDfy,
    ...(fallbackReason !== undefined ? { fallbackReason } : {}),
    axioms,
    unprobedAxioms,
    probesRun,
    probesTimedOut: 0,
    status,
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
  const cwd = path.dirname(absTs);
  const lsc = resolveLsc(opts.lscBin, cwd);
  const lscLabel = lsc.prefixArgs[0] ?? lsc.command;
  const configArgs = opts.configPath ? [`--config=${path.resolve(opts.configPath)}`] : [];

  // 1. Ask `lsc info --typed --axioms` for active axioms, companion paths, freshness hash, and verifier flags.
  const infoRes = invokeLsc(lsc, ["info", "--typed", "--axioms", ...configArgs, absTs], cwd);
  if (infoRes.error) {
    return errorReport(absTs, `Failed to invoke lsc (${lscLabel}): ${infoRes.error.message}`);
  }
  if (infoRes.status !== 0) {
    return errorReport(absTs, `lsc info --typed --axioms failed (exit ${infoRes.status}): ${(infoRes.stderr || infoRes.stdout).trim()}`);
  }

  let info: TypedInfoOutput;
  try {
    info = JSON.parse(infoRes.stdout) as TypedInfoOutput;
  } catch (err) {
    return errorReport(absTs, `Invalid JSON from lsc info --typed --axioms: ${err instanceof Error ? err.message : String(err)}`);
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
    return errorReport(absTs, "lsc info --typed --axioms did not include dafny.axioms/genPath/genHash/dfyPath/verifyFlags; upgrade lsc");
  }

  const axioms = info.dafny.axioms;
  const unprobedAxioms = info.dafny.unprobedAxioms ?? [];
  if (axioms.length === 0) {
    const status = classifyStatus([], unprobedAxioms);
    return {
      file: absTs,
      targetDfy: !opts.genOnly && existsSync(info.dafny.dfyPath)
        ? info.dafny.dfyPath
        : existsSync(info.dafny.genPath)
          ? info.dafny.genPath
          : existsSync(info.dafny.dfyPath)
            ? info.dafny.dfyPath
            : null,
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
  const dfyPath = info.dafny.dfyPath;
  const isFresh = () => existsSync(genPath) && sha256(readFileSync(genPath, "utf8")) === info.dafny.genHash;

  if (!isFresh()) {
    if (opts.autoGen) {
      const genRes = invokeLsc(lsc, ["gen", "--backend=dafny", ...configArgs, absTs], cwd);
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

  // Prefer `.dfy` when it exists and contains every line of fresh `.dfy.gen` in order
  // (so hand-written proof helpers referenced by specs resolve); otherwise probe `.dfy.gen`.
  const genText = readFileSync(genPath, "utf8");
  let targetDfy = genPath;
  let fallbackReason: string | undefined;
  if (!opts.genOnly && existsSync(dfyPath)) {
    if (containsGeneratedLines(genText, readFileSync(dfyPath, "utf8"))) {
      targetDfy = dfyPath;
    } else {
      fallbackReason = `${path.basename(dfyPath)} is out of sync with ${path.basename(genPath)}; probed ${path.basename(genPath)} instead (run \`lsc regen\` to update ${path.basename(dfyPath)})`;
    }
  }

  // Pass registered `proof-files` (when probing `.dfy`) plus any explicit `--proof-file` args.
  const registeredProofs = targetDfy === dfyPath ? resolveRegisteredProofFiles(absTs, opts.configPath, info) : [];
  const explicitProofs = (opts.proofFiles ?? []).map(f => path.resolve(f));
  const extraProofFiles = [...new Set([...registeredProofs, ...explicitProofs])];
  for (const pf of extraProofFiles) {
    if (!existsSync(pf)) {
      return errorReport(absTs, `Proof file not found: ${pf}`, axioms, unprobedAxioms, targetDfy, 0);
    }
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
      ...extraProofFiles,
    ];

    const dafnyRes = spawnSync("dafny", dafnyArgs, { cwd: tempDir, encoding: "utf8" });
    if (dafnyRes.error) {
      return errorReport(absTs, `Failed to run dafny: ${dafnyRes.error.message}`, axioms, unprobedAxioms, targetDfy, 0, "error", fallbackReason);
    }

    // Dafny exit code 2 is specifically parse/resolution/typecheck failure (`not-probed`);
    // crashes/signals (`status === null`), CLI/internal errors, and unexplained empty logs stay `error`.
    const exitLabel = dafnyRes.signal ? `signal ${dafnyRes.signal}` : `exit ${dafnyRes.status}`;
    const isResolveFailure = dafnyRes.status === 2;
    const fallbackPrefix = isResolveFailure && fallbackReason ? `${fallbackReason}. ` : "";

    if (!existsSync(logPath)) {
      return errorReport(
        absTs,
        `${fallbackPrefix}Dafny failed before verification (${exitLabel}): ${(dafnyRes.stdout + "\n" + dafnyRes.stderr).trim()}`,
        axioms,
        unprobedAxioms,
        targetDfy,
        0,
        isResolveFailure ? "not-probed" : "error",
        fallbackReason,
      );
    }

    const logText = readFileSync(logPath, "utf8");
    const results = parseDafnyTextLog(logText);
    if (results.size === 0) {
      return errorReport(
        absTs,
        `${fallbackPrefix}Dafny produced no probe results (${exitLabel}): ${(dafnyRes.stdout + "\n" + dafnyRes.stderr).trim()}`,
        axioms,
        unprobedAxioms,
        targetDfy,
        0,
        isResolveFailure ? "not-probed" : "error",
        fallbackReason,
      );
    }

    const { findings, probesTimedOut } = analyzeProbeResults(probes, results);
    const status = classifyStatus(findings, unprobedAxioms);
    return {
      file: absTs,
      targetDfy,
      ...(fallbackReason !== undefined ? { fallbackReason } : {}),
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
