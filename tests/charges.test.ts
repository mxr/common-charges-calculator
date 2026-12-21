import { compressToEncodedURIComponent } from "lz-string";
import { describe, expect, it } from "vitest";
import { computeCharges, reconcileCharges } from "../lib/allocate";
import { DEFAULT_BUDGET, makeId, normalizeBudget, splitCurrentByUnit, validateBudget } from "../lib/budget";
import { formatCurrency, formatPercent, toNumber } from "../lib/format";
import { parseOwnerLines, parseUnitLines, parseUnitTypeLines } from "../lib/parse";
import { exportBudgetJson, parseBudgetJson, parseBudgetUrl, serializeBudgetUrl } from "../lib/serialize";
import type { Budget } from "../lib/types";

const owner = (id: string, isBoard = false): Budget["owners"][number] => ({ id, name: id, isBoard, currentMonthly: 0 });

const unit = (id: string, type: string, commonInterest: number, ownerId: string, tags: string[] = []): Budget["units"][number] => ({
  id,
  label: id,
  type,
  commonInterest,
  ownerId,
  tags,
});

const ut = (name: string, classification: Budget["unitTypes"][number]["classification"] = "primary"): Budget["unitTypes"][number] => ({
  name,
  classification,
});

const makeBudget = (overrides: Partial<Budget>): Budget => ({
  owners: [owner("o1")],
  units: [unit("u1", "residential", 100, "o1")],
  unitTypes: [ut("residential"), ut("commercial")],
  categories: ["general"],
  policies: [
    { id: "p", name: "standard", rules: [{ unitTypes: ["residential", "commercial"], tags: [], weight: 100, method: "common_interest" }] },
  ],
  expenses: [{ id: "e", name: "exp", category: "general", amount: 100, policyId: "p" }],
  adjustments: { inflationPct: 0, reservePct: 0 },
  ...overrides,
});

const chargeFor = (budget: Budget, unitId: string) => {
  const result = computeCharges(budget);
  const found = result.perUnit.find((entry) => entry.unitId === unitId);
  if (!found) {
    throw new Error(`no charge for ${unitId}`);
  }
  return found;
};

describe("computeCharges allocation methods", () => {
  it("splits by common interest", () => {
    const budget = makeBudget({
      units: [unit("u1", "residential", 30, "o1"), unit("u2", "residential", 70, "o1")],
    });
    expect(chargeFor(budget, "u1").total).toBeCloseTo(30);
    expect(chargeFor(budget, "u2").total).toBeCloseTo(70);
  });

  it("splits equally per unit regardless of common interest", () => {
    const budget = makeBudget({
      units: [unit("u1", "residential", 10, "o1"), unit("u2", "residential", 80, "o1"), unit("u3", "residential", 10, "o1")],
      expenses: [{ id: "e", name: "fiber", category: "general", amount: 90, policyId: "p" }],
      policies: [{ id: "p", name: "per-unit", rules: [{ unitTypes: ["residential"], tags: [], weight: 100, method: "equal_per_unit" }] }],
    });
    for (const id of ["u1", "u2", "u3"]) {
      expect(chargeFor(budget, id).total).toBeCloseTo(30);
    }
  });

  it("falls back to equal split when eligible common interest is zero", () => {
    const budget = makeBudget({
      units: [unit("u1", "residential", 0, "o1"), unit("u2", "residential", 0, "o1")],
    });
    expect(chargeFor(budget, "u1").total).toBeCloseTo(50);
    expect(chargeFor(budget, "u2").total).toBeCloseTo(50);
  });
});

describe("computeCharges policies", () => {
  it("excludes commercial units (elevator)", () => {
    const budget = makeBudget({
      units: [unit("u1", "residential", 60, "o1"), unit("u2", "commercial", 40, "o1")],
      policies: [
        { id: "p", name: "no-commercial", rules: [{ unitTypes: ["residential"], tags: [], weight: 100, method: "common_interest" }] },
      ],
    });
    expect(chargeFor(budget, "u1").total).toBeCloseTo(100);
    expect(chargeFor(budget, "u2").total).toBeCloseTo(0);
  });

  it("applies a multi-rule 5/95 super split", () => {
    const budget = makeBudget({
      units: [unit("comm", "commercial", 20, "o1"), unit("res1", "residential", 50, "o1"), unit("res2", "residential", 30, "o1")],
      expenses: [{ id: "e", name: "super", category: "general", amount: 1000, policyId: "p" }],
      policies: [
        {
          id: "p",
          name: "super",
          rules: [
            { unitTypes: ["commercial"], tags: [], weight: 5, method: "common_interest" },
            { unitTypes: ["residential"], tags: [], weight: 95, method: "common_interest" },
          ],
        },
      ],
    });
    expect(chargeFor(budget, "comm").total).toBeCloseTo(50);
    expect(chargeFor(budget, "res1").total).toBeCloseTo(950 * (50 / 80));
    expect(chargeFor(budget, "res2").total).toBeCloseTo(950 * (30 / 80));
  });

  it.each([
    { id: "no rule tags reaches every unit of the type", tags: [], expected: { hyd1: 20, hyd2: 30, plain: 50 } },
    { id: "rule tags narrow to units with any listed tag", tags: ["hydronic"], expected: { hyd1: 40, hyd2: 60, plain: 0 } },
    { id: "unmatched rule tags leave nothing eligible", tags: ["solar"], expected: { hyd1: 0, hyd2: 0, plain: 0 } },
  ])("$id", ({ tags, expected }) => {
    const budget = makeBudget({
      units: [
        unit("hyd1", "residential", 20, "o1", ["hydronic"]),
        unit("hyd2", "residential", 30, "o1", ["hydronic", "corner"]),
        unit("plain", "residential", 50, "o1"),
      ],
      policies: [{ id: "p", name: "hydronic", rules: [{ unitTypes: ["residential"], tags, weight: 100, method: "common_interest" }] }],
    });
    for (const [unitId, total] of Object.entries(expected)) {
      expect(chargeFor(budget, unitId).total).toBeCloseTo(total);
    }
  });

  it("requires a matching unit type even when the tag matches", () => {
    const budget = makeBudget({
      units: [unit("res", "residential", 50, "o1", ["hydronic"]), unit("comm", "commercial", 50, "o1", ["hydronic"])],
      policies: [
        { id: "p", name: "hydronic", rules: [{ unitTypes: ["residential"], tags: ["hydronic"], weight: 100, method: "common_interest" }] },
      ],
    });
    expect(chargeFor(budget, "res").total).toBeCloseTo(100);
    expect(chargeFor(budget, "comm").total).toBeCloseTo(0);
  });
});

