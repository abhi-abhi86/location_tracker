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
    gpsStatusPill: document.getElementById('gpsStatusPill'),
    gpsStatusLabel: document.getElementById('gpsStatusLabel'),
    screenStatusPill: document.getElementById('screenStatusPill'),
    screenStatusLabel: document.getElementById('screenStatusLabel'),
    sessionTimerPill: document.getElementById('sessionTimerPill'),
    sessionTimerLabel: document.getElementById('sessionTimerLabel'),
    httpsWarning: document.getElementById('httpsWarning'),
    radarStage: document.getElementById('radarStage'),
    statusText: document.getElementById('statusText'),
    geoErrorBox: document.getElementById('geoErrorBox'),
    toggleShareBtn: document.getElementById('toggleShareBtn'),
    toggleScreenBtn: document.getElementById('toggleScreenBtn'),
    screenNoticeBox: document.getElementById('screenNoticeBox'),
    speedVal: document.getElementById('speedVal'),
    accuracyVal: document.getElementById('accuracyVal'),
    updatesVal: document.getElementById('updatesVal'),
    lastSentVal: document.getElementById('lastSentVal'),
    coordsVal: document.getElementById('coordsVal'),
    wakeLockNote: document.getElementById('wakeLockNote'),
    lostOverlay: document.getElementById('lostOverlay'),
    lostMessageText: document.getElementById('lostMessageText'),
    lostCallLink: document.getElementById('lostCallLink'),
    lostShareScreenBtn: document.getElementById('lostShareScreenBtn'),
    lostStopRingBtn: document.getElementById('lostStopRingBtn'),
    lostDismissBtn: document.getElementById('lostDismissBtn'),
    ringBanner: document.getElementById('ringBanner'),
    ringStopBtn: document.getElementById('ringStopBtn'),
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
  let screenStream = null;
  let isScreenSharing = false;
  let sessionStartTime = null;
  let sessionTimerInterval = null;
  let audioCtx = null;
  let ringInterval = null;
  let isRinging = false;
  let lostModeActive = false;
  const peerConnections = new Map(); // viewerId -> RTCPeerConnection
  const RTC_CONFIG = {
    iceServers: [
      { urls: 'stun:stun.l.google.com:19302' },
      { urls: 'stun:stun1.l.google.com:19302' },
    ],
  };

  function formatDuration(ms) {
    const totalSec = Math.max(0, Math.floor(ms / 1000));
    const hrs = Math.floor(totalSec / 3600);
    const mins = Math.floor((totalSec % 3600) / 60);
    const secs = totalSec % 60;
    const mm = String(mins).padStart(2, '0');
    const ss = String(secs).padStart(2, '0');
    return hrs > 0 ? `${String(hrs).padStart(2, '0')}:${mm}:${ss}` : `${mm}:${ss}`;
  }

  function renderSessionTimer() {
    if (!sessionStartTime) {
      els.sessionTimerLabel.textContent = 'Sharing: 00:00';
      els.sessionTimerPill.classList.remove('active');
      return;
    }
    const elapsed = Date.now() - sessionStartTime;
    els.sessionTimerLabel.textContent = `Sharing for ${formatDuration(elapsed)}`;
    els.sessionTimerPill.classList.add('active');
  }

  function updateSharingIndicators() {
    if (isSharing && updatesSent > 0) {
      els.gpsStatusPill.className = 'status-pill live';
      els.gpsStatusLabel.textContent = 'GPS: Live';
    } else if (isSharing) {
      els.gpsStatusPill.className = 'status-pill pending';
      els.gpsStatusLabel.textContent = 'GPS: Waiting';
    } else {
      els.gpsStatusPill.className = 'status-pill';
      els.gpsStatusLabel.textContent = 'GPS: Off';
    }

    if (isScreenSharing) {
      els.screenStatusPill.className = 'status-pill live';
      els.screenStatusLabel.textContent = 'Screen: Live';
    } else {
      els.screenStatusPill.className = 'status-pill';
      els.screenStatusLabel.textContent = 'Screen: Off';
    }

    if (isSharing || isScreenSharing) {
      if (!sessionStartTime) {
        sessionStartTime = Date.now();
      }
      renderSessionTimer();
      if (!sessionTimerInterval) {
        sessionTimerInterval = setInterval(renderSessionTimer, 1000);
      }
    } else {
      if (sessionTimerInterval) {
        clearInterval(sessionTimerInterval);
        sessionTimerInterval = null;
      }
      sessionStartTime = null;
      renderSessionTimer();
    }
  }

  function setConnBadge(mode, label) {
    els.connBadge.className = `conn-badge ${mode}`;
    els.connLabel.textContent = label;
  }

  function showInvalid(message) {
    stopScreenShare(false);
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
  // Also unlock Web Audio so remote "Ring Phone" alarm can play if the phone is misplaced.
  function unlockAudio() {
    try {
      const Ctx = window.AudioContext || window.webkitAudioContext;
      if (!Ctx) return;
      if (!audioCtx) {
        audioCtx = new Ctx();
      }
      if (audioCtx.state === 'suspended') {
        audioCtx.resume().catch(() => {});
      }
    } catch {
      // Optional browser capability
    }
  }

  function playSirenPulse() {
    try {
      unlockAudio();
      if (!audioCtx || audioCtx.state !== 'running') return;
      const now = audioCtx.currentTime;
      const osc = audioCtx.createOscillator();
      const gain = audioCtx.createGain();
      osc.type = 'triangle';
      osc.frequency.setValueAtTime(880, now);
      osc.frequency.setValueAtTime(1180, now + 0.22);
      osc.frequency.setValueAtTime(880, now + 0.44);
      gain.gain.setValueAtTime(0.001, now);
      gain.gain.exponentialRampToValueAtTime(0.65, now + 0.04);
      gain.gain.exponentialRampToValueAtTime(0.001, now + 0.68);
      osc.connect(gain);
      gain.connect(audioCtx.destination);
      osc.start(now);
      osc.stop(now + 0.7);
    } catch {
      // Ignore audio errors
    }
  }

  function updateRingUi() {
    els.lostStopRingBtn.classList.toggle('hidden', !isRinging);
    els.ringBanner.classList.toggle('hidden', !isRinging || lostModeActive);
  }

  function startRinging() {
    if (isRinging) return;
    isRinging = true;
    updateRingUi();
    playSirenPulse();
    if (typeof navigator.vibrate === 'function') {
      navigator.vibrate([500, 200, 500, 200]);
    }
    ringInterval = setInterval(() => {
      playSirenPulse();
      if (typeof navigator.vibrate === 'function') {
        navigator.vibrate([500, 200, 500]);
      }
    }, 950);
  }

  function stopRinging(notifyServer = true) {
    isRinging = false;
    if (ringInterval) {
      clearInterval(ringInterval);
      ringInterval = null;
    }
    if (typeof navigator.vibrate === 'function') {
      navigator.vibrate(0);
    }
    updateRingUi();
    if (notifyServer && socket && socket.connected) {
      socket.emit('tracker:ring-stop');
    }
  }

  function applyLostMode(lostMode) {
    const active = Boolean(lostMode?.active);
    lostModeActive = active;
    if (active) {
      els.lostMessageText.textContent =
        lostMode.message || 'This device has been marked as lost by its owner.';
      const contact = (lostMode.contact || '').trim();
      if (contact) {
        els.lostCallLink.href = `tel:${contact.replace(/[^+\d]/g, '') || contact}`;
        els.lostCallLink.textContent = `Call Owner (${contact})`;
        els.lostCallLink.classList.remove('hidden');
      } else {
        els.lostCallLink.classList.add('hidden');
      }
      const canShareScreen =
        !isScreenSharing &&
        window.isSecureContext &&
        navigator.mediaDevices &&
        typeof navigator.mediaDevices.getDisplayMedia === 'function';
      els.lostShareScreenBtn.classList.toggle('hidden', !canShareScreen);
      els.lostOverlay.classList.remove('hidden');
    } else {
      els.lostOverlay.classList.add('hidden');
    }

    if (lostMode?.ringing) {
      startRinging();
    } else if (lostMode && lostMode.ringing === false) {
      stopRinging(false);
    } else {
      updateRingUi();
    }
  }

  document.addEventListener(
    'pointerdown',
    () => {
      unlockAudio();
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
      if (!isSharing && !isScreenSharing) {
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
      stopRinging(false);
      applyLostMode({ active: false, ringing: false });
      showInvalid(reason || 'This tracking link was revoked.');
    });

    socket.on('tracker:ring', ({ active }) => {
      if (active) {
        startRinging();
      } else {
        stopRinging(false);
      }
    });

    socket.on('tracker:lost-mode', (lostMode) => {
      applyLostMode(lostMode);
    });

    socket.on('screen:watcher-join', async ({ viewerId }) => {
      if (!isScreenSharing || !screenStream || !viewerId) return;
      await createScreenOffer(viewerId);
    });

    socket.on('screen:watcher-leave', ({ viewerId }) => {
      closePeerConnection(viewerId);
    });

    socket.on('screen:answer', async ({ from, sdp }) => {
      const pc = peerConnections.get(from);
      if (!pc || !sdp) return;
      try {
        await pc.setRemoteDescription(new RTCSessionDescription(sdp));
      } catch {
        // Ignore stale answer
      }
    });

    socket.on('screen:ice', async ({ from, candidate }) => {
      const pc = peerConnections.get(from);
      if (!pc || !candidate) return;
      try {
        await pc.addIceCandidate(new RTCIceCandidate(candidate));
      } catch {
        // Ignore ICE candidate errors
      }
    });
  }

  function joinTrackerRoom() {
    if (!socket || !socket.connected) return;
    socket.emit('join:tracker', { token }, (ack) => {
      if (!ack?.ok) {
        showInvalid(ack?.error || 'Tracking link is invalid or revoked.');
        return;
      }
      if (isScreenSharing) {
        socket.emit('screen:status', { sharing: true });
      }
      if (ack.lostMode) {
        applyLostMode(ack.lostMode);
      }
      if (updatesSent > 0) {
        setConnBadge('online', 'Sharing Live');
      } else if (isScreenSharing) {
        setConnBadge('online', 'Screen Live');
      } else {
        setConnBadge('online', 'Waiting for GPS…');
      }
    });
  }

  async function flushOfflineQueue() {
    if (!token || !navigator.onLine) return;
    const key = `pulsetrack_offline_${token}`;
    let queue = [];
    try {
      queue = JSON.parse(localStorage.getItem(key) || '[]');
    } catch {
      queue = [];
    }
    if (!Array.isArray(queue) || queue.length === 0) return;

    const remaining = [];
    for (let i = 0; i < queue.length; i += 1) {
      const item = queue[i];
      try {
        const res = await fetch(`/api/track/${encodeURIComponent(token)}/location`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(item),
        });
        if (res.status === 404) {
          localStorage.removeItem(key);
          showInvalid('This tracking link was removed from the dashboard.');
          return;
        }
        if (!res.ok) {
          remaining.push(...queue.slice(i));
          break;
        }
      } catch {
        remaining.push(...queue.slice(i));
        break;
      }
    }

    try {
      if (remaining.length === 0) {
        localStorage.removeItem(key);
      } else {
        localStorage.setItem(key, JSON.stringify(remaining.slice(-100)));
      }
    } catch {
      // Ignore storage quota error
    }
  }

  function enqueueOfflinePoint(payload) {
    if (!token) return;
    const key = `pulsetrack_offline_${token}`;
    try {
      const queue = JSON.parse(localStorage.getItem(key) || '[]');
      const next = Array.isArray(queue) ? queue : [];
      next.push(payload);
      localStorage.setItem(key, JSON.stringify(next.slice(-100)));
    } catch {
      // Ignore storage quota error
    }
  }

  window.addEventListener('online', () => {
    flushOfflineQueue();
  });

  async function sendLocation(payload) {
    // Throttle extreme high-frequency sensor bursts to at most 1 update/sec
    const now = Date.now();
    if (now - lastSendTs < 950) return;
    lastSendTs = now;

    if (socket && socket.connected) {
      socket.emit('location:update', payload, (ack) => {
        if (ack?.ok) {
          onDelivered(payload);
          flushOfflineQueue();
        } else {
          enqueueOfflinePoint(payload);
        }
      });
      return;
    }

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
        flushOfflineQueue();
      } else {
        enqueueOfflinePoint(payload);
      }
    } catch {
      enqueueOfflinePoint(payload);
    }
  }

  function onDelivered(payload) {
    updatesSent += 1;
    setConnBadge('online', 'Sharing Live');
    updateSharingIndicators();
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
    updateSharingIndicators();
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
    updateSharingIndicators();
    if (watchId !== null) {
      navigator.geolocation.clearWatch(watchId);
      watchId = null;
    }
    if (notifyServer && !isScreenSharing && socket && socket.connected) {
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
      setConnBadge('online', isScreenSharing ? 'Screen Live' : 'Paused');
    }
  }

  function showScreenNotice(message, isError = false) {
    els.screenNoticeBox.textContent = message;
    els.screenNoticeBox.classList.toggle('error', isError);
    els.screenNoticeBox.classList.remove('hidden');
  }

  function hideScreenNotice() {
    els.screenNoticeBox.classList.add('hidden');
  }

  function closePeerConnection(viewerId) {
    const pc = peerConnections.get(viewerId);
    if (!pc) return;
    try {
      pc.close();
    } catch {
      // Ignore close error
    }
    peerConnections.delete(viewerId);
  }

  async function createScreenOffer(viewerId) {
    closePeerConnection(viewerId);
    const pc = new RTCPeerConnection(RTC_CONFIG);
    peerConnections.set(viewerId, pc);

    for (const track of screenStream.getTracks()) {
      pc.addTrack(track, screenStream);
    }

    pc.onicecandidate = (event) => {
      if (event.candidate && socket && socket.connected) {
        socket.emit('screen:ice', {
          to: viewerId,
          candidate: event.candidate,
        });
      }
    };

    pc.onconnectionstatechange = () => {
      if (
        pc.connectionState === 'failed' ||
        pc.connectionState === 'closed' ||
        pc.connectionState === 'disconnected'
      ) {
        closePeerConnection(viewerId);
      }
    };

    const offer = await pc.createOffer();
    await pc.setLocalDescription(offer);
    if (socket && socket.connected) {
      socket.emit('screen:offer', {
        to: viewerId,
        sdp: pc.localDescription,
      });
    }
  }

  async function startScreenShare() {
    if (!window.isSecureContext) {
      showScreenNotice('Screen sharing requires an HTTPS connection.', true);
      return;
    }
    if (!navigator.mediaDevices || typeof navigator.mediaDevices.getDisplayMedia !== 'function') {
      showScreenNotice(
        'Screen sharing is not supported in this browser (try Chrome/Edge on Desktop or Android).',
        true
      );
      return;
    }
    if (isScreenSharing) return;

    hideScreenNotice();
    try {
      const stream = await navigator.mediaDevices.getDisplayMedia({
        video: { frameRate: { ideal: 15, max: 30 } },
        audio: false,
      });
      screenStream = stream;
      isScreenSharing = true;
      updateSharingIndicators();

      for (const track of stream.getTracks()) {
        track.addEventListener('ended', () => {
          stopScreenShare(true);
        });
      }

      els.toggleScreenBtn.classList.add('active');
      els.toggleScreenBtn.textContent = 'Stop Screen Share';
      showScreenNotice('Screen sharing is active. Open "Watch Screen" on the dashboard to view.');

      connectSocket();
      if (socket && socket.connected) {
        joinTrackerRoom();
      }
    } catch (err) {
      isScreenSharing = false;
      screenStream = null;
      if (err && (err.name === 'NotAllowedError' || err.name === 'AbortError')) {
        showScreenNotice('Screen share permission was cancelled or denied.', true);
      } else {
        showScreenNotice('Could not start screen sharing on this device.', true);
      }
    }
  }

  function stopScreenShare(notifyServer = true) {
    const wasSharing = isScreenSharing;
    isScreenSharing = false;
    updateSharingIndicators();

    for (const viewerId of Array.from(peerConnections.keys())) {
      closePeerConnection(viewerId);
    }

    if (screenStream) {
      for (const track of screenStream.getTracks()) {
        try {
          track.stop();
        } catch {
          // Ignore track stop error
        }
      }
      screenStream = null;
    }

    els.toggleScreenBtn.classList.remove('active');
    els.toggleScreenBtn.textContent = 'Share Screen (Requires Permission)';
    if (wasSharing) {
      showScreenNotice('Screen sharing stopped.');
    }

    if (notifyServer && socket && socket.connected) {
      socket.emit('screen:status', { sharing: false });
      if (!isSharing) {
        socket.emit('tracker:stop');
        setConnBadge('online', 'Paused');
      }
    }
  }

  els.toggleShareBtn.addEventListener('click', () => {
    if (isSharing) {
      stopSharing(true);
    } else {
      startSharing();
    }
  });

  els.toggleScreenBtn.addEventListener('click', () => {
    if (isScreenSharing) {
      stopScreenShare(true);
    } else {
      startScreenShare();
    }
  });

  els.ringStopBtn.addEventListener('click', () => stopRinging(true));
  els.lostStopRingBtn.addEventListener('click', () => stopRinging(true));
  els.lostDismissBtn.addEventListener('click', () => {
    stopRinging(false);
    applyLostMode({ active: false, ringing: false });
    if (socket && socket.connected) {
      socket.emit('tracker:lost-dismiss');
    }
  });
  els.lostShareScreenBtn.addEventListener('click', async () => {
    await startScreenShare();
    if (isScreenSharing) {
      els.lostShareScreenBtn.classList.add('hidden');
    }
  });

  window.addEventListener('beforeunload', () => {
    stopScreenShare(true);
    if (isSharing && socket && socket.connected) {
      socket.emit('tracker:stop');
    }
  });

  async function init() {
    if ('serviceWorker' in navigator) {
      navigator.serviceWorker.register('/sw.js').catch(() => {});
    }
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
