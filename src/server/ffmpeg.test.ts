import { expect, test } from "bun:test";
import { selectTracks } from "./codecs";
import { buildTranscodeArgs, buildRtpArgs } from "./ffmpeg";

test("the RTP stage copies both tracks and sends timing reports to the allocated RTCP ports", () => {
  const args = buildRtpArgs({
    rtpHost: "127.0.0.1",
    videoRtpPort: 40000,
    videoRtcpPort: 53014,
    audioRtpPort: 40100,
    audioRtcpPort: 41002,
    videoPayloadType: 102,
    audioPayloadType: 111,
    videoSsrc: 11111111,
    audioSsrc: 22222222,
    packetSize: 1200,
  });

  expect(args[args.indexOf("-c:v") + 1]).toBe("copy");
  expect(args[args.indexOf("-c:a") + 1]).toBe("copy");

  const outputs = args
    .filter((arg) => arg.startsWith("rtp://"))
    .map((arg) => new URL(arg));

  expect(
    outputs.map((url) => [url.port, url.searchParams.get("rtcpport")]),
  ).toEqual([
    ["40000", "53014"],
    ["40100", "41002"],
  ]);
});

const profiles = ["42e01f", "640032", "4d0032"];

const h264 = {
  codec_type: "video",
  codec_name: "h264",
  profile: "High",
  level: 40,
  field_order: "progressive",
  has_b_frames: 0,
  pix_fmt: "yuv420p",
};

const opus = {
  codec_type: "audio",
  codec_name: "opus",
  sample_rate: "48000",
  channels: 2,
};

const aac = { ...opus, codec_name: "aac" };

const source = { sourceUrl: "https://example.com/live", videoBitrate: "6000k" };

test("progressive H264 and Opus bypass both encoders and the bitrate limit", () => {
  const plan = selectTracks([h264, opus], profiles);

  expect(plan).toEqual({
    copyVideo: true,
    copyAudio: true,
    profileLevelId: "640028",
  });

  const args = buildTranscodeArgs(source, plan);

  expect(args[args.indexOf("-c:v") + 1]).toBe("copy");
  expect(args[args.indexOf("-c:a") + 1]).toBe("copy");

  for (const arg of ["-r", "-b:v", "-vf", "-af", "libx264", "libopus"]) {
    expect(args).not.toContain(arg);
  }
});

test("constrained baseline uses its canonical SDP profile while AAC becomes Opus", () => {
  const plan = selectTracks(
    [{ ...h264, profile: "Constrained Baseline" }, aac],
    profiles,
  );

  expect(plan).toEqual({
    copyVideo: true,
    copyAudio: false,
    profileLevelId: "42e028",
  });

  const args = buildTranscodeArgs(source, plan);

  expect(args).toContain("libopus");
  expect(args).not.toContain("libx264");
});

test("unnegotiated, interlaced, reordered and unknown video fall back independently of Opus", () => {
  for (const video of [
    { ...h264, field_order: "tt" },
    { ...h264, has_b_frames: 2 },
    { ...h264, level: 51 },
    { ...h264, level: 37 },
    { ...h264, pix_fmt: "yuv420p10le" },
    { ...h264, profile: "Unknown" },
    { codec_type: "video", codec_name: "h264" },
    { ...h264, codec_name: "hevc" },
  ]) {
    const plan = selectTracks([video, opus], profiles);

    expect(plan).toEqual({
      copyVideo: false,
      copyAudio: true,
      profileLevelId: "42e028",
    });

    const args = buildTranscodeArgs(source, plan);

    expect(args).toContain("libx264");
    expect(args).not.toContain("libopus");
  }

  expect(selectTracks([h264], ["42e01f"]).copyVideo).toBe(false);
  expect(selectTracks([], profiles)).toEqual({
    copyVideo: false,
    copyAudio: false,
    profileLevelId: "42e028",
  });
});

test("uses the first audio and video tracks and checks Opus channel count and sample rate", () => {
  const main = { ...h264, profile: "Main" };

  expect(selectTracks([main, h264, aac, opus], profiles)).toEqual({
    copyVideo: true,
    profileLevelId: "4d0028",
    copyAudio: false,
  });

  expect(selectTracks([{ ...opus, channels: 1 }], profiles).copyAudio).toBe(
    true,
  );
  expect(selectTracks([{ ...opus, channels: 6 }], profiles).copyAudio).toBe(
    false,
  );
  expect(
    selectTracks([{ ...opus, sample_rate: "44100" }], profiles).copyAudio,
  ).toBe(false);
});
