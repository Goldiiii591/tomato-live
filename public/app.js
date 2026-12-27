const $ = (id) => document.getElementById(id);

const state = {
  near: null,
  drop: null,
  customer: null,
  restaurant: null,
  rider: null,
  order: null,
  offerId: null,
  eventSource: null,
  moveTimer: null,
  moveStep: 0,
  busy: false,
};

const STEPS = ['PLACED', 'ACCEPTED', 'READY', 'ASSIGNED', 'PICKED_UP', 'DELIVERED'];

function log(msg, kind = 'ok') {
  const el = document.createElement('div');
  el.className = `log-entry ${kind}`;
  const t = new Date().toLocaleTimeString([], { hour12: false });
  el.textContent = `[${t}] ${msg}`;
  $('log').prepend(el);
}

async function api(path, opts = {}) {
  const res = await fetch(path, {
    ...opts,
    headers: {
      'Content-Type': 'application/json',
      ...(opts.headers || {}),
    },
  });
  const body = await res.json().catch(() => ({}));
  if (!res.ok) {
    const message = body?.error?.message || `HTTP ${res.status}`;
    throw new Error(message);
  }
  return body;
}

function setBusy(busy) {
  state.busy = busy;
  updateButtons();
}

function currentStep() {
  if (!state.order) return null;
  if (state.order.status === 'READY' && state.order.rider_id) return 'ASSIGNED';
  return state.order.status;
}

function updateStepper(step) {
  const idx = step ? STEPS.indexOf(step) : -1;
  document.querySelectorAll('#stepper li').forEach((li) => {
    const sIdx = STEPS.indexOf(li.dataset.step);
    li.classList.remove('done', 'active');
    if (idx === -1) return;
    if (sIdx < idx || (step === 'DELIVERED' && sIdx === idx)) li.classList.add('done');
    else if (sIdx === idx) li.classList.add('active');
  });
}

function updateRoute(progressPct, coordsText) {
  const pct = Math.max(0, Math.min(100, progressPct));
  $('route-fill').style.width = `${pct}%`;
  $('rider-dot').style.left = `${pct}%`;
  if (coordsText) $('rider-coords').textContent = coordsText;
}

function updateButtons() {
  const b = state.busy;
  const o = state.order;
  const s = o?.status;
  const paid = o?.payment_status === 'SUCCEEDED';
  const assigned = Boolean(o?.rider_id);

  const canCreate = !b && !o;
  const canPay = !b && o && s === 'PLACED' && !paid;
  const canAccept = !b && o && (s === 'PLACED' || s === 'ACCEPTED') && paid;
  const canReady = !b && o && s === 'ACCEPTED';
  const canRiderAccept = !b && o && s === 'READY' && !assigned && Boolean(state.offerId);
  const canPickup = !b && o && s === 'READY' && assigned;
  const canDeliver = !b && o && s === 'PICKED_UP';
  const canTrack = !b && Boolean(o);

  const map = {
    'btn-create': canCreate,
    'btn-pay': canPay,
    'btn-accept': canAccept,
    'btn-ready': canReady,
    'btn-rider-accept': canRiderAccept,
    'btn-pickup': canPickup,
    'btn-deliver': canDeliver,
    'btn-track': canTrack,
    'btn-support': canTrack,
  };

  for (const [id, enabled] of Object.entries(map)) {
    const el = $(id);
    el.disabled = !enabled;
    el.classList.toggle('primary', enabled && id !== 'btn-track' && id !== 'btn-support');
  }
}

function applySnapshot(snap) {
  if (!state.order) return;
  if (snap.status) state.order.status = snap.status;
  if (snap.payment_status) state.order.payment_status = snap.payment_status;
  if (snap.rider_id !== undefined) state.order.rider_id = snap.rider_id;

  const badge = $('status-badge');
  badge.textContent = snap.status === 'READY' && snap.rider_id ? 'ASSIGNED' : snap.status;
  badge.classList.toggle('delivered', snap.status === 'DELIVERED');
  $('payment-status').textContent = state.order.payment_status || 'PENDING';

  const step = currentStep();
  updateStepper(step);

  if (snap.status === 'DELIVERED') {
    $('eta-text').textContent = 'Delivered! 🎉';
    updateRoute(100, snap.rider_location ? `${snap.rider_location.lat.toFixed(4)}, ${snap.rider_location.lng.toFixed(4)}` : 'Arrived');
    stopMoving();
  } else if (snap.eta_seconds !== undefined && snap.eta_seconds !== null) {
    const dist = snap.distance_km != null ? ` • ${snap.distance_km.toFixed(2)} km` : '';
    $('eta-text').textContent = `ETA ~${snap.eta_minutes} min (${snap.eta_seconds}s)${dist}`;
  }

  if (snap.rider_location && state.near && state.drop && snap.status === 'PICKED_UP') {
    const totalLat = state.drop.lat - state.near.lat;
    const progress = totalLat ? ((snap.rider_location.lat - state.near.lat) / totalLat) * 100 : 50;
    updateRoute(progress, `${snap.rider_location.lat.toFixed(4)}, ${snap.rider_location.lng.toFixed(4)}`);
  } else if (snap.rider_location && snap.status !== 'DELIVERED') {
    updateRoute(10, `${snap.rider_location.lat.toFixed(4)}, ${snap.rider_location.lng.toFixed(4)}`);
  } else if (snap.status === 'PLACED' || snap.status === 'ACCEPTED' || snap.status === 'READY') {
    updateRoute(0, snap.rider_id ? 'Rider assigned' : 'No rider yet');
  }

  updateButtons();
}

