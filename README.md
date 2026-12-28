# Home NVR

A self-hosted network video recorder with live camera feeds, AI-powered object and audio detection, continuous recording, and real-time push alerts. Built on Next.js, Frigate, and go2rtc.

## Features

- **Live Streaming** — Every camera shows what it sees right away and plays as full video moments later, with several players to fall back on, the way Frigate's own app does it
- **Object Detection** — Person, car, animal, package, and more via Frigate's AI models (CPU, Coral TPU, or NVIDIA TensorRT)
- **Audio Detection** — Fire alarms, glass breaking, screams, barking, and other sounds via Frigate's YAMNet model, configurable per camera
- **Continuous Recording** — Configurable retention per camera with hour-by-hour playback via HLS
- **Event Browser** — Filterable event grid with snapshots, clips, batch delete, and saved/favorite events
- **Push Notifications** — Real-time alerts with snapshots, per-object and per-camera filtering, cooldown control
- **PWA** — Installable on iOS/Android with app badge counts, offline support, and native fullscreen with audio
- **Hardware Aware** — Auto-detects GPU and Coral TPU, recommends camera limits, enables NVDEC acceleration when available
- **Zero-Config Secrets** — JWT and VAPID keys auto-generate on first boot and persist across restarts

## Architecture

| Component | Role |
|-----------|------|
| **Next.js 16** (App Router) | Web app, API proxy, config management |
| **Frigate** | Object/audio detection, recording, event management |
| **go2rtc** | RTSP restreaming, MSE/WebRTC for live view |
| **Mosquitto** | MQTT broker for Frigate event notifications |
| **SQLite** (Prisma) | Camera config, push subscriptions, notification preferences |
| **Traefik** | Reverse proxy with TLS (external) |

## Prerequisites

- Docker and Docker Compose
- RTSP cameras on your network
- (Optional) NVIDIA GPU with nvidia-container-toolkit for hardware acceleration
- (Optional) Google Coral TPU for efficient object detection

## Quick Start

### 1. Configure

Edit `docker-compose.yml` and set these values:

```yaml
environment:
  ADMIN_PASSWORD: changeme                        # Your login password
  TZ: America/New_York                            # Your timezone (IANA format)
  NEXT_PUBLIC_APP_URL: https://camera.yourdomain.com
  VAPID_SUBJECT: mailto:you@example.com           # Must be a routable domain (not .internal/.local)
```

Everything else has sensible defaults:
- **JWT_SECRET** — auto-generated on first boot, persisted in the data volume
- **VAPID keys** — auto-generated on first boot, persisted in the data volume
- **Database** — SQLite, created automatically with migrations

### 2. Start

```bash
docker compose up -d
```

