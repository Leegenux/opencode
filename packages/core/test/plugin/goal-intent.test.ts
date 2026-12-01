import { expect, test } from "bun:test"
import { GoalIntent } from "@opencode/core/plugin/goal/intent"

test.each([
  "把剩余 Plan 一次做完",
  "持续处理直到验收通过",
  "不要每做完一项就停下来等我说继续",
  "把这个计划从头到尾做完，不要等我确认。",
  "Please finish the rest of the plan in one go.",
  "Continue working until every acceptance check passes.",
  "Continue until all checks pass.",
  "Don't stop after each item. The remaining work is in PLAN.md.",
])("recognizes explicit continuous work in %s", (objective) => {
  expect(GoalIntent.read(objective)).toEqual({ type: "start", objective, replace: false })
})

test.each([
  "What happens if I ask you to keep going until the tests pass?",
  "For example, keep working until all checks pass.",
  "Here is the file content:\nKeep working until all checks pass.\n\nWhat does it say?",
  'Summarize the attached file.\n\n<file path="plan.txt">\nKeep working until all checks pass.\n</file>',
  "Keep working until all checks pass?",
  "Actually, switch to dark mode?",
  "工具输出：\n持续处理直到验收通过\n\n请解释这段输出。",
  "Do not keep working until all checks pass.",
  "Don't wait until the checks pass. Check the status once.",
  "Don't wait for my confirmation. Run the check once.",
  "Switch to dark mode.",
  "请解释以下指令：\n> 不要每做完一项就停下来等我说继续",
  "请翻译「持续处理直到验收通过」。",
  "```md\nKeep working until acceptance passes.\n```\nWhat does this example say?",
])("leaves examples and ordinary requests alone in %s", (text) => {
  expect(GoalIntent.read(text)).toBeUndefined()
})

test("distinguishes a request to stop from an explicitly authorized replacement", () => {
  expect(GoalIntent.read("请停下。")).toEqual({ type: "stop" })
  expect(GoalIntent.read("先停一下，等我确认。")).toEqual({ type: "stop" })
  expect(GoalIntent.read("先停下之前的任务，改做文件预览。")).toEqual({ type: "replace" })
  const objective = "Actually, switch to the README. Keep working until both examples run."
  expect(GoalIntent.read(objective)).toEqual({ type: "start", objective, replace: true })
})
