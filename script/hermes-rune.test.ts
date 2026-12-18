import { expect, test } from "bun:test"
import { runInNewContext } from "node:vm"

const file = (name: string) => Bun.file(`${import.meta.dir}/hermes-rune/${name}`)
const source = await file("init.js").text()
const panel = `http://127.0.0.1:4321/#${"a".repeat(64)}`

// Exercise the shipped window script with just the Rune services used by this package.
function windowPlugin(rpc: (...args: unknown[]) => Promise<unknown>, server = "local", opener?: (url: string) => void) {
  const opened: string[] = []
  const errors: string[][] = []
  const notices: unknown[] = []
  const events = new Map<string, (event: unknown) => void>()
  const services = {
    Server: {
      RpcAsync: rpc,
      OnEvent: (name: string) => ({ Connect: (fn: (event: unknown) => void) => events.set(name, fn) }),
    },
    Servers: { Current: () => server },
    Sessions: { Routed: () => ({ directory: "project" }) },
    System: { OpenExternal: opener ?? ((url: string) => opened.push(url)) },
    Toast: { Error: (...args: string[]) => errors.push(args), Show: (notice: unknown) => notices.push(notice) },
    Tabs: {},
  }
  type Command = { id: string; run: () => Promise<void>; enabled: () => boolean }
  const commands = new Map<string, Command>()
  const ctx = {
    GetService: (key: keyof typeof services) => services[key],
    AddCommand: (cmd: Command) => commands.set(cmd.id, cmd),
  }
  runInNewContext(source, {
    module: {},
    require: () => ({ defineWindow: (init: (value: typeof ctx) => void) => init(ctx) }),
  })
  const command = commands.get("open")!
  return { open: command.run, enabled: command.enabled, opened, errors, events, notices }
}

test("offers the panel only on the local server", () => {
  expect(windowPlugin(async () => ({})).enabled()).toBe(true)
  expect(windowPlugin(async () => ({}), "remote").enabled()).toBe(false)
})

test.each([0, 1, 65535, 65536, 99999])("checks the loopback panel port %i", async (port) => {
  const url = panel.replace(":4321/", `:${port}/`)
  const app = windowPlugin(async () => ({ ok: true, json: { output: { url } } }))
  await app.open()
  const valid = port === 1 || port === 65535
  expect(app.opened).toEqual(valid ? [url] : [])
  expect(app.errors).toHaveLength(valid ? 0 : 1)
})

test("the exported Rune manifest requests only the capability required by Server.RpcAsync", async () => {
  const pkg = await file("package.json").json()
  const manifest = Bun.TOML.parse(await file(pkg.exports["./gui-experimental"]).text())
  expect(manifest.capabilities).toEqual(["server-write"])
})

test("opens the panel for the local routed project", async () => {
  const calls: unknown[][] = []
  const app = windowPlugin(async (...args) => {
    calls.push(args)
    return { ok: true, json: { output: { url: panel } } }
  })
  await app.open()
  expect(calls).toEqual([["opencode-hermes-memory.panel", "open", {}, { server: "local", directory: "project" }]])
  expect(app.opened).toEqual([panel])
})

test("a rejected panel RPC displays a generic error without leaking the request", async () => {
  const app = windowPlugin(async () => {
    throw new Error(`denied ${panel}`)
  })
  await app.open()
  expect(app.opened).toEqual([])
  expect(app.errors).toEqual([["Hermes Memory", "The local panel is unavailable."]])
})

test("a native opener exception displays only the generic failure notice", async () => {
  const app = windowPlugin(
    async () => ({ ok: true, json: { output: { url: panel } } }),
    "local",
    () => {
      throw new Error(`cannot open ${panel}`)
    },
  )
  await app.open()
  expect(app.errors).toEqual([["Hermes Memory", "The local panel is unavailable."]])
})

test("refuses a panel URL outside loopback", async () => {
  const app = windowPlugin(async () => ({
    ok: true,
    json: { output: { url: panel.replace("127.0.0.1", "example.org") } },
  }))
  await app.open()
  expect(app.opened).toEqual([])
  expect(app.errors).toHaveLength(1)
})

test("a repeated review notification produces a single toast", () => {
  const app = windowPlugin(async () => ({}))
  const send = app.events.get("rpc.opencode-hermes-memory.notifications.published")!
  const event = { serverId: "local", data: { data: { sessionID: "ses_test", id: "notice", text: "Saved" } } }
  send(event)
  send(event)
  expect(app.notices).toHaveLength(1)
  expect(app.notices[0]).toMatchObject({ title: "Hermes review", description: "Saved" })
})
