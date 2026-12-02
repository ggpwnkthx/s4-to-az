/**
 * Encoding, naming and redaction helpers.
 *
 * Everything in this module is pure so it can be unit tested without touching
 * the network. Nothing here ever returns a secret or a full presigned URL.
 */

/**
 * Percent-encode an S3 object key for use inside a URL path.
 *
 * Each path segment is encoded separately so that `/` keeps its meaning as a
 * path separator while everything else is escaped. This matches what an
 * S3-compatible service expects when it parses the key back out.
 */
export function encodeKeyPath(key: string): string {
  return key
    .split("/")
    .map((segment) => encodeURIComponent(segment))
    .join("/");
}

/**
 * Decode a percent-encoded key path back into the original key.
 * Used by tests and by the mock S4 server.
 */
export function decodeKeyPath(path: string): string {
  return path
    .split("/")
    .map((segment) => decodeURIComponent(segment))
    .join("/");
}

/**
 * Strip the query string (and therefore the SigV4 signature) from a URL so it
 * can safely be written to a log file.
 */
export function redactUrl(url: string): string {
  const q = url.indexOf("?");
  if (q === -1) return url;
  return url.slice(0, q) + "?[redacted]";
}

/** Matches an absolute http(s) URL inside a larger string. */
const EMBEDDED_URL = /https?:\/\/[^\s"'<>\\]+/g;

/**
 * Strip the query string of every URL that appears anywhere in a string.
 *
 * Azure error messages embed the whole request (including the
 * `x-ms-copy-source` header with the presigned URL), so a plain
 * "starts with http" check would not be enough.
 */
export function redactUrls(text: string): string {
  return text.replace(EMBEDDED_URL, (match) => redactUrl(match));
}

/**
 * Remove secret values from an arbitrary string.
 * Used as a last line of defence before anything reaches stdout or the log.
 */
export function redactSecrets(text: string, secrets: Array<string | undefined>): string {
  let out = text;
  for (const secret of secrets) {
    if (!secret || secret.length < 4) continue;
    out = out.split(secret).join("[redacted]");
  }
  return out;
}

export interface NameValidation {
  ok: boolean;
  reason?: string;
}

/**
 * Validate a blob name against the Azure Blob naming rules that actually bite
 * in practice. The full name must be <= 1024 characters, path segments must
 * not be empty, must not end with a dot, must not contain a backslash and must
 * not contain control characters.
 *
 * We deliberately do not reject `?`, `#`, `%`, `+` or spaces: those are legal
 * in an Azure blob name and are URL-encoded on the wire.
 */
export function validateAzureBlobName(name: string): NameValidation {
  if (name.length === 0) {
    return { ok: false, reason: "blob name is empty" };
  }
  const byteLength = Buffer.byteLength(name, "utf8");
  if (byteLength > 1024) {
    return {
      ok: false,
      reason: `blob name is ${byteLength} bytes long, Azure allows at most 1024`,
    };
  }
  for (let i = 0; i < name.length; i++) {
    const code = name.charCodeAt(i);
    if (code < 0x20 || code === 0x7f) {
      return {
        ok: false,
        reason: `blob name contains a control character (0x${code.toString(16)})`,
      };
    }
  }
  if (name.includes("\\")) {
    return { ok: false, reason: "blob name contains a backslash" };
  }
  const segments = name.split("/");
  for (const segment of segments) {
    if (segment.length === 0) {
      return { ok: false, reason: "blob name contains an empty path segment" };
    }
    if (segment.endsWith(".")) {
      return {
        ok: false,
        reason: `path segment "${segment}" ends with a dot, which Azure rejects`,
      };
    }
  }
  return { ok: true };
}

/**
 * Azure container names: 3-63 characters, lowercase letters, numbers and
 * hyphens, must start and end with a letter or number, and may not contain two
 * consecutive hyphens. They also may not look like an IPv4 address.
 */
export function validateContainerName(name: string): NameValidation {
  if (name.length < 3 || name.length > 63) {
    return { ok: false, reason: "container name must be 3-63 characters long" };
  }
  if (!/^[a-z0-9][a-z0-9-]*[a-z0-9]$/.test(name)) {
    return {
      ok: false,
      reason:
        "container name must consist of lowercase letters, numbers and hyphens, and must start and end with a letter or number",
    };
  }
  if (name.includes("--")) {
    return { ok: false, reason: "container name may not contain two consecutive hyphens" };
  }
  if (/^\d+\.\d+\.\d+\.\d+$/.test(name)) {
    return { ok: false, reason: "container name may not be formatted as an IPv4 address" };
  }
  return { ok: true };
}

const CONTENT_TYPES: Record<string, string> = {
  ".txt": "text/plain",
  ".log": "text/plain",
  ".csv": "text/csv",
  ".tsv": "text/tab-separated-values",
  ".json": "application/json",
  ".jsonl": "application/x-ndjson",
  ".ndjson": "application/x-ndjson",
  ".xml": "application/xml",
  ".html": "text/html",
  ".htm": "text/html",
  ".css": "text/css",
  ".js": "text/javascript",
  ".mjs": "text/javascript",
  ".ts": "text/plain",
  ".md": "text/markdown",
  ".yaml": "application/yaml",
  ".yml": "application/yaml",
  ".pdf": "application/pdf",
  ".zip": "application/zip",
  ".gz": "application/gzip",
  ".tgz": "application/gzip",
  ".tar": "application/x-tar",
  ".bz2": "application/x-bzip2",
  ".7z": "application/x-7z-compressed",
  ".rar": "application/vnd.rar",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".png": "image/png",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".svg": "image/svg+xml",
  ".bmp": "image/bmp",
  ".tif": "image/tiff",
  ".tiff": "image/tiff",
  ".ico": "image/vnd.microsoft.icon",
  ".mp4": "video/mp4",
  ".m4v": "video/mp4",
  ".mov": "video/quicktime",
  ".mkv": "video/x-matroska",
  ".webm": "video/webm",
  ".avi": "video/x-msvideo",
  ".mp3": "audio/mpeg",
  ".flac": "audio/flac",
  ".wav": "audio/wav",
  ".m4a": "audio/mp4",
  ".ogg": "audio/ogg",
  ".srt": "application/x-subrip",
  ".vtt": "text/vtt",
  ".exe": "application/vnd.microsoft.portable-executable",
  ".dll": "application/vnd.microsoft.portable-executable",
  ".iso": "application/x-iso9660-image",
  ".bin": "application/octet-stream",
  ".dat": "application/octet-stream",
};

/**
 * Guess a Content-Type from a key's file extension. Falls back to
 * application/octet-stream.
 */
export function guessContentType(key: string): string {
  const slash = key.lastIndexOf("/");
  const name = slash === -1 ? key : key.slice(slash + 1);
  const dot = name.lastIndexOf(".");
  if (dot <= 0) return "application/octet-stream";
  const ext = name.slice(dot).toLowerCase();
  return CONTENT_TYPES[ext] ?? "application/octet-stream";
}

/**
 * Join a destination prefix and a key into a blob name. The prefix is
 * normalised so it never ends with a slash unless it is empty.
 */
export function blobNameForKey(key: string, destPrefix?: string): string {
  if (!destPrefix) return key;
  const prefix = destPrefix.endsWith("/") ? destPrefix.slice(0, -1) : destPrefix;
  return `${prefix}/${key}`;
}

/**
 * Normalise a destination prefix for use as a scope filter: either "" or a
 * string ending in "/".
 */
export function normalizeScopePrefix(prefix?: string): string {
  if (!prefix) return "";
  return prefix.endsWith("/") ? prefix : `${prefix}/`;
}
