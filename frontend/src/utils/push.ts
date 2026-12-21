import { apiFetch } from '../api';

export type PushState =
  | 'insecure' // the page is not on HTTPS (or localhost)
  | 'unsupported'
  | 'blocked' // the user denied notifications for this site
  | 'off'
  | 'on';

/** Decode the server's base64url public key to the bytes `subscribe` expects. */
export function decodeKey(base64url: string): Uint8Array<ArrayBuffer> {
  const base64 = base64url.replace(/-/g, '+').replace(/_/g, '/');
  return Uint8Array.from(atob(base64), (char) => char.charCodeAt(0));
}

function unavailableState(): PushState | null {
  if (!window.isSecureContext) return 'insecure';
  if (
    !('serviceWorker' in navigator) ||
    !('PushManager' in window) ||
    !('Notification' in window)
  ) {
    return 'unsupported';
  }
  if (Notification.permission === 'denied') return 'blocked';
  return null;
}

async function currentSubscription(): Promise<PushSubscription | null> {
  const registration = await navigator.serviceWorker.getRegistration('/');
  return (await registration?.pushManager.getSubscription()) ?? null;
}

async function save(subscription: PushSubscription, language: string): Promise<void> {
  await apiFetch('/api/notifications/subscriptions', {
    method: 'POST',
    body: JSON.stringify({ subscription: subscription.toJSON(), language })
  });
}

/** State for this browser and user. Also keeps the notification language current. */
export async function getPushState(language: string): Promise<PushState> {
  const unavailable = unavailableState();
  if (unavailable) return unavailable;
  const subscription = await currentSubscription();
  if (!subscription) return 'off';
  const { subscribed } = await apiFetch<{ subscribed: boolean }>(
    '/api/notifications/subscriptions/status',
    { method: 'POST', body: JSON.stringify({ endpoint: subscription.endpoint }) }
  );
  if (!subscribed) return 'off';
  await save(subscription, language);
  return 'on';
}

/** Thrown when the browser gets no answer from its push service. */
export class PushTimeoutError extends Error {}

// On networks that block the push service, `subscribe` never settles.
const SUBSCRIBE_TIMEOUT_MS = 20_000;

function withTimeout<T>(promise: Promise<T>): Promise<T> {
  let timer: ReturnType<typeof setTimeout>;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new PushTimeoutError()), SUBSCRIBE_TIMEOUT_MS);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

export async function enablePush(language: string): Promise<PushState> {
  const unavailable = unavailableState();
  if (unavailable) return unavailable;
  // Ask first: browsers only show the prompt right after a click.
  const permission = await Notification.requestPermission();
  if (permission === 'denied') return 'blocked';
  if (permission !== 'granted') return 'off';

  const { publicKey } = await apiFetch<{ publicKey: string }>('/api/notifications/public-key');
  await navigator.serviceWorker.register('/sw.js');
  const registration = await navigator.serviceWorker.ready;
  // A leftover subscription may belong to another server key; start afresh.
  await (await registration.pushManager.getSubscription())?.unsubscribe();
  const subscription = await withTimeout(
    registration.pushManager.subscribe({
      userVisibleOnly: true,
      applicationServerKey: decodeKey(publicKey)
    })
  );
  await save(subscription, language);
  return 'on';
}

export async function disablePush(): Promise<PushState> {
  const subscription = await currentSubscription();
  if (subscription) {
    await apiFetch('/api/notifications/subscriptions', {
      method: 'DELETE',
      body: JSON.stringify({ endpoint: subscription.endpoint })
    });
    await subscription.unsubscribe();
  }
  return 'off';
}
