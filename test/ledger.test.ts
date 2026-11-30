import { afterAll, beforeAll, expect, it } from "vitest";
import { testDb } from "./helpers/db";
import { readEvents, record } from "../src/ledger";
import { withTx } from "../src/db";

let t: Awaited<ReturnType<typeof testDb>>;
beforeAll(async () => { t = await testDb(); });
afterAll(async () => { await t.drop(); });

const at = new Date("2026-01-01T00:00:00.000Z");
const ev = (handle: string) => ({
    type: "account.created" as const, subject: `A-${handle}`, data: { handle, role: "contributor" as const },
});

it("appends events with an increasing seq and the time that the caller gives", async () => {
    const a = await withTx(t.pool, (tx) => record(tx, "calc", "system", ev("ann"), at));
    const b = await withTx(t.pool, (tx) => record(tx, "calc", "system", ev("bob"), at));
    expect(typeof a).toBe("number");
    expect(b).toBeGreaterThan(a);
    const events = await readEvents(t.pool, { afterSeq: a - 1 });
    expect(events.map((e) => e.subject)).toEqual(["A-ann", "A-bob"]);
    expect(events[0].time.toISOString()).toBe("2026-01-01T00:00:00.000Z");
});

it("refuses an update, a delete, and a truncate of the ledger", async () => {
    await expect(t.pool.query("UPDATE ledger SET actor = 'x'")).rejects.toThrow();
    await expect(t.pool.query("UPDATE ledger SET actor = 'x' WHERE false")).rejects.toThrow();
    await expect(t.pool.query("DELETE FROM ledger")).rejects.toThrow();
    await expect(t.pool.query("TRUNCATE ledger")).rejects.toThrow();
});

it("rolls back the event when the transaction fails", async () => {
    const before = (await readEvents(t.pool)).length;
    await expect(withTx(t.pool, async (tx) => {
        await record(tx, "calc", "system", ev("cat"), at);
        throw new Error("boom");
    })).rejects.toThrow("boom");
    expect((await readEvents(t.pool)).length).toBe(before);
});
