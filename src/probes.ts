import type { DafnyAxiomInfo, GeneratedProbe } from "./types.ts";

export const PROBE_PREFIX = "AxiomProbe_";

const EDGE_VALUES: Record<string, readonly string[]> = {
  int: ["0", "1", "-1", "0xD800", "0xDFFF", "0x10000", "0x10FFFF", "0x110000"],
  nat: ["0", "1", "0xD800", "0xDFFF", "0x10000", "0x10FFFF", "0x110000"],
  bool: ["true", "false"],
  string: ['""', '"a"', '":"', '"/"', '"0"'],
  real: ["0.0", "1.0", "-1.0"],
};

const DEFAULT_ANCHOR: Record<string, string> = {
  int: "1",
  nat: "1",
  bool: "true",
  string: '":"',
  real: "1.0",
};

function sanitizeIdent(name: string): string {
  return name.replace(/[^A-Za-z0-9_]/g, "_");
}

function bareTypeParam(tp: string): string {
  const paren = tp.indexOf("(");
  return (paren < 0 ? tp : tp.slice(0, paren)).trim();
}

function probeDeclKind(axiom: DafnyAxiomInfo): "lemma" | "method" {
  return axiom.kind === "method" ? "method" : "lemma";
}

function callStatement(axiom: DafnyAxiomInfo, argExprs: readonly string[]): string {
  const typeArgs = axiom.typeParams.length > 0
    ? `<${axiom.typeParams.map(bareTypeParam).join(", ")}>`
    : "";
  const call = `${axiom.name}${typeArgs}(${argExprs.join(", ")})`;
  if (axiom.kind === "function" || axiom.kind === "predicate") {
    return `var _ := ${call};`;
  }
  if (axiom.returns.length === 0) {
    return `${call};`;
  }
  return `var ${axiom.returns.map(() => "_").join(", ")} := ${call};`;
}

function formatParams(axiom: DafnyAxiomInfo): string {
  return axiom.params.map(p => `${p.name}: ${p.type}`).join(", ");
}

function formatTypeParams(axiom: DafnyAxiomInfo): string {
  return axiom.typeParams.length > 0 ? `<${axiom.typeParams.join(", ")}>` : "";
}

/**
 * Generate concrete parameter-value tuples for edge-value probing.
 * Single-parameter primitive axioms test every edge value; multi-parameter
 * primitive axioms vary one parameter at a time around non-trivial defaults
 * so probe counts stay O(k * |edges|).
 */
function edgeTuples(axiom: DafnyAxiomInfo): Record<string, string>[] {
  if (axiom.typeParams.length > 0 || axiom.params.length === 0) return [];
  if (!axiom.params.every(p => Object.hasOwn(EDGE_VALUES, p.type))) return [];

  if (axiom.params.length === 1) {
    const p = axiom.params[0];
    return EDGE_VALUES[p.type].map(v => ({ [p.name]: v }));
  }

  const seen = new Set<string>();
  const tuples: Record<string, string>[] = [];
  const add = (tuple: Record<string, string>) => {
    const key = axiom.params.map(p => tuple[p.name]).join("\0");
    if (!seen.has(key)) {
      seen.add(key);
      tuples.push(tuple);
    }
  };

  const base: Record<string, string> = {};
  for (const p of axiom.params) base[p.name] = DEFAULT_ANCHOR[p.type];
  add(base);

  for (const p of axiom.params) {
    for (const v of EDGE_VALUES[p.type]) {
      add({ ...base, [p.name]: v });
    }
  }
  return tuples;
}

/**
 * Generate Dafny consistency probes for a list of axioms.
 *
 * Every probe has `ensures false`:
 * - A probe that verifies (`Correct`) means Dafny derived a contradiction.
 * - A probe that fails (`Errors`) or times out is inconclusive (no contradiction found).
 */
export function generateProbes(
  axioms: readonly DafnyAxiomInfo[],
  opts: { edgeValues?: boolean } = {},
): GeneratedProbe[] {
  const includeEdges = opts.edgeValues ?? true;
  const probes: GeneratedProbe[] = [];

  for (let idx = 0; idx < axioms.length; idx++) {
    const axiom = axioms[idx];
    const safe = sanitizeIdent(axiom.name);
    const declKind = probeDeclKind(axiom);
    const tp = formatTypeParams(axiom);
    const paramList = formatParams(axiom);
    const reqLines = axiom.requires.map(r => `  requires ${r}`);

    // 1. Symbolic `requires`-only probe (when requires exist) so we can tell
    //    unsatisfiable preconditions apart from contradictory postconditions.
    if (axiom.requires.length > 0) {
      const reqId = `${PROBE_PREFIX}req_${idx}_${safe}`;
      const code = [
        `lemma ${reqId}${tp}(${paramList})`,
        ...reqLines,
        `  ensures false`,
        `{}`,
      ].join("\n");
      probes.push({ id: reqId, axiom, probeKind: "requires", code });
    }

    // 2. Symbolic call probe: catches axioms whose ensures contradict the model
    //    for all valid arguments (including 0-arg axioms like `loneSurrogate()`).
    const symId = `${PROBE_PREFIX}sym_${idx}_${safe}`;
    const symCall = callStatement(axiom, axiom.params.map(p => p.name));
    const symCode = [
      `${declKind} ${symId}${tp}(${paramList})`,
      ...reqLines,
      `  ensures false`,
      `{`,
      `  ${symCall}`,
      `}`,
    ].join("\n");
    probes.push({ id: symId, axiom, probeKind: "symbolic", code: symCode });

    // 3. Edge-value probes: catches partial contradictions (e.g. `n >= 0x10000`).
    //    Uses `assert R;` rather than `requires R` so out-of-domain edge values
    //    fail verification instead of vacuously proving `ensures false`.
    if (includeEdges) {
      const tuples = edgeTuples(axiom);
      for (let eIdx = 0; eIdx < tuples.length; eIdx++) {
        const witness = tuples[eIdx];
        const edgeId = `${PROBE_PREFIX}edge_${idx}_${safe}_${eIdx}`;
        const bindings = axiom.params.map(p => `  var ${p.name}: ${p.type} := ${witness[p.name]};`);
        const guards = axiom.requires.map(r => `  assert ${r};`);
        const edgeCall = callStatement(axiom, axiom.params.map(p => p.name));
        const edgeCode = [
          `${declKind} ${edgeId}()`,
          `  ensures false`,
          `{`,
          ...bindings,
          ...guards,
          `  ${edgeCall}`,
          `}`,
        ].join("\n");
        probes.push({ id: edgeId, axiom, probeKind: "edge", witness, code: edgeCode });
      }
    }
  }

  return probes;
}

/** Assemble a standalone probe `.dfy` file that includes `targetDfyPath`. */
export function renderProbeFile(targetDfyPath: string, probes: readonly GeneratedProbe[]): string {
  const lines = [
    `// Generated by lemmascript-axiomcheck`,
    `include ${JSON.stringify(targetDfyPath.replace(/\\/g, "/"))}`,
    "",
  ];
  for (const probe of probes) {
    lines.push(probe.code);
    lines.push("");
  }
  return lines.join("\n");
}
