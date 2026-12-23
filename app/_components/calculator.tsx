"use client";

import { useSearchParams } from "next/navigation";
import { Fragment, useEffect, useId, useMemo, useRef, useState } from "react";
import { computeCharges, reconcileCharges } from "../../lib/allocate";
import { DEFAULT_BUDGET, makeId, normalizeTags, splitCurrentByUnit, sumCurrentByUnit, validateBudget } from "../../lib/budget";
import { formatCurrency } from "../../lib/format";
import { parseOwnerLines, parseUnitLines, parseUnitTypeLines } from "../../lib/parse";
import { exportBudgetJson, parseBudgetJson } from "../../lib/serialize";
import {
  applyOrder,
  compareExpenses,
  compareOwners,
  compareUnits,
  compareUnitTypes,
  deriveOrder,
  EXPENSE_SORT_LABELS,
  nextSortDir,
  OWNER_SORT_LABELS,
  parseSortParam,
  passesTypeFilter,
  passesUnitFilter,
  serializeSortParam,
  sortOwnersByPrimaryUnit,
  sortPoliciesByAssigned,
  UNIT_FILTER_LABELS,
  UNIT_FILTERS,
  UNIT_SORT_LABELS,
  UNIT_TYPE_SORT_LABELS,
} from "../../lib/sort";
import { ALLOCATION_METHOD_LABELS, ALLOCATION_METHODS, UNIT_CLASSIFICATION_LABELS, UNIT_CLASSIFICATIONS } from "../../lib/types";
import { buildChargesWorkbook } from "../../lib/workbook";
import { writeXlsx } from "../../lib/xlsx";
import { PILL_BUTTON_CLASS } from "./styles";
import type { Dispatch, ReactNode, SetStateAction } from "react";
import type { UnitCharge } from "../../lib/allocate";
import type { ExpenseSortKey, OwnerSortKey, SortState, UnitFilter, UnitSortKey, UnitTypeSortKey } from "../../lib/sort";
import type { Budget, Expense, Owner, Unit, UnitClassification, UnitType } from "../../lib/types";

const card =
  "rounded-3xl border border-line bg-surface/80 p-6 shadow-[0_20px_60px_rgba(120,96,77,0.12)] backdrop-blur print:shadow-none print:backdrop-blur-none";
const pageCard = `${card} break-before-page`;
const twoToneCard =
  "break-inside-avoid overflow-hidden rounded-2xl border border-line bg-surface-soft shadow-[0_4px_14px_rgba(120,96,77,0.12)] print:shadow-none";
// Browsers drop backgrounds when printing. Keep this one, in light colors even from dark mode.
const twoToneHeader = "border-line bg-muted/60 px-4 py-3 [print-color-adjust:exact] print:scheme-light";
const sectionTitle = "text-2xl font-semibold text-foreground";
const sectionHint = "text-sm text-ink-muted";
const fieldBase =
  "h-10 rounded-xl border border-line bg-surface-soft px-3 text-sm font-medium text-foreground outline-none transition focus:border-line-focus focus:ring-2 focus:ring-ring/60";
const field = `${fieldBase} w-full`;
// Server components import it from ./styles, because a value from a client module reaches them as a reference.
export const pillButton = PILL_BUTTON_CLASS;
const solidButton =
  "inline-flex items-center gap-2 rounded-full bg-primary px-4 py-2 text-sm font-semibold text-on-primary shadow-[0_10px_30px_rgba(30,27,23,0.2)] transition hover:-translate-y-0.5 hover:bg-primary-hover print:shadow-none";
const dangerButton =
  "inline-flex items-center gap-2 rounded-full border border-danger px-4 py-2 text-sm font-semibold text-danger transition hover:-translate-y-0.5 hover:bg-danger-soft";
const groupHeading = "text-xs font-semibold uppercase tracking-[0.25em] text-ink-subtle";
const breakdownSubheading = "pb-1 text-[10px] font-semibold uppercase tracking-[0.2em] text-ink-faint";
const formatBreakdown = (value: number) => (Math.abs(value) < 0.005 ? "-" : formatCurrency(value));
const iconButton =
  "flex h-9 w-9 shrink-0 items-center justify-center rounded-full border border-line-strong text-ink-muted transition hover:-translate-y-0.5 hover:bg-muted";

const iconProps = {
  viewBox: "0 0 24 24",
  fill: "none",
  stroke: "currentColor",
  strokeWidth: 2,
  strokeLinecap: "round",
  strokeLinejoin: "round",
  className: "h-4 w-4",
} as const;

const TrashIcon = () => (
  <svg {...iconProps} aria-hidden="true">
    <path d="M4 7h16" />
    <path d="M9 7V5h6v2" />
    <rect x="6" y="7" width="12" height="14" rx="1.5" />
    <path d="M10 11v6" />
    <path d="M14 11v6" />
  </svg>
);

const SearchIcon = () => (
  <svg {...iconProps} aria-hidden="true">
    <circle cx="11" cy="11" r="7" />
    <path d="m21 21-4.3-4.3" />
  </svg>
);

const formatCi = (value: number) => value.toLocaleString("en-US", { minimumFractionDigits: 4, maximumFractionDigits: 4 });

// Rebuilds from the live URL rather than useSearchParams, so two writers in one commit do not undo each other.
export function replaceSearchParams(updates: Record<string, string>) {
  const params = new URLSearchParams(window.location.search);
  const before = params.toString();
  for (const [key, value] of Object.entries(updates)) {
    if (value) {
      params.set(key, value);
    } else {
      params.delete(key);
    }
  }
  if (params.toString() !== before) {
    window.history.replaceState(null, "", `${window.location.pathname}?${params.toString()}`);
  }
}

type CalculatorProps = {
  initialBudget: Budget;
  onBudgetChange?: (budget: Budget) => void;
  // Shows the budget without controls that change it. Sorting, filtering, and collapsing still work.
  readOnly?: boolean;
  // Replaces the default description under the heading.
  intro?: ReactNode;
  // Extra controls after the built-in header buttons.
  actions?: ReactNode;
  // Names the budget version in export filenames, such as v3 or draft-from-v3.
  exportLabel?: string;
};

