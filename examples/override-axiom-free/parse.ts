//@ backend dafny
// Overrides `StringSplit` via `dafny-preambles` with a verified, axiom-free
// Dafny implementation. Both `axioms` and `unprobedAxioms` drop to 0.

export function countParts(s: string): number {
  //@ verify
  return s.split(":").length;
}
