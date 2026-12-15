import type { Workbook } from "../lib/xlsx";

// Test-only evaluator for the formula subset buildChargesWorkbook writes. Unknown syntax or functions throw, so new formulas
// that need more of Excel fail loudly here instead of evaluating wrong.

type Scalar = number | string | boolean | null;
type Value = Scalar | Scalar[][];
type Expr = () => Value;

// A spreadsheet error such as #N/A or #DIV/0!: IFERROR catches it, anything else propagates.
class FormulaError extends Error {}

// Valid Excel this evaluator does not support yet.
class NotImplementedError extends Error {}

const TOKEN =
  /\s*(?:"((?:[^"]|"")*)"|(\d+(?:\.\d+)?)|((?:\w+!)?\$?[A-Z]+\$?\d+(?::\$?[A-Z]+\$?\d+)?)(?![\w(])|([A-Za-z_]\w*)|(<>|<=|>=|[-+*/=<>(),]))/y;

const colIndex = (letters: string) => [...letters].reduce((n, ch) => n * 26 + ch.charCodeAt(0) - 64, 0) - 1;

const num = (v: Value): number => {
  if (v === null || typeof v === "boolean") return Number(v);
  if (typeof v === "number") return v;
  throw new FormulaError(`not a number: ${JSON.stringify(v)}`);
};

const flat = (v: Value): Scalar[] => (Array.isArray(v) ? v.flat() : [v]);
const nums = (v: Value) => flat(v).map((x) => (typeof x === "number" ? x : 0));

// Excel equality: blank matches 0 or "", text compares case-insensitively.
const equals = (a: Value, b: Value) => {
  const norm = (x: Value, other: Value) =>
    x === null ? (typeof other === "string" ? "" : 0) : typeof x === "string" ? x.toLowerCase() : x;
  return norm(a, b) === norm(b, a);
};

const compare = (op: string, a: Value, b: Value): boolean => {
  if (op === "=") return equals(a, b);
  if (op === "<>") return !equals(a, b);
  const [x, y] = [num(a), num(b)];
  return op === "<" ? x < y : op === ">" ? x > y : op === "<=" ? x <= y : x >= y;
};

const FUNCTIONS: Record<string, (args: Expr[]) => Value> = {
  IF: ([cond, then, otherwise]) => (num(cond?.() ?? null) !== 0 ? (then?.() ?? 0) : (otherwise?.() ?? false)),
  IFERROR: ([value, fallback]) => {
    try {
      return value?.() ?? null;
    } catch (error) {
      if (error instanceof FormulaError) return fallback?.() ?? null;
      throw error;
    }
  },
  OR: (args) => args.some((arg) => flat(arg()).some((x) => num(x) !== 0)),
  SUM: (args) => args.flatMap((arg) => nums(arg())).reduce((a, b) => a + b, 0),
  SUMPRODUCT: ([a, b]) => {
    const ys = nums(b?.() ?? null);
    return nums(a?.() ?? null).reduce((sum, x, i) => sum + x * (ys[i] ?? 0), 0);
  },
  SUMIF: ([range, criterion, sumRange]) => {
    const key = criterion?.() ?? null;
    const values = nums(sumRange?.() ?? null);
    return flat(range?.() ?? null).reduce((sum: number, x, i) => (equals(x, key) ? sum + (values[i] ?? 0) : sum), 0);
  },
  VLOOKUP: ([key, table, col, approximate]) => {
    if (num(approximate?.() ?? true) !== 0) throw new NotImplementedError("only exact VLOOKUP is supported");
    const k = key?.() ?? null;
    const rows = table?.() ?? null;
    if (!Array.isArray(rows)) throw new Error("VLOOKUP needs a range");
    const found = rows.find((row) => equals(row[0] ?? null, k));
    if (!found) throw new FormulaError(`#N/A: ${JSON.stringify(k)}`);
    return found[num(col?.() ?? null) - 1] ?? null;
  },
};

