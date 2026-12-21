import { ExpectedWebError } from './expected-web-error'

/** The vendor answered, and its answer is that this page cannot be read (missing, unreachable, empty). */
export class PageUnreadableError extends ExpectedWebError {
  constructor(message: string) {
    super(message)
    this.name = 'PageUnreadableError'
  }
}
