//@ backend dafny
// Impure `//@ extern` functions emit as Dafny `method {:axiom}` rather than
// `function {:axiom}`. Axiomcheck emits `method AxiomProbe_*` probes to catch
// contradictory postconditions on impure externs as well.

export function badClock(x: number): number {
  //@ extern
  //@ impure
  //@ requires x >= 0
  //@ ensures \result > x && \result < x
  return x;
}
