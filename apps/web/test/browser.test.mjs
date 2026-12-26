// The real server and page in Chrome, with Chop's stand-in agents.
import assert from "node:assert/strict"
import { execFileSync, spawn } from "node:child_process"
import { once } from "node:events"
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs"
import fs from "node:fs/promises"
import { createServer } from "node:net"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { after, before, test } from "node:test"
import { chromium } from "@playwright/test"
import { hashPassword } from "../server/auth.mjs"

const folder = mkdtempSync(join(tmpdir(), "chop-browser-"))
const footage = join(folder, "footage")
const secret = "correct horse battery"
let server, browser, address

async function freePort() {
  const probe = createServer().listen(0, "127.0.0.1")
  await once(probe, "listening")
  const { port } = probe.address()
  probe.close()
  return port
}
before(async () => {
  mkdirSync(footage)
  execFileSync("ffmpeg", [
    ...["-v", "error", "-f", "lavfi", "-i", "testsrc=size=640x360:duration=2"],
    ...["-pix_fmt", "yuv420p", join(footage, "walk.mp4")],
  ])
  const [port, mediaPort] = [await freePort(), await freePort()]
  address = "http://127.0.0.1:" + port
  const config = join(folder, "config.json")
  writeFileSync(
    config,
    JSON.stringify({
      port,
      mediaPort,
      data: join(folder, "data"),
      videos: join(folder, "videos"),
      roots: [footage],
      password: await hashPassword(secret),
      sites: [
        {
          app: address,
          media: "http://127.0.0.1:" + mediaPort,
          auth: ["password"],
        },
      ],
    })
  )
  server = spawn(
    process.execPath,
    [join(import.meta.dirname, "../server/main.mjs"), "--chop-test"],
    {
      env: { ...process.env, CHOP_WEB_CONFIG: config },
      stdio: ["ignore", "pipe", "inherit"],
    }
  )
  await once(server.stdout, "data")
  browser = await chromium.launch({ channel: "chrome" })
})
after(async () => {
  await browser?.close()
  if (server && server.exitCode === null) {
    server.kill()
    await once(server, "exit")
  }
  await fs.rm(folder, { recursive: true })
})

async function device(options) {
  const context = await browser.newContext(options)
  const page = await context.newPage()
  page.setDefaultTimeout(15_000)
  const problems = []
  page.on("pageerror", (error) => problems.push(error.message))
  page.on("response", (r) => {
    if (r.status() >= 400) problems.push(r.status() + " " + r.url())
  })
  await page.goto(address)
  await page.fill("[name=password]", secret)
  await page.keyboard.press("Enter")
  await page.waitForSelector("main")
  return { page, problems }
}
const phone = {
  viewport: { width: 390, height: 844 },
  hasTouch: true,
  isMobile: true,
}
const inside = (page, selector) =>
  page.evaluate((query) => {
    const box = document.querySelector(query).getBoundingClientRect()
    return box.left >= 0 && box.right <= innerWidth && box.width > 0
  }, selector)

test("a phone plays a cut and an open computer follows its changes", async () => {
  const { page, problems } = await device(phone)
  await page.getByText("Open sample project").click()
  await page.getByRole("tab", { name: /Preview/ }).click()
  // Before the cut has loaded.
  await page.getByRole("button", { name: "Play" }).first().click()
  await page.getByText(/^00:0[1-6]\.\d \/ 00:06\.0$/).waitFor()
  assert(await inside(page, "main"))
  assert.equal(
    await page.evaluate(() => document.documentElement.scrollWidth),
    390
  )
  // Choices such as finishing setup are saved every two seconds.
  await page.waitForTimeout(2500)

  const desk = await device({ viewport: { width: 1340, height: 860 } })
  await desk.page.locator("aside").getByText("Orbit · Sample").click()
  await desk.page.getByText("Export", { exact: true }).waitFor()
  await page.getByRole("tab", { name: "Chat" }).click()
  await page.locator(".chat .entry").click()
  await page.keyboard.type("Make the title blue")
  await page.getByRole("button", { name: "Send", exact: true }).click()
  await desk.page.getByText("Make the title blue").first().waitFor()

  await page.reload()
  await page.getByText("Make the title blue").first().waitFor()
  assert.deepEqual([...problems, ...desk.problems], [])
})

test("a phone uploads its own clip and attaches one from the computer", async () => {
  const { page, problems } = await device(phone)
  const start = async () => {
    await page.getByLabel("Toggle sidebar").click()
    await page
      .locator("aside")
      .getByRole("button", { name: /^New video/ })
      .click()
  }
  const send = async (text) => {
    await page.locator(".entry").first().click()
    await page.keyboard.type(text)
    await page
      .getByRole("button", { name: /^(Send|Start)/ })
      .last()
      .click()
    await page
      .locator(".reply .copy-reply")
      .last()
      .waitFor({ state: "attached" })
  }
  await start()
  const [chooser] = await Promise.all([
    page.waitForEvent("filechooser"),
    page.getByLabel("Add media", { exact: true }).last().click(),
  ])
  await chooser.setFiles(join(footage, "walk.mp4"))
  await send("Trim this")
  await page.getByText("Media · 0:02").first().waitFor()

  await start()
  await page.getByLabel("Add folder").first().click()
  await page.getByRole("button", { name: /footage/ }).click()
  await page.getByRole("button", { name: /walk\.mp4/ }).click()
  await page.getByRole("button", { name: "Attach 1 file" }).click()
  await send("Trim this one too")
  await page.getByText("Media · 0:02").first().waitFor()
  assert.deepEqual(problems, [])
})
