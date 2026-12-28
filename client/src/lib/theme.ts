/**
 * Which theme this device is using.
 *
 * VERIFY: theme-store-v1
 *
 * A theme is a per-device preference, so it lives in localStorage and never
 * goes near the Sheet. Two people scoring the same round are entitled to
 * different themes, and syncing one person's choice onto the other's phone
 * would be a bug rather than a feature.
 *
 * It is applied as data-theme on <html>, which means CSS does the switching:
 * no component subscribes to the theme, nothing re-renders, and a round in
 * progress is untouched by changing it.
 */

export type ThemeId = "default" | "dusk" | "pencil" | "bougainvillea";

export interface ThemeDef {
  id: ThemeId;
  name: string;
  blurb: string;
  /** Three swatches for the picker, light-to-dark, as plain hex. */
  swatches: [string, string, string];
  /** Browser chrome colour — the phone's status bar follows this. */
  themeColor: string;
}

export const THEMES: ThemeDef[] = [
  {
    id: "default",
    name: "Fairway",
    blurb: "The original — forest green on warm cream.",
    swatches: ["#f5f2ea", "#1d5c3a", "#2e2e2b"],
    themeColor: "#1d5c3a",
  },
  {
    id: "dusk",
    name: "Dusk",
    blurb: "Night blue and low sun. Easiest on the eyes.",
    swatches: ["#1d2030", "#e9a23b", "#14161f"],
    themeColor: "#14161f",
  },
  {
    id: "pencil",
    name: "Pencil",
    blurb: "Paper, graphite and one pencil red.",
    swatches: ["#fbfaf7", "#b33a3a", "#2e2e2b"],
    themeColor: "#fbfaf7",
  },
  {
    id: "bougainvillea",
    name: "Bougainvillea",
    blurb: "Narra, palm and bougainvillea.",
    swatches: ["#fffdfb", "#c2185b", "#5c3a2e"],
    themeColor: "#5c3a2e",
  },
];

const KEY = "golf-dash-theme";

function isTheme(v: unknown): v is ThemeId {
  return THEMES.some(t => t.id === v);
}

export function getTheme(): ThemeId {
  try {
    const v = localStorage.getItem(KEY);
    return isTheme(v) ? v : "default";
  } catch {
    // Private windows and blocked site data throw rather than returning null
    return "default";
  }
}

/**
 * Paint the theme and remember it.
 *
 * "default" removes the attribute entirely rather than setting
 * data-theme="default", so the untouched rules in index.css apply and the
 * original look is what you get when nothing is selected — including for
 * anyone who has never opened this setting.
 */
export function setTheme(id: ThemeId): void {
  const root = document.documentElement;
  if (id === "default") root.removeAttribute("data-theme");
  else root.setAttribute("data-theme", id);

  // The phone's status bar reads this, so a dark theme with a green bar above
  // it looks like two different apps stacked.
  const def = THEMES.find(t => t.id === id) ?? THEMES[0];
  let meta = document.querySelector('meta[name="theme-color"]');
  if (!meta) {
    meta = document.createElement("meta");
    meta.setAttribute("name", "theme-color");
    document.head.appendChild(meta);
  }
  meta.setAttribute("content", def.themeColor);

  try { localStorage.setItem(KEY, id); } catch { /* nothing to do */ }
}

/**
 * Called once before React mounts.
 *
 * Applying the theme from inside a component would paint the default first
 * and repaint a frame later, which on a dark theme is a white flash every
 * time the app opens.
 */
export function initTheme(): void {
  setTheme(getTheme());
}