describe("computeCharges board owner", () => {
  it("drops board units so the rest absorb the cost", () => {
    const budget = makeBudget({
      owners: [owner("o1"), owner("board", true)],
      units: [unit("u1", "residential", 50, "o1"), unit("uboard", "residential", 50, "board")],
    });
    expect(chargeFor(budget, "u1").total).toBeCloseTo(100);
    expect(chargeFor(budget, "uboard").total).toBeCloseTo(0);
    expect(chargeFor(budget, "uboard").isBoard).toBe(true);
  });

  it("spreads the board's share of a type-specific expense across all other units", () => {
    const budget = makeBudget({
      owners: [owner("bob"), owner("board", true), owner("alice")],
      unitTypes: [ut("cabana"), ut("residential")],
      units: [unit("c1", "cabana", 10, "bob"), unit("c2", "cabana", 10, "board"), unit("r1", "residential", 80, "alice")],
      policies: [{ id: "p", name: "cabana", rules: [{ unitTypes: ["cabana"], tags: [], weight: 100, method: "common_interest" }] }],
      expenses: [{ id: "e", name: "cabana", category: "general", amount: 120, policyId: "p" }],
    });
    const result = computeCharges(budget);
    // c1 owes its own 60, plus 10/90 of the board's 60; r1 gets the other 80/90.
    expect(chargeFor(budget, "c1").byExpense["e"]).toBeCloseTo(60);
    expect(chargeFor(budget, "c1").board).toBeCloseTo(60 / 9);
    expect(chargeFor(budget, "c1").base).toBeCloseTo(60 + 60 / 9);
    expect(chargeFor(budget, "r1").byExpense["e"]).toBeUndefined();
    expect(chargeFor(budget, "r1").board).toBeCloseTo((60 * 8) / 9);
    expect(chargeFor(budget, "c2").total).toBeCloseTo(0);
    expect(result.totals.total).toBeCloseTo(120);
  });

  it("splits the board's share equally when other units carry no common interest", () => {
    const budget = makeBudget({
      owners: [owner("o1"), owner("o2"), owner("board", true)],
      units: [unit("u1", "residential", 0, "o1"), unit("u2", "residential", 0, "o2"), unit("ub", "commercial", 100, "board")],
      policies: [{ id: "p", name: "comm", rules: [{ unitTypes: ["commercial"], tags: [], weight: 100, method: "common_interest" }] }],
    });
    expect(chargeFor(budget, "u1").total).toBeCloseTo(50);
    expect(chargeFor(budget, "u2").total).toBeCloseTo(50);
  });

  it("leaves the board's share unallocated when every unit is board owned", () => {
    const budget = makeBudget({ owners: [owner("board", true)], units: [unit("ub", "residential", 100, "board")] });
    const result = computeCharges(budget);
    expect(result.unallocated).toBeCloseTo(100);
    expect(result.totals.total).toBeCloseTo(0);
  });

  it("keeps only the first board owner when normalizing", () => {
    const budget = normalizeBudget({ owners: [{ name: "A", excluded: true }, { name: "B", isBoard: true }, { name: "C" }] });
    expect(budget.owners.map((o) => o.isBoard)).toEqual([true, false, false]);
  });
});

