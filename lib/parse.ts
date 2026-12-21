import { makeId, normalizeTags, sumCurrentByUnit } from "./budget";
import type { Owner, Unit, UnitClassification, UnitType } from "./types";

export type SkippedLine = { line: string; reason: string };

export type ParsedOwners = { owners: Owner[]; skipped: SkippedLine[] };
export type ParsedUnits = { units: Unit[]; skipped: SkippedLine[] };
export type ParsedUnitTypes = { unitTypes: UnitType[]; skipped: SkippedLine[] };

// Each line is "name, classification" (comma or tab separated). Classification is optional and
// defaults to primary; it accepts "primary"/"p" or "ancillary"/"a" (case-insensitive).
export const parseUnitTypeLines = (text: string): ParsedUnitTypes => {
  const unitTypes: UnitType[] = [];
  const skipped: SkippedLine[] = [];
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line) {
      continue;
    }
    const [name = "", classRaw = ""] = line.split(/\s*,\s*|\t+/).map((part) => part.trim());
    if (!name) {
      skipped.push({ line, reason: "expected: name, classification" });
      continue;
    }
    const normalized = classRaw.toLowerCase();
    let classification: UnitClassification;
    if (normalized === "" || normalized === "primary" || normalized === "p") {
      classification = "primary";
    } else if (normalized === "ancillary" || normalized === "a") {
      classification = "ancillary";
    } else {
      skipped.push({ line, reason: `unknown classification "${classRaw}"` });
      continue;
    }
    unitTypes.push({ name, classification });
  }
  return { unitTypes, skipped };
};

const parseAmount = (raw: string): number => Number(raw.replace(/[$,]/g, "").trim());

// Each line is "name, current monthly" or "name, label=amount, label=amount, ..." (comma or tab
// separated). The flat amount is optional, may have a $ prefix, and becomes 0 when unparseable. The
// per-unit form splits the current amount across the owner's units by label; when `unitLabels` is
// non-empty, each label must be one of them. The board flag is not supported in batch input.
export const parseOwnerLines = (text: string, unitLabels: string[] = []): ParsedOwners => {
  const owners: Owner[] = [];
  const skipped: SkippedLine[] = [];
  const knownLabels = new Set(unitLabels);
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    const [name = "", ...rest] = line.split(/\s*,\s*|\t+/).map((part) => part.trim());
    if (!name) {
      continue;
    }
    const pairs = rest.filter((part) => part.includes("="));
    if (pairs.length === 0) {
      const amount = parseAmount(rest[0] ?? "");
      owners.push({ id: makeId("owner"), name, isBoard: false, currentMonthly: Number.isFinite(amount) ? amount : 0 });
      continue;
    }
    if (pairs.length !== rest.length) {
      skipped.push({ line, reason: "expected either one amount or only label=amount pairs" });
      continue;
    }
    const currentByUnit: Record<string, number> = {};
    let reason = "";
    for (const pair of pairs) {
      const [label = "", amountRaw = ""] = pair.split("=").map((part) => part.trim());
      const amount = parseAmount(amountRaw);
      if (!label || amountRaw === "" || !Number.isFinite(amount)) {
        reason = `invalid unit amount "${pair}"`;
      } else if (label in currentByUnit) {
        reason = `unit "${label}" listed twice`;
      } else if (knownLabels.size > 0 && !knownLabels.has(label)) {
        reason = `unknown unit "${label}"`;
      }
      if (reason) {
        break;
      }
      currentByUnit[label] = amount;
    }
    if (reason) {
      skipped.push({ line, reason });
      continue;
    }
    owners.push({ id: makeId("owner"), name, isBoard: false, currentMonthly: sumCurrentByUnit(currentByUnit), currentByUnit });
  }
  return { owners, skipped };
};

// Each line is "label, type, common interest, owner, tags..." (comma or tab separated).
// Owner is matched by name (case-insensitive) against existing owners. Any columns after owner are tags.
export const parseUnitLines = (text: string, unitTypes: string[], owners: Owner[]): ParsedUnits => {
  const units: Unit[] = [];
  const skipped: SkippedLine[] = [];
  const typeByName = new Map(unitTypes.map((type) => [type.toLowerCase(), type]));
  const ownerByName = new Map(owners.map((owner) => [owner.name.trim().toLowerCase(), owner.id]));

  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line) {
      continue;
    }
    const [label = "", typeRaw = "", ciRaw = "", ownerName = "", ...tags] = line.split(/\s*,\s*|\t+/).map((part) => part.trim());
    if (!label || !typeRaw || !ciRaw || !ownerName) {
      skipped.push({ line, reason: "expected: label, type, common interest, owner" });
      continue;
    }
    const type = typeByName.get(typeRaw.toLowerCase());
    if (!type) {
      skipped.push({ line, reason: `unknown type "${typeRaw}"` });
      continue;
    }
    const commonInterest = Number(ciRaw.replace(/%/g, "").trim());
    if (!Number.isFinite(commonInterest) || ciRaw.replace(/%/g, "").trim() === "") {
      skipped.push({ line, reason: `invalid common interest "${ciRaw}"` });
      continue;
    }
    const ownerId = ownerByName.get(ownerName.toLowerCase());
    if (!ownerId) {
      skipped.push({ line, reason: `unknown owner "${ownerName}"` });
      continue;
    }
    units.push({ id: makeId("unit"), label, type, commonInterest, ownerId, tags: normalizeTags(tags) });
  }

  return { units, skipped };
};
