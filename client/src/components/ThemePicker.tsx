/**
 * Theme picker.
 *
 * VERIFY: theme-picker-v1
 *
 * Collapsed by default, like the other dashboard sections. Each option shows
 * its own three colours rather than a name alone, because "Bougainvillea"
 * tells you nothing about what the app will look like and a swatch tells you
 * most of it.
 *
 * Selection is held locally rather than read from the store on every render:
 * the store writes to <html>, which React does not watch, so a component that
 * trusted getTheme() would show a stale tick until something else re-rendered
 * it.
 */

import { useState } from "react";
import { ChevronRight, Check } from "lucide-react";
import { THEMES, getTheme, setTheme, type ThemeId } from "@/lib/theme";

export default function ThemePicker() {
  const [open, setOpen] = useState(false);
  const [current, setCurrent] = useState<ThemeId>(() => getTheme());

  function choose(id: ThemeId) {
    setTheme(id);
    setCurrent(id);
  }

  const activeName = THEMES.find(t => t.id === current)?.name ?? "Fairway";

  return (
    <div>
      <button
        onClick={() => setOpen(o => !o)}
        className="flex items-center gap-1.5 mb-2 text-xs font-semibold uppercase
                   tracking-wider text-muted-foreground hover:text-foreground transition-colors"
      >
        <ChevronRight size={12} className={`transition-transform ${open ? "rotate-90" : ""}`} />
        Appearance
        <span className="text-[10px] font-normal normal-case text-muted-foreground/70">
          {activeName}
        </span>
      </button>

      {open && (
        <div className="rounded-xl border border-border bg-card divide-y divide-border/60 overflow-hidden">
          {THEMES.map(t => {
            const picked = t.id === current;
            return (
              <button
                key={t.id}
                onClick={() => choose(t.id)}
                aria-pressed={picked}
                className="w-full flex items-center gap-3 px-3 py-3 text-left
                           hover:bg-muted/40 transition-colors"
              >
                <span className="flex shrink-0 rounded-md overflow-hidden" aria-hidden="true">
                  {t.swatches.map((c, i) => (
                    <span key={i} style={{ background: c }} className="block h-7 w-4" />
                  ))}
                </span>
                <span className="min-w-0 flex-1">
                  <span className="block text-sm font-medium">{t.name}</span>
                  <span className="block text-[11px] text-muted-foreground leading-snug">
                    {t.blurb}
                  </span>
                </span>
                {picked && <Check size={15} className="text-accent shrink-0" />}
              </button>
            );
          })}
        </div>
      )}
    </div>
  );
}
