// Entry point: boot, screen navigation, sync plumbing, and setup. Today,
// Lifts, Trend, and Settings/Export live in their own UI modules.
//
// Data flow is pull-based: every write (local edit, config save, server fetch,
// sync merge) goes through store.ts and bumps store.revision(). Screens render
// synchronously from the cache and skip work when their inputs have not moved,
// while store.onChange() repaints whichever screen is currently visible.
import { installDatalistFallback } from "./ui/datalist.js";
import { addDays, monthOf, todayKey } from "./core/dates.js";
import { $, msg, val, type Screen } from "./ui/dom.js";
import { WEEK_DAYS } from "./core/estimate.js";
import { checkAccess, HttpError, isAuthError } from "./services/github.js";
import { clearEdit, initLifts, renderLifts } from "./ui/lifts.js";
import {
  isConfigured,
  parseRepo,
  saveSettings,
  type Settings,
} from "./services/settings.js";
import { fillSettingsForms, initSettings, needsConfig } from "./ui/settings.js";
import {
  cachedConfig,
  ensureRange,
  flush,
  invalidateMonths,
  onChange,
  pendingWrites,
  refreshConfig,
} from "./services/store.js";
import { initToday, lockToday, recordGoalIfNeeded, renderToday } from "./ui/today.js";
import { renderTrend } from "./ui/trend.js";
import type { DayKey } from "./core/types.js";

/** Tracked separately from `day` so leaving the PWA open overnight advances
 *  to the new morning whenever the user was on "today", without disturbing
 *  someone who deliberately browsed back to inspect an older day. */
let lastToday = todayKey();
let day = lastToday;

/**
 * The only way the day on screen changes. Navigating always re-locks — stepping
 * off an armed day and back onto it lands on it locked, the same as arriving
 * from anywhere else — and routing both arrows through here is what makes that
 * true of any way in that gets added later, rather than a rule each caller has
 * to remember.
 */
function goTo(next: DayKey): void {
  day = next;
  lockToday();
  renderActive();
  void pullHistory(next);
}

// ------------------------------------------------------------------- boot

/**
 * Two passes on purpose. The first is pure localStorage and paints the day that
 * was on screen last time before a single request goes out; the second pulls
 * from GitHub and lets store.onChange() repaint if anything moved. GitHub is a
 * slow data store and always will be, so the fix is to stop the UI waiting on
 * it to draw anything at all.
 *
 * The order of the network half is load-bearing: queued writes have to land
 * before the months are re-read, or fetchMonth would skip dirty paths. flush()
 * is a no-op with an empty outbox, which is the normal case.
 */
async function boot(): Promise<void> {
  if (!isConfigured()) {
    $("setup").hidden = false;
    return;
  }
  $("app").hidden = false;
  show("today");

  await sync();
  if (!syncAuthError) {
    try {
      const cfg = await refreshConfig();
      syncAuthError = false;
      if (!cfg) needsConfig(show);
    } catch (err) {
      if (isAuthError(err)) syncAuthError = true;
      // Offline is fine; cached data still renders and writes stay queued.
    }
  }
  await pullHistory(day);
  if (await recordGoalIfNeeded(true)) await sync();
  renderActive();
  syncStatus();
}

// ----------------------------------------------------------------- screens

const SCREENS: readonly Screen[] = ["today", "lifts", "lift", "trend", "settings"];
let activeScreen: Screen = "today";

/**
 * Repaints whichever screen is on show, synchronously from the cache. The lift
 * editor and Settings own in-progress form state, so background store updates
 * leave them alone; the other screens pull fresh data automatically.
 */
function renderActive(): void {
  if ($("app").hidden) return;
  if (activeScreen === "today") renderToday(day);
  else if (activeScreen === "trend") renderTrend(day);
  else if (activeScreen === "lifts") renderLifts();
}

