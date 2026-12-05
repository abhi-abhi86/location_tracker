import crypto from 'node:crypto';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import express from 'express';
import QRCode from 'qrcode';
import { Server as SocketIOServer } from 'socket.io';
import { DeviceStore, toGeoJSON, toGPX } from './src/store.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

function safeEqual(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  const bufA = Buffer.from(a);
  const bufB = Buffer.from(b);
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

function getBaseUrl(req) {
  const configured = process.env.PUBLIC_URL?.trim();
  if (configured) {
    return configured.replace(/\/+$/, '');
  }
  const proto = req.headers['x-forwarded-proto']
    ? String(req.headers['x-forwarded-proto']).split(',')[0].trim()
    : req.protocol;
  const host = req.headers['x-forwarded-host']
    ? String(req.headers['x-forwarded-host']).split(',')[0].trim()
    : req.get('host');
  return `${proto}://${host}`;
}

function formatDeviceForClient(device, baseUrl = '') {
  return {
    ...device,
    sharePath: `/track/${device.token}`,
    shareUrl: baseUrl ? `${baseUrl}/track/${device.token}` : `/track/${device.token}`,
  };
}

export function createServer(options = {}) {
  const isVercel = Boolean(process.env.VERCEL);
  const dashboardPin =
    options.dashboardPin !== undefined
      ? options.dashboardPin
      : (process.env.DASHBOARD_PIN || '').trim();

  const redisUrl =
    process.env.UPSTASH_REDIS_REST_URL || process.env.KV_REST_API_URL || '';
  const redisToken =
    process.env.UPSTASH_REDIS_REST_TOKEN || process.env.KV_REST_API_TOKEN || '';
  const redisConfig =
    options.redisConfig !== undefined
      ? options.redisConfig
      : redisUrl && redisToken
        ? { url: redisUrl.replace(/\/+$/, ''), token: redisToken }
        : null;

  const dataFile =
    options.dataFile !== undefined
      ? options.dataFile
      : redisConfig || process.env.DISABLE_PERSISTENCE === 'true'
        ? null
        : process.env.DATA_FILE ||
          (isVercel
            ? '/tmp/pulsetrack-store.json'
            : path.join(__dirname, 'data', 'store.json'));

  const store = new DeviceStore(dataFile, redisConfig);
  const app = express();
  const httpServer = http.createServer(app);
  const io = new SocketIOServer(httpServer, {
    cors: { origin: false },
    pingInterval: 20000,
    pingTimeout: 25000,
  });

  app.set('trust proxy', 1);
  app.use((_req, res, next) => {
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('X-Frame-Options', 'DENY');
    next();
  });
  app.use(express.json({ limit: '64kb' }));
  app.use(express.static(path.join(__dirname, 'public')));

  // Ensure remote Redis store is hydrated before handling API requests
  app.use('/api', async (_req, _res, next) => {
    try {
      await store.ready;
      if (redisConfig) {
        await store.syncFromRemote();
      }
    } catch {
      // Continue with in-memory state
    }
    next();
  });

  const activeSocketsByDeviceId = new Map();
  const activeScreenByDeviceId = new Map(); // deviceId -> tracker socketId
  const lostStateByDeviceId = new Map(); // deviceId -> { active, message, contact, ringing, updatedAt }

  function getLostState(deviceId) {
    return (
      lostStateByDeviceId.get(deviceId) || {
        active: false,
        message: '',
        contact: '',
        ringing: false,
        updatedAt: null,
      }
    );
  }

  function serializeDevice(device, baseUrl = '') {
    return {
      ...formatDeviceForClient(device, baseUrl),
      screenSharing: activeScreenByDeviceId.has(device.id),
      lostMode: getLostState(device.id),
    };
  }

  function clearScreenShare(deviceId, socketId = null) {
    if (!deviceId) return;
    const ownerSocketId = activeScreenByDeviceId.get(deviceId);
    if (!ownerSocketId) return;
    if (socketId && ownerSocketId !== socketId) return;
    activeScreenByDeviceId.delete(deviceId);
    io.to('dashboards').emit('device:screen-status', {
      id: deviceId,
      screenSharing: false,
    });
  }

  function addTrackerSocket(deviceId, socketId) {
    let set = activeSocketsByDeviceId.get(deviceId);
    if (!set) {
      set = new Set();
      activeSocketsByDeviceId.set(deviceId, set);
    }
    set.add(socketId);
  }

  function removeTrackerSocket(deviceId, socketId) {
    const set = activeSocketsByDeviceId.get(deviceId);
    if (!set) return 0;
    set.delete(socketId);
    if (set.size === 0) {
      activeSocketsByDeviceId.delete(deviceId);
      return 0;
    }
    return set.size;
  }

  function isPinValid(candidate) {
    if (!dashboardPin) return true;
    return safeEqual(String(candidate || ''), dashboardPin);
  }

  const PIN_MAX_FAILS = 5;
  const PIN_WINDOW_MS = 10 * 60 * 1000;
  const pinFailuresByIp = new Map(); // ip -> { count, resetAt }

  function getClientIp(reqOrSocket) {
    if (!reqOrSocket) return 'unknown';
    const fwd = reqOrSocket.headers?.['x-forwarded-for'] || reqOrSocket.handshake?.headers?.['x-forwarded-for'];
    if (fwd) return String(fwd).split(',')[0].trim();
    return reqOrSocket.ip || reqOrSocket.handshake?.address || 'unknown';
  }

  function checkPinRateLimit(ip) {
    const entry = pinFailuresByIp.get(ip);
    if (!entry) return { blocked: false };
    if (Date.now() > entry.resetAt) {
      pinFailuresByIp.delete(ip);
      return { blocked: false };
    }
    if (entry.count >= PIN_MAX_FAILS) {
      return { blocked: true, retryAfterSec: Math.ceil((entry.resetAt - Date.now()) / 1000) };
    }
    return { blocked: false };
  }

  function recordPinFailure(ip) {
    const now = Date.now();
    const entry = pinFailuresByIp.get(ip);
    if (!entry || now > entry.resetAt) {
      pinFailuresByIp.set(ip, { count: 1, resetAt: now + PIN_WINDOW_MS });
      return;
    }
    entry.count += 1;
  }

  function clearPinFailures(ip) {
    pinFailuresByIp.delete(ip);
  }

  function requireDashboardAuth(req, res, next) {
    if (!dashboardPin) return next();
    const headerPin = req.headers['x-dashboard-pin'];
    const queryPin = req.query.pin;
    const candidate =
      typeof headerPin === 'string'
        ? headerPin
        : typeof queryPin === 'string'
          ? queryPin
          : '';
    if (!isPinValid(candidate)) {
      return res.status(401).json({ error: 'Invalid or missing dashboard PIN' });
    }
    return next();
  }

  // Health check for Render / Railway / uptime probes
  app.get('/health', (_req, res) => {
    const devices = store.list();
    res.json({
      status: 'ok',
      uptimeSec: Math.round(process.uptime()),
      devicesCount: devices.length,
      onlineCount: devices.filter((d) => d.online).length,
    });
  });

  app.get('/api/auth/status', (_req, res) => {
    res.json({ pinRequired: Boolean(dashboardPin) });
  });

  app.post('/api/auth/verify', (req, res) => {
    const ip = getClientIp(req);
    const limit = checkPinRateLimit(ip);
    if (limit.blocked) {
      return res.status(429).json({
        ok: false,
        error: `Too many failed PIN attempts. Try again in ${limit.retryAfterSec}s.`,
      });
    }
    const pin = typeof req.body?.pin === 'string' ? req.body.pin : '';
    if (!isPinValid(pin)) {
      recordPinFailure(ip);
      return res.status(401).json({ ok: false, error: 'Incorrect PIN' });
    }
    clearPinFailures(ip);
    return res.json({ ok: true });
  });

  // Dashboard API routes
  app.get('/api/devices', requireDashboardAuth, (req, res) => {
    const baseUrl = getBaseUrl(req);
    const devices = store.list().map((d) => serializeDevice(d, baseUrl));
    res.json({ devices });
  });

  app.post('/api/devices', requireDashboardAuth, async (req, res) => {
    const { name, color, slug, ttlMinutes } = req.body || {};
    const device = store.create({ name, color, slug, ttlMinutes });
    if (device?.error) {
      return res.status(device.status || 400).json({ error: device.error });
    }
    await store.flush();
    const baseUrl = getBaseUrl(req);
    const serialized = serializeDevice(device, baseUrl);
    io.to('dashboards').emit('device:created', serializeDevice(device));
    return res.status(201).json({ device: serialized });
  });

  app.patch('/api/devices/:id', requireDashboardAuth, async (req, res) => {
    const { name, color, slug } = req.body || {};
    const device = store.update(req.params.id, { name, color, slug });
    if (!device) {
      return res.status(404).json({ error: 'Device not found' });
    }
    if (device.error) {
      return res.status(device.status || 400).json({ error: device.error });
    }
    await store.flush();
    const baseUrl = getBaseUrl(req);
    io.to('dashboards').emit('device:updated', serializeDevice(device));
    io.to(`tracker:${device.id}`).emit('tracker:meta', {
      name: device.name,
      color: device.color,
    });
    return res.json({ device: serializeDevice(device, baseUrl) });
  });

  app.delete('/api/devices/:id', requireDashboardAuth, async (req, res) => {
    const deleted = store.delete(req.params.id);
    if (!deleted) {
      return res.status(404).json({ error: 'Device not found' });
    }
    await store.flush();
    io.to(`tracker:${deleted.id}`).emit('tracker:revoked', {
      reason: 'This tracking link was removed from the dashboard.',
    });
    activeSocketsByDeviceId.delete(deleted.id);
    activeScreenByDeviceId.delete(deleted.id);
    lostStateByDeviceId.delete(deleted.id);
    io.to('dashboards').emit('device:deleted', { id: deleted.id });
    return res.json({ ok: true, id: deleted.id });
  });

  app.post('/api/devices/:id/clear-trail', requireDashboardAuth, async (req, res) => {
    const device = store.clearTrail(req.params.id);
    if (!device) {
      return res.status(404).json({ error: 'Device not found' });
    }
    await store.flush();
    io.to('dashboards').emit('device:trail_cleared', {
      id: device.id,
      trail: device.trail,
      totalDistanceMeters: device.totalDistanceMeters,
    });
    return res.json({ device: serializeDevice(device, getBaseUrl(req)) });
  });

  app.get('/api/devices/:id/qr', requireDashboardAuth, async (req, res) => {
    const device = store.getById(req.params.id);
    if (!device) {
      return res.status(404).json({ error: 'Device not found' });
    }
    try {
      const shareUrl = `${getBaseUrl(req)}/track/${device.token}`;
      const svg = await QRCode.toString(shareUrl, {
        type: 'svg',
        margin: 2,
        width: 280,
        color: {
          dark: '#0f172a',
          light: '#ffffff',
        },
      });
      res.setHeader('Content-Type', 'image/svg+xml; charset=utf-8');
      res.setHeader('Cache-Control', 'no-store');
      return res.send(svg);
    } catch (err) {
      return res.status(500).json({ error: 'Failed to generate QR code' });
    }
  });

  app.get('/api/devices/:id/export', requireDashboardAuth, (req, res) => {
    const device = store.getById(req.params.id);
    if (!device) {
      return res.status(404).json({ error: 'Device not found' });
    }
    const format = String(req.query.format || 'geojson').toLowerCase();
    const safeSlug =
      device.name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') ||
      device.id;

    if (format === 'gpx') {
      const gpx = toGPX(device);
      res.setHeader('Content-Type', 'application/gpx+xml; charset=utf-8');
      res.setHeader(
        'Content-Disposition',
        `attachment; filename="${safeSlug}-trail.gpx"`
      );
      return res.send(gpx);
    }

    const geojson = toGeoJSON(device);
    res.setHeader('Content-Type', 'application/geo+json; charset=utf-8');
    res.setHeader(
      'Content-Disposition',
      `attachment; filename="${safeSlug}-trail.geojson"`
    );
    return res.send(JSON.stringify(geojson, null, 2));
  });

  // Public mobile tracker endpoints (authenticated by high-entropy token)
  app.get('/track/:token', (_req, res) => {
    res.sendFile(path.join(__dirname, 'public', 'track.html'));
  });

  app.get('/api/track/:token', (req, res) => {
    const device = store.getByToken(req.params.token);
    if (!device) {
      return res.status(404).json({ valid: false, error: 'Tracking link not found or revoked' });
    }
    return res.json({
      valid: true,
      device: {
        id: device.id,
        name: device.name,
        color: device.color,
        online: device.online,
        lastSeen: device.lastSeen,
      },
    });
  });

  // HTTP fallback for mobile location updates (when WS reconnects or cellular drops WS)
  app.post('/api/track/:token/location', async (req, res) => {
    const result = store.recordLocation(req.params.token, req.body);
    if (result.error) {
      const status = result.error === 'Device not found' ? 404 : 400;
      return res.status(status).json({ error: result.error });
    }
    await store.flush();
    io.to('dashboards').emit('device:location', {
      id: result.device.id,
      latest: result.point,
      trailAppended: result.trailAppended,
      trailLength: result.device.trail.length,
      totalDistanceMeters: result.device.totalDistanceMeters,
      online: true,
      lastSeen: result.device.lastSeen,
    });
    return res.json({ ok: true, timestamp: result.point.timestamp });
  });

  // Socket.IO realtime events
  io.on('connection', (socket) => {
    let joinedDeviceId = null;

    socket.on('join:dashboard', (payload = {}, ack) => {
      const ip = getClientIp(socket);
      const limit = checkPinRateLimit(ip);
      if (limit.blocked) {
        if (typeof ack === 'function') {
          ack({
            ok: false,
            error: `Too many failed PIN attempts. Try again in ${limit.retryAfterSec}s.`,
          });
        }
        return;
      }
      if (!isPinValid(payload?.pin)) {
        recordPinFailure(ip);
        if (typeof ack === 'function') {
          ack({ ok: false, error: 'Invalid dashboard PIN' });
        }
        return;
      }
      clearPinFailures(ip);
      socket.join('dashboards');
      const devices = store.list().map((d) => serializeDevice(d));
      socket.emit('devices:sync', { devices });
      if (typeof ack === 'function') {
        ack({ ok: true, count: devices.length });
      }
    });

    socket.on('join:tracker', (payload = {}, ack) => {
      const token = typeof payload?.token === 'string' ? payload.token.trim() : '';
      const device = store.getByToken(token);
      if (!device) {
        if (typeof ack === 'function') {
          ack({ ok: false, error: 'Tracking link is invalid or has been revoked.' });
        }
        return;
      }

      joinedDeviceId = device.id;
      socket.data.trackerToken = token;
      socket.data.deviceId = device.id;
      socket.join(`tracker:${device.id}`);
      addTrackerSocket(device.id, socket.id);

      store.setOnline(device.id, true);
      io.to('dashboards').emit('device:status', {
        id: device.id,
        online: true,
        lastSeen: device.lastSeen,
      });

      if (typeof ack === 'function') {
        ack({
          ok: true,
          device: {
            id: device.id,
            name: device.name,
            color: device.color,
          },
          lostMode: getLostState(device.id),
        });
      }
    });

    socket.on('location:update', (payload = {}, ack) => {
      const token = socket.data.trackerToken;
      if (!token) {
        if (typeof ack === 'function') {
          ack({ ok: false, error: 'Tracker session not initialized.' });
        }
        return;
      }

      const result = store.recordLocation(token, payload);
      if (result.error) {
        if (typeof ack === 'function') {
          ack({ ok: false, error: result.error });
        }
        return;
      }

      io.to('dashboards').emit('device:location', {
        id: result.device.id,
        latest: result.point,
        trailAppended: result.trailAppended,
        trailLength: result.device.trail.length,
        totalDistanceMeters: result.device.totalDistanceMeters,
        online: true,
        lastSeen: result.device.lastSeen,
      });

      if (typeof ack === 'function') {
        ack({ ok: true, timestamp: result.point.timestamp });
      }
    });

    // Screen sharing signaling (explicit user consent on tracker)
    socket.on('screen:status', (payload = {}, ack) => {
      const deviceId = socket.data.deviceId;
      if (!deviceId) {
        if (typeof ack === 'function') {
          ack({ ok: false, error: 'Tracker session not initialized.' });
        }
        return;
      }
      const sharing = Boolean(payload?.sharing);
      if (sharing) {
        activeScreenByDeviceId.set(deviceId, socket.id);
        io.to('dashboards').emit('device:screen-status', {
          id: deviceId,
          screenSharing: true,
        });
      } else {
        clearScreenShare(deviceId, socket.id);
      }
      if (typeof ack === 'function') {
        ack({ ok: true, screenSharing: sharing });
      }
    });

    socket.on('screen:watch', (payload = {}, ack) => {
      if (!socket.rooms.has('dashboards')) {
        if (typeof ack === 'function') ack({ ok: false, error: 'Unauthorized' });
        return;
      }
      const deviceId = typeof payload?.deviceId === 'string' ? payload.deviceId.trim() : '';
      const sharerSocketId = activeScreenByDeviceId.get(deviceId);
      if (!sharerSocketId) {
        if (typeof ack === 'function') {
          ack({ ok: false, error: 'Device is not currently sharing its screen.' });
        }
        return;
      }
      io.to(sharerSocketId).emit('screen:watcher-join', {
        viewerId: socket.id,
      });
      if (typeof ack === 'function') {
        ack({ ok: true });
      }
    });

    socket.on('screen:unwatch', (payload = {}) => {
      if (!socket.rooms.has('dashboards')) return;
      const deviceId = typeof payload?.deviceId === 'string' ? payload.deviceId.trim() : '';
      const sharerSocketId = activeScreenByDeviceId.get(deviceId);
      if (sharerSocketId) {
        io.to(sharerSocketId).emit('screen:watcher-leave', {
          viewerId: socket.id,
        });
      }
    });

    socket.on('screen:offer', (payload = {}) => {
      if (!socket.data.deviceId || typeof payload?.to !== 'string' || !payload?.sdp) return;
      io.to(payload.to).emit('screen:offer', {
        from: socket.id,
        deviceId: socket.data.deviceId,
        sdp: payload.sdp,
      });
    });

    socket.on('screen:answer', (payload = {}) => {
      if (!socket.rooms.has('dashboards') || typeof payload?.to !== 'string' || !payload?.sdp) return;
      io.to(payload.to).emit('screen:answer', {
        from: socket.id,
        sdp: payload.sdp,
      });
    });

    socket.on('screen:ice', (payload = {}) => {
      if (typeof payload?.to !== 'string' || !payload?.candidate) return;
      if (!socket.data.deviceId && !socket.rooms.has('dashboards')) return;
      io.to(payload.to).emit('screen:ice', {
        from: socket.id,
        candidate: payload.candidate,
      });
    });

    // Lost-phone recovery: Ring alarm & Lost Mode contact overlay
    socket.on('device:ring', (payload = {}, ack) => {
      if (!socket.rooms.has('dashboards')) {
        if (typeof ack === 'function') ack({ ok: false, error: 'Unauthorized' });
        return;
      }
      const deviceId = typeof payload?.deviceId === 'string' ? payload.deviceId.trim() : '';
      const device = store.getById(deviceId);
      if (!device) {
        if (typeof ack === 'function') ack({ ok: false, error: 'Device not found' });
        return;
      }
      const prev = getLostState(deviceId);
      const next = {
        ...prev,
        ringing: payload?.active !== undefined ? Boolean(payload.active) : true,
        updatedAt: Date.now(),
      };
      lostStateByDeviceId.set(deviceId, next);
      io.to(`tracker:${deviceId}`).emit('tracker:ring', { active: next.ringing });
      io.to('dashboards').emit('device:lost-status', { id: deviceId, lostMode: next });
      if (typeof ack === 'function') ack({ ok: true, lostMode: next });
    });

    socket.on('device:lost-mode', (payload = {}, ack) => {
      if (!socket.rooms.has('dashboards')) {
        if (typeof ack === 'function') ack({ ok: false, error: 'Unauthorized' });
        return;
      }
      const deviceId = typeof payload?.deviceId === 'string' ? payload.deviceId.trim() : '';
      const device = store.getById(deviceId);
      if (!device) {
        if (typeof ack === 'function') ack({ ok: false, error: 'Device not found' });
        return;
      }
      const prev = getLostState(deviceId);
      const active = Boolean(payload?.active);
      const message =
        typeof payload?.message === 'string'
          ? payload.message.trim().slice(0, 240)
          : prev.message;
      const contact =
        typeof payload?.contact === 'string'
          ? payload.contact.trim().slice(0, 60)
          : prev.contact;

      const next = {
        active,
        message: active ? message || 'This device has been marked as lost.' : '',
        contact: active ? contact : '',
        ringing: active ? prev.ringing : false,
        updatedAt: Date.now(),
      };
      lostStateByDeviceId.set(deviceId, next);
      io.to(`tracker:${deviceId}`).emit('tracker:lost-mode', next);
      io.to('dashboards').emit('device:lost-status', { id: deviceId, lostMode: next });
      if (typeof ack === 'function') ack({ ok: true, lostMode: next });
    });

    socket.on('tracker:ring-stop', () => {
      const deviceId = socket.data.deviceId;
      if (!deviceId) return;
      const prev = getLostState(deviceId);
      if (!prev.ringing) return;
      const next = { ...prev, ringing: false, updatedAt: Date.now() };
      lostStateByDeviceId.set(deviceId, next);
      io.to('dashboards').emit('device:lost-status', { id: deviceId, lostMode: next });
    });

    socket.on('tracker:lost-dismiss', () => {
      const deviceId = socket.data.deviceId;
      if (!deviceId) return;
      const next = {
        active: false,
        message: '',
        contact: '',
        ringing: false,
        updatedAt: Date.now(),
      };
      lostStateByDeviceId.set(deviceId, next);
      io.to('dashboards').emit('device:lost-status', { id: deviceId, lostMode: next });
    });

    socket.on('tracker:stop', () => {
      if (!joinedDeviceId) return;
      clearScreenShare(joinedDeviceId, socket.id);
      const remaining = removeTrackerSocket(joinedDeviceId, socket.id);
      socket.leave(`tracker:${joinedDeviceId}`);
      if (remaining === 0) {
        const device = store.setOnline(joinedDeviceId, false);
        if (device) {
          io.to('dashboards').emit('device:status', {
            id: device.id,
            online: false,
            lastSeen: device.lastSeen,
          });
        }
      }
      joinedDeviceId = null;
      socket.data.trackerToken = null;
      socket.data.deviceId = null;
    });

    socket.on('disconnect', () => {
      if (!joinedDeviceId) return;
      clearScreenShare(joinedDeviceId, socket.id);
      const remaining = removeTrackerSocket(joinedDeviceId, socket.id);
      if (remaining === 0) {
        const device = store.setOnline(joinedDeviceId, false);
        if (device) {
          io.to('dashboards').emit('device:status', {
            id: device.id,
            online: false,
            lastSeen: device.lastSeen,
          });
        }
      }
    });
  });

  // Fallback to dashboard for root
  app.get('/', (_req, res) => {
    res.sendFile(path.join(__dirname, 'public', 'index.html'));
  });

  return { app, httpServer, io, store };
}

const isMainModule =
  process.argv[1] && path.resolve(process.argv[1]) === __filename;

const defaultInstance = isMainModule ? null : createServer();

if (isMainModule) {
  const PORT = Number(process.env.PORT) || 3000;
  const HOST = process.env.HOST || '0.0.0.0';
  const { httpServer, store } = createServer();

  httpServer.listen(PORT, HOST, () => {
    console.log(`Location Tracker listening on http://${HOST}:${PORT}`);
    if (process.env.DASHBOARD_PIN) {
      console.log('Dashboard PIN protection: ENABLED');
    }
  });

  const shutdown = () => {
    store.saveNow();
    httpServer.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 2000).unref();
  };

  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}

export default defaultInstance?.httpServer;
