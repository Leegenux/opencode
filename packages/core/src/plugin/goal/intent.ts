export * as GoalIntent from "./intent.js"

import { Option, Schema } from "effect"

export const key = "opencode.goal.intent"

const Intent = Schema.Union([
  Schema.Struct({ type: Schema.Literal("start"), objective: Schema.String, replace: Schema.Boolean }),
  Schema.Struct({ type: Schema.Literals(["stop", "replace", "resume"]) }),
])
export type Intent = typeof Intent.Type
const decode = Schema.decodeUnknownOption(Intent)
export const fromMetadata = (metadata: Readonly<Record<string, unknown>> | undefined) =>
  Option.getOrUndefined(decode(metadata?.[key]))

const Continuation = Schema.Struct({
  goalID: Schema.String,
  goalRevision: Schema.Number,
  source: Schema.Literal("goal"),
})
export type Continuation = typeof Continuation.Type
const decodeContinuation = Schema.decodeUnknownOption(Continuation)
export const continuationFromMetadata = (metadata: Readonly<Record<string, unknown>> | undefined) =>
  Option.getOrUndefined(decodeContinuation(metadata))

const STOP =
  /^(?:please\s+|请\s*)?(?:(?:stop|pause)(?:\s+(?:now|here|working|(?:the|this|my) (?:goal|task)))?(?:\s+for now)?(?:\s+and wait for (?:my confirmation|me))?|cancel (?:the|this|my) (?:goal|task|plan)|停下(?:来)?|停止(?:执行|当前任务)?|先停(?:下|一下)?|(?:先)?暂停(?:执行|(?:当前|这个)?(?:目标|任务))?|别继续(?:了)?)[.!。！]*$/i
const REPLACE =
  /^(?:actually[,，:]?\s*(?:instead\b|switch\b|stop\b|forget\b)|instead[,，:]\s*|(?:please\s+)?(?:drop (?:the|this) (?:goal|plan|task)|stop (?:the|this|working on)\b)|(?:先)?(?:停下|停止|暂停|放弃|取消)(?:之前|前面|原来|当前|这个|旧的)|(?:现在)?(?:改做|换成|换个任务))/i
const ENGLISH = [
  /^(?:finish|complete|execute|implement|work through|carry out|do (?:the|all|everything))\b[^\n.!?;]{0,180}\b(?:in one (?:go|pass)|all at once|without (?:stopping|waiting for (?:me|another prompt))|until (?:all|every|the)\b)/i,
  /^(?:continue\s+until|(?:do not|don't|never)\s+wait\s+for\s+me to (?:say|tell you to)\s+(?:continue|go on))\b/i,
  /^(?:(?:keep|continue)\s+(?:working|executing|processing|implementing|going)|(?:do not|don't|never)\s+(?:stop|pause))\b[^\n.!?;]{0,160}\b(?:until|after (?:each|every)|for (?:me to|my)\s+(?:say|tell|confirmation)|between (?:steps|items))\b/i,
]
const CHINESE = [
  /^(?:把|将|完成|做完|执行|实现)[^。！？；\n]{0,120}(?:(?:一次(?:性)?|一口气|从头到尾)(?:做完|完成|处理完|执行完)|全部完成后再(?:停|汇报))/,
  /^(?:(?:持续|继续|一直)(?:处理|执行|推进|完成|做|工作)?|(?:不要|别|不用|无需)(?:每(?:做完|完成)[^。！？；\n]{0,35}(?:停|等)|停[下来住]*等|等我(?:说|回复|确认)))[^。！？；\n]{0,120}(?:直到|直至|到[^。！？；\n]{0,30}(?:验收|完成|通过)|然后继续|继续|说继续|等我)/,
  /^(?:不要|别)(?:每(?:做完|完成)[^。！？；\n]{0,35}就停|中途停)/,
  /^(?:只要|如果)[^。！？；\n]{0,85}(?:仍|还|已授权|可推进)[^。！？；\n]{0,85}(?:就|请)\s*继续(?:执行|推进|处理)/,
]

/** The user's prose without quotations, examples, or embedded content. */
export function unquoted(text: string) {
  return text
    .replace(/\r\n/g, "\n")
    .replace(/<file\b[^>]*>[\s\S]*?(?:<\/file\s*>|(?![\s\S]))/gi, " ")
    .replace(/^ {0,3}(`{3,}|~{3,})[^\n]*\n[\s\S]*?(?:^ {0,3}\1[ \t]*$|(?![\s\S]))/gm, " ")
    .replace(
      /^\s*(?:(?:here (?:is|are) (?:the )?)?(?:example|file contents?|tool output|subagent report)|(?:以下是)?(?:示例|文件内容|工具输出|子任务回报))\s*[:：][^\n]*(?:\n[^\n]+)*/gim,
      " ",
    )
    .replace(/^(?:\s*>| {4}|\t)[^\n]*/gm, " ")
    .replace(/`+[^`\n]*`+|“[^”]*”|‘[^’]*’|「[^」]*」|『[^』]*』|"[^"\n]*"|(?<!\w)'[^'\n]+'(?!\w)/g, " ")
    .trim()
}

/** Only an affirmative instruction in the user's own prose can arm a goal. */
export function read(text: string): Intent | undefined {
  const objective = text.trim()
  if (
    /^(?:actually,?\s+keep going|resume (?:the|this) goal|恢复(?:当前|这个)?目标|继续刚才的任务)[.!。！]*$/i.test(
      objective,
    )
  )
    return { type: "resume" }
  const prose = unquoted(objective).replace(/^(?:\s*[-*+]\s|\s*\d+[.)、]\s)[^\n]*/gm, " ")
  const clauses = (prose.match(/[^.!?;。！？；\n]+[.!?;。！？；]?/gu) ?? []).filter((clause) => !/[?？]$/.test(clause))
  const first = clauses[0]?.trim() ?? ""
  const stop = STOP.test(first.split(/[，,]/, 1)[0]?.trim() ?? "")
  const replace = stop || REPLACE.test(first)
  if (
    clauses.some((part) => {
      const clause = part.trim().replace(/^(?:please\s+|请(?:你)?\s*)/i, "")
      return [...ENGLISH, ...CHINESE].some((pattern) => pattern.test(clause))
    })
  )
    return { type: "start", objective, replace }
  if (stop) return { type: "stop" }
  if (replace) return { type: "replace" }
}
