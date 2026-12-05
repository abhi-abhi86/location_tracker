import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

const MAX_TRAIL_POINTS = Number(process.env.MAX_TRAIL_POINTS) || 2500;
const PALETTE = [
  '#38bdf8', // sky
  '#22c55e', // green
  '#f59e0b', // amber
  '#a855f7', // purple
  '#f43f5e', // rose
  '#14b8a6', // teal
  '#fb7185', // pink
  '#6366f1', // indigo
];

export function haversineMeters(lat1, lng1, lat2, lng2) {
  const R = 6371000;
  const toRad = (deg) => (deg * Math.PI) / 180;
  const dLat = toRad(lat2 - lat1);
  const dLng = toRad(lng2 - lng1);
  const a =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLng / 2) ** 2;
  return 2 * R * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}

function sanitizeColor(color, fallbackIndex = 0) {
  if (typeof color === 'string' && /^#[0-9a-fA-F]{6}$/.test(color.trim())) {
    return color.trim();
  }
  return PALETTE[fallbackIndex % PALETTE.length];
}

function sanitizeName(name) {
  if (typeof name !== 'string') return 'Mobile Device';
  const cleaned = name.trim().replace(/\s+/g, ' ').slice(0, 50);
  return cleaned || 'Mobile Device';
}

export function sanitizeSlug(slug) {
  if (typeof slug !== 'string') return '';
  return slug
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 40);
}

function finiteOrNull(value, min = -Infinity, max = Infinity) {
  if (value === null || value === undefined || value === '') return null;
  const num = Number(value);
  if (!Number.isFinite(num) || num < min || num > max) return null;
  return num;
}

export class DeviceStore {
  constructor(filePath = null, redisConfig = null) {
    this.filePath = filePath;
    this.redisConfig = redisConfig;
    this.redisKey = 'pulsetrack:devices:v1';
    this.devicesById = new Map();
    this.idByToken = new Map();
    this.saveTimer = null;
    this.pendingRedisSave = Promise.resolve();
    this.colorCursor = 0;
    this.ready = Promise.resolve();

    if (this.redisConfig?.url && this.redisConfig?.token) {
      this.ready = this._loadFromRedis();
    } else if (this.filePath) {
      this._loadFromDisk();
    }
  }

  _hydrateDevices(devices) {
    if (!Array.isArray(devices)) return;
    this.devicesById.clear();
    this.idByToken.clear();
    for (const item of devices) {
      if (!item?.id || !item?.token) continue;
      const device = {
        id: String(item.id),
        token: String(item.token),
        name: sanitizeName(item.name),
        color: sanitizeColor(item.color, this.colorCursor++),
        createdAt: Number(item.createdAt) || Date.now(),
        expiresAt: item.expiresAt ? Number(item.expiresAt) : null,
        online: Boolean(item.online && item.lastSeen && Date.now() - Number(item.lastSeen) < 60000),
        lastSeen: item.lastSeen ? Number(item.lastSeen) : null,
        totalDistanceMeters: Number(item.totalDistanceMeters) || 0,
        latest: item.latest || null,
        trail: Array.isArray(item.trail) ? item.trail.slice(-MAX_TRAIL_POINTS) : [],
      };
      this.devicesById.set(device.id, device);
      this.idByToken.set(device.token, device.id);
    }
  }

  async _loadFromRedis() {
    try {
      const res = await fetch(`${this.redisConfig.url}/get/${encodeURIComponent(this.redisKey)}`, {
        headers: { Authorization: `Bearer ${this.redisConfig.token}` },
      });
      if (!res.ok) return;
      const data = await res.json();
      if (!data?.result) return;
      const parsed = typeof data.result === 'string' ? JSON.parse(data.result) : data.result;
      this._hydrateDevices(parsed?.devices);
    } catch (err) {
      console.warn('[store] Could not load from Redis:', err.message);
    }
  }

  async syncFromRemote() {
    if (this.redisConfig?.url && this.redisConfig?.token) {
      await this._loadFromRedis();
    }
  }

