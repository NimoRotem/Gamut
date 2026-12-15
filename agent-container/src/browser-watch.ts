/**
 * Noticing that the agent's browser went away without the agent closing it,
 * and what it had open when it did.
 *
 * A cloud browser (Browserbase, Steel, ...) ends its session at the
 * provider's timeout (five minutes on Browserbase's free plan), the
 * container's own Chrome can crash, and the user can quit the Chrome on their
 * computer. The same watch notices each of them.
 *
 * The watch holds the container's one auxiliary connection to the browser: a
 * browser-level CDP connection, open while the browser is. Besides it there
 * are only agent-browser's (one per session, inside its daemon) and a
 * viewer's screencast (while someone watches). Its close is the signal, and
 * browser-loss-check.ts decides what it means. On it, the watch follows
 * the browser's pages with target discovery, so the tabs a browser had when
 * it went away are known without asking a browser that no longer answers.
 *
 * Whatever else must hear the browser for as long as it is open rides on the
 * same connection (`use`): the download watcher today. Each rider is handed
 * every connection the watch makes, to subscribe to its events and set what it
 * needs on it, and never closes it. The watch itself sends nothing after the
 * start, except a probe after a browser call failed and one before a session
 * attaches to the browser already open: a command could count as activity to
 * a provider that times out idle sessions, and an idle socket costs nothing.
 */
import type { CdpConnection, CdpEvent } from './login-cdp'

/** A page the browser had open. */
export interface WatchedPage {
  targetId: string
  url: string
  title: string
}

/**
 * A page closed this long before the connection dropped still counts as open:
 * a browser shutting down can close its pages one by one before its socket
 * goes, and those are the pages to bring back.
 */
export const CLOSED_WITH_BROWSER_MS = 2_000

/** After a connect that failed, how long `ensure` goes on without trying again (each try may wait out a timeout). */
const RECONNECT_BACKOFF_MS = 30_000

/** Rides on the watch's connection: called with each connection the watch makes. Must not throw. */
export type BrowserWatchRider = (connection: CdpConnection) => void

interface FollowedPage extends WatchedPage {
  closedAt: number | null
}

export interface BrowserWatchDeps {
  connectBrowser: () => Promise<CdpConnection>
  /** The connection went without the watch closing it. Called once for each connection. */
  onDrop: () => void
  /** Pages left out of the list (the tabs a saved session is read on). */
  ignore?: (targetId: string) => boolean
  now?: () => number
  reconnectBackoffMs?: number
}

export class BrowserWatch {
  private connection: CdpConnection | null = null
  private pages = new Map<string, FollowedPage>()
  private droppedAt: number | null = null
  private stopped = false
  private connecting: Promise<void> | null = null
  /** No `ensure` connects before this (a failed connect backs off). */
  private retryAt = 0
  private readonly riders = new Set<BrowserWatchRider>()

  constructor(private readonly deps: BrowserWatchDeps) {}

  private now(): number {
    return this.deps.now?.() ?? Date.now()
  }

  /** Connect and follow the browser's pages. Throws when the browser cannot be reached. */
  start(): Promise<void> {
    return this.connectOnce()
  }

  /**
   * Connect when there is no connection and nothing is bringing one back: the
   * first connect failed (tried again once per backoff at most). A dropped
   * connection is not: what happened to it is being checked (`onDrop`), and
   * `reconnect` brings it back.
   */
  ensure(): Promise<void> {
    if (this.stopped || this.connected || this.dropped) return Promise.resolve()
    if (!this.connecting && this.now() < this.retryAt) return Promise.resolve()
    return this.connectOnce().catch(() => {})
  }

  /**
   * Ride on the watch's connection: `rider` is called with the connection now,
   * if there is one, and with each one after. Returns the stop; the connection
   * stays the watch's.
   */
  use(rider: BrowserWatchRider): () => void {
    this.riders.add(rider)
    if (this.connection && !this.connection.isClosed) rider(this.connection)
    return () => { this.riders.delete(rider) }
  }

  /** Whether the connection is up. */
  get connected(): boolean {
    return this.connection !== null && !this.connection.isClosed
  }

  /** Whether the connection dropped and has not come back. */
  get dropped(): boolean {
    return this.droppedAt !== null
  }

