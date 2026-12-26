// A phone loses its connection all the time, and a proxy gives up on a request
// after a minute or two. Each call has an ID, so asking again joins the work
// already running instead of starting it twice.
const patience = 25_000
const memory = 5 * 60_000

export class Calls {
  constructor(wait = patience) {
    this.wait = wait
    this.items = new Map()
  }
  has(id) {
    return this.items.has(id)
  }
  start(id, work) {
    const result = work().then(
      (value) => ({ value }),
      (error) => ({ error })
    )
    this.items.set(id, result)
    void result.then(() =>
      setTimeout(() => this.items.delete(id), memory).unref()
    )
  }
  // Undefined means it is still running.
  async result(id) {
    let timer
    const late = new Promise((resolve) => {
      timer = setTimeout(resolve, this.wait)
    })
    try {
      return await Promise.race([this.items.get(id), late])
    } finally {
      clearTimeout(timer)
    }
  }
}

// JSON turns a missing argument into null, which the backend treats as a
// value. Positions that were undefined stay out of the message instead.
export function readArguments({ args, count }) {
  if (!Number.isInteger(count) || count < 0 || count > 12)
    throw Error("Invalid arguments")
  return Array.from({ length: count }, (_, i) => args?.[i])
}

// The backend names media chop://video/file. A page opens the same file
// through this server.
const swap = (from, to) => (key, value) =>
  key === "src" && typeof value === "string" && value.startsWith(from)
    ? to + value.slice(from.length)
    : value
export const toPage = swap("chop://", "/m/")
export const fromPage = swap("/m/", "chop://")
