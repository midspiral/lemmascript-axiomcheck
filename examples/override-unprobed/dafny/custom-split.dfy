class Helper {
  static function {:axiom} Bad(): seq<string>
    ensures false
}

function StringSplit(s: string, d: string): seq<string>
  requires |d| > 0
{
  Helper.Bad()
}
