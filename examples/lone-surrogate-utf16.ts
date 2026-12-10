//@ backend dafny
//@ option string-semantics javascript-utf16
//@ option dafny-library local
// Sound twin of lone-surrogate-scalar.ts: under javascript-utf16
// (--unicode-char:false), Dafny's `char` is a 16-bit UTF-16 code unit, so
// `0xD800` is a valid character and the extern's postcondition is satisfiable.

export function loneSurrogate(): string {
  //@ extern
  //@ ensures \result.length === 1 && \result.charCodeAt(0) === 0xD800
  return String.fromCharCode(0xD800);
}