  async _saveToRedis() {
    if (!this.redisConfig?.url || !this.redisConfig?.token) return;
    try {
      const payload = JSON.stringify({
        savedAt: Date.now(),
        devices: Array.from(this.devicesById.values()),
      });
      await fetch(`${this.redisConfig.url}/set/${encodeURIComponent(this.redisKey)}`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${this.redisConfig.token}`,
          'Content-Type': 'text/plain',
        },
        body: payload,
      });
    } catch (err) {
      console.warn('[store] Could not persist to Redis:', err.message);
    }
  }

  _loadFromDisk() {
    try {
      if (!fs.existsSync(this.filePath)) return;
      const raw = fs.readFileSync(this.filePath, 'utf8');
      const parsed = JSON.parse(raw);
      if (!Array.isArray(parsed.devices)) return;

      for (const item of parsed.devices) {
        if (!item?.id || !item?.token) continue;
        const device = {
          id: String(item.id),
          token: String(item.token),
          name: sanitizeName(item.name),
          color: sanitizeColor(item.color, this.colorCursor++),
          createdAt: Number(item.createdAt) || Date.now(),
          expiresAt: item.expiresAt ? Number(item.expiresAt) : null,
          online: false, // always start offline on server boot
          lastSeen: item.lastSeen ? Number(item.lastSeen) : null,
          totalDistanceMeters: Number(item.totalDistanceMeters) || 0,
          latest: item.latest || null,
          trail: Array.isArray(item.trail) ? item.trail.slice(-MAX_TRAIL_POINTS) : [],
        };
        this.devicesById.set(device.id, device);
        this.idByToken.set(device.token, device.id);
      }
    } catch (err) {
      console.warn('[store] Could not load persisted store:', err.message);
    }
  }

  _scheduleSave() {
    if (this.redisConfig?.url && this.redisConfig?.token) {
      this.pendingRedisSave = this._saveToRedis();
      return;
    }
    if (!this.filePath) return;
    if (this.saveTimer) return;
    this.saveTimer = setTimeout(() => {
      this.saveTimer = null;
      this.saveNow();
    }, 1000);
  }

  async flush() {
    if (this.redisConfig?.url && this.redisConfig?.token) {
      await this.pendingRedisSave;
    }
  }

  saveNow() {
    if (!this.filePath) return;
    try {
      const dir = path.dirname(this.filePath);
      fs.mkdirSync(dir, { recursive: true });
      const payload = JSON.stringify(
        {
          savedAt: Date.now(),
          devices: Array.from(this.devicesById.values()),
        },
        null,
        2
      );
      const tmpPath = `${this.filePath}.tmp`;
      fs.writeFileSync(tmpPath, payload, 'utf8');
      fs.renameSync(tmpPath, this.filePath);
    } catch (err) {
      console.warn('[store] Could not persist store:', err.message);
    }
  }

  _pruneExpired() {
    const now = Date.now();
    let changed = false;
    for (const [id, device] of this.devicesById.entries()) {
      if (device.expiresAt && now > device.expiresAt) {
        this.devicesById.delete(id);
        this.idByToken.delete(device.token);
        changed = true;
      }
    }
    if (changed) {
      this._scheduleSave();
    }
  }

  list() {
    this._pruneExpired();
    return Array.from(this.devicesById.values()).sort(
      (a, b) => b.createdAt - a.createdAt
    );
  }

  getById(id) {
    this._pruneExpired();
    return this.devicesById.get(id) || null;
  }

  getByToken(token) {
    this._pruneExpired();
    const id = this.idByToken.get(token);
    return id ? this.devicesById.get(id) || null : null;
  }

  create({ name, color, slug, ttlMinutes } = {}) {
    this._pruneExpired();
    const id = crypto.randomBytes(8).toString('hex');
    let token = crypto.randomBytes(14).toString('base64url');

    if (slug !== undefined && String(slug).trim() !== '') {
      const cleaned = sanitizeSlug(slug);
      if (cleaned.length < 3) {
        return { error: 'Custom link name must be at least 3 letters or numbers', status: 400 };
      }
      if (this.idByToken.has(cleaned)) {
        return { error: 'That custom link name is already in use', status: 409 };
      }
      token = cleaned;
    }

    const ttlNum = finiteOrNull(ttlMinutes, 1, 525600);
    const expiresAt = ttlNum ? Date.now() + ttlNum * 60 * 1000 : null;

    const device = {
      id,
      token,
      name: sanitizeName(name),
      color: sanitizeColor(color, this.colorCursor++),
      createdAt: Date.now(),
      expiresAt,
      online: false,
      lastSeen: null,
      totalDistanceMeters: 0,
      latest: null,
      trail: [],
    };
    this.devicesById.set(id, device);
    this.idByToken.set(token, id);
    this._scheduleSave();
    return device;
  }

  update(id, { name, color, slug } = {}) {
    const device = this.devicesById.get(id);
    if (!device) return null;

    if (slug !== undefined && String(slug).trim() !== '') {
      const cleaned = sanitizeSlug(slug);
      if (cleaned.length < 3) {
        return { error: 'Custom link name must be at least 3 letters or numbers', status: 400 };
      }
      const existingOwner = this.idByToken.get(cleaned);
      if (existingOwner && existingOwner !== id) {
        return { error: 'That custom link name is already in use', status: 409 };
      }
      if (cleaned !== device.token) {
        this.idByToken.delete(device.token);
        device.token = cleaned;
        this.idByToken.set(cleaned, id);
      }
    }

    if (name !== undefined) {
      device.name = sanitizeName(name);
    }
    if (color !== undefined) {
      device.color = sanitizeColor(color);
    }
    this._scheduleSave();
    return device;
  }

  delete(id) {
    const device = this.devicesById.get(id);
    if (!device) return null;
    this.devicesById.delete(id);
    this.idByToken.delete(device.token);
    this._scheduleSave();
    return device;
  }

  setOnline(id, online) {
    const device = this.devicesById.get(id);
    if (!device) return null;
    device.online = Boolean(online);
    if (online) {
      device.lastSeen = Date.now();
    }
    this._scheduleSave();
    return device;
  }

  clearTrail(id) {
    const device = this.devicesById.get(id);
    if (!device) return null;
    device.trail = device.latest
      ? [
          {
            lat: device.latest.lat,
            lng: device.latest.lng,
            accuracy: device.latest.accuracy,
            speed: device.latest.speed,
            heading: device.latest.heading,
            timestamp: device.latest.timestamp,
          },
        ]
      : [];
    device.totalDistanceMeters = 0;
    this._scheduleSave();
    return device;
  }

  recordLocation(token, payload) {
    const device = this.getByToken(token);
    if (!device) return { error: 'Device not found' };

    const lat = finiteOrNull(payload?.lat, -90, 90);
    const lng = finiteOrNull(payload?.lng, -180, 180);
    if (lat === null || lng === null) {
      return { error: 'Invalid coordinates' };
    }

    const now = Date.now();
    const rawTs = finiteOrNull(payload?.timestamp, 0);
    // Clamp client clock skew within 5 minutes of server time
    const timestamp =
      rawTs !== null && Math.abs(now - rawTs) < 5 * 60 * 1000 ? rawTs : now;

    const accuracy = finiteOrNull(payload?.accuracy, 0, 100000);
    let speed = finiteOrNull(payload?.speed, 0, 500); // m/s
    const heading = finiteOrNull(payload?.heading, 0, 360);
    const altitude = finiteOrNull(payload?.altitude, -1000, 100000);
    const battery = finiteOrNull(payload?.battery, 0, 100);
    const charging =
      typeof payload?.charging === 'boolean' ? payload.charging : null;

    const prevPoint =
      device.trail.length > 0 ? device.trail[device.trail.length - 1] : null;

    let stepDistance = 0;
    let trailAppended = false;

    if (prevPoint) {
      stepDistance = haversineMeters(prevPoint.lat, prevPoint.lng, lat, lng);
      const dtSec = Math.max((timestamp - prevPoint.timestamp) / 1000, 0.1);

      // Estimate speed if device didn't provide it and displacement looks real
      if (speed === null && stepDistance >= 3 && dtSec <= 60) {
        const estimated = stepDistance / dtSec;
        if (estimated < 150) {
          speed = Number(estimated.toFixed(2));
        }
      }

      // Accumulate distance only when movement exceeds typical GPS jitter
      const jitterFloor = Math.max(3, Math.min((accuracy ?? 10) * 0.45, 25));
      if (stepDistance >= jitterFloor) {
        device.totalDistanceMeters = Number(
          (device.totalDistanceMeters + stepDistance).toFixed(2)
        );
      }

      const elapsedMs = timestamp - prevPoint.timestamp;
      if (stepDistance >= 2 || elapsedMs >= 15000) {
        device.trail.push({
          lat,
          lng,
          accuracy,
          speed,
          heading,
          timestamp,
        });
        trailAppended = true;
      }
    } else {
      device.trail.push({
        lat,
        lng,
        accuracy,
        speed,
        heading,
        timestamp,
      });
      trailAppended = true;
    }

    if (device.trail.length > MAX_TRAIL_POINTS) {
      device.trail.splice(0, device.trail.length - MAX_TRAIL_POINTS);
    }

    device.latest = {
      lat,
      lng,
      accuracy,
      speed,
      heading,
      altitude,
      battery,
      charging,
      timestamp,
    };
    device.online = true;
    device.lastSeen = now;

    this._scheduleSave();

    return {
      device,
      point: device.latest,
      trailAppended,
    };
  }
}

export function toGeoJSON(device) {
  const features = [];
  if (device.trail.length >= 2) {
    features.push({
      type: 'Feature',
      properties: {
        name: `${device.name} Trail`,
        deviceId: device.id,
        color: device.color,
        totalDistanceMeters: device.totalDistanceMeters,
        points: device.trail.length,
      },
      geometry: {
        type: 'LineString',
        coordinates: device.trail.map((p) => [p.lng, p.lat]),
      },
    });
  }

  for (const p of device.trail) {
    features.push({
      type: 'Feature',
      properties: {
        deviceId: device.id,
        name: device.name,
        accuracy: p.accuracy,
        speed: p.speed,
        heading: p.heading,
        timestamp: new Date(p.timestamp).toISOString(),
      },
      geometry: {
        type: 'Point',
        coordinates: [p.lng, p.lat],
      },
    });
  }

  return {
    type: 'FeatureCollection',
    features,
  };
}

function escapeXml(str) {
  return String(str)
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&apos;');
}

export function toGPX(device) {
  const pts = device.trail
    .map((p) => {
      const time = new Date(p.timestamp).toISOString();
      return `      <trkpt lat="${p.lat}" lon="${p.lng}"><time>${time}</time></trkpt>`;
    })
    .join('\n');

  return `<?xml version="1.0" encoding="UTF-8"?>
<gpx version="1.1" creator="LocationTracker" xmlns="http://www.topografix.com/GPX/1/1">
  <metadata>
    <name>${escapeXml(device.name)}</name>
    <time>${new Date().toISOString()}</time>
  </metadata>
  <trk>
    <name>${escapeXml(device.name)}</name>
    <trkseg>
${pts}
    </trkseg>
  </trk>
</gpx>
`;
}