describe("computeCharges adjustments", () => {
  it("applies inflation to the expense base", () => {
    const budget = makeBudget({ adjustments: { inflationPct: 10, reservePct: 0 } });
    expect(chargeFor(budget, "u1").base).toBeCloseTo(110);
    expect(chargeFor(budget, "u1").total).toBeCloseTo(110);
  });

  it("adds a reserve on top of the base", () => {
    const budget = makeBudget({ adjustments: { inflationPct: 0, reservePct: 10 } });
    const charge = chargeFor(budget, "u1");
    expect(charge.base).toBeCloseTo(100);
    expect(charge.reserve).toBeCloseTo(10);
    expect(charge.total).toBeCloseTo(110);
  });

  it("rebalances a per-unit-type offset onto the other units without changing the total", () => {
    const budget = makeBudget({
      units: [
        unit("c1", "commercial", 20, "o1"),
        unit("r1", "residential", 20, "o1"),
        unit("r2", "residential", 20, "o1"),
        unit("r3", "residential", 20, "o1"),
        unit("r4", "residential", 20, "o1"),
      ],
      adjustments: { inflationPct: 0, reservePct: 0, offsets: [{ unitType: "commercial", pct: -10 }] },
    });
    const result = computeCharges(budget);
    // commercial base 20 -> -10% = 18; the 2 is spread across the four residential units (equal CI)
    expect(chargeFor(budget, "c1").total).toBeCloseTo(18);
    for (const id of ["r1", "r2", "r3", "r4"]) {
      expect(chargeFor(budget, id).total).toBeCloseTo(20.5);
    }
    expect(result.totals.total).toBeCloseTo(100);
    expect(result.totals.offset).toBeCloseTo(0);
  });

  it("distributes the rebalance proportional to common interest", () => {
    const budget = makeBudget({
      units: [unit("c1", "commercial", 20, "o1"), unit("r1", "residential", 60, "o1"), unit("r2", "residential", 20, "o1")],
      adjustments: { inflationPct: 0, reservePct: 0, offsets: [{ unitType: "commercial", pct: -10 }] },
    });
    // commercial base 20 -> -2; r1 and r2 split +2 by CI 60:20 -> +1.5 and +0.5
    expect(chargeFor(budget, "r1").total).toBeCloseTo(61.5);
    expect(chargeFor(budget, "r2").total).toBeCloseTo(20.5);
  });

  it("warns when every unit type has an offset so nothing can absorb the rebalance", () => {
    const budget = makeBudget({
      units: [unit("c1", "commercial", 50, "o1"), unit("r1", "residential", 50, "o1")],
      adjustments: {
        inflationPct: 0,
        reservePct: 0,
        offsets: [
          { unitType: "commercial", pct: -10 },
          { unitType: "residential", pct: -10 },
        ],
      },
    });
    const result = computeCharges(budget);
    expect(result.warnings.some((w) => w.includes("could not be rebalanced"))).toBe(true);
  });

  it("still rebalances onto units whose type has a 0% offset", () => {
    const budget = makeBudget({
      units: [unit("c1", "commercial", 50, "o1"), unit("r1", "residential", 50, "o1")],
      adjustments: {
        inflationPct: 0,
        reservePct: 0,
        offsets: [
          { unitType: "commercial", pct: -10 },
          { unitType: "residential", pct: 0 },
        ],
      },
    });
    expect(chargeFor(budget, "r1").total).toBeCloseTo(55);
  });

  it("rebalances equally when the receiving units carry no common interest", () => {
    const budget = makeBudget({
      units: [unit("c1", "commercial", 100, "o1"), unit("r1", "residential", 0, "o1"), unit("r2", "residential", 0, "o1")],
      adjustments: { inflationPct: 0, reservePct: 0, offsets: [{ unitType: "commercial", pct: -10 }] },
    });
    expect(chargeFor(budget, "r1").total).toBeCloseTo(5);
    expect(chargeFor(budget, "r2").total).toBeCloseTo(5);
  });

  it("subtracts the sum of non-common-charge incomes proportional to base", () => {
    const budget = makeBudget({
      units: [unit("u1", "residential", 50, "o1"), unit("u2", "commercial", 50, "o1")],
      adjustments: {
        inflationPct: 0,
        reservePct: 0,
        incomes: [
          { id: "i0", name: "Laundry", amount: 12 },
          { id: "i1", name: "Roof lease", amount: 8 },
        ],
      },
    });
    const result = computeCharges(budget);
    expect(chargeFor(budget, "u1").total).toBeCloseTo(40);
    expect(chargeFor(budget, "u2").total).toBeCloseTo(40);
    expect(result.totals.income).toBeCloseTo(-20);
    expect(result.totals.total).toBeCloseTo(80);
  });

  it("applies inflation before reserve", () => {
    const budget = makeBudget({ adjustments: { inflationPct: 10, reservePct: 10 } });
    const charge = chargeFor(budget, "u1");
    expect(charge.base).toBeCloseTo(110);
    expect(charge.reserve).toBeCloseTo(11);
    expect(charge.total).toBeCloseTo(121);
  });
});

