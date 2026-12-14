import type { ProbeResult } from "./probe-result";
import { Database } from "bun:sqlite";
import type { Compatibility, ScanCommand, ScanStatus } from "../contract";
import { probeTracks, selectTracks, type ProbeStream } from "./codecs";

const HOUR = 60 * 60 * 1000;
const SUCCESS_TTL = 7 * 24 * HOUR;
const FAILURE_TTL = 6 * HOUR;

const keyOf = (url: string) =>
  new Bun.CryptoHasher("sha256").update(url).digest("hex");

type Entry = {
  streams: ProbeStream[] | null;
  failure?: string;
  expires: number;
};

type CacheRow = {
  key: string;
  streams: string | null;
  failure: string | null;
  expires: number;
};

export function describe(
  streams: ProbeStream[] | null,
  profiles: string[],
  failure?: string,
): Compatibility {
  if (!streams) {
    return {
      mode: "failed",
      details: `${failure ?? "Probe failed"}. Play to retry.`,
    };
  }

  const { copyAudio, copyVideo } = selectTracks(streams, profiles);
  const video = streams.find((s) => s.codec_type === "video");
  const audio = streams.find((s) => s.codec_type === "audio");

  const [num, den] = (video?.avg_frame_rate ?? "").split("/").map(Number);
  const fps = num && den ? Number((num / den).toFixed(2)) : 0;

  const details = [
    video?.codec_name?.toUpperCase(),
    video?.width && video.height && `${video.width}×${video.height}`,
    fps && `${fps} fps`,
    video?.field_order &&
      ["tt", "bb", "tb", "bt"].includes(video.field_order) &&
      "Interlaced",
    audio?.codec_name?.toUpperCase(),
  ]
    .filter(Boolean)
    .join(" · ");

  if (copyVideo && copyAudio) return { mode: "direct", details };
  if (copyVideo) return { mode: "audio", details };
  if (copyAudio) return { mode: "video", details };

  return { mode: "both", details };
}

export class ChannelScanner {
  private db?: Database;
  private entries = new Map<string, Entry>();

  private queue: string[] = [];
  private completed = 0;
  private paused = false;
  private playing = false;
  private failed = false;
  private forced = false;

  private timer?: ReturnType<typeof setTimeout>;
  private active?: ReturnType<typeof probeTracks>;
  private draining: Promise<unknown> = Promise.resolve();
  private closed = false;

  constructor(
    path: string,
    private changed: (
      url?: string,
      failure?: string,
      playbackTitle?: string,
    ) => void,
    private logError: (error: unknown) => void,
    private probe = probeTracks,
    private delay = 2000,
  ) {
    // Cache failure must never prevent playback.
    try {
      this.db = new Database(path, { create: true });

      this.db.run(
        "CREATE TABLE IF NOT EXISTS probes (key TEXT PRIMARY KEY, streams TEXT, expires INTEGER NOT NULL, failure TEXT)",
      );

      const columns = this.db
        .query<{ name: string }, []>("PRAGMA table_info(probes)")
        .all();

      if (!columns.some((column) => column.name === "failure")) {
        this.db.run("ALTER TABLE probes ADD COLUMN failure TEXT");
      }

      // Retry legacy failures without diagnostics and TLS failures recorded
      // before FFprobe was given the server's certificate bundle.
      this.db.run(
        `DELETE FROM probes
         WHERE expires <= ?
            OR (streams IS NULL AND (failure IS NULL OR failure LIKE 'TLS connection failed%'))`,
        [Date.now()],
      );

      const rows = this.db.query<CacheRow, []>("SELECT * FROM probes").all();

      for (const row of rows) {
        this.entries.set(row.key, {
          streams: row.streams ? JSON.parse(row.streams) : null,
          expires: row.expires,
          failure: row.failure ?? undefined,
        });
      }
    } catch (error) {
      this.logError(error);
    }
  }

  lookup(url: string) {
    const entry = this.entries.get(keyOf(url));

    return entry && entry.expires > Date.now() ? entry.streams : undefined;
  }

