import { createHash, randomUUID } from "node:crypto"
import { createReadStream, readFileSync } from "node:fs"
import fs from "node:fs/promises"
import http from "node:http"
import { createRequire } from "node:module"
import { basename, extname, join, normalize } from "node:path"
import { Readable } from "node:stream"
import { pipeline } from "node:stream/promises"
import { gzipSync } from "node:zlib"
import {
  accessVerifier,
  checkPassword,
  cookies,
  networkUser,
  Sessions,
  sign,
  throttle,
} from "./auth.mjs"
import { Calls, fromPage, readArguments, toPage } from "./calls.mjs"
import { Events } from "./events.mjs"
import { browse, HttpError, resolveInside, Uploads } from "./files.mjs"
import { loginPage } from "./login.mjs"
import { State } from "./state.mjs"

const { mediaType, streamMedia } = createRequire(import.meta.url)(
  "../../desktop/media.cjs"
)

// The page answers these itself, or uses a route made for the web.
const local = new Set(["menu", "append", "openTerminal", "openLink", "glass"])
// Another open page has to load the library again after these.
const changes = new Set([
  "save",
  "pool",
  "sample",
  "style",
  "variation",
  "processClip",
  "trashVideo",
  "trashMedia",
  "changeMedia",
  "changeProject",
  "changeStyle",
  "removeSuggestedStyle",
  "saveArtwork",
])
const inlineFile =
  /\.(mp4|m4v|mov|webm|mp3|wav|m4a|aac|ogg|png|jpe?g|webp|gif|avif|vtt|srt|txt)$/i
const hashed = /\/[a-f0-9]{64}\.[a-z0-9]{1,12}$/

async function readBody(request, limit = 32 * 1024 * 1024) {
  const parts = []
  let size = 0
  for await (const part of request) {
    size += part.length
    if (size > limit) throw new HttpError(413, "Too large")
    parts.push(part)
  }
  return Buffer.concat(parts)
}
async function readJson(request) {
  const text = (await readBody(request)).toString()
  try {
    return JSON.parse(text, fromPage)
  } catch {
    throw new HttpError(400, "Invalid request")
  }
}

function send(request, response, status, body, headers = {}) {
  let bytes = Buffer.from(body)
  if (
    bytes.length > 2048 &&
    /\bgzip\b/.test(request.headers["accept-encoding"] ?? "") &&
    /json|text|javascript|svg/.test(headers["Content-Type"] ?? "")
  ) {
    bytes = gzipSync(bytes, { level: 5 })
    headers = { ...headers, "Content-Encoding": "gzip" }
  }
  response.writeHead(status, {
    "Cache-Control": "no-store",
    ...headers,
    "Content-Length": bytes.length,
  })
  response.end(request.method === "HEAD" ? undefined : bytes)
}
const json = (request, response, value, status = 200) =>
  send(request, response, status, JSON.stringify(value, toPage), {
    "Content-Type": "application/json",
  })

// Serve a Web Response from the backend, and stop reading when the page
// closes the connection.
async function relay(result, response, headers) {
  response.writeHead(result.status, headers)
  if (!result.body) return response.end()
  // The page can leave while a light copy is being made.
  if (response.destroyed) return result.body.cancel()
  await pipeline(Readable.fromWeb(result.body), response).catch((error) => {
    if (
      !["ERR_STREAM_PREMATURE_CLOSE", "ECONNRESET", "EPIPE"].includes(
        error.code
      )
    )
      console.error("Couldn’t finish a media response:", error.message)
  })
}