function stopTracking() {
  if (state.eventSource) {
    state.eventSource.close();
    state.eventSource = null;
  }
  $('sse-pill').textContent = 'SSE Off';
  $('sse-pill').className = 'pill offline';
}

function stopMoving() {
  if (state.moveTimer) {
    clearInterval(state.moveTimer);
    state.moveTimer = null;
  }
}

function startTracking() {
  if (!state.order || !state.customer) return;
  stopTracking();
  const url = `/api/orders/${state.order.id}/track?token=${encodeURIComponent(state.customer.token)}`;
  const es = new EventSource(url);
  state.eventSource = es;

  es.onopen = () => {
    $('sse-pill').textContent = 'SSE Live';
    $('sse-pill').className = 'pill live';
    log('Connected to live tracking stream');
  };

  es.onmessage = (event) => {
    try {
      const snap = JSON.parse(event.data);
      applySnapshot(snap);
      log(`SSE: ${snap.status}${snap.eta_seconds != null ? ` (ETA ${snap.eta_seconds}s)` : ''}`);
    } catch {
      // Ignore non-JSON heartbeat frames
    }
  };

  es.onerror = () => {
    $('sse-pill').textContent = 'SSE Retry';
    $('sse-pill').className = 'pill offline';
  };
}

function startMovingRider() {
  stopMoving();
  state.moveStep = 0;
  state.moveTimer = setInterval(async () => {
    if (!state.order || state.order.status !== 'PICKED_UP') {
      stopMoving();
      return;
    }
    state.moveStep = Math.min(state.moveStep + 1, 5);
    const frac = state.moveStep / 6;
    const lat = state.near.lat + (state.drop.lat - state.near.lat) * frac;
    const lng = state.near.lng + (state.drop.lng - state.near.lng) * frac;
    try {
      await api(`/api/riders/${state.rider.id}/location`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${state.rider.token}` },
        body: JSON.stringify({ lat, lng }),
      });
    } catch {
      stopMoving();
    }
  }, 2500);
}

async function pollForOffer() {
  for (let i = 0; i < 15; i++) {
    const res = await api(`/api/riders/${state.rider.id}/offers`, {
      headers: { Authorization: `Bearer ${state.rider.token}` },
    });
    if (res.offers && res.offers.length > 0) {
      const match = res.offers.find((o) => o.order_id === state.order.id) || res.offers[0];
      state.offerId = match.offer_id;
      log(`Offer received for rider (${match.distance_km ?? '?'} km)`);
      return;
    }
    await new Promise((r) => setTimeout(r, 450));
  }
  throw new Error('No dispatch offer arrived yet. Try again.');
}

async function withAction(fn) {
  setBusy(true);
  try {
    await fn();
  } catch (err) {
    log(`Error: ${err.message}`, 'err');
  } finally {
    setBusy(false);
  }
}

$('btn-create').addEventListener('click', () =>
  withAction(async () => {
    // Use isolated random coords so the demo rider is always nearest to the demo kitchen
    const lat = 11 + Math.random() * 12;
    const lng = 74 + Math.random() * 8;
    state.near = { lat, lng };
    state.drop = { lat: lat + 0.025, lng: lng + 0.012 };

    const actors = await api('/api/eval/actors', {
      method: 'POST',
      body: JSON.stringify({ riders: 1, restaurants: 1, customers: 1, near: state.near, rider_capacity: 2 }),
    });
    state.rider = actors.riders[0];
    state.restaurant = actors.restaurants[0];
    state.customer = actors.customers[0];

    await api(`/api/riders/${state.rider.id}/location`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${state.rider.token}` },
      body: JSON.stringify({ lat: state.near.lat + 0.0005, lng: state.near.lng }),
    });

    const idemKey = `demo-ui-${crypto.randomUUID()}`;
    const order = await api('/api/orders', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${state.customer.token}`,
        'Idempotency-Key': idemKey,
      },
      body: JSON.stringify({
        restaurant_id: state.restaurant.id,
        items: [
          { name: 'Masala Dosa', price: 150, qty: 2 },
          { name: 'Paneer Tikka', price: 180, qty: 1 },
        ],
        delivery_location: state.drop,
      }),
    });

    state.order = order;
    $('order-id').textContent = order.id.slice(0, 8);
    log(`Order created: ${order.id.slice(0, 8)} (₹${order.total})`);
    applySnapshot(order);
    startTracking();
  })
);

$('btn-pay').addEventListener('click', () =>
  withAction(async () => {
    const res = await api('/api/demo/pay', {
      method: 'POST',
      headers: { Authorization: `Bearer ${state.customer.token}` },
      body: JSON.stringify({ order_id: state.order.id }),
    });
    state.order.payment_status = 'SUCCEEDED';
    state.order.status = res.status || 'ACCEPTED';
    log('Demo payment verified via signed webhook');
    applySnapshot(state.order);
  })
);

$('btn-accept').addEventListener('click', () =>
  withAction(async () => {
    const order = await api(`/api/orders/${state.order.id}/status`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${state.restaurant.token}` },
      body: JSON.stringify({ status: 'ACCEPTED' }),
    });
    state.order = order;
    log('Restaurant accepted the order');
    applySnapshot(order);
  })
);