describe("computeCharges edge cases and totals", () => {
  it("reports unallocated money when a rule has no eligible units", () => {
    const budget = makeBudget({
      policies: [{ id: "p", name: "ghost", rules: [{ unitTypes: ["penthouse"], tags: [], weight: 100, method: "common_interest" }] }],
    });
    const result = computeCharges(budget);
    expect(result.unallocated).toBeCloseTo(100);
    expect(result.warnings.length).toBeGreaterThan(0);
  });

  it("reports unallocated money when an expense has no valid policy", () => {
    const budget = makeBudget({
      expenses: [{ id: "e", name: "orphan", category: "general", amount: 100, policyId: "missing" }],
    });
    const result = computeCharges(budget);
    expect(result.unallocated).toBeCloseTo(100);
  });

  it("reports unallocated money when an expense has no policy", () => {
    const budget = makeBudget({
      expenses: [{ id: "e", name: "orphan", category: "general", amount: 100, policyId: "" }],
    });
    const result = computeCharges(budget);
    expect(result.unallocated).toBeCloseTo(100);
  });

  it("charges nothing to an owner without units", () => {
    const budget = makeBudget({ owners: [owner("o1"), owner("o2")] });
    const result = computeCharges(budget);
    expect(result.perOwner.find((entry) => entry.ownerId === "o2")?.total).toBe(0);
  });

  it("handles a zero-amount expense without charging anyone", () => {
    const budget = makeBudget({
      expenses: [{ id: "e", name: "free", category: "general", amount: 0, policyId: "p" }],
    });
    const charge = chargeFor(budget, "u1");
    expect(charge.total).toBeCloseTo(0);
    expect(charge.byExpense).toEqual({});
    expect(charge.byCategory).toEqual({});
  });

  it("aggregates per owner, per category, monthly, and grand totals", () => {
    const result = computeCharges(DEFAULT_BUDGET);
    const board = result.perOwner.find((entry) => entry.ownerId === "owner-board");
    expect(board?.total).toBeCloseTo(0);
    expect(result.totals.monthly).toBeCloseTo(result.totals.total / 12);
    const categorySum = Object.values(result.byCategory).reduce((sum, value) => sum + value, 0);
    expect(categorySum).toBeCloseTo(result.totals.base);
    const ownerSum = result.perOwner.reduce((sum, entry) => sum + entry.total, 0);
    expect(ownerSum).toBeCloseTo(result.totals.total);
  });
});

describe("reconcileCharges", () => {
  it("matches monthly charges to expenses after every adjustment", () => {
    const budget = makeBudget({
      owners: [owner("o1"), owner("board", true)],
      units: [unit("u1", "residential", 50, "o1"), unit("u2", "commercial", 30, "o1"), unit("u3", "residential", 20, "board")],
      adjustments: {
        inflationPct: 10,
        reservePct: 5,
        incomes: [{ id: "i0", name: "Laundry", amount: 20 }],
        offsets: [{ unitType: "commercial", pct: -10 }],
      },
    });
    const check = reconcileCharges(budget, computeCharges(budget));
    expect(check.expected).toBeCloseTo((110 - 20) * 1.05);
    expect(check.collected).toBeCloseTo(check.expected);
    expect(check.matches).toBe(true);
  });

  it("flags a mismatch when money is left unallocated", () => {
    const budget = makeBudget({
      expenses: [
        { id: "e", name: "exp", category: "general", amount: 100, policyId: "p" },
        { id: "e2", name: "orphan", category: "general", amount: 40, policyId: "" },
      ],
    });
    const check = reconcileCharges(budget, computeCharges(budget));
    expect(check).toEqual({ expected: 140, collected: 100, matches: false });
  });
});

describe("validateBudget", () => {
  it("returns no warnings for the default budget", () => {
    expect(validateBudget(DEFAULT_BUDGET)).toEqual([]);
  });

  it("warns when common interests do not sum to 100", () => {
    const budget = makeBudget({ units: [unit("u1", "residential", 90, "o1")] });
    expect(validateBudget(budget).some((w) => w.includes("Common interests"))).toBe(true);
  });

  it("warns when policy weights do not sum to 100", () => {
    const budget = makeBudget({
      policies: [{ id: "p", name: "bad", rules: [{ unitTypes: [], tags: [], weight: 50, method: "common_interest" }] }],
    });
    expect(validateBudget(budget).some((w) => w.includes("rule weights"))).toBe(true);
  });

  it("warns when an owner is not assigned to any unit", () => {
    const budget = makeBudget({
      owners: [owner("o1"), owner("o2")],
      units: [unit("u1", "residential", 100, "o1")],
    });
    expect(validateBudget(budget).some((w) => w.includes("not assigned to any unit"))).toBe(true);
  });

  it.each([
    { name: "every owned unit covered", currentByUnit: { u1: 300, u2: 50 }, want: [] },
    {
      name: "a unit owned by someone else",
      currentByUnit: { u1: 300, u2: 50, u3: 10 },
      want: ['Owner "o1" has a current amount for unit "u3", which is not assigned to them.'],
    },
    {
      name: "an owned unit left out",
      currentByUnit: { u1: 300 },
      want: ['Owner "o1" has per-unit current amounts but none for unit "u2".'],
    },
  ])("checks per-unit current amounts against unit assignments: $name", ({ currentByUnit, want }) => {
    const budget = makeBudget({
      owners: [{ ...owner("o1"), currentByUnit }, owner("o2")],
      units: [unit("u1", "residential", 50, "o1"), unit("u2", "residential", 25, "o1"), unit("u3", "residential", 25, "o2")],
      unitTypes: [ut("residential")],
    });
    expect(validateBudget(budget)).toEqual(want);
  });

  it("warns when an expense is $0", () => {
    const budget = makeBudget({
      expenses: [{ id: "e", name: "Reserve placeholder", category: "general", amount: 0, policyId: "p" }],
    });
    expect(validateBudget(budget).some((w) => w.includes("is $0"))).toBe(true);
  });

  it.each([
    ["no unit types", [{ unitTypes: [], tags: [], weight: 100, method: "common_interest" as const }]],
    ["all zero weights", [{ unitTypes: ["residential"], tags: [], weight: 0, method: "common_interest" as const }]],
  ])("warns when an expense uses a policy whose rules have %s", (_, rules) => {
    const budget = makeBudget({ policies: [{ id: "p", name: "empty", rules }] });
    expect(validateBudget(budget)).toContain('Expense "exp" uses policy "empty", which allocates to no unit types.');
  });

  it("warns when a unit type or category is unused", () => {
    const budget = makeBudget({
      unitTypes: [ut("residential"), ut("commercial")],
      categories: ["general", "extra"],
    });
    const warnings = validateBudget(budget);
    expect(warnings.some((w) => w.includes('Unit type "commercial" is not used'))).toBe(true);
    expect(warnings.some((w) => w.includes('Category "extra" is not used'))).toBe(true);
  });

  it("warns when a rule references a tag no unit has", () => {
    const budget = makeBudget({
      policies: [
        { id: "p", name: "solar", rules: [{ unitTypes: ["residential"], tags: ["solar"], weight: 100, method: "common_interest" }] },
      ],
    });
    expect(validateBudget(budget)).toContain('Policy "solar" references tag "solar", which no unit has.');
  });

  it("warns on missing policy and dangling owner and type references", () => {
    const budget = makeBudget({
      units: [unit("u1", "penthouse", 100, "ghost")],
      expenses: [{ id: "e", name: "exp", category: "general", amount: 100, policyId: "missing" }],
    });
    const warnings = validateBudget(budget);
    expect(warnings.some((w) => w.includes("no valid policy"))).toBe(true);
    expect(warnings.some((w) => w.includes("unknown owner"))).toBe(true);
    expect(warnings.some((w) => w.includes("unknown type"))).toBe(true);
  });
});

