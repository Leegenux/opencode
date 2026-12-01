import { expect, test } from "bun:test"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"

const win = process.platform === "win32"

const scenarios: {
  name: string
  expected: "inherited" | "shell" | "default"
  testRoot?: boolean
  onboarding?: boolean
  unset?: boolean
  unixOnly?: boolean
}[] = [
  { name: "ordinary startup", expected: win ? "inherited" : "shell" },
  { name: "explicit test root", testRoot: true, expected: "inherited" },
  { name: "onboarding test root", onboarding: true, expected: "inherited" },
  { name: "shell without an explicit state root", unixOnly: true, unset: true, expected: "default" },
]

test.each(scenarios.filter((scenario) => !scenario.unixOnly || !win))(
  "$name resolves the service registration in its own state root",
  (scenario) => {
    const root = mkdtempSync(path.join(tmpdir(), "opencode-desktop-environment-"))
    const shell = path.join(root, "shell")
    const inherited = path.join(root, "inherited", "state")
    const shellState = path.join(root, "shell-state")
    const defaultState = path.join(root, ".local", "state")

    try {
      if (!win) {
        writeFileSync(
          shell,
          `#!/bin/sh\n${scenario.unset ? "unset XDG_STATE_HOME" : 'export XDG_STATE_HOME="$SHELL_STATE"'}\nexec env -0\n`,
          { mode: 0o755 },
        )
      }

      const child = Bun.spawnSync({
        cmd: [
          process.execPath,
          "--no-env-file",
          "-e",
          `
          import { layer } from "@effect/platform-node/NodePath"
          import { fallback } from "@opencode/client/service"
          import { Effect, Logger } from "effect"
          import { preferApplicationEnvironment } from "./src/main/lifecycle/shell-environment"

          await Effect.runPromise(preferApplicationEnvironment.pipe(Effect.provide(layer), Effect.provide(Logger.layer([]))))
          process.stdout.write(fallback())
        `,
        ],
        env: {
          ...process.env,
          HOME: root,
          USERPROFILE: root,
          SHELL: shell,
          SHELL_STATE: shellState,
          XDG_STATE_HOME: inherited,
          OPENCODE_DESKTOP_TEST_ROOT: scenario.testRoot ? path.dirname(inherited) : "",
          OPENCODE_TEST_ONBOARDING: scenario.onboarding ? "1" : "0",
        },
        stderr: "pipe",
        stdout: "pipe",
      })

      const state = { inherited, shell: shellState, default: defaultState }
      expect(child.stderr.toString()).toBe("")
      expect(child.exitCode).toBe(0)
      expect(child.stdout.toString()).toBe(path.join(state[scenario.expected], "opencode", "service.json"))
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  },
)
