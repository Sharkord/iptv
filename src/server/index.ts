import {
  Permission,
  type PluginContext,
  type UnloadPluginContext,
} from "@sharkord/plugin-sdk";
import { join } from "node:path";
import { ChannelScanner, describe } from "./scanner";
import { prepareCertificates } from "./certificates";
import { routerProfiles } from "./codecs";
import type { PlaylistItem } from "iptv-playlist-parser";
import type { ScanCommand, TSharkord } from "../contract";
import { assertBinariesReady, startBinaryBootstrap } from "./binaries";
import {
  findClosestChannel,
  getChannelAt,
  invalidatePlaylist,
  loadPlaylist,
  toChannel,
} from "./playlist";
import { setDataDir } from "./paths";
import {
  cleanupAll,
  cleanupChannel,
  getExistingStreamState,
  getStreamSnapshot,
  publishStreamState,
  setStreamNotifier,
  streamStates,
} from "./stream-state";
import { startStream } from "./streaming";
import { getErrorMessage } from "./utils";

type TIptvContext = PluginContext<TSharkord>;

const PLAYLIST_SETTING = "playlistUrl";
const BROWSE_PERMISSION = "browse";
const PLAY_PERMISSION = "play";
const SCAN_COMMANDS: ScanCommand[] = [
  "start",
  "rescan",
  "pause",
  "resume",
  "cancel",
];

const requireText = (value: unknown, message: string): string => {
  const text = typeof value === "string" ? value.trim() : "";

  if (!text) throw new Error(message);

  return text;
};

const requireHttpUrl = (value: unknown): string => {
  const url = requireText(value, "A source URL is required.");

  if (!/^https?:\/\//i.test(url) || !URL.canParse(url)) {
    throw new Error("The source URL must be an http(s) URL.");
  }

  return url;
};

const requireVoiceChannelId = (
  channelId: number | undefined,
  message: string,
): number => {
  if (!channelId) throw new Error(message);

  return channelId;
};

let activeScanner: ChannelScanner | undefined;

