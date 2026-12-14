import type { Router } from "@sharkord/plugin-sdk";
import {
  Level,
  Profile,
  parseProfileLevelId,
  profileLevelIdToString,
} from "h264-profile-level-id";
import { probeEnvironment } from "./certificates";
import { getFfprobeBinaryPath } from "./paths";
import { diagnostic, parseProbe, type ProbeResult } from "./probe-result";
import { readLines } from "./utils";

export type TrackPlan = {
  copyVideo: boolean;
  copyAudio: boolean;
  profileLevelId: string;
};

export type ProbeStream = {
  width?: number;
  height?: number;
  avg_frame_rate?: string;
  codec_type: string;
  codec_name?: string;
  profile?: string;
  level?: number;
  field_order?: string;
  has_b_frames?: number;
  pix_fmt?: string;
  sample_rate?: string;
  channels?: number;
};

const profiles = new Map([
  ["Constrained Baseline", Profile.ConstrainedBaseline],
  ["Baseline", Profile.Baseline],
  ["Main", Profile.Main],
  ["High", Profile.High],
  ["Constrained High", Profile.ConstrainedHigh],
]);

function compatibleProfile(video: ProbeStream, routerProfiles: string[]) {
  const profile = profiles.get(video.profile ?? "");
  const level = video.level;

  if (!profile || !level || !Level[level]) return;

  // Sharkord allows asymmetric levels for constrained baseline up to the
  // same 1080p25 level used by our fallback encoder.
  const supported = routerProfiles
    .map(parseProfileLevelId)
    .some(
      (router) =>
        router?.profile === profile &&
        level <=
          (profile === Profile.ConstrainedBaseline ? Level.L4 : router.level),
    );

  if (supported) return profileLevelIdToString({ profile, level });
}

export function selectTracks(
  streams: ProbeStream[],
  routerProfiles: string[],
): TrackPlan {
  const video = streams.find((s) => s.codec_type === "video");
  const audio = streams.find((s) => s.codec_type === "audio");

  const profileLevelId =
    video?.codec_name === "h264" &&
    video.field_order === "progressive" &&
    video.has_b_frames === 0 &&
    video.pix_fmt === "yuv420p"
      ? compatibleProfile(video, routerProfiles)
      : undefined;

  return {
    copyVideo: !!profileLevelId,
    profileLevelId: profileLevelId ?? "42e028",
    copyAudio:
      audio?.codec_name === "opus" &&
      audio.sample_rate === "48000" &&
      (audio.channels === 1 || audio.channels === 2),
  };
}

export function probeTracks(sourceUrl: string) {
  const child = Bun.spawn({
    cmd: [
      getFfprobeBinaryPath(),
      "-v",
      "warning",
      "-show_error",
      ...(/^https?:\/\//i.test(sourceUrl)
        ? ["-user_agent", "Mozilla/5.0"]
        : []),
      "-analyzeduration",
      "1500000",
      "-probesize",
      "2000000",
      "-show_entries",
      "stream=codec_type,codec_name,profile,level,field_order,has_b_frames,pix_fmt,sample_rate,channels,width,height,avg_frame_rate",
      "-of",
      "json",
      "-i",
      sourceUrl,
    ],
    env: probeEnvironment(),
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
  });

  let timedOut = false;
  let hint: string | undefined;

  const kill = () => child.kill("SIGKILL");

  const timeout = setTimeout(() => {
    timedOut = true;
    kill();
  }, 10_000);

  const result = (async (): Promise<ProbeResult> => {
    try {
      // Drain both pipes while the process runs. Keep only a safe diagnostic.
      const [code, output] = await Promise.all([
        child.exited,
        new Response(child.stdout).text(),
        readLines(child.stderr, (line) => {
          hint ??= diagnostic(line);
        }),
      ]);

      if (timedOut) {
        return { streams: null, failure: "FFprobe timed out after 10 seconds" };
      }

      if (child.signalCode) {
        return {
          streams: null,
          failure: `FFprobe terminated by ${child.signalCode}`,
        };
      }

      return parseProbe(output, code, hint);
    } catch {
      kill();
      await child.exited;

      return { streams: null, failure: "Could not read FFprobe output" };
    } finally {
      clearTimeout(timeout);
    }
  })();

  return { kill, exited: child.exited, result };
}

export const routerProfiles = (router: Router) =>
  (router.rtpCapabilities.codecs ?? [])
    .filter(
      (codec) =>
        codec.mimeType.toLowerCase() === "video/h264" &&
        codec.parameters?.["packetization-mode"] === 1,
    )
    .map((codec) =>
      String(codec.parameters?.["profile-level-id"] ?? "").toLowerCase(),
    );
