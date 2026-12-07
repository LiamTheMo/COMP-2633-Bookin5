import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { addDays, localNow } from "../../src/domain/time.js";

/*
 * Drives the built server (dist/mcp.js) over stdio, the way Claude Desktop does.
 * A preload logs every fetch, or blocks the network; a fake `open` command
 * records the browser hand-off instead of opening a browser.
 * The offline part always runs; the live part needs LIVE=1.
 */
const SERVER = new URL("../../dist/mcp.js", import.meta.url).pathname;
const live = process.env.LIVE === "1";
const dir = mkdtempSync(join(tmpdir(), "bookin5-e2e-"));

const preload = (body: string) => `data:text/javascript,${encodeURIComponent(body)}`;
const LOG_FETCH = preload(`
  import { appendFileSync } from "node:fs";
  const real = globalThis.fetch;
  globalThis.fetch = (url, init) => {
    appendFileSync(process.env.FETCH_LOG, JSON.stringify({ url: String(url), at: Date.now(), body: String(init?.body ?? "") }) + "\\n");
    return real(url, init);
  };`);
const BLOCK_FETCH = preload(`globalThis.fetch = () => Promise.reject(new TypeError("fetch failed: blocked by test"));`);

// Fake browser launchers: record the URL instead of opening it.
const bin = join(dir, "bin");
const openLog = join(dir, "open.log");
mkdirSync(bin);
for (const name of ["open", "xdg-open"]) {
  writeFileSync(join(bin, name), `#!/bin/sh\necho "$@" >> "${openLog}"\n`);
  chmodSync(join(bin, name), 0o755);
}

interface Server {
  client: Client;
  call: (name: string, args?: Record<string, unknown>) => Promise<{ error: boolean; text: string; json: any }>;
  settings: string;
  fetchLog: string;
}

async function start(preloadUrl: string, label: string): Promise<Server> {
  const settings = join(dir, `${label}-settings.json`);
  const fetchLog = join(dir, `${label}-fetch.log`);
  const client = new Client({ name: "e2e", version: "0" });
  await client.connect(
    new StdioClientTransport({
      command: process.execPath,
      args: ["--import", preloadUrl, SERVER],
      env: {
        ...(process.env as Record<string, string>),
        PATH: `${bin}${delimiter}${process.env.PATH}`,
        BOOKIN5_SETTINGS: settings,
        FETCH_LOG: fetchLog,
      },
      stderr: "pipe",
    }),
  );
  const call = async (name: string, args: Record<string, unknown> = {}) => {
    const r = (await client.callTool({ name, arguments: args })) as { isError?: boolean; content: { text: string }[] };
    const text = r.content[0]!.text;
    let json: any;
    try {
      json = JSON.parse(text);
    } catch {
      json = undefined;
    }
    return { error: r.isError === true, text, json };
  };
  return { client, call, settings, fetchLog };
}

