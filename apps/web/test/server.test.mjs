import assert from "node:assert/strict"
import { generateKeyPairSync, randomUUID, sign as signature } from "node:crypto"
import { mkdtempSync, mkdirSync, symlinkSync, writeFileSync } from "node:fs"
import fs from "node:fs/promises"
import http from "node:http"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { after, test } from "node:test"
import {
  accessVerifier,
  checkPassword,
  hashPassword,
  Sessions,
  sign,
  throttle,
} from "../server/auth.mjs"
import { fromPage, readArguments, toPage } from "../server/calls.mjs"
import { parseConfig } from "../server/config.mjs"
import { browse, resolveInside } from "../server/files.mjs"
import { createServer } from "../server/server.mjs"

const folder = mkdtempSync(join(tmpdir(), "chop-web-test-"))
after(() => fs.rm(folder, { recursive: true }))
const place = (name) => {
  const path = join(folder, name)
  mkdirSync(path, { recursive: true })
  return path
}

const dist = place("dist")
writeFileSync(join(dist, "index.html"), "<script>1</script>workspace")
const home = place("home")
writeFileSync(join(home, "clip.mp4"), "0123456789")
mkdirSync(join(home, ".ssh"))
writeFileSync(join(home, ".ssh/id"), "private")
symlinkSync("/etc", join(home, "escape"))
symlinkSync(join(home, ".ssh"), join(home, "keys"))

const video = randomUUID()
const cut = "default-src 'none'; script-src 'self' chop: 'unsafe-inline'"
function backend(calls = {}) {
  return {
    app: { getPath: () => place("incoming"), getVersion: () => "1" },
    contentType: () => "text/html",
    handles: (name) => name in calls,
    call: async (name, args, choice) => ({
      ...(await calls[name](...args, choice)),
    }),
    media: async (url, options) =>
      new Response(url + " " + new Headers(options.headers).get("range"), {
        headers: { "Content-Security-Policy": cut },
      }),
  }
}
const password = await hashPassword("correct horse battery")
const team = "team.cloudflareaccess.com"
const config = (sites) =>
  parseConfig({
    data: place("data-" + randomUUID()),
    videos: place("videos"),
    roots: [home],
    password,
    sites,
  })
async function start(sites, calls, verifyAccess) {
  const server = createServer({
    config: config(sites),
    backend: backend(calls),
    dist,
    verifyAccess,
  })
  await Promise.all(
    [server.app, server.media].map(
      (s) => new Promise((done) => s.listen(0, "127.0.0.1", done))
    )
  )
  after(() => {
    server.events.close()
    server.app.close()
    server.media.close()
  })
  // fetch() refuses to set Host and Cookie.
  const ask =
    (listener, host) =>
    (path, { method = "GET", headers = {}, body } = {}) =>
      new Promise((resolve, reject) => {
        const request = http.request(
          {
            port: listener.address().port,
            host: "127.0.0.1",
            path,
            method,
            headers: { host, ...headers },
          },
          async (response) => {
            const parts = []
            for await (const part of response) parts.push(part)
            const text = Buffer.concat(parts).toString()
            resolve({
              status: response.statusCode,
              headers: response.headers,
              text,
              json: () => JSON.parse(text),
            })
          }
        )
        request.on("error", reject)
        request.end(body)
      })
  return {
    ...server,
    port: server.app.address().port,
    app: ask(server.app, new URL(sites[0].app).host),
    media: ask(server.media, new URL(sites[0].media).host),
  }
}
const origin = "https://chop.example.com"
const local = {
  app: origin,
  media: "https://media.example.com",
  auth: ["password"],
}
async function signIn(server) {
  const response = await server.app("/login", {
    method: "POST",
    headers: { origin },
    body: "password=correct+horse+battery",
  })
  assert.equal(response.status, 303)
  return response.headers["set-cookie"][0].split(";")[0]
}

