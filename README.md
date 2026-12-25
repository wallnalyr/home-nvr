# Home NVR

A self-hosted network video recorder with live camera feeds, AI-powered object and audio detection, continuous recording, and real-time push alerts. Built on Next.js, Frigate, and go2rtc.

## Features

- **Live Streaming** — Every camera is kept ready on the server and is live a fraction of a second after you open it, with go2rtc MSE and WebRTC as fallbacks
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
5. Keep every camera's live video ready (see [Live view](#live-view))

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
| 8555 | TCP/UDP | WebRTC media (go2rtc) — required for iOS live view |
| 3000 | TCP | App (internal, routed through Traefik) |

The go2rtc WebSocket is routed through Traefik at `/go2rtc/api/ws`. `NEXT_PUBLIC_APP_URL` must be set so go2rtc advertises the correct WebRTC ICE candidates.

### What needs a login

Everything except the login page, the health check and the snapshot API (which has its own key).

- **Live video**: go2rtc has no login of its own, so Traefik asks the app (`/api/auth/stream`) before it opens a live-video connection. Nothing else of go2rtc is reachable through the proxy. Traefik finds the app under the name `home-nvr-app` on the `traefik-proxy` network, so it has to run on that network too.
- **Health check**: `/api/system/health` answers `{"status":"ok"}` for Docker and uptime monitors. The details need a login.
- **Camera addresses and passwords** are only sent to the camera edit page.

These rules are partly in the labels in `docker-compose.yml`. When you update, update the stack file together with the image. To check the result, open `https://<your app>/go2rtc/api/streams` in a private window: you should land on the login page.

## Live view

A video can only start at a keyframe, and go2rtc makes each new viewer wait for the camera's next one. So the app keeps one connection to go2rtc per enabled camera and remembers everything since that camera's last keyframe. Opening a camera gets that right away and carries on live (`src/lib/live-relay.ts`, served at `/api/live/<camera>`).

- **Cost**: no decoding or re-encoding. Per camera, its own bitrate between the containers and one keyframe interval of video in memory (about 2 MB for 4 Mbps and a 4 s interval, 24 MB at most).
- **In the browser**: the video goes live on a canvas first, which is quickest, and the normal video player takes over about a second later. Where the browser refuses to autoplay (iOS Low Power Mode), the canvas stays until you open the camera fullscreen, which also brings the sound.
- **Sub stream**: a camera with a sub stream URL starts on that stream and moves to the main one while it plays: at once on the home network, one camera at a time elsewhere, and not at all while the connection is too slow for it. Away from home this makes the biggest difference, so set it for every camera (**Cameras** > the camera > RTSP URL (Sub Stream)). Its own keyframes are small, and it costs the server nothing extra since the camera makes it. The **Cameras** list marks cameras without one, or whose sub stream doesn't work.
- **Camera settings**: H.264 on both streams, and an I-frame interval of 1 to 2 seconds (frame rate × seconds; on Hikvision under Video/Audio > Video).
- **Opening the app**: it opens from a copy of the live page saved on the device, so nothing but the video waits for the network. The copy holds camera names and settings, but no video or camera addresses, everything it asks for needs the login, and logging out deletes it. After an update of the server, the app shows the old version once more and the new one from the next opening.
- **Slow anyway?** Settings > System shows how the last few openings went on that device, step by step. "connected" late means the phone took that long to reach the server at all, for example while Tailscale wakes up, which no app can shorten. "light start 0 of 4" means that no camera started on a sub stream. "played as" and "gave up on" say which kind of video it was, which player showed it, and why another one was dropped. "picture stayed on the canvas" means that the normal video player showed nothing on this device: the camera is still live, but may have no sound in fullscreen. "frames missing 3x" points at the camera's own connection, and "waited for a keyframe" at a camera that sends few of them: set its I-frame interval to 1 to 2 seconds if it has that setting.
- **LIVE means a picture**: a camera only counts as live once a frame of it is on the screen. If a player takes the video but shows nothing for 2 seconds, the app moves on to the next way (canvas, video player, WebRTC) and remembers for a day, on that device, what it can't play.
- **Cameras that don't describe their video**: some cameras (seen with Aqara G100 and G410) leave the video's size and settings out of the RTSP announcement. go2rtc then fills in made-up ones, and iPhones and iPads go by those and show nothing. The relay replaces them with the real ones from the video itself.
- **Missing frames**: all frames but a keyframe build on earlier ones, so when some are missing (a weak camera Wi-Fi, usually) the last good picture stays and LIVE goes off until the next keyframe, or for 3 seconds at most before the damaged picture shows. iPhones also wipe the decoder of an app in the background; the app then starts it over from the last keyframe. This is about the quick start and the sub stream; the normal video player handles it in its own way.
- **A camera that sends no video** shows "Camera offline". The app sets up its stream again after 1, 2, 4... up to every 15 minutes, which leaves the other cameras alone. It restarts Frigate, which interrupts all of them, only when no camera works, or once in 6 hours at most.
- **Fallback**: if the relay has nothing for a camera, the player connects to go2rtc directly, as before.
- Use HTTPS with HTTP/2 (Traefik's default). Over plain HTTP, browsers allow only six connections, so only the first four cameras use the relay.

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
- **I-frame interval**: Set equal to FPS (e.g., 15 for 15fps). The phone has to decode everything since the last keyframe before it shows live, so a short interval opens faster, most of all on a slow connection.
- **Sub streams**: Use a sub stream (e.g., 640x480) for detection and the main stream for recording to reduce CPU load.
- **Passwords**: Hikvision silently truncates passwords to 16 characters.

## License

MIT
