# Disk Map

A BB plugin for macOS. It adds a **Disk** tab to the right panel of a thread, with a map of what takes up space on your Mac. Mark files and folders as you go, then send the ones you're unsure about to the thread's draft and ask your agent. The plugin never deletes anything.

![The map scans a folder, you mark what you don't recognize, the agent checks the list and removes what you agree to, and the map shows 12 GiB less](screenshots/demo.gif)

*Recorded on a made-up folder with a scripted agent. The recording ran in a sandbox without live updates, so the map is refreshed by hand; normally it updates by itself.*

## Install

```sh
bb plugin install https://github.com/malakhov-dmitrii/bb-plugin-disk-map
```

You need BB 0.52 or later, with its server running on a Mac (macOS 13 or later, Apple Silicon or Intel). You don't need Xcode or a compiler.

Open a thread, choose the **Disk** tab, and pick the whole Mac, your home folder, Downloads, an external volume or any path. The map shows the disk of the Mac that runs the BB server, even in threads that work on another machine.

## Keys

| Key | Action |
| --- | --- |
| ↑ ↓ | Move the selection |
| → or Enter | Open the folder |
| ← or Backspace | Go up one level |
| D | Mark to remove |
| Space | Mark to discuss |
| / and Esc | Open and close the search in this folder |
| Shift + click on Refresh | Rescan the whole map from scratch |

D is the physical key, so it also works on non-Latin keyboard layouts. Press the same key again to take a mark off. Marks are kept in the BB client and shared by all threads.

**To draft** on the To discuss tab adds the marked paths and sizes to the message you're writing. It doesn't send the message.

## How it works

- A native scanner reads names and sizes with `getattrlistbulk`. It never opens your files.
- Sizes are allocated blocks. A file with several hard links counts once. APFS clones and snapshots mean that deleting something may free less space than the map shows.
- The scan becomes an index in the plugin's own data folder on your Mac. The index holds names and sizes, and BB deletes it when you remove the plugin.
- FSEvents reports changes, so the open map stays up to date without a new scan. A minute after you close the panel, the helpers stop. The next time you open it, the plugin replays what changed.
- "Whole Mac" skips `/Volumes`. Open external volumes separately.
- **Skipped** counts what could not be read: cloud files that aren't downloaded, mount points and folders BB has no access to. The plugin doesn't change macOS permissions.
- While a map is open, the scanner can use up to about 700 MiB of memory. It quits when macOS runs low.

## The binaries

`bin/` holds four small helpers built from the C and C++ sources in this repository. They are committed because BB doesn't run install scripts for plugins. To build them yourself, install the Xcode Command Line Tools and run `npm run native`.

## Development

You need Node 22.18 or later and the Xcode Command Line Tools.

```sh
npm install
npm run build   # helpers and the plugin bundle
npm run check
npm test
bb plugin install .
```

After a change, run `npm run build` and `bb plugin reload disk-map`.

## License

MIT
