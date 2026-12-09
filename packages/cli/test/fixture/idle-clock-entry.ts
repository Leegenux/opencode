import { readFileSync } from "node:fs"
import { NodeServices } from "@effect/platform-node"
import { ensurePluginRuntime } from "@opencode/plugin/runtime"
import { ServerProcess } from "@opencode/server/process"
import { Effect } from "effect"
import { SessionExecution } from "../../../core/src/session/execution"
import manifest from "../../package.json" with { type: "json" }
ensurePluginRuntime()
const path = process.env.HERMES_E2E_NATIVE_IDLE_CLOCK
if (!path) throw new Error("The private idle fixture requires a clock file")
const port = Number(process.argv[process.argv.indexOf("--port") + 1])
await Effect.runPromise(
  ServerProcess.start<never, never>({
    app: { name: "OpenCode private idle fixture", version: manifest.version, channel: "latest" },
    hostname: "127.0.0.1",
    port,
    password: process.env.OPENCODE_PASSWORD,
    database: { path: process.env.OPENCODE_DB },
    models: { fetch: false },
    fs: { fff: false },
  }).pipe(
    Effect.andThen((server) => server.shutdown),
    Effect.provideService(SessionExecution.IdleClock, () => Number(readFileSync(path, "utf8"))),
    Effect.provide(NodeServices.layer),
    Effect.scoped,
  ),
)