export function Calculator({ initialBudget, onBudgetChange, readOnly = false, intro, actions, exportLabel }: CalculatorProps) {
  const searchParams = useSearchParams();
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const [copied, setCopied] = useState(false);
  // The `t` param is 1 when the Calculator tab is open; it is omitted for the default Owners & units tab.
  const [activeTab, setActiveTab] = useState<"setup" | "rules">(searchParams.get("t") === "1" ? "rules" : "setup");
  const [assignmentView, setAssignmentView] = useState<"type" | "owner">("type");
  const [unitFilter, setUnitFilter] = useState<UnitFilter>("all");
  const [unitTypeFilter, setUnitTypeFilter] = useState<Set<string>>(new Set());
  const [batch, setBatch] = useState<"owner" | "unit" | "unitType" | null>(null);
  const collapsedInit = new Set((searchParams.get("c") ?? "").split(",").filter(Boolean));
  const [collapsedOwners, setCollapsedOwners] = useState(collapsedInit.has("owners"));
  const [collapsedUnits, setCollapsedUnits] = useState(collapsedInit.has("units"));
  const [collapsedAssignments, setCollapsedAssignments] = useState(collapsedInit.has("assignments"));
  const [collapsedPolicies, setCollapsedPolicies] = useState(collapsedInit.has("policies"));
  const [collapsedExpenses, setCollapsedExpenses] = useState(collapsedInit.has("expenses"));
  const [collapsedUnitTypes, setCollapsedUnitTypes] = useState(collapsedInit.has("unitTypes"));
  const [collapsedTypes, setCollapsedTypes] = useState<Set<string>>(
    () => new Set([...collapsedInit].filter((key) => key.startsWith("t:")).map((key) => decodeURIComponent(key.slice(2)))),
  );
  const [collapsedCharges, setCollapsedCharges] = useState<Set<string>>(new Set());
  const [showBreakdown, setShowBreakdown] = useState(false);
  const [chargesTypeFilter, setChargesTypeFilter] = useState<Set<string>>(new Set());
  const [budget, setBudget] = useState(initialBudget);
  const sortInit = parseSortParam(searchParams.get("s") ?? "");

  const collapsedParam = [
    collapsedOwners && "owners",
    collapsedUnits && "units",
    collapsedAssignments && "assignments",
    collapsedUnitTypes && "unitTypes",
    collapsedPolicies && "policies",
    collapsedExpenses && "expenses",
    ...[...collapsedTypes].map((type) => `t:${encodeURIComponent(type)}`),
  ]
    .filter(Boolean)
    .join(",");
  const result = useMemo(() => computeCharges(budget), [budget]);
  const reconciliation = reconcileCharges(budget, result);
  const warnings = useMemo(() => validateBudget(budget), [budget]);
  const ciSum = budget.units.reduce((sum, unit) => sum + unit.commonInterest, 0);

  const patch = (updater: (draft: Budget) => Budget) => setBudget((prev) => updater(structuredClone(prev)));

  const download = (blob: Blob, filename: string) => {
    const url = URL.createObjectURL(blob);
    const anchor = document.createElement("a");
    anchor.href = url;
    anchor.download = filename;
    anchor.click();
    URL.revokeObjectURL(url);
  };

  // Names a download like common-charges-v3-2026-12-10T14-03-22.xlsx; colons are not allowed in filenames on Windows.
  const exportName = (base: string, ext: string) =>
    `${[base, exportLabel, new Date().toISOString().slice(0, 19).replaceAll(":", "-")].filter(Boolean).join("-")}.${ext}`;

  const handleExport = () =>
    download(new Blob([exportBudgetJson(budget)], { type: "application/json" }), exportName("common-charges-budget", "json"));

  const handleExportXlsx = () =>
    download(
      new Blob([writeXlsx(buildChargesWorkbook(budget))], { type: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet" }),
      exportName("common-charges", "xlsx"),
    );

  const handleImport = (event: React.ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0];
    event.target.value = "";
    if (!file) {
      return;
    }
    const reader = new FileReader();
    reader.onload = () => {
      const parsed = parseBudgetJson(typeof reader.result === "string" ? reader.result : "");
      if (parsed) {
        setBudget(parsed);
      }
    };
    reader.readAsText(file);
  };

  const handleCopyLink = async () => {
    await navigator.clipboard.writeText(window.location.href);
    setCopied(true);
    window.setTimeout(() => setCopied(false), 1500);
  };

  const focusOwner = (id: string) => window.setTimeout(() => document.getElementById(`owner-name-${id}`)?.focus(), 0);

  const addOwnerAndFocus = (name: string) => {
    const id = makeId("owner");
    patch((draft) => ({
      ...draft,
      owners: [
        ...draft.owners,
        {
          id,
          name,
          isBoard: false,
          currentMonthly: 0,
          ...(draft.owners.some((owner) => owner.currentByUnit) ? { currentByUnit: {} } : {}),
        },
      ],
    }));
    focusOwner(id);
  };

  const handleOwnerTab = (event: React.KeyboardEvent<HTMLInputElement>, isLast: boolean) => {
    if (event.key !== "Tab" || event.shiftKey || !isLast) {
      return;
    }
    event.preventDefault();
    addOwnerAndFocus("");
  };

  const applyBatchOwners = (owners: Owner[], replaceAll: boolean) =>
    patch((draft) => ({ ...draft, owners: replaceAll ? owners : [...draft.owners, ...owners] }));

  const applyBatchUnits = (units: Unit[], replaceAll: boolean) =>
    patch((draft) => ({ ...draft, units: replaceAll ? units : [...draft.units, ...units] }));

  const applyBatchUnitTypes = (unitTypes: UnitType[], replaceAll: boolean) =>
    patch((draft) => ({ ...draft, unitTypes: replaceAll ? unitTypes : [...draft.unitTypes, ...unitTypes] }));

  // Add a new unit type, focusing its name input once rendered. New names sort to the end of the
  // saved display order, so the focus index is the current count.
  const addUnitTypeAndFocus = (name: string) => {
    const index = budget.unitTypes.length;
    patch((draft) => ({ ...draft, unitTypes: [...draft.unitTypes, { name, classification: "primary" }] }));
    window.setTimeout(() => document.getElementById(`unittype-name-${index}`)?.focus(), 0);
  };

  // "Add unit" first asks for a unit type; picking one adds the unit and focuses its label.
  const [addingUnit, setAddingUnit] = useState(false);
  const addUnitAndFocus = (type: string) => {
    const id = makeId("unit");
    patch((draft) => ({
      ...draft,
      units: [...draft.units, { id, label: "New unit", type, commonInterest: 0, ownerId: "", tags: [] }],
    }));
    setAddingUnit(false);
    window.setTimeout(() => document.getElementById(`unit-label-${id}`)?.focus(), 0);
  };

  const handleUnitTypeTab = (event: React.KeyboardEvent<HTMLInputElement>, isLast: boolean) => {
    if (event.key !== "Tab" || event.shiftKey || !isLast) {
      return;
    }
    event.preventDefault();
    addUnitTypeAndFocus("");
  };

  const setOffsetPct = (offsetIndex: number, pct: number) =>
    patch((draft) => ({
      ...draft,
      adjustments: {
        ...draft.adjustments,
        offsets: (draft.adjustments.offsets ?? []).map((o, i) => (i === offsetIndex ? { ...o, pct } : o)),
      },
    }));

  // Rename a unit type and carry the new name onto every reference (units, policy rules, offsets, and
  // the saved sort order), since types are referenced by name.
  const renameUnitType = (from: string, to: string) => {
    const next = to.trim();
    if (!next || next === from) {
      return;
    }
    patch((draft) => ({
      ...draft,
      unitTypes: draft.unitTypes.map((type) => (type.name === from ? { ...type, name: next } : type)),
      units: draft.units.map((unit) => (unit.type === from ? { ...unit, type: next } : unit)),
      policies: draft.policies.map((policy) => ({
        ...policy,
        rules: policy.rules.map((rule) => ({ ...rule, unitTypes: rule.unitTypes.map((type) => (type === from ? next : type)) })),
      })),
      adjustments: {
        ...draft.adjustments,
        offsets: (draft.adjustments.offsets ?? []).map((offset) => (offset.unitType === from ? { ...offset, unitType: next } : offset)),
      },
    }));
    setUnitTypeOrder((prev) => prev.map((name) => (name === from ? next : name)));
  };

  const addExpenseAndFocus = (category: string) => {
    const id = makeId("exp");
    patch((draft) => ({
      ...draft,
      expenses: [...draft.expenses, { id, name: "", category, amount: 0, policyId: "" }],
    }));
    window.setTimeout(() => document.getElementById(`expense-name-${id}`)?.focus(), 0);
  };

  const [dragCategory, setDragCategory] = useState<string | null>(null);
  const [dragPolicy, setDragPolicy] = useState<string | null>(null);
  const [dragRule, setDragRule] = useState<{ policyId: string; index: number } | null>(null);
  // Which policy card is showing its expense checklist instead of the read-only "Used by" list.
  const [editingPolicyExpenses, setEditingPolicyExpenses] = useState<string | null>(null);
  // Which rule (`${policyId}-${index}`) shows every unit type and tag as checkboxes instead of only the selected ones.
  const [editingRuleKey, setEditingRuleKey] = useState<string | null>(null);
  // Per-category display sort. `expenseOrder` holds the saved id order per category (absent = entry
  // order); `expenseSort` just tracks the active key/dir for the arrow indicator. Clicking a key
  // cycles asc -> desc -> off. Each sort runs on the current display order, so sorting by one key
  // then another keeps the earlier sort as a stable tiebreaker.
  const [expenseSort, setExpenseSort] = useState<Record<string, SortState<ExpenseSortKey>>>(sortInit.expenses);
  const [expenseOrder, setExpenseOrder] = useState<Record<string, string[]>>(() => {
    const orders: Record<string, string[]> = {};
    for (const [category, sort] of Object.entries(sortInit.expenses)) {
      orders[category] = deriveOrder(
        budget.expenses.filter((expense) => expense.category === category),
        [],
        (expense) => expense.id,
        (a, b) => compareExpenses(a, b, sort.key, sort.dir),
      );
    }
    return orders;
  });
  const cycleExpenseSort = (category: string, key: ExpenseSortKey) => {
    const dir = nextSortDir(expenseSort[category], key);
    if (dir === null) {
      setExpenseOrder((prev) => {
        const next = { ...prev };
        delete next[category];
        return next;
      });
      setExpenseSort((prev) => {
        const next = { ...prev };
        delete next[category];
        return next;
      });
      return;
    }
    const order = deriveOrder(
      budget.expenses.filter((expense) => expense.category === category),
      expenseOrder[category] ?? [],
      (expense) => expense.id,
      (a, b) => compareExpenses(a, b, key, dir),
    );
    setExpenseOrder((prev) => ({ ...prev, [category]: order }));
    setExpenseSort((prev) => ({ ...prev, [category]: { key, dir } }));
  };
  // Display sort for units in the "by type" view. `unitOrder` is the saved id order across all units
  // (empty = entry order); sorting is applied within each type group at render. Same cascade rule.
  const [unitSort, setUnitSort] = useState<SortState<UnitSortKey> | null>(sortInit.unit);
  const [unitOrder, setUnitOrder] = useState<string[]>(() => {
    if (!sortInit.unit) {
      return [];
    }
    const { key, dir } = sortInit.unit;
    return deriveOrder(
      budget.units,
      [],
      (unit) => unit.id,
      (a, b) => compareUnits(a, b, key, dir),
    );
  });
  const cycleUnitSort = (key: UnitSortKey) => {
    const dir = nextSortDir(unitSort ?? undefined, key);
    if (dir === null) {
      setUnitOrder([]);
      setUnitSort(null);
      return;
    }
    setUnitOrder(
      deriveOrder(
        budget.units,
        unitOrder,
        (unit) => unit.id,
        (a, b) => compareUnits(a, b, key, dir),
      ),
    );
    setUnitSort({ key, dir });
  };
  // Display sort for the owners table. Same cascade rule as expenses and units.
  const [ownerSort, setOwnerSort] = useState<SortState<OwnerSortKey> | null>(sortInit.owner);
  const [ownerOrder, setOwnerOrder] = useState<string[]>(() => {
    if (!sortInit.owner) {
      return [];
    }
    const { key, dir } = sortInit.owner;
    return deriveOrder(
      budget.owners,
      [],
      (owner) => owner.id,
      (a, b) => compareOwners(a, b, key, dir),
    );
  });
  const cycleOwnerSort = (key: OwnerSortKey) => {
    const dir = nextSortDir(ownerSort ?? undefined, key);
    if (dir === null) {
      setOwnerOrder([]);
      setOwnerSort(null);
      return;
    }
    setOwnerOrder(
      deriveOrder(
        budget.owners,
        ownerOrder,
        (owner) => owner.id,
        (a, b) => compareOwners(a, b, key, dir),
      ),
    );
    setOwnerSort({ key, dir });
  };
  // Display sort for the unit types table. Same cascade rule as the other sections.
  const [unitTypeSort, setUnitTypeSort] = useState<SortState<UnitTypeSortKey> | null>(sortInit.unitType);
  const [unitTypeOrder, setUnitTypeOrder] = useState<string[]>(() => {
    if (!sortInit.unitType) {
      return [];
    }
    const { key, dir } = sortInit.unitType;
    return deriveOrder(
      budget.unitTypes,
      [],
      (type) => type.name,
      (a, b) => compareUnitTypes(a, b, key, dir),
    );
  });
  const cycleUnitTypeSort = (key: UnitTypeSortKey) => {
    const dir = nextSortDir(unitTypeSort ?? undefined, key);
    if (dir === null) {
      setUnitTypeOrder([]);
      setUnitTypeSort(null);
      return;
    }
    setUnitTypeOrder(
      deriveOrder(
        budget.unitTypes,
        unitTypeOrder,
        (type) => type.name,
        (a, b) => compareUnitTypes(a, b, key, dir),
      ),
    );
    setUnitTypeSort({ key, dir });
  };

  const sortParam = serializeSortParam(ownerSort, unitSort, unitTypeSort, expenseSort);
  const tabParam = activeTab === "rules" ? "1" : "";
  useEffect(() => onBudgetChange?.(budget), [budget, onBudgetChange]);
  useEffect(
    function syncUrlState() {
      replaceSearchParams({ c: collapsedParam, s: sortParam, t: tabParam });
    },
    [collapsedParam, sortParam, tabParam],
  );

  const toggleType = (key: string) =>
    setCollapsedTypes((prev) => {
      const next = new Set(prev);
      if (next.has(key)) {
        next.delete(key);
      } else {
        next.add(key);
      }
      return next;
    });

  // Reorder by id: move the item with `fromId` to sit just before (or after, when `after`) `toId`.
  const moveItem = <T extends { id: string }>(arr: T[], fromId: string, toId: string, after: boolean): T[] => {
    if (fromId === toId) {
      return arr;
    }
    const next: T[] = [];
    let item: T | undefined;
    let insertAt = -1;
    for (const value of arr) {
      if (value.id === fromId) {
        item = value;
        continue;
      }
      if (value.id === toId) {
        insertAt = after ? next.length + 1 : next.length;
      }
      next.push(value);
    }
    if (!item) {
      return arr;
    }
    next.splice(insertAt < 0 ? next.length : insertAt, 0, item);
    return next;
  };

  const movePolicy = (from: string, to: string, after: boolean) =>
    patch((draft) => ({ ...draft, policies: moveItem(draft.policies, from, to, after) }));

  const moveRule = (policyId: string, from: number, to: number) =>
    patch((draft) => ({
      ...draft,
      policies: draft.policies.map((p) => {
        if (p.id !== policyId) {
          return p;
        }
        const rules = [...p.rules];
        const [rule] = rules.splice(from, 1);
        if (!rule) {
          return p;
        }
        rules.splice(to, 0, rule);
        return { ...p, rules };
      }),
    }));

  // True when the drag pointer is past the vertical midpoint of the hovered row (insert after, not before).
  const isAfterMidpoint = (event: React.DragEvent<HTMLElement>) => {
    const rect = event.currentTarget.getBoundingClientRect();
    return event.clientY > rect.top + rect.height / 2;
  };

  const moveCategory = (from: string, to: string, after: boolean) => {
    if (from === to) {
      return;
    }
    patch((draft) => {
      const next = draft.categories.filter((c) => c !== from);
      const idx = next.indexOf(to);
      next.splice(after ? idx + 1 : idx, 0, from);
      return { ...draft, categories: next };
    });
  };

  // Rename a category and carry the new name onto every expense that used it.
  const renameCategory = (from: string, to: string) => {
    if (from === to) {
      return;
    }
    patch((draft) => ({
      ...draft,
      categories: draft.categories.map((c) => (c === from ? to : c)),
      expenses: draft.expenses.map((e) => (e.category === from ? { ...e, category: to } : e)),
    }));
  };

  const renderUnitRow = (unit: Unit) => {
    return (
      <div key={unit.id} className="grid gap-2 transition-opacity sm:grid-cols-[1.2fr_1.2fr_0.9fr_1.4fr_auto] sm:items-center">
        <TextField
          id={`unit-label-${unit.id}`}
          className={field}
          value={unit.label}
          onChange={(next) =>
            patch((draft) => ({
              ...draft,
              units: draft.units.map((u) => (u.id === unit.id ? { ...u, label: next } : u)),
              // Per-unit current amounts are keyed by label, so carry the owner's entry over to the new label.
              owners: draft.owners.map((o) => {
                if (o.id !== unit.ownerId || !o.currentByUnit || !(unit.label in o.currentByUnit)) {
                  return o;
                }
                const { [unit.label]: amount = 0, ...rest } = o.currentByUnit;
                return { ...o, currentByUnit: { ...rest, [next]: amount } };
              }),
            }))
          }
        />
        <select
          className={field}
          value={unit.type}
          onChange={(event) =>
            patch((draft) => ({ ...draft, units: draft.units.map((u) => (u.id === unit.id ? { ...u, type: event.target.value } : u)) }))
          }
        >
          {budget.unitTypes.map((type) => (
            <option key={type.name} value={type.name}>
              {type.name}
            </option>
          ))}
        </select>
        <CiInput
          className={field}
          value={unit.commonInterest}
          onChange={(next) =>
            patch((draft) => ({
              ...draft,
              units: draft.units.map((u) => (u.id === unit.id ? { ...u, commonInterest: next } : u)),
            }))
          }
        />
        <TagInput
          tags={unit.tags}
          onChange={(next) =>
            patch((draft) => ({ ...draft, units: draft.units.map((u) => (u.id === unit.id ? { ...u, tags: next } : u)) }))
          }
        />
        {readOnly ? null : (
          <button
            type="button"
            className={`${iconButton} border-danger-line text-danger hover:border-danger-line-strong`}
            aria-label="Remove unit"
            onClick={() => patch((draft) => ({ ...draft, units: draft.units.filter((u) => u.id !== unit.id) }))}
          >
            <TrashIcon />
          </button>
        )}
      </div>
    );
  };

  const renderAssignmentRow = (unit: Unit) => {
    return (
      <div key={unit.id} className="flex items-center gap-3">
        <span className="w-20 shrink-0 text-sm font-medium text-foreground">{unit.label || "—"}</span>
        <select
          className={`${field} max-w-xs flex-1`}
          value={unit.ownerId}
          onChange={(event) =>
            patch((draft) => ({ ...draft, units: draft.units.map((u) => (u.id === unit.id ? { ...u, ownerId: event.target.value } : u)) }))
          }
        >
          <option value="">— unassigned —</option>
          {budget.owners.map((owner) => (
            <option key={owner.id} value={owner.id}>
              {owner.name}
            </option>
          ))}
        </select>
      </div>
    );
  };

  const sortUnits = (units: Unit[]): Unit[] => applyOrder(units, unitOrder, (unit) => unit.id);

  const classByType = new Map(budget.unitTypes.map((type) => [type.name, type.classification]));
  // Every tag in use, offered as rule filters in the policy editor.
  const allTags = [...new Set(budget.units.flatMap((unit) => unit.tags))].sort((a, b) => a.localeCompare(b));
  const unitPasses = (unit: Unit) => passesUnitFilter(unit, classByType, unitFilter, unitTypeFilter);
  const typePasses = (type: UnitType) => passesTypeFilter(type, unitFilter, unitTypeFilter);

  const unitGroups: { key: string; label: string; classification: UnitClassification; units: Unit[] }[] = budget.unitTypes
    .filter(typePasses)
    .map((type) => ({
      key: type.name,
      label: type.name,
      classification: type.classification,
      units: sortUnits(budget.units.filter((unit) => unit.type === type.name)),
    }));

  const assignmentByTypeGroups: { key: string; label: string; classification: UnitClassification; units: Unit[] }[] = budget.unitTypes
    .filter(typePasses)
    .map((type) => ({
      key: `a:t:${type.name}`,
      label: type.name,
      classification: type.classification,
      units: sortUnits(budget.units.filter((unit) => unit.type === type.name)),
    }));

  const assignmentByOwnerGroups: { key: string; owner: Owner; units: Unit[]; primaryUnits: Unit[]; totalCi: number }[] = budget.owners.map(
    (owner) => {
      const ownerUnits = budget.units.filter((unit) => unit.ownerId === owner.id);
      const visible = sortUnits(ownerUnits.filter(unitPasses));
      const primaryUnits = ownerUnits.filter((unit) => classByType.get(unit.type) === "primary");
      const totalCi = visible.reduce((sum, unit) => sum + unit.commonInterest, 0);
      return { key: `a:o:${owner.id}`, owner, units: visible, primaryUnits, totalCi };
    },
  );

  const unassignedUnits = sortUnits(budget.units.filter((unit) => !unit.ownerId && unitPasses(unit)));

  const assignmentGroupKeys =
    assignmentView === "type" ? assignmentByTypeGroups.map((group) => group.key) : assignmentByOwnerGroups.map((group) => group.key);
  const allAssignmentsCollapsed = assignmentGroupKeys.length > 0 && assignmentGroupKeys.every((key) => collapsedTypes.has(key));
  const toggleAllAssignments = () =>
    setCollapsedTypes((prev) => {
      const next = new Set(prev);
      if (allAssignmentsCollapsed) {
        for (const key of assignmentGroupKeys) {
          next.delete(key);
        }
      } else {
        for (const key of assignmentGroupKeys) {
          next.add(key);
        }
      }
      return next;
    });

  const allChargesCollapsed = result.perOwner.length > 0 && result.perOwner.every((o) => collapsedCharges.has(o.ownerId));
  const toggleAllCharges = () =>
    setCollapsedCharges((prev) => {
      const next = new Set(prev);
      if (allChargesCollapsed) {
        for (const o of result.perOwner) next.delete(o.ownerId);
      } else {
        for (const o of result.perOwner) next.add(o.ownerId);
      }
      return next;
    });

  const expenseCategories = [...new Set([...budget.categories, ...budget.expenses.map((expense) => expense.category)])];
  const catKey = (cat: string) => `e:${cat}`;
  const groupByCategory = (expenses: Expense[]) =>
    expenseCategories
      .map((category) => ({ category, items: expenses.filter((expense) => expense.category === category) }))
      .filter((group) => group.items.length > 0);
  const allCategoriesCollapsed = expenseCategories.length > 0 && expenseCategories.every((cat) => collapsedTypes.has(catKey(cat)));
  const toggleAllCategories = () =>
    setCollapsedTypes((prev) => {
      const next = new Set(prev);
      if (allCategoriesCollapsed) {
        for (const cat of expenseCategories) next.delete(catKey(cat));
      } else {
        for (const cat of expenseCategories) next.add(catKey(cat));
      }
      return next;
    });

  const unitsByOwner = new Map<string, UnitCharge[]>();
  for (const charge of result.perUnit) {
    const list = unitsByOwner.get(charge.ownerId) ?? [];
    list.push(charge);
    unitsByOwner.set(charge.ownerId, list);
  }
  const expenseName = new Map(budget.expenses.map((expense) => [expense.id, expense.name || "(unnamed)"]));
  const currentByUnitByOwner = new Map(budget.owners.map((owner) => [owner.id, owner.currentByUnit]));
  // Current amounts are entered per unit for the whole owner list once any owner has a per-unit split.
  const perUnitCurrent = budget.owners.some((owner) => owner.currentByUnit);
  const ownedLabelsByOwner = new Map<string, string[]>();
  for (const unit of budget.units) {
    ownedLabelsByOwner.set(unit.ownerId, [...(ownedLabelsByOwner.get(unit.ownerId) ?? []), unit.label]);
  }

  // An owner is shown when any of their units has a selected type; no selection shows everyone.
  const sortedPerOwner = sortOwnersByPrimaryUnit(result.perOwner, budget.units, classByType).filter(
    (owner) => chargesTypeFilter.size === 0 || (unitsByOwner.get(owner.ownerId) ?? []).some((unit) => chargesTypeFilter.has(unit.type)),
  );

  const ruleTargets = (rule: Budget["policies"][number]["rules"][number]) =>
    rule.tags.length === 0 && budget.unitTypes.length > 0 && budget.unitTypes.every((type) => rule.unitTypes.includes(type.name))
      ? "All"
      : [
          ...budget.unitTypes.filter((type) => rule.unitTypes.includes(type.name)).map((type) => type.name),
          ...rule.tags.map((tag) => `#${tag}`),
        ].join(", ");

  return (
    <div className="relative min-h-screen overflow-hidden bg-background">
      <div className="pointer-events-none absolute -left-24 top-10 h-64 w-64 rounded-full bg-glow-warm/60 blur-3xl print:hidden" />
      <div className="pointer-events-none absolute -right-20 top-24 h-80 w-80 rounded-full bg-glow-cool/60 blur-3xl print:hidden" />

      <main className="relative mx-auto flex w-full max-w-6xl flex-col gap-8 px-6 py-16 sm:px-10 lg:px-12 print:block print:space-y-8">
        <header className="flex flex-col gap-5">
          <div className="text-sm uppercase tracking-[0.3em] text-ink-subtle">Common Charges Calculator</div>
          <h1 className="text-4xl font-semibold tracking-tight text-foreground sm:text-5xl">Split building expenses fairly.</h1>
          <p className="max-w-3xl text-base text-ink-soft sm:text-lg">
            {intro ?? (
              <>
                Define owners, units, expenses, and the policies that decide how each expense is split. Charges update instantly. Everything
                runs locally in your browser and is stored in the URL, so you can bookmark or share a budget.
              </>
            )}
          </p>
          <div className="flex flex-wrap items-center gap-3">
            <button type="button" className={solidButton} onClick={handleCopyLink}>
              {copied ? "Link copied" : "Copy share link"}
            </button>
            <button type="button" className={pillButton} onClick={handleExport}>
              Export JSON
            </button>
            <button type="button" className={pillButton} onClick={handleExportXlsx}>
              Export XLSX
            </button>
            {readOnly ? null : (
              <>
                <button type="button" className={pillButton} onClick={() => fileInputRef.current?.click()}>
                  Import JSON
                </button>
                <button type="button" className={pillButton} onClick={() => setBudget(structuredClone(DEFAULT_BUDGET))}>
                  Reset to sample
                </button>
              </>
            )}
            {actions}
            <input ref={fileInputRef} type="file" accept=".json,application/json" onChange={handleImport} className="hidden" />
          </div>
        </header>

        {warnings.length > 0 ? (
          <section className="rounded-2xl border border-warning-line bg-warning-soft p-4 text-sm text-warning">
            <p className="text-xs font-semibold uppercase tracking-[0.2em]">Warnings</p>
            <ul className="mt-2 list-disc pl-5">
              {warnings.map((warning) => (
                <li key={warning}>{warning}</li>
              ))}
            </ul>
          </section>
        ) : null}

        <nav className="flex flex-wrap gap-2">
          {(
            [
              ["setup", "Owners & units"],
              ["rules", "Calculator"],
            ] as const
          ).map(([key, label]) => (
            <button
              key={key}
              type="button"
              className={`rounded-full border px-4 py-2 text-sm font-semibold transition ${
                activeTab === key
                  ? "border-primary bg-primary text-on-primary"
                  : "border-line-strong text-ink-muted hover:-translate-y-0.5 hover:bg-muted"
              }`}
              onClick={() => setActiveTab(key)}
            >
              {label}
            </button>
          ))}
        </nav>

        {activeTab === "setup" ? (
          <>
            {/* Owners */}
            <section className={card}>
              <div className="flex flex-wrap items-center justify-between gap-3">
                <button
                  type="button"
                  className={`${sectionTitle} flex items-center gap-2`}
                  onClick={() => setCollapsedOwners((value) => !value)}
                >
                  <span className="text-2xl leading-none text-ink-subtle">{collapsedOwners ? "▸" : "▾"}</span>
                  Owners
                  <span className="text-sm font-normal text-ink-faint">({budget.owners.length})</span>
                </button>
                <div className="flex flex-wrap items-center gap-2">
                  {budget.owners.length > 0 ? (
                    <div className="flex items-center gap-2">
                      <span className={groupHeading}>Current</span>
                      <div className="flex overflow-hidden rounded-full border border-line-strong text-xs font-semibold">
                        {[false, true].map((perUnit) => (
                          <button
                            key={String(perUnit)}
                            type="button"
                            disabled={readOnly}
                            aria-pressed={perUnitCurrent === perUnit}
                            className={`px-3 py-1.5 ${perUnitCurrent === perUnit ? "bg-primary text-on-primary" : "text-ink-muted"}`}
                            onClick={() =>
                              patch((draft) => ({
                                ...draft,
                                owners: draft.owners.map((owner) => {
                                  if (perUnit) {
                                    const labels = draft.units.filter((unit) => unit.ownerId === owner.id).map((unit) => unit.label);
                                    return splitCurrentByUnit(owner, labels);
                                  }
                                  // The flat amount is already the per-unit sum, so dropping the split keeps the total.
                                  const { currentByUnit: _, ...flat } = owner;
                                  return flat;
                                }),
                              }))
                            }
                          >
                            {perUnit ? "Per unit" : "Per owner"}
                          </button>
                        ))}
                      </div>
                    </div>
                  ) : null}
                  {budget.owners.length > 1 ? (
                    <div className="flex items-center gap-2">
                      <span className={groupHeading}>Sort by</span>
                      <div className="flex overflow-hidden rounded-full border border-line-strong text-xs font-semibold">
                        {(["name", "currentMonthly"] as OwnerSortKey[]).map((key) => {
                          const active = ownerSort?.key === key;
                          return (
                            <button
                              key={key}
                              type="button"
                              className={`px-3 py-1.5 ${active ? "bg-primary text-on-primary" : "text-ink-muted"}`}
                              aria-label={`Sort owners by ${OWNER_SORT_LABELS[key].toLowerCase()}${active ? ` (${ownerSort.dir === "asc" ? "ascending" : "descending"})` : ""}`}
                              onClick={() => cycleOwnerSort(key)}
                            >
                              {OWNER_SORT_LABELS[key]}
                              {active ? (ownerSort.dir === "asc" ? " ↑" : " ↓") : ""}
                            </button>
                          );
                        })}
                      </div>
                    </div>
                  ) : null}
                  {readOnly ? null : (
                    <>
                      <button type="button" className={pillButton} onClick={() => addOwnerAndFocus("New owner")}>
                        Add owner
                      </button>
                      <button type="button" className={pillButton} onClick={() => setBatch("owner")}>
                        Batch add
                      </button>
                      <button type="button" className={dangerButton} onClick={() => patch((draft) => ({ ...draft, owners: [] }))}>
                        Delete all
                      </button>
                    </>
                  )}
                </div>
              </div>
              {collapsedOwners ? null : (
                <>
                  <p className={`${sectionHint} mt-1`}>
                    Add all owners here with 'Add owner', batch upload, or the Tab key. If the board owns units, pick it as the 'Board
                    owner'. Board units don't pay common charges; their share is spread across all other units by common interest.
                  </p>
                  {budget.owners.length > 0 ? (
                    <label className="mt-4 flex flex-wrap items-center gap-3">
                      <span className={groupHeading}>Board owner</span>
                      <select
                        className={`${fieldBase} w-64 max-w-full`}
                        disabled={readOnly}
                        value={budget.owners.find((owner) => owner.isBoard)?.id ?? ""}
                        onChange={(event) =>
                          patch((draft) => ({
                            ...draft,
                            owners: draft.owners.map((o) => ({ ...o, isBoard: o.id === event.target.value })),
                          }))
                        }
                      >
                        <option value="">None</option>
                        {budget.owners.map((owner) => (
                          <option key={owner.id} value={owner.id}>
                            {owner.name || "Unnamed owner"}
                          </option>
                        ))}
                      </select>
                    </label>
                  ) : null}
                  <div className="mt-4 overflow-x-auto">
                    <Locked locked={readOnly}>
                      <table className="w-full border-collapse text-sm">
                        <thead>
                          <tr className="border-b border-line text-left text-xs font-semibold uppercase tracking-[0.2em] text-ink-subtle">
                            <th className="py-2 pr-4">Owner name</th>
                            <th className="py-2 pr-4">Current $/mo</th>
                            {perUnitCurrent ? <th className="py-2 pl-4 text-right">Total</th> : null}
                            <th className="py-2 pl-4">
                              <span className="sr-only">Actions</span>
                            </th>
                          </tr>
                        </thead>
                        <tbody>
                          {applyOrder(budget.owners, ownerOrder, (owner) => owner.id).map((owner, index) => {
                            const setOwner = (next: Owner) =>
                              patch((draft) => ({ ...draft, owners: draft.owners.map((o) => (o.id === owner.id ? next : o)) }));
                            const ownedLabels = ownedLabelsByOwner.get(owner.id) ?? [];
                            // An owner added in per-unit mode (e.g. by batch) is split on first edit.
                            const currentByUnit = splitCurrentByUnit(owner, ownedLabels).currentByUnit ?? {};
                            // Owned units first, then any stale labels so they can still be seen and cleared.
                            const labels = perUnitCurrent ? [...new Set([...ownedLabels, ...Object.keys(currentByUnit)])] : [];
                            const setUnitAmount = (label: string, amount: number | null) => {
                              const { [label]: _, ...rest } = currentByUnit;
                              const next = amount === null ? rest : { ...currentByUnit, [label]: amount };
                              setOwner({ ...owner, currentMonthly: sumCurrentByUnit(next), currentByUnit: next });
                            };
                            return (
                              <tr key={owner.id} className="border-b border-line-soft">
                                <td className={"min-w-36 py-2 pr-4 align-top"}>
                                  <TextField
                                    id={`owner-name-${owner.id}`}
                                    className={field}
                                    value={owner.name}
                                    onChange={(next) => setOwner({ ...owner, name: next })}
                                    onKeyDown={(event) => handleOwnerTab(event, index === budget.owners.length - 1)}
                                  />
                                </td>
                                <td className="py-2 pr-4 align-middle">
                                  {!perUnitCurrent ? (
                                    <CurrencyField
                                      className={`${fieldBase} w-28`}
                                      value={owner.currentMonthly}
                                      onChange={(next) => setOwner({ ...owner, currentMonthly: next })}
                                    />
                                  ) : labels.length === 0 ? (
                                    <span className="text-xs italic text-ink-faint">No units assigned</span>
                                  ) : (
                                    <div className="grid w-max grid-cols-4 gap-x-4 gap-y-2">
                                      {labels.map((label) => {
                                        const stale = !ownedLabels.includes(label);
                                        return (
                                          <div key={label} className="relative flex items-center gap-1">
                                            <span
                                              className={`w-9 truncate text-xs ${stale ? "text-danger" : "text-ink-soft"}`}
                                              title={stale ? `${label} is not assigned to this owner` : label}
                                            >
                                              {label}
                                            </span>
                                            <CurrencyField
                                              className={`${fieldBase} w-26 pr-1`}
                                              value={currentByUnit[label] ?? 0}
                                              onChange={(next) => setUnitAmount(label, next)}
                                            />
                                            {stale && !readOnly ? (
                                              <button
                                                type="button"
                                                className="absolute right-0 flex h-10 w-4 items-center justify-center font-semibold text-danger"
                                                aria-label={`Remove ${label}`}
                                                title={`Remove ${label}`}
                                                onClick={() => setUnitAmount(label, null)}
                                              >
                                                ×
                                              </button>
                                            ) : null}
                                          </div>
                                        );
                                      })}
                                    </div>
                                  )}
                                </td>
                                {perUnitCurrent ? (
                                  <td className={"py-2 pl-4 text-right align-top"}>
                                    <span className="inline-flex h-10 items-center font-semibold text-foreground">
                                      {formatCurrency(labels.length > 0 ? sumCurrentByUnit(currentByUnit) : owner.currentMonthly)}
                                    </span>
                                  </td>
                                ) : null}
                                <td className={"py-2 pl-4 align-top"}>
                                  <div className="flex h-10 items-center justify-end">
                                    {readOnly ? null : (
                                      <button
                                        type="button"
                                        className={`${iconButton} border-danger-line text-danger hover:border-danger-line-strong`}
                                        aria-label="Remove owner"
                                        onClick={() =>
                                          patch((draft) => ({ ...draft, owners: draft.owners.filter((o) => o.id !== owner.id) }))
                                        }
                                      >
                                        <TrashIcon />
                                      </button>
                                    )}
                                  </div>
                                </td>
                              </tr>
                            );
                          })}
                        </tbody>
                      </table>
                    </Locked>
                  </div>
                  <div className="mt-3 flex items-center justify-between border-t border-line pt-3 text-sm font-semibold text-foreground">
                    <span>Total income</span>
                    <span>{formatCurrency(budget.owners.reduce((sum, owner) => sum + owner.currentMonthly * 12, 0))}/yr</span>
                  </div>
                </>
              )}
            </section>

            {/* Unit types */}
            <section className={pageCard}>
              <div className="flex flex-wrap items-center justify-between gap-3">
                <button
                  type="button"
                  className={`${sectionTitle} flex items-center gap-2`}
                  onClick={() => setCollapsedUnitTypes((value) => !value)}
                >
                  <span className="text-2xl leading-none text-ink-subtle">{collapsedUnitTypes ? "▸" : "▾"}</span>
                  Unit types
                  <span className="text-sm font-normal text-ink-faint">({budget.unitTypes.length})</span>
                </button>
                <div className="flex flex-wrap items-center gap-2">
                  {budget.unitTypes.length > 1 ? (
                    <div className="flex items-center gap-2">
                      <span className={groupHeading}>Sort by</span>
                      <div className="flex overflow-hidden rounded-full border border-line-strong text-xs font-semibold">
                        {(["name", "classification"] as UnitTypeSortKey[]).map((key) => {
                          const active = unitTypeSort?.key === key;
                          return (
                            <button
                              key={key}
                              type="button"
                              className={`px-3 py-1.5 ${active ? "bg-primary text-on-primary" : "text-ink-muted"}`}
                              aria-label={`Sort unit types by ${UNIT_TYPE_SORT_LABELS[key].toLowerCase()}${active ? ` (${unitTypeSort.dir === "asc" ? "ascending" : "descending"})` : ""}`}
                              onClick={() => cycleUnitTypeSort(key)}
                            >
                              {UNIT_TYPE_SORT_LABELS[key]}
                              {active ? (unitTypeSort.dir === "asc" ? " ↑" : " ↓") : ""}
                            </button>
                          );
                        })}
                      </div>
                    </div>
                  ) : null}
                  {readOnly ? null : (
                    <>
                      <button type="button" className={pillButton} onClick={() => addUnitTypeAndFocus("New type")}>
                        Add unit type
                      </button>
                      <button type="button" className={pillButton} onClick={() => setBatch("unitType")}>
                        Batch add
                      </button>
                      <button type="button" className={dangerButton} onClick={() => patch((draft) => ({ ...draft, unitTypes: [] }))}>
                        Delete all
                      </button>
                    </>
                  )}
                </div>
              </div>
              {collapsedUnitTypes ? null : (
                <>
                  <p className={`${sectionHint} mt-1`}>
                    Unit types are referenced by units, policies, and offsets. Classification (Primary or Ancillary) is for bookkeeping only
                    and does not affect charges yet.
                  </p>
                  <div className="mt-4 overflow-x-auto">
                    <Locked locked={readOnly}>
                      <table className="w-full border-collapse text-sm">
                        <thead>
                          <tr className="border-b border-line text-left text-xs font-semibold uppercase tracking-[0.2em] text-ink-subtle">
                            <th className="py-2 pr-4">Type name</th>
                            <th className="py-2 pr-4">Classification</th>
                            <th className="py-2 pl-4 text-right">Actions</th>
                          </tr>
                        </thead>
                        <tbody>
                          {applyOrder(budget.unitTypes, unitTypeOrder, (type) => type.name).map((type, index) => (
                            <tr key={type.name} className="border-b border-line-soft">
                              <td className="py-2 pr-4 align-middle">
                                <TextField
                                  id={`unittype-name-${index}`}
                                  className={field}
                                  value={type.name}
                                  onChange={(next) => renameUnitType(type.name, next)}
                                  onKeyDown={(event) => handleUnitTypeTab(event, index === budget.unitTypes.length - 1)}
                                />
                              </td>
                              <td className="py-2 pr-4 align-middle">
                                <select
                                  className={`${fieldBase} w-40`}
                                  value={type.classification}
                                  onChange={(event) =>
                                    patch((draft) => ({
                                      ...draft,
                                      unitTypes: draft.unitTypes.map((t) =>
                                        t.name === type.name ? { ...t, classification: event.target.value as UnitClassification } : t,
                                      ),
                                    }))
                                  }
                                >
                                  {UNIT_CLASSIFICATIONS.map((classification) => (
                                    <option key={classification} value={classification}>
                                      {UNIT_CLASSIFICATION_LABELS[classification]}
                                    </option>
                                  ))}
                                </select>
                              </td>
                              <td className="py-2 pl-4 align-middle">
                                <div className="flex items-center justify-end">
                                  {readOnly ? null : (
                                    <button
                                      type="button"
                                      className={`${iconButton} border-danger-line text-danger hover:border-danger-line-strong`}
                                      aria-label="Remove unit type"
                                      onClick={() =>
                                        patch((draft) => ({ ...draft, unitTypes: draft.unitTypes.filter((t) => t.name !== type.name) }))
                                      }
                                    >
                                      <TrashIcon />
                                    </button>
                                  )}
                                </div>
                              </td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    </Locked>
                    {budget.unitTypes.length === 0 ? <p className="mt-3 text-sm italic text-ink-faint">No unit types.</p> : null}
                  </div>
                </>
              )}
            </section>

            {/* Units */}
            <section className={pageCard}>
              <div className="flex flex-wrap items-center justify-between gap-3">
                <button
                  type="button"
                  className={`${sectionTitle} flex items-center gap-2`}
                  onClick={() => setCollapsedUnits((value) => !value)}
                >
                  <span className="text-2xl leading-none text-ink-subtle">{collapsedUnits ? "▸" : "▾"}</span>
                  Units
                  <span className="text-sm font-normal text-ink-faint">({budget.units.length})</span>
                </button>
                <div className="flex flex-wrap items-center gap-2">
                  {readOnly ? null : (
                    <>
                      {addingUnit ? (
                        <>
                          <select
                            // biome-ignore lint/a11y/noAutofocus: opened by the user clicking "Add unit"
                            autoFocus
                            className={`${fieldBase} w-48`}
                            aria-label="Type of new unit"
                            value=""
                            onChange={(event) => addUnitAndFocus(event.target.value)}
                            onKeyDown={(event) => {
                              if (event.key === "Escape") {
                                setAddingUnit(false);
                              }
                            }}
                          >
                            <option value="" disabled>
                              Pick a unit type…
                            </option>
                            {budget.unitTypes.map((type) => (
                              <option key={type.name} value={type.name}>
                                {type.name}
                              </option>
                            ))}
                          </select>
                          <button type="button" className={pillButton} onClick={() => setAddingUnit(false)}>
                            Cancel
                          </button>
                        </>
                      ) : (
                        <button
                          type="button"
                          className={pillButton}
                          disabled={budget.unitTypes.length === 0}
                          title={budget.unitTypes.length === 0 ? "Add a unit type first" : undefined}
                          onClick={() => setAddingUnit(true)}
                        >
                          Add unit
                        </button>
                      )}
                      <button type="button" className={pillButton} onClick={() => setBatch("unit")}>
                        Batch add
                      </button>
                      <button type="button" className={dangerButton} onClick={() => patch((draft) => ({ ...draft, units: [] }))}>
                        Delete all
                      </button>
                    </>
                  )}
                </div>
              </div>
              {collapsedUnits ? null : (
                <>
                  <p className={`${sectionHint} mt-1`}>
                    Common interests total{" "}
                    <span className={Math.abs(ciSum - 100) <= 0.01 ? "font-semibold text-success" : "font-semibold text-danger"}>
                      {formatCi(ciSum)}%
                    </span>{" "}
                    (should be as close to 100% as possible). Columns: label, type, common interest %, tags (comma separated). Grouped by
                    unit type. Edit owner assignments in the Assignments section below.
                    {Math.abs(ciSum - 100) > 0.01 ? (
                      <span className="font-semibold text-danger"> Off from 100% - double-check the Unit definitions.</span>
                    ) : null}
                  </p>
                  <div className="mt-4 flex flex-wrap items-center gap-x-8 gap-y-3">
                    <div className="flex items-center gap-2">
                      <span className={groupHeading}>Filter</span>
                      <div className="flex overflow-hidden rounded-full border border-line-strong text-xs font-semibold">
                        {UNIT_FILTERS.map((value) => (
                          <button
                            key={value}
                            type="button"
                            className={`px-3 py-1.5 ${unitFilter === value ? "bg-primary text-on-primary" : "text-ink-muted"}`}
                            onClick={() => setUnitFilter(value)}
                          >
                            {UNIT_FILTER_LABELS[value]}
                          </button>
                        ))}
                      </div>
                    </div>
                    <TypeFilter types={budget.unitTypes} selected={unitTypeFilter} onChange={setUnitTypeFilter} />
                    <div className="flex items-center gap-2">
                      <span className={groupHeading}>Sort by</span>
                      <div className="flex overflow-hidden rounded-full border border-line-strong text-xs font-semibold">
                        {(["label", "ci"] as UnitSortKey[]).map((key) => {
                          const active = unitSort?.key === key;
                          return (
                            <button
                              key={key}
                              type="button"
                              className={`px-3 py-1.5 ${active ? "bg-primary text-on-primary" : "text-ink-muted"}`}
                              aria-label={`Sort units by ${UNIT_SORT_LABELS[key].toLowerCase()}${active ? ` (${unitSort.dir === "asc" ? "ascending" : "descending"})` : ""}`}
                              onClick={() => cycleUnitSort(key)}
                            >
                              {UNIT_SORT_LABELS[key]}
                              {active ? (unitSort.dir === "asc" ? " ↑" : " ↓") : ""}
                            </button>
                          );
                        })}
                      </div>
                    </div>
                  </div>
                  <div className="mt-4 flex flex-col gap-5">
                    {unitGroups.map((group) => {
                      const groupCi = group.units.reduce((sum, unit) => sum + unit.commonInterest, 0);
                      const collapsed = collapsedTypes.has(group.key);
                      return (
                        <div key={group.key} className="flex flex-col gap-2">
                          <div className="flex items-center justify-between">
                            <button type="button" className="flex items-center gap-2" onClick={() => toggleType(group.key)}>
                              <span className="text-lg leading-none text-ink-subtle">{collapsed ? "▸" : "▾"}</span>
                              <span className={groupHeading}>{group.label || "—"}</span>
                            </button>
                            <div className="flex items-center gap-2">
                              <span className="rounded-full border border-line bg-surface px-2 py-0.5 text-[10px] font-semibold uppercase tracking-[0.15em] text-ink-subtle">
                                {UNIT_CLASSIFICATION_LABELS[group.classification]}
                              </span>
                              <span className="text-xs text-ink-faint">{formatCi(groupCi)}%</span>
                            </div>
                          </div>
                          {collapsed ? null : group.units.length === 0 ? (
                            <p className="text-sm italic text-ink-faint">No units.</p>
                          ) : (
                            <div className="space-y-2 lg:columns-2 lg:gap-x-6 lg:space-y-0">
                              {group.units.map((unit) => (
                                <div key={unit.id} className="mb-2 break-inside-avoid">
                                  <Locked locked={readOnly}>{renderUnitRow(unit)}</Locked>
                                </div>
                              ))}
                            </div>
                          )}
                        </div>
                      );
                    })}
                  </div>
                </>
              )}
            </section>

            {/* Assignments */}
            <section className={pageCard}>
              <div className="flex flex-wrap items-center justify-between gap-3">
                <button
                  type="button"
                  className={`${sectionTitle} flex items-center gap-2`}
                  onClick={() => setCollapsedAssignments((value) => !value)}
                >
                  <span className="text-2xl leading-none text-ink-subtle">{collapsedAssignments ? "▸" : "▾"}</span>
                  Assignments
                  <span className="text-sm font-normal text-ink-faint">({budget.units.length})</span>
                </button>
                {!collapsedAssignments && assignmentGroupKeys.length > 0 ? (
                  <button type="button" className={pillButton} onClick={toggleAllAssignments}>
                    {allAssignmentsCollapsed ? "Expand all" : "Collapse all"}
                  </button>
                ) : null}
              </div>
              {collapsedAssignments ? null : (
                <>
                  <p className={`${sectionHint} mt-1`}>Assign an owner to each unit. Change a unit's type in the Units section above.</p>
                  <div className="mt-4 flex flex-wrap items-center gap-x-8 gap-y-3">
                    <div className="flex items-center gap-2">
                      <span className={groupHeading}>Grouping</span>
                      <div className="flex overflow-hidden rounded-full border border-line-strong text-xs font-semibold">
                        <button
                          type="button"
                          className={`px-3 py-1.5 ${assignmentView === "type" ? "bg-primary text-on-primary" : "text-ink-muted"}`}
                          onClick={() => setAssignmentView("type")}
                        >
                          By type
                        </button>
                        <button
                          type="button"
                          className={`px-3 py-1.5 ${assignmentView === "owner" ? "bg-primary text-on-primary" : "text-ink-muted"}`}
                          onClick={() => setAssignmentView("owner")}
                        >
                          By owner
                        </button>
                      </div>
                    </div>
                    <div className="flex items-center gap-2">
                      <span className={groupHeading}>Filter</span>
                      <div className="flex overflow-hidden rounded-full border border-line-strong text-xs font-semibold">
                        {UNIT_FILTERS.map((value) => (
                          <button
                            key={value}
                            type="button"
                            className={`px-3 py-1.5 ${unitFilter === value ? "bg-primary text-on-primary" : "text-ink-muted"}`}
                            onClick={() => setUnitFilter(value)}
                          >
                            {UNIT_FILTER_LABELS[value]}
                          </button>
                        ))}
                      </div>
                    </div>
                    <TypeFilter types={budget.unitTypes} selected={unitTypeFilter} onChange={setUnitTypeFilter} />
                    <div className="flex items-center gap-2">
                      <span className={groupHeading}>Sort by</span>
                      <div className="flex overflow-hidden rounded-full border border-line-strong text-xs font-semibold">
                        {(["label", "ci"] as UnitSortKey[]).map((key) => {
                          const active = unitSort?.key === key;
                          return (
                            <button
                              key={key}
                              type="button"
                              className={`px-3 py-1.5 ${active ? "bg-primary text-on-primary" : "text-ink-muted"}`}
                              aria-label={`Sort units by ${UNIT_SORT_LABELS[key].toLowerCase()}${active ? ` (${unitSort.dir === "asc" ? "ascending" : "descending"})` : ""}`}
                              onClick={() => cycleUnitSort(key)}
                            >
                              {UNIT_SORT_LABELS[key]}
                              {active ? (unitSort.dir === "asc" ? " ↑" : " ↓") : ""}
                            </button>
                          );
                        })}
                      </div>
                    </div>
                  </div>
                  {assignmentView === "type" ? (
                    <div className="mt-4 flex flex-col gap-5">
                      {assignmentByTypeGroups.map((group) => {
                        const collapsed = collapsedTypes.has(group.key);
                        return (
                          <div key={group.key} className="flex flex-col gap-2">
                            <div className="flex items-center justify-between">
                              <button type="button" className="flex items-center gap-2" onClick={() => toggleType(group.key)}>
                                <span className="text-lg leading-none text-ink-subtle">{collapsed ? "▸" : "▾"}</span>
                                <span className={groupHeading}>{group.label || "—"}</span>
                              </button>
                              <div className="flex items-center gap-2">
                                <span className="rounded-full border border-line bg-surface px-2 py-0.5 text-[10px] font-semibold uppercase tracking-[0.15em] text-ink-subtle">
                                  {UNIT_CLASSIFICATION_LABELS[group.classification]}
                                </span>
                                <span className="text-xs text-ink-faint">{group.units.length}</span>
                              </div>
                            </div>
                            {collapsed ? null : group.units.length === 0 ? (
                              <p className="text-sm italic text-ink-faint">No units.</p>
                            ) : (
                              <div className="space-y-2 lg:columns-2 lg:gap-x-6 lg:space-y-0">
                                {group.units.map((unit) => (
                                  <div key={unit.id} className="mb-2 break-inside-avoid">
                                    <Locked locked={readOnly}>{renderAssignmentRow(unit)}</Locked>
                                  </div>
                                ))}
                              </div>
                            )}
                          </div>
                        );
                      })}
                    </div>
                  ) : (
                    <div className="mt-4 flex flex-col gap-5">
                      {assignmentByOwnerGroups.map((group) => {
                        const collapsed = collapsedTypes.has(group.key);
                        const primaryLabels = group.primaryUnits.map((unit) => unit.label || "—").join(", ");
                        return (
                          <div key={group.key} className="flex flex-col gap-2">
                            <div className="flex items-center justify-between">
                              <button type="button" className="flex items-center gap-2" onClick={() => toggleType(group.key)}>
                                <span className="text-lg leading-none text-ink-subtle">{collapsed ? "▸" : "▾"}</span>
                                {group.primaryUnits.length > 0 ? (
                                  <span
                                    className="rounded-full border border-line bg-surface px-2 py-0.5 text-[10px] font-semibold uppercase tracking-[0.15em] text-ink-subtle"
                                    title="Primary units"
                                  >
                                    {primaryLabels}
                                  </span>
                                ) : null}
                                <span className={groupHeading}>{group.owner.name || "—"}</span>
                              </button>
                              <span className="text-xs text-ink-faint">{formatCi(group.totalCi)}%</span>
                            </div>
                            {collapsed ? null : (
                              <div className="flex flex-col gap-1.5">
                                {group.units.length === 0 ? (
                                  <p className="text-sm italic text-ink-faint">No units.</p>
                                ) : (
                                  group.units.map((unit) => (
                                    <div key={unit.id} className="flex items-center gap-3">
                                      <span className="w-20 shrink-0 text-sm font-medium text-foreground">{unit.label || "—"}</span>
                                      <span className="w-24 shrink-0 text-sm text-ink-muted">{formatCi(unit.commonInterest)}%</span>
                                      {readOnly ? null : (
                                        <button
                                          type="button"
                                          aria-label={`Remove unit ${unit.label} from owner`}
                                          className="flex h-6 w-6 items-center justify-center rounded-full border border-danger-line text-danger transition hover:border-danger-line-strong"
                                          onClick={() =>
                                            patch((draft) => ({
                                              ...draft,
                                              units: draft.units.map((u) => (u.id === unit.id ? { ...u, ownerId: "" } : u)),
                                            }))
                                          }
                                        >
                                          ×
                                        </button>
                                      )}
                                    </div>
                                  ))
                                )}
                                {!readOnly && unassignedUnits.length > 0 ? (
                                  <div className="mt-1 flex items-center gap-2">
                                    <span className="text-xs text-ink-faint">Add unit:</span>
                                    <select
                                      className={`${field} max-w-xs`}
                                      value=""
                                      onChange={(event) => {
                                        const id = event.target.value;
                                        if (!id) {
                                          return;
                                        }
                                        patch((draft) => ({
                                          ...draft,
                                          units: draft.units.map((u) => (u.id === id ? { ...u, ownerId: group.owner.id } : u)),
                                        }));
                                      }}
                                    >
                                      <option value="">— select —</option>
                                      {unassignedUnits.map((unit) => (
                                        <option key={unit.id} value={unit.id}>
                                          {unit.label || "—"} ({unit.type})
                                        </option>
                                      ))}
                                    </select>
                                  </div>
                                ) : null}
                              </div>
                            )}
                          </div>
                        );
                      })}
                    </div>
                  )}
                </>
              )}
            </section>
          </>
        ) : null}

        {activeTab === "rules" ? (
          <>
            {/* Expenses */}
            <section className={card}>
              <div className="flex flex-wrap items-center justify-between gap-3">
                <button
                  type="button"
                  className={`${sectionTitle} flex items-center gap-2`}
                  onClick={() => setCollapsedExpenses((value) => !value)}
                >
                  <span className="text-2xl leading-none text-ink-subtle">{collapsedExpenses ? "▸" : "▾"}</span>
                  Expenses
                  <span className="text-sm font-normal text-ink-faint">({budget.expenses.length})</span>
                </button>
                {!collapsedExpenses && expenseCategories.length > 0 ? (
                  <button type="button" className={pillButton} onClick={toggleAllCategories}>
                    {allCategoriesCollapsed ? "Expand all" : "Collapse all"}
                  </button>
                ) : null}
              </div>
              {collapsedExpenses ? null : (
                <>
                  <p className={`${sectionHint} mt-1`}>
                    Grouped by category. Each line item is a per-year cost. Assign each one to a policy below to decide how it is split.
                    Drag the ☰ handle to reorder categories, or sort the line items within a category by name or amount.
                  </p>
                  <div className="mt-4 flex flex-col gap-5">
                    {expenseCategories.map((category) => {
                      const sort = expenseSort[category];
                      const items = applyOrder(
                        budget.expenses.filter((expense) => expense.category === category),
                        expenseOrder[category] ?? [],
                        (expense) => expense.id,
                      );
                      const catCollapsed = collapsedTypes.has(catKey(category));
                      const categoryTotal = items.reduce((sum, e) => sum + e.amount, 0);
                      return (
                        // biome-ignore lint/a11y/noStaticElementInteractions: native drag-and-drop reorder target
                        <div
                          key={category}
                          data-cat={category}
                          className={`flex flex-col gap-2 break-inside-avoid transition-opacity print:border-t print:border-line print:pt-4 print:first:border-t-0 print:first:pt-0 ${dragCategory === category ? "opacity-40" : ""}`}
                          onDragOver={(event) => {
                            if (dragCategory) {
                              event.preventDefault();
                              if (dragCategory !== category) {
                                moveCategory(dragCategory, category, isAfterMidpoint(event));
                              }
                            }
                          }}
                          onDrop={(event) => {
                            event.preventDefault();
                            setDragCategory(null);
                          }}
                        >
                          <div className="flex items-center justify-between gap-2">
                            <div className="flex items-center gap-2">
                              {readOnly ? null : (
                                // biome-ignore lint/a11y/noStaticElementInteractions: drag handle
                                <span
                                  draggable
                                  onDragStart={(event) => {
                                    setDragCategory(category);
                                    const group = (event.currentTarget as HTMLElement).closest("[data-cat]");
                                    if (group) {
                                      event.dataTransfer.setDragImage(group, 20, 16);
                                    }
                                  }}
                                  onDragEnd={() => setDragCategory(null)}
                                  className="cursor-grab select-none text-ink-faint"
                                  title={`Drag to reorder category ${category}`}
                                >
                                  ☰
                                </span>
                              )}
                              <button
                                type="button"
                                className="flex items-center"
                                aria-label={catCollapsed ? `Expand ${category}` : `Collapse ${category}`}
                                onClick={() => toggleType(catKey(category))}
                              >
                                <span className="text-lg leading-none text-ink-subtle">{catCollapsed ? "▸" : "▾"}</span>
                              </button>
                              {readOnly ? (
                                <span className="text-sm font-semibold text-foreground">{category}</span>
                              ) : (
                                <CategoryName category={category} onRename={renameCategory} />
                              )}
                              {items.length > 0 ? (
                                <span className="text-sm font-medium text-ink-subtle">
                                  {catCollapsed ? `${items.length} item${items.length !== 1 ? "s" : ""} · ` : null}
                                  {formatCurrency(categoryTotal)}/yr
                                </span>
                              ) : null}
                            </div>
                            <div className="flex items-center gap-2">
                              {!catCollapsed && items.length > 1 ? <span className={groupHeading}>Sort by</span> : null}
                              {!catCollapsed && items.length > 1 ? (
                                <div className="flex overflow-hidden rounded-full border border-line-strong text-xs font-semibold">
                                  {(["name", "amount"] as ExpenseSortKey[]).map((key) => {
                                    const active = sort?.key === key;
                                    return (
                                      <button
                                        key={key}
                                        type="button"
                                        className={`px-2.5 py-1 ${active ? "bg-primary text-on-primary" : "text-ink-muted"}`}
                                        aria-label={`Sort ${category} by ${EXPENSE_SORT_LABELS[key].toLowerCase()}${active ? ` (${sort.dir === "asc" ? "ascending" : "descending"})` : ""}`}
                                        onClick={() => cycleExpenseSort(category, key)}
                                      >
                                        {EXPENSE_SORT_LABELS[key]}
                                        {active ? (sort.dir === "asc" ? " ↑" : " ↓") : ""}
                                      </button>
                                    );
                                  })}
                                </div>
                              ) : null}
                              {readOnly ? null : (
                                <button
                                  type="button"
                                  className={`${iconButton} border-danger-line text-danger hover:border-danger-line-strong`}
                                  aria-label={`Remove category ${category}`}
                                  onClick={() =>
                                    patch((draft) => ({
                                      ...draft,
                                      categories: draft.categories.filter((item) => item !== category),
                                      expenses: draft.expenses.filter((expense) => expense.category !== category),
                                    }))
                                  }
                                >
                                  <TrashIcon />
                                </button>
                              )}
                            </div>
                          </div>
                          {!catCollapsed && !dragCategory && items.length > 0 ? (
                            <Locked locked={readOnly}>
                              <div className="grid gap-x-6 gap-y-2 lg:grid-cols-2">
                                {items.map((expense, expenseIndex) => (
                                  <div key={expense.id} className="grid grid-cols-[1fr_9rem_auto] items-center gap-2">
                                    <TextField
                                      id={`expense-name-${expense.id}`}
                                      className={field}
                                      value={expense.name}
                                      placeholder="New expense"
                                      onChange={(next) =>
                                        patch((draft) => ({
                                          ...draft,
                                          expenses: draft.expenses.map((e) => (e.id === expense.id ? { ...e, name: next } : e)),
                                        }))
                                      }
                                    />
                                    <CurrencyField
                                      className={field}
                                      value={expense.amount}
                                      onChange={(next) =>
                                        patch((draft) => ({
                                          ...draft,
                                          expenses: draft.expenses.map((e) => (e.id === expense.id ? { ...e, amount: next } : e)),
                                        }))
                                      }
                                      onTabOut={expenseIndex === items.length - 1 ? () => addExpenseAndFocus(category) : undefined}
                                    />
                                    {readOnly ? null : (
                                      <button
                                        type="button"
                                        className={`${iconButton} border-danger-line text-danger hover:border-danger-line-strong`}
                                        aria-label="Remove expense"
                                        onClick={() =>
                                          patch((draft) => ({ ...draft, expenses: draft.expenses.filter((e) => e.id !== expense.id) }))
                                        }
                                      >
                                        <TrashIcon />
                                      </button>
                                    )}
                                  </div>
                                ))}
                              </div>
                            </Locked>
                          ) : null}
                          {!readOnly && !catCollapsed && !dragCategory && (
                            <button type="button" className={`${pillButton} self-start`} onClick={() => addExpenseAndFocus(category)}>
                              Add expense
                            </button>
                          )}
                        </div>
                      );
                    })}
                    {readOnly ? null : (
                      <InlineAdd
                        placeholder="Add category"
                        onAdd={(value) =>
                          patch((draft) =>
                            draft.categories.includes(value) ? draft : { ...draft, categories: [...draft.categories, value] },
                          )
                        }
                      />
                    )}
                    <div className="mt-2 flex items-center justify-between border-t border-line pt-3 text-sm font-semibold text-foreground">
                      <span>Total expenses</span>
                      <span>{formatCurrency(budget.expenses.reduce((sum, expense) => sum + expense.amount, 0))}/yr</span>
                    </div>
                  </div>
                </>
              )}
            </section>

            {/* Policies */}
            <section className={pageCard}>
              <div className="flex flex-wrap items-center justify-between gap-3">
                <button
                  type="button"
                  className={`${sectionTitle} flex items-center gap-2`}
                  onClick={() => setCollapsedPolicies((value) => !value)}
                >
                  <span className="text-2xl leading-none text-ink-subtle">{collapsedPolicies ? "▸" : "▾"}</span>
                  Policies
                  <span className="text-sm font-normal text-ink-faint">({budget.policies.length})</span>
                </button>
                <div className="flex flex-wrap items-center gap-2">
                  {readOnly ? null : (
                    <>
                      {budget.policies.length > 1 ? (
                        <button
                          type="button"
                          className={pillButton}
                          onClick={() => patch((draft) => ({ ...draft, policies: sortPoliciesByAssigned(draft.policies, draft.expenses) }))}
                        >
                          Sort by assigned
                        </button>
                      ) : null}
                      <button
                        type="button"
                        className={pillButton}
                        onClick={() =>
                          patch((draft) => ({
                            ...draft,
                            policies: [
                              {
                                id: makeId("policy"),
                                name: "New policy",
                                note: "",
                                rules: [{ unitTypes: [], tags: [], weight: 100, method: "common_interest" }],
                              },
                              ...draft.policies,
                            ],
                          }))
                        }
                      >
                        Add policy
                      </button>
                    </>
                  )}
                </div>
              </div>
              {collapsedPolicies ? null : (
                <>
                  <p className={`${sectionHint} mt-1`}>
                    Each rule takes a % of the expense and splits it among the selected unit types.
                    {readOnly ? null : " Pick which expenses each policy applies to."}
                  </p>
                  <div className="mt-4 grid gap-4 md:grid-cols-2 xl:grid-cols-3">
                    {budget.policies.map((policy) => {
                      const weightSum = policy.rules.reduce((sum, rule) => sum + rule.weight, 0);
                      const used = budget.expenses.filter((e) => e.policyId === policy.id);
                      if (readOnly) {
                        return (
                          <div key={policy.id} className={`${twoToneCard} text-sm`}>
                            <div className={`${twoToneHeader} border-b`}>
                              <div className="flex items-baseline justify-between gap-3">
                                <h3 className="min-w-0 break-words font-semibold text-foreground">{policy.name}</h3>
                                {used.length > 0 ? (
                                  <span className="shrink-0 font-semibold tabular-nums text-foreground">
                                    {formatCurrency(used.reduce((sum, e) => sum + e.amount, 0))}
                                    <span className="text-xs font-normal text-ink-muted">/yr</span>
                                  </span>
                                ) : null}
                              </div>
                              {policy.note ? <p className="mt-1 whitespace-pre-wrap text-xs italic text-ink-muted">{policy.note}</p> : null}
                            </div>
                            <ul className="flex flex-col gap-1 px-4 py-3">
                              {policy.rules.map((rule, ruleIndex) => (
                                // biome-ignore lint/suspicious/noArrayIndexKey: rules are positional and have no stable id
                                <li key={`${policy.id}-rule-${ruleIndex}`} className="flex items-baseline gap-2">
                                  <span className="min-w-11 shrink-0 font-semibold tabular-nums text-foreground">{rule.weight}%</span>
                                  <span className="min-w-0 flex-1 text-foreground">
                                    {ruleTargets(rule)}
                                    {rule.unitTypes.length === 0 ? (
                                      <span className="text-xs italic text-danger"> no unit types</span>
                                    ) : null}
                                  </span>
                                  <span className="shrink-0 text-xs text-ink-muted">{ALLOCATION_METHOD_LABELS[rule.method]}</span>
                                </li>
                              ))}
                              {Math.abs(weightSum - 100) > 0.01 ? (
                                <li className="text-xs font-semibold text-danger">total: {weightSum}%</li>
                              ) : null}
                            </ul>
                            <div className="mx-4 border-t border-line-soft py-3 text-xs text-ink-muted">
                              {used.length > 0
                                ? groupByCategory(used).map((group) => (
                                    <p key={group.category}>
                                      <span className="font-semibold text-foreground">{group.category || "—"}:</span>{" "}
                                      {group.items.map((e) => e.name || "(unnamed)").join(", ")}
                                    </p>
                                  ))
                                : "Not used by any expense."}
                            </div>
                          </div>
                        );
                      }
                      return (
                        // biome-ignore lint/a11y/noStaticElementInteractions: native drag-and-drop reorder target
                        <div
                          key={policy.id}
                          data-policy={policy.id}
                          className={`row-span-4 grid grid-rows-subgrid gap-y-0 break-inside-avoid rounded-2xl print:row-span-1 print:block border border-line-soft bg-surface-soft p-4 transition-opacity ${dragPolicy === policy.id ? "opacity-40" : ""}`}
                          onDragOver={(event) => {
                            if (dragPolicy) {
                              event.preventDefault();
                              if (dragPolicy !== policy.id) {
                                movePolicy(dragPolicy, policy.id, isAfterMidpoint(event));
                              }
                            }
                          }}
                          onDrop={(event) => {
                            event.preventDefault();
                            setDragPolicy(null);
                          }}
                        >
                          <div className="flex items-center justify-between gap-2">
                            <div className="flex min-w-0 flex-1 items-center gap-2">
                              {/* biome-ignore lint/a11y/noStaticElementInteractions: drag handle */}
                              <span
                                draggable
                                onDragStart={(event) => {
                                  setDragPolicy(policy.id);
                                  const card = (event.currentTarget as HTMLElement).closest("[data-policy]");
                                  if (card) {
                                    event.dataTransfer.setDragImage(card, 20, 16);
                                  }
                                }}
                                onDragEnd={() => setDragPolicy(null)}
                                className="cursor-grab select-none text-ink-faint"
                                title="Drag to reorder policy"
                              >
                                ☰
                              </span>
                              <TextField
                                className={`${fieldBase} w-full min-w-0 font-semibold`}
                                value={policy.name}
                                onChange={(next) =>
                                  patch((draft) => ({
                                    ...draft,
                                    policies: draft.policies.map((p) => (p.id === policy.id ? { ...p, name: next } : p)),
                                  }))
                                }
                              />
                            </div>
                            <div className="flex shrink-0 items-center gap-3">
                              <span
                                className={Math.abs(weightSum - 100) <= 0.01 ? "text-xs text-success" : "text-xs font-semibold text-danger"}
                              >
                                total: {weightSum}%
                              </span>
                              <button
                                type="button"
                                className={`${iconButton} border-danger-line text-danger hover:border-danger-line-strong`}
                                aria-label="Remove policy"
                                onClick={() => patch((draft) => ({ ...draft, policies: draft.policies.filter((p) => p.id !== policy.id) }))}
                              >
                                <TrashIcon />
                              </button>
                            </div>
                          </div>
                          <TextField
                            multiline
                            className={`${field} mt-2 self-start font-normal italic`}
                            value={policy.note ?? ""}
                            placeholder="Note (optional)"
                            onChange={(next) =>
                              patch((draft) => ({
                                ...draft,
                                policies: draft.policies.map((p) => (p.id === policy.id ? { ...p, note: next } : p)),
                              }))
                            }
                          />
                          {(() => {
                            const editing = editingPolicyExpenses === policy.id;
                            const shown = editing ? budget.expenses : used;
                            return (
                              <div className="mt-2 text-xs text-ink-muted">
                                {used.length > 0 ? (
                                  <p className="mb-1">Total: {formatCurrency(used.reduce((sum, e) => sum + e.amount, 0))}/yr</p>
                                ) : null}
                                <div className="flex items-center gap-2">
                                  <p>{used.length > 0 || editing ? "Used by:" : "Not used by any expense."}</p>
                                  {budget.expenses.length > 0 ? (
                                    <button
                                      type="button"
                                      className="font-semibold text-foreground underline"
                                      onClick={() => setEditingPolicyExpenses(editing ? null : policy.id)}
                                    >
                                      {editing ? "Done" : "Edit"}
                                    </button>
                                  ) : null}
                                </div>
                                {shown.length > 0 ? (
                                  <div className="mt-1 grid grid-cols-2 gap-x-4 gap-y-2">
                                    {groupByCategory(shown).map((group) => (
                                      <div key={group.category} className="min-w-0">
                                        <p className="pb-0.5 font-semibold text-foreground">{group.category || "—"}</p>
                                        <ul className="flex flex-col gap-0.5">
                                          {group.items.map((e) =>
                                            editing ? (
                                              <li key={e.id} className="min-w-0">
                                                <label className="flex items-start gap-1.5" title={e.name || "(unnamed)"}>
                                                  <input
                                                    type="checkbox"
                                                    className="mt-0.5"
                                                    checked={e.policyId === policy.id}
                                                    onChange={(event) => {
                                                      const policyId = event.target.checked ? policy.id : "";
                                                      patch((draft) => ({
                                                        ...draft,
                                                        expenses: draft.expenses.map((x) => (x.id === e.id ? { ...x, policyId } : x)),
                                                      }));
                                                    }}
                                                  />
                                                  <span className="flex min-w-0 flex-col">
                                                    <span className="truncate">{e.name || "(unnamed)"}</span>
                                                    {e.policyId && e.policyId !== policy.id ? (
                                                      <span className="truncate text-ink-faint">
                                                        (now: {budget.policies.find((p) => p.id === e.policyId)?.name ?? "?"})
                                                      </span>
                                                    ) : null}
                                                  </span>
                                                </label>
                                              </li>
                                            ) : (
                                              <li key={e.id} className="truncate" title={e.name || "(unnamed)"}>
                                                {e.name || "(unnamed)"}
                                              </li>
                                            ),
                                          )}
                                        </ul>
                                      </div>
                                    ))}
                                  </div>
                                ) : null}
                              </div>
                            );
                          })()}
                          <div className="mt-3 grid content-start grid-cols-[repeat(auto-fill,minmax(14rem,1fr))] gap-3">
                            {policy.rules.map((rule, ruleIndex) => {
                              const ruleKey = `${policy.id}-${ruleIndex}`;
                              const editingRule = editingRuleKey === ruleKey;
                              return (
                                // biome-ignore lint/a11y/noStaticElementInteractions: native drag-and-drop reorder target
                                <div
                                  // biome-ignore lint/suspicious/noArrayIndexKey: rules are positional and have no stable id
                                  key={`${policy.id}-rule-${ruleIndex}`}
                                  data-rule
                                  className={`rounded-xl border border-line bg-surface/70 p-3 transition-opacity ${dragRule?.policyId === policy.id && dragRule.index === ruleIndex ? "opacity-40" : ""}`}
                                  onDragOver={(event) => {
                                    if (dragRule?.policyId === policy.id) {
                                      event.preventDefault();
                                      const after = isAfterMidpoint(event);
                                      // Only move once the pointer crosses the midpoint toward the dragged rule's destination, so rows don't flicker.
                                      if ((dragRule.index < ruleIndex && after) || (dragRule.index > ruleIndex && !after)) {
                                        moveRule(policy.id, dragRule.index, ruleIndex);
                                        setDragRule({ policyId: policy.id, index: ruleIndex });
                                      }
                                    }
                                  }}
                                  onDrop={(event) => {
                                    event.preventDefault();
                                    setDragRule(null);
                                  }}
                                >
                                  <div className="flex flex-col gap-2">
                                    <div className="flex items-center gap-2">
                                      {policy.rules.length > 1 ? (
                                        // biome-ignore lint/a11y/noStaticElementInteractions: drag handle
                                        <span
                                          draggable
                                          onDragStart={(event) => {
                                            event.stopPropagation();
                                            setDragRule({ policyId: policy.id, index: ruleIndex });
                                            const row = (event.currentTarget as HTMLElement).closest("[data-rule]");
                                            if (row) {
                                              event.dataTransfer.setDragImage(row, 20, 16);
                                            }
                                          }}
                                          onDragEnd={() => setDragRule(null)}
                                          className="cursor-grab select-none text-ink-faint"
                                          title="Drag to reorder rule"
                                        >
                                          ☰
                                        </span>
                                      ) : null}
                                      {editingRule ? (
                                        <>
                                          <span className="inline-flex items-center gap-1 whitespace-nowrap text-sm text-ink-soft">
                                            %
                                            <PercentField
                                              className={`${fieldBase} w-14 px-2 text-center`}
                                              value={rule.weight}
                                              onChange={(next) =>
                                                patch((draft) => ({
                                                  ...draft,
                                                  policies: draft.policies.map((p) =>
                                                    p.id === policy.id
                                                      ? {
                                                          ...p,
                                                          rules: p.rules.map((r, i) => (i === ruleIndex ? { ...r, weight: next } : r)),
                                                        }
                                                      : p,
                                                  ),
                                                }))
                                              }
                                            />
                                          </span>
                                          <select
                                            className={`${fieldBase} min-w-0 flex-1 px-2`}
                                            value={rule.method}
                                            onChange={(event) =>
                                              patch((draft) => ({
                                                ...draft,
                                                policies: draft.policies.map((p) =>
                                                  p.id === policy.id
                                                    ? {
                                                        ...p,
                                                        rules: p.rules.map((r, i) =>
                                                          i === ruleIndex
                                                            ? { ...r, method: event.target.value as (typeof ALLOCATION_METHODS)[number] }
                                                            : r,
                                                        ),
                                                      }
                                                    : p,
                                                ),
                                              }))
                                            }
                                          >
                                            {ALLOCATION_METHODS.map((method) => (
                                              <option key={method} value={method}>
                                                {ALLOCATION_METHOD_LABELS[method]}
                                              </option>
                                            ))}
                                          </select>
                                        </>
                                      ) : (
                                        <p className="min-w-0 flex-1 truncate text-sm">
                                          <span className="font-semibold text-foreground">{rule.weight}%</span>
                                          <span className="text-ink-muted"> · {ALLOCATION_METHOD_LABELS[rule.method]}</span>
                                        </p>
                                      )}
                                      {policy.rules.length > 1 ? (
                                        <button
                                          type="button"
                                          className={`${iconButton} shrink-0 border-danger-line text-danger hover:border-danger-line-strong`}
                                          aria-label="Remove rule"
                                          onClick={() =>
                                            patch((draft) => ({
                                              ...draft,
                                              policies: draft.policies.map((p) =>
                                                p.id === policy.id ? { ...p, rules: p.rules.filter((_, i) => i !== ruleIndex) } : p,
                                              ),
                                            }))
                                          }
                                        >
                                          <TrashIcon />
                                        </button>
                                      ) : null}
                                    </div>
                                    <div className="flex flex-col gap-1">
                                      {editingRule ? (
                                        <>
                                          {budget.unitTypes.map((type) => (
                                            <label key={type.name} className="flex items-center gap-1 text-xs text-ink-muted">
                                              <input
                                                type="checkbox"
                                                checked={rule.unitTypes.includes(type.name)}
                                                onChange={(event) =>
                                                  patch((draft) => ({
                                                    ...draft,
                                                    policies: draft.policies.map((p) =>
                                                      p.id === policy.id
                                                        ? {
                                                            ...p,
                                                            rules: p.rules.map((r, i) =>
                                                              i === ruleIndex
                                                                ? {
                                                                    ...r,
                                                                    unitTypes: event.target.checked
                                                                      ? [...r.unitTypes, type.name]
                                                                      : r.unitTypes.filter((item) => item !== type.name),
                                                                  }
                                                                : r,
                                                            ),
                                                          }
                                                        : p,
                                                    ),
                                                  }))
                                                }
                                              />
                                              {type.name}
                                            </label>
                                          ))}

                                          {[...new Set([...allTags, ...rule.tags])].map((tag) => (
                                            <label key={tag} className="flex items-center gap-1 text-xs text-ink-muted">
                                              <input
                                                type="checkbox"
                                                checked={rule.tags.includes(tag)}
                                                onChange={(event) =>
                                                  patch((draft) => ({
                                                    ...draft,
                                                    policies: draft.policies.map((p) =>
                                                      p.id === policy.id
                                                        ? {
                                                            ...p,
                                                            rules: p.rules.map((r, i) =>
                                                              i === ruleIndex
                                                                ? {
                                                                    ...r,
                                                                    tags: event.target.checked
                                                                      ? [...r.tags, tag]
                                                                      : r.tags.filter((item) => item !== tag),
                                                                  }
                                                                : r,
                                                            ),
                                                          }
                                                        : p,
                                                    ),
                                                  }))
                                                }
                                              />
                                              <span className="rounded-full border border-line bg-surface px-1.5">#{tag}</span>
                                            </label>
                                          ))}
                                        </>
                                      ) : (
                                        <p className="text-xs text-ink-muted">{ruleTargets(rule)}</p>
                                      )}
                                      {rule.unitTypes.length === 0 ? (
                                        <span className="text-xs italic text-danger">select unit types</span>
                                      ) : null}
                                      <button
                                        type="button"
                                        className="self-start text-xs font-semibold text-foreground underline"
                                        onClick={() => setEditingRuleKey(editingRule ? null : ruleKey)}
                                      >
                                        {editingRule ? "Done" : "Edit"}
                                      </button>
                                    </div>
                                  </div>
                                </div>
                              );
                            })}
                            <button
                              type="button"
                              className={`${pillButton} col-span-full justify-self-start`}
                              onClick={() =>
                                patch((draft) => ({
                                  ...draft,
                                  policies: draft.policies.map((p) =>
                                    p.id === policy.id
                                      ? { ...p, rules: [...p.rules, { unitTypes: [], tags: [], weight: 0, method: "common_interest" }] }
                                      : p,
                                  ),
                                }))
                              }
                            >
                              Add rule
                            </button>
                          </div>
                        </div>
                      );
                    })}
                  </div>
                </>
              )}
            </section>

            {/* Adjustments */}
            <section className={pageCard}>
              <h2 className={sectionTitle}>Adjustments</h2>
              <p className={sectionHint}>
                Inflation scales the entered expense amounts. Reserve is added on top for savings. Offsets adjust every unit of a type (e.g.
                -5% to Commercial). Other income (e.g. laundry) is subtracted from the total, spread by each unit's share.
              </p>
              <Locked locked={readOnly}>
                <div className="mt-4 flex flex-wrap gap-6">
                  <span className="inline-flex items-center gap-2 whitespace-nowrap text-sm text-ink-soft">
                    Inflation %
                    <PercentField
                      className={`${fieldBase} w-28`}
                      value={budget.adjustments.inflationPct}
                      onChange={(next) => patch((draft) => ({ ...draft, adjustments: { ...draft.adjustments, inflationPct: next } }))}
                    />
                  </span>
                  <span className="inline-flex items-center gap-2 whitespace-nowrap text-sm text-ink-soft">
                    Reserve %
                    <PercentField
                      className={`${fieldBase} w-28`}
                      value={budget.adjustments.reservePct}
                      onChange={(next) => patch((draft) => ({ ...draft, adjustments: { ...draft.adjustments, reservePct: next } }))}
                    />
                  </span>
                </div>
              </Locked>

              <div className="mt-5 flex items-center justify-between gap-3">
                <span className={groupHeading}>Other income</span>
                {readOnly ? null : (
                  <button
                    type="button"
                    className={pillButton}
                    onClick={() =>
                      patch((draft) => ({
                        ...draft,
                        adjustments: {
                          ...draft.adjustments,
                          incomes: [...(draft.adjustments.incomes ?? []), { id: makeId("income"), name: "", amount: 0 }],
                        },
                      }))
                    }
                  >
                    Add income
                  </button>
                )}
              </div>
              {(budget.adjustments.incomes ?? []).length > 0 ? (
                <Locked locked={readOnly}>
                  <div className="mt-2 grid gap-x-6 gap-y-2 lg:grid-cols-2">
                    {(budget.adjustments.incomes ?? []).map((income) => (
                      <div key={income.id} className="grid grid-cols-[1fr_9rem_auto] items-center gap-2">
                        <TextField
                          className={field}
                          value={income.name}
                          placeholder="New income"
                          onChange={(next) =>
                            patch((draft) => ({
                              ...draft,
                              adjustments: {
                                ...draft.adjustments,
                                incomes: (draft.adjustments.incomes ?? []).map((x) => (x.id === income.id ? { ...x, name: next } : x)),
                              },
                            }))
                          }
                        />
                        <CurrencyField
                          className={field}
                          value={income.amount}
                          onChange={(next) =>
                            patch((draft) => ({
                              ...draft,
                              adjustments: {
                                ...draft.adjustments,
                                incomes: (draft.adjustments.incomes ?? []).map((x) => (x.id === income.id ? { ...x, amount: next } : x)),
                              },
                            }))
                          }
                        />
                        {readOnly ? null : (
                          <button
                            type="button"
                            className={`${iconButton} border-danger-line text-danger hover:border-danger-line-strong`}
                            aria-label="Remove income"
                            onClick={() =>
                              patch((draft) => ({
                                ...draft,
                                adjustments: {
                                  ...draft.adjustments,
                                  incomes: (draft.adjustments.incomes ?? []).filter((x) => x.id !== income.id),
                                },
                              }))
                            }
                          >
                            <TrashIcon />
                          </button>
                        )}
                      </div>
                    ))}
                  </div>
                </Locked>
              ) : null}

              <div className="mt-5 flex items-center justify-between gap-3">
                <span className={groupHeading}>Unit-type offsets</span>
                {readOnly ? null : (
                  <button
                    type="button"
                    className={pillButton}
                    onClick={() =>
                      patch((draft) => ({
                        ...draft,
                        adjustments: {
                          ...draft.adjustments,
                          offsets: [...(draft.adjustments.offsets ?? []), { unitType: draft.unitTypes[0]?.name ?? "", pct: 0 }],
                        },
                      }))
                    }
                  >
                    Add offset
                  </button>
                )}
              </div>
              <Locked locked={readOnly}>
                <div className="mt-2 flex flex-col gap-2">
                  {(budget.adjustments.offsets ?? []).map((offset, offsetIndex) => (
                    // biome-ignore lint/suspicious/noArrayIndexKey: offsets are positional and have no stable id
                    <div key={`offset-${offsetIndex}`} className="flex flex-wrap items-center gap-2">
                      <select
                        className={`${field} max-w-xs`}
                        value={offset.unitType}
                        onChange={(event) =>
                          patch((draft) => ({
                            ...draft,
                            adjustments: {
                              ...draft.adjustments,
                              offsets: (draft.adjustments.offsets ?? []).map((o, i) =>
                                i === offsetIndex ? { ...o, unitType: event.target.value } : o,
                              ),
                            },
                          }))
                        }
                      >
                        {budget.unitTypes.map((type) => (
                          <option key={type.name} value={type.name}>
                            {type.name}
                          </option>
                        ))}
                      </select>
                      <span className="inline-flex items-center gap-2 whitespace-nowrap text-sm text-ink-soft">
                        offset %{/* The slider snaps to 10% steps; the number field accepts any percent. */}
                        <input
                          type="range"
                          min={-100}
                          max={100}
                          step={10}
                          aria-label="Offset percent"
                          className="w-40 accent-primary"
                          value={Math.max(-100, Math.min(100, offset.pct))}
                          onChange={(event) => setOffsetPct(offsetIndex, Number(event.target.value))}
                        />
                        <NumberField
                          className={`${fieldBase} w-24`}
                          value={offset.pct}
                          onChange={(next) => setOffsetPct(offsetIndex, next)}
                        />
                      </span>
                      {readOnly ? null : (
                        <button
                          type="button"
                          className={`${iconButton} border-danger-line text-danger hover:border-danger-line-strong`}
                          aria-label="Remove offset"
                          onClick={() =>
                            patch((draft) => ({
                              ...draft,
                              adjustments: {
                                ...draft.adjustments,
                                offsets: (draft.adjustments.offsets ?? []).filter((_, i) => i !== offsetIndex),
                              },
                            }))
                          }
                        >
                          <TrashIcon />
                        </button>
                      )}
                    </div>
                  ))}
                </div>
              </Locked>
            </section>
          </>
        ) : null}

        {activeTab === "rules" ? (
          <>
            {/* Charges per owner */}
            <section className={pageCard}>
              <div className="flex flex-wrap items-center justify-between gap-3">
                <h2 className={sectionTitle}>Charges per owner</h2>
                <div className="flex flex-wrap items-center gap-2">
                  <TypeFilter types={budget.unitTypes} selected={chargesTypeFilter} onChange={setChargesTypeFilter} />
                  {result.perOwner.length > 0 ? (
                    <button type="button" className={pillButton} onClick={toggleAllCharges}>
                      {allChargesCollapsed ? "Expand all" : "Collapse all"}
                    </button>
                  ) : null}
                  <button
                    type="button"
                    className={`${iconButton} ${showBreakdown ? "bg-primary text-on-primary" : ""}`}
                    aria-label={showBreakdown ? "Hide breakdown" : "Show breakdown"}
                    title={showBreakdown ? "Hide breakdown" : "Show breakdown"}
                    onClick={() => setShowBreakdown((value) => !value)}
                  >
                    <SearchIcon />
                  </button>
                </div>
              </div>
              <p className={`${sectionHint} mt-1`}>
                Total {formatCurrency(result.totals.total)}/yr (base expenses {formatCurrency(result.totals.base)}
                {budget.adjustments.inflationPct !== 0 ? ` incl. ${budget.adjustments.inflationPct}% inflation` : ""}
                {Math.abs(result.totals.offset) > 0.01
                  ? ` ${result.totals.offset < 0 ? "-" : "+"} offsets ${formatCurrency(Math.abs(result.totals.offset))}`
                  : ""}
                {Math.abs(result.totals.income) > 0.01
                  ? ` ${result.totals.income < 0 ? "-" : "+"} other income ${formatCurrency(Math.abs(result.totals.income))}`
                  : ""}
                {result.totals.reserve > 0.01 ? ` + reserve ${formatCurrency(result.totals.reserve)}` : ""}).{" "}
                {result.unallocated > 0.01 ? (
                  <span className="font-semibold text-danger">{formatCurrency(result.unallocated)} unallocated.</span>
                ) : null}
              </p>
              {(() => {
                const currentIncome = budget.owners.reduce((sum, owner) => sum + owner.currentMonthly * 12, 0);
                const calculated = result.totals.base + result.totals.reserve;
                const gap = calculated - currentIncome;
                return (
                  <p className={`${sectionHint} mt-1`}>
                    Current owner income {formatCurrency(currentIncome)}/yr vs "base expenses + reserve" {formatCurrency(calculated)}
                    /yr ({gap < 0 ? "-" : "+"}
                    {formatCurrency(Math.abs(gap))}).
                  </p>
                );
              })()}
              <p
                className={`mt-3 rounded-xl border px-3 py-2 text-sm ${reconciliation.matches ? "border-success-line bg-success-soft text-success" : "border-danger-line bg-danger-soft text-danger"}`}
              >
                {reconciliation.matches ? "✓" : "✗"} Monthly charges × 12 = {formatCurrency(reconciliation.collected)}/yr
                {reconciliation.matches
                  ? ". All expenses and adjustments correctly funded by common charges."
                  : `, but expenses after adjustments come to ${formatCurrency(reconciliation.expected)}/yr (${formatCurrency(Math.abs(reconciliation.expected - reconciliation.collected))} ${reconciliation.collected < reconciliation.expected ? "short" : "over"}).`}
              </p>
              <div
                className={`mt-4 grid items-start gap-4 print:block print:space-y-4 ${showBreakdown ? "" : "md:grid-cols-2 lg:grid-cols-3"}`}
              >
                {sortedPerOwner.map((owner) => {
                  const chargesCollapsed = collapsedCharges.has(owner.ownerId);
                  return (
                    <div key={owner.ownerId} className={twoToneCard}>
                      <div className={`${twoToneHeader} ${chargesCollapsed ? "" : "border-b"}`}>
                        <div className="flex items-center justify-between gap-3">
                          <button
                            type="button"
                            className="flex min-w-0 items-center gap-2 text-left"
                            onClick={() =>
                              setCollapsedCharges((prev) => {
                                const next = new Set(prev);
                                if (next.has(owner.ownerId)) {
                                  next.delete(owner.ownerId);
                                } else {
                                  next.add(owner.ownerId);
                                }
                                return next;
                              })
                            }
                          >
                            <span className="text-lg leading-none text-ink-subtle">{chargesCollapsed ? "▸" : "▾"}</span>
                            <span
                              className={`flex min-w-0 items-baseline font-semibold ${owner.isBoard ? "text-ink-faint" : "text-foreground"}`}
                            >
                              <span className="truncate" title={owner.name}>
                                {owner.name}
                              </span>
                              {chargesCollapsed
                                ? (() => {
                                    const primary = unitsByOwner
                                      .get(owner.ownerId)
                                      ?.find((unit) => classByType.get(unit.type) === "primary");
                                    return primary ? (
                                      <span className="ml-2 shrink-0 font-normal text-ink-muted">({primary.label})</span>
                                    ) : null;
                                  })()
                                : null}
                              {owner.isBoard ? <span className="ml-2 shrink-0 text-xs italic">board</span> : null}
                            </span>
                          </button>
                          <span className={`whitespace-nowrap font-semibold ${owner.isBoard ? "text-ink-faint" : "text-foreground"}`}>
                            {formatCurrency(owner.monthly)}/mo
                            {chargesCollapsed && !owner.isBoard
                              ? (() => {
                                  const delta = owner.monthly - owner.currentMonthly;
                                  const up = delta >= 0;
                                  const color = Math.abs(delta) < 0.01 ? "text-ink-muted" : up ? "text-ink-soft" : "text-success";
                                  return (
                                    <span className={`ml-2 text-sm ${color}`}>
                                      ({up ? "+" : "-"}
                                      {formatCurrency(Math.abs(delta))})
                                    </span>
                                  );
                                })()
                              : null}
                          </span>
                        </div>
                        {chargesCollapsed || owner.isBoard
                          ? null
                          : (() => {
                              const delta = owner.monthly - owner.currentMonthly;
                              const up = delta >= 0;
                              const color = Math.abs(delta) < 0.01 ? "text-ink-muted" : up ? "text-ink-soft" : "text-success";
                              return (
                                <div className="mt-1 text-sm text-ink-muted">
                                  current <span className="whitespace-nowrap">{formatCurrency(owner.currentMonthly)}/mo</span> &rarr;{" "}
                                  <span className="whitespace-nowrap">new {formatCurrency(owner.monthly)}/mo</span>
                                  <br />
                                  <span className={`whitespace-nowrap font-semibold ${color}`}>
                                    ({up ? "+" : "-"}
                                    {formatCurrency(Math.abs(delta))}/mo
                                    {owner.currentMonthly > 0
                                      ? `, ${up ? "+" : "-"}${Math.abs((delta / owner.currentMonthly) * 100).toFixed(1)}%`
                                      : ""}
                                    )
                                  </span>
                                </div>
                              );
                            })()}
                      </div>
                      {chargesCollapsed ? null : (
                        <div className={`grid gap-4 px-4 py-3 ${showBreakdown ? "md:grid-cols-2" : ""}`}>
                          <div className="flex flex-col gap-1">
                            <p className={groupHeading}>Per unit</p>
                            {(unitsByOwner.get(owner.ownerId) ?? []).map((unit) => {
                              const current = currentByUnitByOwner.get(owner.ownerId)?.[unit.label];
                              return (
                                <div key={unit.unitId} className="flex items-center justify-between gap-3 text-sm text-ink-soft">
                                  <span>
                                    {unit.label} <span className="text-xs text-ink-faint">({unit.type})</span>
                                  </span>
                                  <span className="whitespace-nowrap">
                                    {current === undefined || owner.isBoard ? null : (
                                      <span className="text-ink-muted">{formatCurrency(current)} &rarr; </span>
                                    )}
                                    {formatCurrency(unit.monthly)}/mo
                                  </span>
                                </div>
                              );
                            })}
                          </div>
                          {showBreakdown ? (
                            <div className="flex flex-col gap-2">
                              <p className={groupHeading}>Breakdown ($/mo)</p>
                              {(() => {
                                const units = unitsByOwner.get(owner.ownerId) ?? [];
                                if (units.length === 0) {
                                  return <p className="text-sm italic text-ink-faint">No units.</p>;
                                }
                                const rows = budget.expenses.filter((expense) =>
                                  units.some((u) => Math.abs(u.byExpense[expense.id] ?? 0) > 0.005),
                                );
                                const showBoard = units.some((u) => Math.abs(u.board) > 0.005);
                                const showOffset = units.some((u) => Math.abs(u.offset) > 0.005);
                                const showIncome = units.some((u) => Math.abs(u.income) > 0.005);
                                const showReserve = units.some((u) => Math.abs(u.reserve) > 0.005);
                                const currentByUnit = currentByUnitByOwner.get(owner.ownerId);
                                return (
                                  <div className="overflow-x-auto">
                                    <table className="w-full border-collapse text-xs">
                                      <thead>
                                        <tr className="text-left text-ink-subtle">
                                          <th className="py-1 pr-3 font-semibold" />
                                          {units.map((u) => (
                                            <th key={u.unitId} className="py-1 pl-3 text-right font-semibold">
                                              {u.label}
                                            </th>
                                          ))}
                                        </tr>
                                      </thead>
                                      <tbody className="text-ink-soft">
                                        {rows.length > 0 ? (
                                          <tr>
                                            <td colSpan={units.length + 1} className={`${breakdownSubheading} pt-2`}>
                                              Expenses
                                            </td>
                                          </tr>
                                        ) : null}
                                        {groupByCategory(rows).map((group) => (
                                          <Fragment key={group.category}>
                                            <tr className="border-t border-line-soft">
                                              <td colSpan={units.length + 1} className="pt-2 pb-1 pr-3 font-semibold text-foreground">
                                                {group.category || "—"}
                                              </td>
                                            </tr>
                                            {group.items.map((expense) => (
                                              <tr key={expense.id} className="border-t border-line-soft">
                                                <td className="py-1 pr-3 pl-3">{expenseName.get(expense.id)}</td>
                                                {units.map((u) => (
                                                  <td key={u.unitId} className="whitespace-nowrap py-1 pl-3 text-right">
                                                    {formatBreakdown((u.byExpense[expense.id] ?? 0) / 12)}
                                                  </td>
                                                ))}
                                              </tr>
                                            ))}
                                          </Fragment>
                                        ))}
                                        {showBoard || showOffset || showIncome || showReserve ? (
                                          <tr>
                                            <td colSpan={units.length + 1} className={`${breakdownSubheading} pt-3`}>
                                              Adjustments
                                            </td>
                                          </tr>
                                        ) : null}
                                        {showBoard ? (
                                          <tr className="border-t border-line-soft">
                                            <td className="py-1 pr-3">Board units</td>
                                            {units.map((u) => (
                                              <td key={u.unitId} className="whitespace-nowrap py-1 pl-3 text-right">
                                                {formatBreakdown(u.board / 12)}
                                              </td>
                                            ))}
                                          </tr>
                                        ) : null}
                                        {showOffset ? (
                                          <tr className="border-t border-line-soft">
                                            <td className="py-1 pr-3">Offset</td>
                                            {units.map((u) => (
                                              <td key={u.unitId} className="whitespace-nowrap py-1 pl-3 text-right">
                                                {formatBreakdown(u.offset / 12)}
                                              </td>
                                            ))}
                                          </tr>
                                        ) : null}
                                        {showIncome ? (
                                          <tr className="border-t border-line-soft">
                                            <td className="py-1 pr-3">Income</td>
                                            {units.map((u) => (
                                              <td key={u.unitId} className="whitespace-nowrap py-1 pl-3 text-right">
                                                {formatBreakdown(u.income / 12)}
                                              </td>
                                            ))}
                                          </tr>
                                        ) : null}
                                        {showReserve ? (
                                          <tr className="border-t border-line-soft">
                                            <td className="py-1 pr-3">Reserve</td>
                                            {units.map((u) => (
                                              <td key={u.unitId} className="whitespace-nowrap py-1 pl-3 text-right">
                                                {formatBreakdown(u.reserve / 12)}
                                              </td>
                                            ))}
                                          </tr>
                                        ) : null}
                                        <tr className="border-t border-line font-semibold text-foreground">
                                          <td className="py-1 pr-3">Total</td>
                                          {units.map((u) => (
                                            <td key={u.unitId} className="whitespace-nowrap py-1 pl-3 text-right">
                                              {formatCurrency(u.monthly)}
                                            </td>
                                          ))}
                                        </tr>
                                        {currentByUnit && !owner.isBoard ? (
                                          <>
                                            <tr className="border-t border-line-soft">
                                              <td className="py-1 pr-3">Current</td>
                                              {units.map((u) => (
                                                <td key={u.unitId} className="whitespace-nowrap py-1 pl-3 text-right">
                                                  {u.label in currentByUnit ? formatCurrency(currentByUnit[u.label] ?? 0) : "—"}
                                                </td>
                                              ))}
                                            </tr>
                                            <tr className="border-t border-line-soft">
                                              <td className="py-1 pr-3">Change</td>
                                              {units.map((u) => {
                                                const current = currentByUnit[u.label];
                                                if (current === undefined) {
                                                  return (
                                                    <td key={u.unitId} className="py-1 pl-3 text-right">
                                                      —
                                                    </td>
                                                  );
                                                }
                                                const delta = u.monthly - current;
                                                const color = delta <= -0.01 ? "text-success" : "";
                                                return (
                                                  <td key={u.unitId} className={`whitespace-nowrap py-1 pl-3 text-right ${color}`}>
                                                    {delta >= 0 ? "+" : "-"}
                                                    {formatCurrency(Math.abs(delta))}
                                                  </td>
                                                );
                                              })}
                                            </tr>
                                          </>
                                        ) : null}
                                      </tbody>
                                    </table>
                                  </div>
                                );
                              })()}
                            </div>
                          ) : null}
                        </div>
                      )}
                    </div>
                  );
                })}
              </div>
            </section>
          </>
        ) : null}
      </main>

      {batch !== null ? (
        <BatchModal
          kind={batch}
          unitLabels={budget.units.map((unit) => unit.label)}
          unitTypeNames={budget.unitTypes.map((type) => type.name)}
          owners={budget.owners}
          onCancel={() => setBatch(null)}
          onApplyOwners={(owners, replaceAll) => {
            applyBatchOwners(owners, replaceAll);
            setBatch(null);
          }}
          onApplyUnits={(units, replaceAll) => {
            applyBatchUnits(units, replaceAll);
            setBatch(null);
          }}
          onApplyUnitTypes={(unitTypes, replaceAll) => {
            applyBatchUnitTypes(unitTypes, replaceAll);
            setBatch(null);
          }}
        />
      ) : null}
    </div>
  );
}

// Multi-select of unit types: "All" clears the selection, each type toggles on its own.
function TypeFilter({
  types,
  selected,
  onChange,
}: {
  types: UnitType[];
  selected: Set<string>;
  onChange: Dispatch<SetStateAction<Set<string>>>;
}) {
  if (types.length === 0) {
    return null;
  }
  return (
    <div className="flex items-center gap-2">
      <span className={groupHeading}>Types</span>
      <div className="flex overflow-hidden rounded-full border border-line-strong text-xs font-semibold">
        <button
          type="button"
          className={`px-3 py-1.5 ${selected.size === 0 ? "bg-primary text-on-primary" : "text-ink-muted"}`}
          onClick={() => onChange(new Set())}
        >
          All
        </button>
        {types.map((type) => {
          const active = selected.has(type.name);
          return (
            <button
              key={type.name}
              type="button"
              aria-pressed={active}
              className={`px-3 py-1.5 ${active ? "bg-primary text-on-primary" : "text-ink-muted"}`}
              onClick={() =>
                onChange((prev) => {
                  const next = new Set(prev);
                  if (next.has(type.name)) {
                    next.delete(type.name);
                  } else {
                    next.add(type.name);
                  }
                  return next;
                })
              }
            >
              {type.name || "—"}
            </button>
          );
        })}
      </div>
    </div>
  );
}

// Disables the fields inside when locked. Unlocked, it adds no element, so the editable page stays as it was.
function Locked({ locked, children }: { locked: boolean; children: ReactNode }) {
  return locked ? (
    <fieldset disabled className="contents">
      {children}
    </fieldset>
  ) : (
    children
  );
}

function BatchModal({
  kind,
  unitLabels,
  unitTypeNames,
  owners,
  onCancel,
  onApplyOwners,
  onApplyUnits,
  onApplyUnitTypes,
}: {
  kind: "owner" | "unit" | "unitType";
  unitLabels: string[];
  unitTypeNames: string[];
  owners: Owner[];
  onCancel: () => void;
  onApplyOwners: (owners: Owner[], replaceAll: boolean) => void;
  onApplyUnits: (units: Unit[], replaceAll: boolean) => void;
  onApplyUnitTypes: (unitTypes: UnitType[], replaceAll: boolean) => void;
}) {
  const [text, setText] = useState("");
  const [replaceAll, setReplaceAll] = useState(false);
  const noun = kind === "owner" ? "owners" : kind === "unit" ? "units" : "unit types";

  const ownerResult = useMemo(() => (kind === "owner" ? parseOwnerLines(text, unitLabels) : null), [kind, text, unitLabels]);
  const unitResult = useMemo(
    () => (kind === "unit" ? parseUnitLines(text, unitTypeNames, owners) : null),
    [kind, text, unitTypeNames, owners],
  );
  const unitTypeResult = useMemo(() => (kind === "unitType" ? parseUnitTypeLines(text) : null), [kind, text]);

  const parsedCount =
    kind === "owner"
      ? (ownerResult?.owners.length ?? 0)
      : kind === "unit"
        ? (unitResult?.units.length ?? 0)
        : (unitTypeResult?.unitTypes.length ?? 0);
  const skipped = (kind === "owner" ? ownerResult?.skipped : kind === "unit" ? unitResult?.skipped : unitTypeResult?.skipped) ?? [];

  const apply = () => {
    if (kind === "owner" && ownerResult) {
      onApplyOwners(ownerResult.owners, replaceAll);
    } else if (kind === "unit" && unitResult) {
      onApplyUnits(unitResult.units, replaceAll);
    } else if (kind === "unitType" && unitTypeResult) {
      onApplyUnitTypes(unitTypeResult.unitTypes, replaceAll);
    }
  };

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        onCancel();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onCancel]);

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/40 p-4">
      <div
        role="dialog"
        aria-modal="true"
        aria-label={`Batch add ${noun}`}
        className="max-h-[85vh] w-full max-w-xl overflow-y-auto rounded-3xl border border-line bg-surface-soft p-6 shadow-2xl"
      >
        <h3 className="text-xl font-semibold text-foreground">Batch add {noun}</h3>
        <p className="mt-1 text-sm text-ink-muted">
          {kind === "owner"
            ? "One owner per line: name, then either a current monthly amount or unit=amount pairs for each of their units (comma or tab separated). Amounts are optional and may have a $ prefix. The board owner is not set here; pick it afterwards."
            : kind === "unit"
              ? "One unit per line: label, type, common interest, owner, then optional tags (comma or tab separated). Owner is matched by name to an existing owner."
              : "One unit type per line: name, classification (comma or tab separated). Classification is optional and defaults to Primary; use 'primary' or 'ancillary'."}
        </p>
        <textarea
          className="mt-3 h-44 w-full rounded-xl border border-line bg-surface px-3 py-2 font-mono text-sm text-foreground outline-none focus:border-line-focus focus:ring-2 focus:ring-ring/60"
          value={text}
          placeholder={
            kind === "owner"
              ? "Alice, $1000\nBob, 2A=$850, G1=50\nMaple Holdings LLC, $650"
              : kind === "unit"
                ? "1A, residential, 30, Alice, Hydronic\nCU1, commercial, 20, Maple Holdings LLC"
                : "Residential, primary\nStorage, ancillary\nGarage, ancillary"
          }
          onChange={(event) => setText(event.target.value)}
        />

        <div className="mt-3 text-sm text-ink-soft">
          <p>
            <span className="font-semibold text-success">{parsedCount}</span> parsed,{" "}
            <span className={skipped.length > 0 ? "font-semibold text-danger" : ""}>{skipped.length}</span> skipped.
          </p>
          {skipped.length > 0 ? (
            <ul className="mt-2 max-h-32 overflow-y-auto rounded-lg border border-warning-line bg-warning-soft p-2 text-xs text-warning">
              {skipped.map((entry) => (
                <li key={`${entry.line}-${entry.reason}`}>
                  <span className="font-mono">{entry.line}</span> — {entry.reason}
                </li>
              ))}
            </ul>
          ) : null}
        </div>

        <label className="mt-3 flex items-center gap-2 text-sm text-ink-soft">
          <input type="checkbox" checked={replaceAll} onChange={(event) => setReplaceAll(event.target.checked)} />
          Replace all existing {noun}
        </label>

        <div className="mt-5 flex justify-end gap-3">
          <button type="button" className={pillButton} onClick={onCancel}>
            Cancel
          </button>
          <button type="button" className={`${solidButton} disabled:opacity-40`} disabled={parsedCount === 0} onClick={apply}>
            {replaceAll ? "Replace" : "Add"} {parsedCount > 0 ? `(${parsedCount})` : ""}
          </button>
        </div>
      </div>
    </div>
  );
}

// Numeric input that clears a leading 0 on focus instead of forcing you to delete it.
function NumberField({
  value,
  onChange,
  className,
  step = "0.01",
}: {
  value: number;
  onChange: (next: number) => void;
  className: string;
  step?: string;
}) {
  const [draft, setDraft] = useState<string | null>(null);
  const commit = () => {
    if (draft !== null) {
      const next = Number(draft) || 0;
      if (next !== value) {
        onChange(next);
      }
    }
    setDraft(null);
  };
  return (
    <input
      className={className}
      type="number"
      step={step}
      value={draft ?? String(value)}
      onFocus={() => setDraft(value === 0 ? "" : String(value))}
      onChange={(event) => setDraft(event.target.value)}
      onBlur={commit}
      onKeyDown={(event) => {
        if (event.key === "Enter") {
          event.preventDefault();
          event.currentTarget.blur();
        }
      }}
    />
  );
}

// Currency input with a $ prefix: ignores a typed $, shows 2 decimals when idle, raw value while editing.
function CurrencyField({
  value,
  onChange,
  className,
  onTabOut,
}: {
  value: number;
  onChange: (next: number) => void;
  className: string;
  // Called instead of moving focus when Tab (without Shift) is pressed.
  onTabOut?: (() => void) | undefined;
}) {
  const [draft, setDraft] = useState<string | null>(null);
  const commit = () => {
    if (draft !== null) {
      const next = Number(draft.replace(/[$,]/g, "")) || 0;
      if (next !== value) {
        onChange(next);
      }
    }
    setDraft(null);
  };
  return (
    <div className="relative">
      <span className="pointer-events-none absolute left-3 top-1/2 -translate-y-1/2 text-sm font-semibold text-ink-subtle">$</span>
      <input
        className={`${className} pl-7`}
        type="text"
        inputMode="decimal"
        value={draft ?? value.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}
        onFocus={() => setDraft(value === 0 ? "" : String(value))}
        onChange={(event) => setDraft(event.target.value.replace(/\$/g, ""))}
        onBlur={commit}
        onKeyDown={(event) => {
          if (event.key === "Enter") {
            event.preventDefault();
            event.currentTarget.blur();
          } else if (event.key === "Tab" && !event.shiftKey && onTabOut) {
            event.preventDefault();
            event.currentTarget.blur();
            onTabOut();
          }
        }}
      />
    </div>
  );
}

// Like NumberField but clamped to 0-100.
function PercentField({
  value,
  onChange,
  className,
  step = "0.01",
}: {
  value: number;
  onChange: (next: number) => void;
  className: string;
  step?: string;
}) {
  const [draft, setDraft] = useState<string | null>(null);
  const commit = () => {
    if (draft !== null) {
      const parsed = Number(draft);
      const next = Number.isFinite(parsed) ? Math.min(100, Math.max(0, parsed)) : 0;
      if (next !== value) {
        onChange(next);
      }
    }
    setDraft(null);
  };
  return (
    <input
      className={className}
      type="number"
      min={0}
      max={100}
      step={step}
      value={draft ?? String(value)}
      onFocus={() => setDraft(value === 0 ? "" : String(value))}
      onChange={(event) => setDraft(event.target.value)}
      onBlur={commit}
      onKeyDown={(event) => {
        if (event.key === "Enter") {
          event.preventDefault();
          event.currentTarget.blur();
        }
      }}
    />
  );
}

// Common-interest input: shows 4 decimals (with trailing zeros) when idle, raw value while editing.
function CiInput({ value, onChange, className }: { value: number; onChange: (next: number) => void; className: string }) {
  const [draft, setDraft] = useState<string | null>(null);
  const commit = () => {
    if (draft !== null) {
      const next = Number(draft.replace(/%/g, "")) || 0;
      if (next !== value) {
        onChange(next);
      }
    }
    setDraft(null);
  };
  return (
    <input
      className={className}
      type="text"
      inputMode="decimal"
      value={draft ?? formatCi(value)}
      onFocus={() => setDraft(value === 0 ? "" : String(value))}
      onChange={(event) => setDraft(event.target.value)}
      onBlur={commit}
      onKeyDown={(event) => {
        if (event.key === "Enter") {
          event.preventDefault();
          event.currentTarget.blur();
        }
      }}
    />
  );
}

// Text input that buffers typing locally and commits on blur or Enter, so the
// expensive budget recompute only runs once you leave the field.
function TextField({
  value,
  onChange,
  className,
  id,
  placeholder,
  onKeyDown,
  multiline,
}: {
  value: string;
  onChange: (next: string) => void;
  className: string;
  id?: string;
  placeholder?: string;
  onKeyDown?: (event: React.KeyboardEvent<HTMLInputElement>) => void;
  // Wraps long text onto more lines (auto-height); Enter still commits instead of adding a newline.
  multiline?: boolean;
}) {
  const [draft, setDraft] = useState<string | null>(null);
  const commit = () => {
    if (draft !== null && draft !== value) {
      onChange(draft);
    }
    setDraft(null);
  };
  const enterCommits = (event: React.KeyboardEvent<HTMLInputElement | HTMLTextAreaElement>) => {
    if (event.key === "Enter") {
      event.preventDefault();
      event.currentTarget.blur();
    }
  };
  return multiline ? (
    <textarea
      id={id}
      rows={1}
      className={`${className} field-sizing-content h-auto min-h-10 resize-none py-2`}
      placeholder={placeholder}
      value={draft ?? value}
      onChange={(event) => setDraft(event.target.value)}
      onBlur={commit}
      onKeyDown={enterCommits}
    />
  ) : (
    <input
      id={id}
      className={className}
      placeholder={placeholder}
      value={draft ?? value}
      onChange={(event) => setDraft(event.target.value)}
      onBlur={commit}
      onKeyDown={(event) => {
        enterCommits(event);
        onKeyDown?.(event);
      }}
    />
  );
}

// Tag editor: existing tags render as removable bubbles; typing then Enter, comma, or blur adds
// tags, and Backspace in an empty input removes the last one. Once there are tags the input stays
// out of the layout until focused (clicking the box focuses it), so it never wraps onto an empty line.
function TagInput({ tags, onChange }: { tags: string[]; onChange: (next: string[]) => void }) {
  const [draft, setDraft] = useState("");
  const [focused, setFocused] = useState(false);
  // The label must name the input; otherwise clicking it activates its first button (a tag's remove x).
  const inputId = useId();
  const commit = () => {
    const next = normalizeTags([...tags, ...draft.split(",")]);
    if (next.length !== tags.length) {
      onChange(next);
    }
    setDraft("");
  };
  return (
    <label
      htmlFor={inputId}
      className="relative flex min-h-10 w-full cursor-text flex-wrap items-center gap-1 rounded-xl border border-line bg-surface-soft px-1.5 py-1 text-sm font-medium text-foreground transition focus-within:border-line-focus focus-within:ring-2 focus-within:ring-ring/60"
    >
      {tags.map((tag) => (
        <span
          key={tag}
          className="inline-flex items-center gap-0.5 rounded-full border border-line bg-surface py-0.5 pr-0.5 pl-2 text-xs text-ink-muted"
        >
          {tag}
          <button
            type="button"
            className="flex h-4 w-4 items-center justify-center rounded-full text-ink-subtle hover:bg-muted hover:text-foreground"
            aria-label={`Remove tag ${tag}`}
            onClick={() => onChange(tags.filter((item) => item !== tag))}
          >
            <svg {...iconProps} className="h-3 w-3" aria-hidden="true">
              <path d="M18 6 6 18M6 6l12 12" />
            </svg>
          </button>
        </span>
      ))}
      <input
        id={inputId}
        className={`${tags.length && !focused ? "absolute h-0 w-0 opacity-0" : "w-0 min-w-12 flex-1"} bg-transparent px-1 text-xs outline-none`}
        aria-label="Tags"
        placeholder={tags.length ? "" : "Tags"}
        value={draft}
        onChange={(event) => setDraft(event.target.value)}
        onFocus={() => setFocused(true)}
        onBlur={() => {
          setFocused(false);
          commit();
        }}
        onKeyDown={(event) => {
          if (event.key === "Enter" || event.key === ",") {
            event.preventDefault();
            commit();
          } else if (event.key === "Backspace" && draft === "" && tags.length) {
            onChange(tags.slice(0, -1));
          }
        }}
      />
    </label>
  );
}

// Editable category name; commits the rename on blur or Enter.
function CategoryName({ category, onRename }: { category: string; onRename: (from: string, to: string) => void }) {
  const [draft, setDraft] = useState(category);
  const commit = () => {
    const next = draft.trim();
    if (next && next !== category) {
      onRename(category, next);
    } else {
      setDraft(category);
    }
  };
  return (
    <input
      className={`${fieldBase} max-w-xs`}
      value={draft}
      placeholder="Category name"
      onChange={(event) => setDraft(event.target.value)}
      onBlur={commit}
      onKeyDown={(event) => {
        if (event.key === "Enter") {
          event.preventDefault();
          event.currentTarget.blur();
        }
      }}
    />
  );
}

// Single text input + Add button (Enter also submits) for inline list additions.
function InlineAdd({ placeholder, onAdd }: { placeholder: string; onAdd: (value: string) => void }) {
  const [draft, setDraft] = useState("");
  const add = () => {
    const trimmed = draft.trim();
    if (trimmed) {
      onAdd(trimmed);
    }
    setDraft("");
  };
  return (
    <div className="flex items-center gap-2">
      <input
        className={`${field} max-w-xs`}
        value={draft}
        placeholder={placeholder}
        onChange={(event) => setDraft(event.target.value)}
        onKeyDown={(event) => {
          if (event.key === "Enter") {
            event.preventDefault();
            add();
          }
        }}
      />
      <button type="button" className={pillButton} onClick={add}>
        Add
      </button>
    </div>
  );
}
