import type { MenuItem } from "../../desktop/src/library"
import type { LocalFolder } from "../../desktop/src/prompt"
import { browseFiles, openMenu, showFile, uploading } from "./overlay"
import { call, on, onShown, upload } from "./server"
import { openSettings, publish, preferences } from "./settings-dialog"

const types: Record<string, string> = {
  mp4: "video/mp4",
  m4v: "video/mp4",
  mov: "video/quicktime",
  webm: "video/webm",
  mkv: "video/x-matroska",
  mp3: "audio/mpeg",
  wav: "audio/wav",
  aac: "audio/aac",
  flac: "audio/flac",
  ogg: "audio/ogg",
  opus: "audio/ogg",
  m4a: "audio/mp4",
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  webp: "image/webp",
  avif: "image/avif",
  gif: "image/gif",
  svg: "image/svg+xml",
  pdf: "application/pdf",
  txt: "text/plain",
  md: "text/markdown",
}

async function transfer(
  name: string,
  input: unknown,
  files: Record<string, File | string>,
  migrate = false
) {
  const sources: Record<string, { folder: string } | { token: string }> = {}
  const tokens: string[] = []
  const local = Object.entries(files).filter(
    (entry): entry is [string, File] => entry[1] instanceof File
  )
  const total = local.reduce((sum, [, file]) => sum + file.size, 0)
  const task = local.length ? uploading() : undefined
  let done = 0
  try {
    for (const [id, file] of Object.entries(files))
      if (typeof file === "string") sources[id] = { folder: file }
    for (const [id, file] of local) {
      const token = await upload(
        file,
        (bytes) => task!.update(file.name, total ? (done + bytes) / total : 1),
        task!.signal
      )
      done += file.size
      tokens.push(token)
      sources[id] = { token }
    }
    task?.finish()
    return await call(name, [input, sources, migrate])
  } finally {
    task?.finish()
    if (tokens.length) await call("discard", [tokens]).catch(() => {})
  }
}

// A right click opens its menu at the pointer. Everything else opens one from
// the control that was pressed. Safari doesn't focus a button on click.
let origin: { x: number; y: number } | DOMRect | undefined
addEventListener("contextmenu", (e) => (origin = { x: e.x, y: e.y }), true)
addEventListener(
  "click",
  (e) => {
    origin = (e.target as Element).closest("button")?.getBoundingClientRect()
  },
  true
)

async function folders(files?: File[]): Promise<LocalFolder[]> {
  // A browser never says where a dropped folder is.
  if (files) throw Error("Choose the folder from the computer instead")
  const picked = await browseFiles({ title: "Attach from the computer" })
  if (!picked.length) return []
  const grants = await call<LocalFolder[]>(
    "folders",
    [],
    picked.map((entry) => entry.path)
  )
  return grants.map((grant, i) => {
    if (picked[i].folder) return grant
    const type = types[grant.name.split(".").at(-1)!.toLowerCase()]
    return { ...grant, mime: type ?? "application/octet-stream" }
  })
}
async function choose() {
  const [folder] = await browseFiles({
    title: "Choose a Chop library folder",
    only: "folder",
  })
  return folder ? call<boolean>("choose", [], [folder.path]) : false
}

type Chop = Window["chop"]
const pass =
  (name: string) =>
  (...args: unknown[]) =>
    call(name, args)
const same = [
  "stopSpeech",
  "variation",
  "lastExport",
  "authStatus",
  "sample",
  "peaks",
  "subtitles",
  "tools",
  "poster",
  "output",
  "suggestTitle",
  "models",
  "stop",
  "approve",
  "active",
  "open",
  "reveal",
  "styles",
  "styleImage",
  "styleSuggestions",
  "cancelStyleSuggestions",
  "removeSuggestedStyle",
  "dismissStyleSuggestion",
  "illustrate",
  "saveArtwork",
  "pools",
  "changeProject",
  "showProject",
  "trashVideo",
  "changeStyle",
  "trashMedia",
  "changeMedia",
  "downloadStorage",
  "download",
  "cancelDownload",
] as const satisfies (keyof Chop)[]

export function install() {
  onShown(showFile)
  const bridge = {
    ...Object.fromEntries(same.map((name) => [name, pass(name)])),
    platform: "linux",
    web: {
      onChange: (callback: () => void) => on("chop:changed", callback),
    },
    folders,
    choose,
    fileIdentity: () => "",
    menu: (items: MenuItem[]) => openMenu(items, origin),
    updateSearch: () => {},
    onSearch: () => () => {},
    mediaDetails: async () => null,
    openTerminal: async () => false,
    async openLink(href: string) {
      const url = URL.parse(href)
      if (!url || !/^https?:$/.test(url.protocol)) return false
      open(url.href, "_blank", "noopener")
      return true
    },
    async transcribe(
      id: string,
      media: string,
      progress: (percent: number | null) => void
    ) {
      const stop = on(
        "chop:speechProgress",
        (video: string, source: string, percent: number | null) => {
          if (video === id && source === media) progress(percent)
        }
      )
      try {
        return await call("transcribe", [id, media])
      } finally {
        stop()
      }
    },
    timeline: (id: string, change?: { action?: string }) =>
      call(change?.action === "effects" ? "processClip" : "timeline", [
        id,
        change,
      ]),
    exportVideo: pass("export"),
    changeQueued: pass("queued"),
    ask: (
      id: string,
      provider: string,
      model: string,
      effort: string,
      threadId?: string
    ) =>
      call("ask", [
        id,
        provider,
        localStorage.permissions || "full",
        model,
        effort,
        threadId,
      ]),
    progress: (callback: Parameters<Chop["progress"]>[0]) =>
      on("chop:progress", callback),
    openSettings,
    preference: (key: string, value = "") => {
      if (key === "state") publish(value)
    },
    onPreference: preferences,
    restart: () => location.reload(),
    deliver: (input: unknown, files: Record<string, File | string>) =>
      transfer("deliver", input, files),
    pool: (
      project: string,
      items: unknown,
      files: Record<string, File | string>
    ) => transfer("pool", { project, items }, files),
    saveStyle: (style: unknown, files: Record<string, File | string>) =>
      transfer("style", style, files),
    save: (
      video: unknown,
      files: Record<string, File | string>,
      migrate: boolean
    ) => transfer("save", video, files, migrate),
  }
  window.chop = bridge as unknown as Chop
}