test("Passwords", async () => {
  assert.equal(await checkPassword("correct horse battery", password), true)
  assert.equal(await checkPassword("correct horse", password), false)
  let now = 0
  const guesses = throttle(() => now)
  for (let i = 0; i < 4; i++) guesses.failed()
  assert.equal(guesses.wait(), 0)
  guesses.failed()
  assert.equal(guesses.wait(), 4)
  now = 4000
  assert.equal(guesses.wait(), 0)
})

test("Settings that would expose the computer are refused", () => {
  const check = (site, more) => () =>
    parseConfig({ password, ...more, sites: [{ ...local, ...site }] })
  assert.throws(check({ media: local.app }), /different addresses/)
  assert.throws(check({ app: "http://chop.example.com" }), /https/)
  assert.throws(check({ auth: [] }), /auth needs/)
  assert.throws(check({ auth: ["tailscale"] }), /users needs/)
  assert.throws(check({ auth: ["access"], users: ["a@b.c"] }), /access needs/)
  assert.throws(check({}, { password: undefined }), /Set a password/)
})

const limit = { timeout: 15_000 }
test("Nothing answers before sign in or from another site", limit, async () => {
  const calls = { open: async () => ({ value: "library" }) }
  const server = await start([local], calls)
  const url = "/rpc/open?id=" + randomUUID()
  const body = JSON.stringify({ args: {}, count: 0 })
  const post = (headers) => server.app(url, { method: "POST", headers, body })

  assert.match((await server.app("/")).text, /name="password"/)
  assert.equal((await post({ origin })).status, 401)
  for (const path of ["/events", "/state", "/browse", "/m/pool/a", "/session"])
    assert.equal((await server.app(path)).status, 401, path)
  const cookie = await signIn(server)
  assert.equal((await post({ cookie })).status, 403)
  assert.equal(
    (await post({ cookie, origin: "https://evil.example.com" })).status,
    403
  )
  assert.equal((await post({ cookie, origin })).json().value, "library")
  assert.equal(
    (await server.app("/", { headers: { host: "other", cookie } })).status,
    421
  )
  const updates = server.app("/events", { headers: { cookie } })
  await server.app("/session", { headers: { cookie } })
  await server.app("/logout", { method: "POST", headers: { cookie, origin } })
  assert.equal((await post({ cookie, origin })).status, 401)
  // A lost phone stops hearing about the library at once.
  assert.match((await updates).text, /hello/)
})

test("Tailscale has to vouch for every request", async () => {
  const site = { ...local, auth: ["tailscale"], users: ["Me@example.com"] }
  const server = await start([site])
  const me = { "tailscale-user-login": "me@example.com" }
  const first = await server.app("/", { headers: me })
  assert.equal(first.status, 200)
  const cookie = first.headers["set-cookie"][0].split(";")[0]
  assert.equal((await server.app("/", { headers: { cookie } })).status, 403)
  assert.equal(
    (
      await server.app("/", {
        headers: { "tailscale-user-login": "you@example.com", cookie },
      })
    ).status,
    403
  )
  // A tunnel passes on any header a visitor makes up.
  assert.equal(
    (await server.app("/", { headers: { ...me, "cf-ray": "1" } })).status,
    403
  )
})

test("Cloudflare Access logins", async () => {
  const { privateKey, publicKey } = generateKeyPairSync("rsa", {
    modulusLength: 2048,
  })
  const jwk = { ...publicKey.export({ format: "jwk" }), kid: "one" }
  const verify = accessVerifier(async () => [jwk])
  const now = Math.floor(Date.now() / 1000)
  const token = (claims, head = {}) => {
    const text = [
      { alg: "RS256", kid: "one", ...head },
      {
        iss: "https://" + team,
        aud: ["app"],
        exp: now + 60,
        email: "Me@example.com",
        ...claims,
      },
    ]
      .map((part) => Buffer.from(JSON.stringify(part)).toString("base64url"))
      .join(".")
    const signed = signature("RSA-SHA256", Buffer.from(text), privateKey)
    return text + "." + signed.toString("base64url")
  }
  const access = { team, aud: "app" }
  assert.equal(await verify(token(), access), "me@example.com")
  assert.equal(await verify(token({ aud: ["other"] }), access), undefined)
  assert.equal(await verify(token({ exp: now - 1 }), access), undefined)
  assert.equal(
    await verify(token({ iss: "https://evil.example.com" }), access),
    undefined
  )
  assert.equal(await verify(token({}, { alg: "none" }), access), undefined)
  assert.equal(
    await verify(token().slice(0, -8) + "AAAAAAAA", access),
    undefined
  )
})

