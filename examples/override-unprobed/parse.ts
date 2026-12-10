//@ backend dafny
// Overrides `StringSplit` via `dafny-preambles` with a custom Dafny file that
// hides an `{:axiom}` inside a class. Rather than attempting to parse arbitrary
// Dafny or silently reporting 0 axioms, axiomcheck fails closed with
// `incomplete-coverage` and directs the user to `dafny audit`.

export function countParts(s: string): number {
  //@ verify
  return s.split(":").length;
}
