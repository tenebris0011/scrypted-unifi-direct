# UniFi Direct — UniFi Protect cameras with no NVR

[![license: Unlicense](https://img.shields.io/badge/license-Unlicense-blue.svg)](https://unlicense.org)

**Use UniFi Protect cameras with no NVR, Cloud Key, or Console.** A standalone
Node.js service that talks **directly** to Ubiquiti UniFi Protect cameras: it
emulates the UniFi controller, so each camera streams live **RTSP** video and
audio, full-resolution snapshots, and **on-camera person / vehicle / animal
detection** with zones. Point Frigate, go2rtc, Home Assistant, BirdNET-Go, VLC or
any RTSP client at it. No Protect NVR, Cloud Key, Console, or Scrypted required.

Built against **UVC G5 Turret Ultra** firmware 5.3.90. The patched Opus profile
has been booted and validated on camera hardware: mono 32 kHz capture, fullband
Opus at 128 kbit/s CBR, standards-compliant 48 kHz RTP signaling, 20 ms packets,
and exact +960 timestamps. Other UniFi / Ubiquiti camera models should work;
model-specific capabilities are auto-detected and the settings surface adapts.

> This project began as a Scrypted plugin. It now runs on its own; the media,
> controller-emulation, zone and detection code is unchanged.

## Features

| Feature | Status |
|---|---|
| **Live video** (H.264, up to 2688×1512) on stable RTSP URLs — no transcoding, no ffmpeg in the media path | ✅ |
| **Audio** (standards-compliant mono Opus at 48 kHz RTP / 128 or 96 kbit/s CBR on validated patched firmware; AAC fallback) | ✅ |
| **Snapshots** — full-resolution, decoded from the live keyframe like Protect does, any size via `?width=`, with a configurable cache | ✅ |
| **On-camera detections** — person / vehicle / animal / package + motion, over MQTT (with Home Assistant discovery) and a server-sent event stream | ✅ |
| **Detection zones** — smart-detect, exclude, line-crossing, loiter, motion, and privacy masks, applied over the management channel | ✅ |
| **Camera settings** — image (ISP), video (bitrate/fps/keyframe), audio, overlay (OSD), status light, name — with per-model capability gating | ✅ |
| **Secondary stream** — optional concurrent 720p/360p stream per camera, e.g. for Frigate's `detect` role | ✅ |
| **Audio-only RTSP endpoint** — stable native-audio URL per camera (`rtsp://host:17553/<MAC>`) for soundscape analyzers like **BirdNET-Go** | ✅ |
| **Web UI + HTTP API** — add cameras, edit settings and zones, view snapshots and live events | ✅ |

## Quick start

### Docker

```sh
mkdir -p config && cp config.example.json config/config.json   # edit it
make build
```

| Command | |
|---|---|
| `make build` | build the latest image, start the container, remove superseded builds |
| `make rebuild` | stop the container, rebuild, start again |
| `make clean` | remove the container, the image and old builds (keeps `config/`) |
| `make logs` | follow the log |

Use `make build COMPOSE="podman compose" DOCKER=podman` with Podman.
`docker-compose.yml` uses host networking, which is the simplest way to let
cameras connect back to the service. State (TLS identity, camera settings,
zones) is kept in `config/data/`.

The container runs as the unprivileged `node` user (uid 1000), which must be
able to read and write `config/`. When upgrading from an image that ran as root,
or if your own uid is not 1000, hand the folder over once:

```sh
docker compose build
docker compose run --rm --user root --entrypoint chown unifi-direct -R node:node /config
```

### Node.js

Requires Node.js 20+ and `ffmpeg` on the `PATH` (used only for snapshots).

```sh
npm ci
npm run build
cp config.example.json config.json   # edit it
npm start                            # or: node dist/main.js --config config.json
```

A systemd unit is provided in `contrib/unifi-direct.service`.

### Then

1. Open the web UI at `http://<host>:7880/` (enter your `httpToken`).
2. Cameras listed in `config.json` appear automatically; others can be added
   with **Add camera** (IP, local username and password). The service repoints
   each camera's controller address at this host, runs adoption, and the camera
   comes online.
3. Copy the RTSP URLs shown on each camera card into your NVR / client.

## Using the streams

Every camera gets stable URLs on the RTSP port (default `7447`). `<camera>` is
the camera's name as a slug (`Front Door` → `front-door`), its MAC, or its id:

| URL | Stream |
|---|---|
| `rtsp://<host>:7447/<camera>` | primary channel (the camera's *Stream Channel*, default high) |
| `rtsp://<host>:7447/<camera>/sub` | secondary stream (when *Secondary Stream* is set) |
| `rtsp://<host>:7447/<camera>/high` · `/medium` · `/low` | a specific channel, if offered |
| `rtsp://<host>:17553/<MAC>` | audio only (when *Audio RTSP endpoint* is on) |

Streams use RTP over TCP (interleaved); clients must use TCP transport
(`-rtsp_transport tcp`). By default every offered stream is kept running so
clients start instantly from the buffered GOP and snapshots stay fresh; turn
off *Keep streams warm* to stop a camera's push 60 s after its last client.

**Frigate** (via its bundled go2rtc):

```yaml
go2rtc:
  streams:
    front_door: rtsp://192.168.1.100:7447/front-door
    front_door_sub: rtsp://192.168.1.100:7447/front-door/sub
cameras:
  front_door:
    ffmpeg:
      inputs:
        - path: rtsp://127.0.0.1:8554/front_door
          input_args: preset-rtsp-restream
          roles: [record]
        - path: rtsp://127.0.0.1:8554/front_door_sub
          input_args: preset-rtsp-restream
          roles: [detect]
```

**Home Assistant**: use the *Generic Camera* integration with the RTSP URL as the
stream source and `http://<host>:7880/api/cameras/<camera>/snapshot.jpg?width=1280&token=<httpToken>`
as the still image URL; motion and object sensors arrive through MQTT discovery.

## Configuration

`config.json` (all keys optional except `hostAddress`):

| Key | Default | |
|---|---|---|
| `hostAddress` | — | IP of this host **as the cameras reach it**. Cameras are paired to it and push video to it. |
| `dataDir` | `./data` next to the config | Persistent state: TLS identity, camera settings, zones. Holds camera passwords — keep it private. |
| `rtspPort` | `7447` | Stable RTSP port. |
| `httpPort` | `7880` | HTTP API and web UI (`0` disables). |
| `httpBind` | all interfaces | Bind address for the HTTP API. |
| `httpToken` | — | Token for the API (`Authorization: Bearer`, basic-auth password, or `?token=`). **Required** unless `httpBind` is a loopback address or `httpPort` is `0`; the example value is rejected. Generate one with `openssl rand -hex 32`. |
| `ffmpegPath` | `ffmpeg` | ffmpeg used for snapshot decode/resize. |
| `debugLog` / `debugLogPath` | `false` / `/tmp/unifi-direct.log` | Mirror diagnostic events to a file (rotated at 5 MB). |
| `cameras[]` | `[]` | `{ host, username, password, name?, settings? }`. Credentials are kept in sync with the file; `settings` (any key from the settings API) is applied once, when the camera is first seen. |
| `mqtt` | off | `{ url, username?, password?, topicPrefix?, homeAssistantDiscovery?, discoveryPrefix? }` |

Environment overrides: `UNIFI_DIRECT_CONFIG`, `UNIFI_DIRECT_HOST_ADDRESS`,
`UNIFI_DIRECT_DATA_DIR`, `UNIFI_DIRECT_RTSP_PORT`, `UNIFI_DIRECT_HTTP_PORT`,
`UNIFI_DIRECT_HTTP_BIND`, `UNIFI_DIRECT_HTTP_TOKEN`, `UNIFI_DIRECT_DEBUG_LOG`,
`UNIFI_DIRECT_DEBUG_LOG_PATH`, `UNIFI_DIRECT_MQTT_URL`,
`UNIFI_DIRECT_MQTT_USERNAME`, `UNIFI_DIRECT_MQTT_PASSWORD`, `FFMPEG_PATH`.

## HTTP API

| Method & path | |
|---|---|
| `GET /api/status` | service status |
| `GET /api/cameras` | cameras with stream URLs, online and motion state |
| `POST /api/cameras` | add `{host, username, password, name?}` (probes the camera) |
| `GET /api/cameras/:camera` · `DELETE …` | one camera · remove it and its stored state |
| `GET /api/cameras/:camera/settings` | all settings, as `{key, title, group, type, value, choices, …}` |
| `PUT /api/cameras/:camera/settings` | apply `{ "<key>": value, … }`; changing `host` must include `password` |
| `GET /api/cameras/:camera/snapshot.jpg` | JPEG; optional `?width=&height=` |
| `GET /api/events` | server-sent events: `online`, `motion`, `detection`, `streams` |
| `GET /healthz` | liveness (no auth) |

```sh
curl -H "Authorization: Bearer $TOKEN" http://host:7880/api/cameras
curl -X PUT -H "Authorization: Bearer $TOKEN" -d '{"substream":"medium"}' \
     http://host:7880/api/cameras/front-door/settings
curl -o snap.jpg "http://host:7880/api/cameras/front-door/snapshot.jpg?width=1280&token=$TOKEN"
```

Zones are settings too: add a name to `zoneNames`, then set
`z:<name>:type`, `z:<name>:points` (JSON list of `[x, y]` points, 0–1), and the
type-specific keys the settings list shows. The camera password is write-only:
it is never returned by the API.

## MQTT

With `mqtt` configured, the service publishes (prefix `unifi-direct`,
`<camera>` = camera id):

| Topic | Payload |
|---|---|
| `unifi-direct/status` | `online` / `offline` (retained, last will) |
| `unifi-direct/<camera>/online` | `ON` / `OFF` — management connection |
| `unifi-direct/<camera>/motion` | `ON` / `OFF` |
| `unifi-direct/<camera>/person` · `vehicle` · `animal` · `package` | `ON` while detected, `OFF` 10 s after |
| `unifi-direct/<camera>/detection` | JSON detection updates (class, score, bounding box, tracker id) |
| `unifi-direct/<camera>/snapshot` | JPEG at the start of each motion event |
| `unifi-direct/<camera>/rtsp` | primary RTSP URL |

Home Assistant discovery (on by default) creates a device per camera with
motion, per-class occupancy, connectivity, and an event-snapshot camera entity.

## How it works

UniFi cameras have **no RTSP** and don't serve pull-based video; they *push* their
streams to whatever controller they're adopted by. This service stands in as that
controller:

1. **Controller emulation** (`src/controller-emulator.ts`) — a TLS management
   server (camera port `7442`) that runs the UniFi adoption handshake. Each camera
   is pointed at this host via its `controller.addr` and connects here.
2. **Direct stream** (`src/direct-stream.ts`) — commands the camera to push its
   `extendedFlv` stream over TCP and strips UniFi's proprietary variable-length
   trailers back to standard FLV.
3. **Native RTSP** (`src/native-rtsp.ts` + `src/rtsp-session.ts`) — the FLV is
   demuxed and RTP-packetized in pure JS (H.264 RFC 6184, AAC RFC 3640, or Opus
   RFC 7587) and served
   by an in-process RTSP server — no re-encode, no ffmpeg subprocess, no external
   media server. A stable RTSP gateway (`src/rtsp-gateway.ts`) gives each camera
   fixed URLs and hands clients to the live stream.
4. **Management commands** — settings, detection enables, and all zone types are
   applied with the same `Change*Settings` messages Protect uses (not the camera's
   local HTTP API), for true parity.

Snapshots are decoded from the prebuffered high-resolution keyframe — the same
mechanism Protect's media server uses, because these cameras have no full-res still
API of their own.

## Requirements

- **Network path camera → service host.** Each camera must be able to open TCP
  connections back to the service host on the management port (`7442`) and the
  video push ports (`17550`–`17552`, one fixed port per stream track, shared by
  all cameras). If your cameras are on a separate VLAN, allow that inbound
  traffic to the service host.
- Node.js 20+ and ffmpeg, or Docker.
- Camera **local credentials** (username/password for the camera's own
  `/api/1.1/` API).
- The camera must be **un-adopted** from any other Protect controller (or you must
  be willing to point its `controller.addr` here).
- The 48 kHz Opus path requires the matching patched G5 Turret Ultra firmware.
  It has been validated on the target camera/firmware combination but remains a
  custom image; retain a tested backup and recovery path before flashing another
  device.

## Network security and trust model

UniFi Direct is designed for a trusted LAN or a camera VLAN with explicit
firewall rules. Its camera-facing services are not authenticated:

- Management WebSocket connections arrive on TCP `7442`. TLS encrypts this
  channel, but the emulator certificate and camera identity are not an
  authentication boundary.
- Camera stream pushes arrive on TCP `17550`–`17552`. The service associates a
  push with a camera by its source IP, not by a credential or client certificate.
- The RTSP gateway (TCP `7447`) and the optional audio-only RTSP service (TCP
  `17553`) do not use RTSP authentication.
- The HTTP API (TCP `7880`) can change camera settings. The service refuses to
  start without an `httpToken` unless the API is bound to loopback or disabled.
  Bind it with `httpBind` where possible.
- Outbound HTTPS requests to a camera accept its self-signed certificate
  (`rejectUnauthorized: false`). Camera credentials authenticate the API request,
  but certificate verification does not authenticate the camera endpoint.

Allow only the required camera-VLAN-to-service traffic, plus client access to
`7447`, `7880` and (if used) `17553`. Do not expose any of these
ports to the internet. If the service host and cameras are segmented, enforce
the same restrictions with the router or host firewall rather than relying on
the emulator TLS certificate.

## Camera settings notes

- **Snapshots** — *Full-resolution snapshots* (on by default) decodes a full frame
  from the live stream; turn it off for the camera's low-res mjpg (zero local CPU).
  *Snapshot cache (seconds)* reuses a recent frame across requests.
- **Detections** — choose which object classes the camera detects; leave empty to
  disable smart detection. Detection events surface over MQTT and `/api/events`.
- **Secondary stream** — set *Secondary Stream* to `medium` (1280×720) and use
  `rtsp://<host>:7447/<camera>/sub` for detection or HomeKit (which caps at
  1080p), keeping the primary URL for recording. Costs one extra continuous
  camera push (~1.5 Mbps).
- **Keyframe interval** — the current deployment uses **4 seconds** on high,
  medium, and low. The plugin applies the value atomically so consumers cannot
  silently select a track with a different GOP. A shorter GOP improves worst-case
  join and loss recovery at the cost of substantially more IDR bandwidth; the
  snapshot path does not wait behind the GOP when a HomeKit preview is cold.
- **Audio RTSP endpoint** — enable *Audio RTSP endpoint* on a camera and point a
  consumer (e.g. BirdNET-Go's `realtime.rtsp.urls`) at the displayed URL. Taps the
  microphone track of the stream that's already running — no extra camera push.
  The main RTSP URLs also carry audio.
  The endpoint has no RTSP authentication; follow the
  [network security guidance](#network-security-and-trust-model) when allowing
  access to TCP `17553`.
- **Audio encoder** — supported cameras expose their native capture sample rate
  and bitrate. Patched firmware selects Opus only for mono **32 kHz capture** at
  **128 kbit/s CBR** or the validated **96 kbit/s** fallback. The published RTP
  track is always Opus 48 kHz mono with 20 ms frames and a +960 timestamp step.
  Other profiles retain the legacy AAC path. Changing an encoder value rebuilds
  every track so clients receive matching SDP/RTP parameters.
- **Zones** — add named zones; each gets a point list plus only the fields its
  type uses. Applied live over the management channel and re-asserted on reconnect.
- **Settings** — only controls the camera model actually supports are shown.

## Limitations

- Requires the inbound network path above; without it the camera can't connect.
- Full-resolution stills are decoded from the stream (these cameras expose no
  full-res snapshot API); the low-res mjpg endpoint remains available as a fallback.
- Verified primarily on the G5 Turret Ultra. Other models rely on capability
  auto-detection; please report gaps.
- The 48 kHz/fullband/CBR Opus path has passed hardware boot, live decode, SDP,
  RTP packet/timestamp, FFT, and short stability validation on one G5 Turret
  Ultra. A longer multi-day soak and an exercised hardware recovery procedure
  are still recommended before treating the custom firmware as production-safe
  across additional devices.

## Operational backlog

4. Repeat image-quality and pulse validation in daylight, twilight, rain, wind,
   and scenes with heavy foliage movement.
5. Run the open-source HAP startup benchmark against a dedicated temporary
   validation accessory once one is available. The production accessories are
   already paired to Apple Home and must not be reset merely to recover controller
   private material.
6. Review the running 24-hour post-deploy soak. Retain the configured 4-second GOP,
   adaptive bitrate, high-stream 10 Mbps cap / 9 Mbps motion floor / 10 Mbps client
   floor, medium 2 Mbps cap / firmware-clamped 1.5 Mbps motion floor / 2 Mbps client
   floor, and Opus mono 48 kHz RTP / 32 kHz capture / 128 kbit/s CBR unless longer daylight data supports a
   change.

## Development

- `npm run build` — compile to `dist/`.
- `npm start` — run `dist/main.js` (uses `./config.json`).
- `npm test` — unit/integration suite (`test/`, node:test; covers the
  extendedFlv de-trailer, FLV/RTP/SDP handling, the RTSP gateway, overload and
  lifecycle races, snapshots, controller TLS/WebSocket handling, RTSP sessions,
  zone persistence, camera-settings mapping, detections, storage/config and the
  HTTP API — no camera needed).
- `npm run lint` — type-check sources and tests.
- `node --expose-gc scripts/benchmark-idr.js 100` — after `npm test`, run the
  descriptive 500 KB IDR allocation/packetization benchmark.
- `npm run test:soak` — exercise the restart-safe, token-redacting 24-hour stream
  monitor offline. For a real run, set `"debugLog": true`, then run
  `scripts/unifi-soak.py` on the service host (it discovers the loopback RTSP
  URLs from `/tmp/unifi-direct.log`; pass `--ffmpeg` with your ffmpeg path and
  see `--help`).
- `npm run test:client-runners` — self-tests for the headless browser and
  HomeKit (HAP) startup/snapshot benchmarks in `scripts/`. These validation
  tools were written for the earlier Scrypted-hosted deployment; see
  [client startup validation](scripts/client-validation.md).
- H.265 is deliberately not requested from cameras: the stream is passed through
  untranscoded and many clients (HomeKit included) require H.264.

## License

[The Unlicense](https://unlicense.org) — public domain.
