import { Effect } from "effect"
import { getUserShell, loadShellEnv } from "../service/shell-env"

export const preferApplicationEnvironment = Effect.gen(function* () {
  // Test roots are set before Electron is ready and must also apply to the background service.
  const testing = process.env.OPENCODE_DESKTOP_TEST_ROOT || process.env.OPENCODE_TEST_ONBOARDING === "1"
  const shell = process.platform === "win32" || testing ? null : getUserShell()
  const shellEnv = shell ? yield* loadShellEnv(shell) : null
  yield* Effect.sync(() => {
    if (shellEnv && !shellEnv.XDG_STATE_HOME) delete process.env.XDG_STATE_HOME
    Object.assign(process.env, {
      ...shellEnv,
      OPENCODE_EXPERIMENTAL_ICON_DISCOVERY: "true",
      OPENCODE_EXPERIMENTAL_FILEWATCHER: "true",
      OPENCODE_CLIENT: "desktop",
    })
  })
})
