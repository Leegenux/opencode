/**
 * The web app's update lifecycle. The server's service worker precaches the app, so a new build installs in the
 * background and then waits until every window closes, which an installed app (PWA) rarely does. This machine finds
 * that build, offers it, and can recover a browser refresh when the server is running another version.
 */

/** Where a registration's newest worker is. */
export type WebWorker = "none" | "installing" | "waiting"

type Meta = {
  /** The last check attempt issued; a result for any other attempt is stale. */
  readonly issued: number
  /** When the last check started, in epoch milliseconds, to space out automatic checks. */
  readonly checkedAt: number | undefined
  /** Whether the current browser refresh is still looking for a compatible build. */
  readonly recover?: boolean
  /** The current refresh can check for a network copy if the old app cannot reach its server. */
  readonly fallback?: "available" | "checking" | "deferred"
}

/**
 * - `unavailable`: no service worker serves this page (development, or an insecure origin), so a reload is current.
 * - `idle`: nothing newer is known.
 * - `checking`: asking the server for a newer build; `manual` when the user asked.
 * - `up-to-date`: the user's last check found nothing newer.
 * - `downloading`: a newer build is downloading.
 * - `ready`: a newer build is downloaded and waits for a reload.
 * - `applying`: the newer build was asked to take over; every window reloads once it does.
 * - `reloading`: this window is reloading into the newer build (or a reset).
 * - `error`: the user's last check or download failed.
 * - `disposed`: the window let the updater go; nothing runs after it.
 */
export type WebUpdateState =
  | { readonly status: "unavailable" }
  | (Meta & { readonly status: "idle" })
  | (Meta & { readonly status: "checking"; readonly attempt: number; readonly manual: boolean })
  | (Meta & { readonly status: "up-to-date" })
  | (Meta & { readonly status: "downloading"; readonly manual: boolean })
  | (Meta & { readonly status: "ready"; readonly verification?: number })
  | (Meta & { readonly status: "applying"; readonly automatic: boolean })
  | { readonly status: "reloading" }
  | (Meta & { readonly status: "error"; readonly message: string })
  | { readonly status: "disposed" }

export type WebUpdateEvent =
  | { readonly type: "registered"; readonly worker: WebWorker; readonly recover?: boolean }
  | {
      readonly type: "check.requested"
      readonly manual: boolean
      readonly at: number
      readonly verifyVersion?: boolean
    }
  | { readonly type: "check.settled"; readonly attempt: number; readonly worker: WebWorker }
  | { readonly type: "check.failed"; readonly attempt: number; readonly message: string }
  /** The browser's update request ran past `CHECK_TIMEOUT_MS` without settling. */
  | { readonly type: "check.timeout"; readonly attempt: number }
  | { readonly type: "worker.installing" }
  | { readonly type: "worker.installed" }
  | { readonly type: "worker.redundant" }
  | { readonly type: "recovery.timeout" }
  | { readonly type: "server.checked"; readonly unreachable: boolean }
  | { readonly type: "server.page.checked"; readonly available: boolean }
  | { readonly type: "version.settled"; readonly attempt: number; readonly changed: boolean }
  | { readonly type: "apply.requested" }
  | { readonly type: "apply.timeout" }
  | { readonly type: "reset.requested" }
  /** Another window dropped the saved app, including the files this window still loads. */
  | { readonly type: "reset.elsewhere" }
  | { readonly type: "controller.changed" }
  | { readonly type: "disposed" }

export type WebUpdateEffect =
  /** Ask the server for a newer service worker; `check.timeout` answers once `CHECK_TIMEOUT_MS` passes. */
  | { readonly type: "update"; readonly attempt: number }
  /** Check the version of the server that supplied this app before applying a waiting update. */
  | { readonly type: "verify-version"; readonly attempt: number }
  /** Check that the server can still supply this page without the worker. */
  | { readonly type: "check-server-page" }
  /** Tell the waiting worker to take over now. */
  | { readonly type: "skip-waiting" }
  | { readonly type: "reload" }
  /** Unregister the worker, delete its caches, tell every other window to reload, then reload from the server. */
  | { readonly type: "reset"; readonly scope?: "worker" }
  /** A newer build is ready: offer the reload. */
  | { readonly type: "announce" }
  /** Answer the user's check: nothing newer, or it failed with `message`. */
  | { readonly type: "report"; readonly result: "up-to-date" }
  | { readonly type: "report"; readonly result: "failed"; readonly message: string }

