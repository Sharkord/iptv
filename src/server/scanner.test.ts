import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { mkdtempSync, rmSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ChannelScanner, describe } from "./scanner";
import type { ProbeResult } from "./probe-result";
import type { ProbeStream } from "./codecs";

const tracks: ProbeStream[] = [
  {
    codec_type: "video",
    codec_name: "h264",
    profile: "High",
    level: 40,
    pix_fmt: "yuv420p",
    field_order: "progressive",
    has_b_frames: 0,
    width: 1920,
    height: 1080,
    avg_frame_rate: "25/1",
  },
  {
    codec_type: "audio",
    codec_name: "opus",
    channels: 2,
    sample_rate: "48000",
  },
];

async function until(done: () => boolean) {
  const limit = Date.now() + 1500;

  while (!done()) {
    if (Date.now() > limit) {
      throw new Error("Scan did not reach expected state");
    }

    await Bun.sleep(2);
  }
}

function harness(path = ":memory:") {
  const calls: string[] = [];
  const errors: unknown[] = [];
  const failures: string[] = [];

  let finish!: (streams: ProbeStream[] | null) => void;
  let killed = 0;

  const scanner = new ChannelScanner(
    path,
    (_, reason) => {
      if (reason) failures.push(reason);
    },
    (e) => errors.push(e),
    (url) => {
      calls.push(url);

      const result = new Promise<ProbeResult>((resolve) => {
        finish = (streams) =>
          resolve(
            streams
              ? { streams }
              : { streams: null, failure: "HTTP 403 Forbidden" },
          );
      });

      return {
        result,
        exited: result.then(() => 0),
        kill: () => {
          killed++;
          finish(null);
        },
      };
    },
    15,
  );

  return {
    scanner,
    calls,
    failures,
    errors,
    finish: (streams: ProbeStream[] | null) => finish(streams),
    killed: () => killed,
  };
}

test("scans only on request, one URL at a time with a delay, and skips duplicates", async () => {
  const { scanner, calls, finish, failures } = harness();

  try {
    expect(scanner.status.phase).toBe("idle");
    expect(calls).toEqual([]);

    scanner.control("start", ["a", "b", "a"]);
    await until(() => calls.length === 1);
    await Bun.sleep(25);
    expect(calls).toEqual(["a"]);
    expect(scanner.activeUrl).toBe("a");

    finish(tracks);
    await Bun.sleep(2);
    expect(calls.length).toBe(1);
    expect(scanner.activeUrl).toBeUndefined();

    await until(() => calls.length === 2);

    expect(scanner.activeUrl).toBe("b");

    finish(null);
    await until(() => scanner.status.phase === "done");

    expect(scanner.activeUrl).toBeUndefined();
    expect(failures).toEqual(["scan 2/2 · HTTP 403 Forbidden"]);

    expect(scanner.control("start", ["a", "b"])).toEqual({
      phase: "done",
      total: 2,
      completed: 2,
    });
    expect(calls).toEqual(["a", "b"]);

    scanner.control("rescan", ["a", "b"]);
    await until(() => calls.length === 3);

    scanner.control("cancel");

    expect(scanner.activeUrl).toBeUndefined();
    expect(scanner.lookup("a")).toEqual(tracks);
    expect(scanner.status.phase).toBe("idle");
  } finally {
    scanner.close();
  }
});

test("playback interrupts a probe, never saves cancellation as a failure, and respects manual pause", async () => {
  const { scanner, calls, killed, failures } = harness();

  try {
    scanner.setPlaying(true);
    expect(scanner.control("start", ["a", "b"]).phase).toBe("waiting");
    await Bun.sleep(25);
    expect(calls.length).toBe(0);

    scanner.setPlaying(false);
    await until(() => calls.length === 1);

    scanner.setPlaying(true);
    await scanner.waitForStop();

    expect(killed()).toBe(1);
    expect(scanner.activeUrl).toBeUndefined();
    expect(scanner.lookup("a")).toBeUndefined();
    expect(scanner.status.completed).toBe(0);

    scanner.save("a", { streams: tracks });
    scanner.control("pause");
    scanner.setPlaying(false);
    await Bun.sleep(25);
    expect(scanner.status.phase).toBe("paused");

    scanner.control("resume");
    await until(() => calls.length === 2);
    expect(calls).toEqual(["a", "b"]);

    scanner.control("pause");
    scanner.control("resume");
    await until(() => calls.length === 3);
    expect(calls[2]).toBe("b");

    scanner.control("cancel");
    expect(killed()).toBe(3);
    await scanner.waitForStop();

    expect(failures).toEqual([]);
  } finally {
    scanner.close();
  }
});

