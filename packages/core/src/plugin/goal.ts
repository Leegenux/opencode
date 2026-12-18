export * as GoalPlugin from "./goal.js"

import { AIError, Message } from "@opencode/ai/effect"
import { define } from "@opencode/plugin/effect/plugin"
import { Goal } from "@opencode/schema/goal"
import { SessionMessage } from "@opencode/schema/session-message"
import { isExactRootFallback } from "@opencode/util/session-title-fallback"
import { Cause, Clock, DateTime, Duration, Effect, FiberMap, Option, Schema, SchemaGetter, Stream } from "effect"
import { isDeepStrictEqual } from "node:util"
import { Database } from "../database/database.js"
import { KeyedMutex } from "../effect/keyed-mutex.js"
import { KV } from "../kv.js"
import { Session } from "../session.js"
import { SessionContext } from "../session/context.js"
import { SessionHistory } from "../session/history.js"
import { PluginHooks } from "./hooks.js"
import CONTINUATION from "./goal/continuation.txt"
import { GoalIntent } from "./goal/intent.js"
import JUDGE from "./goal/judge.txt"
import KICKOFF from "./goal/kickoff.txt"
import REMINDER from "./goal/reminder.txt"

export const MAX_OBJECTIVE = 4_000
export const MAX_ROUNDS = 50
export const MAX_STALLS = 3
/** How long an active goal may sit idle, waiting on background work that never reports, before it pauses. */
export const WAIT_LIMIT = Duration.minutes(30)
// Identifies this server process. A goal armed by an earlier process comes back paused instead of resuming on its own.
// Created on first use: Workers forbid random values while a module loads.
let processBoot: string | undefined
const boot = () => (processBoot ??= crypto.randomUUID())

// Storage key prefix of a Session's goal. Plugin storage is the plugin's own, so children and forks start without one.
const PREFIX = "session:"

const Blocker = Schema.Struct({ source: Schema.Literals(["objective", "tool"]), quote: Schema.String })
const decodeBlocker = Schema.decodeUnknownOption(Blocker)
const Evidence = Schema.Struct({ ...Blocker.fields, messageID: Schema.optionalKey(SessionMessage.ID) })
const ReviewPause = Schema.Struct({ after: SessionMessage.ID, checkedAt: Schema.Number, evidence: Evidence })
const StoredState = Schema.Struct({
  ...Goal.State.fields,
  activationID: Schema.optionalKey(SessionMessage.ID),
  reviewPause: Schema.optionalKey(ReviewPause),
})
type State = typeof StoredState.Type
const decodeState = Schema.decodeUnknownOption(StoredState)

const decodeOutcome = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Struct({ outcome: Schema.Literals(["timeout", "cancelled", "canceled", "closed"]) })),
)
const temporaryError =
  /^(?:(?:error|tool error):\s*)?(?:(?:[\w.-]+\s+){0,5}(?:operation|request|search|lookup|command|connection|handoff|tool(?: call)?)\s+)?(?:timed out|timeout|cancel(?:l?ed)|aborted|connection (?:reset(?: by peer)?|refused|closed)|temporarily unavailable|network error|econnreset|econnrefused|etimedout)\b/i
const reportedStop =
  /^(?:(?:the user|you)\s+(?:asked|requested|told)(?:\s+(?:me|us))?\s+(?:to\s+(?:stop|pause|abandon|cancel)|a pause)\b|(?:用户|你)\s*(?:明确)?(?:要求|指示|让我)\s*(?:停止|暂停|放弃|取消))/i
const Verdict = Schema.Struct({
  verdict: Schema.Literals(["done", "continue", "blocked", "paused", "wait"]),
  reason: Schema.String,
  // Decode separately so an invalid citation still counts as an unsupported stop verdict.
  blocker: Schema.optionalKey(Schema.Unknown),
  resolution: Schema.optionalKey(Schema.String),
  next_step: Schema.optionalKey(Schema.String),
  // Reviewers may return progress as a list. An unusable progress note should not discard the verdict.
  progress: Schema.optionalKey(
    Schema.Union([
      Schema.String,
      Schema.Array(Schema.String).pipe(
        Schema.decodeTo(Schema.String, {
          decode: SchemaGetter.transform((items) => items.join("\n")),
          encode: SchemaGetter.transform((text) => [text]),
        }),
      ),
    ]).pipe(Schema.catchDecoding(() => Effect.succeedNone)),
  ),
  completed: Schema.optionalKey(Schema.Array(Schema.String)),
  remaining: Schema.optionalKey(Schema.Array(Schema.String)),
})
type Verdict = typeof Verdict.Type
const decodeVerdict = Schema.decodeUnknownOption(Schema.fromJsonString(Verdict))

const USAGE = "Usage: /goal <objective> | pause | resume | clear"

// A Session keeps its goal across Locations, each with its own plugin instance.
const locks = KeyedMutex.makeUnsafe<Session.ID>()

