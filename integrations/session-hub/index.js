/**
 * Host half of the session hub.
 *
 * The plugin is browser-only: it renders sessions the client already holds, so the
 * Host contributes nothing but the Loader entry that makes the bundle composable.
 */

/** Stable Loader identity. */
export const name = 'session-hub';

/** No Host services are needed. */
export function apply() {}
