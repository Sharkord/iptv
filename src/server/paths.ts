import path from "path";

// The plugin folder is deleted and rewritten on every update, so the ffmpeg
// binary lives under dataPath, which survives it.
let dataDir = "";

const setDataDir = (value: string): void => {
  dataDir = value;
};

const getBinDir = (): string => path.join(dataDir, "bin");

const getDownloadDir = (): string => path.join(dataDir, "downloads");

const getFfmpegBinaryPath = (): string =>
  path.join(
    getBinDir(),
    process.platform === "win32" ? "ffmpeg.exe" : "ffmpeg",
  );

const getFfprobeBinaryPath = (): string =>
  path.join(
    getBinDir(),
    process.platform === "win32" ? "ffprobe.exe" : "ffprobe",
  );

export {
  getFfprobeBinaryPath,
  getBinDir,
  getDownloadDir,
  getFfmpegBinaryPath,
  setDataDir,
};