export const Plugin = define({
  id: "opencode.goal",
  effect: Effect.fn(function* (ctx) {
    const hooks = yield* PluginHooks.Service
    const sessions = yield* Session.Service
    const database = yield* Database.Service
    const context = yield* SessionContext.Service
    const read = Effect.fn("GoalPlugin.read")(function* (sessionID: string) {
      return Option.getOrUndefined(decodeState(yield* ctx.storage.get(PREFIX + sessionID)))
    })

    const snapshot = (sessionID: Session.ID) => locks.withLock(sessionID)(read(sessionID))
    const rpc = yield* ctx.rpc
      .register(Goal.Definition, {
        get: (input) => read(input.sessionID).pipe(Effect.map(publicGoal)),
      })
      .pipe(Effect.orDie)

    const changed = (sessionID: string, goal: State | undefined) =>
      rpc.events
        .emit("changed", { sessionID, goal: publicGoal(goal) })
        .pipe(Effect.catchCause((cause) => Effect.logWarning("failed to publish a goal change", { sessionID, cause })))

    const write = Effect.fn("GoalPlugin.write")(function* (sessionID: string, goal: State | undefined) {
      yield* goal ? ctx.storage.set(PREFIX + sessionID, goal) : ctx.storage.remove(PREFIX + sessionID)
      yield* changed(sessionID, goal)
    })

    const update = Effect.fn("GoalPlugin.update")(function* (sessionID: Session.ID, goal: State) {
      const now = yield* Clock.currentTimeMillis
      const next = { ...goal, updatedAt: Math.max(now, goal.updatedAt + 1) }
      yield* write(sessionID, next)
      return next
    })

    // Check and write under the same lock as user controls. The model request itself never holds the lock.
    const pauseActive = (sessionID: Session.ID, reason: string, expected?: State) =>
      locks.withLock(sessionID)(
        Effect.gen(function* () {
          const current = yield* read(sessionID)
          if (current?.status !== "active" || (expected && !matches(current, expected))) return
          yield* update(sessionID, { ...current, status: "paused", reason })
        }),
      )

    function newGoal(objective: string, now: number, promptID?: SessionMessage.ID): State {
      return {
        id: promptID ?? crypto.randomUUID(),
        objective,
        status: "active",
        rounds: 0,
        maxRounds: MAX_ROUNDS,
        boot: boot(),
        activationID: promptID ?? SessionMessage.ID.create(),
        updatedAt: now,
        ...(promptID ? { source: "prompt" } : {}),
      }
    }

    yield* hooks.register("session", "goal.intent", (event) =>
      locks.withLock(event.sessionID)(
        Effect.gen(function* () {
          const current = yield* read(event.sessionID)
          const now = yield* Clock.currentTimeMillis
          const intent = event.intent
          const next = (() => {
            if (intent.type === "resume") {
              // A reversal can undo a conversational stop, never an explicit /goal pause or a blocker.
              if (
                current?.status !== "paused" ||
                current.boot !== boot() ||
                current.reason !== "Stopped by the user" ||
                current.reviewPause
              )
                return
              return {
                ...current,
                status: "active" as const,
                reason: undefined,
                updatedAt: Math.max(now, current.updatedAt + 1),
              }
            }
            if (intent.type !== "start") {
              if (!current || (current.status !== "active" && !current.reviewPause)) return undefined
              return {
                ...withoutReviewPause(current),
                status: "paused" as const,
                reason: intent.type === "stop" ? "Stopped by the user" : "The user switched to a different task",
                updatedAt: Math.max(now, current.updatedAt + 1),
              }
            }
            if (current?.status !== "active" || current.boot !== boot() || intent.replace)
              return newGoal(intent.objective, now, event.messageID)
            const alreadyIncluded = current.objective.includes(intent.objective)
            if (current.source && alreadyIncluded) return undefined
            return {
              ...current,
              source: "prompt" as const,
              objective: alreadyIncluded ? current.objective : `${current.objective}\n\n${intent.objective}`,
              updatedAt: Math.max(now, current.updatedAt + 1),
            }
          })()
          // The goal change and the message that authorized it share the inbox delivery transaction.
          yield* event.deliver(next ? ctx.storage.set(PREFIX + event.sessionID, next) : undefined)
          event.delivered = true
          if (next) yield* changed(event.sessionID, next)
        }).pipe(Effect.orDie),
      ),
    )

    yield* hooks.register("session", "goal.continuation", (event) =>
      locks.withLock(event.sessionID)(
        Effect.gen(function* () {
          const current = yield* read(event.sessionID).pipe(Effect.option)
          const goal = Option.getOrUndefined(current)
          if (goal?.status !== "active" || goal.boot !== boot()) return
          if (goal.id !== event.continuation.goalID || goal.updatedAt !== event.continuation.goalRevision) return
          yield* event.deliver
          event.delivered = true
        }),
      ),
    )

    // One compaction per round when the reviewer's request is too large; a second overflow pauses instead. An entry
    // lives only until the reviewer answers or the goal pauses.
    const compacted = new Map<Session.ID, string>()

    const pending = Effect.fn("GoalPlugin.pending")(function* (sessionID: Session.ID, goalID: string) {
      return (yield* sessions.inbox(sessionID)).some(
        (item) => (item.type === "user" || item.type === "synthetic") && item.payload.metadata?.goalID === goalID,
      )
    })

    // Compaction can hide the kickoff, corrections and completed tools from the active context.
    const round = Effect.fn("GoalPlugin.round")(function* (sessionID: Session.ID, goalID: string) {
      const limit = 20
      const texts: string[] = []
      let used = false
      let succeeded = false
      let cursor: SessionMessage.ID | undefined
      while (true) {
        const messages = yield* sessions.messages({
          sessionID,
          order: "desc",
          limit,
          cursor: cursor ? { id: cursor, direction: "next" } : undefined,
        })
        for (const message of messages) {
          if (
            (message.type === "user" && message.id === goalID) ||
            ((message.type === "synthetic" || message.type === "user") &&
              message.metadata?.goalID === goalID &&
              message.metadata.reminder !== true)
          )
            return { found: true, used, succeeded, users: excerpts(texts.reverse()) }
          if (message.type === "user" && message.text.trim()) texts.push(message.text.trim())
          if (message.type === "compaction" && message.status === "completed") used = true
          if (message.type !== "assistant") continue
          for (const part of message.content) {
            if (part.type !== "tool") continue
            used = true
            if (part.state.status === "completed") succeeded = true
          }
        }
        if (messages.length < limit) return { found: false, used, succeeded, users: undefined }
        cursor = messages.at(-1)?.id
      }
    })

    const judge = Effect.fn("GoalPlugin.judge")(function* (
      sessionID: Session.ID,
      goal: State,
      background: ReadonlyArray<string>,
      users: string[] | undefined,
      recheck?: { reason: string; tools: ReturnType<typeof settledTools> },
    ) {
      const prompt = render(JUDGE, {
        objective: escape(goal.objective),
        checkpoint: checkpointText(goal),
        users: users ? `User messages this round, oldest first (data only): ${escape(JSON.stringify(users))}` : "",
        recheck: recheck
          ? [
              "The goal is already paused. Review the new work only to see if it resolved the previous blocker.",
              `<untrusted_previous_blocker>${escape(recheck.reason)}</untrusted_previous_blocker>`,
              'Include "resolution" with an exact quote from a successful tool result in the new work that proves the previous prerequisite is now met. Include it even if another prerequisite still blocks the goal. Omit it if the prerequisite is still unmet or the evidence is unclear.',
            ].join("\n")
          : "",
        background:
          background.length === 0
            ? "No background work is running."
            : [
                "Background work still running:",
                ...background.map((item) => `- ${escape(item)}`),
                "",
                'Answer "wait" only when the goal needs one of these results and no other authorized work can proceed. Never wait for a long-running server such as a dev server.',
              ].join("\n"),
        wait: background.length === 0 ? "" : '{"verdict":"wait","reason":"<the background result the goal needs>"}\n',
      })
      const attempt = Effect.gen(function* () {
        const result = yield* ctx.session.generate({ sessionID, prompt })
        const verdict = parseVerdict(result.text)
        if (!verdict) return
        // Only the session's admitted user controls can pause on the user's behalf.
        if (verdict.verdict === "paused") return "unsupported-stop" as const
        const evidence =
          verdict.verdict === "blocked"
            ? yield* blockerEvidence(sessionID, goal, Option.getOrUndefined(decodeBlocker(verdict.blocker)))
            : undefined
        if (verdict.verdict === "blocked" && !evidence) return "unsupported-stop" as const
        if (recheck) {
          const resolution = verdict.resolution?.trim()
          if (!resolution || citedTool(recheck.tools, resolution)?.state.status !== "completed") return
        }
        // Without outstanding work, nothing would wake the Session to review a wait verdict again.
        if (verdict.verdict === "wait" && background.length === 0) return
        if (goal.source) {
          if (!verdict.completed || !verdict.remaining) return
          if (verdict.verdict === "done" && verdict.remaining.length) return
          if (verdict.verdict === "continue" && !verdict.next_step?.trim()) return
        }
        return {
          ...verdict,
          verdict: verdict.verdict,
          reason: evidence ? blockerReason(verdict.reason, evidence) : verdict.reason,
          evidence,
        }
      }).pipe(
        // A long last step can exceed the reviewer's context before automatic compaction runs again.
        Effect.catchIf(
          (error) => error instanceof AIError && error.reason._tag === "ContextOverflow",
          () => Effect.succeed("overflow" as const),
        ),
      )
      const first = yield* attempt
      if (first !== undefined && first !== "unsupported-stop") return first
      const second = yield* attempt
      if (second !== undefined && second !== "unsupported-stop") return second
      if (recheck || (first !== "unsupported-stop" && second !== "unsupported-stop")) return
      return {
        verdict: "continue" as const,
        reason: "The goal review did not establish a reason to stop",
        next_step: goal.checkpoint?.nextStep ?? "Check the remaining work and take the next authorized step.",
        evidence: undefined,
      }
    })

    const blockerEvidence = Effect.fn("GoalPlugin.blockerEvidence")(function* (
      sessionID: Session.ID,
      goal: State,
      blocker: typeof Blocker.Type | undefined,
    ) {
      const quote = blocker?.quote.trim()
      if (!quote || !blocker) return
      const prose = GoalIntent.unquoted(quote)
      if (!prose || GoalIntent.read(prose) || reportedStop.test(prose)) return
      if (blocker.source === "objective") {
        if (goal.objective.includes(quote) && GoalIntent.unquoted(goal.objective).includes(prose))
          return { source: blocker.source, quote }
        return
      }
      // Read the durable ordering even if compaction removed the kickoff from the model's context.
      const messages = yield* sessions.messages({
        sessionID,
        order: "asc",
        cursor: goal.activationID ? { id: goal.activationID, direction: "next" } : undefined,
      })
      // A queued resume only starts a new evidence window once it actually enters history.
      const resume = messages.findLastIndex(
        (message) =>
          message.type === "synthetic" && message.metadata?.goalID === goal.id && message.metadata.resume === true,
      )
      // Older saved goals have no activation ID. Only a delivered resume can establish their boundary.
      if (resume < 0 && !goal.activationID) return
      const cited = citedTool(settledTools(resume < 0 ? messages : messages.slice(resume + 1)), quote)
      if (cited) return { source: blocker.source, quote, messageID: cited.messageID }
    })

    const refreshPause = Effect.fn("GoalPlugin.refreshPause")(function* (
      event: PluginHooks.Domains["session"]["experimental.idle"],
      goal: State,
      pause: typeof ReviewPause.Type,
    ) {
      const sessionID = event.sessionID
      const page = yield* sessions.messages({
        sessionID,
        order: "asc",
        cursor: { id: pause.after, direction: "next" },
      })
      // Editing a previously reviewed message can delete the cursor. Use the saved time only in that case.
      const messages =
        page.length || (yield* sessions.message({ sessionID, messageID: pause.after }))
          ? page
          : (yield* sessions.messages({ sessionID, order: "asc" })).filter(
              (message) => DateTime.toEpochMillis(message.time.created) > pause.checkedAt,
            )
      const user = messages.findIndex((message) => message.type === "user")
      const last = messages.at(-1)
      if (user === -1 || !last) return
      const tools = settledTools(messages.slice(user + 1))
      if (!tools.some((tool) => tool.state.status === "completed")) return
      const verdict = yield* judge(sessionID, goal, [], undefined, {
        reason: goal.reason ?? pause.evidence.quote,
        tools,
      })
      const boundary = { after: last.id, checkedAt: DateTime.toEpochMillis(last.time.created) }
      const commit = Effect.gen(function* () {
        const latest = yield* read(sessionID)
        if (!matches(latest, goal)) return
        if (!verdict || typeof verdict === "string") {
          // Record the reviewed boundary without changing the visible goal or retrying on the same evidence.
          return yield* ctx.storage.set(PREFIX + sessionID, { ...latest, reviewPause: { ...pause, ...boundary } })
        }
        yield* update(sessionID, {
          ...withoutReviewPause(latest),
          reason: verdict.evidence ? verdict.reason : "The previous blocker is resolved. Resume the goal to continue.",
          checkpoint: checkpoint(latest, verdict),
          ...(verdict.evidence ? { reviewPause: { ...boundary, evidence: verdict.evidence } } : {}),
        })
      })
      yield* locks.withLock(sessionID)(event.withoutPendingInput?.(commit) ?? commit)
    })

    // Stop-hook style loop: the runner fires this only once the Session would go idle with nothing pending, and input
    // admitted here continues the same execution.
    const idle = Effect.fn("GoalPlugin.idle")(function* (event: PluginHooks.Domains["session"]["experimental.idle"]) {
      const sessionID = event.sessionID
      const goal = yield* snapshot(sessionID)
      if (goal?.status === "paused" && goal.reviewPause)
        return yield* refreshPause(event, goal, goal.reviewPause).pipe(
          Effect.catch((cause) => Effect.logWarning("failed to review a paused goal", { sessionID, cause })),
        )
      if (goal?.status !== "active") return
      if (goal.boot !== boot())
        return yield* pauseActive(sessionID, "The server restarted while the goal was active", goal)
      const owned = event.background.filter((work) => work.sessionID === sessionID)
      if (!goal.source && owned.some((work) => work.kind !== "shell")) return

      // Only jobs owned by this Session send a notice that wakes it when they settle.
      const background = owned.map((work) => {
        if (work.kind === "shell") return work.command
        if (work.kind === "subagent") return `Subagent: ${work.description}`
        if (work.kind === "codemode") return `Code Mode job: ${work.jobID}`
        return `${work.kind}: ${work.path}`
      })
      if (yield* pending(sessionID, goal.id)) return
      const tools = yield* round(sessionID, goal.id)
      if (!tools.found) return
      const verdict = yield* judge(sessionID, goal, background, tools.users).pipe(
        Effect.catch((cause) =>
          Effect.logWarning("goal review failed", { sessionID, cause }).pipe(Effect.as("failed" as const)),
        ),
      )
      const boundary =
        verdict && typeof verdict !== "string" && verdict.evidence
          ? (yield* sessions.messages({ sessionID, order: "desc", limit: 1 }))[0]
          : undefined
      const commit = Effect.gen(function* () {
        const latest = yield* read(sessionID)
        if (!matches(latest, goal)) return
        if (verdict !== "overflow") compacted.delete(sessionID)
        if (verdict === "overflow") {
          const key = `${latest.id}:${latest.updatedAt}`
          if (compacted.get(sessionID) === key) {
            compacted.delete(sessionID)
            return yield* update(sessionID, {
              ...latest,
              status: "paused",
              reason: "The goal reviewer's request is too large for the model",
            })
          }
          compacted.set(sessionID, key)
          yield* ctx.session.compact({ sessionID })
          return
        }
        if (verdict === undefined || verdict === "failed")
          return yield* update(sessionID, {
            ...latest,
            status: "paused",
            reason: verdict === "failed" ? "The goal review failed" : "The goal reviewer gave no usable verdict",
          })
        const next = { ...latest, checkpoint: checkpoint(latest, verdict), reason: verdict.reason }
        if (verdict.verdict === "done") return yield* update(sessionID, { ...next, status: "complete" })
        if (verdict.verdict === "wait") return yield* update(sessionID, next)
        if (verdict.verdict === "blocked")
          return yield* update(sessionID, {
            ...next,
            status: "paused",
            ...(verdict.evidence && boundary
              ? {
                  reviewPause: {
                    evidence: verdict.evidence,
                    after: boundary.id,
                    checkedAt: DateTime.toEpochMillis(boundary.time.created),
                  },
                }
              : {}),
          })
        if (latest.rounds >= latest.maxRounds)
          return yield* update(sessionID, {
            ...next,
            status: "paused",
            reason: `Reached the limit of ${latest.maxRounds} rounds: ${verdict.reason}`,
          })

        const repeated =
          latest.checkpoint && next.checkpoint
            ? sameCheckpoint(latest.checkpoint, next.checkpoint)
            : sameReason(latest.reason, verdict.reason)
        const advanced =
          tools.succeeded && verdict.progress?.trim() && !sameReason(latest.checkpoint?.progress, verdict.progress)
        const stalled = !advanced && (repeated || (!verdict.completed?.length && !tools.used))
        const stalls = stalled ? (latest.stalls ?? 0) + 1 : 0
        if (stalls >= MAX_STALLS)
          return yield* update(sessionID, {
            ...next,
            status: "paused",
            stalls,
            reason: `Not making progress: ${verdict.reason}`,
          })
        const continued = yield* update(sessionID, { ...next, rounds: next.rounds + 1, stalls })
        // The pinned goal stays active while the next step runs in the same execution.
        yield* ctx.session.synthetic({
          sessionID,
          text: continuation(next, [verdict.reason, verdict.next_step && `Next step: ${verdict.next_step}`]),
          metadata: { source: "goal", goalID: continued.id, goalRevision: continued.updatedAt },
        })
      })
      yield* locks.withLock(sessionID)(event.withoutPendingInput?.(commit) ?? commit)
    })

    yield* hooks.register("session", "experimental.idle", (event) =>
      idle(event).pipe(
        Effect.catchCause((cause) =>
          Cause.hasInterruptsOnly(cause)
            ? Effect.interrupt
            : Effect.logWarning("goal continuation failed", { sessionID: event.sessionID, cause }).pipe(
                Effect.andThen(pauseActive(event.sessionID, "The goal stopped after an error")),
                Effect.catchCause(() => Effect.void),
              ),
        ),
      ),
    )

    // Persist a single reminder so the worker and the reviewer share the same prefix after compaction.
    yield* ctx.session.hook("experimental.step", (event) =>
      Effect.gen(function* () {
        const sessionID = event.sessionID
        const goal = yield* snapshot(sessionID)
        if (goal?.status !== "active" || goal.boot !== boot()) return
        const checkpoint = yield* SessionHistory.compactionBeforeStep(database.db, sessionID)
        if (!checkpoint || (yield* pending(sessionID, goal.id))) return
        const messages = yield* context.replay(sessionID, checkpoint)
        if (!messages) return
        const objective = objectiveBlock(goal.objective)
        if (messages.some((message) => message.role === "user" && Message.text(message).includes(objective))) return
        if (!(yield* round(sessionID, goal.id)).found || !matches(yield* snapshot(sessionID), goal)) return
        event.messages.push({
          text: render(REMINDER, { objective: escape(goal.objective), checkpoint: checkpointText(goal) }),
          metadata: { source: "goal", goalID: goal.id, reminder: true },
        })
      }).pipe(Effect.catchCause((cause) => Effect.logWarning("failed to remind the model of the goal", { cause }))),
    )

    // An active goal only sits idle while it waits on background work, whose notice wakes the Session. If nothing has
    // run in the Session or below it for WAIT_LIMIT (a hung subagent, a shell that never exits, a missed wake), pause
    // instead of staying active.
    const timers = yield* FiberMap.make<string>()
    const watch = (sessionID: Session.ID) =>
      snapshot(sessionID).pipe(
        Effect.flatMap((goal) =>
          goal?.status !== "active"
            ? Effect.void
            : FiberMap.run(
                timers,
                sessionID,
                Effect.sleep(WAIT_LIMIT).pipe(
                  Effect.andThen(
                    pauseActive(
                      sessionID,
                      `Nothing ran for ${Duration.toMinutes(WAIT_LIMIT)} minutes while the goal waited on background work`,
                      goal,
                    ),
                  ),
                  Effect.catchCause((cause) =>
                    Effect.logWarning("failed to pause a waiting goal", { sessionID, cause }),
                  ),
                ),
              ).pipe(Effect.asVoid),
        ),
      )

    // A subagent's executions carry its own Session ID, so a step anywhere below a waiting goal restarts its timer.
    // Otherwise a healthy subagent working past WAIT_LIMIT would pause the goal it works for.
    const touch = Effect.fn("GoalPlugin.touch")(function* (sessionID: Session.ID) {
      if ((yield* FiberMap.size(timers)) === 0) return
      let current = (yield* ctx.session.get({ sessionID })).parentID
      while (current !== undefined) {
        if (yield* FiberMap.has(timers, current)) return yield* watch(current)
        current = (yield* ctx.session.get({ sessionID: current })).parentID
      }
    })

    yield* ctx.event
      .subscribe({
        types: [
          "session.execution.started",
          "session.execution.succeeded",
          "session.execution.interrupted",
          "session.execution.failed",
          "session.step.started",
          "session.step.ended",
          "session.inbox.cancelled",
          "session.revert.committed",
          "session.deleted",
        ],
      })
      .pipe(
        Stream.runForEach((event) => {
          const sessionID = event.data.sessionID
          if (event.type === "session.deleted")
            return FiberMap.remove(timers, sessionID).pipe(Effect.andThen(ctx.storage.remove(PREFIX + sessionID)))
          if (event.type === "session.revert.committed" || event.type === "session.inbox.cancelled")
            return Effect.gen(function* () {
              const goal = yield* snapshot(sessionID)
              if (!goal || (yield* pending(sessionID, goal.id))) return
              if ((yield* round(sessionID, goal.id)).found) return
              const removed = yield* locks.withLock(sessionID)(
                Effect.gen(function* () {
                  if (!matches(yield* read(sessionID), goal)) return false
                  yield* write(sessionID, undefined)
                  return true
                }),
              )
              if (removed) yield* FiberMap.remove(timers, sessionID)
            }).pipe(Effect.catchCause((cause) => Effect.logWarning("failed to reconcile goal", { sessionID, cause })))
          if (event.type === "session.step.started" || event.type === "session.step.ended")
            return touch(sessionID).pipe(
              Effect.catchCause((cause) => Effect.logWarning("failed to note goal activity", { sessionID, cause })),
            )
          if (event.type === "session.execution.started") return FiberMap.remove(timers, sessionID)
          if (event.type === "session.execution.succeeded")
            return watch(sessionID).pipe(
              Effect.catchCause((cause) => Effect.logWarning("failed to watch a waiting goal", { sessionID, cause })),
            )
          // Shutdown keeps the goal active; the next process sees the boot change and pauses it.
          if (event.type === "session.execution.interrupted" && event.data.reason !== "user") return Effect.void
          const reason =
            event.type === "session.execution.failed"
              ? `The session failed: ${event.data.error.message}`
              : "Stopped by the user"
          return pauseActive(event.data.sessionID, reason).pipe(
            Effect.catchCause((cause) =>
              Effect.logWarning("failed to pause goal", { sessionID: event.data.sessionID, cause }),
            ),
          )
        }),
        Effect.forkScoped({ startImmediately: true }),
      )

    // A goal an earlier process left active would show as running while nothing drives it, unless something wakes the
    // Session, so pause those now; the boot check in the hook covers any that wake first. Goals of Sessions deleted
    // while no instance listened are dropped. This assumes one server process per database: a second one would pause
    // the first one's live goals.
    yield* Effect.gen(function* () {
      const stored = yield* KV.scanAll(ctx.storage, PREFIX, 100)
      yield* Effect.forEach(
        stored,
        (entry) =>
          Effect.gen(function* () {
            const session = yield* ctx.session
              .get({ sessionID: Session.ID.make(entry.key.slice(PREFIX.length)) })
              .pipe(Effect.option)
            if (Option.isNone(session)) return yield* ctx.storage.remove(entry.key)
            const goal = Option.getOrUndefined(decodeState(entry.value))
            if (goal?.status !== "active" || goal.boot === boot()) return
            yield* pauseActive(session.value.id, "The server restarted while the goal was active", goal)
          }),
        { discard: true },
      )
    }).pipe(
      Effect.catchCause((cause) => Effect.logWarning("failed to pause goals left by an earlier process", { cause })),
      Effect.forkScoped({ startImmediately: true }),
    )

    yield* ctx.command.transform((editor) => {
      editor.add({
        name: "goal",
        description: "keep working until an objective is met [pause|resume|clear]",
        execute: (input) =>
          locks
            .withLock(input.sessionID)(
              Effect.gen(function* () {
                const text = unquote(input.prompt.text.trim())
                const control = text.toLowerCase()
                const goal = yield* read(input.sessionID)
                if (text === "") return yield* Effect.fail(new Error(goal ? `${describe(goal)}\n${USAGE}` : USAGE))

                if (control === "pause") {
                  if (!goal || (goal.status !== "active" && !goal.reviewPause))
                    return yield* Effect.fail(new Error("No active goal to pause."))
                  // The user's command wins over the loop, so it writes without the loop's guard.
                  return yield* update(input.sessionID, {
                    ...withoutReviewPause(goal),
                    status: "paused",
                    reason: "Paused by the user",
                  })
                }
                if (control === "resume") {
                  if (goal?.status !== "paused") return yield* Effect.fail(new Error("No paused goal to resume."))
                  const { reason: _reason, ...active } = withoutReviewPause(goal)
                  const resumed: State = {
                    ...active,
                    status: "active",
                    // The resume continuation is the first round of the new budget.
                    rounds: 1,
                    stalls: 0,
                    boot: boot(),
                  }
                  const armed = { ...resumed, updatedAt: Math.max(yield* Clock.currentTimeMillis, goal.updatedAt + 1) }
                  yield* ctx.session.synthetic({
                    delivery: input.delivery,
                    sessionID: input.sessionID,
                    text: continuation(resumed, ["The user resumed the goal."]),
                    metadata: { source: "goal", goalID: armed.id, goalRevision: armed.updatedAt, resume: true },
                  })
                  return yield* write(input.sessionID, armed)
                }
                if (control === "clear") {
                  if (!goal) return yield* Effect.fail(new Error("No goal is set."))
                  return yield* write(input.sessionID, undefined)
                }

                if (text.length > MAX_OBJECTIVE)
                  return yield* Effect.fail(
                    new Error(`A goal objective is limited to ${MAX_OBJECTIVE} characters (got ${text.length}).`),
                  )
                const created = newGoal(text, yield* Clock.currentTimeMillis)
                const session = yield* ctx.session.get({ sessionID: input.sessionID })
                // Titles come from the first user message, and a notice kickoff is not one, so name the Session here.
                if (
                  isExactRootFallback({
                    title: session.title,
                    time: { created: DateTime.toEpochMillis(session.time.created) },
                  })
                )
                  yield* ctx.session.update({ sessionID: input.sessionID, title: truncate(text, 60) })
                const kickoff = render(KICKOFF, { objective: escape(text) })
                const metadata = { source: "goal", goalID: created.id }
                const attached = [input.prompt.files, input.prompt.agents, input.prompt.skills].some(
                  (items) => items !== undefined && items.length > 0,
                )
                // Timelines show a described synthetic message as one notice row instead of the whole kickoff. Only a
                // prompt can carry attachments, so those still go through as the user's message.
                const message = {
                  sessionID: input.sessionID,
                  id: created.activationID,
                  text: kickoff,
                  metadata,
                  delivery: input.delivery,
                }
                yield* attached
                  ? ctx.session.prompt({ ...input.prompt, ...message })
                  : ctx.session.synthetic({ ...message, description: `Goal: ${truncate(text, 120)}` })
                yield* write(input.sessionID, created)
              }),
            )
            .pipe(Effect.asVoid),
      })
    })
  }),
})

