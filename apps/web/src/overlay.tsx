import {
  ArrowLeft01Icon,
  ArrowRight01Icon,
  File01Icon,
  Folder01Icon,
  Tick02Icon,
} from "@hugeicons/core-free-icons"
import {
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type KeyboardEvent,
  type ReactNode,
} from "react"
import { createRoot } from "react-dom/client"
import { Icon } from "../../desktop/src/Icon"
import type { MenuItem } from "../../desktop/src/library"
import { get, post, type Entry, type Listing, type Shown } from "./server"
import "./overlay.css"

// What the desktop app leaves to the operating system: menus, file panels and
// progress. A modal dialog also covers the workspace's own dialogs.
function modal<T>(
  className: string,
  label: string,
  fallback: T,
  render: (close: (value: T) => void) => ReactNode
) {
  return new Promise<T>((resolve) => {
    const dialog = document.createElement("dialog")
    dialog.className = "web-dialog " + className
    dialog.setAttribute("aria-label", label)
    const root = createRoot(dialog)
    let result = fallback
    dialog.addEventListener("close", () => {
      root.unmount()
      dialog.remove()
      resolve(result)
    })
    dialog.addEventListener("click", (e) => {
      if (e.target === dialog) dialog.close()
    })
    // The page behind has shortcuts of its own.
    dialog.addEventListener("keydown", (e) => e.stopPropagation())
    root.render(
      render((value) => {
        result = value
        dialog.close()
      })
    )
    document.body.append(dialog)
    dialog.showModal()
  })
}

function focusNext(e: KeyboardEvent<HTMLElement>, selector: string) {
  const step = { ArrowDown: 1, ArrowUp: -1 }[e.key]
  if (!step) return
  e.preventDefault()
  const items = [...e.currentTarget.querySelectorAll<HTMLElement>(selector)]
  const at = items.indexOf(document.activeElement as HTMLElement)
  items.at(at < 0 && step < 0 ? -1 : (at + step) % items.length)?.focus()
}

type Origin = { x: number; y: number } | DOMRect | undefined
function Menu({
  items,
  origin,
  close,
}: {
  items: MenuItem[]
  origin: Origin
  close: (id: string | null) => void
}) {
  const [path, visit] = useState<MenuItem[]>([])
  const box = useRef<HTMLDivElement>(null)
  const shown = path.at(-1)?.children ?? items
  useLayoutEffect(() => {
    const el = box.current!
    el.querySelector<HTMLElement>("button:enabled")?.focus({
      preventScroll: true,
    })
    const { width, height } = el.getBoundingClientRect()
    const from = origin ?? { x: innerWidth / 2, y: innerHeight / 2 }
    // Leave the button that opened it visible.
    const below = from instanceof DOMRect ? from.bottom + 4 : from.y
    const above = from instanceof DOMRect ? from.top - 4 : from.y
    const fits = below + height <= innerHeight - 8
    el.style.left = Math.max(8, Math.min(from.x, innerWidth - width - 8)) + "px"
    el.style.top = (fits ? below : Math.max(8, above - height)) + "px"
  }, [origin, path])
  return (
    <div
      ref={box}
      className="web-menu"
      role="menu"
      onKeyDown={(e) => {
        focusNext(e, "button:enabled")
        if (e.key === "ArrowLeft" && path.length) visit(path.slice(0, -1))
      }}
    >
      {path.length > 0 && (
        <button className="menu-back" onClick={() => visit(path.slice(0, -1))}>
          <Icon icon={ArrowLeft01Icon} size={16} strokeWidth={2} />
          {path.at(-1)!.label}
        </button>
      )}
      {shown.map((item, i) =>
        item.label === "-" ? (
          <hr key={i} />
        ) : item.header ? (
          <h3 key={i}>{item.label}</h3>
        ) : (
          <button
            key={i}
            role={item.checked === undefined ? "menuitem" : "menuitemcheckbox"}
            aria-checked={item.checked}
            aria-haspopup={item.children ? "menu" : undefined}
            disabled={item.enabled === false}
            title={item.toolTip}
            onClick={() =>
              item.children ? visit([...path, item]) : close(item.id ?? null)
            }
          >
            <span className="menu-check">
              {item.checked && <Icon icon={Tick02Icon} size={15} />}
            </span>
            <span className="menu-label">
              {item.label}
              {item.sublabel && <small>{item.sublabel}</small>}
            </span>
            {item.children && <Icon icon={ArrowRight01Icon} size={15} />}
          </button>
        )
      )}
    </div>
  )
}
export const openMenu = (items: MenuItem[], origin: Origin) =>
  modal<string | null>("menu-layer", "Menu", null, (close) => (
    <Menu items={items} origin={origin} close={close} />
  ))

export function fileSize(bytes: number) {
  const units = ["bytes", "KB", "MB", "GB", "TB"]
  const at = bytes
    ? Math.min(units.length - 1, Math.floor(Math.log10(bytes) / 3))
    : 0
  return (
    (bytes / 1000 ** at).toFixed(at > 1 && bytes < 1000 ** at * 100 ? 1 : 0) +
    " " +
    units[at]
  )
}

