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
    assert.match(homeHtml, /screenModal/);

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
    assert.equal(d1.screenSharing, false);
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
    assert.match(trackHtml, /toggleScreenBtn/);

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

function connectSocketIO(wsUrl) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(wsUrl);
    const events = [];
    const waiters = [];
    let sid = null;

    function dispatch(packet) {
      if (packet === '2') {
        ws.send('3');
        return;
      }
      if (packet.startsWith('40')) {
        const payload = JSON.parse(packet.slice(2) || '{}');
        sid = payload.sid;
        resolve({
          ws,
          get sid() {
            return sid;
          },
          emit(event, data) {
            ws.send(`42${JSON.stringify([event, data])}`);
          },
          waitFor(eventName, timeoutMs = 3000) {
            const idx = events.findIndex((e) => e.name === eventName);
            if (idx !== -1) {
              return Promise.resolve(events.splice(idx, 1)[0].data);
            }
            return new Promise((res, rej) => {
              const timer = setTimeout(() => {
                rej(new Error(`Timed out waiting for event "${eventName}"`));
              }, timeoutMs);
              waiters.push({ eventName, res, timer });
            });
          },
          close() {
            ws.close();
          },
        });
        return;
      }
      if (packet.startsWith('42')) {
        const [name, data] = JSON.parse(packet.slice(2));
        const waiterIdx = waiters.findIndex((w) => w.eventName === name);
        if (waiterIdx !== -1) {
          const [w] = waiters.splice(waiterIdx, 1);
          clearTimeout(w.timer);
          w.res(data);
        } else {
          events.push({ name, data });
        }
      }
    }

    ws.addEventListener('message', (msg) => {
      const text = String(msg.data);
      if (text.startsWith('0')) {
        ws.send('40');
        return;
      }
      dispatch(text);
    });
    ws.addEventListener('error', (err) => reject(err));
  });
}

test('screen-sharing WebRTC signaling works end-to-end over Socket.IO', async () => {
  const srv = await startTestServer({ dashboardPin: '' });
  let dash = null;
  let tracker = null;
  try {
    const createRes = await fetch(`${srv.baseUrl}/api/devices`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'Screen Device' }),
    });
    assert.equal(createRes.status, 201);
    const { device } = await createRes.json();

    const wsUrl = srv.baseUrl.replace(/^http/, 'ws') + '/socket.io/?EIO=4&transport=websocket';
    dash = await connectSocketIO(wsUrl);
    tracker = await connectSocketIO(wsUrl);

    dash.emit('join:dashboard', { pin: '' });
    const sync = await dash.waitFor('devices:sync');
    assert.equal(sync.devices.length, 1);
    assert.equal(sync.devices[0].screenSharing, false);

    tracker.emit('join:tracker', { token: device.token });
    const onlineStatus = await dash.waitFor('device:status');
    assert.equal(onlineStatus.online, true);

    // Tracker starts screen sharing after user consent
    tracker.emit('screen:status', { sharing: true });
    const screenOn = await dash.waitFor('device:screen-status');
    assert.equal(screenOn.id, device.id);
    assert.equal(screenOn.screenSharing, true);

    // Dashboard requests to watch screen -> tracker receives watcher-join
    dash.emit('screen:watch', { deviceId: device.id });
    const watcherJoin = await tracker.waitFor('screen:watcher-join');
    assert.equal(watcherJoin.viewerId, dash.sid);

    // Tracker sends WebRTC offer -> dashboard receives offer
    tracker.emit('screen:offer', {
      to: watcherJoin.viewerId,
      sdp: { type: 'offer', sdp: 'v=0-mock-offer' },
    });
    const offer = await dash.waitFor('screen:offer');
    assert.equal(offer.deviceId, device.id);
    assert.equal(offer.sdp.type, 'offer');

    // Dashboard sends WebRTC answer -> tracker receives answer
    dash.emit('screen:answer', {
      to: offer.from,
      sdp: { type: 'answer', sdp: 'v=0-mock-answer' },
    });
    const answer = await tracker.waitFor('screen:answer');
    assert.equal(answer.from, dash.sid);
    assert.equal(answer.sdp.type, 'answer');

    // ICE candidate exchange
    tracker.emit('screen:ice', {
      to: dash.sid,
      candidate: { candidate: 'candidate:1 1 udp 2122260223 127.0.0.1 50000 typ host' },
    });
    const ice = await dash.waitFor('screen:ice');
    assert.equal(ice.from, tracker.sid);
    assert.match(ice.candidate.candidate, /typ host/);

    // Tracker stops screen sharing -> dashboard notified
    tracker.emit('screen:status', { sharing: false });
    const screenOff = await dash.waitFor('device:screen-status');
    assert.equal(screenOff.id, device.id);
    assert.equal(screenOff.screenSharing, false);
  } finally {
    dash?.close();
    tracker?.close();
    await srv.close();
  }
});