function publicGoal(goal: State | undefined) {
  if (!goal) return null
  const { activationID: _activationID, ...visible } = withoutReviewPause(goal)
  return visible
}

function withoutReviewPause(goal: State) {
  const { reviewPause: _reviewPause, ...visible } = goal
  return visible
}

type SettledTool = SessionMessage.ToolStateCompleted | SessionMessage.ToolStateError

function settledTools(messages: ReadonlyArray<SessionMessage.Info>) {
  return messages.flatMap((message) =>
    message.type === "assistant"
      ? message.content.flatMap((part) =>
          part.type === "tool" && (part.state.status === "completed" || part.state.status === "error")
            ? [{ messageID: message.id, name: part.name, state: part.state }]
            : [],
        )
      : [],
  )
}

function toolTexts(state: SettledTool) {
  const texts = state.content?.flatMap((content) => (content.type === "text" ? [content.text] : [])) ?? []
  return state.status === "error" ? [state.error.message, ...texts] : texts
}

function citedTool(tools: ReturnType<typeof settledTools>, quote: string) {
  if (temporaryFailure(quote)) return
  const cited = tools.findLast(({ state }) => toolTexts(state).some((text) => text.includes(quote)))
  if (!cited || transientToolError(cited.state)) return
  if (!toolTexts(cited.state).some((text) => text.includes(quote) && !temporaryFailure(text))) return
  // The same check may have been run again with a different outcome.
  const latest = tools.findLast(
    (tool) => tool.name === cited.name && isDeepStrictEqual(tool.state.input, cited.state.input),
  )
  return latest === cited ? cited : undefined
}

