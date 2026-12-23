When a Mac runs out of space, open the Disk tab in any thread. You see which folders are big, down to three levels at once, and you can ask your agent about the ones you don't recognize.

## What you get

- A ring map and a list of the same folder. Click a sector or a row to go in, click the center to go up.
- Two kinds of marks: **To remove** and **To discuss**. Each tab adds up the size of its marks.
- A **To draft** button that puts the paths and sizes you want to discuss into the message you are writing. You decide when to send it.
- Search by name inside a folder, and keys for everything you do often: arrows, `D`, `Space` and `/`.
- Live sizes. The map follows file changes while it is open and catches up when you come back.

The plugin never deletes files. Marks are only a list.

## How it works

A native scanner on your Mac reads names and sizes, not file contents, and keeps an index in the plugin's own data folder. The plugin itself sends nothing over the network. Paths reach your agent only when you send a draft that has them.

## Requirements

- The BB server must run on a Mac with macOS 13 or later, Apple Silicon or Intel. The map shows the disk of that Mac.
- Folders that BB has no access to are counted as skipped. The plugin does not change macOS permissions.
- No account, no paid service and no compiler. The plugin includes prebuilt helpers, and their source is in the repository.