test("A video link opens one video and ends with the session", async () => {
  const server = await start([local])
  const cookie = await signIn(server)
  const { headers } = await server.app(`/m/${video}/index.html`, {
    headers: { cookie },
  })
  const { pathname } = new URL(headers.location)
  const opened = await server.media(pathname, {
    headers: { range: "bytes=0-3" },
  })
  assert.equal(opened.text, `chop://${video}/index.html bytes=0-3`)
  const policy = opened.headers["content-security-policy"]
  assert.match(policy, /sandbox allow-scripts/)
  assert.doesNotMatch(policy, /'self'|chop:/)
  assert.ok(
    policy.includes(
      `https://media.example.com${pathname.replace("index.html", "")}`
    )
  )

  const other = pathname.replace(video, randomUUID())
  assert.equal((await server.media(other)).status, 403)
  assert.equal((await server.media(`/x.y/${video}/index.html`)).status, 403)
  // The page's address never serves what an agent wrote.
  assert.equal(
    (await server.app(pathname, { headers: { cookie } })).status,
    404
  )
  await server.sessions.clear()
  assert.equal((await server.media(pathname)).status, 403)
})

test("Sessions survive a restart and forget their cookie", async () => {
  const file = join(place("sessions"), "sessions.json")
  const sessions = new Sessions(file)
  const cookie = sessions.create("me", origin)
  await sessions.writing
  assert.ok(!(await fs.readFile(file, "utf8")).includes(cookie))
  const again = new Sessions(file).find(cookie, origin)
  assert.equal(again.user, "me")
  assert.equal(
    new Sessions(file).find(cookie, "https://other.example"),
    undefined
  )
  const pass = again.media.id + "." + sign(again.media.secret, "pool")
  assert.equal(sessions.allows(pass, "pool"), true)
  assert.equal(sessions.allows(pass, "styles"), false)
})

test("Repeating a call joins the work already running", async () => {
  let runs = 0
  const server = await start([local], {
    slow: async (...args) => {
      runs++
      await new Promise((done) => setTimeout(done, 50))
      return { value: args.length + ":" + (args[1] === undefined) }
    },
  })
  const cookie = await signIn(server)
  const url = "/rpc/slow?id=" + randomUUID()
  const headers = { cookie, origin }
  const body = JSON.stringify({ args: { 0: 1, 2: 3 }, count: 3 })
  const answers = await Promise.all([
    server.app(url, { method: "POST", headers, body }),
    server.app(url, { method: "POST", headers, body }),
  ])
  const joined = await server.app(url, {
    method: "POST",
    headers: { ...headers, "x-chop-again": "1" },
  })
  for (const answer of [...answers, joined])
    assert.equal(answer.json().value, "4:true")
  assert.equal(runs, 1)
  const lost = await server.app("/rpc/slow?id=" + randomUUID(), {
    method: "POST",
    headers: { ...headers, "x-chop-again": "1" },
  })
  assert.equal(lost.status, 410)
})

test("Arguments and media addresses cross over unchanged", () => {
  assert.deepEqual(readArguments({ args: { 1: null }, count: 3 }), [
    undefined,
    null,
    undefined,
  ])
  const asset = { src: "chop://pool/a/b.mp4", text: "chop://pool" }
  const page = JSON.stringify(asset, toPage)
  assert.equal(JSON.parse(page).src, "/m/pool/a/b.mp4")
  assert.deepEqual(JSON.parse(page, fromPage), asset)
})

