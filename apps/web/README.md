# Chop on the web

Run Chop on one computer and open it in a browser on any other device. The library, the agents, FFmpeg, Blender and exports all stay on that computer. The phone or laptop only shows the page.

This is an unofficial addition to [Chop](../../README.md). It runs the same backend as the desktop app, without Electron, so both can open the same kind of library. Don’t run them on one library at the same time.

**Anyone who can sign in controls the computer.** Agents run commands with your account, and by default they don’t ask first. Only let in people you would hand the keyboard to.

## Set it up

You need Linux or a Mac with Node.js 22.19+, Bun, FFmpeg, Chrome for exports, and at least one signed-in agent: `claude`, `codex` or `agy`.

```sh
bun install --frozen-lockfile
bun run --cwd apps/web build
mkdir -p ~/.config/chop-web
cp apps/web/config.example.json ~/.config/chop-web/config.json
bun run --cwd apps/web start
```

Edit the config before you start it:

| Setting | Meaning |
| --- | --- |
| `port`, `mediaPort` | Where it listens. Only this computer can connect to these ports. |
| `videos` | The folder that holds the `Chop` library. Exports go to `Chop Exports` beside it, or to `exports`. |
| `roots` | The only folders the page can look through when you attach a file from the computer. Hidden files never show. |
| `gpu` | `true` encodes with an NVIDIA card and draws exports with three workers. |
| `source` | Where people who use your copy can find its code. The license asks for this if you changed it. |
| `sites` | The addresses it answers to, and who may open each one. |

Every site has two addresses, `app` and `media`. An agent writes each cut as a web page, so cuts load from their own address and can’t reach your account on the other one.

Each site also names how people sign in with `auth`:

- `tailscale` lets in the Tailscale logins listed in `users`.
- `access` lets in the emails listed in `users` after Cloudflare Access has checked them. It needs `"access": { "team": "you.cloudflareaccess.com", "aud": "…" }`.
- `password` asks for the password. Make one with `bun run --cwd apps/web password`. Add it to another method to ask for both.

## Open it from your own devices

[Tailscale](https://tailscale.com) is the simplest way. Nothing is on the public internet, and video has no limits.

```sh
tailscale serve --bg --https=8460 http://127.0.0.1:4760
tailscale serve --bg --https=8461 http://127.0.0.1:4761
```

Use `https://<computer>.<tailnet>.ts.net:8460` as `app` and port 8461 as `media`. On a phone, choose **Add to Home Screen** to open it like an app.

## Use a domain

Point a Cloudflare Tunnel hostname such as `chop.example.com` at port 4760, protect it with a Cloudflare Access application, and add a site with `"auth": ["access"]`.

Don’t send the `media` address through Cloudflare’s proxy. [Its terms](https://www.cloudflare.com/service-specific-terms-application-services/) don’t allow serving video through it on most plans. Give `media.example.com` a DNS-only record to a server that forwards to port 4761, for example Caddy on a small server in the same tailnet. That address needs no login of its own. Every link to it is signed, opens one video, and stops working when you sign out.

## Keep it running

`chop-web.service` is a systemd user service for Linux. Change its paths, then:

```sh
cp apps/web/chop-web.service ~/.config/systemd/user/
systemctl --user enable --now chop-web
loginctl enable-linger
journalctl --user -u chop-web -f
```

To update, pull, install, build and run `systemctl --user restart chop-web`. A restart stops agents and exports that are running.

## Good to know

- Large or HEVC footage plays from a light 720p copy. Agents and exports use the original. Copies you haven’t watched for a month are removed.
- Files upload when you send the message. A lost connection continues where it stopped.
- Drafts, the theme and panel sizes stay on each device. Everything else is shared.
- If `blender` is on the path, agents know they can use it.
- Community and export counts are off.

## Check a change

```sh
bun run --cwd apps/web lint
bun run --cwd apps/web typecheck
bun run --cwd apps/web test
bun run --cwd apps/web test:browser
```

The browser test needs Chrome. It uses a temporary library and stand-in agents.
