"use client";

import { useEffect, useState } from "react";

const THEME_KEY = "theme";
const THEMES = ["system", "light", "dark"] as const;
type Theme = (typeof THEMES)[number];

// Runs in <head> before paint so a saved light/dark choice doesn't flash the system theme first.
// System also resolves to an explicit data-theme, since Dark Reader detects our dark mode from data-theme="dark".
export const THEME_INIT_SCRIPT = `(()=>{
const system=matchMedia("(prefers-color-scheme: dark)");
const sync=()=>{
let t;
try{t=localStorage.getItem("${THEME_KEY}")}catch{}
document.documentElement.setAttribute("data-theme",t==="light"||t==="dark"?t:system.matches?"dark":"light");
};
sync();
system.addEventListener("change",sync);
})()`;

const applyTheme = (theme: Theme) => {
  if (theme === "system") {
    const isDark = window.matchMedia("(prefers-color-scheme: dark)").matches;
    document.documentElement.setAttribute("data-theme", isDark ? "dark" : "light");
    window.localStorage.removeItem(THEME_KEY);
  } else {
    document.documentElement.setAttribute("data-theme", theme);
    window.localStorage.setItem(THEME_KEY, theme);
  }
};

export const ThemeToggle = () => {
  const [theme, setTheme] = useState<Theme>("system");

  useEffect(() => {
    try {
      const saved = window.localStorage.getItem(THEME_KEY);
      if (saved === "light" || saved === "dark") {
        setTheme(saved);
      }
    } catch {
      // Storage can be blocked; stay on system.
    }
  }, []);

  return (
    <fieldset className="flex overflow-hidden rounded-full border border-line-strong font-semibold">
      <legend className="sr-only">Theme</legend>
      {THEMES.map((value) => (
        <button
          key={value}
          type="button"
          aria-pressed={theme === value}
          className={`px-2.5 py-1 capitalize ${theme === value ? "bg-primary text-on-primary" : "text-ink-muted"}`}
          onClick={() => {
            applyTheme(value);
            setTheme(value);
          }}
        >
          {value}
        </button>
      ))}
    </fieldset>
  );
};
