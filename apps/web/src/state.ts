import { get, post } from "./server"

// Choices about the library follow you between devices. Drafts, panel sizes
// and the theme stay with this browser.
const shared =
  /^(agent|permissions|shortcuts|midTurnSend|gettingStarted|downloadRetention|(model|effort|chop\.published)\..*|.*:(archived|archivedProjects|agentPicks))$/
type Values = Record<string, string>
let saved: Values = {}

function current() {
  const values: Values = {}
  for (const key of Object.keys(localStorage))
    if (shared.test(key)) values[key] = localStorage.getItem(key)!
  return values
}
function difference(from: Values, to: Values) {
  const changes: Record<string, string | null> = {}
  for (const key of new Set([...Object.keys(from), ...Object.keys(to)]))
    if (from[key] !== to[key]) changes[key] = to[key] ?? null
  return changes
}

export async function loadState() {
  saved = await get<Values>("/state")
  for (const [key, value] of Object.entries(difference(current(), saved)))
    if (value === null) localStorage.removeItem(key)
    else localStorage.setItem(key, value)
}

async function push() {
  const values = current()
  const changes = difference(saved, values)
  if (!Object.keys(changes).length) return
  const before = saved
  saved = values
  try {
    await post("/state", changes)
  } catch (error) {
    saved = before
    console.error("Couldn’t save settings", error)
  }
}
export function syncState() {
  // The workspace writes localStorage directly, which has no event of its own.
  let pushing = Promise.resolve()
  const next = () => (pushing = pushing.then(push))
  setInterval(() => void next(), 2000)
  document.addEventListener("visibilitychange", async () => {
    await next()
    if (document.visibilityState !== "visible") return
    const latest = await get<Values>("/state")
    // The workspace reads these once. Load it again with the new choices.
    if (Object.keys(difference(current(), latest)).length) location.reload()
  })
}
