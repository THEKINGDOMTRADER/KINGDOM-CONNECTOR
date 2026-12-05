import { createHash, timingSafeEqual } from 'node:crypto';
import { db } from './firebase.js';

// Roles -> permissions. Add a teammate later by creating a doc in the
// "staff" collection with one of these roles; nothing here needs rebuilding.
export const ROLES = {
  owner: ['*'],
  operator: [
    'orders.read', 'licenses.read', 'wallet.read', 'withdrawals.read',
    'plans.read', 'products.read', 'settings.read',
  ],
  assistant: [
    'orders.read', 'licenses.read', 'wallet.read', 'withdrawals.read',
    'plans.read', 'products.read', 'settings.read',
    'orders.write', 'licenses.write', 'settings.write', 'plans.write', 'offers.write',
    'wallet.write', 'withdrawals.write', 'products.write', 'content.write',
  ],
  support: ['orders.read', 'licenses.read', 'products.read'],
  viewer: ['orders.read', 'products.read'],
};

const digest = (s) => createHash('sha256').update(String(s)).digest();

// Constant-time check of the secret that is part of the connector URL.
export function secretOk(given) {
  const want = process.env.MCP_SECRET || '';
  if (want.length < 24) return false; // refuse to run with a weak secret
  return timingSafeEqual(digest(given || ''), digest(want));
}

// Claude is a staff member like anyone else. First use creates staff/<id>
// with the "operator" role (read-only). Change the role in the Firestore
// console, or set active:false to cut access instantly.
export async function getActor(id) {
  const ref = db().collection('staff').doc(id);
  const snap = await ref.get();
  if (!snap.exists) {
    const fresh = { name: id, role: 'operator', active: true, kind: 'ai', createdAt: Date.now() };
    await ref.set(fresh);
    return { id, ...fresh };
  }
  return { id, ...snap.data() };
}

export const can = (actor, perm) =>
  actor.active !== false &&
  (ROLES[actor.role] || []).some((p) => p === '*' || p === perm);

// Read-only phase: an audit failure is logged but does not block the lookup.
// When write tools arrive, this must fail closed instead.
export async function audit(entry) {
  try {
    await db().collection('auditLog').add({ ...entry, at: Date.now() });
  } catch (e) {
    console.error('audit write failed:', e.message);
  }
}

// Write tools: if the log entry cannot be saved, the action must NOT run.
export async function auditStrict(entry) {
  await db().collection('auditLog').add({ ...entry, at: Date.now() });
}
