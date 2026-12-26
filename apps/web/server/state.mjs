import { readFileSync } from "node:fs"
import { rename, writeFile } from "node:fs/promises"

// Choices that belong to the library rather than to one screen, such as what
// is archived and which agent to use. Drafts stay on the device they were
// typed on, and so does its layout.
const limit = 1024 * 1024
export class State {
  constructor(file) {
    this.file = file
    this.writing = Promise.resolve()
    try {
      this.values = new Map(
        Object.entries(JSON.parse(readFileSync(file, "utf8")))
      )
    } catch (error) {
      if (error.code !== "ENOENT") throw error
      this.values = new Map()
    }
  }
  read() {
    return Object.fromEntries(this.values)
  }
  change(changes) {
    const next = new Map(this.values)
    for (const [key, value] of Object.entries(changes)) {
      if (value === null) next.delete(key)
      else if (typeof value === "string") next.set(key, value)
      else throw Error("Invalid setting")
    }
    const text = JSON.stringify(Object.fromEntries(next))
    if (text.length > limit) throw Error("Too many settings")
    this.values = next
    this.writing = this.writing
      .then(async () => {
        await writeFile(this.file + ".tmp", text, { mode: 0o600 })
        await rename(this.file + ".tmp", this.file)
      })
      .catch((error) => console.error("Couldn’t save settings:", error.message))
    return this.writing
  }
}
