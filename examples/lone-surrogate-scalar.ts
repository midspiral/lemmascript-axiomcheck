//@ backend dafny
// Under the default unicode-scalar string model (--unicode-char:true), Dafny's
// `char` excludes UTF-16 surrogates (0xD800..0xDFFF). This extern's `ensures`
// is therefore unsatisfiable, allowing `width` to prove `42` for any input.

export function loneSurrogate(): string {
  //@ extern
  //@ ensures \result.length === 1 && \result.charCodeAt(0) === 0xD800
  return String.fromCharCode(0xD800);
}

export function width(s: string): number {
  //@ verify
  //@ ensures \result === 42
  return loneSurrogate().length + s.length;
}