test("Uploads continue where they stopped", async () => {
  const server = await start([local])
  const cookie = await signIn(server)
  const token = randomUUID()
  const path = join(folder, "incoming", "chop-" + token)
  const put = (offset, body) =>
    server.app(`/upload/${token}?offset=${offset}`, {
      method: "PUT",
      headers: { cookie, origin, "content-length": body.length },
      body,
    })
  assert.equal((await put(0, "abc")).status, 404)
  writeFileSync(path, "")
  assert.equal((await put(0, "abc")).json().size, 3)
  assert.equal((await put(0, "abc")).status, 409)
  const { size } = (
    await server.app("/upload/" + token, { headers: { cookie } })
  ).json()
  assert.equal((await put(size, "def")).json().size, 6)
  assert.equal(await fs.readFile(path, "utf8"), "abcdef")
  assert.equal(
    (await server.app("/upload/..%2Fid", { headers: { cookie } })).status,
    404
  )
})

test("A page can't name a file on the computer", async () => {
  const server = await start([local], {
    save: async () => ({ value: true }),
    folders: async (choice) => ({ value: choice }),
  })
  const cookie = await signIn(server)
  const call = (name, message) =>
    server.app(`/rpc/${name}?id=${randomUUID()}`, {
      method: "POST",
      headers: { cookie, origin },
      body: JSON.stringify(message),
    })
  const forged = await call("save", {
    args: { 0: {}, 1: { a: { path: "/etc/passwd" } } },
    count: 2,
  })
  assert.equal(forged.json().error, "Invalid file")
  const outside = await call("folders", {
    args: {},
    count: 0,
    choice: ["/etc"],
  })
  assert.match(outside.json().error, /isn’t shared/)
  const inside = await call("folders", { args: {}, count: 0, choice: [home] })
  assert.deepEqual(inside.json().value, [await fs.realpath(home)])
})

test("The file browser stays in its folders and out of hidden ones", async () => {
  const names = (await browse([home], home)).items.map((item) => item.name)
  assert.deepEqual(names, ["clip.mp4"])
  for (const path of ["/etc", join(home, "escape"), join(home, "keys")])
    await assert.rejects(resolveInside([home], path), /isn’t shared/)
  await assert.rejects(resolveInside([home], join(home, ".ssh/id")))
})

test("Opened files use a random link and only play safe types", async () => {
  writeFileSync(join(home, "page.html"), "<script>1</script>")
  const server = await start([local])
  const cookie = await signIn(server)
  const open = async (name, query = "") => {
    const { url } = (
      await server.app("/open", {
        method: "POST",
        headers: { cookie, origin },
        body: JSON.stringify({ path: join(home, name) }),
      })
    ).json()
    const { headers } = await server.app(url + query, { headers: { cookie } })
    const { pathname, search } = new URL(headers.location)
    return server.media(pathname + search, { headers: { range: "bytes=2-4" } })
  }
  const clip = await open("clip.mp4")
  assert.equal(clip.status, 206)
  assert.equal(clip.text, "234")
  assert.match(clip.headers["content-disposition"], /^inline/)
  const saved = await open("clip.mp4", "?download")
  assert.match(saved.headers["content-disposition"], /^attachment/)
  const page = await open("page.html")
  assert.match(page.headers["content-disposition"], /^attachment/)
  assert.equal(page.headers["content-type"], "application/octet-stream")
})

test("Events replay what a sleeping page missed", async () => {
  const server = await start([local])
  const cookie = await signIn(server)
  const listen = (last) =>
    new Promise((resolve) => {
      const request = http.get(
        {
          port: server.port,
          host: "127.0.0.1",
          path: "/events" + (last ? "?last=" + last : ""),
          headers: { host: "chop.example.com", cookie },
        },
        (response) => {
          let text = ""
          response.on("data", (part) => (text += part))
          setTimeout(() => {
            request.destroy()
            resolve(text)
          }, 80)
        }
      )
      request.on("error", () => {})
    })
  const first = await listen()
  const last = /id: (\S+)/.exec(first)[1]
  server.events.send("chop:progress", video, { activity: "Editing" })
  const missed = await listen(last)
  assert.match(missed, /\["hello",true\]/)
  assert.match(missed, /Editing/)
  assert.match(await listen("another.1"), /\["hello",false\]/)
})
