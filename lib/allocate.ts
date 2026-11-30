import { sumIncomes } from "./budget";
import type { Budget, PolicyRule, Unit } from "./types";

export type UnitCharge = {
  unitId: string;
  label: string;
  type: string;
  ownerId: string;
  isBoard: boolean;
  byExpense: Record<string, number>;
  byCategory: Record<string, number>;
  // Part of `base` taken on from board units, kept out of `byExpense`.
  board: number;
  base: number;
  offset: number;
  income: number;
  reserve: number;
  total: number;
  monthly: number;
};

export type OwnerCharge = {
  ownerId: string;
  name: string;
  isBoard: boolean;
  total: number;
  monthly: number;
  currentMonthly: number;
};

export type ChargeResult = {
  perUnit: UnitCharge[];
  perOwner: OwnerCharge[];
  byCategory: Record<string, number>;
  totals: { base: number; offset: number; income: number; reserve: number; total: number; monthly: number };
  unallocated: number;
  warnings: string[];
};

type UnitEntry = { unit: Unit; charge: UnitCharge };

export const isEligible = (rule: PolicyRule, unit: Unit): boolean =>
  rule.unitTypes.includes(unit.type) && (rule.tags.length === 0 || rule.tags.some((tag) => unit.tags.includes(tag)));

// Splits one rule's dollar amount across the eligible units, returning each unit's share.
const splitRule = (rule: PolicyRule, amount: number, eligible: UnitEntry[]): [UnitEntry, number][] => {
  // common_interest: proportional to common interest, with an equal-split fallback
  // when the eligible units carry no common interest.
  const ciSum = eligible.reduce((sum, { unit }) => sum + unit.commonInterest, 0);
  if (rule.method === "equal_per_unit" || ciSum <= 0) {
    return eligible.map((entry) => [entry, amount / eligible.length]);
  }
  return eligible.map((entry) => [entry, amount * (entry.unit.commonInterest / ciSum)]);
};

