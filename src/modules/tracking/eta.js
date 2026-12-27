const env = require('../../config/env');
const { haversineKm } = require('../dispatch/geo');

function travelSeconds(distanceKm, speedKmh = env.AVG_SPEED_KMH) {
  const safeSpeed = Math.max(5, speedKmh);
  return Math.round((distanceKm / safeSpeed) * 3600);
}

function computeEta(order, riderLocation = null) {
  if (!order) return { eta_seconds: null, eta_minutes: null, distance_km: null };

  if (order.status === 'DELIVERED' || order.status === 'CANCELLED') {
    return { eta_seconds: 0, eta_minutes: 0, distance_km: 0 };
  }

  const tripKm = haversineKm(
    order.pickup_lat,
    order.pickup_lng,
    order.delivery_lat,
    order.delivery_lng
  );
  const tripSec = travelSeconds(tripKm);

  let etaSec;
  let distanceKm;

  if (order.status === 'PLACED') {
    etaSec = 12 * 60 + tripSec; // payment + prep buffer + delivery travel
    distanceKm = tripKm;
  } else if (order.status === 'ACCEPTED') {
    const elapsedSec = order.accepted_at
      ? Math.max(0, Math.floor((Date.now() - new Date(order.accepted_at).getTime()) / 1000))
      : 0;
    const prepLeftSec = Math.max(120, 10 * 60 - elapsedSec);
    etaSec = prepLeftSec + tripSec;
    distanceKm = tripKm;
  } else if (order.status === 'READY') {
    if (riderLocation && riderLocation.lat !== null && riderLocation.lng !== null) {
      const toPickupKm = haversineKm(
        riderLocation.lat,
        riderLocation.lng,
        order.pickup_lat,
        order.pickup_lng
      );
      etaSec = travelSeconds(toPickupKm) + 120 + tripSec;
      distanceKm = toPickupKm + tripKm;
    } else {
      etaSec = 180 + tripSec; // waiting for rider assignment
      distanceKm = tripKm;
    }
  } else if (order.status === 'PICKED_UP') {
    if (riderLocation && riderLocation.lat !== null && riderLocation.lng !== null) {
      const toDropKm = haversineKm(
        riderLocation.lat,
        riderLocation.lng,
        order.delivery_lat,
        order.delivery_lng
      );
      etaSec = Math.max(30, travelSeconds(toDropKm));
      distanceKm = toDropKm;
    } else {
      etaSec = Math.max(60, tripSec);
      distanceKm = tripKm;
    }
  } else {
    etaSec = tripSec;
    distanceKm = tripKm;
  }

  return {
    eta_seconds: etaSec,
    eta_minutes: Math.max(0, Math.ceil(etaSec / 60)),
    distance_km: Number(distanceKm.toFixed(3)),
  };
}

module.exports = { computeEta, travelSeconds };
