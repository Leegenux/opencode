export * as SessionSynthetic from "./synthetic.js"

import { and, eq } from "drizzle-orm"
import { Effect } from "effect"
import { Event } from "@opencode/schema/event"
import { type Bus, InvalidDurableEventError } from "../bus.js"
import { Database } from "../database/database.js"
import { NotFoundError, SyntheticConflictError } from "./error.js"
import { SessionEvent } from "./event.js"
import { SessionInbox } from "./inbox.js"
import { SessionMessage } from "./message.js"
import type { SessionSchema } from "./schema.js"
import { SessionInboxTable } from "./sql.js"
import { SessionStore } from "./store.js"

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

export const make = Effect.fnUntraced(function* (wake: (id: SessionSchema.ID) => Effect.Effect<void>) {
  const db = (yield* Database.Service).db
  const store = yield* SessionStore.Service
  const inbox = yield* SessionInbox.Service
  return Effect.fn("Session.synthetic")(function* (input: {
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
    const admitted = yield* inbox
      .admit({
        id,
        sessionID,
        item: {
          type: "synthetic",
          delivery: input.delivery ?? "steer",
          payload: SessionInbox.SyntheticPayload.make({
            text: input.text,
            description: input.description,
            metadata: input.metadata,
          }),
        },
      })
      .pipe(
        Effect.catchTag("SessionInbox.LifecycleConflict", () => new SyntheticConflictError({ sessionID, inputID: id })),
      )
    if (input.resume === false || (yield* get).revert) return admitted
    // A wake lost to a shutdown or crash is replayed by the next boot until a turn delivers the notice.
    yield* db
      .update(SessionInboxTable)
      .set({ wake_on_restart: true })
      .where(
        and(
          eq(SessionInboxTable.id, id),
          eq(SessionInboxTable.session_id, sessionID),
          eq(SessionInboxTable.type, "synthetic"),
        ),
      )
      .run()
      .pipe(Effect.orDie)
    yield* wake(sessionID)
    return admitted
  }, Effect.uninterruptible)
})
