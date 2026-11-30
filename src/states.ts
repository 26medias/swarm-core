/**
 * The live states of a submission: it still holds its unit. Each query that asks "is the unit held by a
 * submission" uses this list.
 */
export const LIVE_SUBMISSION_STATES = ["queued", "checking", "accepted", "waiting", "landing"] as const;
