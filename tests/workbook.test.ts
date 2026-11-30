import { HyperFormula } from "hyperformula";
import { describe, expect, it } from "vitest";
import { computeCharges, reconcileCharges } from "../lib/allocate";
import { DEFAULT_BUDGET, EMPTY_BUDGET } from "../lib/budget";
import { buildChargesWorkbook } from "../lib/workbook";
import { colName, writeXlsx } from "../lib/xlsx";
import type { Budget } from "../lib/types";
import type { Workbook } from "../lib/xlsx";

const owner = (id: string, isBoard = false): Budget["owners"][number] => ({ id, name: id, isBoard, currentMonthly: 0 });

const unit = (id: string, type: string, commonInterest: number, ownerId: string, tags: string[] = []): Budget["units"][number] => ({
  id,
  label: id,
  type,
  commonInterest,
  ownerId,
  tags,
});

const makeBudget = (overrides: Partial<Budget>): Budget => ({
  owners: [owner("o1")],
  units: [unit("u1", "residential", 100, "o1")],
  unitTypes: [
    { name: "residential", classification: "primary" },
    { name: "commercial", classification: "primary" },
  ],
  categories: ["general"],
  policies: [
    { id: "p", name: "standard", rules: [{ unitTypes: ["residential", "commercial"], tags: [], weight: 100, method: "common_interest" }] },
  ],
  expenses: [{ id: "e", name: "exp", category: "general", amount: 100, policyId: "p" }],
  adjustments: { inflationPct: 0, reservePct: 0 },
  ...overrides,
});

// Evaluates the workbook's formulas and returns a reader for (sheet, header text, 0-based data row or column A label).
const evaluate = (workbook: Workbook) => {
  const sheets = Object.fromEntries(
    workbook.sheets.map((sheet) => [
      sheet.name,
      sheet.rows.map((row) => row.map((cell) => (cell && typeof cell === "object" ? `=${cell.f}` : cell))),
    ]),
  );
  const names = Object.entries(workbook.names).map(([name, ref]) => ({ name, expression: `=${ref}` }));
  const hf = HyperFormula.buildFromSheets(sheets, { licenseKey: "gpl-v3" }, names);
  return (sheetName: string, header: string, row: number | string) => {
    const rows = workbook.sheets.find((candidate) => candidate.name === sheetName)?.rows ?? [];
    const col = rows[0]?.indexOf(header) ?? -1;
    const rowIndex = typeof row === "number" ? row + 1 : rows.findIndex((candidate) => candidate[0] === row);
    expect([col, rowIndex], `${sheetName}!${header} ${row}`).not.toContain(-1);
    return hf.getCellValue({ sheet: hf.getSheetId(sheetName) as number, row: rowIndex, col });
  };
};

