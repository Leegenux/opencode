const plugin = require("@opencode/plugin")

module.exports = plugin.defineWindow((ctx) => {
  const server = ctx.GetService("Server")
  const servers = ctx.GetService("Servers")
  const sessions = ctx.GetService("Sessions")
  const system = ctx.GetService("System")
  const toast = ctx.GetService("Toast")
  const tabs = ctx.GetService("Tabs")

  ctx.AddCommand({
    id: "open",
    title: "Open Hermes Memory",
    description: "Review memories, skills and settings in the local panel",
    keywords: "记忆 审核 设置",
    enabled: () => servers.Current() === "local",
    run: async () => {
      const session = sessions.Routed()
      const options = { server: "local", directory: session?.directory }
      try {
        const response = await server.RpcAsync("opencode-hermes-memory.panel", "open", {}, options)
        const body = response.json
        const url = (body?.output ?? body?.data?.output ?? body?.data)?.url
        const match = typeof url === "string" && /^http:\/\/127\.0\.0\.1:([1-9]\d{0,4})\/#[a-f0-9]{64}$/.exec(url)
        if (response.ok && match && Number(match[1]) <= 65535) {
          system.OpenExternal(url)
          return
        }
      } catch {
        // The bridge can reject before returning a response. Never display a panel URL or RPC details.
      }
      toast.Error("Hermes Memory", "The local panel is unavailable.")
    },
  })

  const seen = new Set()
  server.OnEvent("rpc.opencode-hermes-memory.notifications.published").Connect((event) => {
    const notice = event.data?.data ?? event.data
    if (!notice?.sessionID || !notice.id || !notice.text) return
    const key = JSON.stringify([event.serverId, notice.sessionID, notice.id])
    if (seen.has(key)) return
    seen.add(key)
    toast.Show({
      title: "Hermes review",
      description: notice.text,
      actions: [
        {
          label: "Open session",
          run: () => tabs.Open({ server: event.serverId, sessionId: notice.sessionID }),
        },
      ],
    })
  })
})
