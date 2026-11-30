import { createHash, randomBytes, randomUUID } from "node:crypto";
import type { Ctx } from "./ctx";
import { withTx } from "./db";
import { DomainError } from "./errors";
import { record } from "./ledger";

const HANDLE = /^[a-z0-9-]{2,39}$/;
const ROLES: readonly string[] = ["contributor", "planner", "owner"];
const PG_UNIQUE_VIOLATION = "23505";

const sha256 = (text: string): string => createHash("sha256").update(text).digest("hex");

/**
 * Creates an account. The ledger gets the event `account.created` (handle and role only).
 * The hash of the token goes to the operational table `credentials`, in the same transaction.
 */
export async function createAccount(
    ctx: Ctx,
    input: { handle: string; role: "contributor" | "planner" | "owner" },
): Promise<{ id: string; token: string }> {
    if (!HANDLE.test(input.handle)) {
        throw new DomainError("handle", "use 2 to 39 characters from a-z, 0-9 and -");
    }
    if (!ROLES.includes(input.role)) throw new DomainError("role", "use contributor, planner or owner");
    const id = `A-${randomUUID()}`;
    const token = randomBytes(32).toString("hex");
    try {
        await withTx(ctx.db, async (tx) => {
            await record(
                tx,
                ctx.config.projectId,
                id,
                { type: "account.created", subject: id, data: { handle: input.handle, role: input.role } },
                ctx.clock(),
            );
            await tx.query("INSERT INTO credentials (account, token_sha256) VALUES ($1, $2)", [id, sha256(token)]);
        });
    } catch (error) {
        if ((error as { code?: string }).code === PG_UNIQUE_VIOLATION) {
            throw new DomainError("exists", `handle ${input.handle}`);
        }
        throw error;
    }
    return { id, token };
}

/** Returns the account of a token, or null. */
export async function authenticate(
    ctx: Ctx,
    token: string,
): Promise<{ id: string; handle: string; role: string } | null> {
    const result = await ctx.db.query(
        `SELECT a.id, a.handle, a.role
         FROM credentials c JOIN accounts a ON a.id = c.account
         WHERE c.token_sha256 = $1`,
        [sha256(token)],
    );
    return result.rows[0] ?? null;
}
