import type { Ctx } from "./ctx";
import { landerState } from "./lander";

/** Escapes a text for HTML, for text content and for a value inside a double-quoted attribute. */
export function escapeHtml(s: string): string {
    return s
        .replace(/&/g, "&amp;")
        .replace(/</g, "&lt;")
        .replace(/>/g, "&gt;")
        .replace(/"/g, "&quot;")
        .replace(/'/g, "&#39;");
}

const e = (value: unknown): string => escapeHtml(value === null || value === undefined ? "" : String(value));

const cells = (values: unknown[]): string => values.map((v) => `<td>${e(v)}</td>`).join("");

const STYLE = `
body { font-family: system-ui, sans-serif; margin: 1.5rem; color: #1a1a1a; background: #fff; }
h1, h2 { margin: 1rem 0 0.5rem; }
table { border-collapse: collapse; margin-bottom: 1rem; }
th, td { border: 1px solid #ccc; padding: 0.25rem 0.6rem; text-align: left; font-size: 0.9rem; }
th { background: #f0f0f0; }
.counts, .lander { margin: 0.25rem 0; }
`;

/** The status line of a lander. */
function landerLine(state: { stopped: boolean; cause?: string }): string {
    return state.stopped ? `lander: stopped (${state.cause ?? "unknown"})` : "lander: running";
}

/** One public HTML page with the state of the swarm. It has no script and no external resource. */
export async function renderBoard(ctx: Ctx): Promise<string> {
    const project = ctx.config.projectId;
    const lander = await landerState(ctx);

    const units = await ctx.db.query(
        `SELECT u.id, u.title, u.level, u.price, u.status, a.handle AS holder
         FROM units u
         LEFT JOIN LATERAL (
             SELECT account FROM leases WHERE unit = u.id AND state = 'active'
             UNION ALL
             SELECT account FROM submissions WHERE unit = u.id AND state IN ('queued', 'checking', 'accepted', 'landing')
             LIMIT 1
         ) h ON u.status = 'held'
         LEFT JOIN accounts a ON a.id = h.account
         WHERE u.project = $1
         ORDER BY u.posted_seq, u.id`,
        [project],
    );
    const submissions = await ctx.db.query(
        `SELECT s.id, s.unit, a.handle, s.state, v.class AS verdict_class, v.reason
         FROM submissions s
         LEFT JOIN accounts a ON a.id = s.account
         LEFT JOIN LATERAL (
             SELECT class, reason FROM verdicts WHERE submission = s.id ORDER BY created_seq DESC LIMIT 1
         ) v ON true
         ORDER BY s.created_seq DESC
         LIMIT 20`,
    );
    const events = await ctx.db.query(
        "SELECT seq, time, type, subject FROM ledger WHERE project = $1 ORDER BY seq DESC LIMIT 50",
        [project],
    );
    const counts = await ctx.db.query(
        `SELECT
             (SELECT count(*) FROM units WHERE project = $1 AND status = 'ready')::int AS ready,
             (SELECT count(*) FROM units WHERE project = $1 AND status = 'held')::int AS held,
             (SELECT count(*) FROM units WHERE project = $1 AND status = 'landed')::int AS landed,
             (SELECT count(*) FROM submissions WHERE state = 'queued')::int AS queued,
             (SELECT count(*) FROM submissions WHERE state = 'checking')::int AS checking`,
        [project],
    );
    const c = counts.rows[0];

    const unitRows = units.rows
        .map(
            (r) =>
                `<tr data-unit="${e(r.id)}" data-status="${e(r.status)}">${cells([r.id, r.title, r.level, r.price, r.status, r.holder])}</tr>`,
        )
        .join("\n");
    const submissionRows = submissions.rows
        .map(
            (r) =>
                `<tr data-submission="${e(r.id)}" data-state="${e(r.state)}" data-verdict="${e(r.verdict_class ?? "none")}">${cells([r.id, r.unit, r.handle, r.state, r.verdict_class, r.reason])}</tr>`,
        )
        .join("\n");
    const eventRows = events.rows
        .map((r) => `<tr>${cells([r.seq, (r.time as Date).toISOString(), r.type, r.subject])}</tr>`)
        .join("\n");

    return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<title>Swarm board</title>
<style>${STYLE}</style>
</head>
<body>
<h1>Swarm board</h1>
<p class="counts">units ready: ${c.ready}, held: ${c.held}, landed: ${c.landed}</p>
<p class="counts">submissions queued: ${c.queued}, checking: ${c.checking}</p>
<p class="lander">${e(landerLine(lander))}</p>
<h2>Units</h2>
<table>
<thead><tr><th>id</th><th>title</th><th>level</th><th>price</th><th>status</th><th>holder</th></tr></thead>
<tbody>
${unitRows}
</tbody>
</table>
<h2>Newest submissions</h2>
<table>
<thead><tr><th>id</th><th>unit</th><th>handle</th><th>state</th><th>verdict</th><th>reason</th></tr></thead>
<tbody>
${submissionRows}
</tbody>
</table>
<h2>Newest ledger events</h2>
<table>
<thead><tr><th>seq</th><th>time</th><th>type</th><th>subject</th></tr></thead>
<tbody>
${eventRows}
</tbody>
</table>
</body>
</html>
`;
}