describe("normalizeBudget", () => {
  it("returns empty collections for non-object input", () => {
    const budget = normalizeBudget(null);
    expect(budget.owners).toEqual([]);
    expect(budget.units).toEqual([]);
    expect(budget.expenses).toEqual([]);
    expect(budget.policies).toEqual([]);
    expect(budget.adjustments).toEqual({ inflationPct: 0, reservePct: 0, offsets: [], incomes: [] });
  });

  it("coerces malformed fields and fills defaults", () => {
    const budget = normalizeBudget({
      owners: [{ name: "Alice" }],
      units: [{ commonInterest: "40", type: "residential" }],
      policies: [{ rules: [{ weight: "10", method: "bogus" }] }, { name: "Empty", rules: [] }],
      expenses: [{ amount: "500" }],
      unitTypes: ["residential", 7, { name: "commercial", classification: "ancillary" }, { classification: "primary" }],
      adjustments: { inflationPct: "3", offsets: [{ unitType: "commercial", pct: "-5" }] },
    });
    expect(budget.owners[0]?.id).toMatch(/^owner-/);
    expect(budget.owners[0]?.isBoard).toBe(false);
    expect(budget.units[0]?.commonInterest).toBe(40);
    expect(budget.policies[0]?.rules[0]?.weight).toBe(10);
    expect(budget.policies[0]?.rules[0]?.method).toBe("common_interest");
    expect(budget.policies[1]?.rules).toHaveLength(1);
    expect(budget.expenses[0]?.amount).toBe(500);
    expect(budget.unitTypes).toEqual([
      { name: "residential", classification: "primary" },
      { name: "commercial", classification: "ancillary" },
    ]);
    expect(budget.adjustments.inflationPct).toBe(3);
    expect(budget.adjustments.offsets).toEqual([{ unitType: "commercial", pct: -5 }]);
  });

  it.each([
    { id: "legacy flat amount", adjustments: { incomeOffset: "75" }, expected: [{ name: "Other income", amount: 75 }] },
    { id: "legacy zero amount", adjustments: { incomeOffset: 0 }, expected: [] },
    {
      id: "named incomes",
      adjustments: { incomes: [{ amount: "30" }, null] },
      expected: [
        { name: "Income 1", amount: 30 },
        { name: "Income 2", amount: 0 },
      ],
    },
  ])("normalizes other income from $id", ({ adjustments, expected }) => {
    const incomes = normalizeBudget({ adjustments }).adjustments.incomes ?? [];
    expect(incomes.map(({ name, amount }) => ({ name, amount }))).toEqual(expected);
    expect(incomes.every((income) => income.id.startsWith("income-"))).toBe(true);
  });

  it("trims, drops blank, and de-duplicates tags", () => {
    const budget = normalizeBudget({
      units: [{ tags: [" hydronic ", "", "hydronic", 7, "corner"] }, {}],
      policies: [{ rules: [{ tags: ["corner", " corner"] }] }],
    });
    expect(budget.units.map((u) => u.tags)).toEqual([["hydronic", "corner"], []]);
    expect(budget.policies[0]?.rules[0]?.tags).toEqual(["corner"]);
  });

  it("fills defaults for null entries and drops invalid unit types", () => {
    const budget = normalizeBudget({
      owners: [null],
      units: [null],
      policies: [null, { rules: [null] }],
      expenses: [null],
      unitTypes: [null, "", { name: "storage", classification: "bogus" }],
      adjustments: { offsets: [null] },
    });
    expect(budget.owners[0]?.name).toBe("Owner 1");
    expect(budget.units[0]?.label).toBe("Unit 1");
    expect(budget.policies.map((policy) => policy.name)).toEqual(["Policy 1", "Policy 2"]);
    expect(budget.policies[1]?.rules).toEqual([{ unitTypes: [], tags: [], weight: 0, method: "common_interest" }]);
    expect(budget.expenses[0]?.name).toBe("Expense 1");
    expect(budget.unitTypes).toEqual([{ name: "storage", classification: "primary" }]);
    expect(budget.adjustments.offsets).toEqual([{ unitType: "", pct: 0 }]);
  });
});

