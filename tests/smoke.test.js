import assert from 'node:assert/strict';
import test from 'node:test';
import { createServer } from '../server.js';

async function startTestServer(options = {}) {
  const { httpServer } = createServer({
    dataFile: null,
    ...options,
  });
  await new Promise((resolve) => httpServer.listen(0, '127.0.0.1', resolve));
  const { port } = httpServer.address();
  const baseUrl = `http://127.0.0.1:${port}`;
  return {
    baseUrl,
    close: () => new Promise((resolve) => httpServer.close(resolve)),
  };
}

test('full lifecycle: create device links, stream GPS trail, export GPX/GeoJSON, revoke', async () => {
  const srv = await startTestServer({ dashboardPin: '' });
  try {
    // 1. Health & HTML pages
    const healthRes = await fetch(`${srv.baseUrl}/health`);
    assert.equal(healthRes.status, 200);
    const health = await healthRes.json();
    assert.equal(health.status, 'ok');

    const homeRes = await fetch(`${srv.baseUrl}/`);
    assert.equal(homeRes.status, 200);
    const homeHtml = await homeRes.text();
    assert.match(homeHtml, /PulseTrack/);

    // Socket.IO polling handshake check
    const sioRes = await fetch(`${srv.baseUrl}/socket.io/?EIO=4&transport=polling`);
    assert.equal(sioRes.status, 200);
    const sioBody = await sioRes.text();
    assert.match(sioBody, /"sid":/);

    // 2. Create two device links
    const create1 = await fetch(`${srv.baseUrl}/api/devices`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'My iPhone', color: '#38bdf8' }),
    });
    assert.equal(create1.status, 201);
    const { device: d1 } = await create1.json();
    assert.equal(d1.name, 'My iPhone');
    assert.ok(d1.token.length >= 16);
    assert.match(d1.shareUrl, /\/track\//);

    const create2 = await fetch(`${srv.baseUrl}/api/devices`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'Spare Android', color: '#22c55e' }),
    });
    assert.equal(create2.status, 201);

    // 3. Mobile page & metadata validation
    const trackPageRes = await fetch(`${srv.baseUrl}/track/${d1.token}`);
    assert.equal(trackPageRes.status, 200);
    const trackHtml = await trackPageRes.text();
    assert.match(trackHtml, /Start Sharing Location/);

    const metaRes = await fetch(`${srv.baseUrl}/api/track/${d1.token}`);
    assert.equal(metaRes.status, 200);
    const meta = await metaRes.json();
    assert.equal(meta.valid, true);
    assert.equal(meta.device.name, 'My iPhone');

    // 4. QR code SVG generation
    const qrRes = await fetch(`${srv.baseUrl}/api/devices/${d1.id}/qr`);
    assert.equal(qrRes.status, 200);
    assert.match(qrRes.headers.get('content-type'), /image\/svg\+xml/);
    const qrSvg = await qrRes.text();
    assert.match(qrSvg, /<svg/);

    // 5. Stream two GPS fixes (~111m apart)
    const now = Date.now();
    const loc1 = await fetch(`${srv.baseUrl}/api/track/${d1.token}/location`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        lat: 37.7749,
        lng: -122.4194,
        accuracy: 8,
        speed: 4.5,
        battery: 84,
        charging: false,
        timestamp: now - 10000,
      }),
    });
    assert.equal(loc1.status, 200);

    const loc2 = await fetch(`${srv.baseUrl}/api/track/${d1.token}/location`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        lat: 37.7759,
        lng: -122.4194,
        accuracy: 6,
        speed: 5.2,
        battery: 83,
        charging: false,
        timestamp: now,
      }),
    });
    assert.equal(loc2.status, 200);

    // Verify list state has trail, speed, accuracy, distance
    const listRes = await fetch(`${srv.baseUrl}/api/devices`);
    const { devices } = await listRes.json();
    assert.equal(devices.length, 2);
    const updatedD1 = devices.find((d) => d.id === d1.id);
    assert.equal(updatedD1.trail.length, 2);
    assert.equal(updatedD1.latest.speed, 5.2);
    assert.equal(updatedD1.latest.accuracy, 6);
    assert.ok(
      updatedD1.totalDistanceMeters > 100 && updatedD1.totalDistanceMeters < 125,
      `Expected ~111m distance, got ${updatedD1.totalDistanceMeters}`
    );

    // 6. Export GPX & GeoJSON
    const gpxRes = await fetch(`${srv.baseUrl}/api/devices/${d1.id}/export?format=gpx`);
    assert.equal(gpxRes.status, 200);
    const gpx = await gpxRes.text();
    assert.match(gpx, /<trkpt lat="37\.7749" lon="-122\.4194">/);
    assert.match(gpx, /<trkpt lat="37\.7759" lon="-122\.4194">/);

    const geoRes = await fetch(`${srv.baseUrl}/api/devices/${d1.id}/export?format=geojson`);
    assert.equal(geoRes.status, 200);
    const geo = await geoRes.json();
    assert.equal(geo.type, 'FeatureCollection');
    assert.equal(geo.features[0].geometry.type, 'LineString');

    // 7. Clear trail
    const clearRes = await fetch(`${srv.baseUrl}/api/devices/${d1.id}/clear-trail`, {
      method: 'POST',
    });
    assert.equal(clearRes.status, 200);
    const { device: cleared } = await clearRes.json();
    assert.equal(cleared.trail.length, 1);
    assert.equal(cleared.totalDistanceMeters, 0);

    // 8. Delete / revoke link
    const delRes = await fetch(`${srv.baseUrl}/api/devices/${d1.id}`, {
      method: 'DELETE',
    });
    assert.equal(delRes.status, 200);

    const afterRevoke = await fetch(`${srv.baseUrl}/api/track/${d1.token}`);
    assert.equal(afterRevoke.status, 404);
  } finally {
    await srv.close();
  }
});

