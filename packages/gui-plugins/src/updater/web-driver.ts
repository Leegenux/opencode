import { CHECK_TIMEOUT_MS, initialWebUpdate, transitionWebUpdate } from "./web-machine"
import type { WebUpdateEffect, WebUpdateEvent, WebUpdateState, WebWorker } from "./web-machine"

/** How often an open, visible window asks the server for a newer build. */
const CHECK_INTERVAL_MS = 10 * 60_000

/** The channel the app's windows share to reload together after a reset. */
const RESET_CHANNEL = "opencode.updater.reset"

const RELOAD_MARKER = "opencode.updater.reload"

/** How long `applying` waits for the new worker to take over. */
const APPLY_TIMEOUT_MS = 10_000

type Current = {
  state: WebUpdateState
  registration?: ServiceWorkerRegistration
  /** The deadlines of the check in flight and of the takeover. */
  timers: { check?: ReturnType<typeof setTimeout>; apply?: ReturnType<typeof setTimeout> }
  verification?: AbortController
}

export type WebUpdateReport =
  | { readonly result: "up-to-date" }
  | { readonly result: "failed"; readonly message: string }

export type WebUpdaterOptions = {
  /** The version of this web build. */
  readonly version?: string
  /** App base URL, used to match health reports to the controlling worker's scope. */
  readonly base?: string
  /** Resolve the authenticated version reader for the worker scope once the app's server is available. */
  readonly serverVersion?: (scope: string) => ((signal: AbortSignal) => Promise<string | undefined>) | undefined
  /** Flush pending writes before the updater reloads the page. */
  readonly beforeReload?: () => Promise<void>
  /** The state changed. */
  readonly changed: (state: WebUpdateState) => void
  /** A newer build is ready to load. */
  readonly announce: () => void
  /** The user's check found nothing newer, or failed with `message` (empty when the browser gave none). */
  readonly report: (report: WebUpdateReport) => void
}

/**
 * Runs the web update machine against this window's service worker registration. It checks for a newer build when the
 * window opens, comes back into view or reconnects, and every ten minutes while visible. Without service workers (an
 * insecure origin, or development) it stays `unavailable`.
 */
