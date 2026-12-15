/**
 * How often an open dashboard pings its agent's keep-alive. Shorter than the
 * shortest auto-sleep timeout a user can set (1 minute), so an open dashboard
 * never lets its agent sleep between two pings.
 */
export const DASHBOARD_KEEP_ALIVE_INTERVAL_MS = 30_000
