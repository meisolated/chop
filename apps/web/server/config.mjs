import { readFileSync } from "node:fs"
import { homedir } from "node:os"
import { join, resolve } from "node:path"

export const home = homedir()
export const configFile =
  process.env.CHOP_WEB_CONFIG ?? join(home, ".config/chop-web/config.json")

const methods = ["tailscale", "access", "password"]
const expand = (path) => resolve(path.replace(/^~(?=\/|$)/, home))

function address(value, name) {
  const url = typeof value === "string" ? URL.parse(value) : null
  if (!url || !/^https?:$/.test(url.protocol) || url.pathname !== "/")
    throw Error(`${name} must be an address such as https://chop.example.com`)
  if (
    url.protocol === "http:" &&
    !["127.0.0.1", "localhost"].includes(url.hostname)
  )
    throw Error(`${name} must use https outside this computer`)
  return url
}

function site(input) {
  const app = address(input.app, "app")
  const media = address(input.media, "media")
  // A cut is a page an agent wrote. It must never share the app's address.
  if (app.origin === media.origin)
    throw Error("app and media need different addresses")
  const auth = input.auth ?? []
  if (!auth.length || auth.some((method) => !methods.includes(method)))
    throw Error(`auth needs one or more of ${methods.join(", ")}`)
  const users = (input.users ?? []).map((user) => user.toLowerCase())
  if (auth.some((method) => method !== "password") && !users.length)
    throw Error("users needs the logins that may open this address")
  if (auth.includes("access") && !(input.access?.team && input.access?.aud))
    throw Error("access needs a team domain and an aud tag")
  return { app, media, auth, users, access: input.access }
}

export function parseConfig(input) {
  if (!input.sites?.length) throw Error("sites needs at least one address")
  if (
    input.sites.some((item) => item.auth?.includes("password")) &&
    !input.password
  )
    throw Error("Set a password first with: bun run password")
  const videos = expand(input.videos ?? "~/Videos")
  return {
    port: input.port ?? 4760,
    mediaPort: input.mediaPort ?? 4761,
    data: expand(input.data ?? "~/.local/share/chop-web"),
    videos,
    exports: expand(input.exports ?? join(videos, "Chop Exports")),
    // The only folders the page can look through.
    roots: (input.roots ?? ["~"]).map(expand),
    password: input.password,
    gpu: input.gpu === true,
    // People who use a changed copy over a network can ask for its code.
    source: input.source ?? "https://github.com/ReedG20/chop",
    sites: input.sites.map(site),
  }
}

export function readConfig(file = configFile) {
  let text
  try {
    text = readFileSync(file, "utf8")
  } catch (error) {
    if (error.code !== "ENOENT") throw error
    throw Error(`No settings yet. Copy config.example.json to ${file}`, {
      cause: error,
    })
  }
  try {
    return parseConfig(JSON.parse(text))
  } catch (error) {
    throw Error(`${file}: ${error.message}`, { cause: error })
  }
}
