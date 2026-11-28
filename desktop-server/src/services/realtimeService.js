const localClients = new Set();
const deviceClients = new Map();
let heartbeatTimer = null;

function totalSubscribers() {
  let total = localClients.size;
  for (const set of deviceClients.values()) {
    total += set.size;
  }
  return total;
}

function ensureHeartbeat() {
  if (heartbeatTimer || totalSubscribers() === 0) return;
  heartbeatTimer = setInterval(() => {
    const ping = ': ping\n\n';
    for (const res of localClients) {
      try { res.write(ping); } catch { localClients.delete(res); }
    }
    for (const [id, set] of deviceClients) {
      for (const res of set) {
        try { res.write(ping); } catch { set.delete(res); }
      }
      if (set.size === 0) deviceClients.delete(id);
    }
    if (totalSubscribers() === 0 && heartbeatTimer) {
      clearInterval(heartbeatTimer);
      heartbeatTimer = null;
    }
  }, 25_000);
  if (typeof heartbeatTimer.unref === 'function') {
    heartbeatTimer.unref();
  }
}

function writeEvent(res, event, data) {
  const payload = `event: ${event}\ndata: ${JSON.stringify(data ?? {})}\n\n`;
  res.write(payload);
}

export function attachSseStream(req, res, { scope, deviceId = null }) {
  res.status(200);
  res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
  res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');
  res.setHeader('Connection', 'keep-alive');
  res.setHeader('X-Accel-Buffering', 'no');
  if (typeof res.flushHeaders === 'function') res.flushHeaders();
  writeEvent(res, 'ready', { scope, timestamp: Date.now() });

  if (scope === 'local') {
    localClients.add(res);
  } else if (deviceId) {
    let set = deviceClients.get(deviceId);
    if (!set) {
      set = new Set();
      deviceClients.set(deviceId, set);
    }
    set.add(res);
  }
  ensureHeartbeat();

  req.on('close', () => {
    if (scope === 'local') {
      localClients.delete(res);
    } else if (deviceId) {
      const set = deviceClients.get(deviceId);
      if (set) {
        set.delete(res);
        if (set.size === 0) deviceClients.delete(deviceId);
      }
    }
    if (totalSubscribers() === 0 && heartbeatTimer) {
      clearInterval(heartbeatTimer);
      heartbeatTimer = null;
    }
  });
}

export function emitLocalEvent(event, data = {}) {
  for (const res of localClients) {
    try { writeEvent(res, event, data); } catch { localClients.delete(res); }
  }
}

export function emitDeviceEvent(deviceId, event, data = {}) {
  const set = deviceClients.get(deviceId);
  if (!set) return;
  for (const res of set) {
    try { writeEvent(res, event, data); } catch { set.delete(res); }
  }
  if (set.size === 0) deviceClients.delete(deviceId);
}

export function emitAllDevicesEvent(event, data = {}) {
  for (const [id, set] of deviceClients) {
    for (const res of set) {
      try { writeEvent(res, event, data); } catch { set.delete(res); }
    }
    if (set.size === 0) deviceClients.delete(id);
  }
}