const cases: [string, Budget][] = [
  ["sample budget", DEFAULT_BUDGET],
  ["empty budget", EMPTY_BUDGET],
  ["an expense and owner but no units", makeBudget({ units: [] })],
  ["no owners, unit types or expenses", makeBudget({ owners: [], unitTypes: [], expenses: [] })],
  [
    "board share of a type-specific expense",
    makeBudget({
      owners: [owner("bob"), owner("board", true), owner("alice")],
      units: [unit("c1", "commercial", 10, "bob"), unit("c2", "commercial", 10, "board"), unit("r1", "residential", 80, "alice")],
      policies: [{ id: "p", name: "comm", rules: [{ unitTypes: ["commercial"], tags: [], weight: 100, method: "common_interest" }] }],
      expenses: [{ id: "e", name: "comm", category: "general", amount: 120, policyId: "p" }],
    }),
  ],
  [
    "board share split equally without common interest",
    makeBudget({
      owners: [owner("o1"), owner("o2"), owner("board", true)],
      units: [unit("u1", "residential", 0, "o1"), unit("u2", "residential", 0, "o2"), unit("ub", "commercial", 100, "board")],
      policies: [{ id: "p", name: "comm", rules: [{ unitTypes: ["commercial"], tags: [], weight: 100, method: "common_interest" }] }],
    }),
  ],
  ["every unit board owned", makeBudget({ owners: [owner("board", true)], units: [unit("ub", "residential", 100, "board")] })],
  [
    "offsets, incomes, inflation and reserve",
    makeBudget({
      units: [unit("c1", "commercial", 20, "o1"), unit("r1", "residential", 60, "o1"), unit("r2", "residential", 20, "o1")],
      adjustments: {
        inflationPct: 10,
        reservePct: 5,
        offsets: [{ unitType: "commercial", pct: -10 }],
        incomes: [
          { id: "i1", name: "laundry", amount: 30 },
          { id: "i2", name: "roof", amount: 12 },
        ],
      },
    }),
  ],
  [
    "every unit type has an offset",
    makeBudget({
      units: [unit("c1", "commercial", 50, "o1"), unit("r1", "residential", 50, "o1")],
      adjustments: {
        inflationPct: 0,
        reservePct: 0,
        offsets: [
          { unitType: "commercial", pct: -10 },
          { unitType: "residential", pct: 5 },
        ],
      },
    }),
  ],
  [
    "multi-rule policy with tags, equal split, missing policy and no eligible units",
    makeBudget({
      owners: [owner("o1"), owner("o2")],
      units: [unit("u1", "residential", 30, "o1", ["Hydronic"]), unit("u2", "residential", 70, "o2"), unit("c1", "commercial", 0, "o2")],
      categories: ["general", "heat"],
      policies: [
        {
          id: "p",
          name: "mixed",
          rules: [
            { unitTypes: ["residential"], tags: ["Hydronic"], weight: 40, method: "common_interest" },
            { unitTypes: ["residential", "commercial"], tags: [], weight: 50, method: "equal_per_unit" },
            { unitTypes: [], tags: [], weight: 10, method: "common_interest" },
          ],
        },
      ],
      expenses: [
        { id: "e1", name: "boiler", category: "heat", amount: 1000, policyId: "p" },
        { id: "e2", name: "orphan", category: "general", amount: 50, policyId: "" },
      ],
    }),
  ],
];

describe("buildChargesWorkbook", () => {
  it.each(cases)("formulas match computeCharges: %s", (_, budget) => {
    const result = computeCharges(budget);
    const read = evaluate(buildChargesWorkbook(budget));

    for (const charge of result.perUnit) {
      for (const [header, value] of [
        ["Board share", charge.board],
        ["Base", charge.base],
        ["Offset", charge.offset],
        ["Income", charge.income],
        ["Reserve", charge.reserve],
        ["Annual", charge.total],
        ["Monthly", charge.monthly],
      ] as const) {
        expect(read("Charges", charge.label, header), `${charge.label} ${header}`).toBeCloseTo(value);
      }
    }
    result.perOwner.forEach((charge, i) => {
      expect(read("Owners", "Annual", i), charge.name).toBeCloseTo(charge.total);
    });
    const settings = (row: number) => read("Settings", "Value", row);
    expect(settings(9)).toBeCloseTo(result.totals.total);
    expect(settings(11)).toBeCloseTo(result.unallocated);
    expect(settings(12)).toBeCloseTo(reconcileCharges(budget, result).expected);
  });
});

describe("writeXlsx", () => {
  it("names columns past Z", () => {
    expect([0, 25, 26, 51, 701, 702].map(colName)).toEqual(["A", "Z", "AA", "AZ", "ZZ", "AAA"]);
  });

  it("writes a zip with one worksheet per sheet and escaped formulas", () => {
    const bytes = writeXlsx({ sheets: [{ name: "S", rows: [["a&b", 1, { f: 'IF(A1<>"x",1,0)' }]] }], names: { N: "S!$B$1" } });
    const text = new TextDecoder().decode(bytes);
    expect(text.startsWith("PK\u0003\u0004")).toBe(true);
    expect(text).toContain("xl/worksheets/sheet1.xml");
    expect(text).toContain("<f>IF(A1&lt;&gt;&quot;x&quot;,1,0)</f>");
    expect(text).toContain('<definedName name="N">S!$B$1</definedName>');
  });

  it("skips blank cells and limits the money format to moneyCols within moneyRows", () => {
    const bytes = writeXlsx({
      sheets: [
        {
          name: "S",
          rows: [
            ["h", "h"],
            [1, 2],
            [3, null, ""],
          ],
          moneyCols: [0],
          moneyRows: [1],
        },
      ],
      names: {},
    });
    const text = new TextDecoder().decode(bytes);
    expect(text).toContain('<row r="2"><c r="A2" s="2"><v>1</v></c><c r="B2"><v>2</v></c></row>');
    expect(text).toContain('<row r="3"><c r="A3"><v>3</v></c></row>');
  });
});
