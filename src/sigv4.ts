/**
 * AWS Signature Version 4.
 *
 * We sign the requests ourselves instead of using Bun's S3Client because Bun
 * signs with "UNSIGNED-PAYLOAD", while a strict S3 implementation (MEGA S4)
 * computes the SHA-256 of the request body. Both sides then derive a
 * different signature and the server answers "SignatureDoesNotMatch".
 *
 * Everything here is pure and testable. The test vectors in test/sigv4.test.ts
 * come from the AWS documentation.
 */

import { createHash, createHmac } from "node:crypto";

/** SHA-256 of the empty string: the payload hash of a request without a body. */
export const EMPTY_PAYLOAD_SHA256 =
  "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855";

/** The payload hash used when the body is not signed at all. */
export const UNSIGNED_PAYLOAD = "UNSIGNED-PAYLOAD";

export interface Credentials {
  accessKeyId: string;
  secretAccessKey: string;
  region: string;
  service?: string;
}

export interface SignOptions {
  method: string;
  /** The URL path, already percent encoded (each segment encoded once). */
  pathname: string;
  /** The origin, for example "https://examplebucket.s3.amazonaws.com". */
  origin: string;
  /** The host, including the port when it is not the default one. */
  host: string;
  query?: Record<string, string>;
  headers?: Record<string, string>;
  payloadHash?: string;
  /**
   * Send and sign the x-amz-content-sha256 header (default).
   *
   * The AWS SDK signs it; the examples in the AWS documentation do not. Both
   * are valid, the server rebuilds the canonical request from the list of
   * signed headers.
   */
  signPayloadHashHeader?: boolean;
  credentials: Credentials;
  /** The signing time. */
  date: Date;
}

/**
 * RFC 3986 percent encoding. encodeURIComponent leaves !'()* alone, but AWS
 * encodes them.
 */
