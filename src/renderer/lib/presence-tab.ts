// The report and both the preopened and ordinary notification stream must
// identify the same page. A second tab gets its own id.
export const TAB_ID = typeof crypto !== 'undefined' && 'randomUUID' in crypto ? crypto.randomUUID() : `tab-${Math.random().toString(36).slice(2)}-${Date.now()}`
export const PRESENCE_READY = 'presence-stream-ready'
