(() => {
  const PALETTE = [
    '#38bdf8',
    '#22c55e',
    '#f59e0b',
    '#a855f7',
    '#f43f5e',
    '#14b8a6',
    '#fb7185',
    '#6366f1',
  ];

  const state = {
    pin: sessionStorage.getItem('dashboard_pin') || '',
    pinRequired: false,
    devices: new Map(),
    layers: new Map(), // deviceId -> { marker, accuracyCircle, trailLine, startDot }
    showTrails: true,
    followingId: null,
    selectedColor: PALETTE[0],
    socket: null,
    activeTileKey: 'dark',
    hasAutoFitted: false,
    watchingDeviceId: null,
    screenPeerConnection: null,
    screenSharerSocketId: null,
    lostModalDeviceId: null,
    lowBatteryAlerted: new Set(),
    lastMoveAlertTs: new Map(),
    demoTimer: null,
    demoDeviceId: null,
  };

  const RTC_CONFIG = {
    iceServers: [
      { urls: 'stun:stun.l.google.com:19302' },
      { urls: 'stun:stun1.l.google.com:19302' },
    ],
  };

  // DOM refs
  const els = {
    sidebar: document.getElementById('sidebar'),
    openSidebarBtn: document.getElementById('openSidebarBtn'),
    closeSidebarBtn: document.getElementById('closeSidebarBtn'),
    connPill: document.getElementById('connPill'),
    connText: document.getElementById('connText'),
    onlineCount: document.getElementById('onlineCount'),
    totalCount: document.getElementById('totalCount'),
    mobileBadgeCount: document.getElementById('mobileBadgeCount'),
    httpsBanner: document.getElementById('httpsBanner'),
    deviceList: document.getElementById('deviceList'),
    emptyState: document.getElementById('emptyState'),
    openCreateBtn: document.getElementById('openCreateBtn'),
    demoModeBtn: document.getElementById('demoModeBtn'),
    createModal: document.getElementById('createModal'),
    createForm: document.getElementById('createForm'),
    deviceNameInput: document.getElementById('deviceNameInput'),
    deviceSlugInput: document.getElementById('deviceSlugInput'),
    deviceTtlSelect: document.getElementById('deviceTtlSelect'),
    colorSwatches: document.getElementById('colorSwatches'),
    shareModal: document.getElementById('shareModal'),
    shareDeviceName: document.getElementById('shareDeviceName'),
    qrContainer: document.getElementById('qrContainer'),
    shareUrlInput: document.getElementById('shareUrlInput'),
    copyShareUrlBtn: document.getElementById('copyShareUrlBtn'),
    whatsappShareBtn: document.getElementById('whatsappShareBtn'),
    openLinkPreviewBtn: document.getElementById('openLinkPreviewBtn'),
    pinModal: document.getElementById('pinModal'),
    pinForm: document.getElementById('pinForm'),
    pinInput: document.getElementById('pinInput'),
    pinError: document.getElementById('pinError'),
    toggleTrailsBtn: document.getElementById('toggleTrailsBtn'),
    fitAllBtn: document.getElementById('fitAllBtn'),
    followBanner: document.getElementById('followBanner'),
    followDeviceName: document.getElementById('followDeviceName'),
    stopFollowBtn: document.getElementById('stopFollowBtn'),
    screenModal: document.getElementById('screenModal'),
    screenModalTitle: document.getElementById('screenModalTitle'),
    screenLivePill: document.getElementById('screenLivePill'),
    screenFullscreenBtn: document.getElementById('screenFullscreenBtn'),
    closeScreenModalBtn: document.getElementById('closeScreenModalBtn'),
    screenVideoStage: document.getElementById('screenVideoStage'),
    screenVideo: document.getElementById('screenVideo'),
    screenViewerStatus: document.getElementById('screenViewerStatus'),
    lostModal: document.getElementById('lostModal'),
    lostForm: document.getElementById('lostForm'),
    lostTargetName: document.getElementById('lostTargetName'),
    lostMessageInput: document.getElementById('lostMessageInput'),
    lostContactInput: document.getElementById('lostContactInput'),
    disableLostModeBtn: document.getElementById('disableLostModeBtn'),
    toastStack: document.getElementById('toastStack'),
  };

  // Map setup
  const map = L.map('map', {
    zoomControl: true,
    attributionControl: true,
  }).setView([20, 0], 2);

  const tileLayers = {
    dark: L.tileLayer(
      'https://{s}.basemaps.cartocdn.com/dark_all/{z}/{x}/{y}{r}.png',
      {
        subdomains: 'abcd',
        maxZoom: 20,
        attribution: '&copy; OpenStreetMap &copy; CARTO',
      }
    ),
    street: L.tileLayer(
      'https://{s}.basemaps.cartocdn.com/rastertiles/voyager/{z}/{x}/{y}{r}.png',
      {
        subdomains: 'abcd',
        maxZoom: 20,
        attribution: '&copy; OpenStreetMap &copy; CARTO',
      }
    ),
    satellite: L.tileLayer(
      'https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}',
      {
        maxZoom: 19,
        attribution: 'Tiles &copy; Esri',
      }
    ),
  };

  tileLayers.dark.addTo(map);

  // Check HTTPS hint
  const isLocalhost =
    location.hostname === 'localhost' || location.hostname === '127.0.0.1';
  if (location.protocol !== 'https:' && !isLocalhost) {
    els.httpsBanner.classList.remove('hidden');
  }

  // Helpers
  function toast(message) {
    const node = document.createElement('div');
    node.className = 'toast';
    node.textContent = message;
    els.toastStack.appendChild(node);
    setTimeout(() => {
      node.style.opacity = '0';
      node.style.transition = 'opacity 0.25s ease';
      setTimeout(() => node.remove(), 260);
    }, 2800);
  }

  function escapeHtml(str) {
    const div = document.createElement('div');
    div.textContent = String(str ?? '');
    return div.innerHTML;
  }

  function shareUrlFor(device) {
    return `${window.location.origin}/track/${device.token}`;
  }

  function formatSpeed(speedMs) {
    if (speedMs === null || speedMs === undefined) return '—';
    const kmh = speedMs * 3.6;
    return `${kmh < 10 ? kmh.toFixed(1) : Math.round(kmh)} km/h`;
  }

  function formatAccuracy(acc) {
    if (acc === null || acc === undefined) return '—';
    return `±${Math.round(acc)} m`;
  }

  function formatDistance(meters) {
    if (!meters || meters < 1) return '0 m';
    if (meters < 1000) return `${Math.round(meters)} m`;
    return `${(meters / 1000).toFixed(2)} km`;
  }

  function formatRelativeTime(ts) {
    if (!ts) return 'Never connected';
    const diffSec = Math.max(0, Math.floor((Date.now() - ts) / 1000));
    if (diffSec < 5) return 'Just now';
    if (diffSec < 60) return `${diffSec}s ago`;
    const mins = Math.floor(diffSec / 60);
    if (mins < 60) return `${mins}m ago`;
    const hrs = Math.floor(mins / 60);
    if (hrs < 24) return `${hrs}h ago`;
    return new Date(ts).toLocaleDateString();
  }

  async function apiFetch(url, options = {}) {
    const headers = { ...(options.headers || {}) };
    if (state.pin) {
      headers['x-dashboard-pin'] = state.pin;
    }
    if (options.body && !headers['Content-Type']) {
      headers['Content-Type'] = 'application/json';
    }
    const res = await fetch(url, { ...options, headers });
    if (res.status === 401) {
      showPinModal('Session PIN required.');
      throw new Error('Unauthorized');
    }
    return res;
  }

  async function copyText(text) {
    try {
      await navigator.clipboard.writeText(text);
      toast('Link copied to clipboard');
    } catch {
      const temp = document.createElement('textarea');
      temp.value = text;
      document.body.appendChild(temp);
      temp.select();
      document.execCommand('copy');
      temp.remove();
      toast('Link copied to clipboard');
    }
  }

  // Color swatches
  function renderSwatches() {
    els.colorSwatches.innerHTML = '';
    PALETTE.forEach((hex) => {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = `swatch${hex === state.selectedColor ? ' selected' : ''}`;
      btn.style.background = hex;
      btn.setAttribute('aria-label', `Select color ${hex}`);
      btn.addEventListener('click', () => {
        state.selectedColor = hex;
        renderSwatches();
      });
      els.colorSwatches.appendChild(btn);
    });
  }
  renderSwatches();

  // Map marker & trail rendering
  function createDeviceIcon(device) {
    const cls = device.online ? 'online' : 'offline';
    return L.divIcon({
      className: '',
      iconSize: [28, 28],
      iconAnchor: [14, 14],
      popupAnchor: [0, -14],
      html: `
        <div class="tracker-marker-wrap ${cls}">
          <div class="tracker-marker-pulse" style="background:${escapeHtml(device.color)}"></div>
          <div class="tracker-marker-dot" style="background:${escapeHtml(device.color)}"></div>
        </div>
      `,
    });
  }

  function popupHtml(device) {
    const p = device.latest;
    if (!p) {
      return `<div class="popup-content"><div class="popup-title">${escapeHtml(device.name)}</div><div>Waiting for GPS fix…</div></div>`;
    }
    return `
      <div class="popup-content">
        <div class="popup-title">${escapeHtml(device.name)}</div>
        <div>Status: <strong>${device.online ? 'Live' : 'Offline'}</strong></div>
        <div>Speed: <strong>${formatSpeed(p.speed)}</strong></div>
        <div>Accuracy: <strong>${formatAccuracy(p.accuracy)}</strong></div>
        <div>Distance: <strong>${formatDistance(device.totalDistanceMeters)}</strong></div>
        <div>Updated: ${formatRelativeTime(p.timestamp)}</div>
      </div>
    `;
  }

  function syncDeviceMapLayer(device) {
    let entry = state.layers.get(device.id);
    const hasPoint = Boolean(device.latest);

    if (!hasPoint) {
      if (entry) {
        removeDeviceMapLayer(device.id);
      }
      return;
    }

    const latLng = [device.latest.lat, device.latest.lng];
    const trailCoords = (device.trail || []).map((pt) => [pt.lat, pt.lng]);

    if (!entry) {
      const accuracyCircle = L.circle(latLng, {
        radius: device.latest.accuracy || 15,
        color: device.color,
        fillColor: device.color,
        fillOpacity: 0.12,
        weight: 1.2,
      }).addTo(map);

      const trailLine = L.polyline(trailCoords, {
        color: device.color,
        weight: 3.5,
        opacity: 0.85,
        lineJoin: 'round',
      });
      if (state.showTrails) {
        trailLine.addTo(map);
      }

      const marker = L.marker(latLng, {
        icon: createDeviceIcon(device),
      })
        .bindPopup(popupHtml(device))
        .addTo(map);

      entry = { marker, accuracyCircle, trailLine };
      state.layers.set(device.id, entry);
    } else {
      entry.marker.setLatLng(latLng);
      entry.marker.setIcon(createDeviceIcon(device));
      entry.marker.setPopupContent(popupHtml(device));

      entry.accuracyCircle.setLatLng(latLng);
      entry.accuracyCircle.setRadius(device.latest.accuracy || 15);
      entry.accuracyCircle.setStyle({
        color: device.color,
        fillColor: device.color,
      });

      entry.trailLine.setLatLngs(trailCoords);
      entry.trailLine.setStyle({ color: device.color });
      if (state.showTrails && !map.hasLayer(entry.trailLine)) {
        entry.trailLine.addTo(map);
      } else if (!state.showTrails && map.hasLayer(entry.trailLine)) {
        map.removeLayer(entry.trailLine);
      }
    }

    if (state.followingId === device.id) {
      map.panTo(latLng, { animate: true, duration: 0.5 });
    }
  }

  function removeDeviceMapLayer(deviceId) {
    const entry = state.layers.get(deviceId);
    if (!entry) return;
    map.removeLayer(entry.marker);
    map.removeLayer(entry.accuracyCircle);
    map.removeLayer(entry.trailLine);
    state.layers.delete(deviceId);
  }

  function fitAllDevices() {
    const points = [];
    for (const d of state.devices.values()) {
      if (d.latest) {
        points.push([d.latest.lat, d.latest.lng]);
      }
    }
    if (points.length === 0) {
      toast('No devices have reported a GPS location yet');
      return;
    }
    if (points.length === 1) {
      map.setView(points[0], 16, { animate: true });
    } else {
      map.fitBounds(L.latLngBounds(points), { padding: [60, 60], maxZoom: 16 });
    }
  }

  function setFollow(deviceId) {
    state.followingId = deviceId;
    if (!deviceId) {
      els.followBanner.classList.add('hidden');
    } else {
      const device = state.devices.get(deviceId);
      if (device) {
        els.followDeviceName.textContent = device.name;
        els.followBanner.classList.remove('hidden');
        if (device.latest) {
          map.setView([device.latest.lat, device.latest.lng], Math.max(map.getZoom(), 16), {
            animate: true,
          });
        }
      }
    }
    renderDeviceList();
  }

  // Render sidebar list
  function renderDeviceList() {
    const devices = Array.from(state.devices.values()).sort(
      (a, b) => Number(b.online) - Number(a.online) || b.createdAt - a.createdAt
    );

    const onlineCount = devices.filter((d) => d.online).length;
    els.onlineCount.textContent = String(onlineCount);
    els.totalCount.textContent = String(devices.length);
    els.mobileBadgeCount.textContent = String(devices.length);

    if (devices.length === 0) {
      els.deviceList.innerHTML = '';
      els.deviceList.appendChild(els.emptyState);
      els.emptyState.classList.remove('hidden');
      return;
    }

    els.emptyState.classList.add('hidden');
    const frag = document.createDocumentFragment();

    for (const d of devices) {
      const card = document.createElement('article');
      card.className = `device-card${state.followingId === d.id ? ' following' : ''}`;
      const p = d.latest;
      const isLowBattery =
        p && p.battery !== null && p.battery !== undefined && p.battery <= 15 && !p.charging;
      const batteryText =
        p && p.battery !== null && p.battery !== undefined
          ? isLowBattery
            ? `<span class="battery-low">🪫 ${Math.round(p.battery)}% Low</span>`
            : `🔋 ${Math.round(p.battery)}%${p.charging ? '⚡' : ''}`
          : '';

      const coordsHtml = p
        ? `<div class="coords-row">
             <span>${p.lat.toFixed(5)}, ${p.lng.toFixed(5)}</span>
             <span>
               <a href="https://maps.google.com/?q=${p.lat},${p.lng}" target="_blank" rel="noopener noreferrer">Map ↗</a>
               ·
               <a href="https://www.google.com/maps/dir/?api=1&destination=${p.lat},${p.lng}" target="_blank" rel="noopener noreferrer">Directions ↗</a>
             </span>
           </div>`
        : `<div class="coords-row"><span>Waiting for phone to share GPS…</span></div>`;

      const isRinging = Boolean(d.lostMode?.ringing);
      const isLost = Boolean(d.lostMode?.active);
      let expiryText = '';
      if (d.expiresAt) {
        const remMin = Math.max(0, Math.round((d.expiresAt - Date.now()) / 60000));
        expiryText =
          remMin < 60
            ? ` · Expires in ${remMin}m`
            : ` · Expires in ${Math.round(remMin / 60)}h`;
      }

      card.innerHTML = `
        <div class="device-top">
          <div class="device-title-wrap">
            <span class="color-dot" style="background:${escapeHtml(d.color)};color:${escapeHtml(d.color)}"></span>
            <span class="device-name">${escapeHtml(d.name)}</span>
            ${isLost ? '<span class="lost-banner-tag">LOST</span>' : ''}
          </div>
          <span class="status-badge ${d.online ? 'online' : 'offline'}">${d.online ? 'Live' : 'Offline'}</span>
        </div>
        <div class="device-meta-row">
          <span>${d.online ? 'Updated' : 'Last seen'}: ${formatRelativeTime(d.lastSeen)}${expiryText}</span>
          <span>${batteryText}</span>
        </div>
        <div class="telemetry-grid">
          <div class="stat-box">
            <span class="stat-label">Speed</span>
            <span class="stat-val">${formatSpeed(p?.speed)}</span>
          </div>
          <div class="stat-box">
            <span class="stat-label">Accuracy</span>
            <span class="stat-val">${formatAccuracy(p?.accuracy)}</span>
          </div>
          <div class="stat-box">
            <span class="stat-label">Distance</span>
            <span class="stat-val">${formatDistance(d.totalDistanceMeters)}</span>
          </div>
          <div class="stat-box">
            <span class="stat-label">Points</span>
            <span class="stat-val">${d.trail?.length || 0}</span>
          </div>
        </div>
        ${coordsHtml}
        <div class="card-actions">
          ${d.screenSharing ? `<button class="chip-btn screen-live" data-action="watch-screen" data-id="${d.id}">Watch Screen</button>` : ''}
          <button class="chip-btn${isRinging ? ' ringing' : ''}" data-action="ring" data-id="${d.id}" title="Play loud alarm on device">
            ${isRinging ? 'Stop Ring' : 'Ring Phone'}
          </button>
          <button class="chip-btn${isLost ? ' lost-active' : ''}" data-action="lost-mode" data-id="${d.id}" title="Show recovery message on device">
            ${isLost ? 'Lost Mode On' : 'Lost Mode'}
          </button>
          <button class="chip-btn" data-action="copy" data-id="${d.id}">Copy Link</button>
          <button class="chip-btn" data-action="qr" data-id="${d.id}">QR Code</button>
          <button class="chip-btn${state.followingId === d.id ? ' active' : ''}" data-action="follow" data-id="${d.id}">
            ${state.followingId === d.id ? 'Following' : 'Locate'}
          </button>
          <button class="chip-btn" data-action="export-gpx" data-id="${d.id}" title="Export trail as GPX">GPX</button>
          <button class="chip-btn" data-action="clear-trail" data-id="${d.id}" title="Clear movement trail">Clear Trail</button>
          <button class="chip-btn danger" data-action="delete" data-id="${d.id}" title="Revoke & delete link">Delete</button>
        </div>
      `;

      frag.appendChild(card);
    }

    els.deviceList.innerHTML = '';
    els.deviceList.appendChild(frag);
  }

  // Modal helpers
  function openModal(id) {
    document.getElementById(id).classList.remove('hidden');
  }

  function closeModal(id) {
    document.getElementById(id).classList.add('hidden');
  }

  async function openShareModal(device) {
    const url = shareUrlFor(device);
    els.shareDeviceName.textContent = device.name;
    els.shareUrlInput.value = url;
    els.openLinkPreviewBtn.href = url;
    els.whatsappShareBtn.href = `https://wa.me/?text=${encodeURIComponent(
      `Open this link on your phone to share live location (${device.name}): ${url}`
    )}`;
    els.qrContainer.innerHTML = '<span class="muted">Generating QR…</span>';
    openModal('shareModal');

    try {
      const res = await apiFetch(`/api/devices/${device.id}/qr`);
      if (res.ok) {
        const svg = await res.text();
        els.qrContainer.innerHTML = svg;
      } else {
        els.qrContainer.textContent = 'Could not load QR code';
      }
    } catch {
      els.qrContainer.textContent = 'Could not load QR code';
    }
  }

  function closeScreenPeer() {
    if (state.screenPeerConnection) {
      try {
        state.screenPeerConnection.close();
      } catch {
        // Ignore close error
      }
      state.screenPeerConnection = null;
    }
    state.screenSharerSocketId = null;
    els.screenVideo.srcObject = null;
  }

  function closeScreenViewer() {
    const deviceId = state.watchingDeviceId;
    state.watchingDeviceId = null;
    closeScreenPeer();
    closeModal('screenModal');
    if (deviceId && state.socket && state.socket.connected) {
      state.socket.emit('screen:unwatch', { deviceId });
    }
  }

  function openScreenViewer(device) {
    if (!state.socket || !state.socket.connected) {
      toast('Live WebSocket connection required to watch screen.');
      return;
    }
    closeScreenPeer();
    state.watchingDeviceId = device.id;
    els.screenModalTitle.textContent = `${device.name} — Screen`;
    els.screenLivePill.classList.remove('hidden');
    els.screenViewerStatus.textContent = 'Connecting to screen stream…';
    els.screenViewerStatus.classList.remove('hidden');
    openModal('screenModal');

    state.socket.emit('screen:watch', { deviceId: device.id }, (ack) => {
      if (!ack?.ok && state.watchingDeviceId === device.id) {
        els.screenLivePill.classList.add('hidden');
        els.screenViewerStatus.textContent =
          ack?.error || 'Device is not currently sharing its screen.';
      }
    });
  }

  function showPinModal(errMsg = '') {
    if (errMsg) {
      els.pinError.textContent = errMsg;
      els.pinError.classList.remove('hidden');
    } else {
      els.pinError.classList.add('hidden');
    }
    openModal('pinModal');
    setTimeout(() => els.pinInput.focus(), 50);
  }

  // Socket connection + HTTP sync fallback (works on both Vercel Fluid Compute and Node servers)
  let pollTimer = null;

  async function syncDevicesOverHttp() {
    try {
      const res = await apiFetch('/api/devices');
      if (!res.ok) return;
      const { devices } = await res.json();
      if (!Array.isArray(devices)) return;

      const incomingIds = new Set(devices.map((d) => d.id));
      for (const id of Array.from(state.devices.keys())) {
        if (!incomingIds.has(id)) {
          state.devices.delete(id);
          removeDeviceMapLayer(id);
          if (state.followingId === id) setFollow(null);
        }
      }
      for (const d of devices) {
        state.devices.set(d.id, d);
        syncDeviceMapLayer(d);
      }
      renderDeviceList();
      if (!state.socket || !state.socket.connected) {
        els.connPill.className = 'conn-pill connected';
        els.connText.textContent = 'Live synced';
      }
      if (!state.hasAutoFitted && devices.some((d) => d.latest)) {
        state.hasAutoFitted = true;
        fitAllDevices();
      }
    } catch {
      // Handled by apiFetch / retry on next tick
    }
  }

  function startHttpFallbackPoll() {
    if (pollTimer) return;
    pollTimer = setInterval(() => {
      if (document.visibilityState === 'visible') {
        syncDevicesOverHttp();
      }
    }, 3500);
  }

  function connectSocket() {
    if (state.socket) {
      state.socket.disconnect();
    }

    syncDevicesOverHttp();
    startHttpFallbackPoll();

    const socket = io({
      transports: ['websocket'],
      reconnectionAttempts: Infinity,
      reconnectionDelay: 1000,
    });
    state.socket = socket;

    const join = () => {
      socket.emit('join:dashboard', { pin: state.pin }, (ack) => {
        if (!ack?.ok) {
          els.connPill.className = 'conn-pill disconnected';
          els.connText.textContent = 'Locked';
          showPinModal(ack?.error || 'PIN required');
          return;
        }
        els.connPill.className = 'conn-pill connected';
        els.connText.textContent = 'Live connected';
      });
    };

    socket.on('connect', join);

    socket.on('disconnect', () => {
      els.connPill.className = 'conn-pill disconnected';
      els.connText.textContent = 'Reconnecting…';
    });

    socket.on('devices:sync', ({ devices }) => {
      for (const id of Array.from(state.layers.keys())) {
        removeDeviceMapLayer(id);
      }
      state.devices.clear();
      for (const d of devices || []) {
        state.devices.set(d.id, d);
        syncDeviceMapLayer(d);
      }
      renderDeviceList();
      if (!state.hasAutoFitted && Array.from(state.devices.values()).some((d) => d.latest)) {
        state.hasAutoFitted = true;
        fitAllDevices();
      }
    });

    socket.on('device:created', (device) => {
      state.devices.set(device.id, device);
      syncDeviceMapLayer(device);
      renderDeviceList();
    });

    socket.on('device:updated', (device) => {
      state.devices.set(device.id, device);
      syncDeviceMapLayer(device);
      renderDeviceList();
    });

    socket.on('device:status', ({ id, online, lastSeen }) => {
      const device = state.devices.get(id);
      if (!device) return;
      device.online = online;
      device.lastSeen = lastSeen;
      syncDeviceMapLayer(device);
      renderDeviceList();
    });

    socket.on('device:location', (update) => {
      const device = state.devices.get(update.id);
      if (!device) return;
      device.latest = update.latest;
      device.online = update.online;
      device.lastSeen = update.lastSeen;
      device.totalDistanceMeters = update.totalDistanceMeters;
      if (update.trailAppended) {
        device.trail = device.trail || [];
        device.trail.push({
          lat: update.latest.lat,
          lng: update.latest.lng,
          accuracy: update.latest.accuracy,
          speed: update.latest.speed,
          heading: update.latest.heading,
          timestamp: update.latest.timestamp,
        });
      }
      syncDeviceMapLayer(device);
      renderDeviceList();

      const pt = update.latest;
      if (pt && pt.battery !== null && pt.battery !== undefined && pt.battery <= 15 && !pt.charging) {
        if (!state.lowBatteryAlerted.has(device.id)) {
          state.lowBatteryAlerted.add(device.id);
          toast(`Low battery (${Math.round(pt.battery)}%) on ${device.name} — save last location!`);
        }
      } else if (pt && pt.battery > 20) {
        state.lowBatteryAlerted.delete(device.id);
      }

      if (device.lostMode?.active && pt && pt.speed !== null && pt.speed >= 0.5) {
        const lastAlert = state.lastMoveAlertTs.get(device.id) || 0;
        if (Date.now() - lastAlert > 20000) {
          state.lastMoveAlertTs.set(device.id, Date.now());
          toast(`Movement alert: ${device.name} is moving (${formatSpeed(pt.speed)})`);
        }
      }
    });

    socket.on('device:trail_cleared', ({ id, trail, totalDistanceMeters }) => {
      const device = state.devices.get(id);
      if (!device) return;
      device.trail = trail;
      device.totalDistanceMeters = totalDistanceMeters;
      syncDeviceMapLayer(device);
      renderDeviceList();
    });

    socket.on('device:deleted', ({ id }) => {
      state.devices.delete(id);
      removeDeviceMapLayer(id);
      if (state.followingId === id) {
        setFollow(null);
      }
      if (state.watchingDeviceId === id) {
        closeScreenViewer();
      }
      renderDeviceList();
    });

    socket.on('device:screen-status', ({ id, screenSharing }) => {
      const device = state.devices.get(id);
      if (!device) return;
      device.screenSharing = Boolean(screenSharing);
      renderDeviceList();
      if (state.watchingDeviceId === id && !device.screenSharing) {
        closeScreenPeer();
        els.screenLivePill.classList.add('hidden');
        els.screenViewerStatus.textContent = 'Screen sharing ended by the device.';
        els.screenViewerStatus.classList.remove('hidden');
      }
    });

    socket.on('device:lost-status', ({ id, lostMode }) => {
      const device = state.devices.get(id);
      if (!device) return;
      device.lostMode = lostMode;
      renderDeviceList();
    });

    socket.on('screen:offer', async ({ from, deviceId, sdp }) => {
      if (state.watchingDeviceId !== deviceId || !from || !sdp) return;
      closeScreenPeer();
      state.screenSharerSocketId = from;
      const pc = new RTCPeerConnection(RTC_CONFIG);
      state.screenPeerConnection = pc;

      pc.ontrack = (event) => {
        const [remoteStream] = event.streams || [];
        if (remoteStream) {
          els.screenVideo.srcObject = remoteStream;
          els.screenViewerStatus.classList.add('hidden');
        }
      };

      pc.onicecandidate = (event) => {
        if (event.candidate && state.socket && state.socket.connected) {
          state.socket.emit('screen:ice', {
            to: from,
            candidate: event.candidate,
          });
        }
      };

      pc.onconnectionstatechange = () => {
        if (pc.connectionState === 'failed' || pc.connectionState === 'disconnected') {
          els.screenViewerStatus.textContent = 'Screen stream disconnected.';
          els.screenViewerStatus.classList.remove('hidden');
        }
      };

      try {
        await pc.setRemoteDescription(new RTCSessionDescription(sdp));
        const answer = await pc.createAnswer();
        await pc.setLocalDescription(answer);
        state.socket.emit('screen:answer', {
          to: from,
          sdp: pc.localDescription,
        });
      } catch {
        els.screenViewerStatus.textContent = 'Unable to establish screen stream.';
        els.screenViewerStatus.classList.remove('hidden');
      }
    });

    socket.on('screen:ice', async ({ from, candidate }) => {
      if (
        !state.screenPeerConnection ||
        !candidate ||
        (state.screenSharerSocketId && from !== state.screenSharerSocketId)
      ) {
        return;
      }
      try {
        await state.screenPeerConnection.addIceCandidate(new RTCIceCandidate(candidate));
      } catch {
        // Ignore ICE candidate error
      }
    });
  }

  // Event bindings
  els.openSidebarBtn.addEventListener('click', () => els.sidebar.classList.add('open'));
  els.closeSidebarBtn.addEventListener('click', () => els.sidebar.classList.remove('open'));

  els.openCreateBtn.addEventListener('click', () => {
    els.deviceNameInput.value = '';
    els.deviceSlugInput.value = '';
    els.deviceTtlSelect.value = '';
    openModal('createModal');
    setTimeout(() => els.deviceNameInput.focus(), 50);
  });

  async function stopDemoMode() {
    if (state.demoTimer) {
      clearInterval(state.demoTimer);
      state.demoTimer = null;
    }
    const demoId = state.demoDeviceId;
    state.demoDeviceId = null;
    els.demoModeBtn.textContent = 'Try Live Demo';
    if (demoId) {
      await apiFetch(`/api/devices/${demoId}`, { method: 'DELETE' }).catch(() => {});
    }
  }

  els.demoModeBtn.addEventListener('click', async () => {
    if (state.demoTimer) {
      await stopDemoMode();
      toast('Live demo stopped');
      return;
    }
    try {
      const res = await apiFetch('/api/devices', {
        method: 'POST',
        body: JSON.stringify({
          name: 'Demo Runner',
          color: '#22c55e',
          ttlMinutes: 60,
        }),
      });
      if (!res.ok) {
        toast('Could not start live demo');
        return;
      }
      const { device } = await res.json();
      state.devices.set(device.id, device);
      state.demoDeviceId = device.id;
      els.demoModeBtn.textContent = 'Stop Live Demo';
      setFollow(device.id);
      renderDeviceList();
      toast('Live demo running — watching simulated route');

      let step = 0;
      const sendDemoTick = async () => {
        if (!state.demoDeviceId) return;
        const angle = step * 0.16;
        const lat = 37.7749 + Math.sin(angle) * 0.0045;
        const lng = -122.4194 + Math.cos(angle) * 0.0055;
        step += 1;
        await fetch(`/api/track/${encodeURIComponent(device.token)}/location`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            lat,
            lng,
            accuracy: 7,
            speed: 6.4,
            battery: Math.max(12, 92 - step),
            charging: false,
            timestamp: Date.now(),
          }),
        }).catch(() => {});
      };
      await sendDemoTick();
      state.demoTimer = setInterval(sendDemoTick, 1200);
    } catch {
      toast('Could not start live demo');
    }
  });

  document.querySelectorAll('[data-close-modal]').forEach((btn) => {
    btn.addEventListener('click', () => closeModal(btn.dataset.closeModal));
  });

  [els.createModal, els.shareModal, els.lostModal].forEach((backdrop) => {
    backdrop.addEventListener('click', (e) => {
      if (e.target === backdrop) backdrop.classList.add('hidden');
    });
  });

  els.lostForm.addEventListener('submit', (e) => {
    e.preventDefault();
    const deviceId = state.lostModalDeviceId;
    if (!deviceId || !state.socket || !state.socket.connected) {
      toast('Live WebSocket connection required for Lost Mode.');
      return;
    }
    const message = els.lostMessageInput.value.trim();
    const contact = els.lostContactInput.value.trim();
    state.socket.emit(
      'device:lost-mode',
      { deviceId, active: true, message, contact },
      (ack) => {
        if (!ack?.ok) {
          toast(ack?.error || 'Could not activate Lost Mode');
          return;
        }
        closeModal('lostModal');
        toast('Lost Mode activated on device');
      }
    );
  });

  els.disableLostModeBtn.addEventListener('click', () => {
    const deviceId = state.lostModalDeviceId;
    if (!deviceId || !state.socket || !state.socket.connected) return;
    state.socket.emit('device:lost-mode', { deviceId, active: false }, (ack) => {
      if (ack?.ok) {
        closeModal('lostModal');
        toast('Lost Mode turned off');
      }
    });
  });

  els.closeScreenModalBtn.addEventListener('click', closeScreenViewer);
  els.screenModal.addEventListener('click', (e) => {
    if (e.target === els.screenModal) closeScreenViewer();
  });
  els.screenFullscreenBtn.addEventListener('click', () => {
    if (document.fullscreenElement) {
      document.exitFullscreen().catch(() => {});
    } else if (els.screenVideoStage.requestFullscreen) {
      els.screenVideoStage.requestFullscreen().catch(() => {});
    }
  });

  els.createForm.addEventListener('submit', async (e) => {
    e.preventDefault();
    const name = els.deviceNameInput.value.trim();
    const slug = els.deviceSlugInput.value.trim();
    const ttlMinutes = els.deviceTtlSelect.value ? Number(els.deviceTtlSelect.value) : null;
    if (!name) return;

    try {
      const res = await apiFetch('/api/devices', {
        method: 'POST',
        body: JSON.stringify({
          name,
          color: state.selectedColor,
          ...(slug ? { slug } : {}),
          ...(ttlMinutes ? { ttlMinutes } : {}),
        }),
      });
      if (!res.ok) {
        const errData = await res.json().catch(() => ({}));
        toast(errData.error || 'Could not create tracking link');
        return;
      }
      const { device } = await res.json();
      state.devices.set(device.id, device);
      renderDeviceList();
      closeModal('createModal');
      openShareModal(device);
      toast(`Created link for ${device.name}`);
    } catch (err) {
      toast(err.message || 'Error creating link');
    }
  });

  els.copyShareUrlBtn.addEventListener('click', () => {
    copyText(els.shareUrlInput.value);
  });

  els.deviceList.addEventListener('click', async (e) => {
    const btn = e.target.closest('button[data-action]');
    if (!btn) return;
    const { action, id } = btn.dataset;
    const device = state.devices.get(id);
    if (!device) return;

    if (action === 'watch-screen') {
      openScreenViewer(device);
    } else if (action === 'ring') {
      if (!state.socket || !state.socket.connected) {
        toast('Live WebSocket connection required to ring phone.');
        return;
      }
      const nextRing = !Boolean(device.lostMode?.ringing);
      state.socket.emit('device:ring', { deviceId: id, active: nextRing }, (ack) => {
        if (!ack?.ok) {
          toast(ack?.error || 'Could not ring device');
          return;
        }
        toast(nextRing ? `Ringing ${device.name}…` : `Stopped alarm on ${device.name}`);
      });
    } else if (action === 'lost-mode') {
      state.lostModalDeviceId = id;
      els.lostTargetName.textContent = device.name;
      els.lostMessageInput.value =
        device.lostMode?.message || 'This phone is lost. Please call me to return it.';
      els.lostContactInput.value = device.lostMode?.contact || '';
      els.disableLostModeBtn.classList.toggle('hidden', !device.lostMode?.active);
      openModal('lostModal');
      setTimeout(() => els.lostMessageInput.focus(), 50);
    } else if (action === 'copy') {
      copyText(shareUrlFor(device));
    } else if (action === 'qr') {
      openShareModal(device);
    } else if (action === 'follow') {
      if (state.followingId === id) {
        setFollow(null);
      } else {
        setFollow(id);
        if (!device.latest) {
          toast(`Waiting for ${device.name} to report GPS location…`);
        } else {
          els.sidebar.classList.remove('open');
        }
      }
    } else if (action === 'export-gpx') {
      const pinParam = state.pin ? `&pin=${encodeURIComponent(state.pin)}` : '';
      window.location.href = `/api/devices/${id}/export?format=gpx${pinParam}`;
    } else if (action === 'clear-trail') {
      if (!confirm(`Clear saved movement trail for "${device.name}"?`)) return;
      await apiFetch(`/api/devices/${id}/clear-trail`, { method: 'POST' });
      toast('Trail cleared');
    } else if (action === 'delete') {
      if (!confirm(`Revoke and delete tracking link for "${device.name}"?`)) return;
      await apiFetch(`/api/devices/${id}`, { method: 'DELETE' });
      toast(`Deleted ${device.name}`);
    }
  });

  els.stopFollowBtn.addEventListener('click', () => setFollow(null));
  els.fitAllBtn.addEventListener('click', fitAllDevices);

  els.toggleTrailsBtn.addEventListener('click', () => {
    state.showTrails = !state.showTrails;
    els.toggleTrailsBtn.textContent = `Trails: ${state.showTrails ? 'On' : 'Off'}`;
    for (const d of state.devices.values()) {
      syncDeviceMapLayer(d);
    }
  });

  document.querySelectorAll('.seg-btn').forEach((btn) => {
    btn.addEventListener('click', () => {
      const key = btn.dataset.layer;
      if (key === state.activeTileKey) return;
      map.removeLayer(tileLayers[state.activeTileKey]);
      tileLayers[key].addTo(map);
      state.activeTileKey = key;
      document.querySelectorAll('.seg-btn').forEach((b) => b.classList.toggle('active', b === btn));
    });
  });

  els.pinForm.addEventListener('submit', async (e) => {
    e.preventDefault();
    const candidate = els.pinInput.value.trim();
    const res = await fetch('/api/auth/verify', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ pin: candidate }),
    });
    if (!res.ok) {
      els.pinError.textContent = 'Incorrect PIN. Please try again.';
      els.pinError.classList.remove('hidden');
      return;
    }
    state.pin = candidate;
    sessionStorage.setItem('dashboard_pin', candidate);
    closeModal('pinModal');
    connectSocket();
  });

  // Refresh relative timestamps every 10s
  setInterval(() => {
    if (state.devices.size > 0) renderDeviceList();
  }, 10000);

  // Boot
  async function init() {
    try {
      const res = await fetch('/api/auth/status');
      const data = await res.json();
      state.pinRequired = Boolean(data.pinRequired);
      if (state.pinRequired && !state.pin) {
        showPinModal();
        return;
      }
      connectSocket();
    } catch {
      connectSocket();
    }
  }

  init();
})();
