import { randomUUID } from "node:crypto"

// Progress reaches every open page. A page that was asleep asks for what it
// missed, or learns that it has to load everything again.
export class Events {
  constructor(size = 500) {
    this.epoch = randomUUID().slice(0, 8)
    this.size = size
    this.next = 1
    this.past = []
    this.pages = new Set()
    this.beat = setInterval(() => this.write(":\n\n"), 20_000)
    this.beat.unref()
  }
  write(text) {
    for (const page of this.pages) page.write(text)
  }
  send = (...message) => {
    const id = this.next++
    const text = `id: ${this.epoch}.${id}\ndata: ${JSON.stringify(message)}\n\n`
    this.past.push({ id, text })
    if (this.past.length > this.size) this.past.shift()
    this.write(text)
  }
  open(request, response, last) {
    response.writeHead(200, {
      "Content-Type": "text/event-stream",
      "Cache-Control": "no-store",
      // Some proxies hold a response until it ends.
      "X-Accel-Buffering": "no",
    })
    const [epoch, id] = (last ?? "").split(".")
    const oldest = this.past[0]?.id ?? this.next
    const known = epoch === this.epoch && Number(id) + 1 >= oldest
    response.write(
      `id: ${this.epoch}.${this.next - 1}\ndata: ${JSON.stringify(["hello", !last || known])}\n\n`
    )
    if (known)
      for (const event of this.past)
        if (event.id > Number(id)) response.write(event.text)
    this.pages.add(response)
    response.on("close", () => this.pages.delete(response))
  }
  disconnect() {
    for (const page of this.pages) page.end()
  }
  close() {
    clearInterval(this.beat)
    this.disconnect()
  }
}
