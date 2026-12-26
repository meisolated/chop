// Talks to the computer that runs Chop. Phones drop connections all the time,
// so every request can be repeated without doing its work twice.
export type Shown = {
  name: string
  // Set for a file. A folder opens in the file browser instead.
  url?: string
  size?: number
  folder?: string
}
export type Entry = {
  name: string
  path: string
  folder: boolean
  size?: number
  time?: number
}
export type Listing = { path: string; parent: string | null; items: Entry[] }

const page = crypto.randomUUID()
const pause = (ms: number) => new Promise((done) => setTimeout(done, ms))

// The backend's own errors, as opposed to a connection that failed.
export class ServerError extends Error {}

function signedOut() {
  location.reload()
  // Leave the caller waiting. The sign-in page replaces this one.
  return new Promise<never>(() => {})
}
async function request(path: string, init?: RequestInit) {
  const response = await fetch(path, init)
  if (response.status === 401) return signedOut()
  return response
}
// Keep trying through a lost connection or a restarting proxy.
async function persistent(
  start: (again: boolean) => Promise<Response>,
  patience = 90_000
) {
  let lost = 0
  for (let again = false; ; again = true) {
    try {
      const response = await start(again)
      if (![502, 503, 504, 520, 522, 524, 530].includes(response.status))
        return response
    } catch (error) {
      if (error instanceof DOMException && error.name === "AbortError")
        throw error
    }
    lost ||= Date.now()
    // Time asleep doesn't count. Timers stop while a phone is locked.
    if (Date.now() - lost > patience && document.visibilityState === "visible")
      throw new ServerError("Couldn’t reach your computer. Try again.")
    await pause(1500)
  }
}
async function failure(response: Response) {
  const text = await response.text()
  try {
    return new ServerError(JSON.parse(text).error)
  } catch {
    return new ServerError(`Your computer answered ${response.status}`)
  }
}

let show: (shown: Shown) => void = () => {}
export function onShown(callback: typeof show) {
  show = callback
}

export async function call<T>(
  name: string,
  args: unknown[] = [],
  choice?: string[]
): Promise<T> {
  const url = `/rpc/${name}?id=${crypto.randomUUID()}`
  const body = JSON.stringify({
    // An object leaves out undefined arguments. An array makes them null.
    args: { ...args },
    count: args.length,
    choice,
    page,
  })
  let accepted = false
  for (;;) {
    const response = await persistent(async (again) => {
      // The first request may have arrived even though its answer didn't.
      if (accepted || again) {
        const joined = await request(url, {
          method: "POST",
          headers: { "X-Chop-Again": "1" },
        })
        if (joined.status !== 410 || accepted) return joined
      }
      return request(url, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body,
      })
    })
    if (response.status === 202) {
      accepted = true
      continue
    }
    if (!response.ok) throw await failure(response)
    if (!response.headers.get("Content-Type")?.includes("json"))
      return (await response.arrayBuffer()) as T
    const { value, error, shown } = await response.json()
    if (error != null) throw new ServerError(error)
    if (shown) show(shown)
    return value
  }
}

export async function get<T>(path: string): Promise<T> {
  const response = await persistent(() => request(path), 20_000)
  if (!response.ok) throw await failure(response)
  return response.json()
}
export async function post<T>(path: string, value?: unknown): Promise<T> {
  const response = await persistent(
    () =>
      request(path, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(value ?? null),
      }),
    20_000
  )
  if (!response.ok) throw await failure(response)
  return response.json()
}

const part = 8 * 1024 * 1024
export async function upload(
  file: File,
  progress: (bytes: number) => void,
  signal: AbortSignal
) {
  const token = await call<string>("begin")
  try {
    let offset = 0
    while (offset < file.size) {
      const from = offset
      const response = await persistent(async (again) => {
        if (again) {
          // Some of this part may already be on the disk.
          const size = await request("/upload/" + token, { signal })
          if (!size.ok) return size
          offset = (await size.json()).size
          if (offset >= Math.min(from + part, file.size))
            return Response.json({ size: offset })
        }
        return request(`/upload/${token}?offset=${offset}`, {
          method: "PUT",
          body: file.slice(offset, Math.min(from + part, file.size)),
          signal,
        })
      }, 10 * 60_000)
      if (response.status === 409) {
        await pause(1000)
        offset = (await get<{ size: number }>("/upload/" + token)).size
        continue
      }
      if (!response.ok) throw await failure(response)
      offset = (await response.json()).size
      progress(offset)
    }
    return token
  } catch (error) {
    await call("discard", [[token]]).catch(() => {})
    throw error
  }
}

// Progress events. The server numbers them, so a page that slept can ask for
// what it missed.
type Listener = (...values: never[]) => void
const listeners = new Map<string, Set<Listener>>()
function emit(name: string, ...values: unknown[]) {
  for (const listener of [...(listeners.get(name) ?? [])])
    listener(...(values as never[]))
}
export function on(name: string, listener: Listener) {
  const group = listeners.get(name) ?? new Set()
  listeners.set(name, group.add(listener))
  return () => void group.delete(listener)
}

let source: EventSource | undefined
let last = ""
let heard = 0
function connect() {
  source?.close()
  const stream = new EventSource(
    "/events" + (last ? "?last=" + encodeURIComponent(last) : "")
  )
  source = stream
  stream.onopen = () => emit("connection", true)
  stream.onmessage = ({ data, lastEventId }) => {
    heard = Date.now()
    last = lastEventId
    const [name, ...values] = JSON.parse(data)
    if (name === "hello") {
      // Too much happened to replay, or the server restarted.
      if (!values[0]) emit("chop:changed")
    } else if (name !== "chop:changed" || values[0] !== page)
      emit(name, ...values)
  }
  stream.onerror = () => {
    emit("connection", false)
    // The browser retries a dropped stream, but not a refused one.
    if (stream.readyState !== EventSource.CLOSED) return
    setTimeout(() => {
      if (source !== stream) return
      void fetch("/session").then(
        (response) => (response.status === 401 ? signedOut() : connect()),
        connect
      )
    }, 3000)
  }
}
export function listen() {
  connect()
  // A phone can wake with a stream that looks open but is dead.
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "visible" && Date.now() - heard > 15_000)
      connect()
  })
}
