/**
 * client/src/lib/queryClient.ts
 *
 * Drop-in replacement. Same exports as before (apiRequest, getQueryFn,
 * queryClient), so every existing page keeps working untouched.
 *
 * Underneath, /api/* no longer hits an Express server. Requests are answered
 * from IndexedDB and synced to a Google Sheet via Apps Script in the
 * background. Score entry is a local write and works with no signal.
 *
 * Requires two env vars in client/.env.local:
 *   VITE_APPS_SCRIPT_URL=https://script.google.com/macros/s/.../exec
 *   VITE_APPS_SCRIPT_SECRET=<the secret from Script Properties>
 */

import { QueryClient, QueryFunction } from "@tanstack/react-query";

// ── Backend configuration ──────────────────────────────────────────────────
// Deliberately NOT baked into the build. A GitHub Pages site is public, so a
// secret compiled into the bundle is readable by anyone who finds the URL.
// Instead each device is configured once and the values live in localStorage.
// The env vars remain as a convenience for local development.

const CFG_KEY = "golf-dash-backend";

/**
 * The endpoint is baked into the build; the secret is not.
 *
 * The URL on its own grants nothing: ?round=<id> needs an unguessable id, and
 * every write path still checks the secret. Baking it is what lets someone
 * open a shared scorecard without being handed credentials first.
 */
const BUILD_URL = (import.meta.env.VITE_APPS_SCRIPT_URL as string) || "";

function readConfig(): { url: string; secret: string } {
  let stored: { url?: string; secret?: string } = {};
  try {
    const raw = localStorage.getItem(CFG_KEY);
    if (raw) stored = JSON.parse(raw) || {};
  } catch { /* unreadable storage — fall back to the build value */ }

  return {
    url: stored.url || BUILD_URL,
    secret: stored.secret || (import.meta.env.VITE_APPS_SCRIPT_SECRET as string) || "",
  };
}

/** The endpoint is known even when this device has no credentials. */
export function publicEndpoint(): string {
  return readConfig().url;
}

/**
 * Record the endpoint for this device without touching the secret.
 * A recovery path for when the build-time URL is missing.
 */
export function setEndpoint(url: string): void {
  const c = readConfig();
  try {
    localStorage.setItem(CFG_KEY, JSON.stringify({ url: url.trim(), secret: c.secret || "" }));
  } catch { /* storage blocked */ }
}

// ── Sign-in state ──────────────────────────────────────────────────────────

const SESSION_KEY = "golf-dash-session";

export interface Session {
  token: string;
  email: string;
  name: string;
  /** From the Google profile — used to pre-fill the owner's name on a new round */
  firstName?: string;
  role?: "admin" | "member";
  playerId?: string;
  /**
   * When this token stops working, as epoch ms.
   *
   * VERIFY: session-expiry-tracked
   *
   * The server has always minted tokens with a 30-day life and returned
   * expiresInDays at sign-in — the client simply threw that away. So after
   * thirty days the app went on presenting a dead token on every request,
   * forever. Reads still came from IndexedDB and looked perfectly healthy;
   * only writes failed, into a console warning nobody reads and a sync badge
   * that never cleared. Knowing the expiry lets a stale session be treated as
   * no session at all, which prompts a fresh sign-in instead.
   */
  expiresAt?: number;
}

const authWatchers = new Set<(s: Session | null) => void>();

export function getSession(): Session | null {
  try {
    const raw = localStorage.getItem(SESSION_KEY);
    if (!raw) return null;
    const s = JSON.parse(raw);
    if (!s?.token) return null;
    // An expired token is worse than no token: it looks signed in and fails
    // every write. Sessions saved before this field existed have no
    // expiresAt and are left alone — the server will reject them and the
    // unauthorized handler below clears them on the first call.
    if (typeof s.expiresAt === "number" && s.expiresAt < Date.now()) return null;
    return s;
  } catch { return null; }
}

function setSession(s: Session | null) {
  try {
    if (s) localStorage.setItem(SESSION_KEY, JSON.stringify(s));
    else localStorage.removeItem(SESSION_KEY);
  } catch { /* storage blocked — session lasts this tab only */ }
  authWatchers.forEach(fn => fn(s));
}

export function onAuthChange(fn: (s: Session | null) => void) {
  authWatchers.add(fn);
  fn(getSession());
  return () => { authWatchers.delete(fn); };
}

/**
 * Exchange a Google ID token for a session this backend minted.
 * Apps Script checks the token really is Google's and really is the owner.
 */
/**
 * Apps Script answers with HTML — a login page or an error page — whenever the
 * deployment is stale, the URL is a /dev link, or access is not set to Anyone.
 * Parsing that as JSON produces an unreadable error, so name the real cause.
 */
async function parseJson(r: Response, what: string): Promise<any> {
  const text = await r.text();
  try {
    return JSON.parse(text);
  } catch {
    const looksLikeHtml = /^\s*<!DOCTYPE|^\s*<html/i.test(text);
    if (looksLikeHtml) {
      throw new Error(
        `${what} failed: the backend returned a web page, not data. ` +
        `Usually the Apps Script deployment needs redeploying as a New version, ` +
        `the URL is a /dev link instead of /exec, or access is not set to "Anyone".`
      );
    }
    throw new Error(`${what} failed: unexpected response from the backend`);
  }
}

export async function signInWithGoogle(idToken: string): Promise<Session> {
  const url = publicEndpoint();
  if (!url) throw new Error("No backend configured");

  const r = await fetch(url, {
    method: "POST",
    body: JSON.stringify({ action: "authenticate", payload: { idToken } }),
    redirect: "follow",
  });

  const b = await parseJson(r, "Sign-in");
  if (!b.ok) throw new Error(b.error || "Sign-in failed");

  const s: Session = {
    token: b.data.session,
    email: b.data.email,
    name: b.data.name || "",
    firstName: b.data.firstName || String(b.data.name || "").split(" ")[0] || "",
    role: b.data.role === "admin" ? "admin" : "member",
    playerId: b.data.playerId || "",
    expiresAt: Date.now() +
      (Number(b.data.expiresInDays) || 30) * 24 * 60 * 60 * 1000,
  };
  // A different account must not inherit the last one's cached rounds
  if (readLastAccount() && readLastAccount() !== s.email) await wipeLocalData();
  writeLastAccount(s.email);
  setSession(s);
  queryClient.invalidateQueries();
  return s;
}

export async function signOut(): Promise<void> {
  const s = getSession();
  setSession(null);
  await wipeLocalData();
  if (s) {
    try {
      await fetch(publicEndpoint(), {
        method: "POST",
        body: JSON.stringify({ action: "signOut", session: s.token }),
        redirect: "follow",
      });
    } catch { /* local sign-out already done */ }
  }
  queryClient.invalidateQueries();
}

/** True when this device is signed in at all — a Google session or the legacy secret. */
export function canEdit(): boolean {
  return !!(getSession() || readConfig().secret);
}

/**
 * Re-read who we are from the backend and update the stored session.
 *
 * A session token carries whatever fields existed when it was minted, and it
 * lasts 30 days. A token issued before roles existed has no role on it, so the
 * owner silently renders as a member until the token expires — which is how
 * Justin ended up looking at the member dashboard on his own account.
 *
 * Asking the backend on load fixes that without a sign-out, and means a role
 * change takes effect on the next app open rather than in a month.
 */
