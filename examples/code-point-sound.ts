//@ backend dafny
// Sound twin of code-point-edge.ts under the default unicode-scalar model:
// every valid scalar code point 0..0x10FFFF (excluding surrogates) is a single
// Dafny `char`, so `\result.length === 1 && \result.charCodeAt(0) === n` holds.

export function codePointText(n: number): string {
  //@ extern
  //@ requires 0 <= n && n <= 0x10FFFF && (n < 0xD800 || n > 0xDFFF)
  //@ ensures \result.length === 1 && \result.charCodeAt(0) === n
  return String.fromCodePoint(n);
}