test('dashboard PIN protection guards management API while keeping token links usable', async () => {
  const srv = await startTestServer({ dashboardPin: '9482' });
  try {
    const authStatus = await (await fetch(`${srv.baseUrl}/api/auth/status`)).json();
    assert.equal(authStatus.pinRequired, true);

    const denied = await fetch(`${srv.baseUrl}/api/devices`);
    assert.equal(denied.status, 401);

    const created = await fetch(`${srv.baseUrl}/api/devices`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-dashboard-pin': '9482',
      },
      body: JSON.stringify({ name: 'Protected Phone' }),
    });
    assert.equal(created.status, 201);
    const { device } = await created.json();

    // Mobile device can report using its secret token without needing dashboard PIN
    const mobileRes = await fetch(`${srv.baseUrl}/api/track/${device.token}/location`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ lat: 28.6139, lng: 77.209, accuracy: 12 }),
    });
    assert.equal(mobileRes.status, 200);
  } finally {
    await srv.close();
  }
});

test('supports custom fancy link slugs on create and rename', async () => {
  const srv = await startTestServer({ dashboardPin: '' });
  try {
    const createRes = await fetch(`${srv.baseUrl}/api/devices`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'Aurora Pulse', slug: 'Aurora Pulse' }),
    });
    assert.equal(createRes.status, 201);
    const { device } = await createRes.json();
    assert.equal(device.token, 'aurora-pulse');

    // Duplicate slug rejected with 409
    const dupRes = await fetch(`${srv.baseUrl}/api/devices`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'Another', slug: 'aurora-pulse' }),
    });
    assert.equal(dupRes.status, 409);

    // Rename slug via PATCH
    const patchRes = await fetch(`${srv.baseUrl}/api/devices/${device.id}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'Nova Drift', slug: 'nova-drift' }),
    });
    assert.equal(patchRes.status, 200);
    const { device: renamed } = await patchRes.json();
    assert.equal(renamed.token, 'nova-drift');

    const oldRes = await fetch(`${srv.baseUrl}/api/track/aurora-pulse`);
    assert.equal(oldRes.status, 404);
    const newRes = await fetch(`${srv.baseUrl}/api/track/nova-drift`);
    assert.equal(newRes.status, 200);
  } finally {
    await srv.close();
  }
});