export async function refreshIdentity(): Promise<Session | null> {
  const cur = getSession();
  if (!cur) return null;
  try {
    const me = await call<{ email: string; name: string; firstName: string;
                            role: string; playerId: string }>("whoami", {});
    const next: Session = {
      ...cur,
      name: me.name || cur.name,
      firstName: me.firstName || cur.firstName,
      role: me.role === "admin" ? "admin" : "member",
      playerId: me.playerId || cur.playerId,
    };
    // Only write when something actually changed, so this does not wake every
    // auth watcher on each load
    if (next.role !== cur.role || next.firstName !== cur.firstName ||
        next.playerId !== cur.playerId || next.name !== cur.name) {
      setSession(next);
    }
    return next;
  } catch {
    return cur;   // offline, or an older backend without whoami
  }
}

export function isAdmin(): boolean {
  return getSession()?.role === "admin";
}

/**
 * True when this device may write to THIS round.
 *
 * Being signed in is not enough any more. A round belongs to whoever started
 * it, and the backend rejects a write from anyone else — so the UI has to ask
 * the same question, or it offers edit controls that are going to fail.
 * Admins may edit anything. A round with no owner predates accounts and
 * belongs to the sheet's owner.
 */
export function canEditRound(round: { ownerEmail?: string | null } | null | undefined): boolean {
  if (!canEdit()) return false;
  if (isAdmin()) return true;
  const me = getSession()?.email?.toLowerCase();
  if (!me) return !!readConfig().secret;   // legacy secret device
  const owner = String(round?.ownerEmail || "").toLowerCase();
  return !owner || owner === me;
}

/**
 * Read one round with no credentials, via the public GET endpoint.
 * This is what a shared link uses.
 */
async function publicRound(roundId: string): Promise<any | null> {
  const url = publicEndpoint();
  if (!url) return null;
  try {
    const r = await fetch(`${url}?round=${encodeURIComponent(roundId)}`, {
      method: "GET",
      redirect: "follow",
    });
    if (!r.ok) return null;
    const b = await r.json();
    return b.ok ? b.data : null;
  } catch {
    return null;
  }
}

/** Store this device's backend details. Call from the console or a settings UI. */
export function configureBackend(url: string, secret: string): void {
  localStorage.setItem(CFG_KEY, JSON.stringify({ url: url.trim(), secret: secret.trim() }));
  location.reload();
}

export function isConfigured(): boolean {
  const c = readConfig();
  return !!(c.url && (c.secret || getSession()));
}

/** Shared links render without credentials, so never prompt on those routes. */
function onPublicRoute(): boolean {
  if (typeof location === "undefined") return false;
  return /#\/shared\//.test(location.href);
}

export function clearBackendConfig(): void {
  localStorage.removeItem(CFG_KEY);
  location.reload();
}

if (typeof window !== "undefined") {
  // Reachable from DevTools on any device: configureBackend("<url>", "<secret>")
  (window as any).configureBackend = configureBackend;
  (window as any).clearBackendConfig = clearBackendConfig;
}

let promptShown = false;

/**
 * Credentials for a write. Never prompts on a shared link — a viewer has no
 * secret and is not supposed to need one.
 */
function ensureConfig(): { url: string; secret: string } {
  const c = readConfig();
  if (c.url && (c.secret || getSession())) return c;
  if (onPublicRoute()) throw new Error("Viewing a shared scorecard — sign in to edit");

  if (!promptShown && typeof window !== "undefined") {
    promptShown = true;
    // The URL is baked in, so in the normal case only the secret is missing
    const secret = window.prompt("Golf Dash — paste your shared secret to enable editing:");
    if (secret) configureBackend(c.url || BUILD_URL, secret);
  }
  throw new Error("Not signed in on this device");
}

// ── Types (camelCase — what the pages already expect) ───────────────────────

export interface Tee {
  tee: string; courseRating: number; slopeRating: number; par: number;
  yardage: number | null;
}
export interface Course {
  id: string; name: string; holes: number; courseRating: number;
  slopeRating: number; par: number; pars: string; holeHandicaps: string;
  /** ISO 3166-1 alpha-2, or "" when it has not been set */
  country: string;
  tees: Tee[];
}
export interface RosterPlayer {
  playerId: string; firstName: string; lastName: string; fullName: string;
  ngapNumber: string; handicapIndex: number | null; defaultTee: string;
  hiUpdated: string; lastPlayed: string;
}
export interface Round {
  id: string; courseId: string | null; courseName: string; ownerEmail?: string | null;
  eventId?: string | null;
  courseRating: number | null; slopeRating: number | null; date: string;
  holes: number; par: number | null; gameType: string; gameOptions: string;
  status: string; pars?: string; holeHandicaps?: string;
}
export interface RoundPlayer {
  id: string; roundId: string; name: string;
  handicapIndex: number | null; courseHandicap: number; position: number;
  playerId?: string; tee?: string; inGame?: number | null;
  courseRating?: number | null; slopeRating?: number | null; par?: number | null;
}
export interface HoleScore {
  id: string; roundId: string; playerId: string;
  hole: number; strokes: number | null; putts: number | null;
  penalties?: number | null; fairway?: string | null; mishit?: number | null;
  teeMiss?: string | null;
}
interface Bundle { round: Round; players: RoundPlayer[]; scores: HoleScore[]; }
interface Stored extends Bundle { dirty: boolean; touched: string; }

// ── IndexedDB ──────────────────────────────────────────────────────────────

const DB = "golf-dash", ROUNDS = "rounds", META = "meta";
const ACCOUNT_KEY = "golf-dash-account";

/**
 * The last account to use this device.
 *
 * Rounds live in one IndexedDB store with no owner on them, so if a second
 * person signs in on the same phone they would see whatever the first person
 * had cached. Rather than partition the store, the cache is wiped whenever the
 * signed-in address changes — the server is the source of truth and it
 * re-hydrates on the next load.
 */
function readLastAccount(): string {
  try { return localStorage.getItem(ACCOUNT_KEY) || ""; } catch { return ""; }
}
function writeLastAccount(email: string): void {
  try { localStorage.setItem(ACCOUNT_KEY, email); } catch { /* storage blocked */ }
}

export async function wipeLocalData(): Promise<void> {
  try {
    await op<void>(ROUNDS, "readwrite", s => s.clear());
    await op<void>(META, "readwrite", s => s.clear());
  } catch { /* nothing cached, or storage blocked */ }
  queryClient.clear();
}
let dbp: Promise<IDBDatabase> | null = null;

function db(): Promise<IDBDatabase> {
  if (!dbp) dbp = new Promise((res, rej) => {
    const r = indexedDB.open(DB, 1);
    r.onupgradeneeded = () => {
      const d = r.result;
      if (!d.objectStoreNames.contains(ROUNDS)) d.createObjectStore(ROUNDS, { keyPath: "round.id" });
      if (!d.objectStoreNames.contains(META)) d.createObjectStore(META);
    };
    r.onsuccess = () => res(r.result);
    r.onerror = () => rej(r.error);
  });
  return dbp;
}

function op<T>(store: string, mode: IDBTransactionMode, fn: (s: IDBObjectStore) => IDBRequest): Promise<T> {
  return db().then(d => new Promise<T>((res, rej) => {
    const rq = fn(d.transaction(store, mode).objectStore(store));
    rq.onsuccess = () => res(rq.result as T);
    rq.onerror = () => rej(rq.error);
  }));
}