export type WebUpdateTransition = { readonly state: WebUpdateState; readonly effects: readonly WebUpdateEffect[] }

/** Automatic checks (focus, network, timer) closer together than this ask once. A user's check always runs. */
export const AUTO_CHECK_SPACING_MS = 60_000

/**
 * How long a check waits for the browser's update request, as the desktop updater does. The service worker's request
 * has no deadline of its own, and a check in flight holds every later one.
 */
export const CHECK_TIMEOUT_MS = 60_000

export const initialWebUpdate: WebUpdateState = { status: "unavailable" }

export function transitionWebUpdate(state: WebUpdateState, event: WebUpdateEvent): WebUpdateTransition {
  if (state.status === "disposed") return unchanged(state)

  if (event.type === "disposed") return unchanged({ status: "disposed" })

  if (state.status === "reloading") return unchanged(state)

  // Another window applied the update or dropped the saved app, or this one applied it: the old build's files are
  // gone, so reload.
  if (event.type === "controller.changed" || event.type === "reset.elsewhere")
    return { state: { status: "reloading" }, effects: [{ type: "reload" }] }

  if (event.type === "reset.requested") return { state: { status: "reloading" }, effects: [{ type: "reset" }] }

  if (state.status === "unavailable") {
    if (event.type !== "registered") return unchanged(state)

    const meta: Meta = {
      issued: 0,
      checkedAt: undefined,
      recover: event.recover,
      fallback: event.recover ? "available" : undefined,
    }

    if (event.worker === "none") return unchanged({ ...meta, status: "idle" })

    return found(meta, event.worker, false)
  }

  const meta: Meta = {
    issued: state.issued,
    checkedAt: state.checkedAt,
    recover: state.recover,
    fallback: state.fallback,
  }

  switch (event.type) {
    case "recovery.timeout":
      if (!state.recover && !state.fallback) return unchanged(state)

      if (state.status === "ready") return unchanged({ ...meta, status: "ready", recover: false, fallback: undefined })

      return unchanged({ ...state, recover: false, fallback: undefined })
    case "server.checked":
      if (!event.unreachable) return state.fallback ? unchanged({ ...state, fallback: undefined }) : unchanged(state)

      if (state.fallback !== "available") return unchanged(state)

      return { state: { ...state, fallback: "checking" }, effects: [{ type: "check-server-page" }] }
    case "server.page.checked":
      if (state.fallback !== "checking") return unchanged(state)

      if (!event.available) return unchanged({ ...state, fallback: undefined })

      if (state.status === "applying") return unchanged({ ...state, fallback: "deferred" })

      return { state: { status: "reloading" }, effects: [{ type: "reset", scope: "worker" }] }
    case "check.requested":
      return checkRequested(state, event)
    case "check.settled":
      if (state.status !== "checking" || event.attempt !== state.attempt) return unchanged(state)

      return found(meta, event.worker, state.manual)
    case "check.failed":
    case "check.timeout": {
      if (state.status !== "checking" || event.attempt !== state.attempt) return unchanged(state)

      // An automatic check fails whenever the device is offline; only the user's own check says so.
      if (!state.manual) return unchanged({ ...meta, status: "idle", recover: false })
      const message = event.type === "check.failed" ? event.message : ""

      return {
        state: { ...meta, status: "error", message, recover: false },
        effects: [{ type: "report", result: "failed", message }],
      }
    }

    case "worker.installing":
      if (state.status === "downloading" || state.status === "applying") return unchanged(state)

      return unchanged({
        ...meta,
        status: "downloading",
        manual: state.status === "checking" && state.manual,
      })
    case "worker.installed":
      if (state.status === "ready" || state.status === "applying") return unchanged(state)

      return { state: { ...meta, status: "ready" }, effects: [{ type: "announce" }] }
    case "worker.redundant":
      // The download failed and the browser kept the current build.
      if (state.status !== "downloading") return unchanged(state)

      if (!state.manual) return unchanged({ ...meta, status: "idle", recover: false })

      return {
        state: { ...meta, status: "error", message: "", recover: false },
        effects: [{ type: "report", result: "failed", message: "" }],
      }
    case "version.settled":
      if (state.status !== "ready" || event.attempt !== state.verification) return unchanged(state)

      if (!event.changed) return unchanged({ ...meta, status: "ready", recover: false })

      return { state: { ...meta, status: "applying", automatic: true }, effects: [{ type: "skip-waiting" }] }
    case "apply.requested":
      if (state.status !== "ready") return unchanged(state)

      return { state: { ...meta, status: "applying", automatic: false }, effects: [{ type: "skip-waiting" }] }
    case "apply.timeout":
      if (state.status !== "applying") return unchanged(state)

      // Automatic updates only reload once the browser confirms it switched builds.
      if (state.automatic && state.fallback === "deferred")
        return {
          state: { ...meta, status: "ready", recover: false, fallback: "checking" },
          effects: [{ type: "check-server-page" }],
        }

      if (state.automatic) return unchanged({ ...meta, status: "ready", recover: false })

      return { state: { status: "reloading" }, effects: [{ type: "reload" }] }
    case "registered":
      return unchanged(state)
  }
}

