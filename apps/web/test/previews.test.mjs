import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { EventEmitter } from "node:events"
import { mkdtempSync } from "node:fs"
import fs from "node:fs/promises"
import { createRequire } from "node:module"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { after, test } from "node:test"

const { createPreviews } = createRequire(import.meta.url)(
  "../server/previews.cjs"
)
const folder = mkdtempSync(join(tmpdir(), "chop-previews-"))
after(() => fs.rm(folder, { recursive: true }))
const options = { gpu: false, app: new EventEmitter() }

function record(name, codec, size) {
  const path = join(folder, name)
  const input = `testsrc=size=${size}:rate=25:duration=1`
  execFileSync("ffmpeg", [
    ...["-v", "error", "-f", "lavfi", "-i", input, "-pix_fmt", "yuv420p"],
    ...["-c:v", codec, path],
  ])
  return path
}
function inspect(path) {
  const { streams } = JSON.parse(
    execFileSync("ffprobe", [
      ...["-v", "error", "-of", "json", "-show_streams", path],
    ])
  )
  const { codec_name, width, height, nb_frames, duration } = streams[0]
  return [codec_name, width, height, nb_frames, Number(duration)]
}

test("footage a browser can’t play gets a copy with the same frames", async () => {
  const path = record("camera.mov", "mpeg4", "2560x1440")
  const preview = createPreviews(join(folder, "copies"), options)
  const [first, second] = await Promise.all([preview(path), preview(path)])
  assert.notEqual(first.path, path)
  assert.deepEqual(first, second)
  assert.deepEqual(inspect(first.path), ["h264", 1280, 720, "25", 1])
  // A restart finds the copy it made before.
  const again = createPreviews(join(folder, "copies"), options)
  assert.deepEqual(await again(path), first)
})

test("light footage plays as it is", async () => {
  const path = record("light.mp4", "libx264", "640x360")
  const preview = createPreviews(join(folder, "none"), options)
  assert.deepEqual(await preview(path), { path })
})

test("a player that started with the original keeps it", async () => {
  const path = record("slow.mov", "mpeg4", "1920x1080")
  const preview = createPreviews(join(folder, "slow"), {
    ...options,
    patience: 1,
  })
  assert.deepEqual(await preview(path), { path, temporary: true })
  while (!(await fs.readdir(join(folder, "slow"))).some((n) => n.length === 68))
    await new Promise((done) => setTimeout(done, 50))
  assert.deepEqual(await preview(path), { path, temporary: true })
})