const allRounds = () => op<Stored[]>(ROUNDS, "readonly", s => s.getAll());
const getStored = (id: string) => op<Stored | undefined>(ROUNDS, "readonly", s => s.get(id));
const putStored = (v: Stored) => op<void>(ROUNDS, "readwrite", s => s.put(v));
const delStored = (id: string) => op<void>(ROUNDS, "readwrite", s => s.delete(id));
const metaGet = <T>(k: string) => op<T | undefined>(META, "readonly", s => s.get(k));
const metaPut = (k: string, v: unknown) => op<void>(META, "readwrite", s => s.put(v, k));

// ── Transport ──────────────────────────────────────────────────────────────
// No Content-Type header, deliberately: that keeps this a CORS "simple
// request" and avoids a preflight, which Apps Script cannot answer.

const CALL_TIMEOUT_MS = 12_000;

// ── Background activity ────────────────────────────────────────────────────
// Every Apps Script call registers here, so the UI can show that something is
// happening without blocking on it.

let activeCalls = 0;
let activeLabel = "";
const activityWatchers = new Set<(n: number, label: string) => void>();

export function onActivityChange(fn: (busy: number, label: string) => void) {
  activityWatchers.add(fn);
  fn(activeCalls, activeLabel);
  return () => { activityWatchers.delete(fn); };
}

const ACTION_LABELS: Record<string, string> = {
  bootstrap: "Loading your courses",
  getRound: "Fetching round",
  saveRound: "Saving round",
  trends: "Updating charts",
  ngapIndex: "Fetching WHS Index from NGAP",
  ngapScores: "Syncing NGAP history",
  savePlayer: "Saving player",
  saveCourse: "Saving course",
  ghost: "Loading past rounds",
};

function activityStart(action: string) {
  activeCalls++;
  activeLabel = ACTION_LABELS[action] ?? "Syncing";
  activityWatchers.forEach(fn => fn(activeCalls, activeLabel));
}

function activityEnd() {
  activeCalls = Math.max(0, activeCalls - 1);
  if (activeCalls === 0) activeLabel = "";
  activityWatchers.forEach(fn => fn(activeCalls, activeLabel));
}

export async function adminUsage(): Promise<any> { return call("usage", {}); }

/**
 * Active rounds at the same course today that this player could join.
 *
 * Still returns [] on failure — a backend that is down or a deployment that
 * predates this action must not stop you starting a round. But it logs first.
 * Swallowing the error silently meant "no flight to join" and "the call threw"
 * looked identical on screen, which is what made an empty list impossible to
 * diagnose from the app: a stale Apps Script deployment answers this action
 * with "Unknown action: joinableRounds" and that message was being discarded.
 */
export async function joinableRounds(courseName: string, date: string): Promise<any[]> {
  try {
    return await call<any[]>("joinableRounds", { courseName, date });
  } catch (err) {
    console.warn("[golf-dash] joinableRounds failed:", err);
    return [];
  }
}

/**
 * Write team assignment and names onto one flight.
 *
 * Goes straight to Apps Script rather than through the local round store: the
 * other flight's round is not in this device's IndexedDB and has no reason to
 * be, so there is nothing local to patch.
 */
export async function setTeams(
  roundId: string,
  teamAssignment: number[],
  teamNames?: Record<string, string>,
): Promise<any> {
  return call("setTeams", { roundId, teamAssignment, teamNames });
}

/**
 * Change the name other players see, and keep the local session in step.
 *
 * The session carries name and firstName for pre-filling a new round, so a
 * rename that only reached the sheet would leave this device still putting
 * the old one on scorecards until the next sign-in.
 */
export async function updateMyName(name: string): Promise<{ name: string; firstName: string }> {
  const res = await call<{ name: string; firstName: string }>("updateMyName", { name });
  const cur = getSession();
  if (cur) setSession({ ...cur, name: res.name, firstName: res.firstName });
  return res;
}

/** Every flight in one event, with scores, for the combined leaderboard. */
export async function eventRounds(eventId: string): Promise<any> {
  return call("eventRounds", { eventId });
}

/**
 * Send a fact sheet to Apps Script and get prose back.
 *
 * Deliberately not caught: this one costs money and takes ten seconds, so a
 * failure has to surface as a message the user can act on — no key set, rate
 * limited, model retired — rather than quietly producing nothing. Generous
 * timeout because an LLM round trip is far slower than a sheet write.
 */
export async function generateSummary(facts: string, system: string): Promise<{
  text: string; provider: string; model: string; generatedAt: string;
}> {
  return call("generateSummary", { facts, system }, 120_000);
}

async function call<T>(action: string, payload: unknown = {}, timeoutMs = CALL_TIMEOUT_MS): Promise<T> {
  const cfg = ensureConfig();
  // Without this a stalled request leaves the UI on skeletons forever
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  activityStart(action);
  let r: Response;
  try {
    r = await fetch(cfg.url, {
      method: "POST",
      body: JSON.stringify({
        session: getSession()?.token,
        secret: cfg.secret,
        action, payload,
      }),
      redirect: "follow",
      signal: ctrl.signal,
    });
  } finally {
    clearTimeout(timer);
    activityEnd();
  }
  if (!r.ok) throw new Error(`${action}: HTTP ${r.status}`);
  const b = await parseJson(r, action);
  if (!b.ok) {
    /**
     * "unauthorized" means the server would not accept this token — almost
     * always because it has passed its thirty days.
     *
     * Previously this surfaced as an ordinary failure, so the app kept the
     * dead token and retried with it indefinitely. Clearing it here turns a
     * permanent silent failure into a visible signed-out state, which the
     * sign-in prompt can actually resolve. Shared links are left alone: they
     * are meant to work without credentials.
     */
    if (String(b.error) === "unauthorized" && getSession() && !onPublicRoute()) {
      setSession(null);
      throw new Error(`${action}: your sign-in expired — sign in again`);
    }
    throw new Error(`${action}: ${b.error}`);
  }
  return b.data as T;
}

/**
 * WHS Course Handicap = HI x (Slope / 113) + (Course Rating - Par).
 * The (CR - Par) term is what makes mixed tees work: a player off an easier tee
 * gets fewer strokes automatically, with no separate adjustment.
 */
export function courseHandicapFor(
  hi: number | null, slope: number | null,
  courseRating: number | null, par: number | null,
): number {
  if (hi == null || slope == null || courseRating == null || par == null) return 0;
  return Math.round(hi * (slope / 113) + (courseRating - par));
}

export const newId = () =>
  crypto.randomUUID?.() ?? `${Date.now()}-${Math.random().toString(36).slice(2)}`;

// ── Sync queue ─────────────────────────────────────────────────────────────

let syncing = false;
/** Why the last flush could not finish, for the UI to show. */
export let lastSyncError: string | null = null;
export const getLastSyncError = () => lastSyncError;
const watchers = new Set<(n: number) => void>();

export function onSyncChange(fn: (n: number) => void) {
  watchers.add(fn);
  void pending().then(fn);
  return () => { watchers.delete(fn); };
}

const pending = async () => (await allRounds()).filter(r => r.dirty).length;
const announce = async () => { const n = await pending(); watchers.forEach(f => f(n)); };

