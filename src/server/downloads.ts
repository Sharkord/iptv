import type { PluginContext } from "@sharkord/plugin-sdk";
import fs from "fs/promises";
import path from "path";
import {
  getBinDir,
  getDownloadDir,
  getFfmpegBinaryPath,
  getFfprobeBinaryPath,
} from "./paths";
import { pathExists } from "./utils";

type TDownloadLogger = Pick<PluginContext["logger"], "log" | "error">;

const downloadPaths: {
  [key: string]: {
    ffmpeg: string;
  };
} = {
  linux_x64: {
    ffmpeg:
      "https://github.com/diogomartino/plugin-binaries/releases/latest/download/ffmpeg-linux-x64.tar.gz",
  },
  linux_arm64: {
    ffmpeg:
      "https://github.com/diogomartino/plugin-binaries/releases/latest/download/ffmpeg-linux-arm64.tar.gz",
  },
  win32_x64: {
    ffmpeg:
      "https://github.com/diogomartino/plugin-binaries/releases/latest/download/ffmpeg-win64.tar.gz",
  },
};

const ensureDir = async (dir: string, logger?: TDownloadLogger) => {
  try {
    await fs.mkdir(dir, { recursive: true });
  } catch (err) {
    logger?.error(`Failed to create directory ${dir}:`, err);
    throw err;
  }
};

const getPlatformArch = (): string => `${process.platform}_${process.arch}`;

const getFfmpegBinaryName = (): string => path.basename(getFfmpegBinaryPath());

const findFileRecursive = async (
  rootDir: string,
  fileName: string,
): Promise<string | null> => {
  const entries = await fs.readdir(rootDir, { withFileTypes: true });

  for (const entry of entries) {
    const entryPath = path.join(rootDir, entry.name);

    if (entry.isFile() && entry.name === fileName) {
      return entryPath;
    }

    if (entry.isDirectory()) {
      const nestedPath = await findFileRecursive(entryPath, fileName);

      if (nestedPath) {
        return nestedPath;
      }
    }
  }

  return null;
};

const extractArchive = async (
  archivePath: string,
  extractPath: string,
  logger: TDownloadLogger,
): Promise<void> => {
  await ensureDir(extractPath, logger);
  logger.log(`Extracting archive ${archivePath} to ${extractPath}`);

  const tarball = await Bun.file(archivePath).bytes();
  const archive = new Bun.Archive(tarball);
  const entryCount = await archive.extract(extractPath);

  logger.log(`Extracted ${entryCount} entries from ${archivePath}`);
};

const downloadFile = async (
  url: string,
  outputPath: string,
  logger: TDownloadLogger,
  signal: AbortSignal,
): Promise<void> => {
  await ensureDir(path.dirname(outputPath), logger);
  logger.log(`Starting download from ${url} to ${outputPath}`);

  const res = await fetch(url, { signal });

  if (!res.ok) {
    throw new Error(`Failed to download file: ${res.status} ${res.statusText}`);
  }

  if (!res.body) {
    throw new Error(`Download response has no body: ${url}`);
  }

  const totalBytesHeader = res.headers.get("content-length");
  const totalBytes = totalBytesHeader ? Number(totalBytesHeader) : NaN;
  const hasTotalBytes = Number.isFinite(totalBytes) && totalBytes > 0;
  const file = await fs.open(outputPath, "w");
  const reader = res.body.getReader();

  let downloadedBytes = 0;
  let lastLoggedPercent = -1;
  let lastLoggedBytes = 0;

  try {
    while (true) {
      const { done, value } = await reader.read();

      if (done) {
        break;
      }

      if (!value) {
        continue;
      }

      await file.write(value);

      downloadedBytes += value.byteLength;

      if (hasTotalBytes) {
        const percent = Math.floor((downloadedBytes / totalBytes) * 100);

        if (percent >= lastLoggedPercent + 10 || percent === 100) {
          logger.log(
            `Downloading ${path.basename(outputPath)}: ${percent}% (${downloadedBytes}/${totalBytes} bytes)`,
          );

          lastLoggedPercent = percent;
        }

        continue;
      }

      const byteLogStep = 5 * 1024 * 1024;

      if (downloadedBytes - lastLoggedBytes >= byteLogStep) {
        logger.log(
          `Downloading ${path.basename(outputPath)}: ${downloadedBytes} bytes`,
        );
        lastLoggedBytes = downloadedBytes;
      }
    }
  } finally {
    try {
      reader.releaseLock();
    } catch {}

    await file.close();
  }

  if (hasTotalBytes) {
    logger.log(
      `Finished downloading ${path.basename(outputPath)}: ${downloadedBytes}/${totalBytes} bytes`,
    );
    return;
  }

  logger.log(
    `Finished downloading ${path.basename(outputPath)}: ${downloadedBytes} bytes`,
  );
};

const ensureBinaryTargetPath = async (
  binaryPath: string,
  logger: TDownloadLogger,
): Promise<void> => {
  await ensureDir(getBinDir(), logger);

  if (!(await pathExists(binaryPath))) {
    return;
  }

  const existing = await fs.stat(binaryPath);

  if (existing.isDirectory()) {
    logger.log(`Removing stale directory at ${binaryPath}`);
    await fs.rm(binaryPath, { recursive: true, force: true });
  }
};

const makeExecutable = async (binaryPath: string): Promise<void> => {
  if (process.platform !== "win32") {
    await fs.chmod(binaryPath, 0o755);
  }
};

