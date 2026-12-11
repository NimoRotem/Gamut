# Workspace confinement

How the host keeps its own file operations inside an agent's workspace.
Code: `src/shared/lib/workspace-confinement/`, used by
`src/shared/lib/agent-actor/local-file-ops.ts`.

## The problem

An agent's workspace is a folder on this machine, mounted into the agent's
container. The agent owns it: it can create a link there that points anywhere
on the machine, and it runs while the host reads and writes the same folder.

A Node file call takes a path. Checking the path first (`realpath`, `lstat`)
does not help, because the agent can swap a folder for a link between the
check and the call. So the host does not go by path.

## The rule

Host code reads and writes workspace files through `LocalFileOps`
(`actor.files`, `store.files`), never with `fs` on a path under the workspace.
`LocalFileOps` is where confinement happens; a direct `fs` call has none.

What a caller sees:

| Situation | `getDoc`, `stat`, `list` | `read`, `open`, `readSized`, `resolve` | Writes |
|---|---|---|---|
| A link whose target stays inside the workspace | Followed | Followed | Followed for the folders on the way. A link at the file's own name is replaced by a write, removed by a delete, followed by an append |
| A link that leaves the workspace | Nothing there | `outside-workspace` | `outside-workspace`; nothing outside is touched |
| An absolute link, wherever it points | Nothing there | `outside-workspace` | `outside-workspace` |

An agent sees its workspace as `/workspace`, so an absolute link it makes
never meant a path on this machine.

## How it works

The workspace root is opened once and held (`held-roots.ts`). It is the one
path opened by name, and it is not the agent's to change: it is where the
workspace is mounted from.

- **A read** is opened beneath the held root by a call the kernel refuses if
  the path leaves that folder by any means (`open-beneath.ts`).
- **A write** first gets the file's folder the same way and holds it, then
  creates, renames or removes one name inside it (`held-folder.ts`). Once a
  folder is held its name no longer matters: swapping the name for a link
  redirects nothing.

Node offers none of these calls (`openat`, `openat2`, `mkdirat`, `unlinkat`,
`renameat`). They are reached through koffi, which the desktop app already
ships for its Swift bridges (`native-calls.ts`). Every call runs on a worker
thread, so a disk that stalls does not stall the server.

Windows has the same building blocks in `ntdll` (`native-calls-windows.ts`):
`NtCreateFile` opens a name relative to a held folder handle, and
`OBJ_DONT_REPARSE` refuses any junction or symbolic link on the way, as
macOS's `O_NOFOLLOW_ANY` does. A Windows handle is handed to Node's own C
runtime with `uv_open_osfhandle`, which Node and Electron export for native
addons, so the shared code reads, writes and closes it with `fs` as on the
other platforms. Open flags therefore come from `OPEN` (`native-calls.ts`),
which adds the three Node does not define on Windows; they are only ever
passed to these calls, never to `fs`.

### Tiers

Chosen once per process, the first time a workspace file is touched
(`tier.ts`), by asking the kernel for something it must refuse. A kernel that
does not know a flag may ignore it, so a call that succeeds proves nothing;
only the refusal does.

| Tier | Where | How a path is opened |
|---|---|---|
| `kernel` | Linux 5.6+ where `openat2` is allowed; macOS 15.4+ | One call: `openat2` with `RESOLVE_BENEATH`, or `openat` with `O_RESOLVE_BENEATH` |
| `walk` | Older Linux, or `openat2` blocked by a container; older macOS; Windows | One folder at a time from the held root, each step one name with links refused. A link met on the way is read and followed by hand. On macOS and Windows a path with no link in it is first tried in one call (`O_NOFOLLOW_ANY`, `OBJ_DONT_REPARSE`), when that flag has been proven on this machine |
| `path` | koffi failed to load; a Windows whose calls fail the startup test | By path, after a check of where the path really leads. A planted link that leaves the workspace is refused; one swapped in between the check and the call is not |

Both confined tiers give the same answers. `walk` costs one call per folder in
the path where `kernel` costs one.

