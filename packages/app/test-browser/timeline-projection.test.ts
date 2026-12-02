import { describe, expect, test } from "bun:test"
import type { SessionMessageAssistant, SessionMessageInfo, SessionStatus } from "@opencode/client/promise"
import { Predicate } from "effect"
import { batch, createComputed, createRoot } from "solid-js"
import { createStore, produce } from "solid-js/store"
import {
  createReactiveTimelineProjection,
  reuseTimelineRows,
  Timeline,
  TimelineRow,
  type ReasoningMode,
} from "@opencode/session-ui/timeline/projection"
import { createNextTimelineProjection } from "@opencode/session-ui/timeline-next"
import { timelinePresets } from "@opencode/session-ui/timeline/detail"
import { createTimelineProjection } from "../src/session/timeline/projection"

const assistant = (id: string, content: SessionMessageAssistant["content"]): SessionMessageAssistant => ({
  id,
  type: "assistant",
  agent: "build",
  model: { id: "model", providerID: "provider" },
  time: { created: 2 },
  content,
})

test.each(["finished turn", "current turn"] as const)(
  "adding a live tool does not read unchanged tools in a %s",
  (location) => {
    createRoot((dispose) => {
      let toolReads = 0

      const existing = assistant(
        "earlier",
        Array.from({ length: 128 }, (_, index) => ({
          type: "tool" as const,
          id: `read-${index}`,
          name: "read",
          get state() {
            toolReads++

            return { status: "completed" as const, input: {}, content: [], metadata: {} }
          },
          time: { created: 2 },
        })),
      )

      const user: SessionMessageInfo = { id: "first", type: "user", text: "Read the files", time: { created: 1 } }
      const current: SessionMessageInfo = { id: "current", type: "user", text: "Keep going", time: { created: 3 } }

      const [state, setState] = createStore<{ messages: SessionMessageInfo[] }>({
        messages: [user, existing, ...(location === "finished turn" ? [current] : []), assistant("live", [])],
      })

      const projection = createTimelineProjection({
        sessionMessages: () => state.messages,
        status: () => ({ type: "busy" }),
        reasoningMode: () => "compact",
        timelineDetail: () => timelinePresets.find((preset) => preset.id === "compact")!.value,
      })

      const previousRows = projection.rows()
      expect(toolReads).toBeGreaterThan(0)
      toolReads = 0

      setState(
        "messages",
        (message) => message.id === "live",
        produce((message) => {
          if (message.type !== "assistant") return
          message.content.push({
            type: "tool",
            id: "run",
            name: "shell",
            state: { status: "running", input: { command: "pwd" }, metadata: {} },
            time: { created: 4 },
          })
        }),
      )

      const rows = projection.rows()
      expect(rows).not.toBe(previousRows)
      expect(
        rows.some((row) => {
          if (!Predicate.isTagged(row, "AssistantPart")) return false
          const refs = row.group.type === "part" ? [row.group.ref] : row.group.refs

          return refs.some((ref) => ref.messageID === "live" && ref.partID === "run")
        }),
      ).toBe(true)
      expect(toolReads).toBe(0)

      if (location === "finished turn") expect(rows[1]).toBe(previousRows[1])
      dispose()
    })
  },
)