describe("serialize round-trips", () => {
  it("round-trips the budget through a URL param", () => {
    const encoded = serializeBudgetUrl(DEFAULT_BUDGET);
    const parsed = parseBudgetUrl(encoded);
    expect(parsed).not.toBeNull();
    // ids are regenerated on load, so compare re-encoded output: the packed form is id-free and deterministic.
    expect(serializeBudgetUrl(parsed as Budget)).toBe(encoded);
  });

  it("round-trips the budget through exported JSON", () => {
    const json = exportBudgetJson(DEFAULT_BUDGET);
    expect(parseBudgetJson(json)).toEqual(DEFAULT_BUDGET);
  });

  it("preserves per-unit current amounts through the packed encoding", () => {
    const budget = makeBudget({
      owners: [
        { ...owner("o1"), currentMonthly: 350, currentByUnit: { u1: 300, G1: 50 } },
        { ...owner("o2"), currentByUnit: {} },
        owner("o3"),
      ],
    });
    const parsed = parseBudgetUrl(serializeBudgetUrl(budget)) as Budget;
    expect(parsed.owners.map(({ currentMonthly, currentByUnit }) => ({ currentMonthly, currentByUnit }))).toEqual([
      { currentMonthly: 350, currentByUnit: { u1: 300, G1: 50 } },
      { currentMonthly: 0, currentByUnit: {} },
      { currentMonthly: 0, currentByUnit: undefined },
    ]);
  });

  it.each([
    {
      name: "moves a flat amount onto the first unit",
      labels: ["2A", "G1"],
      want: { currentMonthly: 900, currentByUnit: { "2A": 900, G1: 0 } },
    },
    { name: "drops the amount when the owner has no units", labels: [], want: { currentMonthly: 0, currentByUnit: {} } },
  ])("splitCurrentByUnit $name", ({ labels, want }) => {
    expect(splitCurrentByUnit({ ...owner("o1"), currentMonthly: 900 }, labels)).toMatchObject(want);
  });

  it("splitCurrentByUnit keeps an existing split", () => {
    const split = { ...owner("o1"), currentMonthly: 5, currentByUnit: { "2A": 5 } };
    expect(splitCurrentByUnit(split, ["2A", "G1"])).toBe(split);
  });

  it("derives the current monthly amount from per-unit amounts in imported JSON", () => {
    const json = JSON.stringify({ owners: [{ name: "Ann", currentMonthly: 999, currentByUnit: { "1A": 900, " G1 ": "50", "": 5 } }] });
    expect(parseBudgetJson(json)?.owners[0]).toMatchObject({ currentMonthly: 950, currentByUnit: { "1A": 900, G1: 50 } });
  });

  it("preserves unit-type classifications through the packed encoding", () => {
    const budget = makeBudget({ unitTypes: [ut("residential", "primary"), ut("storage", "ancillary")] });
    const parsed = parseBudgetUrl(serializeBudgetUrl(budget)) as Budget;
    expect(parsed.unitTypes).toEqual([
      { name: "residential", classification: "primary" },
      { name: "storage", classification: "ancillary" },
    ]);
  });

  it("regenerates identical ids on every decode so SSR and client hydration match", () => {
    const encoded = serializeBudgetUrl(DEFAULT_BUDGET);
    const a = parseBudgetUrl(encoded) as Budget;
    const b = parseBudgetUrl(encoded) as Budget;
    const ids = (budget: Budget) => [
      ...budget.owners.map((o) => o.id),
      ...budget.units.map((u) => u.id),
      ...budget.policies.map((p) => p.id),
      ...budget.expenses.map((e) => e.id),
    ];
    expect(ids(a)).toEqual(ids(b));
  });

  it("returns null for empty or malformed input", () => {
    expect(parseBudgetUrl(null)).toBeNull();
    expect(parseBudgetUrl("")).toBeNull();
    expect(parseBudgetUrl("!!!not-valid!!!")).toBeNull();
    expect(parseBudgetJson("not json")).toBeNull();
    expect(parseBudgetUrl(compressToEncodedURIComponent("not json"))).toBeNull();
    expect(parseBudgetUrl(compressToEncodedURIComponent("[]"))).toBeNull();
  });

  it("decodes legacy unit types and out-of-range references from a packed URL", () => {
    const packed = [
      ["legacy", ["storage", 1]],
      ["general"],
      [["Alice", 0, 100]],
      [["1A", 9, 50, 9]],
      [["standard", [[[0], 100, 9]]]],
      [["exp", 9, 10, 9]],
      [0, 0, [], 150],
    ];
    const parsed = parseBudgetUrl(compressToEncodedURIComponent(JSON.stringify(packed))) as Budget;
    expect(parsed.unitTypes).toEqual([
      { name: "legacy", classification: "primary" },
      { name: "storage", classification: "ancillary" },
    ]);
    expect(parsed.units[0]).toMatchObject({ type: "", ownerId: "", tags: [] });
    expect(parsed.policies[0]?.rules[0]?.tags).toEqual([]);
    expect(parsed.policies[0]?.rules[0]?.method).toBe("common_interest");
    expect(parsed.expenses[0]).toMatchObject({ category: "", policyId: "" });
    expect(parsed.policies[0]?.note).toBe("");
    expect(parsed.adjustments.incomes).toEqual([{ id: "income-0", name: "Other income", amount: 150 }]);
  });

  it("preserves unit and rule tags through the packed encoding", () => {
    const budget = makeBudget({
      units: [unit("u1", "residential", 100, "o1", ["hydronic", "corner"])],
      policies: [
        { id: "p", name: "hydronic", rules: [{ unitTypes: ["residential"], tags: ["hydronic"], weight: 100, method: "common_interest" }] },
      ],
    });
    const parsed = parseBudgetUrl(serializeBudgetUrl(budget)) as Budget;
    expect(parsed.units[0]?.tags).toEqual(["hydronic", "corner"]);
    expect(parsed.policies[0]?.rules[0]?.tags).toEqual(["hydronic"]);
  });

  it("preserves policy notes through the packed encoding", () => {
    const budget = makeBudget({
      policies: [
        {
          id: "p",
          name: "standard",
          note: "Per bylaws 4.2",
          rules: [{ unitTypes: ["residential"], tags: [], weight: 100, method: "common_interest" }],
        },
      ],
    });
    const parsed = parseBudgetUrl(serializeBudgetUrl(budget)) as Budget;
    expect(parsed.policies[0]?.note).toBe("Per bylaws 4.2");
  });

  it("preserves orphan references and offsets through the packed encoding", () => {
    // commercial type, the "p2" policy and "ghost" owner are not in their lookup lists, so the
    // packed form stores them as string/-1 fallbacks rather than indices.
    const budget = makeBudget({
      unitTypes: [ut("residential")],
      categories: ["general"],
      owners: [owner("o1")],
      units: [unit("u1", "commercial", 100, "ghost")],
      policies: [{ id: "p", name: "standard", rules: [{ unitTypes: ["commercial"], tags: [], weight: 100, method: "common_interest" }] }],
      expenses: [{ id: "e", name: "exp", category: "misc", amount: 100, policyId: "p2" }],
      adjustments: {
        inflationPct: 5,
        reservePct: 10,
        offsets: [{ unitType: "commercial", pct: -5 }],
        incomes: [
          { id: "i0", name: "Laundry", amount: 200 },
          { id: "i1", name: "Unused", amount: 0 },
        ],
      },
    });
    const parsed = parseBudgetUrl(serializeBudgetUrl(budget)) as Budget;
    expect(parsed.units[0]?.type).toBe("commercial");
    expect(parsed.units[0]?.ownerId).toBe("");
    expect(parsed.expenses[0]?.category).toBe("misc");
    expect(parsed.expenses[0]?.policyId).toBe("");
    expect(parsed.adjustments.offsets).toEqual([{ unitType: "commercial", pct: -5 }]);
    expect(parsed.adjustments.incomes).toEqual([{ id: "income-0", name: "Laundry", amount: 200 }]);
  });

  it("omits $0 expenses, empty policies, and 0% offsets from the packed encoding", () => {
    const rule = (unitTypes: string[], weight: number) => ({ unitTypes, tags: [], weight, method: "common_interest" as const });
    const budget = makeBudget({
      unitTypes: [ut("residential")],
      categories: ["general"],
      policies: [
        { id: "none", name: "no rules", rules: [] },
        { id: "zero", name: "zero weight", rules: [rule(["residential"], 0), rule(["residential"], 0)] },
        { id: "untyped", name: "no types", rules: [rule([], 100)] },
        { id: "real", name: "real", rules: [rule(["residential"], 100)] },
      ],
      expenses: [
        { id: "free", name: "free", category: "general", amount: 0, policyId: "real" },
        { id: "paid", name: "paid", category: "general", amount: 100, policyId: "real" },
        { id: "orphaned", name: "orphaned", category: "general", amount: 50, policyId: "zero" },
      ],
      adjustments: { inflationPct: 0, reservePct: 0, offsets: [{ unitType: "residential", pct: 0 }], incomes: [] },
    });
    const parsed = parseBudgetUrl(serializeBudgetUrl(budget)) as Budget;
    expect(parsed.policies.map((policy) => policy.name)).toEqual(["real"]);
    expect(parsed.expenses.map((expense) => [expense.name, expense.policyId])).toEqual([
      ["paid", parsed.policies[0]?.id],
      ["orphaned", ""],
    ]);
    expect(parsed.adjustments.offsets).toEqual([]);
  });
});

