// The desktop backend asks Electron for folders, dialogs and windows. Here the
// same calls answer a browser: a dialog returns what the person already picked
// on the page, and "show this file" becomes something the page can download.
const { EventEmitter } = require("node:events")
const { AsyncLocalStorage } = require("node:async_hooks")
const { execFile } = require("node:child_process")
const { existsSync, mkdirSync } = require("node:fs")
const fs = require("node:fs/promises")
const { homedir } = require("node:os")
const { basename, extname, join, parse } = require("node:path")
const { fileURLToPath } = require("node:url")
const { promisify } = require("node:util")

const handlers = new Map()
const request = new AsyncLocalStorage()
const paths = {}
const app = new EventEmitter()
let scheme
let broadcast = () => {}

// Folders come first, because the backend reads them while it loads.
function configure({ data, videos, exports, send }) {
  Object.assign(paths, {
    userData: data,
    videos,
    exports,
    home: homedir(),
    temp: join(data, "incoming"),
  })
  for (const path of Object.values(paths))
    mkdirSync(path, { recursive: true, mode: 0o700 })
  broadcast = send
}
app.isPackaged = false
app.getPath = (name) => {
  if (!paths[name]) throw Error("Unknown folder: " + name)
  return paths[name]
}
app.getVersion = () => require("../../desktop/package.json").version

const types = {
  ".html": "text/html",
  ".css": "text/css",
  ".js": "text/javascript",
  ".mjs": "text/javascript",
  ".json": "application/json",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".avif": "image/avif",
  ".gif": "image/gif",
  ".ico": "image/x-icon",
  ".woff": "font/woff",
  ".woff2": "font/woff2",
  ".ttf": "font/ttf",
  ".otf": "font/otf",
  ".vtt": "text/vtt",
  ".webmanifest": "application/manifest+json",
}
const contentType = (path) => types[extname(path).toLowerCase()]
const net = {
  async fetch(url) {
    const path = fileURLToPath(url)
    return new Response(await fs.readFile(path), {
      headers: {
        "Content-Type": contentType(path) ?? "application/octet-stream",
      },
    })
  },
}

// A save dialog asks before replacing a file. Pick a free name instead.
function available(path) {
  const { dir, name, ext } = parse(path)
  let next = path
  for (let n = 2; existsSync(next); n++) next = join(dir, `${name} ${n}${ext}`)
  return next
}
const dialog = {
  async showOpenDialog() {
    const filePaths = request.getStore()?.choice ?? []
    return { canceled: !filePaths.length, filePaths }
  },
  async showSaveDialog({ defaultPath }) {
    const filePath = available(join(paths.exports, basename(defaultPath)))
    const store = request.getStore()
    if (store) store.saved = filePath
    return { canceled: false, filePath }
  },
}

function show(path) {
  const store = request.getStore()
  if (store) store.shown = path
}
const shell = {
  async openPath(path) {
    show(path)
    return ""
  },
  showItemInFolder: show,
  async openExternal() {},
  async trashItem(path) {
    try {
      await promisify(execFile)("gio", ["trash", "--", path])
    } catch (error) {
      if (error.code !== "ENOENT") throw error
      const folder = join(paths.userData, "Trash")
      await fs.mkdir(folder, { recursive: true, mode: 0o700 })
      await fs.rename(path, available(join(folder, basename(path))))
    }
  },
}

// Every open page listens to the same events, like one window would.
const frame = {}
const sender = {
  mainFrame: frame,
  isDestroyed: () => false,
  send: (...message) => broadcast(...message),
}
const event = { sender, senderFrame: frame }
const window = { isDestroyed: () => false, webContents: sender }

module.exports = {
  app,
  dialog,
  net,
  shell,
  ipcMain: {
    on() {},
    handle(name, handler) {
      handlers.set(name.replace(/^chop:/, ""), handler)
    },
  },
  protocol: {
    registerSchemesAsPrivileged() {},
    handle(_, handler) {
      scheme = handler
    },
  },
  BrowserWindow: { getAllWindows: () => [window], fromWebContents: () => null },
  // The rest is for the web server.
  configure,
  contentType,
  handles: (name) => handlers.has(name),
  // Returns the handler's value and any file it wanted to show.
  async call(name, args, choice) {
    const store = { choice }
    const value = await request.run(store, () =>
      handlers.get(name)(event, ...args)
    )
    return { value, shown: store.shown, saved: store.saved }
  },
  media: (url, options) => scheme(new Request(url, options)),
}
