// The Today screen: day navigation with past/future lock, weigh-in, food entry
// (manual or model-estimated), logging tick, calorie/protein trackers, and
// goal pinning.
//
// Pulls its own inputs synchronously from the cache and derived views on show
// or on store.onChange(). Every edit goes through `commit()`, which enforces
// the day lock, updates the store, pins today's goal once if needed, and triggers
// sync.
import { addDays, humanDay, nowStamp, todayKey } from "../core/dates.js";
import { dayKcal, dayProtein, displayBand, type Estimate } from "../core/estimate.js";
import { historyFor } from "../services/derived.js";
import { estimateFood, type FoodImage } from "../services/llm.js";
import { updatePlan } from "../services/notify.js";
import { preparePhoto, toDataUrl } from "../services/photo.js";
import { loadSettings } from "../services/settings.js";
import { cachedConfig, cachedDay, revision, updateDay } from "../services/store.js";
import { $, DASH, msg, num, round } from "./dom.js";
import type { Config, Day, DayKey, FoodItem } from "../core/types.js";

export interface TodayDeps {
  day: () => DayKey;
  goTo: (next: DayKey) => void;
  sync: () => Promise<void>;
}

let deps: TodayDeps | null = null;

// ------------------------------------------------------------- the day lock
//
// Past days arrive read-only. Browsing back a few days to check something is a
// tap away and the screen is otherwise identical to today's, so the write
// surface being live is an invitation to log this evening's dinner onto a
// Tuesday in July — where it is not just wrong but load-bearing, since the
// estimator reads those days back as intake and moves every following target.
//
// The lock is off today always, so the common case never meets it at all.

/**
 * Whether the non-today day on screen has been armed. In memory and nowhere
 * else: not localStorage, not the outbox, not the day file. A reload, a new
 * tab or a fresh boot all start locked, because an unlock is a statement about
 * the next minute rather than a setting.
 */
let unlocked = false;

/**
 * Today is never locked; every other day is — tomorrow included — until the
 * padlock is tapped. Plans deserve the same deliberateness as history: an
 * unlock is a statement about the next minute.
 */
const locked = (d: DayKey): boolean => d !== todayKey() && !unlocked;

export function lockToday(): void {
  unlocked = false;
}

/**
 * The padlock and the fields it governs — the whole of the lock on screen.
 * There is no banner and no tint beyond this: the region that cannot be typed
 * into is dimmed, which says where you are by saying what you cannot do.
 */
function renderLock(d: DayKey): void {
  const lock = $<HTMLButtonElement>("day-lock");
  // Today can never be locked (see locked()), so there the padlock would be
  // a control that does nothing.
  lock.hidden = d === todayKey();
  lock.setAttribute("aria-pressed", String(unlocked));
  lock.title = unlocked ? "Lock this day" : "Unlock to edit this day";
  $<HTMLFieldSetElement>("day-edit").disabled = locked(d);
}

/**
 * Every change to the day on screen goes through here. updateDay() writes to
 * cache and triggers onChange -> renderActive(), then sync() pushes to GitHub
 * (the only step allowed to fail).
 */
async function commit(fn: (d: Day) => void): Promise<void> {
  if (!deps) return;
  const d = deps.day();
  // The controls are disabled as well, so this is the backstop rather than the
  // mechanism: it is what makes "a locked day is not written to" a property of
  // the funnel every write already goes through, and not of eight handlers.
  if (locked(d)) return;
  await updateDay(d, fn);
  await recordGoalIfNeeded();
  await deps.sync();
}

/**
 * Pins today's goal the first time an estimate is available for today, and
 * never touches it again. The bias accumulator needs the number that was in
 * force that day; re-deriving it later from more data would fabricate
 * deviations every time the estimate moved.
 *
 * The correction itself stays out of the UI — the band moving is the whole of
 * what the user sees. The log is here so that when it moves, there is somewhere
 * to look and find out why.
 */