const getDownloadUrl = (arch: string, binary: "ffmpeg"): string => {
  const url = downloadPaths[arch]?.[binary];

  if (!url) {
    throw new Error(
      `No ${binary} download URL configured for architecture: ${arch}`,
    );
  }

  return url;
};

const downloadFFmpeg = async (
  logger: TDownloadLogger,
  signal: AbortSignal,
) => {
  const arch = getPlatformArch();
  const url = getDownloadUrl(arch, "ffmpeg");
  const binaryName = getFfmpegBinaryName();
  const binaryPath = getFfmpegBinaryPath();

  logger.log(`Downloading FFmpeg for architecture: ${arch} from URL: ${url}`);

  const urlFilename = path.basename(new URL(url).pathname);
  const extractedName = urlFilename.replace(/\.tar\.gz$/, "");
  const archivePath = path.join(getDownloadDir(), `ffmpeg_${arch}.tar.gz`);
  const extractPath = path.join(getDownloadDir(), `ffmpeg_extract_${arch}`);

  await ensureDir(getDownloadDir(), logger);
  await ensureBinaryTargetPath(binaryPath, logger);

  await fs.rm(extractPath, { recursive: true, force: true });

  await downloadFile(url, archivePath, logger, signal);

  await extractArchive(archivePath, extractPath, logger);

  const extractedBinaryPath =
    (await findFileRecursive(extractPath, extractedName)) ??
    (await findFileRecursive(extractPath, binaryName));

  if (!extractedBinaryPath) {
    throw new Error(
      `Could not find ${extractedName} or ${binaryName} in extracted archive: ${archivePath}`,
    );
  }

  await fs.copyFile(extractedBinaryPath, binaryPath);
  await makeExecutable(binaryPath);
  await fs.rm(extractPath, { recursive: true, force: true });

  logger.log(`FFmpeg downloaded successfully to ${binaryPath}`);
};

// The plugin-binaries archives only contain FFmpeg. Pin the standalone
// FFprobe release and verify it before moving it into the executable path.
const probeHashes: Record<string, string> = {
  "linux-x64":
    "+kEcZ7QrBLuE/PBjZPl+i0iXNpf5WmOGB2n9vXy9HIRBjHsPTR6FFtcflogWM5yDG0zCqllRLa32B4adyqHxow==",
  "linux-arm64":
    "v+cUubUAA/2YakNgtXlWdoHsQulGLiFvlUKxptRprVlfxAEht84RBEN56ATNjhLbVe+SOzFc3t+el7Gu9Orcog==",
  "win32-x64":
    "PhOZMBuj+Wb3OdSyfatBN8iObu0/q7yCzD4DUOa0TOUEedGBH9HTfRjIErBVYs/yuwHrCJVnJ0JgMG48vrvimw==",
};

const downloadFFprobe = async (
  logger: TDownloadLogger,
  signal: AbortSignal,
) => {
  const arch = `${process.platform}-${process.arch}`;
  const hash = probeHashes[arch];

  if (!hash) throw new Error(`No FFprobe build available for ${arch}`);

  const name = `ffprobe-${arch}`;
  const url = `https://registry.npmjs.org/@generativenoise/${name}/-/${name}-9.1.0.tgz`;

  const target = getFfprobeBinaryPath();
  const archive = path.join(getDownloadDir(), "ffprobe.tgz");
  const dir = path.join(getDownloadDir(), "ffprobe");

  await ensureBinaryTargetPath(target, logger);
  await downloadFile(url, archive, logger, signal);

  const digest = new Bun.CryptoHasher("sha512")
    .update(await Bun.file(archive).bytes())
    .digest("base64");

  if (digest !== hash) throw new Error("FFprobe checksum mismatch");

  await extractArchive(archive, dir, logger);

  const binary = path.join(dir, "package", "bin", path.basename(target));

  await makeExecutable(binary);
  await fs.rename(binary, target);
};

const ensureBinary = async (
  binaryPath: string,
  download: (logger: TDownloadLogger, signal: AbortSignal) => Promise<void>,
  logger: TDownloadLogger,
  signal: AbortSignal,
): Promise<void> => {
  if (await pathExists(binaryPath)) {
    const stats = await fs.stat(binaryPath);

    if (stats.isFile()) {
      logger.log(`Using existing binary at ${binaryPath}`);
      return;
    }
  }

  logger.log(`Binary missing at ${binaryPath}, starting download`);
  await download(logger, signal);
};

const areRequiredBinariesPresent = async (): Promise<boolean> => {
  return (
    (await Bun.file(getFfmpegBinaryPath()).exists()) &&
    (await Bun.file(getFfprobeBinaryPath()).exists())
  );
};

const ensureRequiredBinaries = async (
  logger: TDownloadLogger,
  signal: AbortSignal,
) => {
  logger.log("Ensuring required binaries are available");

  await ensureBinary(getFfmpegBinaryPath(), downloadFFmpeg, logger, signal);
  await ensureBinary(getFfprobeBinaryPath(), downloadFFprobe, logger, signal);

  try {
    logger.log(`Cleaning temporary download directory ${getDownloadDir()}`);
    await fs.rm(getDownloadDir(), { recursive: true, force: true });
  } catch {
    // ignore
  }

  logger.log("Required binaries are available");
};

export { areRequiredBinariesPresent, ensureRequiredBinaries };
export type { TDownloadLogger };
