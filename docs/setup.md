# Setup

## Requirements and build

Requirements: [Bun](https://bun.sh) 1.4 or newer.

```bash
bun install
bun run build          # produces dist/s4-to-az (single binary)
```

## Prebuilt binaries

`.github/workflows/build.yml` cross-compiles a self-contained binary for every
supported platform on each push (Bun compiles any target from any host, so one
Linux runner is enough). When `typecheck`, `test` and every `build` job are
green on `main`, the `release` job tags the commit that was built with
`v<version>` taken from `package.json` and publishes the binaries as a GitHub
release with a `SHA256SUMS` file. Bump the version in `package.json` to cut the
next release; if that tag already exists on another commit the run does
nothing. Pushing a `v*` tag by hand still works and releases exactly that tag:

| Asset | Platform |
|---|---|
| `s4-to-az-linux-x64` | Linux x86-64 |
| `s4-to-az-linux-arm64` | Linux arm64 |
| `s4-to-az-macos-arm64` | macOS Apple silicon |
| `s4-to-az-macos-x64` | macOS Intel |
| `s4-to-az-windows-x64.exe` | Windows x86-64 |
| `s4-to-az-windows-arm64.exe` | Windows arm64 |

The binaries are **not code signed**: macOS needs a Gatekeeper exception
(`xattr -d com.apple.quarantine s4-to-az-macos-arm64`) and Windows SmartScreen
warns on first run. Build from source with `bun run build` to avoid that.

## MEGA S4 credentials

In the MEGA S4 console create an access key (key id + secret). The endpoint
looks like `https://s3.<region>.s4.mega.io`:

| Region | Endpoint |
|---|---|
| Global gateway | `https://s3.g.megas4.com` |
| Amsterdam | `https://s3.eu-central-1.s4.mega.io` |
| Luxembourg | `https://s3.eu-central-2.s4.mega.io` |
| Canada Central | `https://s3.ca-central-1.s4.mega.io` |
| Canada West | `https://s3.ca-west-1.s4.mega.io` |

**The region must match the endpoint.** `--s4-region` is part of the signature,
so `ca-central-1` with an Amsterdam endpoint produces
`SignatureDoesNotMatch`.

**The bucket is addressed in the host name** by default
(`https://eclatech.s3.g.megas4.com/key`). MEGA also accepts the path style
(`https://s3.g.megas4.com/eclatech/key`); use `--s4-style path` for that.
An endpoint that is an IP address always uses the path style.

### Why the signing is done by hand

`s4-to-az` signs its own SigV4 requests instead of using Bun's `S3Client`.
Bun signs with `UNSIGNED-PAYLOAD`, while MEGA computes the SHA-256 of the
request body - the two sides then derive different signatures and S4 answers
`SignatureDoesNotMatch`. Our signer produces byte-identical signatures to the
AWS SDK (which is what the AWS CLI and every other S3 tool use); this is
verified by `test/sigv4.test.ts`.

There is one asymmetry to know about, because it bites:

| Request | Payload hash | Why |
|---|---|---|
| Listing (header auth) | SHA-256 of the empty body | The hash is sent in a header, so the server can check it |
| Presigned URL (query auth) | `UNSIGNED-PAYLOAD` | Nobody can hash the body of a URL that Azure fetches, so the hash has to be stated in the URL |

A presigned URL therefore carries `X-Amz-Content-Sha256=UNSIGNED-PAYLOAD` in
its query string. If a server rejects the URL, `s4-to-az` tries the other form
and remembers what worked.

## Azure storage account

Create a storage account and a container. Use the **account key** connection
string (`AccountName=...;AccountKey=...`). Shared-key authentication is
required: the app signs its own requests.

> **Region hint.** Azure pulls the data from S4, so the latency of the copy is
> the latency between the two clouds. Put the storage account in **West Europe**
> when the source is S4's Amsterdam endpoint (`eu-central-1`), in
> **Canada Central** for `ca-central-1`, and in **Canada West** for
> `ca-west-1`. Same-region pairs keep the transfer fast and cheap.