/** The one action the settings row and the titlebar offer for a state. */
export function webUpdateAction(state: WebUpdateState) {
  switch (state.status) {
    case "checking":
      return { label: "action.checking" as const }
    case "downloading":
      return { label: "action.downloading" as const }
    case "ready":
      return { label: "action.reload" as const, run: "apply" as const }
    case "applying":
    case "reloading":
      return { label: "action.reloading" as const }
    case "unavailable":
    case "disposed":
      return { label: "action.checkNow" as const }
    default:
      return { label: "action.checkNow" as const, run: "check" as const }
  }
}

/** Whether the titlebar shows the update button: a newer build is ready, or the window is moving to it. */
export function webUpdatePending(state: WebUpdateState) {
  return state.status === "ready" || state.status === "applying" || state.status === "reloading"
}

function checkRequested(
  state: Exclude<WebUpdateState, { status: "unavailable" | "reloading" | "disposed" }>,
  event: Extract<WebUpdateEvent, { type: "check.requested" }>,
): WebUpdateTransition {
  if (state.status === "checking" || state.status === "downloading")
    return unchanged(event.manual && !state.manual ? { ...state, manual: true } : state)

  if (state.status === "ready") {
    if (event.manual) return unchanged(state, [{ type: "announce" }])

    if (!state.recover || !event.verifyVersion || state.verification !== undefined) return unchanged(state)

    const attempt = state.issued + 1

    return {
      state: { ...state, issued: attempt, verification: attempt },
      effects: [{ type: "verify-version", attempt }],
    }
  }

  if (state.status === "applying") return unchanged(state)

  if (!event.manual && state.checkedAt !== undefined && event.at - state.checkedAt < AUTO_CHECK_SPACING_MS)
    return unchanged(state)

  const attempt = state.issued + 1

  return {
    state: {
      issued: attempt,
      checkedAt: event.at,
      recover: state.recover,
      fallback: state.fallback,
      status: "checking",
      attempt,
      manual: event.manual,
    },
    effects: [{ type: "update", attempt }],
  }
}

function found(meta: Meta, worker: WebWorker, manual: boolean): WebUpdateTransition {
  if (worker === "waiting") return { state: { ...meta, status: "ready" }, effects: [{ type: "announce" }] }

  if (worker === "installing") return unchanged({ ...meta, status: "downloading", manual })

  if (!manual) return unchanged({ ...meta, status: "idle", recover: false })

  return {
    state: { ...meta, status: "up-to-date", recover: false },
    effects: [{ type: "report", result: "up-to-date" }],
  }
}

function unchanged(state: WebUpdateState, effects: readonly WebUpdateEffect[] = []): WebUpdateTransition {
  return { state, effects }
}
