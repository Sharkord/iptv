# IPTV

A simple IPTV plugin for Sharkord that allows you to restream IPTV channels to your Sharkord voice channels. It uses ffmpeg to restream the channels and supports both HLS and RTMP streams.

## Screenshots

![ss](https://i.imgur.com/HGcVKhC.png)

## Dependencies

The plugin downloads FFmpeg and FFprobe on first use. Existing installations download only the missing binary. FFprobe 9.1 comes from the platform-specific `@generativenoise/ffprobe-*` npm packages, verified against pinned SHA-512 checksums.

## Manual Installation

1. Download the latest release from the [Releases](https://github.com/Sharkord/iptv/releases) page.
2. Move the `iptv` folder to your Sharkord plugins directory, typically located at `~/.config/sharkord/plugins`. See: [Data Dir](https://sharkord.com/docs/data-dir).

## Settings

- `playlistUrl`: The URL of your `.m3u` playlist. Stored write-only, since provider URLs usually carry credentials.
- `videoBitrate`: Target bitrate when converting video to H.264, e.g. `2500k`. Copied video keeps its original bitrate.

## Voice playback

The plugin reuses fresh probe results. When a channel has no usable result, the plugin reads stream metadata with FFprobe before opening it for playback. The probe closes before playback starts and times out after 10 seconds. The native Sharkord voice tile and controls work as usual.

The plugin copies compatible progressive H.264 with a router-supported profile and no frame reordering. Interlaced video, HEVC and uncertain video formats use the H.264 encoder. Mono or stereo 48 kHz Opus passes through independently. Other audio, including AAC and MP2, converts to Opus. The plugin debug log shows the decision for each track under `IPTV track selection`.

## Channel browser

Admins get a TV button in the top bar. It opens a searchable grid of every channel in the playlist, with the logo each entry declares, and clicking one streams it into the voice channel you are currently in. The button and grid need the plugin's **Use the channel browser** permission, which only owners have by default. Grant it to roles under Server Settings → Plugins → Permissions.

### Optional channel scan

You can play any channel without scanning first. **Scan channels** checks the playlist one unique stream URL at a time, waiting two seconds between probes. It continues when the popover closes, pauses while IPTV is starting or playing anywhere on the server, and resumes when the last stream stops. You can also pause, resume or cancel it manually.

Each badge shows whether both tracks pass through or whether audio, video or both need encoding. Hover over the tile for format details. For **Probe failed**, hover over the tile to see the saved reason. The plugin error log includes the channel, scan position or playback context, and the diagnostic. Playing that channel retries the probe. Cancelling or pausing a scan does not log a failure.

The plugin saves each result in SQLite under its data directory, keyed by a SHA-256 hash of the URL. Successful results last seven days and failed checks last six hours. **Scan channels** skips fresh results, including those from normal playback. **Rescan all** checks every URL again. After a restart, start a scan to continue from saved results.

## Commands

- `/iptv_play <channel_name>`: Finds the closest matching channel in the playlist and starts streaming it. Needs `JOIN_VOICE_CHANNELS` and the plugin's **Play channels from chat** permission (everyone by default).
- `/iptv_play_direct <stream_url> [stream_name]`: Streams a direct media URL (not a playlist). Needs `MANAGE_PLUGINS`, because it makes the server fetch an arbitrary URL.
- `/iptv_stop`: Stops the stream in your voice channel. Same permissions as `/iptv_play`.
- `/iptv_clean`: Stops every IPTV stream on the server. Needs `MANAGE_PLUGINS`.

## Development

```bash
bun run setup        # clones the Sharkord SDK and plugin builder into .repos
bun dev              # rebuilds on save and installs into SHARKORD_PLUGINS_PATH (.env)
bun run build        # release build
bun run test
bun run check-types
```
