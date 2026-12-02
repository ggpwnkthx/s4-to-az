/**
 * The S4 client: addressing styles, URL construction and listing.
 */

import { describe, expect, test } from "bun:test";
import { S4, decodeXmlEntities, parseListResult } from "../src/s4.ts";

const CREDENTIALS = {
  accessKeyId: "AKIDEXAMPLE",
  secretAccessKey: "SECRET",
  region: "ca-central-1",
};

function client(style: "path" | "virtual", bucket = "eclatech"): S4 {
  return new S4({
    endpoint: "https://s3.g.megas4.com",
    region: CREDENTIALS.region,
    bucket,
    accessKeyId: CREDENTIALS.accessKeyId,
    secretAccessKey: CREDENTIALS.secretAccessKey,
    style,
  });
}

describe("addressing styles", () => {
  test("the virtual style puts the bucket in the host", () => {
    const s4 = client("virtual");
    expect(s4.endpointHost).toBe("eclatech.s3.g.megas4.com");
    const url = new URL(s4.presignGet("videos/clip.mp4", 600).url);
    expect(url.host).toBe("eclatech.s3.g.megas4.com");
    expect(url.pathname).toBe("/videos/clip.mp4");
  });

  test("the path style puts the bucket in the path", () => {
    const s4 = client("path");
    expect(s4.endpointHost).toBe("s3.g.megas4.com");
    const url = new URL(s4.presignGet("videos/clip.mp4", 600).url);
    expect(url.host).toBe("s3.g.megas4.com");
    expect(url.pathname).toBe("/eclatech/videos/clip.mp4");
  });

  test("an endpoint that already has the bucket is left alone", () => {
    const s4 = new S4({
      endpoint: "https://eclatech.s3.g.megas4.com",
      region: CREDENTIALS.region,
      bucket: "eclatech",
      accessKeyId: CREDENTIALS.accessKeyId,
      secretAccessKey: CREDENTIALS.secretAccessKey,
    });
    expect(s4.endpointHost).toBe("eclatech.s3.g.megas4.com");
    expect(new URL(s4.presignGet("a.txt", 600).url).pathname).toBe("/a.txt");
  });

  test("an IP endpoint always uses the path style", () => {
    const s4 = new S4({
      endpoint: "https://127.0.0.1:9000",
      region: CREDENTIALS.region,
      bucket: "eclatech",
      accessKeyId: CREDENTIALS.accessKeyId,
      secretAccessKey: CREDENTIALS.secretAccessKey,
      style: "virtual",
    });
    // A bucket cannot be part of an IP address.
    expect(s4.addressingStyle).toBe("path");
  });

  test("keys with special characters are encoded", () => {
    const url = new URL(client("virtual").presignGet("my clip+ü%#.mp4", 600).url);
    expect(url.pathname).toBe("/my%20clip%2B%C3%BC%25%23.mp4");
  });
});

describe("the listing", () => {
  test("reads the objects of a ListObjectsV2 response", () => {
    const xml = `<?xml version="1.0" encoding="UTF-8"?>
<ListBucketResult>
  <Name>eclatech</Name>
  <IsTruncated>false</IsTruncated>
  <Contents>
    <Key>videos/clip.mp4</Key>
    <LastModified>2024-01-01T00:00:00.000Z</LastModified>
    <ETag>&quot;abc123&quot;</ETag>
    <Size>2048</Size>
  </Contents>
  <Contents>
    <Key>a &amp; b.txt</Key>
    <LastModified>2024-01-02T00:00:00.000Z</LastModified>
    <ETag>&quot;def456&quot;</ETag>
    <Size>7</Size>
  </Contents>
</ListBucketResult>`;
    const result = parseListResult(xml);
    expect(result.objects).toHaveLength(2);
    expect(result.objects[0]).toEqual({
      key: "videos/clip.mp4",
      size: 2048,
      etag: '"abc123"',
      lastModified: "2024-01-01T00:00:00.000Z",
    });
    expect(result.objects[1]!.key).toBe("a & b.txt");
    expect(result.truncated).toBe(false);
  });

  test("reads the pagination token", () => {
    const xml = `<ListBucketResult>
  <IsTruncated>true</IsTruncated>
  <NextContinuationToken>1/abc+def=</NextContinuationToken>
</ListBucketResult>`;
    const result = parseListResult(xml);
    expect(result.truncated).toBe(true);
    expect(result.nextToken).toBe("1/abc+def=");
  });

  test("decodes the XML entities", () => {
    expect(decodeXmlEntities("a &amp; b &lt;c&gt; &quot;d&quot; &#65;")).toBe(
      'a & b <c> "d" A',
    );
  });
});