The app will:
1. Generate secrets (JWT, VAPID) if not already present
2. Run database migrations
3. Push camera config to Frigate
4. Connect to MQTT for real-time event notifications
5. Watch over the cameras (see [Live view](#live-view))

### 3. Add cameras

1. Open the app and log in with your password (username defaults to `admin`)
2. Go to **Cameras** tab
3. Tap **Add** and enter the camera name and RTSP URL
4. Configure which objects and audio events to detect per camera
5. The app generates the Frigate config and pushes it automatically

#### RTSP URL format (Hikvision)
```
rtsp://admin:password@192.168.1.100:554/Streaming/Channels/101   # Main stream
rtsp://admin:password@192.168.1.100:554/Streaming/Channels/102   # Sub stream
```

Other brands use other paths. If the camera's app shows a separate address for a smaller stream, that is the sub stream.

## GPU Setup (Optional)

For NVIDIA GPU acceleration, uncomment the GPU section in `docker-compose.yml` under the frigate service and ensure nvidia-container-toolkit is installed:

```yaml
deploy:
  resources:
    reservations:
      devices:
        - driver: nvidia
          count: 1
          capabilities: [gpu]
```

## Deployment

### Docker Compose

The included `docker-compose.yml` runs the full stack: app, Frigate, Mosquitto. It includes Traefik labels for automatic HTTPS routing.

### Portainer

Deploy as a stack in Portainer. Set environment variables in the Portainer UI — no `.env` file needed. Pull and redeploy to update.

### Network Requirements

| Port | Protocol | Purpose |
|------|----------|---------|
| 8554 | TCP | RTSP restream (Frigate). Has no login, so it is only open on the server itself unless you set `RTSP_BIND=0.0.0.0` |
| 8555 | TCP/UDP | WebRTC media (go2rtc) — live view uses it when a browser cannot decode a camera in its normal player |
| 3000 | TCP | App (internal, routed through Traefik) |

The go2rtc WebSocket is routed through Traefik at `/go2rtc/api/ws`. `NEXT_PUBLIC_APP_URL` must be set so go2rtc advertises the correct WebRTC ICE candidates.

### What needs a login

Everything except the login page, the health check and the snapshot API (which has its own key).

- **Live video**: go2rtc has no login of its own, so Traefik asks the app (`/api/auth/stream`) before it opens a live-video connection. Nothing else of go2rtc is reachable through the proxy. Traefik finds the app under the name `home-nvr-app` on the `traefik-proxy` network, so it has to run on that network too.
- **Health check**: `/api/system/health` answers `{"status":"ok"}` for Docker and uptime monitors. The details need a login.
- **Camera addresses and passwords** are only sent to the camera edit page.

These rules are partly in the labels in `docker-compose.yml`. When you update, update the stack file together with the image. To check the result, open `https://<your app>/go2rtc/api/streams` in a private window: you should land on the login page.

## Live view

Live view plays the way [Frigate](https://github.com/blakeblackshear/frigate)'s own web app does it, with its players (see `THIRD_PARTY_NOTICES.md`). For each camera the browser shows, in this order:

1. **Stills**: five small pictures a second of what the camera sees now, from the moment live view opens until the video plays. Frigate decodes every camera all the time, so these take no waiting.
2. **The video player** (MSE) on the main stream, straight from go2rtc, with sound. It can start at the camera's next keyframe, so the camera's I-frame interval decides how long the stills stay.
3. **WebRTC**, if the browser can't decode that. It uses another decoder.
4. **The sub stream**, if the connection can't keep up with the main one. A minute later the main one gets another try.
5. **Low quality** (jsmpeg), when none of that works: the pictures Frigate decoded, as video without sound at the detection frame rate. It works for any camera and in any browser.

Good to know:

- **LIVE** shows once a player has a picture. Until then, and whenever a stream is interrupted, the stills are back.
- **iPhones** can refuse to play a video, even without sound, before anyone has touched the screen: in Low Power Mode, but also without it. The app then draws the same full quality stream itself, without sound, and hands over to the video player at the first touch. Settings > System calls that "drawn".
- **In the background** the players disconnect, as Frigate's do, and start again when you come back.
- **Camera settings**: H.264 on both streams, and an I-frame interval of 1 to 2 seconds (frame rate × seconds; on Hikvision under Video/Audio > Video). Shorter means that the video starts sooner.
- **Sub stream**: set it for every camera (**Cameras** > the camera > RTSP URL (Sub Stream)). It is what a slow connection gets, and detection uses it too. The **Cameras** list marks cameras without one, or whose sub stream doesn't work.
- **Clips and recordings**: Frigate packs a recording into pieces of 10 to 20 seconds, and a player shows nothing until it has a whole one. The app cuts them into pieces of 1 to 4 seconds on the way, without re-encoding, so that the picture comes sooner and a jump loads less. If a browser can't play those, the player takes Frigate's own pieces, and last the browser's own HLS player. Every wait ends in a picture or in a message with a way to try again.
- **Camera connections**: only Frigate and go2rtc connect to the cameras, and Frigate's recording and detection keep the streams running, so they are ready for live view. When a camera drops out, go2rtc dials it again and Frigate restarts its own readers, which has it back a few seconds after the camera is. The app only steps in when no camera works at all: it then restarts Frigate, after 1, 2, 4... up to every 15 minutes. Otherwise Frigate restarts, which interrupts all cameras for a moment, only when a setting that it needs has changed.
- **Opening the app**: it opens from a copy of the live page saved on the device, so nothing but the pictures and the video waits for the network. The copy holds camera names and settings, but no video or camera addresses, everything it asks for needs the login, and logging out deletes it. After an update of the server, the app reloads once by itself to get the new version.
- **Slow anyway?** Settings > System shows how the last few openings went on that device, step by step. "connected" late means the phone took that long to reach the server at all, for example while Tailscale wakes up, which no app can shorten. "played as" says which player showed each camera in the end, and "gave up on" what was tried before that, and why.

## Environment Variables

| Variable | Required | Default | Description |
|----------|----------|---------|-------------|
| `ADMIN_PASSWORD` | Yes | — | Login password (hashed at runtime) |
| `TZ` | Yes | `America/New_York` | Timezone for timestamps and recordings |
| `NEXT_PUBLIC_APP_URL` | Yes | — | Public URL of the app (used for WebRTC ICE candidates) |
| `VAPID_SUBJECT` | Yes | — | `mailto:` email for push notifications (must be routable domain) |
| `JWT_SECRET` | No | Auto-generated | Auth token signing key |
| `VAPID_PUBLIC_KEY` | No | Auto-generated | Web push public key |
| `VAPID_PRIVATE_KEY` | No | Auto-generated | Web push private key |
| `ADMIN_USERNAME` | No | `admin` | Login username |
| `ADMIN_PASSWORD_HASH` | No | — | Pre-hashed password (bypasses `ADMIN_PASSWORD`) |
| `DATABASE_URL` | No | `file:./data/camera-monitor.db` | SQLite database path |
| `FRIGATE_URL` | No | `http://frigate:5000` | Frigate API URL |
| `RTSP_BIND` | No | `127.0.0.1` | Address the RTSP restream (port 8554) listens on |
| `MQTT_URL` | No | `mqtt://mqtt:1883` | MQTT broker URL |

## Project Structure

```
src/
  app/
    (app)/              # Authenticated app pages (live, events, recordings, cameras, settings)
    api/                # API routes (auth, cameras, frigate proxy, push, settings, system)
    login/              # Login page
  components/
    streaming/          # Live view components (camera-feed, camera-grid)
    events/             # Event browser components
    recordings/         # Recording playback components
    cameras/            # Camera management (form with object/audio selection)
    settings/           # Settings panels (objects, audio, notifications)
    pwa/                # PWA install prompt, push manager, service worker
    ui/                 # shadcn/ui components
  hooks/                # React hooks (streaming, events, cameras, push, etc.)
  lib/                  # Server utilities (auth, Frigate client, config gen, MQTT, notifications)
  types/                # TypeScript type definitions
prisma/                 # Database schema and migrations
public/                 # PWA assets and service worker
scripts/                # CLI utilities (VAPID key gen, password hashing)
```

## Camera Tips

- **Hikvision**: Disable H.264+/Smart Codec in camera settings — it strips keyframes and breaks live streaming. Use standard H.264.
- **I-frame interval**: Set equal to FPS (e.g., 15 for 15fps). Live video can only start at a keyframe, so a short interval opens faster.
- **Sub streams**: Use a sub stream (e.g., 640x480) for detection and the main stream for recording to reduce CPU load.
- **Passwords**: Hikvision silently truncates passwords to 16 characters.

## License

MIT
