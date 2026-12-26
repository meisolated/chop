import { createWriteStream } from "node:fs"
import fs from "node:fs/promises"
import { basename, join, relative, sep } from "node:path"
import { pipeline } from "node:stream/promises"

const reserve = 2 * 1024 ** 3
const largest = 16 * 1024 ** 2
const tokenName = /^[a-f0-9-]{36}$/

export class HttpError extends Error {
  constructor(status, message) {
    super(message)
    this.status = status
  }
}

// Large files arrive in parts. The size on disk says where to continue after
// a lost connection.
export class Uploads {
  constructor(folder) {
    this.folder = folder
    this.busy = new Set()
  }
  path(token) {
    if (!tokenName.test(token)) throw new HttpError(404, "Unknown upload")
    return join(this.folder, "chop-" + token)
  }
  async size(token) {
    const info = await fs.lstat(this.path(token)).catch(() => null)
    if (!info?.isFile()) throw new HttpError(404, "Unknown upload")
    return info.size
  }
  async append(token, offset, request) {
    const path = this.path(token)
    // Reserve it before the first await, so two copies of a part can't mix.
    if (this.busy.has(token)) throw new HttpError(409, "Still writing")
    this.busy.add(token)
    try {
      if ((await this.size(token)) !== offset)
        throw new HttpError(409, "Continue from the size on disk")
      const length = Number(request.headers["content-length"])
      if (!(length > 0 && length <= largest))
        throw new HttpError(413, "Send smaller parts")
      const { bavail, bsize } = await fs.statfs(this.folder)
      if (bavail * bsize - length < reserve)
        throw new HttpError(507, "ENOSPC: the computer’s disk is full")
      await pipeline(request, createWriteStream(path, { flags: "a" }))
      return await this.size(token)
    } finally {
      this.busy.delete(token)
    }
  }
  // Tokens end with the server, and a page can close before it cleans up.
  async sweep(age = 0) {
    for (const name of await fs.readdir(this.folder)) {
      if (!name.startsWith("chop-")) continue
      const path = join(this.folder, name)
      const info = await fs.lstat(path).catch(() => null)
      if (info && Date.now() - info.mtimeMs >= age)
        await fs.rm(path, { force: true })
    }
  }
}

function within(roots, path) {
  return roots.some((root) => {
    const rest = relative(root, path)
    return (
      rest !== ".." && !rest.startsWith(".." + sep) && !rest.startsWith("/")
    )
  })
}
const hidden = (roots, path) =>
  roots.every((root) =>
    relative(root, path)
      .split(sep)
      .some((part) => part.startsWith("."))
  )

// Check the real path, so a link can't lead out of the folders in the
// settings. Hidden folders hold keys and passwords.
export async function resolveInside(roots, path) {
  if (typeof path !== "string" || !path.startsWith("/") || path.includes("\0"))
    throw new HttpError(400, "Invalid path")
  const real = await fs.realpath(path).catch(() => null)
  if (!real) throw new HttpError(404, "That folder is gone")
  const tops = await Promise.all(
    roots.map((root) => fs.realpath(root).catch(() => root))
  )
  if (!within(tops, real) || hidden(tops, real))
    throw new HttpError(403, "That folder isn’t shared with the web app")
  return real
}

export async function browse(roots, path) {
  if (!path)
    return {
      path: "",
      parent: null,
      items: roots.map((root) => ({
        name: basename(root) || root,
        path: root,
        folder: true,
      })),
    }
  const folder = await resolveInside(roots, path)
  const entries = await fs
    .readdir(folder, { withFileTypes: true })
    .catch((error) => {
      if (["EACCES", "EPERM"].includes(error.code))
        throw new HttpError(403, "This account can’t open that folder")
      if (error.code === "ENOTDIR") throw new HttpError(400, "Not a folder")
      throw error
    })
  const items = await Promise.all(
    entries
      .filter((e) => !e.name.startsWith(".") && (e.isDirectory() || e.isFile()))
      .map(async (entry) => {
        const file = join(folder, entry.name)
        const info = await fs.stat(file).catch(() => null)
        return (
          info && {
            name: entry.name,
            path: file,
            folder: entry.isDirectory(),
            size: info.size,
            time: info.mtimeMs,
          }
        )
      })
  )
  const root = roots.includes(folder)
  return {
    path: folder,
    parent: root ? (roots.length > 1 ? "" : null) : join(folder, ".."),
    items: items
      .filter(Boolean)
      .sort(
        (a, b) =>
          Number(b.folder) - Number(a.folder) ||
          a.name.localeCompare(b.name, undefined, { numeric: true })
      ),
  }
}
