import Fuse from "fuse.js";
import { parse, type PlaylistItem } from "iptv-playlist-parser";
import type { IptvChannel } from "../contract";

type PlaylistCache = {
  url: string;
  items: PlaylistItem[];
  fuse: Fuse<PlaylistItem> | null;
};

const cache: PlaylistCache = { url: "", items: [], fuse: null };

// a second caller while the first is still fetching gets the same request
let inFlight: Promise<PlaylistItem[]> | null = null;
// aborted by invalidatePlaylist, which runs on unload and on a URL change
let controller = new AbortController();

const createPlaylistFuse = (items: PlaylistItem[]) =>
  new Fuse(items, {
    keys: [
      { name: "name", weight: 0.7 },
      { name: "tvg.name", weight: 0.2 },
      { name: "group.title", weight: 0.1 },
    ],
    includeScore: true,
    threshold: 0.4,
    ignoreLocation: true,
    minMatchCharLength: 2,
  });

const assertPlaylistUrl = (value: string): string => {
  const url = value.trim();

  if (!url) {
    throw new Error(
      "No playlist URL configured. Add one in the plugin settings.",
    );
  }

  if (!/^https?:\/\//i.test(url) || !URL.canParse(url)) {
    throw new Error(
      "The playlist setting must be an http(s) URL pointing at an .m3u playlist.",
    );
  }

  return url;
};

const fetchPlaylist = async (url: string): Promise<string> => {
  const { signal } = controller;

  try {
    // some providers answer a bare fetch with a redirect to an error page
    const response = await fetch(url, {
      headers: { "user-agent": "Mozilla/5.0" },
      redirect: "follow",
      signal,
    });

    if (!response.ok) {
      throw new Error(
        `Playlist request failed: ${response.status} ${response.statusText}`,
      );
    }

    return await response.text();
  } catch (error) {
    if (signal.aborted) {
      throw new Error("The playlist changed. Refresh to try again.");
    }

    throw error;
  }
};

const loadPlaylist = async (
  settingValue: string,
  options: { refresh?: boolean } = {},
): Promise<PlaylistItem[]> => {
  const url = assertPlaylistUrl(settingValue);
  const isCached = url === cache.url && cache.items.length > 0;

  if (isCached && !options.refresh) return cache.items;
  if (inFlight) return inFlight;

  const request = fetchPlaylist(url).then((raw) => {
    if (request !== inFlight) {
      throw new Error("The playlist changed. Refresh to try again.");
    }

    const items = parse(raw).items;

    if (items.length === 0) {
      throw new Error("The playlist was fetched but holds no channels.");
    }

    cache.url = url;
    cache.items = items;
    cache.fuse = createPlaylistFuse(items);

    return items;
  });

  inFlight = request;

  try {
    return await request;
  } finally {
    if (inFlight === request) inFlight = null;
  }
};

const invalidatePlaylist = (): void => {
  controller.abort();
  controller = new AbortController();
  inFlight = null;
  cache.url = "";
  cache.items = [];
  cache.fuse = null;
};

const toChannel = (item: PlaylistItem, id: number): IptvChannel => ({
  id,
  name: item.name || item.tvg?.name || `Channel ${id + 1}`,
  logo: item.tvg?.logo || null,
  group: item.group?.title || null,
});

const getChannelAt = (id: number): PlaylistItem | undefined => cache.items[id];

const findClosestChannel = (query: string): PlaylistItem | null =>
  cache.fuse?.search(query, { limit: 1 })[0]?.item ?? null;

export {
  findClosestChannel,
  getChannelAt,
  invalidatePlaylist,
  loadPlaylist,
  toChannel,
};
