# Stream Grid

An Electron app for watching several Twitch streams at once, arranged in a configurable grid.
A separate Controls window manages what plays where, saved layouts (profiles), pinned and
recent channels, and scheduled auto-loads.

## Download

Get the latest version from the
[Releases page](https://github.com/betrayed-by-goats/stream-grid/releases).

### Windows

- **`Stream-Grid-<version>-x64-setup.exe`**: installer (Start menu shortcut, uninstaller).
- **`Stream-Grid-<version>-x64-portable.exe`**: a single file you can run from anywhere, no install.

The app isn't code-signed (signing certificates cost money and display the owner's legal
name), so Windows SmartScreen will say "Windows protected your PC" the first time. Click
**More info**, then **Run anyway**.

### Linux

Download `Stream-Grid-<version>-x86_64.AppImage`, then:

```bash
chmod +x Stream-Grid-*.AppImage
./Stream-Grid-*.AppImage
```

That's the whole app in one file; nothing to install. Tools like Gear Lever or AppImageLauncher
can add it to your application menu.

- If it doesn't start and mentions FUSE, install your distro's FUSE 2 package (e.g.
  `libfuse2` on Ubuntu/Debian, `fuse-libs` on Fedora).
- On Ubuntu 24.04 and newer, if it exits with a sandbox error, run it with `--no-sandbox`
  (Ubuntu restricts the kernel feature Chromium's sandbox uses for downloaded apps).

## Running from source

Needs **Node.js** and **npm**:

```bash
npm install
npm start
```

## Setup

### Live/offline status (optional)

Live icons, go-live notifications and schedule catch-up need to ask Twitch who's live. Open
**Settings → Twitch: live status & notifications** and click **Connect with Twitch**: your
browser opens Twitch's own approval page, you click **Authorize**, and that's it. The app
requests no permissions; it can only read public stream info, not post, follow or change
anything. You can disconnect in Settings, or remove the app from Twitch under
Settings → Connections.

Alternatively, under **Advanced: use your own API keys instead**, you can register your own
application in the [Twitch developer console](https://dev.twitch.tv/console/apps/create) and
paste its Client ID and Client Secret. A connected account takes priority over API keys.

Sign-ins and keys are stored in `credentials.json` in the app's data folder, encrypted with
your system keyring when one is available.

Without them, the app still works. Panels just won't show the live/offline indicator, and
late schedules won't auto-catch-up (see below).

When running from source, you can instead put the keys in a `.env` file in the project folder
(see `.env.example`). Keys saved in Settings take priority over `.env`.

## Run

```bash
npm start
```

To run with a completely separate setup (its own library, settings, extensions and Twitch
login), pass a profile name. Each name gets its own data folder; `start:demo` is a shortcut
for a profile called `demo`:

```bash
npm run start:demo          # same as: npx electron . --profile=demo
```

This opens a Controls window and a Grid window. The Controls window's **Help** tab has a built-in
usage guide, troubleshooting tips and a "Copy system info" button for bug reports. Load a panel by typing into its row in the
Controls window and pressing Enter or clicking Load. Accepted input:

- A channel name, e.g. `shroud`
- A channel URL, e.g. `https://www.twitch.tv/shroud`
- A VOD URL, e.g. `https://www.twitch.tv/videos/123456789`
- `chat:<channel>` (or a popout chat URL) to show just that channel's chat

## Panel details

Click the **▸** arrow at the start of a panel in the Grid tab to show a second line with
whether the channel is live, its uptime, viewer count and game (hover for the stream title),
plus its speed-dial number or a **+ Speed dial** button that adds it to the first free slot.
Live details need the Twitch connection (see Setup). To have every panel's line open, turn on
Settings → Panel list → "Expand stream details by default".

## Chat

Each panel row in Controls has a chat button with four options:

- **Show/hide in panel**: expands or collapses Twitch's chat inside that panel. Twitch only allows
  this when the panel is wide enough (roughly 920px or more); smaller panels show a notice instead.
- **Open in panel…**: loads the channel's popout chat into another panel.
- **Window**: opens the chat in its own window (optionally kept on top, see Settings).
- **Browser**: opens the chat in your default browser.

Chat panels and chat windows share the panels' Twitch login, so you can log in once and chat
anywhere in the app.

## Keyboard shortcuts

| Keys | Action |
|---|---|
| `Ctrl+Shift+M`, then `1`–`9` | Mute / unmute that panel |
| `Ctrl+Shift+M`, then `A` | Mute all (or unmute all, if everything is muted) |
| `Ctrl+Shift+F` | Toggle fullscreen for the grid |
| `Ctrl+Shift+S`, then two of `1`–`9` | Swap those two panels |
| `Ctrl+Shift+P`, then `1`–`9` | Load that saved profile |
| `Ctrl+Shift+C`, then speed-dial number, then panel number | Load a speed-dial channel into a panel |
| `Ctrl+Shift+N` | Briefly show each panel's number |
| `Esc` | Cancel a started shortcut |

Prefer `Ctrl+Alt`? Choose it under Settings → Keyboard shortcuts → Shortcut keys (on Windows,
`Ctrl+Alt` doubles as `AltGr` on many keyboard layouts, which is why `Ctrl+Shift` is the default).

Shortcuts work whenever one of the app's windows is focused, including while clicked into a
panel (not while another app is focused). Panel numbers appear on the grid while a shortcut
is waiting for them, and an unfinished shortcut cancels itself after 2 seconds. In the
Controls window they act on the grid selected at the top. They can be turned off in Settings.

## Extensions (7TV and others)

Settings → Extensions installs **7TV** in one click, downloading the current version from the
Chrome Web Store (7TV's GitHub releases stopped at an old v3.1.6 with known chat bugs).
**Update 7TV** re-downloads the latest version. Other
Chrome extensions can be added from their unzipped folder (the one containing
`manifest.json`). Extensions run in every panel and chat window. Electron supports most
extensions that modify pages, but not every Chrome extension feature, so some may only partly
work. Installed extensions live in `extensions/` inside the user-data folder.

## Profiles

A profile saves a grid's layout plus what's loaded in each panel (with its volume and mute
state). In the Grid tab's Profiles panel:

- **Save Current** saves the grid as a new profile.
- **Load** switches the grid to it; **`Ctrl+Shift+P` then its number** does the same from the
  keyboard (the first nine profiles are numbered).
- **Update** overwrites a profile with the current grid.
- **★** makes it the startup profile: the app opens with it instead of an empty 2x2 grid.

## Speed dial

The **Speed dial** tab (next to Pinned and Recent) has nine numbered slots. Type a channel
into a slot, then press **`Ctrl+Shift+C`**, the slot's number, then a panel number to load it
there. The grid shows your speed-dial list, then the panel numbers, while it waits. Each slot
also has a **Load…** button.

## Go-live notifications

Click the bell next to a channel in the **Pinned** list to get a desktop notification when it
goes live. Clicking the notification brings up Controls and asks which panel to load it into.
Needs the Twitch API keys (see Setup); live status is checked once a minute, so a notification
can arrive up to about a minute after a stream starts. Turn all notifications on or off, or
send a test one, in Settings.

## Schedules

The Schedules tab loads a channel into the primary grid at a set time on chosen days, in your
computer's local time zone. If the app wasn't running at that time, a schedule still fires when the
app next checks, as long as that's within 60 minutes. After that, it only fires if the
channel is confirmed live, which needs the Twitch credentials above.

## Making a release

Releases are built by GitHub Actions (`.github/workflows/build.yml`) on Windows and Linux:

1. Set `"version"` in `package.json` (e.g. `0.2.0`) and commit it.
2. Tag that commit with the same version and push the tag:
   ```bash
   git tag v0.2.0
   git push origin v0.2.0
   ```
3. When the workflow finishes, a **draft** release with the Windows `.exe` files and the Linux
   AppImage appears on the Releases page. Review it, edit the notes if you like, and publish.

To test a build without releasing, run the workflow manually from the Actions tab
(Build → Run workflow); the files are then downloadable from that run's page.

## Building the AppImage locally

```bash
npm install
npm run dist:linux
```

The result is `dist/Stream-Grid-<version>-x86_64.AppImage`. Packaging is configured in the
`build` section of `package.json` (electron-builder); the app icon is `build/icon.svg`
(rendered to `build/icon.png`). The packaged app uses the same data folder as running from
source, so settings and profiles carry over.

## Settings

The Controls window's Settings tab has:

- **Default video quality**: the quality each panel starts at. Lower quality saves a lot of
  bandwidth and CPU when running many panels.
- **Automatic panel reload**: reloads each panel every N hours to release the memory long-running
  stream pages build up.
- **Twitch API (live status)**: API keys for live/offline indicators (see Setup).
- **Extensions**: see above.
- **Chat windows**: keep chat windows on top of other windows.
- **Cache limit**: caps the on-disk browser cache (fully applies after a restart).
- **Hardware video decoding status**: shows whether your GPU decodes H.264, the codec Twitch uses.
  If it shows "CPU", your video driver is missing H.264 support. On Fedora, with RPM Fusion
  enabled: `sudo dnf swap mesa-va-drivers mesa-va-drivers-freeworld`.

Settings are stored in `settings.json` in Electron's user-data folder
(`~/.config/stream-grid-electron` on Linux).

## For maintainers and forks: the public Twitch application

"Connect with Twitch" uses one Twitch application registered by the project, whose **Client
ID** is set as `PUBLIC_CLIENT_ID` in `src/providers/twitch.js` (empty = the button is
unavailable and only API keys work). A public client's ID is meant to be included in apps;
it has no secret. To register one:

1. Log in to the [Twitch developer console](https://dev.twitch.tv/console/apps/create)
   (two-factor authentication must be enabled on the account).
2. Register an application: a unique name (shown to users when they authorize), OAuth
   Redirect URL `http://localhost` (required by the form, not used by this flow), Category
   "Application Integration", and Client Type **Public**.
3. Copy its Client ID into `PUBLIC_CLIENT_ID`.

## Adding other streaming sites

Site-specific code lives in [`src/providers/`](src/providers/). See
[`src/providers/README.md`](src/providers/README.md) for the provider interface and a worked
example of adding a new site.

## AI disclosure

**Made with AI assistance:** this project would not be possible without the use of AI
assistance (Claude, by Anthropic). Commits made this way are marked with a
`Co-Authored-By: Claude` line.

## License

[MIT](LICENSE) © betrayed-by-goats. Third-party credits are in [CREDITS.md](CREDITS.md).

## Credits

Icons are from [Lucide](https://lucide.dev) (ISC license). See [CREDITS.md](CREDITS.md).

## Project layout

| Path | What it is |
|---|---|
| `main.js` | Electron main process: windows, grid/layout state, library, schedules, IPC |
| `src/providers/` | One module per streaming site, plus the registry (`index.js`) |
| `src/env.js` | Reads `.env` (optional API key fallback when running from source) |
| `src/credentials.js` | Encrypted storage for API keys entered in Settings |
| `src/settings.js` | Settings defaults, validation and storage |
| `src/extensions.js` | Loads, installs and removes browser extensions |
| `src/hotkeys.js` | Keyboard shortcut sequences |
| `grid/` | Grid window: one `<webview>` per panel, plus the preload that runs inside each panel's page |
| `controls/` | Controls window UI |
