import type { SettingsHost } from "./settings-dialog"
import "./settings.css"

const host = (window.parent as Window & { chopSettings?: SettingsHost })
  .chopSettings
if (host) {
  document.documentElement.dataset.theme =
    window.parent.document.documentElement.dataset.theme
  window.chop = { platform: "linux", web: {} } as unknown as Window["chop"]
  window.settings = {
    state: async () => host.state(),
    onState: (callback) => host.onState(callback),
    ready: () => {},
    send: (key, value) => host.send(key, value),
    source: () => host.source(),
    close: () => host.close(),
  }
  await import("../../desktop/src/settings/main.tsx")
} else location.replace("/")
