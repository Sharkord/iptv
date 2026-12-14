import { spawn } from "node:child_process";
import { Readable, type Writable } from "node:stream";
import { getFfmpegBinaryPath } from "./paths";
import type { TrackPlan } from "./codecs";
import { readLines } from "./utils";

// Level 4.0 covers 1080p25 and matches the fallback SDP in codecs.ts.
const H264_LEVEL = "4.0";

// Bound the amount of data FFmpeg can bank ahead of the RTP sender.
const MAX_BUFFERED_BYTES = 16 * 1024 * 1024;

type TLogger = {
  debug: (...messages: unknown[]) => void;
  error: (...messages: unknown[]) => void;
};

type TSpawnOptions = {
  sourceUrl: string;
  videoPayloadType: number;
  audioPayloadType: number;
  videoSsrc: number;
  audioSsrc: number;
  rtpHost: string;
  videoRtpPort: number;
  audioRtpPort: number;
  videoRtcpPort: number;
  audioRtcpPort: number;
  packetSize: number;
  /** the server's uplink decides this, so it is an admin setting */
  videoBitrate: string;
} & TLogger;

type TStreamProcess = {
  /** settles when the stream stops being sent, whichever stage ended it */
  exited: Promise<number | null>;
  kill: () => void;
};

/**
 * Reconnect and user-agent are options of the http protocol, and ffmpeg exits
 * fatally with "Option reconnect not found" when the input is not http. IPTV
 * playlists do carry rtmp:// and rtsp:// entries, so they are opt in.
 */
const buildHttpInputArgs = (sourceUrl: string): string[] =>
  /^https?:\/\//i.test(sourceUrl)
    ? [
        "-reconnect",
        "1",
        "-reconnect_streamed",
        "1",
        "-reconnect_on_network_error",
        "1",
        "-reconnect_delay_max",
        "5",
        "-timeout",
        "10000000",
        "-user_agent",
        "Mozilla/5.0",
      ]
    : [];

/**
 * "2500k" -> "5000k". The VBV has to track whatever bitrate the admin set: a
 * buffer fixed at six megabits is two seconds of slack at 2500k and six at
 * 1000k, which is a different encoder entirely.
 *
 * An unparseable value is handed to ffmpeg as written, so the failure is its
 * error message rather than a silently substituted bitrate.
 */
const scaleBitrate = (bitrate: string, factor: number): string => {
  const match = /^(\d+(?:\.\d+)?)([kKmM]?)$/.exec(bitrate.trim());

  if (!match) return bitrate;

  return `${Math.round(Number(match[1]) * factor)}${match[2] ?? ""}`;
};

const rtpUrl = (
  host: string,
  port: number,
  rtcpPort: number,
  packetSize: number,
): string =>
  `rtp://${host}:${port}?pkt_size=${packetSize}&rtcpport=${rtcpPort}`;

// progress stats are rewritten several times a second and only pollute the
// plugin log, which every line of is a write
const QUIET = ["-hide_banner", "-nostats", "-loglevel", "level+warning"];

const encodeVideo = (bitrate: string) => [
  // send_frame, auto parity, and only for frames actually flagged interlaced:
  // a progressive channel then skips deinterlacing altogether
  "-vf",
  "yadif=0:-1:1",
  "-c:v",
  "libx264",
  // Reduce CPU pressure when the provider supplies a burst of frames.
  "-preset",
  "superfast",
  "-tune",
  "zerolatency",
  "-profile:v",
  "baseline",
  "-level",
  H264_LEVEL,
  "-pix_fmt",
  "yuv420p",
  "-b:v",
  bitrate,
  // maxrate at the target rather than above it: a VBV allowed to spike is a
  // ripple on any connection that cannot absorb the spike
  "-maxrate",
  bitrate,
  "-bufsize",
  scaleBitrate(bitrate, 2),
  "-r",
  "25",
  // a keyframe every two seconds, so a viewer joining mid-stream can decode.
  // nothing feeds picture-loss back to ffmpeg over a plain transport
  "-g",
  "50",
  "-keyint_min",
  "50",
  "-sc_threshold",
  "0",
];

