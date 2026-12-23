import { describe, expect, it } from "vitest";
import {
  applyOrder,
  compareExpenses,
  compareOwners,
  compareUnits,
  compareUnitTypes,
  deriveOrder,
  nextSortDir,
  parseSortParam,
  passesTypeFilter,
  passesUnitFilter,
  serializeSortParam,
  sortOwnersByPrimaryUnit,
  sortPoliciesByAssigned,
} from "../lib/sort";
import type { Expense, Owner, Policy, Unit, UnitClassification, UnitType } from "../lib/types";

const u = (id: string, label: string, type: string, ci: number, ownerId = ""): Unit => ({
  id,
  label,
  type,
  commonInterest: ci,
  ownerId,
  tags: [],
});
const o = (id: string, name: string, currentMonthly = 0): Owner => ({ id, name, isBoard: false, currentMonthly });
const t = (name: string, classification: UnitClassification = "primary"): UnitType => ({ name, classification });
const e = (id: string, name: string, amount: number, policyId = "p"): Expense => ({ id, name, amount, policyId, category: "c" });

describe("compareUnits", () => {
  it("natural-sorts labels so S2 precedes S10", () => {
    const units = [u("a", "S10", "x", 1), u("b", "S2", "x", 1), u("c", "S1", "x", 1)];
    const sorted = [...units].sort((a, b) => compareUnits(a, b, "label", "asc"));
    expect(sorted.map((unit) => unit.label)).toEqual(["S1", "S2", "S10"]);
  });

  it("sorts label descending", () => {
    const units = [u("a", "S1", "x", 1), u("b", "S10", "x", 1), u("c", "S2", "x", 1)];
    const sorted = [...units].sort((a, b) => compareUnits(a, b, "label", "desc"));
    expect(sorted.map((unit) => unit.label)).toEqual(["S10", "S2", "S1"]);
  });

  it("sorts by common interest numerically", () => {
    const units = [u("a", "x", "t", 3.5), u("b", "y", "t", 0.2), u("c", "z", "t", 10)];
    const sorted = [...units].sort((a, b) => compareUnits(a, b, "ci", "asc"));
    expect(sorted.map((unit) => unit.commonInterest)).toEqual([0.2, 3.5, 10]);
  });
});

describe("compareOwners / compareUnitTypes / compareExpenses", () => {
  it("compareOwners by name and currentMonthly", () => {
    const owners = [o("1", "Carol", 200), o("2", "Alice", 100), o("3", "Bob", 300)];
    expect([...owners].sort((a, b) => compareOwners(a, b, "name", "asc")).map((x) => x.name)).toEqual(["Alice", "Bob", "Carol"]);
    expect([...owners].sort((a, b) => compareOwners(a, b, "currentMonthly", "desc")).map((x) => x.name)).toEqual(["Bob", "Carol", "Alice"]);
  });

  it("compareUnitTypes by name and classification", () => {
    const types = [t("Storage", "ancillary"), t("Residential"), t("Commercial")];
    expect([...types].sort((a, b) => compareUnitTypes(a, b, "name", "asc")).map((x) => x.name)).toEqual([
      "Commercial",
      "Residential",
      "Storage",
    ]);
    const byClass = [...types].sort((a, b) => compareUnitTypes(a, b, "classification", "asc")).map((x) => x.classification);
    expect(byClass).toEqual(["ancillary", "primary", "primary"]);
    expect([...types].sort((a, b) => compareUnitTypes(a, b, "name", "desc")).map((x) => x.name)).toEqual([
      "Storage",
      "Residential",
      "Commercial",
    ]);
  });

  it("compareExpenses by amount and name", () => {
    const expenses = [e("1", "Insurance", 500, "pA"), e("2", "Water", 100, "pB"), e("3", "Heat", 200, "pA")];
    expect([...expenses].sort((a, b) => compareExpenses(a, b, "amount", "asc")).map((x) => x.amount)).toEqual([100, 200, 500]);
    expect([...expenses].sort((a, b) => compareExpenses(a, b, "name", "desc")).map((x) => x.name)).toEqual(["Water", "Insurance", "Heat"]);
  });
});