test("publishes only the delivered turn when a steer and its first step arrive together", () => {
  createRoot((dispose) => {
    const compact = timelinePresets.find((preset) => preset.id === "compact")!.value

    const detail = {
      ...compact,
      commentary: { placement: "grouped" as const },
      tools: { ...compact.tools, placement: "grouped" as const },
    }

    const [state, setState] = createStore<{ messages: SessionMessageInfo[]; pending: ReadonlySet<string> }>({
      messages: [
        { id: "first", type: "user", text: "Start", time: { created: 1 } },
        assistant("first-step", [{ type: "text", text: "Working" }]),
        { id: "steer", type: "user", text: "Read the file", time: { created: 3 } },
      ],
      pending: new Set(["steer"]),
    })

    const projection = createTimelineProjection({
      sessionMessages: () => state.messages,
      status: () => ({ type: "busy" }),
      reasoningMode: () => "compact",
      timelineDetail: () => detail,
      pendingInputIDs: () => state.pending,
    })

    const published: [string | undefined, string | undefined, string | undefined, string | undefined][] = []
    createComputed(() => {
      const phases = projection.turnPhaseByID()

      const row = projection
        .rows()
        .find((row) => Predicate.isTagged(row, "AssistantPart") && row.userMessageID === "steer")

      published.push([
        projection.activeMessageID(),
        phases.get("first")?.status,
        phases.get("steer")?.status,
        Predicate.isTagged(row, "AssistantPart") ? row.group.key : undefined,
      ])
    })
    published.length = 0

    batch(() => {
      setState("pending", new Set<string>())
      setState(
        "messages",
        state.messages.length,
        assistant("steer-step", [
          { type: "text", text: "Opening the file" },
          {
            type: "tool",
            id: "read",
            name: "read",
            state: { status: "running", input: {}, metadata: {} },
            time: { created: 4 },
          },
        ]),
      )
    })

    expect(published).toEqual([["steer", "idle", "working", "context:steer-step:steer-step:text:0"]])
    dispose()
  })
})