function show(name: Screen): void {
  const prev = activeScreen;
  activeScreen = name;
  // Leaving the editor ends an edit of a past session, whether that was the
  // back button, the nav, or a save. One place rather than each of them, so
  // there is no route out that forgets. A session in progress is untouched:
  // its whole contract is that it survives this.
  if (name !== "lift") clearEdit();
  // Same reasoning one screen over: leaving Today ends an unlock, so coming
  // back to a past day lands on it locked rather than still armed from before.
  if (name !== "today") lockToday();
  // Populate Settings only on entry from another screen so boot never fills
  // hidden DOM inputs and re-tapping Settings does not wipe an open edit.
  if (name === "settings" && prev !== "settings") fillSettingsForms();
  for (const s of SCREENS) $(s).hidden = s !== name;
  // The editor is part of Lifts as far as the nav is concerned; nothing else
  // would be lit while it is open.
  const tab = name === "lift" ? "lifts" : name;
  for (const b of document.querySelectorAll<HTMLButtonElement>("nav button[data-screen]")) {
    b.setAttribute("aria-current", String(b.dataset["screen"] === tab));
  }
  renderActive();
}

for (const b of document.querySelectorAll<HTMLButtonElement>("nav button[data-screen]")) {
  b.addEventListener("click", () => show(b.dataset["screen"] as Screen));
}

onChange(renderActive);

// ------------------------------------------------------------------- sync

/** Set when GitHub rejects the PAT (401/403), so an expired token surfaces
 *  clearly on #sync instead of sitting quietly as "1 pending" forever. */
let syncAuthError = false;
/** Count of active flush() awaits so overlapping sync() calls keep showing
 *  "Syncing…" until the last one settles. */
let syncInFlight = 0;
/** Short tag + message from the most recent non-auth sync failure, surfaced on
 *  #sync so mobile users can see why a write stayed pending without DevTools. */
let lastSyncReason: string | null = null;
let lastSyncDetail = "";

/** Exponential backoff steps (ms) for retrying failed writes while open. */
const RETRY_MS = [2_000, 5_000, 15_000, 30_000, 60_000];
let retryAttempt = 0;
let retryTimer: number | null = null;

function syncErrorTag(err: unknown): string {
  if (err instanceof HttpError) return String(err.status);
  if (err instanceof DOMException && err.name === "TimeoutError") return "timeout";
  if (err instanceof DOMException && err.name === "AbortError") return "aborted";
  if (typeof navigator !== "undefined" && navigator.onLine === false) return "offline";
  if (err instanceof TypeError) return "network";
  return "error";
}

function clearRetry(): void {
  if (retryTimer !== null) {
    clearTimeout(retryTimer);
    retryTimer = null;
  }
}

function scheduleRetry(): void {
  clearRetry();
  if (!pendingWrites() || syncAuthError) return;
  if (document.visibilityState === "hidden" || navigator.onLine === false) return;
  const wait = RETRY_MS[Math.min(retryAttempt, RETRY_MS.length - 1)]!;
  retryAttempt++;
  retryTimer = window.setTimeout(() => {
    retryTimer = null;
    void retrySync();
  }, wait);
}

/** Retries pending writes. flushPath() already merges remote changes on 409/422. */
async function retrySync(): Promise<void> {
  if (!pendingWrites() || syncAuthError) return;
  await sync();
}

function syncStatus(): void {
  const el = $("sync");
  const n = pendingWrites();
  el.classList.toggle("err", syncAuthError);
  if (syncAuthError) {
    el.textContent = n ? `Token error · ${n} pending` : "Token error";
    el.title = "GitHub rejected your token — tap to update it in Settings";
  } else if (syncInFlight > 0 && n) {
    el.textContent = "Syncing…";
    el.title = "Uploading changes to GitHub";
  } else if (n) {
    el.textContent = lastSyncReason ? `${n} pending (${lastSyncReason})` : `${n} pending`;
    el.title = lastSyncDetail ? `${lastSyncDetail} — tap to retry` : "Tap to retry sync";
  } else {
    el.textContent = "";
    el.title = "";
  }
}