describe("parseSortParam", () => {
  it("returns empty result for empty string", () => {
    expect(parseSortParam("")).toEqual({ owner: null, unit: null, unitType: null, expenses: {} });
  });

  it("parses owner, unit, unitType, and expense tokens", () => {
    const raw = "o:name:asc,u:ci:desc,ut:classification:asc,e:Utilities:amount:desc";
    expect(parseSortParam(raw)).toEqual({
      owner: { key: "name", dir: "asc" },
      unit: { key: "ci", dir: "desc" },
      unitType: { key: "classification", dir: "asc" },
      expenses: { Utilities: { key: "amount", dir: "desc" } },
    });
  });

  it("ignores unknown keys and bad directions", () => {
    const raw =
      "u:owner:asc,u:label:sideways,o:nope:asc,o:name:sideways,ut:nope:asc,ut:name:sideways,e:c:nope:asc,e:c:name:sideways,x:name:asc,o:name";
    expect(parseSortParam(raw)).toEqual({ owner: null, unit: null, unitType: null, expenses: {} });
  });

  it("decodes encoded category names", () => {
    const raw = `e:${encodeURIComponent("Misc, etc")}:name:asc`;
    expect(parseSortParam(raw).expenses).toEqual({ "Misc, etc": { key: "name", dir: "asc" } });
  });

  it("round-trips via serializeSortParam", () => {
    const raw = "o:currentMonthly:desc,u:label:desc,ut:name:desc,e:General:amount:desc,e:Other:name:asc";
    const parsed = parseSortParam(raw);
    expect(serializeSortParam(parsed.owner, parsed.unit, parsed.unitType, parsed.expenses)).toBe(raw);
  });

  it("serializes nothing when no sort is active", () => {
    expect(serializeSortParam(null, null, null, {})).toBe("");
  });
});

describe("passesUnitFilter", () => {
  const classByType = new Map<string, UnitClassification>([
    ["R", "primary"],
    ["S", "ancillary"],
  ]);

  it("passes all when filters empty", () => {
    expect(passesUnitFilter(u("u", "x", "R", 1), classByType, "all", new Set())).toBe(true);
    expect(passesUnitFilter(u("u", "x", "S", 1), classByType, "all", new Set())).toBe(true);
  });

  it("restricts by classification", () => {
    expect(passesUnitFilter(u("u", "x", "R", 1), classByType, "primary", new Set())).toBe(true);
    expect(passesUnitFilter(u("u", "x", "S", 1), classByType, "primary", new Set())).toBe(false);
  });

  it("restricts by type-name set (multiselect)", () => {
    expect(passesUnitFilter(u("u", "x", "R", 1), classByType, "all", new Set(["R"]))).toBe(true);
    expect(passesUnitFilter(u("u", "x", "S", 1), classByType, "all", new Set(["R"]))).toBe(false);
    expect(passesUnitFilter(u("u", "x", "S", 1), classByType, "all", new Set(["R", "S"]))).toBe(true);
  });

  it("rejects unknown type names when classification filter is active", () => {
    expect(passesUnitFilter(u("u", "x", "ghost", 1), classByType, "primary", new Set())).toBe(false);
    expect(passesUnitFilter(u("u", "x", "ghost", 1), classByType, "all", new Set())).toBe(true);
  });
});

describe("passesTypeFilter", () => {
  it("passes everything when filters empty", () => {
    expect(passesTypeFilter(t("R"), "all", new Set())).toBe(true);
    expect(passesTypeFilter(t("S", "ancillary"), "all", new Set())).toBe(true);
  });

  it("restricts by classification", () => {
    expect(passesTypeFilter(t("R"), "primary", new Set())).toBe(true);
    expect(passesTypeFilter(t("S", "ancillary"), "primary", new Set())).toBe(false);
  });

  it("restricts by name set", () => {
    expect(passesTypeFilter(t("R"), "all", new Set(["R"]))).toBe(true);
    expect(passesTypeFilter(t("S", "ancillary"), "all", new Set(["R"]))).toBe(false);
  });
});