export async function flush(): Promise<void> {
  if (syncing || !navigator.onLine || !isConfigured()) return;
  syncing = true;
  lastSyncError = null;
  try {
    for (const local of (await allRounds()).filter(r => r.dirty)) {
      try {
        await call("saveRound", {
          round: toSheetRound(local.round),
          players: local.players.map(p => toSheetPlayer(p, local.scores)),
          complete: local.round.status === "complete",
        });
        const now = await getStored(local.round.id);
        // Only clear the flag if nothing changed while the request was in flight
        if (now && now.touched === local.touched) await putStored({ ...now, dirty: false });
      } catch (e) {
        console.warn("[sync] deferred", local.round.id, e);
        /**
         * Skip this round, try the rest.
         *
         * This used to `break`, which made the queue head-of-line blocked: a
         * single round the server would never accept stopped every round
         * behind it from syncing, with nothing on screen but a counter that
         * would not go down. One stuck item should cost you that item, not
         * the whole queue.
         *
         * An expired sign-in is the exception — every remaining round would
         * fail the same way, so stop and let the signed-out state show.
         */
        if (/sign-in expired|unauthorized/i.test(String((e as Error)?.message))) break;
        lastSyncError = String((e as Error)?.message || e);
        continue;
      }
    }
  } finally { syncing = false; await announce(); }
}

if (typeof window !== "undefined") {
  window.addEventListener("online", () => { void flush(); });
  setInterval(() => { void flush(); }, 60_000);
}

// ── Shape conversion ───────────────────────────────────────────────────────

/**
 * Normalise whatever the sheet gives us for a date into plain YYYY-MM-DD.
 *
 * A Date typed into Google Sheets comes back from Apps Script as a full ISO
 * timestamp — "2026-07-31T07:00:00.000Z" — not the "2026-07-31" the app
 * assumes everywhere it slices, sorts or groups by date. That leaked straight
 * onto the chart axis as "07/31T07:00:00.000Z".
 *
 * Deliberately takes the date part of the string rather than parsing to a Date
 * and re-formatting: the timestamp carries a UTC midnight-plus-offset that, in
 * Manila or Tokyo, would shift a round onto the wrong calendar day.
 */
/**
 * Today, on the calendar the player is standing on.
 *
 * new Date().toISOString().slice(0, 10) gives the UTC day, which is the
 * previous day for any tee time before 08:00 in Manila or 09:00 in Japan — so
 * a dawn round was being filed under yesterday. It also made joining a flight
 * unreliable, because the UTC date rolls over mid-morning local time: two
 * flights set up either side of 08:00 Manila would be stamped with different
 * dates and would not find each other.
 */
export function todayISO(): string {
  const d = new Date();
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

function toISODate(raw: unknown): string {
  const v = String(raw ?? "").trim();
  if (!v) return "";
  const m = v.match(/^(\d{4})-(\d{2})-(\d{2})/);
  if (m) return `${m[1]}-${m[2]}-${m[3]}`;
  // A locale string such as "7/31/2026" — fall back to parsing
  const d = new Date(v);
  if (isNaN(d.getTime())) return v;
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

function toSheetRound(r: Round) {
  return {
    id: r.id, date: r.date, course_name: r.courseName,
    holes: r.holes, game_type: r.gameType,
    game_options: r.gameOptions, pars: r.pars ?? "[]",
    hole_handicaps: r.holeHandicaps ?? "[]", status: r.status,
    owner_email: (r as any).ownerEmail ?? "",
    event_id: (r as any).eventId ?? "",
  };
}

function toSheetPlayer(p: RoundPlayer, scores: HoleScore[]) {
  const strokes: (number | null)[] = Array(18).fill(null);
  const putts: (number | null)[] = Array(18).fill(null);
  const penalties: (number | null)[] = Array(18).fill(null);
  const fairways: (string | null)[] = Array(18).fill(null);
  const mishits: (number | null)[] = Array(18).fill(null);
  const teeMisses: (string | null)[] = Array(18).fill(null);
  scores.filter(s => s.playerId === p.id).forEach(s => {
    if (s.hole >= 1 && s.hole <= 18) {
      strokes[s.hole - 1] = s.strokes;
      putts[s.hole - 1] = s.putts;
      penalties[s.hole - 1] = (s as any).penalties ?? null;
      fairways[s.hole - 1] = (s as any).fairway ?? null;
      mishits[s.hole - 1] = (s as any).mishit ?? null;
      teeMisses[s.hole - 1] = (s as any).teeMiss ?? null;
    }
  });
  return {
    id: p.id, player_id: p.playerId ?? "", name: p.name,
    tee: p.tee ?? "",
    course_rating: p.courseRating ?? "", slope_rating: p.slopeRating ?? "",
    par: p.par ?? "",
    handicap_index: p.handicapIndex,
    course_handicap: p.courseHandicap, position: p.position, strokes, putts,
    penalties, fairways, mishits, tee_misses: teeMisses,
    in_game: (p as any).inGame === 0 ? 0 : 1,
  };
}

function fromSheetCourse(c: any): Course {
  const tees: Tee[] = (c.tees || []).map((t: any) => ({
    tee: String(t.tee),
    courseRating: Number(t.course_rating) || 72,
    slopeRating: Number(t.slope_rating) || 113,
    par: Number(t.par) || 72,
    yardage: t.yardage == null ? null : Number(t.yardage),
  }));
  // The first tee doubles as the course default, so older code paths that read
  // a single rating off the course keep working.
  const d = tees[0];
  return {
    id: String(c.course_name), name: String(c.course_name),
    holes: Number(c.holes) || 18,
    courseRating: d ? d.courseRating : 72,
    slopeRating: d ? d.slopeRating : 113,
    par: d ? d.par : 72,
    pars: String(c.pars || "[]"),
    holeHandicaps: String(c.hole_handicaps || "[]"),
    country: normalizeCountry(c.country),
    tees,
  };
}

function toSheetCourse(c: Partial<Course>) {
  const tees = (c.tees && c.tees.length ? c.tees : [{
    tee: "Blue",
    courseRating: c.courseRating ?? 72,
    slopeRating: c.slopeRating ?? 113,
    par: c.par ?? 72,
    yardage: null,
  }]).map(t => ({
    tee: t.tee, course_rating: t.courseRating,
    slope_rating: t.slopeRating, par: t.par, yardage: t.yardage,
  }));
  return {
    course_name: c.name, country: (c.country ?? "").toUpperCase(),
    holes: c.holes ?? 18,
    pars: c.pars ?? "[]", hole_handicaps: c.holeHandicaps ?? "[]",
    tees,
  };
}

function fromSheetRoster(p: any): RosterPlayer {
  const first = String(p.first_name || "").trim();
  const last = String(p.last_name || "").trim();
  return {
    playerId: String(p.player_id),
    firstName: first, lastName: last,
    fullName: [first, last].filter(Boolean).join(" "),
    ngapNumber: String(p.ngap_number || ""),
    handicapIndex: p.handicap_index === "" || p.handicap_index == null
      ? null : Number(p.handicap_index),
    defaultTee: String(p.default_tee || ""),
    hiUpdated: String(p.hi_updated || ""),
    lastPlayed: String(p.last_played || ""),
  };
}

// ── Cached reference data ──────────────────────────────────────────────────

interface Cache {
  courses: Course[]; players: RosterPlayer[]; settings: Record<string, string>;
}

/**
 * Courses, roster and settings, from IndexedDB with a background refresh.
 *
 * The failure case used to be silent: a bootstrap that threw returned an empty
 * cache, so "the backend is unreachable" and "you have no courses" looked
 * identical — an empty dropdown and no explanation. A first load with nothing
 * stored now throws instead, so the page can say what went wrong and offer a
 * retry. A device that has a stored copy still falls back to it, which is what
 * keeps the app working on a course with no signal.
 */
async function cache(force = false): Promise<Cache> {
  const held = await metaGet<Cache>("cache");
  if (held && !force) { void refreshCache(); return held; }

  const fresh = await refreshCache();
  if (fresh) return fresh;
  if (held) return held;

  throw new Error(
    "Couldn't load courses from the backend. Check your connection and try again."
  );
}

async function refreshCache(): Promise<Cache | null> {
  try {
    const d = await call<{ courses: any[]; players: any[]; settings: Record<string, string> }>("bootstrap");
    const next: Cache = {
      courses: (d.courses || []).map(fromSheetCourse),
      players: (d.players || []).map(fromSheetRoster),
      settings: d.settings || {},
    };
    await metaPut("cache", next);
    return next;
  } catch (e) {
    console.warn("[cache] offline, using stored copy", e);
    return null;
  }
}

// ── Fake Response, so callers can keep doing .json() ────────────────────────

function reply(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status, headers: { "Content-Type": "application/json" },
  });
}