// Returns a reader for the computed value of a 0-based (row, col) cell on a sheet.
export const evaluateWorkbook = (workbook: Workbook) => {
  const sheets = new Map(workbook.sheets.map((sheet) => [sheet.name, sheet.rows]));
  const cache = new Map<string, Scalar>();

  const cellValue = (sheet: string, row: number, col: number): Scalar => {
    const key = `${sheet}!${row},${col}`;
    if (!cache.has(key)) {
      const rows = sheets.get(sheet);
      if (!rows) throw new Error(`no sheet ${sheet}`);
      const cell = rows[row]?.[col] ?? null;
      const value = cell !== null && typeof cell === "object" ? formula(cell.f, sheet) : cell;
      if (Array.isArray(value)) throw new Error(`${key} evaluates to a range`);
      cache.set(key, value);
    }
    return cache.get(key) ?? null;
  };

  const reference = (ref: string, sheet: string): Value => {
    const [, prefix, ...corners] = /^(?:(\w+)!)?\$?([A-Z]+)\$?(\d+)(?::\$?([A-Z]+)\$?(\d+))?$/.exec(ref) ?? [];
    const [col1, row1, col2, row2] = corners;
    if (!col1 || !row1) throw new Error(`bad reference ${ref}`);
    const target = prefix ?? sheet;
    const [c1, r1] = [colIndex(col1), Number(row1) - 1];
    if (!col2 || !row2) return cellValue(target, r1, c1);
    const [c2, r2] = [colIndex(col2), Number(row2) - 1];
    return Array.from({ length: r2 - r1 + 1 }, (_, r) => Array.from({ length: c2 - c1 + 1 }, (_, c) => cellValue(target, r1 + r, c1 + c)));
  };

  const formula = (text: string, sheet: string): Value => {
    const tokens: { kind: "str" | "num" | "ref" | "name" | "op"; text: string }[] = [];
    TOKEN.lastIndex = 0;
    while (TOKEN.lastIndex < text.length) {
      const start = TOKEN.lastIndex;
      const m = TOKEN.exec(text);
      if (!m) throw new NotImplementedError(`cannot tokenize ${text} at ${start}`);
      const [, str, number, ref, name, op] = m;
      if (str !== undefined) tokens.push({ kind: "str", text: str.replaceAll('""', '"') });
      else if (number) tokens.push({ kind: "num", text: number });
      else if (ref) tokens.push({ kind: "ref", text: ref });
      else if (name) tokens.push({ kind: "name", text: name });
      else if (op) tokens.push({ kind: "op", text: op });
    }
    let pos = 0;
    const peek = () => tokens[pos]?.text;
    const expect = (t: string) => {
      if (tokens[pos++]?.text !== t) throw new Error(`expected ${t} at token ${pos - 1} of ${text}`);
    };

    const comparison = (): Expr => {
      const left = additive();
      const op = peek();
      if (op && ["=", "<>", "<", ">", "<=", ">="].includes(op)) {
        pos++;
        const right = additive();
        return () => compare(op, left(), right());
      }
      return left;
    };
    const additive = (): Expr => {
      let left = term();
      for (let op = peek(); op === "+" || op === "-"; op = peek()) {
        pos++;
        const [l, r, sign] = [left, term(), op === "+" ? 1 : -1];
        left = () => num(l()) + sign * num(r());
      }
      return left;
    };
    const term = (): Expr => {
      let left = unary();
      for (let op = peek(); op === "*" || op === "/"; op = peek()) {
        pos++;
        const [l, r, divide] = [left, unary(), op === "/"];
        left = () => {
          const [x, y] = [num(l()), num(r())];
          if (divide && y === 0) throw new FormulaError("#DIV/0!");
          return divide ? x / y : x * y;
        };
      }
      return left;
    };
    const unary = (): Expr => {
      if (peek() !== "-") return primary();
      pos++;
      const operand = unary();
      return () => -num(operand());
    };
    const primary = (): Expr => {
      const token = tokens[pos++];
      if (!token) throw new Error(`unexpected end of ${text}`);
      const { kind, text: t } = token;
      if (kind === "num") return () => Number(t);
      if (kind === "str") return () => t;
      if (kind === "ref") return () => reference(t, sheet);
      if (kind === "op" && t === "(") {
        const inner = comparison();
        expect(")");
        return inner;
      }
      if (kind === "name" && peek() === "(") {
        const fn = FUNCTIONS[t];
        if (!fn) throw new NotImplementedError(`unsupported function ${t}`);
        pos++;
        const args: Expr[] = [];
        while (peek() !== ")") {
          if (args.length) expect(",");
          args.push(comparison());
        }
        pos++;
        return () => fn(args);
      }
      const target = kind === "name" ? workbook.names[t] : undefined;
      if (!target) throw new NotImplementedError(`unexpected ${t} in ${text}`);
      return () => reference(target, sheet);
    };

    const expr = comparison();
    if (pos !== tokens.length) throw new Error(`trailing tokens in ${text}`);
    return expr();
  };

  return cellValue;
};
