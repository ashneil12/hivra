import type { PostHog } from 'posthog-js'

// Init-safe, bundle-lazy wrappers around the posthog-js client.
//
// PostHogProvider defers loading and initializing posthog-js via
// requestIdleCallback (up to 2s, with a setTimeout fallback) so the ~173 KB
// posthog-js bundle never ships in the initial root JS or competes with LCP.
// Any capture/identify/exception call that fires before init is queued and
// flushed in FIFO order once the lazy chunk loads and init completes.

type QueuedCall =
  | { kind: 'capture'; event: string; properties?: Record<string, unknown> }
  | { kind: 'capture_exception'; error: unknown; properties?: Record<string, unknown> }
  | { kind: 'identify_user'; distinctId: string; properties?: Record<string, unknown> }
  | { kind: 'reset_if_identified' }

const MAX_QUEUED_CALLS = 50

const queue: QueuedCall[] = []
let flushed = false
let disabled = false
let loadedClient: PostHog | null = null
let loadPromise: Promise<PostHog | null> | null = null

export function getLoadedPostHog(): PostHog | null {
  return loadedClient
}

export function setLoadedPostHog(client: PostHog | null): void {
  loadedClient = client
}

export function loadPostHogClient(): Promise<PostHog | null> {
  if (disabled) return Promise.resolve(null)
  if (loadedClient) return Promise.resolve(loadedClient)
  if (!loadPromise) {
    loadPromise = import('posthog-js')
      .then((mod) => {
        loadedClient = (mod as { default?: PostHog }).default ?? (mod as unknown as PostHog)
        return loadedClient
      })
      .catch(() => {
        loadPromise = null
        return null
      })
  }
  return loadPromise
}

function isLoaded(): boolean {
  return Boolean(loadedClient && (loadedClient as unknown as { __loaded?: boolean }).__loaded === true)
}

export function isPostHogReady(): boolean {
  return Boolean(loadedClient) && (flushed || isLoaded())
}

export function disablePostHogClient(): void {
  disabled = true
  queue.length = 0
}

function enqueue(call: QueuedCall): void {
  if (queue.length >= MAX_QUEUED_CALLS) {
    queue.shift()
  }
  queue.push(call)
}

type PostHogIdentityIntrospection = {
  get_distinct_id?: () => string
  get_property?: (key: string) => unknown
  _isIdentified?: () => boolean
  get_session_id?: () => string
  captureException?: (error: unknown, properties?: Record<string, unknown>) => void
}

function currentDistinctId(): string | undefined {
  const client = loadedClient as unknown as PostHogIdentityIntrospection | null
  if (!client || typeof client.get_distinct_id !== 'function') return undefined
  try {
    return client.get_distinct_id()
  } catch {
    return undefined
  }
}

function isCurrentlyIdentified(): boolean {
  const client = loadedClient as unknown as PostHogIdentityIntrospection | null
  if (!client) return false
  try {
    if (typeof client._isIdentified === 'function') {
      return client._isIdentified()
    }
    if (
      typeof client.get_distinct_id === 'function' &&
      typeof client.get_property === 'function'
    ) {
      const deviceId = client.get_property('$device_id')
      return typeof deviceId === 'string' && client.get_distinct_id() !== deviceId
    }
  } catch {
    // Fall through to the fail-safe below.
  }
  return false
}

function runCall(call: QueuedCall): void {
  const ph = loadedClient
  if (!ph) return
  try {
    if (call.kind === 'capture') {
      ph.capture(call.event, call.properties)
    } else if (call.kind === 'capture_exception') {
      const ext = ph as unknown as PostHogIdentityIntrospection
      if (typeof ext.captureException === 'function') {
        ext.captureException(call.error, call.properties)
      }
    } else if (call.kind === 'identify_user') {
      if (currentDistinctId() !== call.distinctId) {
        ph.identify(call.distinctId, call.properties)
      }
    } else {
      if (isCurrentlyIdentified()) {
        ph.reset()
      }
    }
  } catch {
    // Best-effort analytics.
  }
}

export function captureClient(event: string, properties?: Record<string, unknown>): void {
  if (disabled) return
  if (!isPostHogReady()) {
    enqueue({ kind: 'capture', event, properties })
    return
  }
  runCall({ kind: 'capture', event, properties })
}

export function captureExceptionClient(error: unknown, properties?: Record<string, unknown>): void {
  if (disabled) return
  if (!isPostHogReady()) {
    enqueue({ kind: 'capture_exception', error, properties })
    return
  }
  runCall({ kind: 'capture_exception', error, properties })
}

export function getPostHogSessionId(): string | undefined {
  const client = loadedClient as unknown as PostHogIdentityIntrospection | null
  if (!client || typeof client.get_session_id !== 'function') return undefined
  try {
    return client.get_session_id()
  } catch {
    return undefined
  }
}

export function identifyUserClient(distinctId: string, properties?: Record<string, unknown>): void {
  if (disabled) return
  if (!isPostHogReady()) {
    enqueue({ kind: 'identify_user', distinctId, properties })
    return
  }
  runCall({ kind: 'identify_user', distinctId, properties })
}

export function resetIfIdentifiedClient(): void {
  if (disabled) return
  if (!isPostHogReady()) {
    enqueue({ kind: 'reset_if_identified' })
    return
  }
  runCall({ kind: 'reset_if_identified' })
}

export function flushPostHogQueue(client?: PostHog): void {
  if (client) {
    loadedClient = client
  }
  if (!loadedClient) {
    return
  }
  flushed = true
  if (queue.length === 0) {
    return
  }
  const pending = queue.splice(0, queue.length)
  for (const call of pending) {
    runCall(call)
  }
}
