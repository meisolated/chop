import type { Preferences } from "../../desktop/src/settings/preferences"
import { get, post } from "./server"

// The desktop app draws Settings in a second window. Here the same page sits
// in a frame, and talks to the workspace through its parent.
type Session = {
  user: string
  password: boolean
  version: string
  source: string
}
type State = Omit<Preferences, "version" | "revision">
export type SettingsHost = {
  state(): Preferences | null
  onState(callback: (state: Preferences) => void): void
  send(key: string, value: string): void
  source(): void
  close(): void
}
declare global {
  interface Window {
    chopSettings?: SettingsHost
  }
}

let state: State | undefined
let revision = 0
let session: Session | undefined
let update: ((state: Preferences) => void) | undefined
const listeners = new Set<(key: string, value: string) => void>()

export function preferences(callback: (key: string, value: string) => void) {
  listeners.add(callback)
  return () => void listeners.delete(callback)
}
const snapshot = () =>
  state ? { ...state, version: session?.version ?? "", revision } : null
export function publish(text: string) {
  state = JSON.parse(text)
  revision++
  const next = snapshot()
  if (next) update?.(next)
}

export async function openSettings() {
  if (document.querySelector(".web-settings")) return
  session ??= await get<Session>("/session")
  const dialog = document.createElement("dialog")
  dialog.className = "web-settings"
  dialog.setAttribute("aria-label", "Settings")
  const frame = document.createElement("iframe")
  frame.title = "Settings"
  frame.src = "/settings.html"
  const foot = document.createElement("footer")
  const who = document.createElement("span")
  who.textContent = session.password ? "Signed in" : session.user
  foot.append(who)
  const button = (label: string, run: () => void) => {
    const el = document.createElement("button")
    el.textContent = label
    el.onclick = run
    foot.append(el)
  }
  const leave = (path: string) => async () => {
    await post(path)
    location.assign("/")
  }
  if (session.password) button("Sign out", leave("/logout"))
  button("Sign out everywhere", leave("/logout?all"))
  button("Done", () => dialog.close())
  dialog.append(frame, foot)
  dialog.onclose = () => {
    update = undefined
    dialog.remove()
  }
  window.chopSettings = {
    state: snapshot,
    onState: (callback) => {
      update = callback
    },
    send: (key, value) => {
      for (const listener of listeners) listener(key, value)
      // The folder picker and the file browser open in the workspace.
      if (key === "choose" || key === "reveal") dialog.close()
    },
    source: () => void open(session!.source, "_blank", "noopener"),
    close: () => dialog.close(),
  }
  document.body.append(dialog)
  dialog.showModal()
}
