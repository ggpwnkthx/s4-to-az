# s4-to-az

Server-side incremental copy from **MEGA S4** to **Azure Blob Storage**.

`s4-to-az` mirrors a MEGA S4 bucket into an Azure Blob container. The bytes
never travel through the machine that runs the app: Azure pulls every object
straight from S4 using presigned URLs, so a 60 TB sync costs you a few
kilobytes of network traffic on the syncing machine.

```mermaid
flowchart LR
    app["s4-to-az"]

    subgraph s4["MEGA S4 bucket"]
        obj["video.mp4<br/>(4 GiB)"]
    end

    subgraph azure["Azure Blob container"]
        put["Put Blob From URL<br/>(or block copies)"]
    end

    app -- "list objects (SigV4)" --> obj
    app -- "list blobs + metadata" --> put
    obj -- "presigned URL" --> put
```

- **Fast.** 64 concurrent Azure copy requests by default, whole-object copies
  for small files, block copies for large ones.
- **Safe to re-run.** Change detection lives in the blob metadata, so there is
  no state file. A second run copies 0 bytes.
- **Resumable.** Interrupted large copies reuse the blocks that Azure already
  staged.
- **Stateless.** Run it from any machine, any number of machines.

## Quick start

Requires [Bun](https://bun.sh) 1.4 or newer; prebuilt binaries for Linux,
macOS and Windows are attached to every GitHub release.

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
