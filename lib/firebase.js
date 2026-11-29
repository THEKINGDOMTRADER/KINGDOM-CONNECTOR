import { initializeApp, cert, getApps } from 'firebase-admin/app';
import { getFirestore } from 'firebase-admin/firestore';

// The service account JSON lives ONLY in the Vercel environment variable
// FIREBASE_SERVICE_ACCOUNT. It is never stored in this code.
function credentials() {
  const raw = (process.env.FIREBASE_SERVICE_ACCOUNT || '').trim();
  if (!raw) throw new Error('FIREBASE_SERVICE_ACCOUNT is not set');
  const text = raw.startsWith('{') ? raw : Buffer.from(raw, 'base64').toString('utf8');
  return JSON.parse(text);
}

export function db() {
  if (!getApps().length) initializeApp({ credential: cert(credentials()) });
  return getFirestore();
}