export function createServer({ config, backend, dist, verifyAccess }) {
  const uploads = new Uploads(backend.app.getPath("temp"))
  const state = new State(join(config.data, "state.json"))
  const sessions = new Sessions(join(config.data, "sessions.json"))
  const events = new Events()
  const calls = new Calls()
  const accessEmail = verifyAccess ?? accessVerifier()
  const guesses = throttle()
  // Files a person asked to open, by a random name. A path never leaves the
  // server in an address.
  const tickets = new Map()
  const roots = [...new Set([...config.roots, config.videos, config.exports])]
  const files = new Map()
  // The page sets its theme before the first paint with a small inline script.
  const inlineScripts = [
    ...readFileSync(join(dist, "index.html"), "utf8").matchAll(
      /<script>([^]*?)<\/script>/g
    ),
  ]
    .map(
      ([, code]) =>
        `'sha256-${createHash("sha256").update(code).digest("base64")}'`
    )
    .join(" ")

  function ticket(path) {
    const id = randomUUID()
    tickets.set(id, path)
    if (tickets.size > 500) tickets.delete(tickets.keys().next().value)
    return {
      name: basename(path),
      url: `/m/file-${id}/${encodeURIComponent(basename(path))}`,
    }
  }
  async function shownFile(path) {
    const info = await fs.stat(path).catch(() => null)
    if (!info) return
    return info.isDirectory()
      ? { folder: path, name: basename(path) }
      : { ...ticket(path), size: info.size }
  }

  function appHeaders(site, response) {
    const media = site.media.origin
    const headers = {
      "Content-Security-Policy": [
        "default-src 'none'",
        `script-src 'self' ${inlineScripts}`,
        "style-src 'self' 'unsafe-inline'",
        `img-src 'self' data: blob: ${media}`,
        `media-src 'self' blob: ${media}`,
        "font-src 'self' data:",
        "connect-src 'self' " + media,
        `frame-src 'self' ${media}`,
        "manifest-src 'self'",
        "base-uri 'none'",
        "form-action 'self'",
        "frame-ancestors 'self'",
      ].join("; "),
      "X-Content-Type-Options": "nosniff",
      "Referrer-Policy": "same-origin",
      "Cross-Origin-Opener-Policy": "same-origin",
      "Cross-Origin-Resource-Policy": "same-origin",
      "X-Robots-Tag": "noindex",
    }
    for (const [name, value] of Object.entries(headers))
      response.setHeader(name, value)
  }
  const cookieName = (site) =>
    site.app.protocol === "https:" ? "__Host-chop" : "chop"
  function setCookie(site, response, value, age = 30 * 86400) {
    const secure = site.app.protocol === "https:" ? "; Secure" : ""
    response.setHeader(
      "Set-Cookie",
      `${cookieName(site)}=${value}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${age}${secure}`
    )
  }
  // Undefined when the network in front doesn't vouch for this visitor. A
  // session is null while the password is still needed.
  async function identify(request, response, site) {
    const user = await networkUser(request.headers, site, accessEmail)
    if (user === undefined) return
    const cookie = cookies(request.headers.cookie)[cookieName(site)]
    const session = sessions.find(cookie, site.app.origin)
    if (session && (user === null || session.user === user)) return { session }
    if (site.auth.includes("password")) return { session: null, user }
    const value = sessions.create(user, site.app.origin)
    setCookie(site, response, value)
    return { session: sessions.find(value, site.app.origin) }
  }

  async function login(request, response, site, user) {
    if (request.method !== "POST")
      return send(request, response, 200, loginPage(), {
        "Content-Type": "text/html; charset=utf-8",
      })
    const wait = guesses.wait()
    const answer = (status, message) =>
      send(request, response, status, loginPage(message), {
        "Content-Type": "text/html; charset=utf-8",
      })
    if (wait) return answer(429, `Too many tries. Wait ${wait} seconds.`)
    const form = new URLSearchParams((await readBody(request, 4096)).toString())
    // Count it before checking, so guesses sent together don't slip past.
    guesses.failed()
    if (!(await checkPassword(form.get("password") ?? "", config.password))) {
      console.warn(`Wrong password at ${site.app.origin}`)
      return answer(401, "That password isn’t right.")
    }
    guesses.passed()
    setCookie(site, response, sessions.create(user ?? "owner", site.app.origin))
    response.writeHead(303, { Location: "/", "Cache-Control": "no-store" })
    response.end()
  }

  async function run(name, message) {
    const args = readArguments(message)
    // Only a file from this server's own picker or upload can be attached.
    for (const source of Object.values(args[1] ?? {}))
      if (source && typeof source === "object" && "path" in source)
        throw new HttpError(400, "Invalid file")
    let choice
    if (name === "folders" || name === "choose") {
      if (!Array.isArray(message.choice) || message.choice.length > 100)
        throw new HttpError(400, "Choose a folder")
      choice = await Promise.all(
        message.choice.map((path) => resolveInside(roots, path))
      )
      args.length = 0
    }
    const { value, shown } = await backend.call(name, args, choice)
    if (changes.has(name) || (name === "timeline" && args[1] !== undefined))
      events.send("chop:changed", message.page)
    return { value, shown: shown && (await shownFile(shown)) }
  }
  async function rpc(request, response, name, url, session) {
    if (local.has(name) || !backend.handles(name))
      throw new HttpError(404, "Unknown action")
    const id = url.searchParams.get("id") ?? ""
    if (!/^[a-f0-9-]{36}$/.test(id)) throw new HttpError(400, "Invalid request")
    const key = session.media.id + id
    if (request.headers["x-chop-again"]) {
      // The work may have ended with a restart. Don't pretend it is running.
      if (!calls.has(key))
        throw new HttpError(410, "Chop restarted. Try again.")
      request.resume()
    } else {
      const message = await readJson(request)
      if (!calls.has(key)) calls.start(key, () => run(name, message))
    }
    const result = await calls.result(key)
    if (!result) return json(request, response, { waiting: true }, 202)
    if (result.error) {
      const { error } = result
      if (!(error instanceof HttpError))
        console.error(`${name}: ${error.stack ?? error}`)
      return json(request, response, { error: String(error.message ?? error) })
    }
    const { value, shown } = result.value
    if (value instanceof ArrayBuffer)
      return send(request, response, 200, Buffer.from(value), {
        "Content-Type": "application/octet-stream",
      })
    json(request, response, { value, shown })
  }

  async function asset(request, response, pathname) {
    const name = pathname === "/" ? "/index.html" : pathname
    const path = normalize(join(dist, name))
    if (!path.startsWith(dist + "/")) throw new HttpError(404, "Not found")
    if (!files.has(path)) {
      try {
        files.set(path, readFileSync(path))
      } catch (error) {
        if (!["ENOENT", "EISDIR"].includes(error.code)) throw error
        throw new HttpError(404, "Not found")
      }
    }
    const type = backend.contentType(path) ?? mediaType(path)
    if (mediaType(path)) {
      const result = await streamMedia(
        path,
        new Request("http://local/", {
          method: request.method,
          headers: request.headers.range
            ? { range: request.headers.range }
            : {},
        })
      )
      return relay(result, response, Object.fromEntries(result.headers))
    }
    send(request, response, 200, files.get(path), {
      "Content-Type": /^text|javascript|json/.test(type ?? "")
        ? type + "; charset=utf-8"
        : (type ?? "application/octet-stream"),
      "Cache-Control": name.startsWith("/assets/")
        ? "public, max-age=31536000, immutable"
        : "no-cache",
    })
  }

  async function handleApp(request, response) {
    const site = config.sites.find((s) => s.app.host === request.headers.host)
    if (!site) throw new HttpError(421, "Unknown address")
    appHeaders(site, response)
    const url = new URL(request.url, site.app)
    const { pathname } = url
    const writing = !["GET", "HEAD"].includes(request.method)
    // Another website can send a request with this browser's cookie.
    if (writing && request.headers.origin !== site.app.origin)
      throw new HttpError(403, "This request came from another site")
    const who = await identify(request, response, site)
    if (!who) throw new HttpError(403, "This account can’t open Chop here")
    const { session } = who
    if (!session) {
      if (["/icon.png", "/site.webmanifest"].includes(pathname))
        return asset(request, response, pathname)
      if (pathname === "/" || pathname === "/login")
        return login(request, response, site, who.user)
      throw new HttpError(401, "Sign in again")
    }
    if (request.method === "POST" && pathname === "/login") {
      response.writeHead(303, { Location: "/" })
      return response.end()
    }
    const [, area, name] = pathname.split("/")
    if (area === "rpc" && request.method === "POST")
      return rpc(request, response, name, url, session)
    if (area === "events" && request.method === "GET")
      return events.open(
        request,
        response,
        request.headers["last-event-id"] ?? url.searchParams.get("last")
      )
    if (area === "upload") {
      if (request.method === "GET")
        return json(request, response, { size: await uploads.size(name) })
      if (request.method === "PUT")
        return json(request, response, {
          size: await uploads.append(
            name,
            Number(url.searchParams.get("offset")),
            request
          ),
        })
    }
    if (area === "state") {
      if (request.method === "POST") await state.change(await readJson(request))
      return json(request, response, state.read())
    }
    if (area === "browse" && request.method === "GET")
      return json(
        request,
        response,
        await browse(roots, url.searchParams.get("path"))
      )
    if (area === "open" && request.method === "POST") {
      const { path } = await readJson(request)
      return json(
        request,
        response,
        await shownFile(await resolveInside(roots, path))
      )
    }
    if (area === "session" && request.method === "GET")
      return json(request, response, {
        user: session.user,
        password: site.auth.includes("password"),
        version: backend.app.getVersion(),
        source: config.source,
      })
    if (area === "logout" && request.method === "POST") {
      await (url.searchParams.has("all")
        ? sessions.clear()
        : sessions.remove(session))
      // Pages that are still signed in connect again by themselves.
      events.disconnect()
      setCookie(site, response, "", 0)
      return json(request, response, {})
    }
    if (writing) throw new HttpError(405, "Not allowed")
    if (area === "m" && name) {
      const pass = `${session.media.id}.${sign(session.media.secret, name)}`
      response.writeHead(307, {
        Location: `${site.media.origin}/${pass}${pathname.slice(2)}${url.search}`,
        "Cache-Control": "private, max-age=3600",
        Vary: "Cookie",
      })
      return response.end()
    }
    return asset(request, response, pathname)
  }

  async function openTicket(id, request, response, download) {
    const path = tickets.get(id)
    const info = path && (await fs.stat(path).catch(() => null))
    if (!info?.isFile()) throw new HttpError(404, "That file is gone")
    const name = basename(path)
    const inline = !download && inlineFile.test(name)
    const headers = {
      "Content-Disposition": `${inline ? "inline" : "attachment"}; filename*=UTF-8''${encodeURIComponent(name).replace(/['()*]/g, (c) => "%" + c.charCodeAt(0).toString(16))}`,
    }
    if (mediaType(path)) {
      const result = await streamMedia(path, request)
      return relay(result, response, {
        ...Object.fromEntries(result.headers),
        ...headers,
      })
    }
    const text = /^\.(txt|srt|vtt)$/i.test(extname(name))
    response.writeHead(200, {
      ...headers,
      "Content-Type": text
        ? "text/plain; charset=utf-8"
        : inline
          ? backend.contentType(path)
          : "application/octet-stream",
      "Content-Length": info.size,
      "Cache-Control": "no-store",
    })
    if (request.method === "HEAD") return response.end()
    await pipeline(createReadStream(path), response).catch(() => {})
  }
  // This address has no login of its own and holds no cookies. The first part
  // of each path is the permission for one video.
  async function handleMedia(request, response) {
    const site = config.sites.find((s) => s.media.host === request.headers.host)
    if (!site) throw new HttpError(421, "Unknown address")
    response.setHeader("X-Content-Type-Options", "nosniff")
    response.setHeader("Referrer-Policy", "no-referrer")
    response.setHeader("Cross-Origin-Resource-Policy", "cross-origin")
    response.setHeader("Access-Control-Allow-Origin", "*")
    response.setHeader("X-Robots-Tag", "noindex")
    if (request.method === "OPTIONS") {
      response.writeHead(204, {
        "Access-Control-Allow-Methods": "GET, HEAD",
        "Access-Control-Allow-Headers": "Range",
        "Access-Control-Max-Age": "86400",
      })
      return response.end()
    }
    if (!["GET", "HEAD"].includes(request.method))
      throw new HttpError(405, "Not allowed")
    const url = new URL(request.url, site.media)
    const [, pass, host] = url.pathname.split("/")
    if (!pass || !host || !sessions.allows(pass, host))
      throw new HttpError(403, "This link has expired")
    const path = url.pathname.slice(pass.length + 1)
    const forward = new Request("http://local/", {
      method: request.method,
      headers: request.headers.range ? { range: request.headers.range } : {},
    })
    if (host.startsWith("file-"))
      return openTicket(
        host.slice(5),
        forward,
        response,
        url.searchParams.has("download")
      )
    const result = await backend.media("chop:/" + path, {
      method: request.method,
      headers: forward.headers,
    })
    const headers = Object.fromEntries(result.headers)
    const own = `${site.media.origin}/${pass}/${host}/`
    const policy = headers["content-security-policy"]
    if (policy)
      // Without this a cut could reach every other video on this address.
      headers["content-security-policy"] =
        policy.replaceAll(/'self'|chop:/g, own) +
        (path.endsWith("/player.html")
          ? `; frame-ancestors ${site.app.origin}`
          : "; sandbox allow-scripts")
    const temporary = headers["x-chop-temporary"]
    if (result.ok && hashed.test(path) && !temporary)
      headers["cache-control"] = "private, max-age=31536000, immutable"
    return relay(result, response, headers)
  }

  function listen(handle) {
    return http.createServer((request, response) => {
      handle(request, response).catch((error) => {
        const status = error.status ?? 500
        if (status === 500) console.error(error)
        if (response.headersSent) return response.destroy()
        // Drop the rest of a refused upload instead of reading it.
        if (!request.complete) response.setHeader("Connection", "close")
        json(
          request,
          response,
          { error: status === 500 ? "Something went wrong" : error.message },
          status
        )
      })
    })
  }
  return {
    app: listen(handleApp),
    media: listen(handleMedia),
    events,
    sessions,
    uploads,
  }
}