async function sync(): Promise<void> {
  clearRetry();
  const hadPending = pendingWrites() > 0;
  if (hadPending) {
    syncInFlight++;
    syncStatus();
  }
  try {
    await flush();
    if (hadPending) syncAuthError = false;
    if (!pendingWrites()) {
      retryAttempt = 0;
      lastSyncReason = null;
      lastSyncDetail = "";
    }
  } catch (err) {
    syncAuthError = isAuthError(err);
    if (syncAuthError) {
      lastSyncReason = null;
      lastSyncDetail = "";
    } else {
      lastSyncReason = syncErrorTag(err);
      lastSyncDetail = err instanceof Error ? err.message : String(err);
      console.warn("sync failed, will retry:", err);
    }
    // Stays queued.
  } finally {
    if (hadPending) syncInFlight = Math.max(0, syncInFlight - 1);
  }
  syncStatus();
  if (syncInFlight === 0 && pendingWrites() > 0 && !syncAuthError) scheduleRetry();
}

$("sync").addEventListener("click", () => {
  if (syncAuthError) {
    show("settings");
    const conn = $("c-pat").closest("details");
    if (conn) conn.open = true;
    $("c-pat").focus();
    msg(
      "settings-msg",
      "GitHub rejected your token (expired or missing repo access). Update it and save.",
      "err",
    );
    return;
  }
  if (pendingWrites() > 0 && syncInFlight === 0) {
    retryAttempt = 0;
    void retrySync();
  }
});

/** Pulls any unfetched months needed for `forDay` and today's rolling week. */
async function pullHistory(forDay: DayKey): Promise<void> {
  const cfg = cachedConfig();
  const today = todayKey();
  const tasks: Promise<void>[] = [ensureRange(addDays(today, -(WEEK_DAYS - 1)), today)];
  if (cfg) {
    tasks.push(ensureRange(addDays(forDay, -cfg.estimator.historyDays), forDay));
    if (forDay !== today) {
      tasks.push(ensureRange(addDays(today, -cfg.estimator.historyDays), today));
    }
  } else {
    tasks.push(ensureRange(forDay, forDay));
  }
  await Promise.all(tasks);
}

// ------------------------------------------------------------------- setup

$("setup-form").addEventListener("submit", async (e) => {
  e.preventDefault();
  msg("setup-msg", "Checking...");
  let s: Settings;
  try {
    s = {
      repo: parseRepo(val("s-repo")),
      branch: val("s-branch"),
      pat: val("s-pat"),
      anthropicKey: "",
      openaiKey: "",
    };
    await checkAccess(s);
  } catch (err) {
    msg("setup-msg", String((err as Error).message), "err");
    return;
  }
  saveSettings(s);
  $("setup").hidden = true;
  await boot();
});

// -------------------------------------------------------------------- start

initToday({ day: () => day, goTo, sync });
initLifts({ show, sync });
initSettings({ sync });

addEventListener("online", () => {
  retryAttempt = 0;
  void retrySync();
});

/**
 * Returning to the app is when another device's changes should show up. Only
 * the months on screen are re-read: older ones do not change in practice, and
 * on a phone every extra request is a visible delay.
 */
async function refresh(): Promise<void> {
  const now = todayKey();
  const prevToday = lastToday;
  if (now !== prevToday) {
    lastToday = now;
    if (day === prevToday) {
      day = now;
      lockToday();
      renderActive();
    }
  }
  invalidateMonths(monthOf(day), monthOf(now), monthOf(prevToday));
  await sync();
  await pullHistory(day);
  if (await recordGoalIfNeeded(true)) await sync();
  renderActive();
}

document.addEventListener("visibilitychange", () => {
  if (document.visibilityState === "visible") {
    retryAttempt = 0;
    void refresh();
  } else {
    clearRetry();
  }
});

// Fallback wakeups for mobile PWAs / bfcache restores where visibilitychange
// may not fire or where the tab regains focus with a queued write.
window.addEventListener("pageshow", (e) => {
  if (e.persisted) {
    retryAttempt = 0;
    void refresh();
  }
});

window.addEventListener("focus", () => {
  if (pendingWrites() > 0 && syncInFlight === 0) {
    retryAttempt = 0;
    void retrySync();
  }
});

// The path is relative, so the worker registers at whatever prefix the app is
// served from and its scope covers exactly the app. Failure is ignored: offline
// support is a bonus and must never keep the app from starting.
//
// A module worker, so it can import the reminder logic the page also uses
// rather than carrying a hand-synced copy of it.
if ("serviceWorker" in navigator) {
  navigator.serviceWorker.register("sw.js", { type: "module" }).catch(() => {});
}

installDatalistFallback();

void boot();