export const computeCharges = (budget: Budget): ChargeResult => {
  const policyById = new Map(budget.policies.map((policy) => [policy.id, policy]));
  const inflationFactor = 1 + budget.adjustments.inflationPct / 100;
  const reserveFactor = budget.adjustments.reservePct / 100;
  // A 0% offset is ignored so its units still share in rebalancing other offsets.
  const offsetByType = new Map(
    (budget.adjustments.offsets ?? []).filter((offset) => offset.pct !== 0).map((offset) => [offset.unitType, offset.pct]),
  );

  const entries: UnitEntry[] = budget.units.map((unit) => {
    const owner = budget.owners.find((candidate) => candidate.id === unit.ownerId);
    return {
      unit,
      charge: {
        unitId: unit.id,
        label: unit.label,
        type: unit.type,
        ownerId: unit.ownerId,
        isBoard: Boolean(owner?.isBoard),
        byExpense: {},
        byCategory: {},
        board: 0,
        base: 0,
        offset: 0,
        income: 0,
        reserve: 0,
        total: 0,
        monthly: 0,
      },
    };
  });
  const charges = entries.map(({ charge }) => charge);
  const payingEntries = entries.filter(({ charge }) => !charge.isBoard);

  let unallocated = 0;
  const warnings: string[] = [];

  for (const expense of budget.expenses) {
    const effective = expense.amount * inflationFactor;
    const policy = expense.policyId ? policyById.get(expense.policyId) : undefined;
    if (!policy) {
      unallocated += effective;
      warnings.push(`Expense "${expense.name}" has no valid policy; ${effective} left unallocated.`);
      continue;
    }

    for (const rule of policy.rules) {
      const ruleAmount = effective * (rule.weight / 100);
      const eligible = entries.filter(({ unit }) => isEligible(rule, unit));
      if (eligible.length === 0) {
        unallocated += ruleAmount;
        warnings.push(`Expense "${expense.name}" has a rule with no eligible units; ${ruleAmount} left unallocated.`);
        continue;
      }
      if (ruleAmount === 0) {
        continue;
      }

      for (const [{ charge }, amount] of splitRule(rule, ruleAmount, eligible)) {
        charge.byExpense[expense.id] = (charge.byExpense[expense.id] ?? 0) + amount;
        charge.byCategory[expense.category] = (charge.byCategory[expense.category] ?? 0) + amount;
        charge.base += amount;
      }
    }
  }

  // Board-owned units pay nothing: each expense's board share is spread across every other
  // unit by common interest (equal split when none carry any), like any shared association cost.
  const boardEntries = entries.filter(({ charge }) => charge.isBoard);
  const boardCiSum = payingEntries.reduce((sum, { unit }) => sum + unit.commonInterest, 0);
  for (const { charge: boardCharge } of boardEntries) {
    for (const expense of budget.expenses) {
      const amount = boardCharge.byExpense[expense.id];
      if (amount === undefined) {
        continue;
      }
      if (payingEntries.length === 0) {
        unallocated += amount;
        warnings.push(`Expense "${expense.name}" only applies to board units; ${amount} left unallocated.`);
        continue;
      }
      for (const { unit, charge } of payingEntries) {
        const share = amount * (boardCiSum > 0 ? unit.commonInterest / boardCiSum : 1 / payingEntries.length);
        charge.byCategory[expense.category] = (charge.byCategory[expense.category] ?? 0) + share;
        charge.board += share;
        charge.base += share;
      }
    }
    boardCharge.byExpense = {};
    boardCharge.byCategory = {};
    boardCharge.base = 0;
  }

  // Offsets are a zero-sum rebalance: an affected unit's discount/surcharge is moved
  // onto the unaffected units (by common interest), so the building's total is unchanged.
  let rebalancePool = 0;
  for (const charge of charges) {
    if (charge.isBoard) {
      continue;
    }
    const pct = offsetByType.get(charge.type);
    if (pct === undefined) {
      continue;
    }
    charge.offset = charge.base * (pct / 100);
    rebalancePool -= charge.offset;
  }

  const recipients = payingEntries.filter(({ charge }) => !offsetByType.has(charge.type));
  if (recipients.length > 0 && Math.abs(rebalancePool) > 0) {
    const ciSum = recipients.reduce((sum, { unit }) => sum + unit.commonInterest, 0);
    for (const { unit, charge } of recipients) {
      const share = ciSum > 0 ? unit.commonInterest / ciSum : 1 / recipients.length;
      charge.offset += rebalancePool * share;
    }
  } else if (Math.abs(rebalancePool) > 0.01) {
    warnings.push("Offsets could not be rebalanced because every unit type has an offset.");
  }

  // Non-common-charge income reduces the total to collect, spread proportional to each unit's base.
  const basePool = charges.reduce((sum, charge) => sum + charge.base, 0);
  const incomeFactor = basePool > 0 ? sumIncomes(budget.adjustments) / basePool : 0;

  const byCategory: Record<string, number> = {};
  const ownerTotals = new Map<string, number>();
  let totalBase = 0;
  let totalOffset = 0;
  let totalIncome = 0;
  let totalReserve = 0;

  for (const charge of charges) {
    charge.income = -charge.base * incomeFactor;
    const net = charge.base + charge.offset + charge.income;
    charge.reserve = net * reserveFactor;
    charge.total = net + charge.reserve;
    charge.monthly = charge.total / 12;
    totalBase += charge.base;
    totalOffset += charge.offset;
    totalIncome += charge.income;
    totalReserve += charge.reserve;
    for (const [category, amount] of Object.entries(charge.byCategory)) {
      byCategory[category] = (byCategory[category] ?? 0) + amount;
    }
    ownerTotals.set(charge.ownerId, (ownerTotals.get(charge.ownerId) ?? 0) + charge.total);
  }

  const perOwner: OwnerCharge[] = budget.owners.map((owner) => {
    const total = ownerTotals.get(owner.id) ?? 0;
    return {
      ownerId: owner.id,
      name: owner.name,
      isBoard: owner.isBoard,
      total,
      monthly: total / 12,
      currentMonthly: owner.currentMonthly,
    };
  });

  const total = totalBase + totalOffset + totalIncome + totalReserve;
  return {
    perUnit: charges,
    perOwner,
    byCategory,
    totals: { base: totalBase, offset: totalOffset, income: totalIncome, reserve: totalReserve, total, monthly: total / 12 },
    unallocated,
    warnings,
  };
};

export type Reconciliation = {
  // Entered expenses after inflation, less other income, plus reserve.
  expected: number;
  // Every unit's monthly charge times 12.
  collected: number;
  matches: boolean;
};

// Recomputes the year's total from the budget alone and checks it against what the units are billed.
// Offsets and the board share only move money between units, so they do not change the expected total.
export const reconcileCharges = (budget: Budget, result: ChargeResult): Reconciliation => {
  const inflationFactor = 1 + budget.adjustments.inflationPct / 100;
  const expenses = budget.expenses.reduce((sum, expense) => sum + expense.amount, 0) * inflationFactor;
  const expected = (expenses - sumIncomes(budget.adjustments)) * (1 + budget.adjustments.reservePct / 100);
  const collected = result.perUnit.reduce((sum, charge) => sum + charge.monthly * 12, 0);
  return { expected, collected, matches: Math.abs(expected - collected) < 0.01 };
};