export async function recordGoalIfNeeded(log = false): Promise<boolean> {
  const today = todayKey();
  const snap = historyFor(today);
  if (!snap?.est) return false;

  let pinned = false;
  const d = cachedDay(today);
  if (d.goal_kcal === undefined) {
    const goal = Math.round(snap.est.goalKcal);
    await updateDay(today, (x) => {
      x.goal_kcal ??= goal;
    });
    pinned = true;
  }
  if (log || pinned) {
    console.info(
      `bias E=${round(snap.est.bias.kcal)} over ${snap.est.bias.days} d ·` +
        ` goal ${round(snap.est.goalKcal)} shown as ${round(snap.est.targetKcal)}`,
    );
  }
  return pinned;
}

/** Detached from renderToday(), so a failure here cannot surface as an unhandled rejection. */
async function planReminders(cfg: Config | null, todayData: Day): Promise<void> {
  try {
    await updatePlan(cfg, todayData);
  } catch {
    // Reminders are best effort by design; see the note under Settings.
  }
}

/** Last (revision, viewDay, today) painted into Today's DOM. */
let todayRev = -1;
let todayViewDay: DayKey | "" = "";
let todayNow: DayKey | "" = "";

/**
 * Purely synchronous over the cache — no awaits means overlapping taps on ‹/›
 * can never interleave or paint an older day over a newer one.
 */
export function renderToday(viewDay: DayKey): void {
  // Always repaint the lock even on a cache hit: leaving Today resets unlocked.
  renderLock(viewDay);
  const rev = revision();
  const today = todayKey();
  if (todayRev === rev && todayViewDay === viewDay && todayNow === today) return;

  const d = cachedDay(viewDay);
  $("day-label").textContent = humanDay(viewDay);
  $<HTMLButtonElement>("next-day").disabled = viewDay >= addDays(today, 1);

  // Tomorrow is food only, and it says so in place: the weight box and the
  // complete tick are dimmed and disabled rather than hidden, so the layout
  // holds still between today and tomorrow. The tick is what admits a day
  // into the TDEE fit, and a weigh-in for a day that has not happened is a
  // nonsense number — both stay out of reach until the day arrives.
  const future = viewDay > today;
  for (const id of ["weight-form", "logging-row", "logging-note"]) {
    $(id).classList.toggle("dimmed", future);
  }
  $<HTMLInputElement>("f-weight").disabled = future;
  $<HTMLButtonElement>("weight-save").disabled = future;
  $<HTMLInputElement>("f-logging").disabled = future;
  $<HTMLInputElement>("f-weight").value = d.weight_kg ? String(d.weight_kg) : "";
  $<HTMLInputElement>("f-logging").checked = d.logging === "complete";
  renderItems(d);

  const snap = historyFor(viewDay);
  // Reminders are always about today, whichever day happens to be on screen,
  // and are re-planned here so that saving a weight silences one immediately.
  void planReminders(snap?.cfg ?? null, cachedDay(today));
  if (snap) renderGoals(d, snap.est, snap.cfg, viewDay >= today);

  todayRev = rev;
  todayViewDay = viewDay;
  todayNow = today;
}

/**
 * Back to the state the markup ships in: both trackers present, both empty.
 *
 * The bars are laid out from the first frame and stay laid out — an estimate
 * arriving fills them in rather than making them appear. Waiting on seven month
 * files before drawing the shape of the screen is what made a slow start read as
 * a broken one.
 */
function resetGoals(): void {
  $("goals").classList.add("pending");
  $("p-nums").textContent = `${DASH} / ${DASH} g`;
  $("k-nums").textContent = `${DASH} kcal`;
  $("p-note").textContent = "";
  $("k-note").textContent = "";
  for (const id of ["p-fill", "k-fill"]) bar(id, 0, "");
  $("k-band").style.width = "0%";
}