describe("formatting helpers", () => {
  it.each([
    [0, "$0.00"],
    [1234.5, "$1,234.50"],
  ])("formats %d as currency %s", (value, expected) => {
    expect(formatCurrency(value)).toBe(expected);
  });

  it.each([
    [10, "10"],
    [12.5, "12.50"],
  ])("formats %d as percent %s", (value, expected) => {
    expect(formatPercent(value)).toBe(expected);
  });

  it.each([
    ["42", 42],
    ["", 0],
    ["abc", 0],
  ])("parses %s to number %d", (value, expected) => {
    expect(toNumber(value)).toBe(expected);
  });
});

describe("batch parsing", () => {
  it("parses owners with an optional current monthly amount", () => {
    const { owners, skipped } = parseOwnerLines("Alice, $1000\n\n  Bob  , 900\nCarol");
    expect(owners.map((o) => [o.name, o.currentMonthly])).toEqual([
      ["Alice", 1000],
      ["Bob", 900],
      ["Carol", 0],
    ]);
    expect(owners.every((o) => o.isBoard === false)).toBe(true);
    expect(skipped).toEqual([]);
  });

  it("parses valid unit lines and skips bad ones", () => {
    const owners = [owner("owner-1"), { id: "owner-2", name: "Maple Holdings LLC", isBoard: false, currentMonthly: 0 }];
    const text = [
      "1A,\tresidential ,  30% , owner-1, hydronic, corner",
      "CU1\tCOMMERCIAL\t20\tmaple holdings llc",
      "",
      "bad line",
      "P1, penthouse, 10, owner-1",
      "G1, garage, abc, owner-1",
      "S1, storage, 5, Ghost",
    ].join("\n");
    const { units, skipped } = parseUnitLines(text, ["Residential", "Commercial", "Garage", "Storage"], owners);
    expect(units.map((unit) => [unit.label, unit.type, unit.commonInterest, unit.ownerId, unit.tags])).toEqual([
      ["1A", "Residential", 30, "owner-1", ["hydronic", "corner"]],
      ["CU1", "Commercial", 20, "owner-2", []],
    ]);
    expect(skipped.map((entry) => entry.reason)).toEqual([
      "expected: label, type, common interest, owner",
      'unknown type "penthouse"',
      'invalid common interest "abc"',
      'unknown owner "Ghost"',
    ]);
  });

  it("parses unit types with an optional classification and skips bad ones", () => {
    const text = ["Residential, primary", "Storage,\tancillary", "  Garage  ", "Cabana, p", "Lobby, a", "", "Penthouse, deluxe"].join("\n");
    const { unitTypes, skipped } = parseUnitTypeLines(text);
    expect(unitTypes).toEqual([
      { name: "Residential", classification: "primary" },
      { name: "Storage", classification: "ancillary" },
      { name: "Garage", classification: "primary" },
      { name: "Cabana", classification: "primary" },
      { name: "Lobby", classification: "ancillary" },
    ]);
    expect(skipped.map((entry) => entry.reason)).toEqual(['unknown classification "deluxe"']);
  });

  it("skips unit type lines without a name", () => {
    expect(parseUnitTypeLines(", primary").skipped).toEqual([{ line: ", primary", reason: "expected: name, classification" }]);
  });

  it("parses owners with per-unit current amounts", () => {
    const { owners, skipped } = parseOwnerLines("Bob, 2A=$900, G1 = 50\nCarol\t3S=10", ["2A", "G1", "3S"]);
    expect(owners.map((o) => [o.name, o.currentMonthly, o.currentByUnit])).toEqual([
      ["Bob", 950, { "2A": 900, G1: 50 }],
      ["Carol", 10, { "3S": 10 }],
    ]);
    expect(skipped).toEqual([]);
  });

  it.each([
    {
      name: "mixed flat and per-unit",
      line: "Bob, 900, G1=50",
      units: [],
      reason: "expected either one amount or only label=amount pairs",
    },
    { name: "bad amount", line: "Bob, 2A=abc", units: [], reason: 'invalid unit amount "2A=abc"' },
    { name: "missing amount", line: "Bob, 2A=", units: [], reason: 'invalid unit amount "2A="' },
    { name: "duplicate unit", line: "Bob, 2A=1, 2A=2", units: [], reason: 'unit "2A" listed twice' },
    { name: "unknown unit", line: "Bob, 9Z=1", units: ["2A"], reason: 'unknown unit "9Z"' },
  ])("skips owner lines with a bad per-unit split: $name", ({ line, units, reason }) => {
    expect(parseOwnerLines(line, units)).toEqual({ owners: [], skipped: [{ line, reason }] });
  });

  it("accepts any unit label when no units exist yet", () => {
    expect(parseOwnerLines("Bob, 9Z=1").owners[0]?.currentByUnit).toEqual({ "9Z": 1 });
  });

  it("defaults an unparseable owner amount to zero", () => {
    expect(parseOwnerLines("Alice, abc").owners[0]?.currentMonthly).toBe(0);
  });
});

describe("makeId", () => {
  it("produces unique prefixed ids", () => {
    const a = makeId("unit");
    const b = makeId("unit");
    expect(a.startsWith("unit-")).toBe(true);
    expect(a).not.toBe(b);
  });
});
