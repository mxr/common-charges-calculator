"use client";

import { useState } from "react";
import { BUTTON_CLASS, INPUT_CLASS } from "@/app/_components/styles";
import { createDraftAction } from "../actions";

const defaultName = (from: string) => (from === "" ? "" : `From version ${from}`);

// The name follows the chosen version until the user types their own.
export const NewDraftForm = ({ budgetId, versions, latest }: { budgetId: string; versions: number[]; latest: number }) => {
  const initialFrom = latest === 0 ? "" : String(latest);
  const [from, setFrom] = useState(initialFrom);
  const [name, setName] = useState(defaultName(initialFrom));
  const [edited, setEdited] = useState(false);
  return (
    <form action={createDraftAction.bind(null, budgetId)} className="flex flex-wrap items-end gap-3">
      <label className="flex flex-1 flex-col gap-1 text-sm">
        New draft
        <input
          name="name"
          required
          maxLength={200}
          placeholder="New roof"
          value={name}
          onChange={(event) => {
            setName(event.target.value);
            setEdited(true);
          }}
          className={INPUT_CLASS}
        />
      </label>
      <label className="flex flex-col gap-1 text-sm">
        Start from
        <select
          name="from"
          value={from}
          onChange={(event) => {
            setFrom(event.target.value);
            if (!edited) setName(defaultName(event.target.value));
          }}
          className={INPUT_CLASS}
        >
          {versions.map((number) => (
            <option key={number} value={number}>
              Version {number}
              {number === latest ? " (latest)" : ""}
            </option>
          ))}
          <option value="">An empty budget</option>
        </select>
      </label>
      <button type="submit" className={BUTTON_CLASS}>
        Create
      </button>
    </form>
  );
};
