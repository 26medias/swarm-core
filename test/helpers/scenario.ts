import { join, next, type Capabilities, type LeaseView, type UnitView, type WorkTree } from "../../src/desk";
import type { TestAccount, TestCtx } from "./ctx";

const capabilities: Capabilities = {
    os: "linux",
    arch: "x64",
    cpuCores: 8,
    ramGb: 16,
    diskFreeGb: 50,
    gpus: [],
    tools: ["git", "node"],
    parallel: 1,
};

/** A valid input for `join`. */
export const joinInput = { capabilities, clientName: "test-cli", modelName: "test-model" };

/** Joins and takes the next unit for the account. Throws if no unit comes. */
export async function takeUnit(
    t: TestCtx,
    account: TestAccount,
): Promise<{ session: string; unit: UnitView; lease: LeaseView; workTree: WorkTree }> {
    const joined = await join(t.ctx, account.id, joinInput);
    const reply = await next(t.ctx, account.id, joined.session, {});
    if (reply.kind !== "unit") throw new Error(`expected a unit, got ${reply.reason}`);
    return { session: joined.session, unit: reply.unit, lease: reply.lease, workTree: reply.workTree };
}

async function column(t: TestCtx, table: string, id: string, name: string): Promise<string> {
    const result = await t.ctx.db.query(`SELECT ${name} AS value FROM ${table} WHERE id = $1`, [id]);
    if (!result.rowCount) throw new Error(`no row ${id} in ${table}`);
    return result.rows[0].value;
}

export const unitStatus = (t: TestCtx, id: string): Promise<string> => column(t, "units", id, "status");
export const leaseState = (t: TestCtx, id: string): Promise<string> => column(t, "leases", id, "state");
// Task 7 adds submissionState.
