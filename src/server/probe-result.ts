import { STATUS_CODES } from "node:http";
import type { ProbeStream } from "./codecs";

export type ProbeResult =
  | { streams: ProbeStream[]; failure?: never }
  | { streams: null; failure: string };

// FFprobe's stderr can include the entire provider URL, including credentials.
// Extract only known diagnostics. Never forward the original line.
export function diagnostic(line: string): string | undefined {
  const status = /(?:HTTP error|Server returned|HTTP\/\d\.\d) (\d{3})\b/i.exec(
    line,
  )?.[1];

  if (status) {
    return `HTTP ${status} ${STATUS_CODES[status] ?? "provider error"}`;
  }

  if (
    /failed to resolve|name or service not known|temporary failure in name resolution/i.test(
      line,
    )
  ) {
    return "Could not resolve the provider hostname";
  }

  if (/certificate verify failed/i.test(line)) {
    return "TLS certificate verification failed";
  }

  if (/TLS handshake failed/i.test(line)) {
    return "TLS handshake failed";
  }

  if (/error while loading shared libraries/i.test(line)) {
    return "FFprobe is missing a shared library";
  }
}

export function parseProbe(
  output: string,
  exitCode: number,
  hint?: string,
): ProbeResult {
  let data;

  try {
    data = JSON.parse(output);
  } catch {
    const reason =
      hint ?? (output.trim() ? "Invalid FFprobe JSON" : "No FFprobe output");

    return { streams: null, failure: `${reason} (exit ${exitCode})` };
  }

  if (exitCode !== 0 || data?.error) {
    // -show_error emits FFmpeg's own description of the numeric AVERROR.
    // HTTP errors such as 429 are more specific on stderr than in JSON.
    const description = data?.error?.string;
    const safeDescription =
      typeof description === "string" && !description.includes("://")
        ? description.replace(/[\r\n]/g, " ").slice(0, 180)
        : "FFprobe failed";

    const reason = hint ?? safeDescription;
    const code = data?.error?.code;
    const detail = Number.isInteger(code) ? `AVERROR ${code}, ` : "";

    return { streams: null, failure: `${reason} (${detail}exit ${exitCode})` };
  }

  const streams: ProbeStream[] = Array.isArray(data?.streams)
    ? data.streams
    : [];

  const video = streams.find((s) => s.codec_type === "video");
  const audio = streams.find((s) => s.codec_type === "audio");

  if (!video && !audio)
    return { streams: null, failure: "No video or audio tracks found" };
  if (!video) return { streams: null, failure: "No video track found" };
  if (!audio) return { streams: null, failure: "No audio track found" };

  if (!video.codec_name || !audio.codec_name) {
    const track = !video.codec_name ? "video" : "audio";

    return { streams: null, failure: `Could not identify the ${track} codec` };
  }

  return { streams: [video, audio] };
}