type Browse = { title: string; only?: "folder"; view?: boolean; path?: string }
let lastFolder = ""
function Browser({
  title,
  only,
  view,
  path = "",
  close,
}: Browse & { close: (picked: Entry[]) => void }) {
  const [listing, load] = useState<Listing>()
  const [picked, pick] = useState<Entry[]>([])
  const [error, warn] = useState("")
  const [target, go] = useState(path)
  useEffect(() => {
    let current = true
    get<Listing>("/browse?path=" + encodeURIComponent(target)).then(
      (next) => {
        if (!current) return
        load(next)
        warn("")
        if (!view) lastFolder = next.path
      },
      (e) => {
        if (!current) return
        warn(e.message)
        if (target) go("")
      }
    )
    return () => {
      current = false
    }
  }, [target, view])
  const items = (listing?.items ?? []).filter((i) => i.folder || !only)
  const here: Entry | undefined = listing?.path
    ? {
        name: listing.path.split("/").at(-1)!,
        path: listing.path,
        folder: true,
      }
    : undefined
  const chosen = (entry: Entry) => picked.some((p) => p.path === entry.path)
  return (
    <div className="web-sheet browser">
      <header>
        <h2>{title}</h2>
        <button onClick={() => close([])}>{view ? "Done" : "Cancel"}</button>
      </header>
      <div className="browser-path">
        <button
          aria-label="Up one folder"
          disabled={listing?.parent == null}
          onClick={() => go(listing!.parent!)}
        >
          <Icon icon={ArrowLeft01Icon} size={17} strokeWidth={2} />
        </button>
        <span title={listing?.path}>{here?.name ?? "This computer"}</span>
      </div>
      {error && <p role="alert">{error}</p>}
      <ul
        aria-busy={!listing}
        onKeyDown={(e) => focusNext(e, "button.browser-row")}
      >
        {items.map((entry) => (
          <li key={entry.path}>
            {!view && !entry.folder && (
              <input
                type="checkbox"
                aria-label={"Choose " + entry.name}
                checked={chosen(entry)}
                onChange={() =>
                  pick(
                    chosen(entry)
                      ? picked.filter((p) => p.path !== entry.path)
                      : [...picked, entry]
                  )
                }
              />
            )}
            <button
              className="browser-row"
              onClick={async () => {
                if (entry.folder) return go(entry.path)
                if (!view)
                  return pick(
                    chosen(entry)
                      ? picked.filter((p) => p.path !== entry.path)
                      : [...picked, entry]
                  )
                try {
                  showFile(await post<Shown>("/open", { path: entry.path }))
                } catch (e) {
                  warn((e as Error).message)
                }
              }}
            >
              <Icon icon={entry.folder ? Folder01Icon : File01Icon} size={18} />
              <span>{entry.name}</span>
              {entry.folder ? (
                <Icon icon={ArrowRight01Icon} size={15} />
              ) : (
                <small>{fileSize(entry.size ?? 0)}</small>
              )}
            </button>
          </li>
        ))}
        {listing && !items.length && <li className="empty">Nothing here</li>}
      </ul>
      {!view && (
        <footer>
          <button
            className="primary"
            disabled={!here && !picked.length}
            onClick={() => close(picked.length ? picked : [here!])}
          >
            {picked.length
              ? `Attach ${picked.length} file${picked.length > 1 ? "s" : ""}`
              : here
                ? `Use “${here.name}” folder`
                : "Open a folder first"}
          </button>
        </footer>
      )}
    </div>
  )
}
export const browseFiles = (options: Browse) =>
  modal<Entry[]>("sheet-layer", options.title, [], (close) => (
    <Browser path={lastFolder} {...options} close={close} />
  ))

// Links the person presses themselves. A browser blocks a window that opens
// after waiting for the server.
export function showFile({ name, url, size, folder }: Shown) {
  if (folder !== undefined)
    return void browseFiles({ title: name, view: true, path: folder })
  void modal("sheet-layer", name, undefined, (close) => (
    <div className="web-sheet file">
      <h2>{name}</h2>
      {size !== undefined && <p>{fileSize(size)}</p>}
      <a
        className="primary"
        href={url + "?download"}
        onClick={() => close(undefined)}
      >
        Download
      </a>
      <a
        href={url}
        target="_blank"
        rel="noopener"
        onClick={() => close(undefined)}
      >
        Open
      </a>
      <button onClick={() => close(undefined)}>Close</button>
    </div>
  ))
}

function status(className: string) {
  const el = document.createElement("div")
  el.className = "web-status " + className
  el.setAttribute("role", "status")
  // Popovers sit above dialogs that are already open.
  el.popover = "manual"
  return el
}
export function uploading() {
  const controller = new AbortController()
  const el = status("upload")
  const label = document.createElement("span")
  const bar = document.createElement("progress")
  bar.max = 1
  const stop = document.createElement("button")
  stop.textContent = "Cancel"
  stop.onclick = () => controller.abort()
  el.append(label, bar, stop)
  document.body.append(el)
  // Small files finish before anyone could read this.
  const timer = setTimeout(() => el.showPopover(), 400)
  return {
    signal: controller.signal,
    update(name: string, part: number) {
      label.textContent = `Uploading ${name} · ${Math.round(part * 100)}%`
      bar.value = part
    },
    finish() {
      clearTimeout(timer)
      el.remove()
    },
  }
}
export function connection(subscribe: (on: (ok: boolean) => void) => void) {
  const el = status("offline")
  el.textContent = "Reconnecting to your computer…"
  document.body.append(el)
  let timer: ReturnType<typeof setTimeout> | undefined
  subscribe((ok) => {
    clearTimeout(timer)
    if (ok) el.hidePopover()
    else timer = setTimeout(() => el.showPopover(), 3000)
  })
}
