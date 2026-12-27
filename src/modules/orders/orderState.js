const TRANSITIONS = {
  PLACED: ['ACCEPTED', 'CANCELLED'],
  ACCEPTED: ['READY', 'CANCELLED'],
  READY: ['PICKED_UP', 'CANCELLED'],
  PICKED_UP: ['DELIVERED'],
  DELIVERED: [],
  CANCELLED: [],
};

const ROLE_TRANSITIONS = {
  customer: new Set(['PLACED->CANCELLED', 'ACCEPTED->CANCELLED']),
  restaurant: new Set([
    'PLACED->ACCEPTED',
    'ACCEPTED->READY',
    'PLACED->CANCELLED',
    'ACCEPTED->CANCELLED',
    'READY->CANCELLED',
  ]),
  rider: new Set(['READY->PICKED_UP', 'PICKED_UP->DELIVERED']),
  admin: new Set([
    'PLACED->ACCEPTED',
    'PLACED->CANCELLED',
    'ACCEPTED->READY',
    'ACCEPTED->CANCELLED',
    'READY->PICKED_UP',
    'READY->CANCELLED',
    'PICKED_UP->DELIVERED',
  ]),
};

function canTransition(fromStatus, toStatus) {
  const allowed = TRANSITIONS[fromStatus];
  return Array.isArray(allowed) && allowed.includes(toStatus);
}

function canRoleTransition(role, fromStatus, toStatus) {
  const allowed = ROLE_TRANSITIONS[role];
  if (!allowed) return false;
  return allowed.has(`${fromStatus}->${toStatus}`);
}

module.exports = { TRANSITIONS, canTransition, canRoleTransition };