describe("applyOrder / nextSortDir / deriveOrder", () => {
  it("applyOrder reorders by saved id list, leaving unknowns at the end", () => {
    const items = [{ id: "a" }, { id: "b" }, { id: "c" }, { id: "d" }];
    expect(applyOrder(items, ["c", "a"], (item) => item.id).map((item) => item.id)).toEqual(["c", "a", "b", "d"]);
  });

  it("applyOrder returns a shallow copy when order is empty", () => {
    const items = [{ id: "a" }, { id: "b" }];
    const out = applyOrder(items, [], (item) => item.id);
    expect(out).toEqual(items);
    expect(out).not.toBe(items);
  });

  it("nextSortDir cycles asc -> desc -> off across the same key", () => {
    expect(nextSortDir(undefined, "name")).toBe("asc");
    expect(nextSortDir({ key: "name", dir: "asc" }, "name")).toBe("desc");
    expect(nextSortDir({ key: "name", dir: "desc" }, "name")).toBe(null);
    expect(nextSortDir({ key: "name", dir: "desc" }, "amount")).toBe("asc");
  });

  it("deriveOrder cascades a new sort on top of the prior order", () => {
    const items = [
      { id: "1", a: 1, b: 2 },
      { id: "2", a: 1, b: 1 },
      { id: "3", a: 2, b: 1 },
    ];
    const byB = deriveOrder(
      items,
      [],
      (item) => item.id,
      (x, y) => x.b - y.b,
    );
    const byA = deriveOrder(
      items,
      byB,
      (item) => item.id,
      (x, y) => x.a - y.a,
    );
    expect(byA).toEqual(["2", "1", "3"]);
  });
});

describe("sortOwnersByPrimaryUnit", () => {
  const classByType = new Map<string, UnitClassification>([
    ["Commercial", "primary"],
    ["Residential", "primary"],
    ["Storage", "ancillary"],
  ]);

  it("orders by primary unit type, then label, with ancillary-only, unit-less, and board owners after", () => {
    const units = [
      u("1", "2B", "Residential", 1, "res2b"),
      u("2", "S1", "Storage", 1, "res2b"),
      u("3", "CU2", "Commercial", 1, "cu2"),
      u("4", "10A", "Residential", 1, "res10a"),
      u("5", "2A", "Residential", 1, "res2a"),
      u("6", "CU1", "Commercial", 1, "cu1"),
      u("7", "S2", "Storage", 1, "storage"),
      u("8", "A1", "Storage", 1, "res2a"),
      u("9", "CU0", "Commercial", 1),
      u("10", "CU0", "Commercial", 1, "board"),
    ];
    const owners = ["board", "none", "storage", "res10a", "none2", "res2b", "cu2", "res2a", "cu1"].map((ownerId) => ({
      ownerId,
      isBoard: ownerId === "board",
    }));
    expect(sortOwnersByPrimaryUnit(owners, units, classByType).map((owner) => owner.ownerId)).toEqual([
      "cu1",
      "cu2",
      "res2a",
      "res2b",
      "res10a",
      "storage",
      "none",
      "none2",
      "board",
    ]);
  });
});

describe("sortPoliciesByAssigned", () => {
  const p = (id: string): Policy => ({ id, name: id, rules: [] });

  it("orders by assigned expense total descending, keeping ties and unused policies in place", () => {
    const policies = [p("none"), p("small"), p("big"), p("tie"), p("none2")];
    const expenses = [
      e("1", "a", 100, "small"),
      e("2", "b", 300, "big"),
      e("3", "c", 200, "big"),
      e("4", "d", 100, "tie"),
      e("5", "x", 999, ""),
    ];
    expect(sortPoliciesByAssigned(policies, expenses).map((policy) => policy.id)).toEqual(["big", "small", "tie", "none", "none2"]);
  });
});