// ── Router ─────────────────────────────────────────────────────────────────

export async function apiRequest(method: string, url: string, data?: unknown): Promise<Response> {
  const path = url.split("?")[0].replace(/\/+$/, "");
  const seg = path.split("/").filter(Boolean);   // ["api","rounds","<id>",...]
  const body: any = data ?? {};

  if (seg[0] !== "api") throw new Error(`Unrouted request: ${method} ${url}`);

  // ── courses ──
  if (seg[1] === "courses") {
    const c = await cache();

    if (method === "GET" && seg.length === 2) return reply(c.courses);

    if (method === "GET" && seg[3] === "ghost") return reply(await ghost(seg[2]));

    if (method === "POST" && seg.length === 2) {
      const course = fromSheetCourse(toSheetCourse(body));
      await call("saveCourse", toSheetCourse(course));
      await refreshCache();
      return reply(course);
    }
    if (method === "PATCH" && seg.length === 3) {
      const existing = c.courses.find(x => x.id === seg[2]);
      if (!existing) return reply({ error: "Course not found" }, 404);
      const merged = { ...existing, ...body };
      // seg[2] is the name this course had before the edit. Sending it tells
      // the backend to rename in place and carry the tees and round history
      // across, instead of appending a second course under the new name.
      await call("saveCourse", { ...toSheetCourse(merged), rename_from: seg[2] });
      await refreshCache();
      return reply(merged);
    }
    if (method === "DELETE" && seg.length === 3) {
      await call("deleteCourse", { name: seg[2] });
      await refreshCache();
      return reply({ ok: true });
    }
  }

  // ── trends and ghost rounds (backend-computed) ──
  if (seg[1] === "trends" && method === "GET") {
    const held = await metaGet<any>("trends");

    // Return the cached copy at once and refresh behind it, so the chart is
    // never blocked on a round trip to Apps Script.
    if (held) {
      void call<any>("trends")
        .then(async fresh => {
          await metaPut("trends", fresh);
          queryClient.invalidateQueries({ queryKey: ["/api/trends"] });
        })
        .catch(() => { /* keep showing what we have */ });
      return reply(held);
    }

    try {
      const fresh = await call<any>("trends");
      await metaPut("trends", fresh);
      return reply(fresh);
    } catch {
      return reply({ ngap: [], app: [], currentIndex: null,
                     currentIndexUpdated: null, lowIndex: null, ngapSynced: null });
    }
  }

  if (seg[1] === "ghost" && method === "GET") {
    const courseName = decodeURIComponent(seg[2] || "");
    const mode = url.includes("mode=recent") ? "recent" : "best";
    try {
      const r = await call<any>("ghost", { courseName, mode });
      // The backend sends bare numbers; the UI needs {strokes, roundDate}
      const scores: Record<number, { strokes: number; roundDate: string }> = {};
      Object.entries(r.scores || {}).forEach(([h, v]) => {
        scores[Number(h)] = typeof v === "number"
          ? { strokes: v, roundDate: r.label ?? "" }
          : (v as any);
      });
      return reply({ ...r, scores });
    } catch {
      return reply({ scores: {}, roundCount: 0, label: null });
    }
  }

  // ── players roster ──
  if (seg[1] === "players") {
    if (method === "GET") return reply((await cache()).players);
    if (method === "POST") {
      const saved = await call<any>("savePlayer", {
        first_name: body.firstName ?? body.first_name,
        last_name: body.lastName ?? body.last_name,
        ngap_number: body.ngapNumber ?? body.ngap_number ?? "",
        handicap_index: body.handicapIndex ?? body.handicap_index ?? null,
      });
      await refreshCache();
      return reply(fromSheetRoster(saved));
    }
  }

  // ── settings ──
  if (seg[1] === "settings" && seg[2]) {
    const c = await cache();
    if (method === "GET") return reply({ key: seg[2], value: c.settings[seg[2]] ?? null });
    if (method === "PATCH" || method === "PUT") {
      const value = String(body.value ?? "");
      await call("setSetting", { key: seg[2], value });
      await metaPut("cache", { ...c, settings: { ...c.settings, [seg[2]]: value } });
      return reply({ key: seg[2], value });
    }
  }

  // ── rounds ──
  if (seg[1] === "rounds") {
    if (method === "GET" && seg.length === 2) return reply(await listRounds());

    if (method === "GET" && seg[2] === "justin") {
      // Hydrate any completed rounds this device hasn't seen — but in the
      // background. Waiting on them meant the dashboard sat on skeletons while
      // several sequential Apps Script calls completed.
      void hydrateMissingRounds();

      const bundles = await allRounds();
      return reply(bundles.map(s2 => {
        const me = s2.players.find(p => p.position === 1);
        if (!me) return null;
        return {
          round: s2.round,
          players: [me],
          scores: s2.scores.filter(x => x.playerId === me.id),
        };
      }).filter(Boolean));
    }

    if (method === "POST" && seg.length === 2) return reply(await createRound(body));

    const id = seg[2];

    if (method === "GET" && seg.length === 3) {
      const s = await load(id);
      if (s) return reply({ round: s.round, players: s.players, scores: s.scores });

      // No local copy and no credentials: try the public read, so a shared
      // link renders for someone who has never configured this device.
      const pub = await publicRound(id);
      if (pub) return reply(fromPublicRound(id, pub));

      return reply({ error: "Round not found" }, 404);
    }

    if (method === "DELETE" && seg.length === 3) {
      await delStored(id);
      await announce();
      try { await call("deleteRound", { roundId: id }); } catch { /* replayed later */ }
      return reply({ ok: true });
    }

    if (method === "PUT" && seg[3] === "scores") return reply(await setScore(id, body));

    if (method === "PATCH" && seg.length === 4) {
      const patch: Partial<Round> =
        seg[3] === "status" ? { status: body.status } :
        seg[3] === "game"   ? { gameType: body.gameType, gameOptions: body.gameOptions } :
        seg[3] === "date"   ? { date: toISODate(body.date) } :
        seg[3] === "holeHandicaps" ? { holeHandicaps: body.holeHandicaps } : {};
      return reply(await patchRound(id, patch));
    }

    if (seg[3] === "players") {
      if (method === "POST") return reply(await addPlayer(id, body));
      if (method === "DELETE" && seg[4]) return reply(await removePlayer(id, seg[4]));
      if (method === "PATCH" && seg[4]) return reply(await patchPlayer(id, seg[4], body));
    }
  }

  // ── NGAP — no scraper any more; the index lives in Settings ──
  if (seg[1] === "ngap") {
    // Sync is synchronous through Apps Script, so there is no job to poll
    if (path.endsWith("/sync/status")) return reply({ status: "idle" });

    if (method === "POST") {
      try {
        // Actually contacts ngapwhs.com, rather than echoing the cached value
        const r = await call<{ handicapIndex: number; updated: string }>("ngapIndex");
        await refreshCache();
        return reply({
          ok: true,
          handicapIndex: r.handicapIndex,
          updated: r.updated,
          message: `Handicap Index ${r.handicapIndex}`,
        });
      } catch (e: any) {
        const c = await cache();
        const hi = c.settings["handicap_index"];
        return reply({
          ok: false,
          handicapIndex: hi ? Number(hi) : null,
          message: String(e?.message || e),
        }, 200);
      }
    }
  }

  // ── import — now handled in the Sheet itself ──
  if (seg[1] === "import")
    return reply({ imported: [], errors: ["Add rows to the Courses tab in your Sheet instead."], total: 0 });

  throw new Error(`Unrouted request: ${method} ${url}`);
}

