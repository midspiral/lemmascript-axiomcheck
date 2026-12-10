//@ backend dafny
// Partial contradiction: under the default unicode-scalar model, this extern
// wrongly states UTF-16 surrogate-pair behavior for astral code points
// (n >= 0x10000). The symbolic probe misses it because BMP inputs (n < 0x10000)
// remain satisfiable; the edge-value probe catches it at witness n = 0x10000.

export function codePointText(n: number): string {
  //@ extern
  //@ requires 0 <= n && n <= 0x10FFFF && (n < 0xD800 || n > 0xDFFF)
  //@ ensures n >= 0x10000 ==> \result.length === 2 && \result.charCodeAt(0) === 0xD800
  //@ ensures n < 0x10000 ==> \result.length === 1
  return String.fromCodePoint(n);
}