const encodeAudio = [
  // when the provider drops and reconnects, the video repeats frames across
  // the hole but audio would just stop sending, and the player conceals the
  // silence as chop. Filling the hole keeps audio packets flowing
  "-af",
  "aresample=async=1",
  "-c:a",
  "libopus",
  "-ar",
  "48000",
  "-ac",
  "2",
  "-b:a",
  "128k",
  "-application",
  "audio",
];

/**
 * Stage one: source to an MPEG-TS that is ordered by timestamp.
 *
 * Provider streams are not. Measured on one: audio sat on average 225ms
 * behind the video of the same moment in the byte stream, wandering between
 * -540ms and +56ms, and arrived in clumps. Anything that paces by read order,
 * which is what -re does, then sends audio late and in bursts: the viewer gets
 * sound behind the picture, drifting, and chopping as the audio jitter buffer
 * alternates between starving and overflowing. Re-muxing puts every packet in
 * timestamp order before anything is paced.
 *
 * Not paced itself: it runs ahead into the buffer between the two stages.
 */
export const buildTranscodeArgs = (
  options: Pick<TSpawnOptions, "sourceUrl" | "videoBitrate">,
  plan: TrackPlan,
): string[] => [
  ...QUIET,

  ...buildHttpInputArgs(options.sourceUrl),

  "-fflags",
  "+genpts+discardcorrupt",
  "-err_detect",
  "ignore_err",

  "-i",
  options.sourceUrl,

  "-max_muxing_queue_size",
  "1024",

  "-map",
  "0:v:0",
  // Repeat SPS/PPS at keyframes so late viewers can initialize their decoder.
  ...(plan.copyVideo
    ? ["-c:v", "copy", "-bsf:v", "h264_mp4toannexb,dump_extra=freq=keyframe"]
    : encodeVideo(options.videoBitrate)),
  "-map",
  "0:a:0",
  ...(plan.copyAudio ? ["-c:a", "copy"] : encodeAudio),

  // the TS muxer otherwise holds audio back to fill larger PES packets, which
  // reintroduces exactly the late, clumped audio this stage exists to remove
  "-pes_payload_size",
  "0",
  "-muxdelay",
  "0",
  "-muxpreload",
  "0",
  "-f",
  "mpegts",
  "pipe:1",
];

/**
 * Stage two: paces the ordered stream to realtime and splits it into the two
 * RTP streams mediasoup ingests. Nothing is re-encoded here.
 */
export const buildRtpArgs = (
  options: Omit<TSpawnOptions, keyof TLogger | "sourceUrl" | "videoBitrate">,
): string[] => [
  ...QUIET,

  // pace by the timestamps stage one put in order
  "-re",
  // -re otherwise sends its first half second at once, which the browser can
  // only buffer and then spend a minute time-compressing away
  "-readrate_initial_burst",
  "0",
  // the input is ours and its codecs are known, so skip most of the probing
  "-analyzeduration",
  "500000",
  "-f",
  "mpegts",
  "-i",
  "pipe:0",

  "-map",
  "0:v:0",
  "-c:v",
  "copy",
  "-cname",
  "iptv",
  "-payload_type",
  String(options.videoPayloadType),
  "-ssrc",
  String(options.videoSsrc),
  "-f",
  "rtp",
  rtpUrl(
    options.rtpHost,
    options.videoRtpPort,
    options.videoRtcpPort,
    options.packetSize,
  ),

  "-map",
  "0:a:0",
  "-c:a",
  "copy",
  "-cname",
  "iptv",
  "-payload_type",
  String(options.audioPayloadType),
  "-ssrc",
  String(options.audioSsrc),
  "-f",
  "rtp",
  rtpUrl(
    options.rtpHost,
    options.audioRtpPort,
    options.audioRtcpPort,
    options.packetSize,
  ),
];

/**
 * Moves stage one's output into stage two, holding up to MAX_BUFFERED_BYTES
 * that stage two has not taken yet. A plain pipe holds 64KB, which would
 * throttle the transcoder to realtime and leave nothing banked for the next
 * time the provider stalls.
 *
 * This runs inside the server process, so stage two dying must never escape
 * as an error. That is why stage two is a node child process: its stdin
 * reports a broken pipe as an "error" event, handled below, where Bun's own
 * stdin piping surfaces EPIPE as a rejection nothing can catch.
 */