// ── Round operations ───────────────────────────────────────────────────────

/**
 * Rounds from this device, merged with anything the Sheet knows about.
 *
 * IndexedDB is per-device, so a round entered on the phone is invisible on the
 * laptop until we pull it down. Local copies always win, because they may hold
 * unsynced edits; remote-only rounds are added as headers and hydrate fully
 * when opened.
 */
/** Remote rounds are pulled in the background and merged on the next read. */
// Resolve the signed-in identity as soon as the app starts
if (typeof window !== "undefined" && getSession()) {
  setTimeout(() => { void refreshIdentity(); }, 0);
}

let remoteRoundsCache: Round[] | null = null;
let remoteRoundsAt = 0;
let remoteRoundsInFlight = false;

function refreshRemoteRounds(): void {
  if (remoteRoundsInFlight) return;
  remoteRoundsInFlight = true;
  call<{ rounds: any[] }>("bootstrap")
    .then(remote => {
      remoteRoundsCache = (remote.rounds || []).map(r => ({
        id: String(r.id), courseId: r.course_name,
        courseName: String(r.course_name || ""),
        courseRating: null, slopeRating: null, par: null,
        date: toISODate(r.date), holes: Number(r.holes) || 18,
        gameType: String(r.game_type || ""),
        gameOptions: String(r.game_options || "{}"),
        status: String(r.status || "complete"),
        ownerEmail: r.owner_email ? String(r.owner_email) : null,
        eventId: r.event_id ? String(r.event_id) : null,
        pars: String(r.pars || "[]"),
        holeHandicaps: String(r.hole_handicaps || "[]"),
      }));
      remoteRoundsAt = Date.now();
      // Now that we have them, ask the UI to re-read
      queryClient.invalidateQueries({ queryKey: ["/api/rounds"] });
      queryClient.invalidateQueries({ queryKey: ["/api/rounds/justin"] });
    })
    .catch(() => { /* offline — local rounds still render */ })
    .finally(() => { remoteRoundsInFlight = false; });
}

/**
 * Local rounds render immediately; the sheet is merged in as it arrives.
 *
 * This used to await the network before returning anything, which meant a
 * cold Apps Script call left the dashboard on skeletons for several seconds —
 * exactly what local-first is supposed to prevent.
 */
async function listRounds(): Promise<Round[]> {
  const local = await allRounds();
  const byId = new Map<string, Round>();

  local.forEach(s => byId.set(String(s.round.id), s.round));

  const stale = Date.now() - remoteRoundsAt > 60_000;
  if (stale) refreshRemoteRounds();

  (remoteRoundsCache || []).forEach(r => {
    if (!byId.has(String(r.id))) byId.set(String(r.id), r);
  });

  return [...byId.values()].sort((a, b) => String(b.date).localeCompare(String(a.date)));
}

let hydrateInFlight = false;

/**
 * Fetch full detail for completed rounds present on the sheet but not on this
 * device. Runs in parallel, capped, and never blocks a render.
 */
async function hydrateMissingRounds(): Promise<void> {
  if (hydrateInFlight) return;
  hydrateInFlight = true;
  try {
    const remote = remoteRoundsCache ?? [];
    if (!remote.length) { refreshRemoteRounds(); return; }

    const missing: string[] = [];
    for (const r of remote) {
      if (r.status !== "complete") continue;
      if (await getStored(String(r.id))) continue;
      missing.push(String(r.id));
    }
    if (!missing.length) return;

    // Ten at a time: enough to be quick, few enough to be polite
    await Promise.all(missing.slice(0, 10).map(id => load(id).catch(() => null)));
    queryClient.invalidateQueries({ queryKey: ["/api/rounds/justin"] });
  } finally {
    hydrateInFlight = false;
  }
}

/** Reshape the public GET payload into what the scorecard pages expect. */
function fromPublicRound(id: string, pub: any) {
  const r = pub.round || {};
  const p1 = (pub.players || []).find((x: any) => Number(x.position) === 1)
          || (pub.players || [])[0];

  const round: Round = {
    id, courseId: r.course_name, courseName: String(r.course_name || ""),
    courseRating: p1 ? Number(p1.course_rating) : null,
    slopeRating: p1 ? Number(p1.slope_rating) : null,
    par: p1 ? Number(p1.par) : null,
    date: toISODate(r.date), holes: Number(r.holes) || 18,
    gameType: String(r.game_type || ""),
    gameOptions: String(r.game_options || "{}"),
    status: String(r.status || "complete"),
    ownerEmail: r.owner_email ? String(r.owner_email) : null,
    eventId: r.event_id ? String(r.event_id) : null,
    pars: String(r.pars || "[]"),
    holeHandicaps: String(r.hole_handicaps || "[]"),
  };

  const players: RoundPlayer[] = [];
  const scores: HoleScore[] = [];
  (pub.players || []).forEach((p: any) => {
    players.push({
      id: String(p.id), roundId: id, name: String(p.name),
      tee: String(p.tee || ""),
      courseRating: p.course_rating == null ? null : Number(p.course_rating),
      slopeRating: p.slope_rating == null ? null : Number(p.slope_rating),
      par: p.par == null ? null : Number(p.par),
      handicapIndex: p.handicap_index ?? null,
      courseHandicap: Number(p.course_handicap) || 0,
      inGame: p.in_game === 0 || p.in_game === "0" ? 0 : 1,
      position: Number(p.position) || 1,
    });
    (p.strokes || []).forEach((st: number | null, i: number) => {
      if (st != null || p.putts?.[i] != null) {
        scores.push({
          id: `${p.id}-${i + 1}`, roundId: id, playerId: String(p.id),
          hole: i + 1, strokes: st, putts: p.putts?.[i] ?? null,
          penalties: p.penalties?.[i] ?? null,
          fairway: p.fairways?.[i] || null,
          mishit: p.mishits?.[i] ?? null,
          teeMiss: p.tee_misses?.[i] || null,
        } as any);
      }
    });
  });

  return { round, players, scores, readOnly: true };
}

