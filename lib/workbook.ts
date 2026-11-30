import { isEligible } from "./allocate";
import { ALLOCATION_METHOD_LABELS } from "./types";
import { colName } from "./xlsx";
import type { Budget, PolicyRule, Unit } from "./types";
import type { Cell, Workbook } from "./xlsx";

// Spreadsheet version of computeCharges written as live formulas, so the math can be audited and tweaked in Excel.
// The Charges sheet has one column per unit. Its rows are, top to bottom: unit attributes, the rules x units
// allocation matrix (rule amount * normalized Eligibility row), then each later step (board share, offsets,
// income, reserve) as one row. tests/workbook.test.ts evaluates these formulas and checks them against computeCharges.

const cell = (col: number, row: number) => `${colName(col)}${row}`;
const abs = (col: number, row: number) => `$${colName(col)}$${row}`;
const range = (col1: number, row1: number, col2: number, row2: number) => `${abs(col1, row1)}:${abs(col2, row2)}`;
const f = (formula: string): Cell => ({ f: formula });

// mask * weight / SUMPRODUCT(masks, weights), falling back to an equal split over the mask when no masked weight is positive.
// The same normalization splits rules, the board share, and the offset rebalance.
const share = (mask: string, masks: string, weight: string, weights: string) =>
  `IF(SUMPRODUCT(${masks},${weights})>0,${mask}*${weight}/SUMPRODUCT(${masks},${weights}),IF(SUM(${masks})>0,${mask}/SUM(${masks}),0))`;

// Charges sheet columns; unit columns start at C_UNITS.
const C = { expense: 0, policy: 1, weight: 2, method: 3, ruleAmount: 4, eligible: 5, unallocated: 6, total: 7 } as const;
const C_UNITS = 8;
const E_UNITS = 4;
const E_RULE_ROW = 3;

// One per-unit row of the Charges sheet. `at(key)` is this unit's cell in another line, `all(key)` that line across every unit.
type Line = {
  key: string;
  label: string;
  // Rendered with the money format and summed into the Total column.
  money?: boolean;
  value: (line: { unit: Unit; col: number; at: (key: string) => string; all: (key: string) => string }) => Cell;
};

type RuleRow = { expenseRow: number; policy: string; rule: PolicyRule | null };

