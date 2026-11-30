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