async function load(id: string): Promise<Stored | null> {
  const local = await getStored(id);
  if (local) return local;
  try {
    const r = await call<{ round: any; players: any[] }>("getRound", { roundId: id });
    const p1 = (r.players || []).find((x: any) => Number(x.position) === 1) || r.players?.[0];
    const round: Round = {
      id: r.round.id, courseId: r.round.course_name, courseName: r.round.course_name,
      // The round keeps player 1's ratings so existing scorecard code has values
      courseRating: p1 ? Number(p1.course_rating) : null,
      slopeRating: p1 ? Number(p1.slope_rating) : null,
      par: p1 ? Number(p1.par) : null,
      date: toISODate(r.round.date), holes: Number(r.round.holes),
      gameType: String(r.round.game_type), gameOptions: String(r.round.game_options || "{}"),
      status: String(r.round.status || "active"),
      ownerEmail: r.round.owner_email ? String(r.round.owner_email) : null,
      eventId: r.round.event_id ? String(r.round.event_id) : null,
      pars: String(r.round.pars || "[]"), holeHandicaps: String(r.round.hole_handicaps || "[]"),
    };
    const players: RoundPlayer[] = [];
    const scores: HoleScore[] = [];
    r.players.forEach(p => {
      players.push({
        id: String(p.id), roundId: id, name: String(p.name),
        playerId: String(p.player_id || ""), tee: String(p.tee || ""),
        courseRating: p.course_rating === "" || p.course_rating == null ? null : Number(p.course_rating),
        slopeRating: p.slope_rating === "" || p.slope_rating == null ? null : Number(p.slope_rating),
        par: p.par === "" || p.par == null ? null : Number(p.par),
        handicapIndex: p.handicap_index ?? null,
        courseHandicap: Number(p.course_handicap) || 0,
      inGame: p.in_game === 0 || p.in_game === "0" ? 0 : 1, position: Number(p.position) || 1,
      });
      (p.strokes || []).forEach((st: number | null, i: number) => {
        if (st != null || (p.putts && p.putts[i] != null))
          scores.push({ id: `${p.id}-${i + 1}`, roundId: id, playerId: String(p.id),
                        hole: i + 1, strokes: st, putts: p.putts?.[i] ?? null,
                        penalties: p.penalties?.[i] ?? null,
                        fairway: p.fairways?.[i] || null,
                        mishit: p.mishits?.[i] ?? null,
                        teeMiss: p.tee_misses?.[i] || null } as any);
      });
    });
    const stored: Stored = { round, players, scores, dirty: false, touched: new Date().toISOString() };
    await putStored(stored);
    return stored;
  } catch { return null; }
}

async function save(s: Stored): Promise<void> {
  await putStored({ ...s, dirty: true, touched: new Date().toISOString() });
  await announce();
  void flush();
}

async function createRound(payload: any): Promise<{ round: Round; players: RoundPlayer[] }> {
  const c = await cache();
  const src = payload.round ?? {};
  const course = c.courses.find(x => x.name === src.courseName);

  const round: Round = {
    id: newId(),
    courseId: course?.id ?? null,
    courseName: String(src.courseName ?? ""),
    courseRating: src.courseRating ?? course?.courseRating ?? null,
    slopeRating: src.slopeRating ?? course?.slopeRating ?? null,
    date: toISODate(src.date ?? todayISO()),
    eventId: src.eventId ? String(src.eventId) : null,
    holes: Number(src.holes) || 18,
    par: src.par ?? course?.par ?? null,
    gameType: String(src.gameType ?? "best_ball"),
    gameOptions: typeof src.gameOptions === "string" ? src.gameOptions : JSON.stringify(src.gameOptions ?? {}),
    status: "active",
    pars: src.pars ?? course?.pars ?? "[]",
    holeHandicaps: src.holeHandicaps ?? course?.holeHandicaps ?? "[]",
  };

  const players: RoundPlayer[] = (payload.players ?? []).map((p: any, i: number) => {
    // Each player's tee determines their own rating, slope and par
    const t = course?.tees.find(x => x.tee === p.tee) ?? course?.tees[0];
    const cr = p.courseRating ?? t?.courseRating ?? null;
    const sl = p.slopeRating ?? t?.slopeRating ?? null;
    const pr = p.par ?? t?.par ?? null;
    const hi = p.handicapIndex == null ? null : Number(p.handicapIndex);
    const chcp = p.courseHandicap != null && p.courseHandicap !== ""
      ? Number(p.courseHandicap)
      : courseHandicapFor(hi, sl, cr, pr);
    return {
      id: newId(), roundId: round.id, name: String(p.name ?? `Player ${i + 1}`),
      playerId: p.playerId ?? "", tee: p.tee ?? t?.tee ?? "",
      courseRating: cr, slopeRating: sl, par: pr,
      handicapIndex: hi, courseHandicap: chcp,
      position: Number(p.position) || i + 1,
      inGame: p.inGame === 0 || p.inGame === false ? 0 : 1,
    };
  });

  await save({ round, players, scores: [], dirty: true, touched: "" });
  return { round, players };
}

/**
 * One writer at a time per round.
 *
 * VERIFY: per-round-write-queue
 *
 * Every mutation here is a read-modify-write: load the whole round record,
 * change one part, save the whole thing back. Two of those overlapping is a
 * lost update, because each saves the stale copy of whatever the other
 * changed.
 *
 * That is exactly what ate the hole notes. Saving a hole fired two writes at
 * once — the score through setScore and the note through patchRound. Both
 * loaded the same snapshot; whichever finished last wrote its own field onto
 * the other's stale copy. When setScore landed second it put back the round
 * as it was BEFORE the note, so the note vanished on reload while the score
 * stayed. Nothing errored, which is why it looked like the note was never
 * saved rather than saved and then overwritten.
 *
 * Chaining them per round id makes each load see the previous save. Writes to
 * different rounds still run in parallel, and a failure does not stall the
 * queue behind it.
 */
const roundWriteQueue = new Map<string, Promise<unknown>>();

function serializeWrite<T>(id: string, fn: () => Promise<T>): Promise<T> {
  const prev = roundWriteQueue.get(id) ?? Promise.resolve();
  const next = prev.then(fn, fn);          // run even if the previous one threw
  roundWriteQueue.set(id, next.catch(() => {}));
  return next;
}

async function patchRound(id: string, patch: Partial<Round>): Promise<Round> {
  return serializeWrite(id, async () => {
    const s = await load(id);
    if (!s) throw new Error("Round not found");
    const round = { ...s.round, ...patch };
    await save({ ...s, round });
    return round;
  });
}

async function setScore(roundId: string, b: any): Promise<HoleScore> {
  return serializeWrite(roundId, () => setScoreInner(roundId, b));
}