function bar(id: string, fraction: number, state: string): void {
  const e = $(id);
  e.style.width = `${Math.min(Math.max(fraction, 0), 1) * 100}%`;
  e.className = state;
}

function renderGoals(d: Day, est: Estimate | null, cfg: Config, preview: boolean): void {
  if (!est) {
    resetGoals();
    $("stats").textContent = "Log a weight to get targets.";
    return;
  }
  $("goals").classList.remove("pending");

  const protein = dayProtein(d);
  const hit = protein >= est.proteinTarget;
  $("p-nums").textContent = `${round(protein)} / ${round(est.proteinTarget)} g`;
  bar("p-fill", protein / est.proteinTarget, hit ? "hit" : "");
  $("p-note").textContent = hit ? "Protein hit ✓" : `${round(est.proteinTarget - protein)} g to go`;

  // The band is centred on this day's stored goal, not on today's live
  // TDEE-plus-offset: the offset pins new goals, it never repaints old ones.
  // A past day that never pinned one shows a dash rather than a fabrication.
  const band = displayBand(cfg, est, d.goal_kcal, preview);
  if (!band) {
    $("k-nums").textContent = DASH;
    $("k-note").textContent = "No goal was recorded that day.";
    bar("k-fill", 0, "");
    $("k-band").style.width = "0%";
  } else {
    const kcal = dayKcal(d);
    const scale = Math.max(band.kcalUpper * 1.15, kcal * 1.05);
    $("k-nums").textContent = `${round(kcal)}  [${round(band.kcalLower)} – ${round(band.kcalUpper)}]`;
    bar("k-fill", kcal / scale, kcal > band.kcalUpper ? "over" : kcal >= band.kcalLower ? "hit" : "");
    $("k-band").style.left = `${(band.kcalLower / scale) * 100}%`;
    $("k-band").style.width = `${((band.kcalUpper - band.kcalLower) / scale) * 100}%`;

    // Over the top of the range says so and stops. No deficit is carried and no
    // catch-up is suggested — a cheat day is just a cheat day. See spec.md.
    $("k-note").textContent =
      kcal > band.kcalUpper
        ? "Over for today. Reset tomorrow."
        : kcal >= band.kcalLower
          ? `In range · room for ${round(band.kcalUpper - kcal)} more`
          : `${round(band.kcalLower - kcal)} more to reach range · ${round(band.kcalUpper - kcal)} to spare`;
  }

  // Today carries only what bears on today's targets; the trend lives on Trend.
  $("stats").textContent = `TDEE ${round(est.tdee)}`;
}

function renderItems(d: Day): void {
  const ul = $("items");
  ul.replaceChildren();
  for (const item of d.items) {
    const li = document.createElement("li");

    const name = document.createElement("span");
    name.className = "name";
    name.textContent = item.name;

    const macros = document.createElement("span");
    macros.className = "macros";
    macros.textContent = `${item.kcal} kcal / ${item.protein_g} g`;

    const del = document.createElement("button");
    del.textContent = "×";
    del.title = "Delete";
    del.addEventListener("click", () =>
      commit((x) => {
        x.items = x.items.filter((i) => i.id !== item.id);
      }),
    );

    li.append(name, macros, del);
    ul.append(li);
  }
}

// ---------------------------------------------------------------- food entry
//
// One description is one entry. Estimate only fills the two number fields, so
// the model is a convenience over the manual path rather than a separate flow
// with its own review step — and anything it gets wrong is fixed by typing over
// it before pressing Add.

/** Set when the numbers currently in the boxes came from the model. */
let estimatedBy: string | null = null;
/** The model's sd on those numbers. Voided together with the tag: typing over
 *  the numbers breaks the correspondence the sd was judged against. */
let estimatedSd: number | null = null;
/** Ephemeral photo attached to the entry currently being drafted. Held in
 *  memory only — never synced to the data repo — so the user can tweak the
 *  description and re-estimate with photo + text, then dropped on Add or clear. */