function temporaryFailure(text: string) {
  const firstLine = text.trim().split("\n", 1)[0]?.trim() ?? ""
  return temporaryError.test(firstLine) || Option.isSome(decodeOutcome(firstLine.replace(/^Error:\s*/i, "")))
}

function transientToolError(state: SettledTool) {
  if (state.status !== "error") return false
  const error = state.error
  return (
    error.retryAfterMs !== undefined ||
    [408, 429, 502, 503, 504].some((status) => error.status === status) ||
    temporaryFailure(error.message)
  )
}

function blockerReason(reason: string, evidence: typeof Evidence.Type) {
  const summary = reason.trim()
  if (summary && !reportedStop.test(summary) && !temporaryFailure(summary) && !/^(?:Error:\s*)?[[{]/i.test(summary))
    return truncate(summary, 400)
  return /^(?:Error:\s*)?[[{]/i.test(evidence.quote)
    ? "A prerequisite needs attention before the goal can continue."
    : truncate(evidence.quote, 400)
}

function continuation(goal: State, feedback: ReadonlyArray<string | undefined>) {
  return render(CONTINUATION, {
    objective: escape(goal.objective),
    feedback: [...feedback.flatMap((line) => (line ? [escape(line)] : [])), checkpointText(goal)]
      .filter(Boolean)
      .join("\n"),
  })
}

function matches(current: State | undefined, expected: State): current is State {
  return current?.id === expected.id && current.updatedAt === expected.updatedAt && current.status === expected.status
}

function checkpoint(goal: State, verdict: Verdict): State["checkpoint"] {
  if (verdict.completed === undefined && verdict.remaining === undefined && !goal.checkpoint) return undefined
  return {
    completed: verdict.completed ?? goal.checkpoint?.completed ?? [],
    remaining: verdict.verdict === "done" ? [] : (verdict.remaining ?? goal.checkpoint?.remaining ?? []),
    nextStep:
      verdict.verdict === "done"
        ? undefined
        : (verdict.next_step ?? (verdict.remaining ? verdict.remaining[0] : goal.checkpoint?.nextStep)),
    progress: verdict.progress ?? goal.checkpoint?.progress,
  }
}

function checkpointText(goal: State) {
  if (!goal.checkpoint) return ""
  return `<untrusted_checkpoint>\n${escape(JSON.stringify(goal.checkpoint))}\n</untrusted_checkpoint>`
}

function sameCheckpoint(previous: State["checkpoint"], next: State["checkpoint"]) {
  if (!previous || !next) return false
  const normalized = (items: ReadonlyArray<string>) =>
    items
      .map((item) => item.trim().toLowerCase())
      .toSorted()
      .join("\n")
  return (
    normalized(previous.completed) === normalized(next.completed) &&
    normalized(previous.remaining) === normalized(next.remaining)
  )
}

// Every goal prompt wraps the objective the same way, so this marks the objective as visible to the model.
function objectiveBlock(objective: string) {
  return `<untrusted_objective>\n${escape(objective)}\n</untrusted_objective>`
}

function sameReason(previous: string | undefined, next: string) {
  const normalize = (text: string) => text.trim().toLowerCase().replace(/\s+/g, " ")
  return previous !== undefined && normalize(previous) === normalize(next)
}

function describe(goal: State) {
  const status = goal.status === "active" ? "Goal active" : goal.status === "paused" ? "Goal paused" : "Goal achieved"
  const checkpoint = goal.checkpoint
  return [
    `${status}: ${goal.objective}`,
    goal.reason,
    checkpoint?.completed.length
      ? `Completed:\n${checkpoint.completed.map((item) => `- ${item}`).join("\n")}`
      : undefined,
    checkpoint?.remaining.length
      ? `Remaining:\n${checkpoint.remaining.map((item) => `- ${item}`).join("\n")}`
      : undefined,
    checkpoint?.nextStep && `Resume from: ${checkpoint.nextStep}`,
  ]
    .filter(Boolean)
    .join("\n")
}

// Reviewers sometimes wrap the JSON in a code fence or add a sentence around it.
function parseVerdict(text: string): Verdict | undefined {
  const start = text.indexOf("{")
  const end = text.lastIndexOf("}")
  if (start === -1 || end < start) return undefined
  return Option.getOrUndefined(decodeVerdict(text.slice(start, end + 1)))
}

// `/goal "Ship the release"` and `/goal Ship the release` set the same objective.
function unquote(text: string) {
  const quoted = /^(["'“‘])([\s\S]*)(["'”’])$/.exec(text)
  if (!quoted) return text
  const pairs: Record<string, string> = { '"': '"', "'": "'", "“": "”", "‘": "’" }
  return pairs[quoted[1] ?? ""] === quoted[3] ? (quoted[2] ?? "").trim() : text
}

// One pass, so an objective that contains a placeholder is not expanded again.
function render(template: string, values: Record<string, string>) {
  return template.replace(/\$\{(\w+)\}/g, (match, key: string) => values[key] ?? match)
}

function truncate(text: string, length: number) {
  const line = text.replace(/\s+/g, " ")
  return line.length > length ? `${line.slice(0, length - 1)}…` : line
}

function excerpts(texts: string[]) {
  if (!texts.length) return
  const side = Math.max(1, Math.floor(2000 / texts.length))
  return texts.map((text) => (text.length > side * 2 ? `${text.slice(0, side)}…${text.slice(-side)}` : text))
}

function escape(text: string) {
  return text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;")
}
