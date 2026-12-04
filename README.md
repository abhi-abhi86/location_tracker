# PulseTrack — Live Mobile Location Tracker

A deploy-ready Node.js + Socket.IO web application that generates private, shareable links (and QR codes) for connecting your mobile phones over the internet and viewing their live GPS position, movement trail, speed, accuracy, and battery status on an interactive map.

## Features

- **Multiple Device Links**: Create as many private tracking links as you want (each with a unique color and revocable secret token).
- **One-Tap Mobile Sharing**: Copy the link, send directly via WhatsApp, or scan the generated **QR code** from your phone camera.
- **Live Interactive Map**: Real-time pulsing markers, GPS accuracy halo, movement trail polylines, auto-follow camera, and **Dark / Street / Satellite** map layers.
- **Telemetry & History**: Live speed (`km/h`), GPS accuracy (`±m`), total distance traveled, point count, battery level, and **GPX** trail export.
- **Mobile-First Tracker Page**: Built for iOS Safari & Android Chrome with explicit location permission, **Screen Wake Lock** support, and automatic HTTP fallback if a cellular network briefly interrupts WebSockets.
- **Optional Dashboard PIN**: Set `DASHBOARD_PIN` in your deployment environment variables so only you can view the map or create/delete links.

---

## Deploy Online (Recommended — Free HTTPS + WebSockets)

Mobile browsers **require HTTPS** to allow GPS location access. Deploying to **Render** or **Railway** gives you a permanent `https://` URL with WebSocket support in a couple of minutes.

### Option 1: Deploy to Render (1-Click Blueprint)

[![Deploy to Render](https://render.com/images/deploy-to-render-button.svg)](https://render.com/deploy?repo=https://github.com/abhi-abhi86/location_tracker)

1. Click the **Deploy to Render** button above (or go to [render.com](https://render.com) → **New +** → **Blueprint** and select `abhi-abhi86/location_tracker`).
2. Render automatically reads `render.yaml`.
3. (Recommended) Set the `DASHBOARD_PIN` environment variable to a secret PIN of your choice.
4. Click **Apply** / **Create Web Service**.
5. Once live, open `https://<your-service>.onrender.com`, click **Create Mobile Link**, and send the link (or scan the QR code) on your phone.

### Option 2: Deploy to Railway

1. Push this folder to GitHub.
2. Go to [railway.app](https://railway.app) → **New Project** → **Deploy from GitHub repo**.
3. Railway automatically builds using `Dockerfile` or `package.json`.
4. In **Settings → Networking**, click **Generate Domain** to get your public `https://` URL.
5. (Recommended) Add `DASHBOARD_PIN` in **Variables**.

> **Note on Vercel:** Vercel serverless functions do not natively maintain persistent in-memory WebSocket servers (`socket.io`), so **Render** or **Railway** is recommended for real-time live tracking without an external database/relay.

---

## Run Locally

```bash
npm install
npm start
```

Open `http://localhost:3000` in your browser.

### Testing on Your Phone Before Deploying

Because mobile browsers block GPS over plain `http://`, you can expose your local server over a temporary free HTTPS URL with Cloudflare Tunnel:

```bash
# In one terminal:
npm start

# In a second terminal (install once via: brew install cloudflared):
cloudflared tunnel --url http://localhost:3000
```

Open the generated `https://*.trycloudflare.com` URL in your desktop browser, create a mobile link, and scan the QR code with your phone.

---

## Project Structure

```text
├── server.js               # Express + Socket.IO server & REST API
├── src/
│   └── store.js            # Device/trail state, Haversine distance, GPX/GeoJSON export
├── public/
│   ├── index.html          # Live map dashboard UI
│   ├── track.html          # Mobile GPS sharing page (/track/:token)
│   ├── css/
│   │   ├── dashboard.css
│   │   └── tracker.css
│   └── js/
│       ├── dashboard.js
│       └── tracker.js
├── tests/
│   └── smoke.test.js       # End-to-end API & Socket.IO smoke tests
├── render.yaml             # Render Blueprint config
├── Dockerfile              # Container build for Railway / Fly.io / Cloud Run
├── Procfile                # Process declaration
└── .env.example            # Environment variable reference
```
