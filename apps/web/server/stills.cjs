// The desktop app draws a cut in a hidden window. A server asks HyperFrames
// for the same frame, and keeps it because starting a browser is slow.
const { spawn } = require("node:child_process")
const { createHash } = require("node:crypto")
const fs = require("node:fs/promises")
const { dirname, join } = require("node:path")
const { createRequire } = require("node:module")
const desktop = createRequire(require.resolve("../../desktop/package.json"))
const { group, stopTree, toolEnv } = desktop("./platform.cjs")
const { inspectComposition } = desktop("./projects.cjs")
const sharp = desktop("sharp")

function snapshot(dir, second, folder) {
  const cli = join(
    dirname(desktop.resolve("hyperframes/package.json")),
    "bin/hyperframes.mjs"
  )
  const child = spawn(
    process.execPath,
    [cli, "snapshot", dir, "--at", second.toFixed(3), "--no-end", "-o", folder],
    {
      env: toolEnv({ HYPERFRAMES_NO_TELEMETRY: "1" }),
      ...group,
      stdio: "ignore",
    }
  )
  const limit = setTimeout(() => stopTree(child, "SIGKILL"), 45_000)
  return new Promise((resolve, reject) => {
    child.once("error", reject)
    child.once("close", (code) =>
      code === 0 ? resolve() : reject(Error("Couldn’t draw this cut"))
    )
  }).finally(() => clearTimeout(limit))
}

function createStills(folder) {
  let queue = Promise.resolve()
  async function draw(record, second, revision) {
    const cut = await inspectComposition(record)
    if (!cut || (revision && cut.revision !== revision)) return
    const at = Number.isFinite(second) ? second : Math.min(5, cut.duration / 4)
    const time = Math.min(Math.max(0, cut.duration - 0.05), Math.max(0, at))
    const name = createHash("sha256")
      .update([record.video.id, cut.revision, time].join(":"))
      .digest("hex")
    const file = join(folder, name + ".jpg")
    let large = await fs.readFile(file).catch(() => null)
    if (!large) {
      const work = await fs.mkdtemp(join(folder, "draw-"))
      try {
        await snapshot(record.dir, time, work)
        const frame = (await fs.readdir(work)).find(
          (n) => /\.(png|jpe?g)$/i.test(n) && !/contact/i.test(n)
        )
        if (!frame) return
        large = await sharp(join(work, frame))
          .resize({ width: 960, height: 960, fit: "inside" })
          .jpeg({ quality: 85 })
          .toBuffer()
        await fs.writeFile(file, large)
      } finally {
        await fs.rm(work, { recursive: true, force: true })
      }
    }
    const small = await sharp(large)
      .resize({ width: 216, height: 216, fit: "outside" })
      .jpeg({ quality: 85 })
      .toBuffer()
    // The parts of Electron's NativeImage that the backend uses.
    return {
      getSize: () => ({ width: cut.width, height: cut.height }),
      resize: () => ({ toJPEG: () => small }),
      toJPEG: () => large,
    }
  }
  // One browser at a time. A page can ask for a whole library of posters.
  return async (...args) => {
    await fs.mkdir(folder, { recursive: true, mode: 0o700 })
    const result = queue.then(() => draw(...args))
    queue = result.catch(() => {})
    return result
  }
}
module.exports = { createStills }