for (const factory of [createTimelineProjection, createReactiveTimelineProjection]) {
  describe(factory.name, () => {
    test("only crosses the renderable boundary on text deltas, while retaining live content", () => {
      createRoot((dispose) => {
        let visits = 0
        const historyContent = [{ type: "text" as const, text: "History remains visible." }]

        const [state, setState] = createStore<{ messages: SessionMessageInfo[] }>({
          messages: [
            { id: "old", type: "user", text: "history", time: { created: 0 } },
            {
              ...assistant("old-answer", []),
              get content() {
                visits++

                return historyContent
              },
            },
            { id: "user", type: "user", text: "question", time: { created: 1 } },
            assistant("answer", [{ type: "text", text: "" }]),
          ],
        })

        const projection = factory({
          sessionMessages: () => state.messages,
          status: () => ({ type: "busy" }),
          reasoningMode: () => "compact",
          shellToolDefaultOpen: () => false,
          editToolDefaultOpen: () => false,
          pendingInputIDs: () => new Set(),
        })

        const update = (text: string) =>
          setState(
            "messages",
            3,
            produce((message) => {
              if (message.type === "assistant" && message.content[0].type === "text") message.content[0].text = text
            }),
          )

        const empty = projection.rows()
        expect(visits).toBeGreaterThan(0)
        visits = 0
        update(" \n\t")
        expect(projection.rows()).toBe(empty)
        expect(visits).toBe(0)
        update("The first visible answer.")
        const visible = projection.rows()
        expect(visible.length).toBe(empty.length + 1)
        expect(visits).toBe(0)
        visits = 0
        update("The first visible answer. More streamed words.")
        expect(projection.rows()).toBe(visible)
        expect(visits).toBe(0)
        expect(Timeline.resolveContent(projection.messageByID().get("answer"), "answer:text:0")).toMatchObject({
          text: "The first visible answer. More streamed words.",
        })
        update("")
        expect(projection.rows()).toEqual(empty)
        expect(visits).toBe(0)
        dispose()
      })
    })

    test("matches full construction through grouping, notices, history and preference transitions", () => {
      createRoot((dispose) => {
        const [state, setState] = createStore<{
          messages: SessionMessageInfo[]
          status: SessionStatus
          reasoning: ReasoningMode
          shell: boolean
          edit: boolean
          pending: Set<string>
        }>({
          messages: [
            assistant("answer", [
              { type: "reasoning", text: "Inspect the source", time: { created: 1 } },
              {
                type: "tool",
                id: "read",
                name: "read",
                state: { status: "completed", input: {}, content: [{ type: "text", text: "read" }], metadata: {} },
                time: { created: 1 },
              },
              { type: "text", text: "" },
              {
                type: "tool",
                id: "shell",
                name: "shell",
                state: { status: "running", input: {}, metadata: {} },
                time: { created: 1 },
              },
              {
                type: "tool",
                id: "question",
                name: "question",
                state: { status: "running", input: {}, metadata: {} },
                time: { created: 1 },
              },
            ]),
          ],
          status: { type: "busy" },
          reasoning: "compact",
          shell: false,
          edit: false,
          pending: new Set<string>(),
        })

        const projection = factory({
          sessionMessages: () => state.messages,
          status: () => state.status,
          reasoningMode: () => state.reasoning,
          shellToolDefaultOpen: () => state.shell,
          editToolDefaultOpen: () => state.edit,
          pendingInputIDs: () => state.pending,
        })

        let previous: TimelineRow.TimelineRow[] | undefined

        const verify = () => {
          const full = Timeline.constructSessionMessageRows(
            state.messages,
            state.reasoning !== "hidden",
            state.status,
            state.pending,
            state.shell,
            state.edit,
          )

          previous = reuseTimelineRows(previous, full.rows)
          expect(projection.rows()).toEqual(previous)
          expect(projection.activeMessageID()).toBe(full.activeMessageID)
          expect([...projection.rowByKey().keys()]).toEqual(previous.map(TimelineRow.key))
          expect([...projection.messageByID().keys()]).toEqual(state.messages.map((message) => message.id))
          previous.forEach((row, index) => {
            expect(projection.messageRowIndex().get(row.userMessageID)).toBe(
              previous!.findIndex((item) => item.userMessageID === row.userMessageID),
            )
            expect(projection.messageLastRowIndex().get(row.userMessageID)).toBe(
              previous!.findLastIndex((item) => item.userMessageID === row.userMessageID),
            )
            expect(projection.rowByKey().get(TimelineRow.key(row))).toBe(projection.rows()[index])
          })
        }

        const change = (update: (message: SessionMessageAssistant) => void) => {
          setState(
            "messages",
            (message) => message.id === "answer",
            produce((message) => {
              if (message.type === "assistant") update(message)
            }),
          )
          verify()
        }

        verify()
        change((message) => {
          if (message.content[2].type === "text") message.content[2].text = "Split the context group"
        })
        change((message) => {
          if (message.content[2].type === "text") message.content[2].text = " \n"
        })
        change((message) => {
          if (message.content[0].type === "reasoning") message.content[0].text += " and its callers"
        })
        setState("reasoning", "hidden")
        verify()
        setState("reasoning", "full")
        verify()
        change((message) => {
          if (message.content[1].type === "tool" && message.content[1].state.status === "completed")
            message.content[1].state.metadata = { loaded: ["src/example.ts"] }
        })
        change((message) => {
          if (message.content[3].type === "tool")
            message.content[3].state = {
              status: "completed",
              input: {},
              metadata: {},
              content: [{ type: "text", text: "ok" }],
            }
        })
        setState("shell", true)
        verify()
        change((message) => {
          if (message.content[4].type === "tool")
            message.content[4].state = {
              status: "completed",
              input: {},
              metadata: {},
              content: [{ type: "text", text: "answered" }],
            }
        })
        change((message) => {
          message.content.push({
            type: "tool",
            id: "edit",
            name: "edit",
            state: {
              status: "completed",
              input: {},
              metadata: { files: [{ status: "deleted" }] },
              content: [{ type: "text", text: "edited" }],
            },
            time: { created: 1 },
          })
        })
        setState("edit", true)
        verify()
        change((message) => {
          const tool = message.content.at(-1)

          if (tool?.type === "tool" && tool.state.status === "completed")
            tool.state.metadata = { files: [{ status: "modified" }] }
        })
        change((message) => {
          message.content.push({ type: "reasoning", text: "Working", time: { created: 3 } })
        })
        expect(projection.rows().at(-1)?._tag).toBe("Thinking")
        change((message) => {
          const part = message.content.at(-1)

          if (part?.type === "reasoning") part.time = { created: 3, completed: 4 }
        })
        change((message) => {
          message.retry = { attempt: 1, at: 3, error: { type: "Retry", message: "retry" } }
        })
        change((message) => {
          message.retry = undefined
          message.error = { type: "Interrupted", message: "stopped" }
        })
        change((message) => {
          message.error = { type: "Error", message: "failed" }
        })
        change((message) => {
          message.error = undefined
          message.time.completed = 5
        })
        setState("status", { type: "idle" })
        verify()
        setState(
          "messages",
          produce((messages) =>
            messages.unshift({ id: "user", type: "user", text: "Earlier page", time: { created: 0 } }),
          ),
        )
        verify()
        expect(projection.assistantMessagesByParent().get("user")?.[0].id).toBe("answer")
        expect(projection.userContextByID().get("user")?.agent).toBe("build")
        setState(
          "messages",
          produce((messages) =>
            messages.push(
              { id: "notice", type: "synthetic", text: "hidden", time: { created: 6 } },
              assistant("later", [{ type: "text", text: "Later work" }]),
            ),
          ),
        )
        verify()
        setState("messages", (message) => message.id === "notice", { description: "Visible notice" })
        verify()
        setState(
          "messages",
          produce((messages) => messages.push({ id: "pending", type: "user", text: "Steer", time: { created: 8 } })),
        )
        setState("pending", new Set(["pending"]))
        verify()
        expect(projection.activeMessageID()).toBe("user")
        setState("pending", new Set())
        verify()
        expect(projection.activeMessageID()).toBe("pending")
        const all = [...state.messages]
        setState("messages", (messages) => messages.slice(0, 2))
        verify()
        setState("messages", all)
        verify()
        change((message) => {
          message.content = [{ type: "text", text: "Replacement" }]
        })
        setState("messages", [])
        verify()
        setState("messages", [assistant("new-session", [{ type: "text", text: "New session" }])])
        verify()
        dispose()
      })
    })
  })
}

