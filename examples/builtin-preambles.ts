//@ backend dafny
// Exercises all 5 built-in axiomatic preambles emitted by LemmaScript:
// StringSplit, SeqSort, SeqSortBy, StringToLower, and StringToUpper.

export function useBuiltins(s: string, xs: number[]): number {
  //@ verify
  const parts = s.split(":");
  const bare = [...xs].sort();
  const custom = [...xs].sort((a, b) => b - a);
  const low = s.toLowerCase();
  const up = s.toUpperCase();
  return parts.length + bare.length + custom.length + low.length + up.length;
}
