// Three-way day merges, outbox / sync concurrency guarantees, GitHub auth error
// detection, store revision / subscription, and memoized derived history.
import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it } from "node:test";

import { defaultConfig } from "../src/core/config.js";
import { historyFor, trendFor } from "../src/services/derived.js";
import { getFile, HttpError, isAuthError } from "../src/services/github.js";
import { saveSettings } from "../src/services/settings.js";
import {
  cachedDay,
  flush,
  invalidateMonths,
  mergeDay,
  onChange,
  pendingWrites,
  readMonth,
  revision,
  saveConfig,
  updateDay,
} from "../src/services/store.js";
import type { Day, FoodItem, MonthFile, Session } from "../src/core/types.js";

const item = (id: string, at: string, kcal = 500): FoodItem => ({
  id,
  at,
  name: `food-${id}`,
  kcal,
  protein_g: 25,
});

const session = (id: string, at: string, name = "Push"): Session => ({
  id,
  at,
  name,
  exercises: [{ name: "Bench", sets: [{ weight_kg: 80, reps: 8 }] }],
});

describe("mergeDay", () => {
  it("keeps food items added concurrently on two devices and sorts by entry time", () => {
    const shared = item("a", "2026-07-25T08:00:00.000Z");
    const localNew = item("b", "2026-07-25T13:00:00.000Z");
    const remoteNew = item("c", "2026-07-25T10:30:00.000Z");

    const base: Day = { items: [shared] };
    const local: Day = { items: [shared, localNew] };
    const remote: Day = { items: [shared, remoteNew] };

    const merged = mergeDay(base, local, remote);
    assert.deepEqual(
      merged.items.map((x) => x.id),
      ["a", "c", "b"],
    );
  });

  it("honours a local deletion even when the item is still on the server", () => {
    const kept = item("a", "2026-07-25T08:00:00.000Z");
    const deleted = item("b", "2026-07-25T09:00:00.000Z");
    const remoteAdded = item("c", "2026-07-25T12:00:00.000Z");

    const base: Day = { items: [kept, deleted] };
    const local: Day = { items: [kept] };
    const remote: Day = { items: [kept, deleted, remoteAdded] };

    const merged = mergeDay(base, local, remote);
    assert.deepEqual(
      merged.items.map((x) => x.id),
      ["a", "c"],
    );
  });

  it("sorts legacy HH:MM stamps ahead of ISO instants after merging", () => {
    const legacy = item("old", "23:45");
    const instant = item("new", "2026-07-25T07:00:00.000Z");

    const merged = mergeDay(undefined, { items: [instant] }, { items: [legacy] });
    assert.deepEqual(
      merged.items.map((x) => x.id),
      ["old", "new"],
    );
  });

  it("merges sessions by id, keeps local edits, and omits the key when empty", () => {
    const s1 = session("s1", "2026-07-25T09:00:00.000Z", "Push");
    const s1Edited: Session = { ...s1, name: "Push Heavy" };
    const s2 = session("s2", "2026-07-25T17:00:00.000Z", "Pull");

    const merged = mergeDay(
      { items: [], sessions: [s1] },
      { items: [], sessions: [s1Edited] },
      { items: [], sessions: [s1, s2] },
    );
    assert.deepEqual(
      merged.sessions?.map((s) => [s.id, s.name]),
      [
        ["s1", "Push Heavy"],
        ["s2", "Pull"],
      ],
    );

    const noSessions = mergeDay({ items: [] }, { items: [] }, { items: [] });
    assert.equal("sessions" in noSessions, false);
  });

  it("lets a locally edited scalar win and otherwise defers to the server", () => {
    const base: Day = { weight_kg: 80, items: [] };
    // Local touched weight, remote touched logging: both survive.
    const merged = mergeDay(
      base,
      { weight_kg: 80.4, items: [] },
      { weight_kg: 80, items: [], logging: "complete" },
    );
    assert.equal(merged.weight_kg, 80.4);
    assert.equal(merged.logging, "complete");

    // Local cleared logging while remote did not change it: cleared stays absent.
    const cleared = mergeDay(
      { items: [], logging: "complete" },
      { items: [] },
      { items: [], logging: "complete" },
    );
    assert.equal(cleared.logging, undefined);
    assert.equal("logging" in cleared, false);
  });

  it("preserves write-once goal_kcal from whichever side holds it", () => {
    const fromRemote = mergeDay(undefined, { items: [] }, { items: [], goal_kcal: 2400 });
    assert.equal(fromRemote.goal_kcal, 2400);

    const fromLocal = mergeDay(undefined, { items: [], goal_kcal: 2450 }, { items: [], goal_kcal: 2400 });
    assert.equal(fromLocal.goal_kcal, 2450);
  });

  it("works cleanly when either base or remote is absent", () => {
    const a = item("a", "2026-07-25T08:00:00.000Z");
    const merged = mergeDay(undefined, { weight_kg: 79.5, items: [a] }, undefined);
    assert.equal(merged.weight_kg, 79.5);
    assert.deepEqual(merged.items, [a]);
  });
});

