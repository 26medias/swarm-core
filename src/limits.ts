/** Start values of the rules of plan 2. The code that records an event puts each deadline in the event data. */
/** The time that the author of a rejected patch has to repair it, in seconds. */
export const REPAIR_WINDOW_S = 1800;
/** The time that a hold waits for a human before it ends, in seconds. */
export const WAIT_FOR_HUMAN_S = 259200;
/** The time that a landed unit stays suspect, in seconds. */
export const SUSPECT_S = 1209600;
/** The most submissions of one batch of the lander. */
export const BATCH_MAX = 20;
/** The time that a client waits after a refusal for a stop, in seconds. */
export const STOP_RETRY_AFTER_S = 300;
/** The most `INCONCLUSIVE` results of one submission. */
export const MAX_INCONCLUSIVE = 3;
/** The time limit of a clone of the remote, in ms. */
export const GIT_CLONE_MS = 120000;
/** The time limit of a fetch, in ms. */
export const GIT_FETCH_MS = 30000;
/** The time limit of the push of the staging branch, in ms. */
export const GIT_STAGING_PUSH_MS = 30000;
/** The time limit of the push to main, with the wait in the queue, in ms. */
export const MAIN_PUSH_MS = 8000;
/** A fetch younger than this is used again, in ms. */
export const REMOTE_FETCH_INTERVAL_MS = 5000;
