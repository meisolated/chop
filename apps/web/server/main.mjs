import { existsSync } from "node:fs"
import Module, { createRequire } from "node:module"
import { join } from "node:path"
import { readConfig } from "./config.mjs"
import { createServer } from "./server.mjs"

const require = createRequire(import.meta.url)
const testing = process.argv.includes("--chop-test")
const config = readConfig()
const dist = join(import.meta.dirname, "../dist")
if (!existsSync(join(dist, "index.html")))
  throw Error("Build the page first with: bun run build")

const electron = require("./electron.cjs")
let server
electron.configure({
  data: config.data,
  videos: config.videos,
  exports: config.exports,
  send: (...message) => server?.events.send(...message),
})
const load = Module._load
Module._load = (name, ...rest) =>
  name === "electron" ? electron : load(name, ...rest)
if (config.gpu) process.env.CHOP_EXPORT_GPU = "1"
require("../../desktop/media-tools.cjs").configureMedia(electron.app, testing)
require("../../desktop/style-media.cjs").setCapture(
  require("./stills.cjs").createStills(join(config.data, "Stills"))
)
process.env.CHOP_LIGHT_COPIES = "1"
require("../../desktop/media.cjs").setPreview(
  require("./previews.cjs").createPreviews(join(config.data, "Previews"), {
    gpu: config.gpu,
    app: electron.app,
  })
)
require("../../desktop/library.cjs").register(testing, () => false)

server = createServer({ config, backend: electron, dist })
await server.uploads.sweep()
setInterval(() => void server.uploads.sweep(86_400_000), 3_600_000).unref()
// Only this computer can connect. Tailscale or a tunnel brings visitors in.
await Promise.all(
  [
    [server.app, config.port],
    [server.media, config.mediaPort],
  ].map(
    ([listener, port]) =>
      new Promise((resolve, reject) => {
        listener.once("error", reject)
        listener.listen(port, "127.0.0.1", resolve)
      })
  )
)
console.log("Chop is at " + config.sites.map((s) => s.app.origin).join(", "))

process.on("unhandledRejection", (error) =>
  console.error("Unhandled:", error?.stack ?? error)
)
let stopping = false
for (const signal of ["SIGINT", "SIGTERM"])
  process.on(signal, () => {
    if (stopping) return
    stopping = true
    electron.app.emit("will-quit")
    server.events.close()
    server.app.close()
    server.media.close()
    // Give agents and renders a moment to end before the process does.
    setTimeout(() => process.exit(0), 1500)
  })
