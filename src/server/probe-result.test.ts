import { expect, test } from "bun:test";
import { diagnostic, parseProbe } from "./probe-result";

test("keeps the HTTP status without the provider URL or response text", () => {
  const hint = diagnostic(
    "[http @ 0x1234] HTTP error 503 secret-provider-message",
  );
  const output = JSON.stringify({
    error: {
      code: -1482175992,
      string: "Server returned 5XX Server Error reply",
    },
  });

  expect(parseProbe(output, 1, hint).failure).toBe(
    "HTTP 503 Service Unavailable (AVERROR -1482175992, exit 1)",
  );

  expect(
    diagnostic(
      "https://example.com/password: Server returned 429 Too Many Requests",
    ),
  ).toBe("HTTP 429 Too Many Requests");
  expect(
    diagnostic("https://example.com/password: Invalid input"),
  ).toBeUndefined();
  expect(
    parseProbe('{"error":{"string":"http://user:pass@example.com/"}}', 1)
      .failure,
  ).not.toContain("pass");
});

test("distinguishes missing tracks, unknown codecs, invalid output and connection failures", () => {
  const video = { codec_type: "video", codec_name: "h264" };
  const audio = { codec_type: "audio", codec_name: "aac" };
  const parse = (...streams: unknown[]) =>
    parseProbe(JSON.stringify({ streams }), 0);

  expect(parse(video, audio).streams).toEqual([video, audio]);
  expect(parse(video).failure).toContain("No audio");
  expect(parse(audio).failure).toContain("No video");
  expect(parse(video, { codec_type: "audio" }).failure).toContain(
    "audio codec",
  );

  expect(parseProbe("", 1).failure).toContain("No FFprobe output");
  expect(parseProbe("{", 0).failure).toContain("Invalid FFprobe JSON");
  expect(
    parseProbe('{"error":{"code":-111,"string":"Connection refused"}}', 1)
      .failure,
  ).toContain("Connection refused");
});

test("distinguishes certificate verification from other TLS errors", () => {
  expect(
    diagnostic(
      "[tls @ 0x1234] error:0A000086:SSL routines::certificate verify failed",
    ),
  ).toBe("TLS certificate verification failed");

  expect(diagnostic("TLS handshake failed")).toBe("TLS handshake failed");
});