export function uriEncode(value: string): string {
  return encodeURIComponent(value).replace(
    /[!'()*]/g,
    (character) => `%${character.charCodeAt(0).toString(16).toUpperCase()}`,
  );
}

/**
 * Percent encode an object key: every path segment is encoded, the
 * separators are not.
 */
export function encodePath(key: string): string {
  return key.split("/").map((segment) => uriEncode(segment)).join("/");
}

/**
 * The "YYYYMMDDTHHMMSSZ" stamp and the "YYYYMMDD" date of a moment.
 */
export function amzDate(date: Date): { stamp: string; date: string } {
  const stamp = date.toISOString().replace(/[:-]|\.\d{3}/g, "");
  return { stamp, date: stamp.slice(0, 8) };
}

export function sha256Hex(value: string): string {
  return createHash("sha256").update(value, "utf8").digest("hex");
}

function hmac(key: Buffer | string, value: string): Buffer {
  return createHmac("sha256", key).update(value, "utf8").digest();
}

/**
 * The canonical query string: sorted by name, percent encoded.
 */
export function canonicalQueryString(query: Record<string, string>): string {
  return Object.keys(query)
    .sort()
    .map((name) => `${uriEncode(name)}=${uriEncode(query[name] ?? "")}`)
    .join("&");
}

/**
 * The canonical headers and the list of signed header names.
 */
export function canonicalHeaders(
  headers: Record<string, string>,
): { canonical: string; signed: string } {
  const normalized = Object.entries(headers)
    .map(([name, value]) => [name.toLowerCase().trim(), String(value).trim().replace(/\s+/g, " ")] as const)
    .sort((a, b) => (a[0] < b[0] ? -1 : 1));
  return {
    canonical: normalized.map(([name, value]) => `${name}:${value}\n`).join(""),
    signed: normalized.map(([name]) => name).join(";"),
  };
}

/**
 * The canonical request.
 */
export function canonicalRequest(options: {
  method: string;
  pathname: string;
  query: Record<string, string>;
  headers: Record<string, string>;
  payloadHash: string;
}): string {
  const { canonical, signed } = canonicalHeaders(options.headers);
  return [
    options.method.toUpperCase(),
    options.pathname,
    canonicalQueryString(options.query),
    canonical,
    signed,
    options.payloadHash,
  ].join("\n");
}

/**
 * The credential scope: "<date>/<region>/<service>/aws4_request".
 */
export function credentialScope(
  credentials: Credentials,
  date: Date,
): { scope: string; dateStamp: string } {
  const { date: dateStamp } = amzDate(date);
  const service = credentials.service ?? "s3";
  return { scope: `${dateStamp}/${credentials.region}/${service}/aws4_request`, dateStamp };
}

/**
 * The signing key: HMAC chain over date, region and service.
 */
export function signingKey(
  credentials: Credentials,
  dateStamp: string,
): Buffer {
  const service = credentials.service ?? "s3";
  const kDate = hmac(`AWS4${credentials.secretAccessKey}`, dateStamp);
  const kRegion = hmac(kDate, credentials.region);
  const kService = hmac(kRegion, service);
  return hmac(kService, "aws4_request");
}

/**
 * The string to sign.
 */
export function stringToSign(stamp: string, scope: string, canonical: string): string {
  return ["AWS4-HMAC-SHA256", stamp, scope, sha256Hex(canonical)].join("\n");
}

/**
 * The signature of a canonical request.
 */
export function calculateSignature(
  canonical: string,
  credentials: Credentials,
  date: Date,
): string {
  const { stamp } = amzDate(date);
  const { scope, dateStamp } = credentialScope(credentials, date);
  const key = signingKey(credentials, dateStamp);
  return createHmac("sha256", key)
    .update(stringToSign(stamp, scope, canonical), "utf8")
    .digest("hex");
}

export interface SignedHeadersResult {
  /** The headers to send, including the Authorization header. */
  headers: Record<string, string>;
  /** The URL to send it to. */
  url: string;
}

/**
 * Sign a request with the Authorization header (header authentication).
 */
export function signRequest(options: SignOptions): SignedHeadersResult {
  const payloadHash = options.payloadHash ?? EMPTY_PAYLOAD_SHA256;
  const { stamp } = amzDate(options.date);
  const { scope } = credentialScope(options.credentials, options.date);

  const headers: Record<string, string> = {
    ...options.headers,
    host: options.host,
    "x-amz-date": stamp,
  };
  if (options.signPayloadHashHeader !== false) {
    headers["x-amz-content-sha256"] = payloadHash;
  }

  const canonical = canonicalRequest({
    method: options.method,
    pathname: options.pathname,
    query: options.query ?? {},
    headers,
    payloadHash,
  });
  const { signed } = canonicalHeaders(headers);
  const signature = calculateSignature(canonical, options.credentials, options.date);

  headers.authorization =
    `AWS4-HMAC-SHA256 Credential=${options.credentials.accessKeyId}/${scope}, ` +
    `SignedHeaders=${signed}, Signature=${signature}`;

  const query = options.query ?? {};
  const url =
    `${options.origin}${options.pathname}` +
    (Object.keys(query).length > 0 ? `?${canonicalQueryString(query)}` : "");

  return { headers, url };
}

export interface PresignResult {
  url: string;
  /** When the URL stops working. */
  expiresAt: number;
}

/**
 * Create a presigned URL (query authentication).
 */
export function presignUrl(
  options: SignOptions & { expiresInSeconds: number },
): PresignResult {
  // A presigned URL is fetched by somebody else (Azure), so the body cannot
  // be hashed at signing time. "UNSIGNED-PAYLOAD" is what the AWS SDK uses
  // and what MEGA S4 expects.
  const payloadHash = options.payloadHash ?? UNSIGNED_PAYLOAD;
  const { stamp } = amzDate(options.date);
  const { scope } = credentialScope(options.credentials, options.date);

  const query: Record<string, string> = {
    ...(options.query ?? {}),
    "X-Amz-Algorithm": "AWS4-HMAC-SHA256",
    // The payload hash is not part of a query string otherwise, so the server
    // has to be told which one was signed. MEGA S4 rejects the URL when this
    // is missing or does not match.
    "X-Amz-Content-Sha256": payloadHash,
    "X-Amz-Credential": `${options.credentials.accessKeyId}/${scope}`,
    "X-Amz-Date": stamp,
    "X-Amz-Expires": String(options.expiresInSeconds),
    "X-Amz-SignedHeaders": "host",
  };

  const canonical = canonicalRequest({
    method: options.method,
    pathname: options.pathname,
    query,
    headers: { host: options.host },
    payloadHash,
  });
  const signature = calculateSignature(canonical, options.credentials, options.date);
  query["X-Amz-Signature"] = signature;

  const url = `${options.origin}${options.pathname}?${canonicalQueryString(query)}`;
  return { url, expiresAt: options.date.getTime() + options.expiresInSeconds * 1000 };
}