$('btn-ready').addEventListener('click', () =>
  withAction(async () => {
    const order = await api(`/api/orders/${state.order.id}/status`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${state.restaurant.token}` },
      body: JSON.stringify({ status: 'READY' }),
    });
    state.order = order;
    log('Order marked READY — waiting for async dispatch worker…');
    applySnapshot(order);
    await pollForOffer();
  })
);

$('btn-rider-accept').addEventListener('click', () =>
  withAction(async () => {
    const res = await api(`/api/riders/${state.rider.id}/offers/${state.offerId}/accept`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${state.rider.token}` },
    });
    state.order.rider_id = res.rider_id;
    log('Rider accepted the offer');
    applySnapshot(state.order);
  })
);

$('btn-pickup').addEventListener('click', () =>
  withAction(async () => {
    const order = await api(`/api/orders/${state.order.id}/status`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${state.rider.token}` },
      body: JSON.stringify({ status: 'PICKED_UP' }),
    });
    state.order = order;
    log('Order picked up — rider moving live!');
    applySnapshot(order);
    startMovingRider();
  })
);

$('btn-deliver').addEventListener('click', () =>
  withAction(async () => {
    stopMoving();
    const order = await api(`/api/orders/${state.order.id}/status`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${state.rider.token}` },
      body: JSON.stringify({ status: 'DELIVERED' }),
    });
    state.order = order;
    log('Order delivered!');
    applySnapshot(order);
  })
);

$('btn-track').addEventListener('click', () => {
  startTracking();
});

$('btn-support').addEventListener('click', () =>
  withAction(async () => {
    const res = await api('/api/support/ask', {
      method: 'POST',
      headers: { Authorization: `Bearer ${state.customer.token}` },
      body: JSON.stringify({ order_id: state.order.id, question: 'Where is my order?' }),
    });
    $('support-card').classList.remove('hidden');
    $('support-answer').textContent = res.answer;
    $('support-meta').textContent = `Delay: ${res.delay_reason} • Grounded: ${res.grounded} • Tools: ${(res.tool_calls || []).map((t) => t.tool).join(', ')}`;
    log(`Support answered (${res.delay_reason})`);
  })
);

$('btn-reset').addEventListener('click', () => {
  stopTracking();
  stopMoving();
  Object.assign(state, {
    near: null,
    drop: null,
    customer: null,
    restaurant: null,
    rider: null,
    order: null,
    offerId: null,
  });
  $('order-id').textContent = '—';
  $('payment-status').textContent = '—';
  $('status-badge').textContent = 'NEW';
  $('status-badge').classList.remove('delivered');
  $('eta-text').textContent = 'Waiting for order…';
  $('support-card').classList.add('hidden');
  $('log').innerHTML = '';
  updateRoute(0, 'No rider yet');
  updateStepper(null);
  updateButtons();
});

updateButtons();
log('Tap "1. Create Order" to start the live demo');
