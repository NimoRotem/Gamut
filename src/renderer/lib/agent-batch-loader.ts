import type { QueryClient } from '@tanstack/react-query'
import { apiFetch } from './api'

interface BatchOptions<Value, Result> {
  url: string
  maxSize: number
  error: string
  schema: { parse(input: unknown): Record<string, Result> }
  select(result: Result): Value | undefined
}

type PendingRead<Value> = {
  agentSlug: string
  signal: AbortSignal
  resolve: (value: Value) => void
  reject: (error: unknown) => void
}

async function fetchBatch<Value, Result extends { status: number }>(options: BatchOptions<Value, Result>, requests: PendingRead<Value>[]) {
  const controller = new AbortController()
  const abortIfUnused = () => {
    if (requests.every(request => request.signal.aborted)) controller.abort()
  }
  for (const request of requests) request.signal.addEventListener('abort', abortIfUnused)
  try {
    const response = await apiFetch(options.url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ agentSlugs: [...new Set(requests.map(request => request.agentSlug))] }),
      signal: controller.signal,
    })
    if (!response.ok) throw new Error(options.error)
    const results = options.schema.parse(await response.json())
    for (const request of requests) {
      if (request.signal.aborted) continue
      const result = results[request.agentSlug]
      const value = result && options.select(result)
      if (value !== undefined) request.resolve(value)
      else request.reject(new Error(`${options.error} (${result?.status ?? 'missing result'})`))
    }
  } catch (error) {
    for (const request of requests) request.reject(error)
  } finally {
    for (const request of requests) request.signal.removeEventListener('abort', abortIfUnused)
  }
}

function createLoader<Value, Result extends { status: number }>(options: BatchOptions<Value, Result>) {
  let pending: PendingRead<Value>[] = []
  let timer: ReturnType<typeof setTimeout> | undefined
  return (agentSlug: string, signal: AbortSignal): Promise<Value> => new Promise((resolve, reject) => {
    if (signal.aborted) {
      reject(signal.reason)
      return
    }
    const onAbort = () => reject(signal.reason)
    signal.addEventListener('abort', onAbort, { once: true })
    pending.push({
      agentSlug,
      signal,
      resolve: value => {
        signal.removeEventListener('abort', onAbort)
        resolve(value)
      },
      reject: error => {
        signal.removeEventListener('abort', onAbort)
        reject(error)
      },
    })
    // Collect the queries started by one render or cache invalidation together.
    timer ??= setTimeout(() => {
      const requests = pending.filter(request => !request.signal.aborted)
      pending = []
      timer = undefined
      for (let start = 0; start < requests.length; start += options.maxSize) {
        void fetchBatch(options, requests.slice(start, start + options.maxSize))
      }
    }, 0)
  })
}

// Scope pending work to the cache. Query cancellation on sign-out/revocation
// rejects just that roster; the shared fetch stops when all callers cancel.
export function createAgentBatchLoader<Value, Result extends { status: number }>(options: BatchOptions<Value, Result>) {
  const loaders = new WeakMap<QueryClient, ReturnType<typeof createLoader<Value, Result>>>()
  return (client: QueryClient, agentSlug: string, signal: AbortSignal) => {
    let loader = loaders.get(client)
    if (!loader) {
      loader = createLoader(options)
      loaders.set(client, loader)
    }
    return loader(agentSlug, signal)
  }
}