export const buildChargesWorkbook = (budget: Budget): Workbook => {
  const { units, owners, expenses } = budget;
  const n = units.length;
  const lastUnitCol = C_UNITS + n - 1;

  const policyById = new Map(budget.policies.map((policy) => [policy.id, policy]));
  // An expense without a policy gets one rule row with no eligible units, so its amount shows up as unallocated.
  const ruleRows = expenses.flatMap((expense, k): RuleRow[] => {
    const policy = expense.policyId ? policyById.get(expense.policyId) : undefined;
    return policy
      ? policy.rules.map((rule) => ({ expenseRow: k + 2, policy: policy.name, rule }))
      : [{ expenseRow: k + 2, policy: "(none)", rule: null }];
  });

  const incomes = budget.adjustments.incomes ?? [];
  const offsetPct = new Map((budget.adjustments.offsets ?? []).map((offset) => [offset.unitType, offset.pct]));
  const offsetTypes = [...new Set([...budget.unitTypes.map((type) => type.name), ...offsetPct.keys()])];
  const ownerRange = range(0, 2, 1, owners.length + 1);

  const attributes: Line[] = [
    { key: "type", label: "Type", value: ({ unit }) => unit.type },
    { key: "owner", label: "Owner", value: ({ unit }) => owners.find((owner) => owner.id === unit.ownerId)?.name ?? "" },
    { key: "ci", label: "Common interest", value: ({ unit }) => unit.commonInterest },
    {
      key: "paying",
      label: "Paying",
      value: ({ at }) => f(owners.length ? `1-IFERROR(VLOOKUP(${at("owner")},Owners!${ownerRange},2,0),0)` : "1"),
    },
    {
      key: "offsetPct",
      label: "Offset %",
      value: ({ at }) => f(offsetTypes.length ? `IFERROR(VLOOKUP(${at("type")},TypeOffsets,2,0),0)` : "0"),
    },
    { key: "recipient", label: "Offset recipient", value: ({ at }) => f(`${at("paying")}*IF(${at("offsetPct")}=0,1,0)`) },
  ];
  const ruleStart = attributes.length + 2;
  const lastRule = ruleStart + ruleRows.length - 1;

  const pipeline: Line[] = [
    {
      key: "direct",
      label: "Direct",
      money: true,
      value: ({ col }) => f(ruleRows.length ? `SUM(${range(col, ruleStart, col, lastRule)})` : "0"),
    },
    // The board units' direct charges, spread over the paying units.
    {
      key: "boardShare",
      label: "Board share",
      money: true,
      value: ({ at, all }) =>
        f(
          `${share(at("paying"), all("paying"), at("ci"), all("ci"))}*(SUM(${all("direct")})-SUMPRODUCT(${all("paying")},${all("direct")}))`,
        ),
    },
    { key: "base", label: "Base", money: true, value: ({ at }) => f(`${at("paying")}*${at("direct")}+${at("boardShare")}`) },
    { key: "ownOffset", label: "Own offset", money: true, value: ({ at }) => f(`${at("base")}*${at("offsetPct")}/100`) },
    // Zero-sum: every own offset is moved onto the recipients.
    {
      key: "offset",
      label: "Offset",
      money: true,
      value: ({ at, all }) =>
        f(`${at("ownOffset")}-${share(at("recipient"), all("recipient"), at("ci"), all("ci"))}*SUM(${all("ownOffset")})`),
    },
    {
      key: "income",
      label: "Income",
      money: true,
      value: ({ at, all }) => f(`IF(SUM(${all("base")})>0,-${at("base")}*OtherIncome/SUM(${all("base")}),0)`),
    },
    { key: "reserve", label: "Reserve", money: true, value: ({ at }) => f(`(${at("base")}+${at("offset")}+${at("income")})*Reserve/100`) },
    { key: "total", label: "Annual", money: true, value: ({ at }) => f(`${at("base")}+${at("offset")}+${at("income")}+${at("reserve")}`) },
    { key: "monthly", label: "Monthly", money: true, value: ({ at }) => f(`${at("total")}/12`) },
  ];
  const pipelineStart = lastRule + 2;

  const lineRow = new Map([
    ...attributes.map((line, k): [string, number] => [line.key, k + 2]),
    ...pipeline.map((line, k): [string, number] => [line.key, pipelineStart + k]),
  ]);
  const rowOf = (key: string) => lineRow.get(key) as number;
  const all = (key: string) => range(C_UNITS, rowOf(key), lastUnitCol, rowOf(key));
  const lineRows = (lines: Line[]): Cell[][] =>
    lines.map((line) => {
      const label: Cell[] = [line.label, ...Array<Cell>(C.total - 1).fill("")];
      const total = line.money && n ? f(`SUM(${all(line.key)})`) : null;
      return [
        ...label,
        total,
        ...units.map((unit, i) => line.value({ unit, col: C_UNITS + i, at: (key) => cell(C_UNITS + i, rowOf(key)), all })),
      ];
    });
  const totalOf = (key: string) => f(`Charges!${abs(C.total, rowOf(key))}`);

  const charges: Cell[][] = [
    [
      "Expense",
      "Policy",
      "Weight %",
      "Method",
      "Rule amount",
      "Eligible units",
      "Unallocated",
      "Total",
      ...units.map((unit) => unit.label),
    ],
    ...lineRows(attributes),
    ...ruleRows.map(({ expenseRow, policy, rule }, r) => {
      const row = ruleStart + r;
      const eligRowNum = E_RULE_ROW + r;
      const elig = (i: number) => `Eligibility!${cell(E_UNITS + i, eligRowNum)}`;
      const eligRow = `Eligibility!$${colName(E_UNITS)}${eligRowNum}:$${colName(E_UNITS + n - 1)}${eligRowNum}`;
      const hasEligible = `$${colName(C.eligible)}${row}`;
      return [
        f(`Expenses!${abs(0, expenseRow)}`),
        policy,
        rule?.weight ?? 100,
        rule ? ALLOCATION_METHOD_LABELS[rule.method] : "",
        f(`Expenses!${abs(2, expenseRow)}*(1+Inflation/100)*${cell(C.weight, row)}/100`),
        f(`SUM(${eligRow})`),
        // Unallocated when no unit is eligible, or when every eligible unit is the board's and nobody else pays.
        f(`IF(OR(${cell(C.eligible, row)}=0,SUM(${all("paying")})=0),${cell(C.ruleAmount, row)},0)`),
        f(n ? `SUM(${range(C_UNITS, row, lastUnitCol, row)})` : "0"),
        ...units.map((_, i) => {
          const ci = `${colName(C_UNITS + i)}$${rowOf("ci")}`;
          const split = `IF($${colName(C.method)}${row}="${ALLOCATION_METHOD_LABELS.equal_per_unit}",${elig(i)}/${hasEligible},${share(elig(i), eligRow, ci, all("ci"))})`;
          return f(`IF(${hasEligible}=0,0,$${colName(C.ruleAmount)}${row}*${split})`);
        }),
      ];
    }),
    [],
    ...lineRows(pipeline),
  ];

  // Settings: inputs at the top (named), results below, then the income and offset tables.
  const incomeStart = 18;
  const offsetStart = incomeStart + incomes.length + 2;
  const expenseTotal = expenses.length ? `SUM(Expenses!${range(2, 2, 2, expenses.length + 1)})` : "0";
  const settings: Cell[][] = [
    ["Setting", "Value"],
    ["Inflation %", budget.adjustments.inflationPct],
    ["Reserve %", budget.adjustments.reservePct],
    ["Other income", f(incomes.length ? `SUM(${range(1, incomeStart, 1, incomeStart + incomes.length - 1)})` : "0")],
    [],
    ["Result", "Annual"],
    ["Base", totalOf("base")],
    ["Offset", totalOf("offset")],
    ["Income", totalOf("income")],
    ["Reserve", totalOf("reserve")],
    ["Total", totalOf("total")],
    ["Monthly", totalOf("monthly")],
    ["Unallocated", f(ruleRows.length ? `SUM(Charges!${range(C.unallocated, ruleStart, C.unallocated, lastRule)})` : "0")],
    // Same check as reconcileCharges: offsets and the board share only move money between units.
    ["Expected total", f(`(${expenseTotal}*(1+Inflation/100)-OtherIncome)*(1+Reserve/100)`)],
    ["Total - expected", f("B11-B14")],
    [],
    ["Income", "Amount"],
    ...incomes.map((income) => [income.name, income.amount]),
    [],
    ["Unit type", "Offset %"],
    ...offsetTypes.map((type) => [type, offsetPct.get(type) ?? 0]),
  ];

  const expenseSheet: Cell[][] = [
    ["Expense", "Category", "Amount", "Policy"],
    ...expenses.map((expense) => [expense.name, expense.category, expense.amount, policyById.get(expense.policyId)?.name ?? "(none)"]),
  ];

  const eligibility: Cell[][] = [
    ["Expense", "Policy", "Unit types", "Tags", ...units.map((unit) => unit.label)],
    ["", "", "", "Type", ...units.map((unit) => unit.type)],
    ...ruleRows.map(({ expenseRow, policy, rule }) => [
      f(`Expenses!${abs(0, expenseRow)}`),
      policy,
      rule?.unitTypes.join(", ") ?? "",
      rule?.tags.join(", ") ?? "",
      ...units.map((unit) => (rule && isEligible(rule, unit) ? 1 : 0)),
    ]),
  ];

  // shortcut: owners and units are matched by name, so duplicate owner names merge; switch to an owner key row if that matters.
  const ownerSheet: Cell[][] = [
    ["Owner", "Board", "Annual", "Monthly", "Current monthly", "Monthly change"],
    ...owners.map((owner, i) => {
      const row = i + 2;
      return [
        owner.name,
        owner.isBoard ? 1 : 0,
        f(n ? `SUMIF(Charges!${all("owner")},${cell(0, row)},Charges!${all("total")})` : "0"),
        f(`${cell(2, row)}/12`),
        owner.currentMonthly,
        f(`${cell(3, row)}-${cell(4, row)}`),
      ];
    }),
  ];

  const ruleRowIndices = ruleRows.map((_, r) => ruleStart + r - 1);
  const moneyLineIndices = pipeline.filter((line) => line.money).map((line) => rowOf(line.key) - 1);
  return {
    sheets: [
      { name: "Settings", rows: settings, moneyCols: [1] },
      { name: "Expenses", rows: expenseSheet, moneyCols: [2] },
      { name: "Eligibility", rows: eligibility },
      {
        name: "Charges",
        rows: charges,
        moneyCols: [C.ruleAmount, C.unallocated, C.total, ...units.map((_, i) => C_UNITS + i)],
        moneyRows: [...ruleRowIndices, ...moneyLineIndices],
      },
      { name: "Owners", rows: ownerSheet, moneyCols: [2, 3, 4, 5] },
    ],
    names: {
      Inflation: "Settings!$B$2",
      Reserve: "Settings!$B$3",
      OtherIncome: "Settings!$B$4",
      ...(offsetTypes.length ? { TypeOffsets: `Settings!${range(0, offsetStart, 1, offsetStart + offsetTypes.length - 1)}` } : {}),
    },
  };
};