`path` gives those answers too for a link that is there when the call starts.
Each `LocalFileOps` method asks for the real location of its path, or of the
nearest folder that exists, and refuses one outside the root's real location
(`leadsOutside`). A write, a delete and a copy check the file's folder, since
they replace or remove a link at the file's own name and never go through it;
a name directly under the root is not checked at all. It is a check before
the call, so it does not hold against an agent that swaps a link in between
the two. On Windows that is the fallback when the Windows calls do not work.

Anything short of `kernel` is logged at startup and reported through
`captureException` (tag `service: workspace-confinement`), except `walk` on
Windows with its one-call shortcut, which is the best Windows has. `path`
anywhere means the native calls did not load, or on Windows failed the
startup test (`proveWindowsCalls` in `tier.ts`), and the app is running on the
check alone: treat that report as a bug.

On Windows a junction's target is always absolute, so the walk refuses a
junction wherever it points, as it refuses any absolute link. A relative
symbolic link that stays inside is followed. A link WSL made for Linux is read
and followed by hand like any other, under the same rules. Any other reparse
point (a cloud-file placeholder, a deduplicated file) is refused too: the
one-call open cannot tell it from a link.

Local-folder drives (`LocalMountableVolume`) pass `{ confinement: 'path' }`:
a folder a person picked is not an agent's workspace and has its own link
rule.

## Working on it

- **A returned descriptor is yours to close.** The native calls return bare
  numbers that nothing cleans up. A number is reused as soon as it is closed,
  so closing one twice, or while something still uses it, points that use at
  another file. `FdFile` and `withHeldRoot` exist to own them; the test
  suites count open descriptors before and after.
- **Calls made side by side on one descriptor are all waited for before it is
  closed**, the failed ones included. `Promise.all` gives up at the first
  failure and leaves the rest running, and they then land in whichever folder
  got the number next. Use `settleAll` (`settle-all.ts`); `FdFile` does the
  same for a close that arrives while a read is under way.
- **A failed call's error number is read first thing in its callback**, and a
  number the system does not define is not believed: the call is made again
  (`native-calls.ts`). macOS has been seen to answer that way.
- **On network storage, a look at a handle can fail with `ESTALE`, and the
  operation is made once more** (`stale-handle.ts`). A cloud workspace is
  written by the agent's machine while the host reads it. When the agent
  replaces a file, the host still knows the name as the old file for a few
  seconds, and the storage answers "stale" for it. A call that names a path
  never shows this, because the kernel looks the name up again by itself. An
  open beneath the held root followed by a look at what was opened gets no
  such help. So `LocalFileOps.inRoot` runs its operation a second time, and
  whatever looks at an opened file does so inside that operation. A write is
  made again only while nothing of it is under way. Node has no name for this
  error: `fs.fstat` fails with `code: 'Unknown system error -116'`, so it is
  recognised by number (`isStaleHandle`). An `ESTALE` that happens twice is
  thrown, never answered as "nothing there".
- **Windows has its own suite**, `local-file-ops.windows-links.test.ts`:
  junctions and symbolic links through every method, on `walk` and `path`,
  and a folder swapped for a junction mid-write on `walk`. It runs on a
  Windows runner (`.github/workflows/windows-workspace-files.yml`) and, on the
  `path` tier forced, everywhere else.
- **Tests run every case on each tier.** `forceWorkspaceConfinementTierForTests`
  lowers the tier (`walk`, and `walk` with the one-call shortcuts dropped), so
  the older path is exercised on a current machine.
- **A test that fakes or wraps Node's `fs`** sees none of these calls, and a
  fake filesystem has nothing for a native call to open. Such a test says so
  with a helper from `workspace-confinement/testing.ts` and runs on the `path`
  tier with its link check off, since the check's own `realpath` calls would
  meet the fake. What it pins must be code above `LocalFileOps`.
- **The perf suite counts these calls.** They report to a storage observer
  (`storage-observer.ts`) under the name of the `fs` call that does the same
  job, and `perf/nfs-shim.ts` counts and delays them like any other. A new
  native call needs a name there, or a reason in a comment for having none.
- **New operations take a held folder and one name.** A helper that takes a
  path under the workspace and calls `fs` on it reopens the hole.
