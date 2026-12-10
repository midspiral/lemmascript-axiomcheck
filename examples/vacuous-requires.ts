//@ backend dafny
// Contradictory precondition (n > 10 && n < 5): an empty input domain is
// logically consistent, not an axiom contradiction, so axiomcheck reports
// `vacuous-requires` distinctly from `unsatisfiable-ensures`.

export function impossibleInput(n: number): number {
  //@ extern
  //@ requires n > 10 && n < 5
  //@ ensures \result === n + 1
  return n + 1;
}