test("the New timeline drops a thought that ends without text in one step", () => {
  createRoot((dispose) => {
    const [state, setState] = createStore<{ messages: SessionMessageInfo[] }>({
      messages: [{ id: "user", type: "user", text: "question", time: { created: 1 } }],
    })

    const projection = createNextTimelineProjection({
      sessionMessages: () => state.messages,
      status: () => ({ type: "busy" }),
      timelineDetail: () => timelinePresets.find((preset) => preset.id === "compact")!.value,
    })

    const published: string[][] = []

    // Row renderers read the messages and the rows together. That builds the rows of a new step before its thought's
    // visibility is watched, so the rows hear that the thought ended before its visibility does.
    createComputed(() => {
      projection.messageByID()
      published.push(projection.rows().map(TimelineRow.key))
    })

    // The step and its thought arrive as events, after the projection exists.
    setState("messages", 1, assistant("answer", []))
    setState(
      "messages",
      1,
      produce((message) => {
        if (message.type === "assistant") message.content.push({ type: "reasoning", text: "", time: { created: 2 } })
      }),
    )
    expect(published.at(-1)).toEqual(["user-message:user", "thinking:user"])
    published.length = 0

    // Some providers stream thinking with no readable text, so the thought ends as empty as it started.
    setState(
      "messages",
      1,
      produce((message) => {
        if (message.type === "assistant" && message.content[0].type === "reasoning")
          message.content[0].time = { created: 2, completed: 3 }
      }),
    )

    // Rows built from the thought's old visibility would publish it once more, as a row nothing can draw.
    expect(published).toEqual([["user-message:user"]])
    dispose()
  })
})