const today = localNow(new Date()).date;
const tomorrow = addDays(today, 1);
const toMin = (hhmm: string) => Number(hhmm.slice(0, 2)) * 60 + Number(hhmm.slice(3));
const opened = () => (existsSync(openLog) ? readFileSync(openLog, "utf8").trim().split("\n").filter(Boolean) : []);
const fetches = (s: Server) =>
  existsSync(s.fetchLog)
    ? readFileSync(s.fetchLog, "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l) as { url: string; at: number; body: string })
    : [];

describe.skipIf(!existsSync(SERVER))("MCP server, offline", () => {
  let s: Server;
  beforeAll(async () => {
    s = await start(BLOCK_FETCH, "offline");
  });
  afterAll(() => s.client.close());

  it("lists exactly the seven tools, none taking credentials", async () => {
    const { tools } = await s.client.listTools();
    expect(tools.map((t) => t.name).sort()).toEqual(
      ["get_availability", "get_settings", "list_rooms", "next_free_slot", "open_booking_page", "search_rooms", "update_settings"],
    );
    for (const t of tools) {
      const props = Object.keys((t.inputSchema as { properties?: object }).properties ?? {});
      expect(props.filter((p) => /pass|token|user|login|credential|secret/i.test(p))).toEqual([]);
      expect(t.description).not.toMatch(/\bN?FR\d/);
    }
  });

  it("returns LIBRARY_UNAVAILABLE from every network tool when the site is blocked, and keeps running", async () => {
    const calls: [string, Record<string, unknown>][] = [
      ["list_rooms", {}],
      ["get_availability", { roomId: 7561, date: tomorrow }],
      ["search_rooms", { date: tomorrow, start: "13:00", end: "15:00", partySize: 2 }],
      ["next_free_slot", { roomId: 7561 }],
      ["open_booking_page", { roomId: 7561, date: tomorrow }],
    ];
    for (const [name, args] of calls) {
      const r = await s.call(name, args);
      expect(r.error, name).toBe(true);
      expect(r.text, name).toMatch(/^LIBRARY_UNAVAILABLE: LibCal could not be reached/);
    }
    expect(opened()).toEqual([]); // never opens a room it could not confirm
    expect((await s.call("get_settings")).error).toBe(false);
  });

  it("rejects rule-breaking requests before touching the network", async () => {
    const bad: [Record<string, unknown>, RegExp][] = [
      [{ start: "13:10", end: "15:00" }, /30-minute boundary/],
      [{ start: "10:00", end: "15:00" }, /at most 240 minutes/],
      [{ start: "12:00", end: "18:00", durationMinutes: 270 }, /at most 240 minutes/],
      [{ start: "13:00", end: "14:00", durationMinutes: 90 }, /does not fit/],
      [{ start: "15:00", end: "13:00" }, /end time must be after/],
      [{ start: "1pm", end: "15:00" }, /HH:mm/],
      [{ date: addDays(today, 8), start: "13:00", end: "15:00" }, /7 days ahead/],
      [{ date: addDays(today, -1), start: "13:00", end: "15:00" }, /in the past/],
      [{ date: "2026-02-30", start: "13:00", end: "15:00" }, /not a valid/],
    ];
    for (const [args, message] of bad) {
      const r = await s.call("search_rooms", { date: tomorrow, partySize: 2, ...args });
      expect(r.error, JSON.stringify(args)).toBe(true);
      expect(r.text, JSON.stringify(args)).toMatch(new RegExp(`^POLICY_VIOLATION: .*${message.source}`));
    }
    expect((await s.call("next_free_slot", { roomId: 7561, durationMinutes: 300 })).text).toMatch(/30-240 minutes/);
    expect((await s.call("get_availability", { roomId: 7561, date: addDays(today, 9) })).text).toMatch(/7 days ahead/);
    expect((await s.call("open_booking_page", { roomId: 7561, date: "tomorrow" })).text).toMatch(/not a valid/);
  });

  it("rejects wrongly typed input at the schema", async () => {
    expect((await s.call("search_rooms", { date: tomorrow, start: "13:00", end: "15:00", partySize: 0 })).error).toBe(true);
    expect((await s.call("get_availability", { roomId: "1-B", date: tomorrow })).error).toBe(true);
    expect((await s.call("search_rooms", { date: tomorrow, start: "13:00", end: "15:00", partySize: 2, category: "Basement" })).error).toBe(true);
  });

  it("asks for a party size until a default is saved, and saves only preferences", async () => {
    const noSize = await s.call("search_rooms", { date: tomorrow, start: "13:00", end: "15:00" });
    expect(noSize.text).toMatch(/^POLICY_VIOLATION: How many people/);
    expect((await s.call("search_rooms", { date: tomorrow, start: "13:00", end: "15:00", partySize: 2, favouritesOnly: true })).text).toMatch(
      /No favourite rooms are saved/,
    );

    const saved = await s.call("update_settings", { defaultPartySize: 4, favouriteRoomIds: [7561, 7575] });
    expect(saved.json).toMatchObject({ defaultPartySize: 4, favouriteRoomIds: [7561, 7575] });
    await s.call("update_settings", { defaultPartySize: 3 });
    expect((await s.call("get_settings")).json).toMatchObject({ path: s.settings, defaultPartySize: 3, favouriteRoomIds: [7561, 7575] });
    expect(JSON.parse(readFileSync(s.settings, "utf8"))).toEqual({ defaultPartySize: 3, favouriteRoomIds: [7561, 7575] });

    // With a default saved, the search gets past validation and only fails on the blocked network.
    expect((await s.call("search_rooms", { date: tomorrow, start: "13:00", end: "15:00" })).text).toMatch(/^LIBRARY_UNAVAILABLE/);
  });

  it("made no network request except to the blocked fetch", () => {
    expect(fetches(s)).toEqual([]); // the block preload replaces fetch, so nothing was logged or sent
  });
});

describe.skipIf(!live || !existsSync(SERVER))("MCP server, live against the MRU library site", () => {
  let s: Server;
  beforeAll(async () => {
    s = await start(LOG_FETCH, "live");
  });
  afterAll(() => s.client.close());

  it("lists the library's group rooms", async () => {
    const r = await s.call("list_rooms");
    expect(r.error).toBe(false);
    const rooms = r.json as { id: number; name: string; grouping: string; capacity: number; favourite: boolean }[];
    expect(rooms.length).toBeGreaterThan(20);
    expect(new Set(rooms.map((x) => x.id)).size).toBe(rooms.length);
    for (const room of rooms) {
      expect(room.grouping).toMatch(/group rooms?/i);
      expect(room.capacity).toBeGreaterThan(1);
      expect(room.favourite).toBe(false);
    }
    expect(rooms.find((x) => x.id === 7561)?.name).toBe("1-B group room (1st floor, EL1136)");
  }, 30_000);

  it("finds rooms for 4 people, 2 h between 13:00 and 17:00, best first, in under 5 s", async () => {
    const started = Date.now();
    const r = await s.call("search_rooms", { date: tomorrow, start: "13:00", end: "17:00", durationMinutes: 120, partySize: 4 });
    expect(Date.now() - started).toBeLessThan(5000);
    expect(r.error).toBe(false);
    const { matches, nextAvailable } = r.json;
    for (const m of matches) {
      expect(m.room.capacity).toBeGreaterThanOrEqual(4);
      expect(toMin(m.end) - toMin(m.start)).toBe(120);
      expect(toMin(m.start)).toBeGreaterThanOrEqual(780);
      expect(toMin(m.end)).toBeLessThanOrEqual(1020);
    }
    const starts = matches.map((m: { start: string }) => m.start);
    expect(starts).toEqual([...starts].sort());
    const matched = new Set(matches.map((m: { room: { id: number } }) => m.room.id));
    for (const a of nextAvailable) {
      expect(matched.has(a.room.id)).toBe(false);
      expect(toMin(a.end) - toMin(a.start)).toBe(120);
    }
    expect(matches.length + nextAvailable.length).toBeGreaterThan(0);

    // Each match really is free: it sits inside one of that room's free windows.
    for (const m of matches.slice(0, 3)) {
      const day = await s.call("get_availability", { roomId: m.room.id, date: tomorrow });
      expect(day.json.free.some((w: { start: string; end: string }) => w.start <= m.start && w.end >= m.end)).toBe(true);
    }
  }, 30_000);

  it("answers 10 different searches, each in under 5 s (NFR1)", async () => {
    // Spread over the 7-day horizon so most searches miss the 60 s grid cache.
    const times: number[] = [];
    for (let i = 0; i < 10; i++) {
      const started = Date.now();
      const r = await s.call("search_rooms", {
        date: addDays(today, 1 + (i % 7)),
        start: i % 2 ? "10:00" : "14:00",
        end: i % 2 ? "13:00" : "18:00",
        durationMinutes: 60 + 30 * (i % 3),
        partySize: 2 + (i % 4),
      });
      times.push(Date.now() - started);
      expect(r.error).toBe(false);
    }
    console.log(`NFR1 search times (ms): ${times.join(", ")}`);
    for (const t of times) expect(t).toBeLessThan(5000);
  }, 120_000);

  it("ranks the smallest room that fits first at the same start time", async () => {
    const r = await s.call("search_rooms", { date: tomorrow, start: "22:00", end: "23:00", partySize: 2 });
    const at = r.json.matches.filter((m: { start: string }) => m.start === "22:00").map((m: { room: { capacity: number } }) => m.room.capacity);
    expect(at).toEqual([...at].sort((a: number, b: number) => a - b));
  }, 30_000);

  it("filters by amenity and floor", async () => {
    const video = await s.call("search_rooms", { date: tomorrow, start: "12:00", end: "20:00", durationMinutes: 60, partySize: 2, videoConferencing: true });
    for (const m of [...video.json.matches, ...video.json.nextAvailable]) expect(m.room.features.videoConferencing).toBe(true);
    const first = await s.call("search_rooms", {
      date: tomorrow,
      start: "12:00",
      end: "20:00",
      durationMinutes: 60,
      partySize: 2,
      category: "Group Rooms - 1st Floor",
    });
    for (const m of [...first.json.matches, ...first.json.nextAvailable]) expect(m.room.grouping).toBe("Group Rooms - 1st Floor");
  }, 30_000);

  it("accepts a 4-hour search", async () => {
    const r = await s.call("search_rooms", { date: tomorrow, start: "08:00", end: "24:00", durationMinutes: 240, partySize: 2 });
    expect(r.error).toBe(false);
  }, 30_000);

  it("refuses a window after the 2nd floor closes, naming its hours", async () => {
    const day = await s.call("get_availability", { roomId: 7575, date: tomorrow });
    const close = day.json.open.at(-1).end as string;
    if (close >= "23:00") return; // open late tomorrow: nothing to check
    const start = close;
    const end = `${String(Number(close.slice(0, 2)) + 1).padStart(2, "0")}:${close.slice(3)}`;
    const r = await s.call("search_rooms", { date: tomorrow, start, end, partySize: 2, category: "Group Rooms - 2nd & 3rd Floor" });
    expect(r.text).toMatch(new RegExp(`^POLICY_VIOLATION: .*bookable hours that day: .*-${close}`));
  }, 30_000);

  it("finds when a room is next free, and the day view agrees", async () => {
    const r = await s.call("next_free_slot", { roomId: 7561, durationMinutes: 60 });
    expect(r.error).toBe(false);
    if (r.json.message) return; // booked solid for a week: nothing more to check
    expect(r.json.date >= today && r.json.date <= addDays(today, 7)).toBe(true);
    const day = await s.call("get_availability", { roomId: 7561, date: r.json.date });
    expect(day.json.free.some((w: { start: string; end: string }) => w.start <= r.json.start && w.end >= r.json.end)).toBe(true);
  }, 60_000);

  it("uses favourites and the saved party size", async () => {
    await s.call("update_settings", { defaultPartySize: 2, favouriteRoomIds: [7561, 7562] });
    const rooms = (await s.call("list_rooms")).json as { id: number; favourite: boolean }[];
    expect(rooms.filter((x) => x.favourite).map((x) => x.id)).toEqual([7561, 7562]);
    const r = await s.call("search_rooms", { date: tomorrow, start: "08:00", end: "24:00", durationMinutes: 30, favouritesOnly: true });
    expect(r.json.partySize).toBe(2);
    for (const m of r.json.matches) expect([7561, 7562]).toContain(m.room.id);
  }, 30_000);

  it("opens the Book Now page for a real room, and refuses an unknown one", async () => {
    const before = opened().length;
    const bad = await s.call("open_booking_page", { roomId: 1, date: tomorrow });
    expect(bad.text).toMatch(/^POLICY_VIOLATION: The library site does not list room 1/);
    expect(opened().length).toBe(before);

    const r = await s.call("open_booking_page", { roomId: 7561, date: tomorrow });
    expect(r.json).toMatchObject({ opened: true, url: `https://librarycal.mtroyal.ca/space/7561?date=${tomorrow}` });
    // `open` returns once the launcher is spawned, so give the fake a moment to log.
    await expect.poll(() => opened().at(-1), { timeout: 3000 }).toContain(`https://librarycal.mtroyal.ca/space/7561?date=${tomorrow}`);

    // With a free start and end, the page opens with that time selected (FR4).
    const day = await s.call("get_availability", { roomId: 7561, date: tomorrow });
    const w = day.json.free.find((f: { start: string; end: string }) => toMin(f.end) - toMin(f.start) >= 60);
    if (!w) return; // booked solid tomorrow: nothing more to check
    const end = `${String(Math.floor((toMin(w.start) + 60) / 60)).padStart(2, "0")}:${w.start.slice(3)}`;
    const timed = await s.call("open_booking_page", { roomId: 7561, date: tomorrow, start: w.start, end });
    expect(timed.error).toBe(false);
    expect(timed.json.opened).toBe(true);
    expect(timed.json.url).toMatch(/^https:\/\/librarycal\.mtroyal\.ca\//);
    await expect.poll(() => opened().at(-1), { timeout: 3000 }).toContain(timed.json.url);
  }, 30_000);

  it("only read public library pages, at most one request per second", () => {
    const log = fetches(s);
    expect(log.length).toBeGreaterThan(0);
    for (const f of log) {
      const url = new URL(f.url);
      expect(url.origin).toBe("https://librarycal.mtroyal.ca");
      expect(url.pathname).toMatch(/^\/(spaces\/availability\/grid|spaces|space\/\d+)$/);
      expect(f.body).not.toMatch(/pass|login/i);
    }
    for (let i = 1; i < log.length; i++) expect(log[i]!.at - log[i - 1]!.at).toBeGreaterThanOrEqual(990);
  });
});
