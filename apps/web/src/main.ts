import "./web.css"
import { install } from "./bridge"
import { connection } from "./overlay"
import { listen, on } from "./server"
import { loadState, syncState } from "./state"

function failed(error: unknown) {
  console.error("Could not start Chop", error)
  const message = document.createElement("p")
  message.className = "web-failed"
  message.textContent =
    "Couldn’t reach Chop on your computer. Check that it’s on, then reload."
  document.getElementById("root")!.replaceChildren(message)
}
try {
  await loadState()
  install()
  connection((callback) => on("connection", callback))
  listen()
  // The workspace reads window.chop and its settings while it loads.
  await import("../../desktop/src/main.tsx")
  syncState()
} catch (error) {
  failed(error)
}
