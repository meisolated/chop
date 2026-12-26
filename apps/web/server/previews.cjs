// Phone footage is often 4K HEVC. Many browsers can't play it, and it is slow
// to send to a phone. The player gets a light copy instead. Agents and exports
// always read the original.
const { execFile, spawn } = require("node:child_process")
const { createHash, randomUUID } = require("node:crypto")
const fs = require("node:fs/promises")
const { basename, extname, join } = require("node:path")
const { createRequire } = require("node:module")
const { promisify } = require("node:util")
const desktop = createRequire(require.resolve("../../desktop/package.json"))
const { group, stopTree, toolEnv } = desktop("./platform.cjs")

const month = 30 * 86_400_000
const run = promisify(execFile)

async function isHeavy(path) {
  if (!/^\.(mp4|m4v|mov|mkv)$/i.test(extname(path))) return false
  const { stdout } = await run(
    "ffprobe",
    [
      ...["-v", "error", "-select_streams", "v:0", "-of", "json"],
      "-show_entries",
      "stream=codec_name,pix_fmt,width,height:format=bit_rate",
      path,
    ],
    { timeout: 30_000, env: toolEnv() }
  )
  const { streams, format } = JSON.parse(stdout)
  const [video] = streams
  // A copy would lose transparency.
  if (!video || /^(yuva|rgba|bgra|argb|abgr|gbrap)/.test(video.pix_fmt))
    return false
  return (
    !["h264", "vp8", "vp9", "av1"].includes(video.codec_name) ||
    !/^yuvj?420p$/.test(video.pix_fmt) ||
    Math.min(video.width, video.height) > 1080 ||
    Number(format.bit_rate) > 8_000_000
  )
}

function createPreviews(folder, { gpu, app, patience = 20_000 }) {
  const copies = new Map()
  // A player reads one file in pieces, so it can't change to the copy halfway.
  const originals = new Map()
  let queue = Promise.resolve()
  let child
  app.once("will-quit", () => child && stopTree(child))

  async function encode(path, target) {
    const temp = join(folder, randomUUID() + ".mp4")
    const long = "trunc(min(1280,max(iw,ih))/2)*2"
    const args = [
      ...["-v", "error", "-nostdin", ...(gpu ? ["-hwaccel", "cuda"] : [])],
      ...["-i", path, "-map", "0:v:0", "-map", "0:a:0?"],
      "-vf",
      `scale='if(gt(iw,ih),${long},-2)':'if(gt(iw,ih),-2,${long})',format=yuv420p`,
      // Keep every frame at its own time, and make seeking quick.
      ...["-fps_mode", "passthrough", "-g", "30"],
      ...(gpu
        ? ["-c:v", "h264_nvenc", "-preset", "p4", "-cq", "27", "-b:v", "0"]
        : ["-c:v", "libx264", "-preset", "veryfast", "-crf", "26"]),
      ...["-maxrate", "4M", "-bufsize", "8M", "-threads", "2"],
      ...["-c:a", "aac", "-b:a", "128k", "-movflags", "+faststart", temp],
    ]
    try {
      await new Promise((resolve, reject) => {
        child = spawn("ffmpeg", args, {
          env: toolEnv(),
          ...group,
          stdio: ["ignore", "ignore", "pipe"],
        })
        let problem = ""
        child.stderr.on("data", (data) => {
          problem = (problem + data).slice(-400)
        })
        child.once("error", reject)
        child.once("close", (code) =>
          code === 0 ? resolve() : reject(Error(problem.trim()))
        )
      })
      await fs.rename(temp, target)
    } finally {
      child = undefined
      await fs.rm(temp, { force: true })
    }
  }
  async function make(path, key) {
    const target = join(folder, key + ".mp4")
    const now = new Date()
    // Its date is when it was last watched.
    if (
      await fs.utimes(target, now, now).then(
        () => true,
        () => false
      )
    )
      return target
    if (!(await isHeavy(path))) return path
    const work = queue.then(() => encode(path, target))
    queue = work.catch(() => {})
    await work
    return target
  }
  async function sweep() {
    await fs.mkdir(folder, { recursive: true, mode: 0o700 })
    for (const name of await fs.readdir(folder)) {
      const file = join(folder, name)
      if (Date.now() - (await fs.stat(file)).mtimeMs > month) await fs.rm(file)
    }
  }
  const ready = sweep()

  function original(path) {
    originals.set(path, Date.now() + 600_000)
    return { path, temporary: true }
  }
  return async function preview(path) {
    await ready
    if (originals.get(path) > Date.now()) return original(path)
    originals.delete(path)
    const name = basename(path)
    const { size, mtimeMs } = await fs.stat(path)
    // Imported media is named after its contents.
    const key = createHash("sha256")
      .update(/^[a-f0-9]{64}\./.test(name) ? name : path + size + mtimeMs)
      .digest("hex")
    if (!copies.has(key))
      copies.set(
        key,
        make(path, key).catch((error) =>
          console.error("Couldn’t make a light copy:", error.message)
        )
      )
    let timer
    const late = new Promise((resolve) => {
      timer = setTimeout(resolve, patience)
    })
    const file = await Promise.race([copies.get(key), late])
    clearTimeout(timer)
    return file && !originals.has(path) ? { path: file } : original(path)
  }
}
module.exports = { createPreviews }
