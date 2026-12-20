import {
  createCallAction,
  useCanUseAction,
  usePush,
  useStoreSelector,
  useToast,
  type TPluginStoreState,
} from "@sharkord/plugin-sdk/client";
import { useCallback, useEffect, useRef, useState } from "react";
import type {
  ScanCommand,
  ScanStatus,
  IptvChannel,
  StreamSnapshot,
  TSharkord,
} from "../contract";

const callAction = createCallAction<TSharkord>();

const EMPTY_STREAM: StreamSnapshot = {
  streamActive: false,
  streamStarting: false,
  channelName: null,
  channelLogo: null,
};

const getErrorMessage = (error: unknown): string =>
  error instanceof Error && error.message
    ? error.message
    : "Something went wrong.";

const useIptv = (open: boolean) => {
  const currentVoiceChannelId = useStoreSelector(
    (state: TPluginStoreState) => state.currentVoiceChannelId,
  );

  const [channels, setChannels] = useState<IptvChannel[]>([]);
  const [listError, setListError] = useState("");
  const [isLoading, setIsLoading] = useState(true);
  const [stream, setStream] = useState(EMPTY_STREAM);
  const [error, setError] = useState("");
  const [isBusy, setIsBusy] = useState(false);

  // UX only: every one of these is checked again server side on the call itself
  const canBrowse = useCanUseAction<TSharkord>("getChannels");
  const canPlay = useCanUseAction<TSharkord>("playChannel");
  const canScan = useCanUseAction<TSharkord>("scanChannels");
  const canStop = useCanUseAction<TSharkord>("stopStream");

  const toast = useToast();

  const [scan, setScan] = useState<ScanStatus>();
  const [scanBusy, setScanBusy] = useState(false);

  const cursor = useRef<string | undefined>(undefined);
  const request = useRef(0);

  const loadChannels = useCallback(
    async (refresh = false, background = false) => {
      const id = ++request.current;

      if (!background) setIsLoading(true);

      try {
        const response = await callAction("getChannels", {
          refresh,
          cursor: background ? cursor.current : undefined,
        });

        if (request.current !== id) return;

        cursor.current = response.cursor;

        if (!response.incremental) {
          setChannels(response.channels);
        } else if (response.channels.length) {
          setChannels((current) => {
            const next = current.slice();

            for (const channel of response.channels) {
              next[channel.id] = channel;
            }

            return next;
          });
        }

        setScan(response.scan);
        setListError(response.error ?? "");
      } catch (err) {
        if (request.current === id) setListError(getErrorMessage(err));
      } finally {
        if (request.current === id) setIsLoading(false);
      }
    },
    [],
  );

  const controlScan = async (command: ScanCommand) => {
    setScanBusy(true);
    setError("");

    try {
      setScan(await callAction("scanChannels", { command }));
    } catch (err) {
      setError(getErrorMessage(err));
    } finally {
      setScanBusy(false);
    }
  };

  usePush<TSharkord>((message) => {
    if ("scanChanged" in message) {
      if (open && canBrowse && currentVoiceChannelId) {
        void loadChannels(false, true);
      }

      return;
    }

    if (message.channelId !== currentVoiceChannelId) return;

    setStream(message.stream);

    if (!message.error) return;

    setError(message.error);

    // a closed popover would hide it, e.g. after /iptv_play or a dead encoder
    if (!open) {
      toast.error(message.error, { id: `iptv-${message.channelId}` });
    }
  });

  useEffect(() => {
    if (!open || !canBrowse || !currentVoiceChannelId) {
      setIsLoading(false);
      return;
    }

    cursor.current = undefined;
    void loadChannels();

    return () => {
      request.current++;
    };
  }, [open, canBrowse, currentVoiceChannelId, loadChannels]);

  useEffect(() => {
    setError("");

    if (!currentVoiceChannelId) {
      setStream(EMPTY_STREAM);

      return;
    }

    let cancelled = false;

    callAction("getStreamState")
      .then((snapshot) => {
        if (!cancelled) setStream(snapshot);
      })
      .catch(() => {});

    return () => {
      cancelled = true;
    };
  }, [currentVoiceChannelId]);

  const run = useCallback(async (call: () => Promise<StreamSnapshot>) => {
    setIsBusy(true);

    try {
      setStream(await call());
      // the panel already shows what changed, so only failures are worth text
      setError("");
    } catch (err) {
      setError(getErrorMessage(err));
    } finally {
      setIsBusy(false);
    }
  }, []);

  // stable identities: the grid holds every channel in the playlist, and a new
  // callback on each keystroke would re-render all of them
  const play = useCallback(
    (id: number) => {
      setError("");

      return run(() => callAction("playChannel", { id }));
    },
    [run],
  );

  const stop = useCallback(() => run(() => callAction("stopStream")), [run]);

  const refresh = useCallback(() => loadChannels(true), [loadChannels]);

  return {
    scan,
    scanBusy,
    canScan,
    controlScan,
    canBrowse,
    canPlay,
    canStop,
    channels,
    error,
    isBusy,
    isDisconnected: !currentVoiceChannelId,
    isLoading,
    listError,
    play,
    refresh,
    stop,
    stream,
  };
};

export { useIptv };