let attachedPhoto: FoodImage | null = null;
/** True while #f-desc still holds the untouched description the model wrote
 *  from the current photo, so retaking a photo replaces it cleanly while
 *  preserving any text the user typed themselves. */
let descFromModel = false;
/** Monotonic generation + abort handle so a newer snap, photo removal, or form
 *  submit never lets an older in-flight estimate overwrite current fields. */
let estimateSeq = 0;
let estimateAbort: AbortController | null = null;

const desc = () => $<HTMLTextAreaElement>("f-desc").value.trim();

function cancelEstimate(): void {
  estimateSeq++;
  estimateAbort?.abort();
  estimateAbort = null;
  $<HTMLButtonElement>("f-estimate").disabled = false;
}

function setPhoto(img: FoodImage | null): void {
  attachedPhoto = img;
  const preview = $("photo-preview");
  const thumb = $<HTMLImageElement>("photo-thumb");
  const cam = $<HTMLButtonElement>("f-camera");
  const label = $("f-camera-label");
  if (img) {
    thumb.src = toDataUrl(img);
    preview.hidden = false;
    cam.classList.add("has-photo");
    cam.setAttribute("aria-label", "Retake photo");
    label.textContent = "Retake";
  } else {
    preview.hidden = true;
    thumb.removeAttribute("src");
    cam.classList.remove("has-photo");
    cam.setAttribute("aria-label", "Take photo");
    label.textContent = "Photo";
  }
}

async function runEstimate(describe: boolean): Promise<void> {
  const text = desc();
  const image = attachedPhoto ?? undefined;
  if (!text && !image) return msg("food-msg", "Describe the food or take a photo first.", "err");

  const cfg = cachedConfig();
  if (!cfg) return msg("food-msg", "Save your config first.", "err");

  const s = loadSettings();
  const provider = cfg.llm.provider;
  const key = provider === "openai" ? s?.openaiKey : s?.anthropicKey;
  if (!key) return msg("food-msg", `No ${provider} API key yet — add one in Settings.`, "err");

  cancelEstimate();
  const seq = ++estimateSeq;
  const ac = new AbortController();
  estimateAbort = ac;

  const button = $<HTMLButtonElement>("f-estimate");
  button.disabled = true;
  msg("food-msg", image ? "Estimating from photo…" : "Estimating…");
  try {
    const est = await estimateFood(
      {
        text: describe ? undefined : text,
        image,
        describe,
      },
      { provider, model: cfg.llm.model, key },
      ac.signal,
    );
    if (seq !== estimateSeq) return;
    if (describe && est.description && (!desc() || descFromModel)) {
      $<HTMLTextAreaElement>("f-desc").value = est.description;
      descFromModel = true;
    }
    $<HTMLInputElement>("f-kcal").value = String(est.kcal);
    $<HTMLInputElement>("f-protein").value = String(est.protein_g);
    estimatedBy = cfg.llm.model;
    estimatedSd = est.kcal_sd ?? null;
    msg(
      "food-msg",
      image
        ? "Estimated from photo — edit description to re-estimate, or Add."
        : "Estimated — edit either number, then Add.",
      "ok",
    );
  } catch (err) {
    if (seq !== estimateSeq || (err as Error).name === "AbortError") return;
    msg("food-msg", (err as Error).message, "err");
  } finally {
    if (seq === estimateSeq) {
      button.disabled = false;
      estimateAbort = null;
    }
  }
}

async function handlePhotoFile(file: Blob): Promise<void> {
  cancelEstimate();
  const seq = ++estimateSeq;
  msg("food-msg", "Preparing photo…");
  try {
    const img = await preparePhoto(file);
    if (seq !== estimateSeq) return;
    setPhoto(img);
    await runEstimate(!desc() || descFromModel);
  } catch (err) {
    if (seq !== estimateSeq) return;
    msg("food-msg", (err as Error).message, "err");
  }
}