const pumpInto = async (
  from: ReadableStream<Uint8Array>,
  to: Writable,
): Promise<void> => {
  const queue: Uint8Array[] = [];
  let queuedBytes = 0;
  let ended = false;
  let failed = false;
  // held on an object so the callbacks set in one loop are visible to the other
  const wake: { writer?: () => void; reader?: () => void } = {};

  const stop = () => {
    failed = true;
    wake.reader?.();
    wake.writer?.();
  };

  to.on("error", stop);
  to.on("close", stop);

  const writer = (async () => {
    while (!failed) {
      const chunk = queue.shift();

      if (!chunk) {
        if (ended) break;

        await new Promise<void>((resolve) => (wake.writer = resolve));
        wake.writer = undefined;

        continue;
      }

      queuedBytes -= chunk.byteLength;
      wake.reader?.();

      // false means the pipe is full: wait for stage two to read, or to go away
      if (!to.write(chunk)) {
        await new Promise<void>((resolve) => {
          const done = () => {
            to.off("drain", done);
            to.off("close", done);
            resolve();
          };

          to.on("drain", done);
          to.on("close", done);
        });
      }
    }

    if (!failed) to.end();
  })();

  const reader = from.getReader();

  try {
    while (!failed) {
      const { done, value } = await reader.read();

      if (done) break;

      queue.push(value);
      queuedBytes += value.byteLength;
      wake.writer?.();

      if (queuedBytes > MAX_BUFFERED_BYTES && !failed) {
        await new Promise<void>((resolve) => (wake.reader = resolve));
        wake.reader = undefined;
      }
    }
  } catch {
    // stage one was killed mid-read, which is how a stop looks from here
  } finally {
    ended = true;
    wake.writer?.();

    if (failed) await reader.cancel().catch(() => {});
  }

  await writer;
};

const logStderr = (
  stream: ReadableStream<Uint8Array>,
  label: string,
  options: TLogger,
): void => {
  readLines(stream, (raw) => {
    // FFmpeg can repeat the provider URL when playback retries a failed probe.
    const line = raw.replace(/[a-z][a-z0-9+.-]*:\/\/[^\s]+/gi, "[URL]");

    if (/\[(error|fatal|panic)\]/.test(line)) {
      options.error(label, line);

      return;
    }

    options.debug(label, line);
  }).catch((err: unknown) => options.error(`${label} stderr`, err));
};

const kill = (process: { kill: () => unknown }): void => {
  try {
    process.kill();
  } catch {}
};

const spawnFFmpeg = (
  options: TSpawnOptions,
  plan: TrackPlan,
): TStreamProcess => {
  const binaryPath = getFfmpegBinaryPath();
  const transcodeArgs = buildTranscodeArgs(options, plan);
  const rtpArgs = buildRtpArgs(options);

  options.debug("IPTV track selection", plan);
  options.debug("Starting FFmpeg RTP:", binaryPath, ...rtpArgs);

  const transcode = Bun.spawn({
    cmd: [binaryPath, ...transcodeArgs],
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
  });

  const rtp = spawn(binaryPath, rtpArgs, {
    stdio: ["pipe", "ignore", "pipe"],
  });

  // an emitter with no error listener throws, and this is the server process
  rtp.on("error", (err) => options.error("[FFmpeg RTP]", err));

  logStderr(transcode.stderr, "[FFmpeg transcode]", options);
  logStderr(
    Readable.toWeb(rtp.stderr) as unknown as ReadableStream<Uint8Array>,
    "[FFmpeg RTP]",
    options,
  );

  void pumpInto(transcode.stdout, rtp.stdin);

  // stage two is what feeds mediasoup, so the stream ends when it does. If the
  // transcoder dies first, stage two drains the buffer and then follows it
  const exited = new Promise<number | null>((resolve) => {
    rtp.on("close", (code) => {
      kill(transcode);
      resolve(code);
    });
  });

  return {
    exited,
    kill: () => {
      kill(transcode);
      kill(rtp);
    },
  };
};

const killFFmpeg = (process: TStreamProcess | null): void => {
  process?.kill();
};

export { killFFmpeg, spawnFFmpeg };
export type { TStreamProcess };
