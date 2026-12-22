export const CONTROL_PREFIX = '{"mb_relay":';
/**
 * How a server that does not get to serve ends, and a relay that gets no server. npm can only repair an EXIT_INSTALL.
 * Everybody else that meets one of these codes, an older relay included, takes it for a failed start.
 */
export const EXIT_CANNOT_RUN = 69;
export const EXIT_INSTALL = 70;
/** Another server has the name, or is about to: look again. */
export const EXIT_NAME_TAKEN = 76;
/** The code on disk is not the code that was asked for: whoever asked has to start again from what is there now. */
export const EXIT_OTHER_CODE = 77;
/** This node cannot load the native addon, another one may. */
export const EXIT_OTHER_NODE = 78;
/** A time from the environment: a positive number of milliseconds, else the default. */
export function positiveMs(raw, fallback) {
    const n = Number(raw);
    return Number.isFinite(n) && n > 0 ? n : fallback;
}