  /**
   * After a drop: connect again. True when the browser answered, so it was the
   * socket that went, not the browser; its pages are then read afresh.
   */
  async reconnect(): Promise<boolean> {
    if (this.stopped) return false
    try {
      await this.connect()
      return true
    } catch {
      return false
    }
  }

  /**
   * Whether the browser answers on the connection now. A socket can be gone
   * without its close ever arriving; one that does not answer counts as dropped.
   */
  async answers(): Promise<boolean> {
    const connection = this.connection
    if (!connection || connection.isClosed) return false
    try {
      await connection.send('Browser.getVersion')
      return true
    } catch {
      this.drop(connection)
      return false
    }
  }

  /**
   * After a drop that a check left open (the browser did not answer, but
   * nobody said it is gone): `ensure` connects again before the next action,
   * as it does after a first connect that failed.
   */
  rearm(): void {
    if (this.stopped || this.connected) return
    this.droppedAt = null
    this.retryAt = 0
  }

  /** The pages the browser had open as last seen, in the order they opened. */
  openPages(): WatchedPage[] {
    const droppedAt = this.droppedAt
    return [...this.pages.values()]
      .filter((page) => page.closedAt === null || (droppedAt !== null && droppedAt - page.closedAt <= CLOSED_WITH_BROWSER_MS))
      .filter((page) => !this.deps.ignore?.(page.targetId))
      .map(({ targetId, url, title }) => ({ targetId, url, title }))
  }

  /** Stop watching, and close the connection: what closes it from here on is no drop. */
  stop(): void {
    this.stopped = true
    this.riders.clear()
    const connection = this.connection
    this.connection = null
    connection?.close()
  }

  private connectOnce(): Promise<void> {
    this.connecting ??= this.connect()
      .catch((error: unknown) => {
        this.retryAt = this.now() + (this.deps.reconnectBackoffMs ?? RECONNECT_BACKOFF_MS)
        throw error
      })
      .finally(() => { this.connecting = null })
    return this.connecting
  }

  private async connect(): Promise<void> {
    const connection = await this.deps.connectBrowser()
    if (this.stopped) {
      connection.close()
      throw new Error('The watch was stopped')
    }
    // The pages as this connection reports them: discovery announces every
    // page open now, then each change. Until it has, the last list stands.
    const pages = new Map<string, FollowedPage>()
    connection.onEvent((event) => this.onEvent(pages, event))
    try {
      await connection.send('Target.setDiscoverTargets', { discover: true })
    } catch (error) {
      connection.close()
      throw error
    }
    if (this.stopped) {
      connection.close()
      throw new Error('The watch was stopped')
    }
    const previous = this.connection
    this.connection = connection
    this.pages = pages
    this.droppedAt = null
    previous?.close()
    connection.onClose(() => this.drop(connection))
    // Gone between the call and here: its close came before the listener.
    if (connection.isClosed) return this.drop(connection)
    for (const rider of this.riders) rider(connection)
  }

  private drop(connection: CdpConnection): void {
    if (this.connection !== connection || this.stopped) return
    this.connection = null
    this.droppedAt = this.now()
    connection.close()
    this.deps.onDrop()
  }

  private onEvent(pages: Map<string, FollowedPage>, event: CdpEvent): void {
    if (event.sessionId) return
    if (event.method === 'Target.targetCreated' || event.method === 'Target.targetInfoChanged') {
      const info = event.params?.targetInfo
      if (info?.type !== 'page' || typeof info.targetId !== 'string') return
      const known = pages.get(info.targetId)
      pages.set(info.targetId, {
        targetId: info.targetId,
        url: typeof info.url === 'string' ? info.url : known?.url ?? '',
        title: typeof info.title === 'string' ? info.title : known?.title ?? '',
        closedAt: known?.closedAt ?? null,
      })
    } else if (event.method === 'Target.targetDestroyed') {
      const page = typeof event.params?.targetId === 'string' ? pages.get(event.params.targetId) : undefined
      if (page && page.closedAt === null) page.closedAt = this.now()
      this.forgetClosed(pages)
    }
  }

  /** Pages closed long enough ago that no drop can still be bringing them down. */
  private forgetClosed(pages: Map<string, FollowedPage>): void {
    const now = this.now()
    for (const [targetId, page] of pages) {
      if (page.closedAt !== null && now - page.closedAt > CLOSED_WITH_BROWSER_MS) pages.delete(targetId)
    }
  }
}