test('lost-phone recovery: remote ring alarm and lost mode contact overlay', async () => {
  const srv = await startTestServer({ dashboardPin: '' });
  let dash = null;
  let tracker = null;
  try {
    const createRes = await fetch(`${srv.baseUrl}/api/devices`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'Lost Phone' }),
    });
    assert.equal(createRes.status, 201);
    const { device } = await createRes.json();

    const wsUrl = srv.baseUrl.replace(/^http/, 'ws') + '/socket.io/?EIO=4&transport=websocket';
    dash = await connectSocketIO(wsUrl);
    tracker = await connectSocketIO(wsUrl);

    dash.emit('join:dashboard', { pin: '' });
    await dash.waitFor('devices:sync');

    tracker.emit('join:tracker', { token: device.token });
    await dash.waitFor('device:status');

    // Dashboard triggers remote ring
    dash.emit('device:ring', { deviceId: device.id, active: true });
    const ringCmd = await tracker.waitFor('tracker:ring');
    assert.equal(ringCmd.active, true);
    const dashRing = await dash.waitFor('device:lost-status');
    assert.equal(dashRing.lostMode.ringing, true);

    // Tracker stops alarm
    tracker.emit('tracker:ring-stop');
    const dashRingStopped = await dash.waitFor('device:lost-status');
    assert.equal(dashRingStopped.lostMode.ringing, false);

    // Dashboard activates Lost Mode with recovery message & contact
    dash.emit('device:lost-mode', {
      deviceId: device.id,
      active: true,
      message: 'Please call to return my phone.',
      contact: '+91 98765 43210',
    });
    const lostCmd = await tracker.waitFor('tracker:lost-mode');
    assert.equal(lostCmd.active, true);
    assert.equal(lostCmd.message, 'Please call to return my phone.');
    assert.equal(lostCmd.contact, '+91 98765 43210');
    const dashLostOn = await dash.waitFor('device:lost-status');
    assert.equal(dashLostOn.lostMode.active, true);

    // Tracker dismisses Lost Mode
    tracker.emit('tracker:lost-dismiss');
    const dashDismissed = await dash.waitFor('device:lost-status');
    assert.equal(dashDismissed.lostMode.active, false);
  } finally {
    dash?.close();
    tracker?.close();
    await srv.close();
  }
});

test('supports expiring links and rate-limits failed PIN attempts', async () => {
  const srv = await startTestServer({ dashboardPin: '4321' });
  try {
    // 1. Expiring link sets expiresAt
    const createRes = await fetch(`${srv.baseUrl}/api/devices`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-dashboard-pin': '4321',
      },
      body: JSON.stringify({ name: 'Temp Trip', ttlMinutes: 60 }),
    });
    assert.equal(createRes.status, 201);
    const { device } = await createRes.json();
    assert.ok(typeof device.expiresAt === 'number' && device.expiresAt > Date.now());

    // 2. PIN brute-force rate limiting (5 failures -> 6th returns 429)
    for (let i = 0; i < 5; i += 1) {
      const bad = await fetch(`${srv.baseUrl}/api/auth/verify`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ pin: '0000' }),
      });
      assert.equal(bad.status, 401);
    }
    const locked = await fetch(`${srv.baseUrl}/api/auth/verify`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ pin: '4321' }),
    });
    assert.equal(locked.status, 429);
  } finally {
    await srv.close();
  }
});