  failureFor(url: string) {
    return this.entries.get(keyOf(url))?.failure;
  }

  save(url: string, result: ProbeResult, playbackTitle?: string) {
    if (this.closed) return;

    const { streams, failure } = result;
    const key = keyOf(url);
    const expires = Date.now() + (streams ? SUCCESS_TTL : FAILURE_TTL);

    this.entries.set(key, { streams, expires, failure });

    try {
      this.db?.run(
        "INSERT OR REPLACE INTO probes (key, streams, expires, failure) VALUES (?, ?, ?, ?)",
        [
          key,
          streams ? JSON.stringify(streams) : null,
          expires,
          failure ?? null,
        ],
      );
    } catch (error) {
      this.logError(error);
    }

    this.schedule(this.delay);

    const context =
      playbackTitle !== undefined
        ? "playback"
        : `scan ${this.completed}/${this.queue.length}`;

    this.changed(
      url,
      failure ? `${context} · ${failure}` : undefined,
      playbackTitle,
    );
  }

  get activeUrl() {
    return this.active ? this.queue[this.completed] : undefined;
  }

  get status(): ScanStatus {
    const total = this.queue.length;
    const completed = this.completed;

    let phase: ScanStatus["phase"] = "running";

    if (this.failed) phase = "error";
    else if (!total) phase = "idle";
    else if (completed === total) phase = "done";
    else if (this.paused) phase = "paused";
    else if (this.playing) phase = "waiting";

    return { total, completed, phase };
  }

  control(command: ScanCommand, urls: string[] = []) {
    if (this.closed) throw new Error("IPTV has stopped.");

    const starting = command === "start" || command === "rescan";

    if (starting || command === "cancel") {
      if (starting && this.completed < this.queue.length && !this.failed) {
        throw new Error("A scan is already in progress.");
      }

      this.stopProbe();

      this.queue = starting ? Array.from(new Set(urls.filter(Boolean))) : [];
      this.forced = command === "rescan";
      this.completed = 0;
      this.paused = false;
      this.failed = false;
    } else if (command === "pause") {
      this.paused = true;
      this.stopProbe();
    } else if (command === "resume") {
      this.paused = false;
    } else {
      throw new Error("Unknown scan command.");
    }

    this.schedule(starting ? 0 : this.delay);
    this.changed();

    return this.status;
  }

  setPlaying(playing: boolean) {
    if (this.playing === playing) return;

    const pending = this.completed < this.queue.length;

    this.playing = playing;

    if (playing) {
      this.stopProbe();
    } else {
      this.schedule(this.delay);
    }

    if (pending) this.changed();
  }

  async waitForStop() {
    await this.draining;
  }

  private stopProbe() {
    clearTimeout(this.timer);
    this.timer = undefined;

    if (this.active) {
      this.draining = this.active.exited;
      this.active.kill();
      this.active = undefined;
    }
  }

  private canProbe() {
    return (
      !this.closed &&
      !this.timer &&
      !this.active &&
      this.status.phase === "running"
    );
  }

  private schedule(delay: number) {
    if (!this.canProbe()) return;

    // Playback can populate the cache while the queue is paused.
    while (
      !this.forced &&
      this.completed < this.queue.length &&
      this.lookup(this.queue[this.completed]!) !== undefined
    ) {
      this.completed++;
    }

    if (this.completed === this.queue.length) return;

    this.timer = setTimeout(() => {
      this.timer = undefined;

      void this.next().catch((error) => {
        this.active = undefined;
        this.failed = true;

        this.logError(error);
        this.changed();
      });
    }, delay);
  }

  private async next() {
    await this.draining;

    if (!this.canProbe()) return;

    const url = this.queue[this.completed]!;
    const child = this.probe(url);

    this.active = child;
    this.changed();

    const result = await child.result;

    if (this.active !== child) return;

    this.active = undefined;
    this.completed++;

    this.save(url, result);
  }

  close() {
    this.closed = true;
    this.stopProbe();
    this.db?.close();
  }
}