// ---------------------------------------------------------------- outbox / sync

function memoryStorage(): Storage {
  const map = new Map<string, string>();
  return {
    get length() {
      return map.size;
    },
    clear: () => map.clear(),
    getItem: (k: string) => map.get(k) ?? null,
    key: (i: number) => [...map.keys()][i] ?? null,
    removeItem: (k: string) => {
      map.delete(k);
    },
    setItem: (k: string, v: string) => {
      map.set(k, v);
    },
  };
}

function deferred<T = void>() {
  let resolve!: (v: T) => void;
  const promise = new Promise<T>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

function b64(s: string): string {
  return Buffer.from(s, "utf8").toString("base64");
}

function fromB64(s: string): string {
  return Buffer.from(s, "base64").toString("utf8");
}

describe("store sync races", () => {
  const origStorage = globalThis.localStorage;
  const origFetch = globalThis.fetch;

  beforeEach(() => {
    Object.defineProperty(globalThis, "localStorage", {
      value: memoryStorage(),
      configurable: true,
      writable: true,
    });
    saveSettings({
      repo: "u/r",
      branch: "main",
      pat: "tok",
      anthropicKey: "",
      openaiKey: "",
    });
    invalidateMonths(
      "2026-08",
      "2026-09",
      "2026-10",
      "2026-11",
      "2026-12",
      "2027-01",
      "2027-02",
      "2027-03",
      "2027-04",
    );
  });

  afterEach(() => {
    Object.defineProperty(globalThis, "localStorage", {
      value: origStorage,
      configurable: true,
      writable: true,
    });
    globalThis.fetch = origFetch;
  });

  it("keeps and re-flushes edits that arrive while a PUT is in flight", async () => {
    const server = new Map<string, { text: string; sha: string }>();
    const putGate = deferred();
    const putStarted = deferred();
    let putCount = 0;

    globalThis.fetch = (async (url: string | URL | Request, init?: RequestInit) => {
      const path = new URL(String(url)).pathname.split("/contents/")[1]!;
      if (init?.method === "PUT") {
        putCount++;
        const body = JSON.parse(String(init.body)) as { content: string };
        if (putCount === 1) {
          putStarted.resolve();
          await putGate.promise;
        }
        const sha = `sha-${putCount}`;
        server.set(path, { text: fromB64(body.content), sha });
        return new Response(JSON.stringify({ content: { sha } }), { status: 200 });
      }
      const existing = server.get(path);
      if (!existing) return new Response("not found", { status: 404 });
      return new Response(JSON.stringify({ content: b64(existing.text), sha: existing.sha }), {
        status: 200,
      });
    }) as typeof fetch;

    const a = item("a", "2026-08-10T08:00:00.000Z");
    const b = item("b", "2026-08-10T09:00:00.000Z");
    await updateDay("2026-08-10", (d) => d.items.push(a));

    const flushing = flush();
    await putStarted.promise;

    // A second edit lands while the first PUT is still awaiting GitHub.
    await updateDay("2026-08-10", (d) => d.items.push(b));
    putGate.resolve();
    await flushing;

    assert.equal(pendingWrites(), 0);
    assert.equal(putCount, 2);
    const saved = JSON.parse(server.get("data/2026/2026-08.json")!.text) as MonthFile;
    assert.deepEqual(
      saved.days["2026-08-10"]!.items.map((x) => x.id),
      ["a", "b"],
    );
  });

  it("coalesces concurrent flush() calls into a single in-flight drain", async () => {
    const putGate = deferred();
    const putStarted = deferred();
    let getCount = 0;
    let putCount = 0;

    globalThis.fetch = (async (_url: string | URL | Request, init?: RequestInit) => {
      if (init?.method === "PUT") {
        putCount++;
        putStarted.resolve();
        await putGate.promise;
        return new Response(JSON.stringify({ content: { sha: "sha-1" } }), { status: 200 });
      }
      getCount++;
      return new Response("not found", { status: 404 });
    }) as typeof fetch;

    await updateDay("2026-09-01", (d) => {
      d.weight_kg = 80;
    });
    // updateDay performed one GET (404) to initialize the month.
    getCount = 0;

    const p1 = flush();
    await putStarted.promise;
    const p2 = flush();
    const p3 = flush();
    putGate.resolve();
    await Promise.all([p1, p2, p3]);

    assert.equal(getCount, 1);
    assert.equal(putCount, 1);
    assert.equal(pendingWrites(), 0);
  });

  it("does not clobber dirty local edits on a server readMonth", async () => {
    const remoteMonth: MonthFile = { version: 1, days: { "2026-10-05": { weight_kg: 79, items: [] } } };
    let gets = 0;

    globalThis.fetch = (async () => {
      gets++;
      return new Response(JSON.stringify({ content: b64(JSON.stringify(remoteMonth)), sha: "s1" }), {
        status: 200,
      });
    }) as typeof fetch;

    // Seed remote, then edit locally (making the month dirty).
    await readMonth("2026-10", "server");
    await updateDay("2026-10-05", (d) => {
      d.weight_kg = 81.2;
    });

    // Simulate a refocus invalidation while the outbox still has unsynced edits.
    invalidateMonths("2026-10");
    gets = 0;
    const day = (await readMonth("2026-10", "server")).days["2026-10-05"]!;

    assert.equal(gets, 0);
    assert.equal(day.weight_kg, 81.2);
    assert.equal(pendingWrites(), 1);
  });

  it("preserves both mutations when two updateDay calls run concurrently", async () => {
    globalThis.fetch = (async () => new Response("not found", { status: 404 })) as typeof fetch;

    await readMonth("2026-11", "server");
    const a = item("a", "2026-11-01T08:00:00.000Z");
    const b = item("b", "2026-11-01T09:00:00.000Z");

    await Promise.all([
      updateDay("2026-11-01", (d) => d.items.push(a)),
      updateDay("2026-11-01", (d) => d.items.push(b)),
    ]);

    const day = cachedDay("2026-11-01");
    assert.deepEqual(
      day.items.map((x) => x.id),
      ["a", "b"],
    );
  });

  it("classifies 401 and permission 403 as auth errors, but not 403 rate limits or 500s", async () => {
    const s = { repo: "u/r", branch: "main", pat: "tok", anthropicKey: "", openaiKey: "" };
    const cases: [number, Record<string, string>, boolean][] = [
      [401, {}, true],
      [403, { "x-ratelimit-remaining": "4999" }, true],
      [403, { "x-ratelimit-remaining": "0" }, false],
      [403, { "retry-after": "60" }, false],
      [500, {}, false],
    ];
    for (const [status, headers, expected] of cases) {
      globalThis.fetch = (async () => new Response("err", { status, headers })) as typeof fetch;
      await assert.rejects(
        () => getFile(s, "config.json"),
        (err) => {
          assert.equal(isAuthError(err), expected, `status=${status} headers=${JSON.stringify(headers)}`);
          return true;
        },
      );
    }
  });

  it("busts GitHub's GET cache on unconditional reads while keeping conditional ETags clean", async () => {
    const s = { repo: "u/r", branch: "main", pat: "tok", anthropicKey: "", openaiKey: "" };
    const seen: { url: URL; ifNoneMatch: string | null }[] = [];

    globalThis.fetch = (async (url: string | URL | Request, init?: RequestInit) => {
      seen.push({
        url: new URL(String(url)),
        ifNoneMatch: new Headers(init?.headers).get("If-None-Match"),
      });
      return new Response(null, { status: 304 });
    }) as typeof fetch;

    await getFile(s, "config.json", null);
    await getFile(s, "config.json", '"e1"');

    assert.equal(seen[0]!.ifNoneMatch, "");
    assert.ok(seen[0]!.url.searchParams.has("_"), "unconditional GET should include cache-buster param");
    assert.equal(seen[1]!.ifNoneMatch, '"e1"');
    assert.equal(seen[1]!.url.searchParams.has("_"), false);
  });

  it("preserves the HTTP 409 error when conflict retries are exhausted", async () => {
    const initial: MonthFile = { version: 1, days: { "2027-03-01": { items: [] } } };
    globalThis.fetch = (async (_url: string | URL | Request, init?: RequestInit) => {
      if (init?.method === "PUT") return new Response("conflict", { status: 409 });
      return new Response(JSON.stringify({ content: b64(JSON.stringify(initial)), sha: "sha-stale" }), {
        status: 200,
      });
    }) as typeof fetch;

    await readMonth("2027-03", "server");
    await updateDay("2027-03-01", (d) => d.items.push(item("a", "2027-03-01T08:00:00.000Z")));

    await assert.rejects(
      () => flush(),
      (err) => {
        assert.ok(err instanceof HttpError);
        assert.equal(err.status, 409);
        assert.equal(err.auth, false);
        return true;
      },
    );
    assert.equal(pendingWrites(), 1);
  });

  it("still flushes later edits after a no-op flush() on an empty or orphaned outbox", async () => {
    let puts = 0;
    globalThis.fetch = (async (_url: string | URL | Request, init?: RequestInit) => {
      if (init?.method === "PUT") {
        puts++;
        return new Response(JSON.stringify({ content: { sha: `sha-${puts}` } }), { status: 200 });
      }
      return new Response("not found", { status: 404 });
    }) as typeof fetch;

    // Exact boot() / refresh() sequence: flush() with nothing queued must never
    // leave the single-flight lock stuck on a resolved promise.
    await flush();
    assert.equal(puts, 0);

    await updateDay("2027-04-01", (d) => d.items.push(item("a", "2027-04-01T08:00:00.000Z")));
    await flush();
    assert.equal(puts, 1);
    assert.equal(pendingWrites(), 0);

    // A second empty flush (e.g. tab refocus) plus a synchronous orphan drop
    // must also leave the lock clear for subsequent edits.
    await flush();
    localStorage.setItem("gainz.outbox", JSON.stringify({ "data/2027/2027-09.json": ["2027-09-01"] }));
    await flush();
    assert.equal(pendingWrites(), 0);

    await updateDay("2027-04-01", (d) => d.items.push(item("b", "2027-04-01T09:00:00.000Z")));
    await flush();
    assert.equal(puts, 2);
    assert.equal(pendingWrites(), 0);
  });

  it("pushes in one optimistic PUT using the stored SHA across back-to-back edits", async () => {
    const initial: MonthFile = { version: 1, days: { "2027-01-05": { items: [] } } };
    let remote = { text: JSON.stringify(initial), sha: "sha-0" };
    let gets = 0;
    let puts = 0;

    globalThis.fetch = (async (_url: string | URL | Request, init?: RequestInit) => {
      if (init?.method === "PUT") {
        puts++;
        const body = JSON.parse(String(init.body)) as { content: string; sha?: string };
        if (body.sha !== remote.sha) return new Response("conflict", { status: 409 });
        remote = { text: fromB64(body.content), sha: `sha-${puts}` };
        return new Response(JSON.stringify({ content: { sha: remote.sha } }), { status: 200 });
      }
      gets++;
      return new Response(JSON.stringify({ content: b64(remote.text), sha: remote.sha }), { status: 200 });
    }) as typeof fetch;

    // Initial read seeds cache, base, and SHA.
    await readMonth("2027-01", "server");
    assert.equal(gets, 1);
    gets = 0;

    // First edit flushes in 1 PUT, 0 GETs.
    const a = item("a", "2027-01-05T08:00:00.000Z");
    await updateDay("2027-01-05", (d) => d.items.push(a));
    await flush();
    assert.equal(gets, 0);
    assert.equal(puts, 1);

    // Second edit chains off PUT #1's returned SHA: still 0 GETs, 1 PUT.
    const b = item("b", "2027-01-05T09:00:00.000Z");
    await updateDay("2027-01-05", (d) => d.items.push(b));
    await flush();
    assert.equal(gets, 0);
    assert.equal(puts, 2);
    assert.equal(pendingWrites(), 0);
    const saved = JSON.parse(remote.text) as MonthFile;
    assert.deepEqual(
      saved.days["2027-01-05"]!.items.map((x) => x.id),
      ["a", "b"],
    );
  });

  it("falls back to GET + 3-way merge when an optimistic PUT hits 409 from another device", async () => {
    const shared = item("shared", "2027-02-01T07:00:00.000Z");
    const otherDevice = item("remote", "2027-02-01T08:00:00.000Z");
    const localNew = item("local", "2027-02-01T09:00:00.000Z");

    const baseMonth: MonthFile = { version: 1, days: { "2027-02-01": { items: [shared] } } };
    let remote = { text: JSON.stringify(baseMonth), sha: "sha-0" };
    let gets = 0;
    let puts = 0;

    globalThis.fetch = (async (_url: string | URL | Request, init?: RequestInit) => {
      if (init?.method === "PUT") {
        puts++;
        const body = JSON.parse(String(init.body)) as { content: string; sha?: string };
        if (body.sha !== remote.sha) return new Response("conflict", { status: 409 });
        remote = { text: fromB64(body.content), sha: `sha-${puts}` };
        return new Response(JSON.stringify({ content: { sha: remote.sha } }), { status: 200 });
      }
      gets++;
      return new Response(JSON.stringify({ content: b64(remote.text), sha: remote.sha }), { status: 200 });
    }) as typeof fetch;

    await readMonth("2027-02", "server");
    gets = 0;

    // Another device writes to GitHub behind our back, advancing remote SHA.
    const remoteUpdated: MonthFile = { version: 1, days: { "2027-02-01": { items: [shared, otherDevice] } } };
    remote = { text: JSON.stringify(remoteUpdated), sha: "sha-other" };

    // Local device logs its own food item and flushes: optimistic PUT gets 409,
    // falls back to GET + 3-way merge, and preserves both items.
    await updateDay("2027-02-01", (d) => d.items.push(localNew));
    await flush();

    assert.equal(puts, 2); // 1 rejected optimistic PUT + 1 merged PUT
    assert.equal(gets, 1); // 1 fallback GET
    assert.equal(pendingWrites(), 0);
    const saved = JSON.parse(remote.text) as MonthFile;
    assert.deepEqual(
      saved.days["2027-02-01"]!.items.map((x) => x.id),
      ["shared", "remote", "local"],
    );
    // Local cache also received the other device's item via the merge.
    assert.deepEqual(
      cachedDay("2027-02-01").items.map((x) => x.id),
      ["shared", "remote", "local"],
    );
  });

  it("drops an orphaned outbox entry when its cached body is missing", async () => {
    localStorage.setItem("gainz.outbox", JSON.stringify({ "data/2027/2027-02.json": ["2027-02-01"] }));
    globalThis.fetch = (async () => new Response("not found", { status: 404 })) as typeof fetch;

    await flush();
    assert.equal(pendingWrites(), 0);
  });

  it("bumps revision on real writes only and coalesces onChange notifications per tick", async () => {
    const remoteMonth: MonthFile = { version: 1, days: { "2026-12-01": { weight_kg: 80, items: [] } } };
    let etagMatched = false;

    globalThis.fetch = (async (_url: string | URL | Request, init?: RequestInit) => {
      const headers = new Headers(init?.headers);
      if (headers.get("If-None-Match") === '"e1"') {
        etagMatched = true;
        return new Response(null, { status: 304 });
      }
      return new Response(JSON.stringify({ content: b64(JSON.stringify(remoteMonth)), sha: "s1" }), {
        status: 200,
        headers: { etag: '"e1"' },
      });
    }) as typeof fetch;

    let calls = 0;
    const unsub = onChange(() => calls++);

    const r0 = revision();
    await readMonth("2026-12", "server");
    const r1 = revision();
    assert.equal(r1, r0 + 1);

    // 304 unchanged must NOT bump revision or notify.
    invalidateMonths("2026-12");
    await readMonth("2026-12", "server");
    assert.equal(etagMatched, true);
    assert.equal(revision(), r1);

    // Let the first microtask drain before testing coalescing.
    await Promise.resolve();
    calls = 0;

    // Two synchronous config changes in the same tick coalesce into one notification.
    const cfg = defaultConfig();
    saveConfig(cfg);
    saveConfig({ ...cfg, goal: { ...cfg.goal, kcalOffset: -300 } });
    // Re-saving the exact same config does not bump revision again.
    const rAfterTwo = revision();
    saveConfig({ ...cfg, goal: { ...cfg.goal, kcalOffset: -300 } });
    assert.equal(revision(), rAfterTwo);
    assert.equal(calls, 0); // not fired synchronously

    await Promise.resolve();
    assert.equal(calls, 1);

    // Unsubscribing stops further notifications.
    unsub();
    await updateDay("2026-12-01", (d) => {
      d.weight_kg = 80.5;
    });
    await Promise.resolve();
    assert.equal(calls, 1);
  });

  it("memoizes historyFor and trendFor by (revision, viewDay, today) and recomputes automatically on writes", async () => {
    globalThis.fetch = (async () => new Response("not found", { status: 404 })) as typeof fetch;

    // No config yet -> null.
    assert.equal(historyFor("2026-12-10"), null);
    assert.equal(trendFor("2026-12-10", "2026-12-10"), null);

    const cfg = defaultConfig();
    saveConfig(cfg);
    await updateDay("2026-12-09", (d) => {
      d.weight_kg = 80;
    });
    await updateDay("2026-12-10", (d) => {
      d.weight_kg = 79.8;
      d.items = [item("f1", "2026-12-10T12:00:00.000Z", 2400)];
      d.logging = "complete";
    });

    const first = historyFor("2026-12-10");
    const second = historyFor("2026-12-10");
    assert.ok(first);
    assert.strictEqual(first, second);
    assert.equal(first.est?.samples.length, 2);

    const trend1 = trendFor("2026-12-10", "2026-12-10");
    const trend2 = trendFor("2026-12-10", "2026-12-10");
    assert.ok(trend1);
    assert.strictEqual(trend1, trend2);
    assert.strictEqual(trend1.est, first.est);
    assert.equal(trend1.week.logged, 1);
    assert.equal(trend1.week.weighed, 2);
    assert.equal(trend1.calories[trend1.calories.length - 1]?.kcal, 2400);

    // Switching viewDay recomputes without needing a revision bump.
    const earlier = historyFor("2026-12-09");
    assert.ok(earlier);
    assert.notStrictEqual(earlier, first);
    assert.equal(earlier.est?.samples.length, 1);

    // Writing a new workout or weight bumps revision and invalidates both memos automatically.
    const beforeWrite = historyFor("2026-12-10")!;
    const trendBeforeWrite = trendFor("2026-12-10", "2026-12-10")!;
    await updateDay("2026-12-10", (d) => {
      d.sessions = [session("s1", "2026-12-10T10:00:00.000Z")];
    });
    const afterWrite = historyFor("2026-12-10")!;
    const trendAfterWrite = trendFor("2026-12-10", "2026-12-10")!;
    assert.notStrictEqual(afterWrite, beforeWrite);
    assert.notStrictEqual(trendAfterWrite, trendBeforeWrite);
    assert.equal(afterWrite.past.get("2026-12-10")?.sessions?.length, 1);
    assert.equal(trendAfterWrite.sessions.length, 1);
    assert.equal(trendAfterWrite.week.sessions, 1);

    // Changing config also bumps revision and invalidates trendFor automatically.
    saveConfig({ ...cfg, strength: { ...cfg.strength, windowDays: 28 } });
    const trendAfterConfig = trendFor("2026-12-10", "2026-12-10")!;
    assert.notStrictEqual(trendAfterConfig, trendAfterWrite);
    assert.equal(trendAfterConfig.cfg.strength.windowDays, 28);
  });
});