export function startWebUpdater(options: WebUpdaterOptions) {
  const container = "serviceWorker" in navigator ? navigator.serviceWorker : undefined
  const recover = userReload() && !!container?.controller

  // The app's windows share one saved copy, so a reset in one tells the others to reload.
  const channel = container && "BroadcastChannel" in window ? new BroadcastChannel(RESET_CHANNEL) : undefined

  const current: Current = { state: initialWebUpdate, timers: {} }
  let scopeChannel: BroadcastChannel | undefined

  const queue: WebUpdateEvent[] = []

  const cleanup: (() => void)[] = []

  // An event dispatched while another applies (a listener that fires synchronously) waits its turn.
  const dispatch = (event: WebUpdateEvent) => {
    queue.push(event)

    if (queue.length > 1) return

    for (const next of queue) apply(next)
    queue.length = 0
  }

  const apply = (event: WebUpdateEvent) => {
    const previous = current.state
    const step = transitionWebUpdate(previous, event)

    if (step.state !== previous) {
      current.state = step.state

      if (previous.status === "ready" && (step.state.status !== "ready" || !step.state.recover))
        current.verification?.abort()

      if (previous.status === "applying" && step.state.status !== "applying") clearTimeout(current.timers.apply)

      // The window that owns the signal is going away.
      if (step.state.status !== "disposed") options.changed(step.state)
    }

    step.effects.forEach(perform)

    if (step.state.status === "ready" && previous.status !== "ready" && event.type !== "apply.timeout") check(false)
  }

  const perform = (effect: WebUpdateEffect) => {
    if (effect.type === "announce") return options.announce()

    if (effect.type === "report") return options.report(effect)

    if (effect.type === "reset" && effect.scope === "worker") {
      if (current.registration) return void reset(scopeChannel, current.registration)

      return
    }

    if (effect.type === "reload" || effect.type === "reset") {
      const leave = () => (effect.type === "reset" ? void reset(channel) : reload())

      if (!options.beforeReload) return leave()

      return void options.beforeReload().then(() => {
        if (current.state.status === "reloading") leave()
      })
    }

    if (effect.type === "check-server-page") {
      // Workbox handles GET requests. HEAD checks the current page on the network without fetching it twice.
      return void Promise.try(async () => {
        await options.beforeReload?.()

        if (!("fallback" in current.state) || current.state.fallback !== "checking") return false

        const controller = new AbortController()
        const timer = setTimeout(() => controller.abort(), APPLY_TIMEOUT_MS)

        const response = await fetch(location.href, {
          method: "HEAD",
          headers: { accept: "text/html" },
          cache: "no-store",
          redirect: "error",
          signal: controller.signal,
        }).finally(() => clearTimeout(timer))

        return response.ok && /^text\/html\b/i.test(response.headers.get("content-type") ?? "")
      }).then(
        (available) => dispatch({ type: "server.page.checked", available }),
        () => dispatch({ type: "server.page.checked", available: false }),
      )
    }

    const registration = current.registration

    if (!registration) return

    if (effect.type === "verify-version") {
      const worker = registration.waiting
      const readVersion = options.serverVersion?.(registration.scope)
      const controller = new AbortController()
      current.verification = controller

      const settled = (changed: boolean) => dispatch({ type: "version.settled", attempt: effect.attempt, changed })

      const timer = setTimeout(() => {
        controller.abort()

        settled(false)
      }, CHECK_TIMEOUT_MS)

      controller.signal.addEventListener("abort", () => clearTimeout(timer), { once: true })

      return void Promise.try(async () => {
        if (!worker || !readVersion) return

        // A newer deployment may have replaced the server's worker while this build waited.
        await registration.update()

        if (controller.signal.aborted) return

        if (registration.installing) {
          dispatch({ type: "worker.installing" })

          return
        }

        const candidate = registration.waiting

        if (!candidate) return

        const version = await readVersion(controller.signal)

        return { candidate, version }
      })
        .then(
          (result) => {
            if (controller.signal.aborted) return

            settled(
              !!result?.version &&
                result.version !== "unknown" &&
                result.version !== options.version &&
                !registration.installing &&
                registration.waiting === result.candidate,
            )
          },
          () => settled(false),
        )
        .finally(() => {
          clearTimeout(timer)

          if (current.verification === controller) current.verification = undefined
        })
    }

    if (effect.type === "update") {
      const attempt = effect.attempt

      const timer = setTimeout(() => dispatch({ type: "check.timeout", attempt }), CHECK_TIMEOUT_MS)
      current.timers.check = timer

      return void registration
        .update()
        .then(
          () => dispatch({ type: "check.settled", attempt, worker: newest(registration) }),
          // The browser rejects with a TypeError or DOMException, both Errors.
          (error: Error) => dispatch({ type: "check.failed", attempt, message: error.message }),
        )
        .finally(() => clearTimeout(timer))
    }

    // Workbox's generated worker skips waiting when it receives this message.
    registration.waiting?.postMessage({ type: "SKIP_WAITING" })
    current.timers.apply = setTimeout(() => dispatch({ type: "apply.timeout" }), APPLY_TIMEOUT_MS)
  }

  const check = (manual: boolean) =>
    dispatch({
      type: "check.requested",
      manual,
      at: Date.now(),
      verifyVersion: !!(
        container?.controller &&
        current.registration?.waiting &&
        options.version &&
        options.serverVersion?.(current.registration.scope)
      ),
    })

  const listen = (target: EventTarget, type: string, listener: () => void) => {
    target.addEventListener(type, listener)
    cleanup.push(() => target.removeEventListener(type, listener))
  }

  const track = (worker: ServiceWorker | null) => {
    if (!worker) return

    listen(worker, "statechange", () => {
      if (worker.state === "installed") dispatch({ type: "worker.installed" })

      if (worker.state === "redundant") dispatch({ type: "worker.redundant" })
    })
  }

  if (container) {
    // A page the worker did not serve (a first visit) already runs the newest build; only a served page follows a
    // takeover.
    const controlled = !!container.controller
    listen(container, "controllerchange", () => {
      if (controlled) dispatch({ type: "controller.changed" })
    })

    void container.ready.then((registration) => {
      if (current.state.status === "disposed") return

      current.registration = registration

      if (channel) {
        const scoped = new BroadcastChannel(`${RESET_CHANNEL}:${registration.scope}`)
        scopeChannel = scoped
        listen(scoped, "message", () => dispatch({ type: "reset.elsewhere" }))
        cleanup.push(() => scoped.close())
      }

      if (recover) {
        const timer = setTimeout(() => dispatch({ type: "recovery.timeout" }), CHECK_TIMEOUT_MS)
        cleanup.push(() => clearTimeout(timer))
      }

      listen(registration, "updatefound", () => {
        if (registration.installing) dispatch({ type: "worker.installing" })

        track(registration.installing)
      })
      track(registration.installing)
      dispatch({ type: "registered", worker: newest(registration), recover })
      check(false)
    })

    listen(document, "visibilitychange", () => {
      if (document.visibilityState === "visible") check(false)
    })
    listen(window, "online", () => check(false))

    const interval = setInterval(() => {
      if (document.visibilityState === "visible") check(false)
    }, CHECK_INTERVAL_MS)

    cleanup.push(() => clearInterval(interval))
  }

  if (channel) {
    // Only reset posts here, and a channel never hears its own messages.
    listen(channel, "message", () => dispatch({ type: "reset.elsewhere" }))
    cleanup.push(() => channel.close())
  }

  return {
    state: () => current.state,
    /** Asks the server for a newer build now and reports what it found. */
    check: () => check(true),
    /** Recheck when the app's authenticated server connection becomes available. */
    checkAutomatically: () => check(false),
    /** Report a settled health check for the server supplying the Web app. */
    connectionChecked(unreachable: boolean) {
      if (!recover) return

      void container?.ready.then((registration) => {
        if (registration.scope.replace(/\/$/, "") === options.base) dispatch({ type: "server.checked", unreachable })
      })
    },
    /** Moves every window to the downloaded build. */
    apply: () => dispatch({ type: "apply.requested" }),
    /** Drops the saved copy of the app and loads the server's current build. */
    reset: () => dispatch({ type: "reset.requested" }),
    dispose: () => {
      dispatch({ type: "disposed" })
      current.verification?.abort()
      clearTimeout(current.timers.check)
      clearTimeout(current.timers.apply)
      cleanup.splice(0).forEach((run) => run())
    },
  }
}

