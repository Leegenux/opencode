import type { SessionMessageAssistant, SessionMessageInfo } from "@opencode/client/promise"
import { useI18n } from "@opencode/ui/context/i18n"
import { Match } from "effect"
import { createMemo, Show, type Accessor } from "solid-js"
import type { TimelineRow } from "./timeline-row"

type Content = SessionMessageAssistant["content"][number]

export function createTimelineTimestamp(input: {
  enabled?: Accessor<boolean>
  messageByID: Accessor<ReadonlyMap<string, SessionMessageInfo>>
  resolveContent: (message: SessionMessageInfo | undefined, partID: string) => Content | undefined
}) {
  const i18n = useI18n()

  const format = createMemo(() => {
    if (!input.enabled?.()) return
    const locale = i18n.locale()

    return {
      date: new Intl.DateTimeFormat(locale, { year: "numeric", month: "2-digit", day: "2-digit" }),
      time: new Intl.DateTimeFormat(locale, { timeStyle: "medium", hourCycle: "h23" }),
    }
  })

  return function TimelineTimestamp(props: { row: TimelineRow.TimelineRow }) {
    const target = createMemo(() => timestampTarget(props.row))

    const message = createMemo(() => {
      const ref = target()

      return ref && input.messageByID().get(ref.messageID)
    })

    const time = createMemo(() => messageTime(message(), target()?.partID, input.resolveContent))

    const date = createMemo(() => {
      const timestamp = time()

      if (timestamp === undefined) return
      const value = new Date(timestamp)

      if (Number.isFinite(value.getTime())) return value
    })

    return (
      <Show when={date()}>
        {(date) => (
          <time data-slot="session-turn-timestamp" dateTime={date().toISOString()}>
            <bdi>{format()?.date.format(date())}</bdi>{" "}
            <bdi dir="ltr">{format()?.time.format(date())}</bdi>
          </time>
        )}
      </Show>
    )
  }
}

const timestampTarget: (row: TimelineRow.TimelineRow) => { messageID: string; partID?: string } | undefined =
  Match.type<TimelineRow.TimelineRow>().pipe(
    Match.tags({
      UserMessage: (row) => ({ messageID: row.userMessageID }),
      Notice: (row) => ({ messageID: row.messageID }),
      Shell: (row) => ({ messageID: row.messageID }),
      TurnDiff: (row) => ({ messageID: row.messageID }),
      // A summary row starts with its first member, including grouped completion notices.
      AssistantPart: (row) => (row.group.type === "part" ? row.group.ref : row.group.refs[0]),
      Thinking: (row) => row.before?.[0] ?? row.ref,
    }),
    Match.orElse(() => undefined),
  )

function messageTime(
  message: SessionMessageInfo | undefined,
  partID: string | undefined,
  resolveContent: (message: SessionMessageInfo | undefined, partID: string) => Content | undefined,
) {
  if (message?.type !== "assistant" || !partID) return message?.time.created
  const content = resolveContent(message, partID)

  // Text parts have no individual timestamp. Use the step's first recorded output when available.
  return (content?.type === "text" ? message.time.firstToken : content?.time?.created) ?? message.time.created
}
