/**
 * An ordinary outcome for the agent to act on (a page that cannot be read, an account that cannot
 * use the vendor), so the web routes do not report it as a fault.
 */
export class ExpectedWebError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'ExpectedWebError'
  }
}
