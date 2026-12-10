/**
 * Subset of `lsc info --typed` JSON consumed by `lemmascript-axiomcheck`.
 * Zero imports from LemmaScript internals — talks solely over the CLI contract.
 */

export type DafnyAxiomKind = "function" | "predicate" | "lemma" | "method";
export type DafnyAxiomSource = "extern" | "preamble" | "preamble-override";

export interface DafnyAxiomParam {
  readonly name: string;
  readonly type: string;
}

export interface DafnyAxiomInfo {
  readonly name: string;
  readonly kind: DafnyAxiomKind;
  readonly source: DafnyAxiomSource;
  readonly typeParams: readonly string[];
  readonly params: readonly DafnyAxiomParam[];
  readonly returnType: string | null;
  readonly returns: readonly DafnyAxiomParam[];
  readonly requires: readonly string[];
  readonly file?: string;
}

export interface TypedInfoDafny {
  readonly emittedNames?: Record<string, string>;
  readonly genPath?: string;
  readonly genHash?: string;
  readonly dfyPath?: string;
  readonly verifyFlags?: readonly string[];
  readonly axioms?: readonly DafnyAxiomInfo[];
  readonly error?: string;
}

export interface TypedInfoOutput {
  readonly schema: number;
  readonly lemmascript: string;
  readonly file: string;
  readonly backendDirective: string | null;
  readonly dafny: TypedInfoDafny;
}

export type ProbeKind = "requires" | "symbolic" | "edge";

export interface GeneratedProbe {
  readonly id: string;
  readonly axiom: DafnyAxiomInfo;
  readonly probeKind: ProbeKind;
  readonly witness?: Record<string, string>;
  readonly code: string;
}

export type FindingKind =
  | "vacuous-requires"
  | "unsatisfiable-ensures"
  | "unsatisfiable-ensures-at-edge";

export interface AxiomFinding {
  readonly kind: FindingKind;
  readonly axiom: DafnyAxiomInfo;
  readonly probeId: string;
  readonly witness?: Record<string, string>;
  readonly message: string;
}

export type ReportStatus =
  | "no-contradiction-found"
  | "vacuous-requires"
  | "contradiction-found"
  | "error";

export interface FileCheckReport {
  readonly file: string;
  readonly targetDfy: string | null;
  readonly axioms: readonly DafnyAxiomInfo[];
  readonly probesRun: number;
  readonly probesTimedOut: number;
  readonly status: ReportStatus;
  readonly findings: readonly AxiomFinding[];
  readonly ok: boolean;
  readonly error?: string;
}
