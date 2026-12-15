/**
 * The vendor answered, and its answer is that this page cannot be read (missing, unreachable, empty).
 * An ordinary outcome for the agent to act on, so the fetch route does not report it as a fault.
 */
export class PageUnreadableError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'PageUnreadableError'
  }
}