async function setScoreInner(roundId: string, b: any): Promise<HoleScore> {
  const s = await load(roundId);
  if (!s) throw new Error("Round not found");
  const playerId = String(b.playerId), hole = Number(b.hole);
  const strokes = b.strokes == null ? null : Number(b.strokes);
  const putts = b.putts == null ? null : Number(b.putts);
  // null means "never recorded", which is not the same as zero — an untracked
  // round must not count as a penalty-free one
  const penalties = b.penalties == null ? null : Number(b.penalties);
  const fairway = b.fairway == null || b.fairway === "" ? null : String(b.fairway);
  const mishit = b.mishit == null ? null : (b.mishit ? 1 : 0);
  const teeMiss = b.teeMiss == null || b.teeMiss === "" ? null : String(b.teeMiss);

  const scores = s.scores.filter(x => !(x.playerId === playerId && x.hole === hole));
  const entry: HoleScore = {
    id: `${playerId}-${hole}`, roundId, playerId, hole, strokes, putts,
    penalties, fairway, mishit, teeMiss,
  } as HoleScore;
  scores.push(entry);

  await save({ ...s, scores });
  return entry;
}

async function addPlayer(roundId: string, b: any): Promise<RoundPlayer> {
  return serializeWrite(roundId, () => addPlayerInner(roundId, b));
}

async function addPlayerInner(roundId: string, b: any): Promise<RoundPlayer> {
  const s = await load(roundId);
  if (!s) throw new Error("Round not found");
  const p: RoundPlayer = {
    id: newId(), roundId, name: String(b.name ?? "Player"),
    handicapIndex: b.handicapIndex ?? null,
    courseHandicap: Number(b.courseHandicap) || 0,
    position: Number(b.position) || s.players.length + 1,
  };
  await save({ ...s, players: [...s.players, p] });
  return p;
}

async function removePlayer(roundId: string, playerId: string) {
  return serializeWrite(roundId, () => removePlayerInner(roundId, playerId));
}

async function removePlayerInner(roundId: string, playerId: string) {
  const s = await load(roundId);
  if (!s) throw new Error("Round not found");
  await save({
    ...s,
    players: s.players.filter(p => p.id !== playerId),
    scores: s.scores.filter(x => x.playerId !== playerId),
  });
  return { ok: true };
}

async function patchPlayer(roundId: string, playerId: string, b: any): Promise<RoundPlayer> {
  return serializeWrite(roundId, () => patchPlayerInner(roundId, playerId, b));
}

async function patchPlayerInner(roundId: string, playerId: string, b: any): Promise<RoundPlayer> {
  const s = await load(roundId);
  if (!s) throw new Error("Round not found");
  const players = s.players.map(p => p.id === playerId ? { ...p, ...b } : p);
  await save({ ...s, players });
  return players.find(p => p.id === playerId)!;
}

/** Best score per hole across completed rounds on this course. */
/**
 * Best score on each hole across completed rounds at this course.
 *
 * Each entry is an object, not a bare number: the Scorecard shows which round
 * the ghost score came from, so the date has to travel with it.
 */
async function ghost(courseName: string) {
  const rounds = (await allRounds()).filter(
    s => s.round.courseName === courseName && s.round.status === "complete");
  if (!rounds.length) return { scores: {}, roundCount: 0 };

  const best: Record<number, { strokes: number; roundDate: string }> = {};
  rounds.forEach(s => {
    const me = s.players.find(p => p.position === 1);
    if (!me) return;
    const date = String(s.round.date || "");
    s.scores
      .filter(x => x.playerId === me.id && x.strokes != null)
      .forEach(x => {
        const cur = best[x.hole];
        if (!cur || x.strokes! < cur.strokes) {
          best[x.hole] = { strokes: x.strokes!, roundDate: date };
        }
      });
  });
  return { scores: best, roundCount: rounds.length };
}

// ── Unchanged public surface ───────────────────────────────────────────────

async function throwIfResNotOk(res: Response) {
  if (!res.ok) throw new Error(`${res.status}: ${(await res.text()) || res.statusText}`);
}

export const getQueryFn: <T>(o: { on401: "returnNull" | "throw" }) => QueryFunction<T> =
  () => async ({ queryKey }) => {
    const res = await apiRequest("GET", (queryKey as unknown[]).join("/"));
    await throwIfResNotOk(res);
    return await res.json();
  };

export const queryClient = new QueryClient({
  defaultOptions: {
    queries: {
      queryFn: getQueryFn({ on401: "throw" }),
      refetchInterval: false,
      refetchOnWindowFocus: false,
      staleTime: Infinity,
      retry: false,
      throwOnError: false,
    },
    mutations: { retry: false },
  },
});

// ── Countries ──────────────────────────────────────────────────────────────
//
// These live here rather than in their own module purely for deployment:
// adding a new file through the GitHub web UI kept failing, and this file is
// one you replace wholesale anyway. Move them to client/src/lib/countries.ts
// whenever you have a terminal — nothing here depends on the location.

export interface Country { code: string; name: string }

/** Golf destinations, not all 195. Add a row if you play somewhere missing. */
export const COUNTRIES: Country[] = [
  { code: "PH", name: "Philippines" },
  { code: "JP", name: "Japan" },
  { code: "KR", name: "South Korea" },
  { code: "TH", name: "Thailand" },
  { code: "VN", name: "Vietnam" },
  { code: "SG", name: "Singapore" },
  { code: "MY", name: "Malaysia" },
  { code: "ID", name: "Indonesia" },
  { code: "TW", name: "Taiwan" },
  { code: "HK", name: "Hong Kong" },
  { code: "CN", name: "China" },
  { code: "IN", name: "India" },
  { code: "AE", name: "United Arab Emirates" },
  { code: "AU", name: "Australia" },
  { code: "NZ", name: "New Zealand" },
  { code: "US", name: "United States" },
  { code: "CA", name: "Canada" },
  { code: "MX", name: "Mexico" },
  { code: "GB", name: "United Kingdom" },
  { code: "IE", name: "Ireland" },
  { code: "ES", name: "Spain" },
  { code: "PT", name: "Portugal" },
  { code: "FR", name: "France" },
  { code: "IT", name: "Italy" },
  { code: "DE", name: "Germany" },
  { code: "NL", name: "Netherlands" },
  { code: "SE", name: "Sweden" },
  { code: "ZA", name: "South Africa" },
  { code: "MA", name: "Morocco" },
  { code: "BR", name: "Brazil" },
  { code: "AR", name: "Argentina" },
];

const COUNTRY_BY_CODE: Record<string, Country> = {};
COUNTRIES.forEach(c => { COUNTRY_BY_CODE[c.code] = c; });

export function normalizeCountry(raw: unknown): string {
  const v = String(raw ?? "").trim().toUpperCase();
  if (!v) return "";
  if (COUNTRY_BY_CODE[v]) return v;
  // Tolerate a full name typed into the sheet by hand
  const match = COUNTRIES.find(c => c.name.toUpperCase() === v);
  return match ? match.code : (v.length === 2 ? v : "");
}

export function countryName(code: string): string {
  const v = normalizeCountry(code);
  return COUNTRY_BY_CODE[v]?.name ?? v;
}

/**
 * "JP" into a flag emoji. The two letters map to regional indicator symbols,
 * which sit 0x1F1E6 above 'A' — no asset, no request, works offline.
 * Windows ships no flag glyphs, so there it renders as the letters instead.
 */
export function flagEmoji(code: string): string {
  const v = normalizeCountry(code);
  if (v.length !== 2 || !/^[A-Z]{2}$/.test(v)) return "";
  return String.fromCodePoint(
    ...[...v].map(ch => 0x1f1e6 + ch.charCodeAt(0) - 65)
  );
}