test("SQLite keeps metadata across restarts without provider URLs, with separate expiry for failures", () => {
  const dir = mkdtempSync(join(tmpdir(), "iptv-test-"));
  const file = join(dir, "cache.sqlite");
  const url = "https://example.com/private-provider-password/123";

  const now = Date.now;
  const first = harness(file);

  try {
    first.scanner.save(url, { streams: tracks });
    first.scanner.save("bad", { streams: null, failure: "Connection refused" });

    expect(first.errors).toEqual([]);
    first.scanner.close();

    expect(readFileSync(file).includes("private-provider-password")).toBe(
      false,
    );

    const { scanner, errors } = harness(file);

    try {
      expect(errors).toEqual([]);
      expect(scanner.status.phase).toBe("idle");
      expect(scanner.lookup(url)).toEqual(tracks);
      expect(scanner.lookup("bad")).toBeNull();
      expect(scanner.failureFor("bad")).toBe("Connection refused");

      const start = now();
      Date.now = () => start + 7 * 3600000;
      expect(scanner.lookup("bad")).toBeUndefined();
      expect(scanner.lookup(url)).toEqual(tracks);

      Date.now = () => start + 8 * 24 * 3600000;
      expect(scanner.lookup(url)).toBeUndefined();
    } finally {
      scanner.close();
    }
  } finally {
    Date.now = now;
    rmSync(dir, { recursive: true, force: true });
  }
});

test("badges follow the current router and include format details", () => {
  expect(describe(tracks, ["640032"])).toEqual({
    mode: "direct",
    details: "H264 · 1920×1080 · 25 fps · OPUS",
  });
  expect(describe(tracks, []).mode).toBe("video");

  const aac = { ...tracks[1]!, codec_name: "aac" };

  expect(describe([tracks[0]!, aac], ["640032"]).mode).toBe("audio");
  expect(
    describe([{ ...tracks[0]!, field_order: "tt" }, aac], ["640032"]).mode,
  ).toBe("both");

  expect(describe(null, []).mode).toBe("failed");
});

test("upgrading the cache retries legacy failures and preserves successful probes", () => {
  const dir = mkdtempSync(join(tmpdir(), "iptv-upgrade-"));
  const file = join(dir, "cache.sqlite");
  const db = new Database(file, { create: true });

  db.run(
    "CREATE TABLE probes (key TEXT PRIMARY KEY, streams TEXT, expires INTEGER NOT NULL)",
  );

  for (const url of ["ok", "bad"]) {
    const key = new Bun.CryptoHasher("sha256").update(url).digest("hex");

    db.run("INSERT INTO probes VALUES (?, ?, ?)", [
      key,
      url === "ok" ? JSON.stringify(tracks) : null,
      Date.now() + 60000,
    ]);
  }

  db.close();

  const { scanner, errors, failures } = harness(file);

  try {
    expect(errors).toEqual([]);
    expect(scanner.lookup("ok")).toEqual(tracks);
    expect(scanner.lookup("bad")).toBeUndefined();

    scanner.save(
      "bad",
      { streams: null, failure: "HTTP 404 Not Found" },
      "Channel",
    );

    expect(failures).toEqual(["playback · HTTP 404 Not Found"]);
  } finally {
    scanner.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("the CA bundle upgrade only expires legacy TLS failures", () => {
  const dir = mkdtempSync(join(tmpdir(), "iptv-tls-"));
  const file = join(dir, "cache.sqlite");

  const first = harness(file);

  first.scanner.save("old", {
    streams: null,
    failure: "TLS connection failed (AVERROR -5, exit 1)",
  });
  first.scanner.save("new", {
    streams: null,
    failure: "TLS certificate verification failed",
  });
  first.scanner.save("blocked", {
    streams: null,
    failure: "HTTP 403 Forbidden",
  });
  first.scanner.close();

  const { scanner } = harness(file);

  try {
    expect(scanner.lookup("old")).toBeUndefined();
    expect(scanner.lookup("new")).toBeNull();
    expect(scanner.lookup("blocked")).toBeNull();
  } finally {
    scanner.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
