(() => {
  const pathParts = window.location.pathname.split('/').filter(Boolean);
  const token = pathParts[0] === 'track' ? pathParts[1] : '';

  const els = {
    brandDot: document.getElementById('brandDot'),
    connBadge: document.getElementById('connBadge'),
    connLabel: document.getElementById('connLabel'),
    invalidCard: document.getElementById('invalidCard'),
    invalidMessage: document.getElementById('invalidMessage'),
    trackerCard: document.getElementById('trackerCard'),
    deviceName: document.getElementById('deviceName'),
    httpsWarning: document.getElementById('httpsWarning'),
    radarStage: document.getElementById('radarStage'),
    statusText: document.getElementById('statusText'),
    geoErrorBox: document.getElementById('geoErrorBox'),
    toggleShareBtn: document.getElementById('toggleShareBtn'),
    speedVal: document.getElementById('speedVal'),
    accuracyVal: document.getElementById('accuracyVal'),
    updatesVal: document.getElementById('updatesVal'),
    lastSentVal: document.getElementById('lastSentVal'),
    coordsVal: document.getElementById('coordsVal'),
    wakeLockNote: document.getElementById('wakeLockNote'),
  };

  let socket = null;
  let watchId = null;
  let isSharing = false;
  let usingHighAccuracy = false;
  let hasUpgradedAccuracy = false;
  let updatesSent = 0;
  let wakeLock = null;
  let batteryObj = null;
  let lastSendTs = 0;

  function setConnBadge(mode, label) {
    els.connBadge.className = `conn-badge ${mode}`;
    els.connLabel.textContent = label;
  }

  function showInvalid(message) {
    stopSharing(false);
    els.trackerCard.classList.add('hidden');
    els.invalidCard.classList.remove('hidden');
    els.invalidMessage.textContent = message;
    setConnBadge('offline', 'Invalid link');
  }

  function applyAccent(hex) {
    if (!hex) return;
    document.documentElement.style.setProperty('--accent', hex);
  }

  function showGeoError(message) {
    els.geoErrorBox.textContent = message;
    els.geoErrorBox.classList.remove('hidden');
  }

  function hideGeoError() {
    els.geoErrorBox.classList.add('hidden');
  }

  async function initBattery() {
    try {
      if (typeof navigator.getBattery === 'function') {
        batteryObj = await navigator.getBattery();
      }
    } catch {
      batteryObj = null;
    }
  }

  async function acquireWakeLock() {
    try {
      if ('wakeLock' in navigator && document.visibilityState === 'visible') {
        wakeLock = await navigator.wakeLock.request('screen');
        els.wakeLockNote.textContent =
          'Screen wake-lock active — GPS will keep streaming while this tab stays open.';
      }
    } catch {
      // Optional browser capability
    }
  }

  async function releaseWakeLock() {
    try {
      if (wakeLock) {
        await wakeLock.release();
        wakeLock = null;
      }
    } catch {
      wakeLock = null;
    }
    els.wakeLockNote.textContent =
      'Keep this browser tab open while sharing so your phone continues sending live GPS updates.';
  }

  document.addEventListener('visibilitychange', () => {
    if (isSharing && document.visibilityState === 'visible') {
      acquireWakeLock();
    }
  });

  // If wakeLock couldn't be acquired before a user gesture, retry on first touch/click
  document.addEventListener(
    'pointerdown',
    () => {
      if (isSharing && !wakeLock) {
        acquireWakeLock();
      }
    },
    { passive: true }
  );

  function connectSocket() {
    if (socket) return;
    socket = io({
      transports: ['websocket'],
      reconnectionAttempts: Infinity,
      reconnectionDelay: 1000,
    });

    socket.on('connect', () => {
      if (!isSharing) {
        setConnBadge('online', 'Ready');
        return;
      }
      joinTrackerRoom();
    });

    socket.on('disconnect', () => {
      setConnBadge('offline', 'Reconnecting…');
    });

    socket.on('tracker:meta', ({ name, color }) => {
      if (name) els.deviceName.textContent = name;
      if (color) applyAccent(color);
    });

    socket.on('tracker:revoked', ({ reason }) => {
      showInvalid(reason || 'This tracking link was revoked.');
    });
  }

  function joinTrackerRoom() {
    if (!socket || !socket.connected) return;
    socket.emit('join:tracker', { token }, (ack) => {
      if (!ack?.ok) {
        showInvalid(ack?.error || 'Tracking link is invalid or revoked.');
        return;
      }
      if (updatesSent > 0) {
        setConnBadge('online', 'Sharing Live');
      } else {
        setConnBadge('online', 'Waiting for GPS…');
      }
    });
  }

  async function sendLocation(payload) {
    // Throttle extreme high-frequency sensor bursts to at most 1 update/sec
    const now = Date.now();
    if (now - lastSendTs < 950) return;
    lastSendTs = now;

    let delivered = false;
    if (socket && socket.connected) {
      socket.emit('location:update', payload, (ack) => {
        if (ack?.ok) {
          onDelivered(payload);
        }
      });
      delivered = true;
    }

    if (!delivered) {
      try {
        const res = await fetch(`/api/track/${encodeURIComponent(token)}/location`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(payload),
        });
        if (res.status === 404) {
          showInvalid('This tracking link was removed from the dashboard.');
          return;
        }
        if (res.ok) {
          onDelivered(payload);
        }
      } catch {
        // Will retry on next GPS fix or WS reconnect
      }
    }
  }

  function onDelivered(payload) {
    updatesSent += 1;
    setConnBadge('online', 'Sharing Live');
    els.updatesVal.textContent = String(updatesSent);
    els.lastSentVal.textContent = new Date().toLocaleTimeString([], {
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
    });

    if (payload.speed !== null && payload.speed !== undefined) {
      const kmh = payload.speed * 3.6;
      els.speedVal.textContent = `${kmh < 10 ? kmh.toFixed(1) : Math.round(kmh)} km/h`;
    } else {
      els.speedVal.textContent = '0.0 km/h';
    }

    els.accuracyVal.textContent =
      payload.accuracy !== null && payload.accuracy !== undefined
        ? `±${Math.round(payload.accuracy)} m`
        : '—';

    els.coordsVal.textContent = `${payload.lat.toFixed(5)}, ${payload.lng.toFixed(5)}`;
  }

  function onPosition(pos) {
    hideGeoError();
    els.statusText.textContent = 'Streaming live GPS location to your dashboard…';
    els.statusText.classList.add('live');
    const c = pos.coords;

    // If the user granted Precise location (accuracy <= 200m), silently upgrade to
    // high-accuracy GPS for speed & finer trails. If they granted Approximate (~1-3km),
    // stay on standard accuracy so Android Chrome does not re-show the permission prompt.
    if (
      !usingHighAccuracy &&
      !hasUpgradedAccuracy &&
      Number.isFinite(c.accuracy) &&
      c.accuracy <= 200
    ) {
      hasUpgradedAccuracy = true;
      startWatch(true);
    }

    const payload = {
      lat: c.latitude,
      lng: c.longitude,
      accuracy: Number.isFinite(c.accuracy) ? c.accuracy : null,
      speed: Number.isFinite(c.speed) && c.speed >= 0 ? c.speed : null,
      heading: Number.isFinite(c.heading) && c.heading >= 0 ? c.heading : null,
      altitude: Number.isFinite(c.altitude) ? c.altitude : null,
      battery: batteryObj ? Math.round(batteryObj.level * 100) : null,
      charging: batteryObj ? Boolean(batteryObj.charging) : null,
      timestamp: pos.timestamp || Date.now(),
    };
    sendLocation(payload);
  }

  function startWatch(highAccuracy) {
    if (watchId !== null) {
      navigator.geolocation.clearWatch(watchId);
      watchId = null;
    }
    usingHighAccuracy = highAccuracy;
    watchId = navigator.geolocation.watchPosition(onPosition, onGeoError, {
      enableHighAccuracy: highAccuracy,
      maximumAge: highAccuracy ? 5000 : 15000,
      timeout: highAccuracy ? 12000 : 25000,
    });
  }

  function onGeoError(err) {
    let msg = 'Unable to retrieve GPS location.';
    if (err.code === 1) {
      msg =
        'Location permission denied. Tap the lock/tune icon in your browser address bar → Permissions → Location → Allow, then tap Start again.';
      stopSharing(true);
    } else if (err.code === 2 || err.code === 3) {
      // If high-accuracy GPS times out indoors or user granted Approximate location,
      // switch once to standard accuracy without re-prompting for Precise.
      if (usingHighAccuracy && isSharing) {
        hideGeoError();
        els.statusText.textContent = 'Switching to standard location accuracy…';
        startWatch(false);
        return;
      }
      msg =
        err.code === 2
          ? 'Location signal unavailable right now. Make sure phone Location/GPS is turned on.'
          : 'Waiting for location fix…';
    }
    showGeoError(msg);
  }

  function startSharing() {
    if (!('geolocation' in navigator)) {
      showGeoError('This browser does not support GPS geolocation.');
      return;
    }
    if (isSharing && watchId !== null) {
      return;
    }

    hideGeoError();
    isSharing = true;
    els.radarStage.classList.add('active');
    els.toggleShareBtn.classList.add('stop');
    els.toggleShareBtn.textContent = 'Stop Sharing Location';
    els.statusText.textContent =
      'Requesting GPS fix… Select Precise and tap "Allow while visiting the site" once.';
    els.statusText.classList.remove('live');

    connectSocket();
    joinTrackerRoom();
    acquireWakeLock();

    hasUpgradedAccuracy = false;
    startWatch(false);
  }

  function stopSharing(notifyServer = true) {
    isSharing = false;
    if (watchId !== null) {
      navigator.geolocation.clearWatch(watchId);
      watchId = null;
    }
    if (notifyServer && socket && socket.connected) {
      socket.emit('tracker:stop');
    }
    releaseWakeLock();

    els.radarStage.classList.remove('active');
    els.toggleShareBtn.classList.remove('stop');
    els.toggleShareBtn.textContent = 'Start Sharing Location';
    els.statusText.textContent =
      'Location sharing paused. Tap below whenever you want to resume.';
    els.statusText.classList.remove('live');
    if (socket && socket.connected) {
      setConnBadge('online', 'Paused');
    }
  }

  els.toggleShareBtn.addEventListener('click', () => {
    if (isSharing) {
      stopSharing(true);
    } else {
      startSharing();
    }
  });

  window.addEventListener('beforeunload', () => {
    if (isSharing && socket && socket.connected) {
      socket.emit('tracker:stop');
    }
  });

  async function init() {
    if (!token) {
      showInvalid('No tracking token found in this URL.');
      return;
    }

    if (!window.isSecureContext) {
      els.httpsWarning.classList.remove('hidden');
    }

    await initBattery();

    try {
      const res = await fetch(`/api/track/${encodeURIComponent(token)}`);
      const data = await res.json();
      if (!res.ok || !data.valid) {
        showInvalid(data.error || 'Tracking link not found or revoked.');
        return;
      }

      els.deviceName.textContent = data.device.name;
      applyAccent(data.device.color);
      els.trackerCard.classList.remove('hidden');
      setConnBadge('online', 'Connecting…');
      connectSocket();

      // Automatically request browser location permission & start sharing on open
      if (window.isSecureContext && 'geolocation' in navigator) {
        startSharing();
      } else {
        setConnBadge('online', 'Ready');
      }
    } catch {
      showInvalid('Could not connect to the tracking server. Please check your internet connection.');
    }
  }

  init();
})();
