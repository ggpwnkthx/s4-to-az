# s4-to-az

Server-side incremental copy from **MEGA S4** to **Azure Blob Storage** — with
**no data transfer through the host that runs it**.

`s4-to-az` mirrors an S4 bucket into an Azure Blob container by handing Azure a
presigned URL per object and letting Azure fetch the bytes itself. The machine
you run it on only issues control requests: it lists both sides, signs URLs and
tells Azure what to copy. Object data never passes through it — not over the
network, not through memory, not onto its disk.

**A 60 TB sync costs the host a few kilobytes of traffic.** You can run it from
a laptop, a throttled VM, a container with 64 MB of RAM, or five machines at
once — none of them ever see a single byte of your objects.

```mermaid
flowchart LR
    app["s4-to-az<br/>(control plane only)"]

    subgraph s4["MEGA S4 bucket"]
        obj["video.mp4<br/>(4 GiB)"]
    end

    subgraph azure["Azure Blob container"]
        put["Put Blob From URL<br/>(or block copies)"]
    end

    app -- "list objects (SigV4)" --> obj
    app -- "list blobs + metadata" --> put
    obj == "the bytes: presigned URL,<br/>pulled by Azure" ==> put
```

## What crosses the host, and what doesn't

| Crosses the host | Never crosses the host |
|---|---|
| Object and blob listings (keys, sizes, ETags) | Object contents |
| Presigned URLs and copy instructions | Block data of large objects |
| Progress, summaries and NDJSON logs | Anything a `Range` request would return |

No staging disk, no upload bandwidth, no object data in memory, and nothing to
leak from the machine that runs the sync.

## Why it stays cheap to re-run

- **Safe to re-run.** Change detection lives in the blob metadata, so there is
  no state file. A second run copies 0 bytes.
- **Resumable.** Interrupted large copies reuse the blocks that Azure already
  staged — the host never re-reads them either.
- **Stateless.** Run it from any machine, any number of machines.
- **Fast.** 64 concurrent Azure copy requests by default, whole-object copies
  for small files, block copies for large ones.

## Install

Every release ships a self-contained binary. Both lines below detect the OS and
the CPU architecture, then fetch the **latest** release — no version to pin, no
installer, nothing else to install.

**Linux and macOS** (x86-64 and arm64)

```bash
curl -fL -o s4-to-az "https://github.com/ggpwnkthx/s4-to-az/releases/latest/download/s4-to-az-$(uname -s | sed 's/Darwin/macos/;s/Linux/linux/')-$(uname -m | sed 's/x86_64/x64/;s/aarch64/arm64/')" && chmod +x s4-to-az
```

**Windows** (PowerShell, x86-64 and arm64)

```powershell
curl.exe -fL -o s4-to-az.exe "https://github.com/ggpwnkthx/s4-to-az/releases/latest/download/s4-to-az-windows-$(if ($env:PROCESSOR_ARCHITECTURE -eq 'ARM64') { 'arm64' } else { 'x64' }).exe"
```

`curl.exe` ships with Windows 10 1803 and newer (`curl` without the `.exe` is
an alias for `Invoke-WebRequest` in Windows PowerShell 5.1, hence the suffix).
On an older or hardened system without it, use `Invoke-WebRequest` instead:

```powershell
Invoke-WebRequest -Uri "https://github.com/ggpwnkthx/s4-to-az/releases/latest/download/s4-to-az-windows-$(if ($env:PROCESSOR_ARCHITECTURE -eq 'ARM64') { 'arm64' } else { 'x64' }).exe" -OutFile s4-to-az.exe
```

`uname -m` reports `x86_64` on Intel and `arm64` (macOS) or `aarch64` (Linux)
on ARM; the `sed` calls map those onto the asset names. On an unsupported
architecture `curl -f` fails on the 404 instead of writing a bogus file.

The same release publishes a `SHA256SUMS` file next to the binaries. They are
**not code signed**: macOS needs a Gatekeeper exception
(`xattr -d com.apple.quarantine s4-to-az`) and Windows SmartScreen warns on
first run.

## Quick start

Building from source requires [Bun](https://bun.sh) 1.4 or newer; the commands
are the same once `s4-to-az` is on your `PATH`, however you installed it.

```bash
bun install
bun run build                     # produces dist/s4-to-az

s4-to-az init                     # write a config file interactively
s4-to-az doctor --profile prod    # check credentials and the copy path
s4-to-az plan   --profile prod    # show what would change
s4-to-az sync   --profile prod    # copy the changed objects
```

## Documentation

| Page | What it covers |
|---|---|
| [How it works](docs/how-it-works.md) | The pipeline, change detection, large-object copies, retries, key and blob names |
| [Setup](docs/setup.md) | Building, releases, MEGA S4 credentials and signing, the Azure storage account |
| [Usage](docs/usage.md) | Commands, the config file, profiles, every option, common workflows |
| [Operations](docs/operations.md) | Progress and output, exit codes, deletion safeguards, troubleshooting |
| [Development](docs/development.md) | Tests, project layout, dependencies |

## License

MIT
