export type Compatibility = {
  mode: "direct" | "audio" | "video" | "both" | "failed";
  details: string;
};

export type ScanCommand = "start" | "rescan" | "pause" | "resume" | "cancel";
export type ScanStatus = {
  phase: "idle" | "running" | "paused" | "waiting" | "done" | "error";
  activeIds?: number[];
  completed: number;
  total: number;
};

type IptvChannel = {
  id: number;
  name: string;
  logo: string | null;
  group: string | null;
  compatibility?: Compatibility;
};

type StreamSnapshot = {
  tracks?: { copyVideo: boolean; copyAudio: boolean };
  streamActive: boolean;
  streamStarting: boolean;
  channelName: string | null;
  channelLogo: string | null;
};

type ChannelsResponse = {
  channels: IptvChannel[];
  scan?: ScanStatus;
  cursor?: string;
  incremental?: boolean;
  error: string | null;
};

type TSharkord = {
  actions: {
    getChannels: {
      payload: { refresh?: boolean; cursor?: string };
      response: ChannelsResponse;
    };
    scanChannels: {
      payload: { command: ScanCommand };
      response: ScanStatus;
    };
    getStreamState: {
      payload: void;
      response: StreamSnapshot;
    };
    playChannel: {
      payload: { id: number };
      response: StreamSnapshot;
    };
    stopStream: {
      payload: void;
      response: StreamSnapshot;
    };
  };
  commands: {
    iptv_play: { args: { channelName: string }; response: string };
    iptv_play_direct: {
      args: { sourceUrl: string; streamName?: string };
      response: string;
    };
    iptv_stop: { args: void; response: string };
    iptv_clean: { args: void; response: string };
  };
  push:
    | { scanChanged: true }
    | {
        channelId: number;
        stream: StreamSnapshot;
        error: string | null;
      };
};

export type { ChannelsResponse, IptvChannel, StreamSnapshot, TSharkord };
