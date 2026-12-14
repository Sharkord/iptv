import type { PluginContext, Router } from "@sharkord/plugin-sdk";
import type { ChannelScanner } from "./scanner";
import { probeTracks, selectTracks, routerProfiles } from "./codecs";
import { spawnFFmpeg } from "./ffmpeg";
import {
  cleanupChannel,
  getExistingStreamState,
  getStreamState,
  publishStreamState,
  type TStreamState,
} from "./stream-state";

const VIDEO_SSRC = 11_111_111;
const AUDIO_SSRC = 22_222_222;
const VIDEO_PAYLOAD_TYPE = 102;
const AUDIO_PAYLOAD_TYPE = 111;
const DEFAULT_STREAM_TITLE = "IPTV";
const DEFAULT_AVATAR_URL = "https://i.imgur.com/ozINkq3.jpeg";

type TStartOptions = {
  channelId: number;
  sourceUrl: string;
  title?: string;
  logoUrl?: string | null;
  videoBitrate: string;
};

const runStream = async (
  ctx: PluginContext,
  scanner: ChannelScanner,
  router: Router,
  state: TStreamState,
  channelId: number,
  sourceUrl: string,
  videoBitrate: string,
): Promise<void> => {
  const current = () => getExistingStreamState(channelId) === state;

  try {
    const { announcedAddress, ip } = ctx.voice.getListenInfo();

    ctx.logger.debug("Listen info:", { announcedAddress, ip });

    const onRouterClose = () => {
      ctx.logger.log("Router closed, cleaning up channel", channelId);
      cleanupChannel(channelId);
    };

    router.once("@close", onRouterClose);
    state.detachRouter = () => router.off("@close", onRouterClose);

    await scanner.waitForStop();

    if (!current()) return;

    let streams = scanner.lookup(sourceUrl);

    // Negative results only throttle bulk scans. Always retry on explicit play.
    if (!streams) {
      const probe = probeTracks(sourceUrl);

      state.process = probe;

      const result = await probe.result;

      if (!current()) return;

      state.process = null;

      streams = result.streams;

      scanner.save(sourceUrl, result, state.channelName ?? "IPTV");
    }

    const plan = selectTracks(streams ?? [], routerProfiles(router));

    state.videoTransport = await router.createPlainTransport({
      listenInfo: {
        ip,
        protocol: "udp",
        announcedAddress,
        // A single keyframe can arrive as hundreds of UDP packets in one burst.
        recvBufferSize: 4 * 1024 * 1024,
      },
      rtcpMux: false,
      comedia: true,
      enableSrtp: false,
    });

    if (!current()) return state.videoTransport.close();

    state.audioTransport = await router.createPlainTransport({
      listenInfo: {
        ip,
        protocol: "udp",
        announcedAddress,
      },
      rtcpMux: false,
      comedia: true,
      enableSrtp: false,
    });

    if (!current()) return state.audioTransport.close();

    ctx.logger.debug(
      "RTP ingest ports",
      state.videoTransport.tuple.localPort,
      state.audioTransport.tuple.localPort,
    );

    state.videoProducer = await state.videoTransport.produce({
      kind: "video",
      rtpParameters: {
        codecs: [
          {
            mimeType: "video/H264",
            payloadType: VIDEO_PAYLOAD_TYPE,
            clockRate: 90_000,
            parameters: {
              "packetization-mode": 1,
              "profile-level-id": plan.profileLevelId,
              "level-asymmetry-allowed": 1,
              "x-google-start-bitrate": 1000,
            },
            rtcpFeedback: [],
          },
        ],
        encodings: [{ ssrc: VIDEO_SSRC }],
      },
    });

    if (!current()) return state.videoProducer.close();

    state.audioProducer = await state.audioTransport.produce({
      kind: "audio",
      rtpParameters: {
        codecs: [
          {
            mimeType: "audio/opus",
            payloadType: AUDIO_PAYLOAD_TYPE,
            clockRate: 48_000,
            channels: 2,
            parameters: {},
            rtcpFeedback: [],
          },
        ],
        encodings: [{ ssrc: AUDIO_SSRC }],
      },
    });

    if (!current()) return state.audioProducer.close();

    state.streamHandle = ctx.voice.createStream({
      key: "stream",
      channelId,
      title: state.channelName ?? DEFAULT_STREAM_TITLE,
      avatarUrl: state.channelLogo ?? DEFAULT_AVATAR_URL,
      producers: {
        video: state.videoProducer,
        audio: state.audioProducer,
      },
    });

    const { videoProducer, audioProducer } = state;

    videoProducer.observer.once("close", () => {
      ctx.logger.debug("Video producer closed:", videoProducer.id);
      cleanupChannel(channelId);
    });

    audioProducer.observer.once("close", () => {
      ctx.logger.debug("Audio producer closed:", audioProducer.id);
      cleanupChannel(channelId);
    });

    // FFmpeg uses separate RTCP sockets. The router allocates the ports
    // independently, so the usual RTP port + 1 assumption loses sender reports.
    const videoRtcpPort = state.videoTransport.rtcpTuple?.localPort;
    const audioRtcpPort = state.audioTransport.rtcpTuple?.localPort;

    if (!videoRtcpPort || !audioRtcpPort) {
      throw new Error("Missing RTCP ports for IPTV playback.");
    }

    const ffmpeg = spawnFFmpeg(
      {
        sourceUrl,
        videoPayloadType: VIDEO_PAYLOAD_TYPE,
        audioPayloadType: AUDIO_PAYLOAD_TYPE,
        videoSsrc: VIDEO_SSRC,
        audioSsrc: AUDIO_SSRC,
        rtpHost: ip,
        videoRtpPort: state.videoTransport.tuple.localPort,
        audioRtpPort: state.audioTransport.tuple.localPort,
        videoRtcpPort,
        audioRtcpPort,
        packetSize: 1200,
        videoBitrate,
        debug: (...messages: unknown[]) => ctx.logger.debug(...messages),
        error: (...messages: unknown[]) => ctx.logger.error(...messages),
      },
      plan,
    );

    state.process = ffmpeg;

    // a dead encoder used to leave the stream up with nothing flowing into it
    ffmpeg.exited.then((code) => {
      // a teardown kills it on purpose, and a restart replaces it: in both
      // cases this process is no longer the channel's
      if (getExistingStreamState(channelId)?.process !== ffmpeg) return;

      ctx.logger.error(`FFmpeg exited with code ${code}`);
      cleanupChannel(channelId, "The stream ended. Check the plugin logs.");
    });

    state.tracks = { copyVideo: plan.copyVideo, copyAudio: plan.copyAudio };
    state.streamActive = true;
  } catch (error) {
    if (current() && cleanupChannel(channelId)) throw error;

    ctx.logger.debug("Start aborted for channel", channelId);
  } finally {
    if (current()) {
      state.streamStarting = false;

      publishStreamState(channelId);
    }
  }
};

const startStream = (
  ctx: PluginContext,
  scanner: ChannelScanner,
  { channelId, sourceUrl, title, logoUrl, videoBitrate }: TStartOptions,
): Promise<void> => {
  const existing = getExistingStreamState(channelId);

  if (existing?.streamActive) {
    throw new Error(
      "A stream is already active in this channel. Stop it before starting another.",
    );
  }

  if (existing?.streamStarting) {
    throw new Error("A stream is already starting. Please wait.");
  }

  // throws when the channel has no live voice runtime, before any state is kept
  const router = ctx.voice.getRouter(channelId);
  const state = getStreamState(channelId);

  state.streamStarting = true;
  state.channelName = title ?? DEFAULT_STREAM_TITLE;
  state.channelLogo = logoUrl ?? null;

  // the panel needs its stop button now, not when the warmup finishes
  publishStreamState(channelId);

  return runStream(
    ctx,
    scanner,
    router,
    state,
    channelId,
    sourceUrl,
    videoBitrate,
  );
};

export { startStream };