const onLoad = async (ctx: TIptvContext) => {
  setDataDir(ctx.dataPath);
  await prepareCertificates(ctx.dataPath);

  startBinaryBootstrap(ctx.logger, ctx.signal);

  ctx.logger.log("IPTV plugin loaded");

  ctx.permissions.register([
    {
      key: BROWSE_PERMISSION,
      name: "Use the channel browser",
      description:
        "Open the TV button, list and scan the playlist, and play or stop channels from it.",
      defaultAccess: "owner",
    },
    {
      key: PLAY_PERMISSION,
      name: "Play channels from chat",
      description: "Run /iptv_play and /iptv_stop in your own voice channel.",
      defaultAccess: "everyone",
    },
  ]);

  // the TV button hides itself from users without the browse permission
  ctx.ui.enable();

  const settings = await ctx.settings.register([
    {
      key: PLAYLIST_SETTING,
      name: "Playlist URL",
      description:
        "URL of the .m3u playlist to load channels from. Provider URLs usually carry credentials, so it is stored write-only.",
      type: "secret",
      defaultValue: "",
    },
    {
      key: "videoBitrate",
      name: "Video bitrate",
      description:
        "Target bitrate when converting video to H.264, e.g. 2500k. Copied video keeps its original bitrate.",
      type: "string",
      defaultValue: "2500k",
    },
  ] as const);

  const getPlaylistUrl = (): string =>
    String(settings.get(PLAYLIST_SETTING) ?? "");

  // Only announce that results changed. Channel metadata stays behind
  // getChannels permissions, and a normal update fetches just one tile.
  let listed: PlaylistItem[] | undefined;
  let cursor = crypto.randomUUID();
  let previous: string | undefined;
  let changedIds: number[] = [];
  const idsByUrl = new Map<string, number[]>();

  const scanner = new ChannelScanner(
    join(ctx.dataPath, "probes.sqlite"),
    (url, failure, playbackTitle) => {
      if (url) {
        previous = cursor;
        cursor = crypto.randomUUID();
        changedIds = idsByUrl.get(url) ?? [];

        if (failure) {
          const id = changedIds[0];
          const item = id !== undefined ? listed?.[id] : undefined;
          const name = playbackTitle || item?.name || item?.tvg?.name;

          const label =
            name && !name.includes("://")
              ? name.replace(/[\r\n]/g, " ").slice(0, 120)
              : "IPTV";

          ctx.logger.error(`Probe failed · ${label} · ${failure}`);
        }
      }

      ctx.push
        .toPermission(BROWSE_PERMISSION, { scanChanged: true })
        .catch((error) => ctx.logger.error("IPTV scan push failed", error));
    },
    (error) => ctx.logger.error("IPTV scan error", error),
  );

  activeScanner = scanner;

  setStreamNotifier((channelId, error) => {
    scanner.setPlaying(streamStates.size > 0);

    // the client only shows the voice channel it is in
    ctx.push.toVoiceChannel(channelId, {
      channelId,
      stream: getStreamSnapshot(channelId),
      error: error ?? null,
    });
  });

  ctx.events.on("voice:runtime_closed", ({ channelId }) => {
    cleanupChannel(channelId);
  });

  ctx.events.on("setting:set", ({ key }) => {
    if (key !== PLAYLIST_SETTING) return;

    invalidatePlaylist();

    listed = undefined;
    idsByUrl.clear();

    scanner.control("cancel");

    ctx.logger.log("Playlist URL changed, cached channels dropped");
  });

  const beginStream = (
    voiceChannelId: number,
    options: { sourceUrl: string; title: string; logoUrl?: string | null },
  ): string => {
    startStream(ctx, scanner, {
      channelId: voiceChannelId,
      videoBitrate: settings.get("videoBitrate"),
      ...options,
    }).catch((error: unknown) => {
      ctx.logger.error("Failed to start the IPTV stream", error);
      // startStream has already torn its own half-built stream down
      publishStreamState(voiceChannelId, getErrorMessage(error));
    });

    return options.title;
  };

  const beginPlaylistStream = (
    voiceChannelId: number,
    item: PlaylistItem,
  ): string =>
    beginStream(voiceChannelId, {
      sourceUrl: item.url,
      title: item.name || item.tvg?.name || "IPTV",
      logoUrl: item.tvg?.logo || null,
    });

  ctx.actions.register({
    name: "getChannels",
    description: "Lists the channels in the configured playlist",
    requiresPermission: BROWSE_PERMISSION,
    validate: (payload) => {
      const { refresh, cursor } = (payload ?? {}) as Record<string, unknown>;

      if (refresh !== undefined && typeof refresh !== "boolean") {
        throw new Error("refresh must be a boolean");
      }

      if (cursor !== undefined && typeof cursor !== "string") {
        throw new Error("cursor must be a string");
      }

      return { refresh, cursor };
    },
    executes: async (invoker, payload) => {
      try {
        const items = await loadPlaylist(getPlaylistUrl(), {
          refresh: payload?.refresh,
        });

        if (items !== listed) {
          if (listed) scanner.control("cancel");

          listed = items;
          previous = undefined;
          cursor = crypto.randomUUID();
          idsByUrl.clear();

          items.forEach((item, id) => {
            const ids = idsByUrl.get(item.url);

            if (ids) {
              ids.push(id);
            } else {
              idsByUrl.set(item.url, [id]);
            }
          });
        }

        const profiles = invoker.currentVoiceChannelId
          ? routerProfiles(ctx.voice.getRouter(invoker.currentVoiceChannelId))
          : [];

        const channel = (item: PlaylistItem, id: number) => {
          const result = toChannel(item, id);
          const streams = scanner.lookup(item.url);

          if (streams !== undefined) {
            result.compatibility = describe(
              streams,
              profiles,
              streams === null ? scanner.failureFor(item.url) : undefined,
            );
          }

          return result;
        };

        const incremental =
          !!payload?.cursor &&
          (payload.cursor === cursor || payload.cursor === previous);

        const channels = incremental
          ? payload.cursor === cursor
            ? []
            : changedIds.map((id) => channel(items[id]!, id))
          : items.map(channel);

        // The queue skips cached entries and deduplicates URLs, so its
        // progress counter isn't a playlist index.
        const activeUrl = scanner.activeUrl;
        const activeIds = activeUrl ? idsByUrl.get(activeUrl) : undefined;

        return {
          channels,
          incremental,
          cursor,
          scan: { ...scanner.status, activeIds },
          error: null,
        };
      } catch (error) {
        return { channels: [], error: getErrorMessage(error) };
      }
    },
  });

  ctx.actions.register({
    name: "scanChannels",
    description:
      "Start, pause, resume or cancel the optional IPTV compatibility scan",
    requiresPermission: BROWSE_PERMISSION,
    validate: (payload) => {
      const command = (payload as { command?: unknown } | null)?.command;

      if (!SCAN_COMMANDS.includes(command as ScanCommand)) {
        throw new Error(`Unknown scan command: ${String(command)}`);
      }

      return { command: command as ScanCommand };
    },
    executes: async (_invoker, { command }) => {
      if (command === "start" || command === "rescan") {
        await assertBinariesReady();

        const items = await loadPlaylist(getPlaylistUrl());

        return scanner.control(
          command,
          items.map((item) => item.url),
        );
      }

      return scanner.control(command);
    },
  });

  ctx.actions.register({
    name: "getStreamState",
    description: "Reads what is streaming in the caller's voice channel",
    requiresPermission: BROWSE_PERMISSION,
    executes: async (invoker) =>
      getStreamSnapshot(invoker.currentVoiceChannelId),
  });

  ctx.actions.register({
    name: "playChannel",
    description: "Streams a playlist channel into the caller's voice channel",
    requiresPermission: BROWSE_PERMISSION,
    validate: (payload) => {
      const id = (payload as { id?: unknown } | null)?.id;

      if (!Number.isSafeInteger(id) || (id as number) < 0) {
        throw new Error("id must be a non-negative integer");
      }

      return { id: id as number };
    },
    executes: async (invoker, payload) => {
      await assertBinariesReady();

      const voiceChannelId = requireVoiceChannelId(
        invoker.currentVoiceChannelId,
        "Join a voice channel before starting a stream.",
      );

      await loadPlaylist(getPlaylistUrl());

      const item = getChannelAt(payload.id);

      if (!item) {
        throw new Error("That channel is no longer in the playlist. Refresh.");
      }

      beginPlaylistStream(voiceChannelId, item);

      return getStreamSnapshot(voiceChannelId);
    },
  });

  ctx.actions.register({
    name: "stopStream",
    description: "Stops the stream in the caller's voice channel",
    requiresPermission: BROWSE_PERMISSION,
    executes: async (invoker) => {
      const voiceChannelId = requireVoiceChannelId(
        invoker.currentVoiceChannelId,
        "Join a voice channel to stop its stream.",
      );

      cleanupChannel(voiceChannelId);

      return getStreamSnapshot(voiceChannelId);
    },
  });

  ctx.commands.register({
    name: "iptv_play",
    description: "Play a channel from the playlist by name",
    requiresPermission: PLAY_PERMISSION,
    requiresNativePermission: Permission.JOIN_VOICE_CHANNELS,
    args: [
      {
        name: "channelName",
        description: "The name of the channel to play from the playlist",
        type: "string",
        required: true,
      },
    ],
    executes: async (invoker, args) => {
      await assertBinariesReady();

      const query = requireText(
        args.channelName,
        "A channel name is required.",
      );
      const voiceChannelId = requireVoiceChannelId(
        invoker.currentVoiceChannelId,
        "Join a voice channel before starting a stream.",
      );

      await loadPlaylist(getPlaylistUrl());

      const item = findClosestChannel(query);

      if (!item?.url) {
        throw new Error(`No channel matching "${query}" is in the playlist.`);
      }

      return `Starting ${beginPlaylistStream(voiceChannelId, item)}...`;
    },
  });

  ctx.commands.register({
    name: "iptv_play_direct",
    description: "Play an IPTV stream straight from a media URL",
    // makes the server fetch any URL, so it stays admin-only
    requiresNativePermission: Permission.MANAGE_PLUGINS,
    args: [
      {
        name: "sourceUrl",
        description: "A direct link to a media stream, not to a playlist.",
        type: "string",
        required: true,
        sensitive: true,
      },
      {
        name: "streamName",
        description: "The name shown to viewers",
        type: "string",
        required: false,
      },
    ],
    executes: async (invoker, args) => {
      await assertBinariesReady();

      const sourceUrl = requireHttpUrl(args.sourceUrl);
      const voiceChannelId = requireVoiceChannelId(
        invoker.currentVoiceChannelId,
        "Join a voice channel before starting a stream.",
      );
      const title =
        typeof args.streamName === "string" && args.streamName.trim()
          ? args.streamName.trim()
          : "IPTV";

      return `Starting ${beginStream(voiceChannelId, { sourceUrl, title })}...`;
    },
  });

  ctx.commands.register({
    name: "iptv_stop",
    description: "Stop the stream in your voice channel",
    requiresPermission: PLAY_PERMISSION,
    requiresNativePermission: Permission.JOIN_VOICE_CHANNELS,
    executes: async (invoker) => {
      const voiceChannelId = requireVoiceChannelId(
        invoker.currentVoiceChannelId,
        "Join a voice channel to stop its stream.",
      );

      if (!getExistingStreamState(voiceChannelId)) {
        return "Nothing is streaming in this channel.";
      }

      cleanupChannel(voiceChannelId);

      return "Stopped the stream.";
    },
  });

  ctx.commands.register({
    name: "iptv_clean",
    description: "Stop every IPTV stream on the server",
    requiresNativePermission: Permission.MANAGE_PLUGINS,
    executes: async () => {
      cleanupAll();

      return "Stopped every IPTV stream.";
    },
  });
};

const onUnload = (ctx: UnloadPluginContext) => {
  setStreamNotifier(() => {});

  activeScanner?.close();
  activeScanner = undefined;

  cleanupAll();
  invalidatePlaylist();

  ctx.logger.log("IPTV plugin unloaded");
};

export { onLoad, onUnload };
