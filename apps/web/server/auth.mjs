// Anyone signed in can run commands on this computer, so each request has to
// prove itself again: the cookie alone is never enough behind Tailscale or
// Cloudflare Access.
import {
  createHash,
  createHmac,
  createPublicKey,
  randomBytes,
  scrypt,
  timingSafeEqual,
  verify,
} from "node:crypto"
import { mkdirSync, readFileSync } from "node:fs"
import { rename, writeFile } from "node:fs/promises"
import { dirname } from "node:path"
import { promisify } from "node:util"

const day = 86_400_000
const lifetime = 30 * day
const digest = (text) => createHash("sha256").update(text).digest("hex")
const token = () => randomBytes(32).toString("base64url")
function same(a, b) {
  const [x, y] = [Buffer.from(a), Buffer.from(b)]
  return x.length === y.length && timingSafeEqual(x, y)
}

const derive = promisify(scrypt)
const cost = { N: 32768, r: 8, p: 1, maxmem: 64 * 1024 * 1024 }
export async function hashPassword(password) {
  const salt = randomBytes(16)
  const key = await derive(password.normalize(), salt, 32, cost)
  return `scrypt$${salt.toString("base64url")}$${key.toString("base64url")}`
}
export async function checkPassword(password, stored) {
  const [kind, salt, key] = stored.split("$")
  if (kind !== "scrypt" || !key) throw Error("Unknown password format")
  const actual = await derive(
    password.normalize(),
    Buffer.from(salt, "base64url"),
    32,
    cost
  )
  return same(actual, Buffer.from(key, "base64url"))
}

// Cloudflare signs who passed its login page. Its keys rotate, so look again
// for one we haven't seen, but not more than once a minute.
export function accessVerifier(fetchKeys = fetchAccessKeys) {
  const teams = new Map()
  async function keyFor(team, kid) {
    const known = teams.get(team) ?? { keys: new Map(), fetched: 0 }
    teams.set(team, known)
    if (!known.keys.has(kid) && Date.now() - known.fetched > 60_000) {
      known.fetched = Date.now()
      for (const jwk of await fetchKeys(team))
        known.keys.set(jwk.kid, createPublicKey({ key: jwk, format: "jwk" }))
    }
    return known.keys.get(kid)
  }
  return async function email(jwt, { team, aud }) {
    try {
      const [head, body, signature] = jwt.split(".")
      const decode = (part) => JSON.parse(Buffer.from(part, "base64url"))
      const { alg, kid } = decode(head)
      if (alg !== "RS256") return
      const key = await keyFor(team, kid)
      if (
        !key ||
        !verify(
          "RSA-SHA256",
          Buffer.from(`${head}.${body}`),
          key,
          Buffer.from(signature, "base64url")
        )
      )
        return
      const claims = decode(body)
      const now = Date.now() / 1000
      if (
        claims.iss !== `https://${team}` ||
        ![claims.aud].flat().includes(aud) ||
        !(claims.exp > now) ||
        (claims.nbf ?? 0) > now + 60
      )
        return
      return claims.email?.toLowerCase()
    } catch (error) {
      console.error("Couldn’t check a Cloudflare Access login:", error.message)
    }
  }
}
async function fetchAccessKeys(team) {
  const response = await fetch(`https://${team}/cdn-cgi/access/certs`, {
    signal: AbortSignal.timeout(8000),
  })
  if (!response.ok) throw Error(`${team} answered ${response.status}`)
  return (await response.json()).keys
}

// Slow down guesses for everyone at once. One person signs in here.
export function throttle(now = Date.now) {
  let failures = 0
  let until = 0
  return {
    wait: () => Math.max(0, Math.ceil((until - now()) / 1000)),
    failed() {
      failures++
      if (failures >= 5)
        until = now() + Math.min(15 * 60_000, 1000 * 2 ** (failures - 3))
    },
    passed() {
      failures = 0
      until = 0
    },
  }
}

export class Sessions {
  constructor(file) {
    this.file = file
    this.items = new Map()
    this.media = new Map()
    this.writing = Promise.resolve()
    mkdirSync(dirname(file), { recursive: true, mode: 0o700 })
    try {
      for (const [key, session] of JSON.parse(readFileSync(file, "utf8")))
        this.add(key, session)
    } catch (error) {
      if (error.code !== "ENOENT")
        console.error("Starting with no sessions:", error.message)
    }
  }
  add(key, session) {
    if (Date.now() - session.seen > lifetime) return
    this.items.set(key, session)
    this.media.set(session.media.id, session)
  }
  save() {
    const text = JSON.stringify([...this.items])
    this.writing = this.writing
      .then(async () => {
        await writeFile(this.file + ".tmp", text, { mode: 0o600 })
        await rename(this.file + ".tmp", this.file)
      })
      .catch((error) => console.error("Couldn’t save sessions:", error.message))
    return this.writing
  }
  create(user, origin) {
    const cookie = token()
    this.add(digest(cookie), {
      user,
      origin,
      seen: Date.now(),
      media: { id: randomBytes(9).toString("base64url"), secret: token() },
    })
    void this.save()
    return cookie
  }
  find(cookie, origin) {
    const session = cookie && this.items.get(digest(cookie))
    if (!session || session.origin !== origin) return
    const idle = Date.now() - session.seen
    if (idle > lifetime) return void this.remove(session)
    if (idle > day) {
      session.seen = Date.now()
      void this.save()
    }
    return session
  }
  remove(...sessions) {
    for (const [key, session] of this.items)
      if (sessions.includes(session)) this.items.delete(key)
    for (const session of sessions) this.media.delete(session.media.id)
    return this.save()
  }
  clear() {
    return this.remove(...this.items.values())
  }
  // A cut runs without cookies, so its address carries the permission. Each
  // one opens a single video and stops working when the session ends.
  allows(pass, host) {
    const [id, signature] = pass.split(".")
    const session = this.media.get(id)
    if (!session || !signature || Date.now() - session.seen > lifetime)
      return false
    return same(signature, sign(session.media.secret, host))
  }
}
export function sign(secret, host) {
  return createHmac("sha256", secret).update(host).digest("hex").slice(0, 32)
}

export function cookies(header = "") {
  return Object.fromEntries(
    header.split(";").flatMap((part) => {
      const at = part.indexOf("=")
      return at < 0 ? [] : [[part.slice(0, at).trim(), part.slice(at + 1)]]
    })
  )
}

// Who the network in front of us says this is. Undefined when it says nobody,
// null when this address doesn't ask the network.
export async function networkUser(headers, site, accessEmail) {
  let user = null
  if (site.auth.includes("tailscale")) {
    // Only Tailscale's own proxy sets this header, and it replaces any copy a
    // visitor sends. Requests that came through Cloudflare never have it.
    if (headers["cf-ray"] || headers["cf-connecting-ip"]) return
    user = headers["tailscale-user-login"]?.toLowerCase()
    if (!site.users.includes(user)) return
  }
  if (site.auth.includes("access")) {
    const jwt = headers["cf-access-jwt-assertion"]
    user = jwt && (await accessEmail(jwt, site.access))
    if (!site.users.includes(user)) return
  }
  return user
}
