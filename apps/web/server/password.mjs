import { randomBytes } from "node:crypto"
import { createInterface } from "node:readline/promises"
import { hashPassword } from "./auth.mjs"

const terminal = createInterface({
  input: process.stdin,
  output: process.stderr,
})
const typed = await terminal.question(
  "Password (leave empty to make a random one): "
)
terminal.close()
const password = typed || randomBytes(18).toString("base64url")
if (password.length < 12) throw Error("Use at least 12 characters")
if (!typed) console.error("Your password: " + password)
console.error('Put this in the config file as "password":')
console.log(await hashPassword(password))
