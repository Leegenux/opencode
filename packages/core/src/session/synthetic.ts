export * as SessionSynthetic from "./synthetic.js"

import { Effect } from "effect"
import { Event } from "@opencode/schema/event"
import { type Bus, InvalidDurableEventError } from "../bus.js"
import { NotFoundError, SyntheticConflictError } from "./error.js"
import { SessionInbox } from "./inbox.js"
import { SessionEvent } from "./event.js"
import { SessionMessage } from "./message.js"
import type { SessionSchema } from "./schema.js"
import type { SessionStore } from "./store.js"

export const append = (store: SessionStore.Interface, bus: Bus.Interface) =>
  Effect.fn("Session.appendSynthetic")(function* (input: SessionMessage.AppendSyntheticInput) {
    const { sessionID, id, text, description } = input
    const session = yield* store.get(sessionID)
    if (!session) return yield* new NotFoundError({ sessionID })
    const existing = Effect.gen(function* () {
      const record = yield* store.message(id)
      if (!record) return undefined
      if (record.sessionID === sessionID && record.message.type === "synthetic" && record.message.deferUntilUser)
        return record.message
      return yield* new SyntheticConflictError({ sessionID, inputID: id })
    })
    const saved = yield* existing
    if (saved) return saved

    yield* bus
      .publish(
        SessionEvent.Synthetic,
        { sessionID, historyID: id, text, description: description ?? text },
        // Existing live clients derive the transcript row ID from the event ID.
        { id: Event.ID.make(id.replace(/^msg_/, "evt_")), location: session.location },
      )
      .pipe(
        Effect.catchDefect((defect) =>
          defect instanceof SessionInbox.LifecycleConflict || defect instanceof InvalidDurableEventError
            ? Effect.void
            : Effect.die(defect),
        ),
      )
    const appended = yield* existing
    if (!appended) return yield* new SyntheticConflictError({ sessionID, inputID: id })
    return appended
  }, Effect.uninterruptible)


export const make = (
  store: SessionStore.Interface,
  inbox: SessionInbox.Interface,
  /** Starts a drain for a doorbell the admission rang. */
  poke: (id: SessionSchema.ID) => Effect.Effect<void>,
) =>
  Effect.fn("Session.synthetic")(function* (input: {
    sessionID: SessionSchema.ID
    id?: SessionMessage.ID
    text: string
    description?: string
    metadata?: Record<string, unknown>
    delivery?: SessionInbox.Delivery
    resume?: boolean
  }) {
    const sessionID = input.sessionID
    const get = store
      .get(sessionID)
      .pipe(Effect.flatMap((session) => (session ? Effect.succeed(session) : new NotFoundError({ sessionID }))))
    yield* get
    const id = input.id ?? SessionMessage.ID.create()
    const delivery = input.delivery ?? "steer"
    const admitted = yield* inbox
      .admit({
        id,
        sessionID,
        item: {
          type: "synthetic",
          delivery,
          payload: SessionInbox.SyntheticPayload.make({
            text: input.text,
            description: input.description,
            metadata: input.metadata,
          }),
        },
        wake: input.resume === false ? undefined : true,
      })
      .pipe(
        Effect.catchTag("SessionInbox.LifecycleConflict", () => new SyntheticConflictError({ sessionID, inputID: id })),
      )
    if (input.resume !== false && !(yield* get).revert) yield* poke(sessionID)
    return admitted
  }, Effect.uninterruptible)