export function initToday(d: TodayDeps): void {
  deps = d;

  $("prev-day").addEventListener("click", () => d.goTo(addDays(d.day(), -1)));

  /**
   * One day past today and no further: tomorrow is the meal-prep scratch space,
   * and anything beyond it is a calendar nobody asked for.
   */
  $("next-day").addEventListener("click", () => {
    const cur = d.day();
    if (cur >= addDays(todayKey(), 1)) return;
    d.goTo(addDays(cur, 1));
  });

  // Toggles both ways, so a day can be deliberately put back down once it is
  // dealt with rather than only by walking away from it.
  $("day-lock").addEventListener("click", () => {
    unlocked = !unlocked;
    renderLock(d.day());
  });

  $("weight-form").addEventListener("submit", async (e) => {
    e.preventDefault();
    const kg = num("f-weight");
    if (!Number.isFinite(kg) || kg <= 0) return;
    await commit((x) => {
      x.weight_kg = kg;
    });
  });

  $("f-desc").addEventListener("input", () => {
    descFromModel = false;
  });

  // Desktop convenience: pasting a food photo or screenshot directly into the
  // description box attaches it through the same pipeline as the camera button.
  $("f-desc").addEventListener("paste", (e) => {
    if ($<HTMLFieldSetElement>("day-edit").disabled) return;
    const items = (e as ClipboardEvent).clipboardData?.items;
    if (!items) return;
    for (const item of items) {
      if (item.type.startsWith("image/")) {
        const file = item.getAsFile();
        if (file) {
          e.preventDefault();
          void handlePhotoFile(file);
          return;
        }
      }
    }
  });

  for (const id of ["f-kcal", "f-protein"]) {
    // Typing over an estimate makes it the user's number, not the model's.
    $(id).addEventListener("input", () => {
      estimatedBy = null;
      estimatedSd = null;
    });
  }

  $("f-camera").addEventListener("click", () => {
    $<HTMLInputElement>("f-photo").click();
  });

  $("f-photo").addEventListener("change", () => {
    const input = $<HTMLInputElement>("f-photo");
    const file = input.files?.[0];
    // Reset immediately so taking another photo or picking the same file again
    // still fires change.
    input.value = "";
    if (file) void handlePhotoFile(file);
  });

  $("f-photo-clear").addEventListener("click", () => {
    cancelEstimate();
    setPhoto(null);
    descFromModel = false;
    msg("food-msg", "");
  });

  $("f-estimate").addEventListener("click", () => {
    void runEstimate(!desc() && attachedPhoto !== null);
  });

  $("food-form").addEventListener("submit", async (e) => {
    e.preventDefault();
    const name = desc();
    if (!name) return msg("food-msg", "Describe the food first.", "err");
    const kcal = num("f-kcal");
    const protein = num("f-protein");
    if (!Number.isFinite(kcal) || kcal < 0 || !Number.isFinite(protein) || protein < 0) {
      return msg("food-msg", "Enter non-negative numbers for calories and protein.", "err");
    }
    const item: FoodItem = {
      id: crypto.randomUUID(),
      at: nowStamp(),
      name,
      kcal,
      protein_g: protein,
      ...(estimatedBy ? { model: estimatedBy } : {}),
      ...(estimatedBy && estimatedSd !== null ? { kcal_sd: estimatedSd } : {}),
    };
    cancelEstimate();
    ($("food-form") as HTMLFormElement).reset();
    setPhoto(null);
    descFromModel = false;
    estimatedBy = null;
    estimatedSd = null;
    msg("food-msg", "");
    $("f-desc").focus();
    await commit((x) => {
      x.items.push(item);
    });
  });

  $("f-logging").addEventListener("change", async () => {
    const on = $<HTMLInputElement>("f-logging").checked;
    await commit((x) => {
      if (on) x.logging = "complete";
      else delete x.logging;
    });
  });
}