function newest(registration: ServiceWorkerRegistration): WebWorker {
  if (registration.installing) return "installing"

  if (registration.waiting) return "waiting"

  return "none"
}

function userReload() {
  const navigation = performance.getEntriesByType("navigation")[0]

  try {
    if (sessionStorage.getItem(RELOAD_MARKER) !== null) {
      sessionStorage.removeItem(RELOAD_MARKER)

      return false
    }

    return navigation instanceof PerformanceNavigationTiming && navigation.type === "reload"
  } catch {
    // Without a per-tab marker we cannot distinguish our own reload from a user refresh.
    return false
  }
}

function reload() {
  try {
    sessionStorage.setItem(RELOAD_MARKER, "1")
  } catch {}

  location.reload()
}

// Tell the affected windows once the saved copy is gone, so they load the server's build before another lazy import.
async function reset(channel: BroadcastChannel | undefined, worker?: ServiceWorkerRegistration) {
  const registrations = worker ? [worker] : await navigator.serviceWorker.getRegistrations().catch(() => [])

  // Workbox's default precache name includes the exact registration scope.
  const names =
    "caches" in window ? (worker ? [`workbox-precache-v2-${worker.scope}`] : await caches.keys().catch(() => [])) : []

  await Promise.allSettled([
    ...registrations.map((registration) => registration.unregister()),
    ...names.map((name) => caches.delete(name)),
  ])
  channel?.postMessage("reset")
  reload()
}
