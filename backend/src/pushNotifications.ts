import * as webPush from 'web-push';

import { decrypt, encrypt } from './crypto.js';
import {
  deletePushSubscriptionByEndpoint,
  getSetting,
  listPushSubscriptionsForUser,
  setSetting,
  type PushSubscriptionRow
} from './db.js';
import { logger } from './logger.js';

const PUBLIC_KEY_SETTING = 'vapid_public_key';
const PRIVATE_KEY_SETTING = 'vapid_private_key';

// Push services require a contact URL or address for the sending software.
const VAPID_SUBJECT = 'https://github.com/mrgionsi/ring-intercom-control';

// A doorbell ring is useless once the visitor has left.
const DING_TTL_SECONDS = 60;
const SEND_TIMEOUT_MS = 10_000;

/**
 * Hosts of the browser push services. The endpoint comes from the client and
 * the backend sends requests to it, so anything else is refused (SSRF).
 */
const PUSH_HOSTS = ['fcm.googleapis.com', 'web.push.apple.com'];
const PUSH_HOST_SUFFIXES = [
  '.push.services.mozilla.com',
  '.push.apple.com',
  '.notify.windows.com'
];

export type PushSubscriptionInput = {
  endpoint: string;
  p256dh: string;
  auth: string;
};

export function isAllowedPushEndpoint(endpoint: string): boolean {
  let url: URL;
  try {
    url = new URL(endpoint);
  } catch {
    return false;
  }
  if (url.protocol !== 'https:' || url.port || url.username || url.password) {
    return false;
  }
  return (
    PUSH_HOSTS.includes(url.hostname) ||
    PUSH_HOST_SUFFIXES.some((suffix) => url.hostname.endsWith(suffix))
  );
}

function decodedLength(value: unknown): number {
  if (typeof value !== 'string' || !/^[A-Za-z0-9_-]+={0,2}$/.test(value)) return -1;
  return Buffer.from(value, 'base64url').length;
}

/** Validate the JSON form of a browser PushSubscription. */
export function parsePushSubscription(value: any): PushSubscriptionInput | null {
  const endpoint = value?.endpoint;
  const p256dh = value?.keys?.p256dh;
  const auth = value?.keys?.auth;
  if (typeof endpoint !== 'string' || endpoint.length > 2048) return null;
  if (!isAllowedPushEndpoint(endpoint)) return null;
  // Uncompressed P-256 point and 16-byte secret, as defined by RFC 8291.
  if (decodedLength(p256dh) !== 65 || decodedLength(auth) !== 16) return null;
  return { endpoint, p256dh, auth };
}

type VapidKeys = { publicKey: string; privateKey: string };
let vapidKeys: Promise<VapidKeys> | null = null;

async function loadOrCreateVapidKeys(): Promise<VapidKeys> {
  const publicKey = await getSetting(PUBLIC_KEY_SETTING);
  const privateKey = await getSetting(PRIVATE_KEY_SETTING);
  if (publicKey && privateKey) {
    try {
      return { publicKey, privateKey: decrypt(privateKey) };
    } catch {
      logger.warn(
        'Cannot decrypt the push notification key (was MASTER_KEY changed?). ' +
          'Creating a new one; notifications must be turned on again on each device.'
      );
    }
  }
  const created = webPush.generateVAPIDKeys();
  await setSetting(PRIVATE_KEY_SETTING, encrypt(created.privateKey));
  await setSetting(PUBLIC_KEY_SETTING, created.publicKey);
  logger.info('Generated the key pair used to send push notifications');
  return created;
}

function getVapidKeys(): Promise<VapidKeys> {
  if (!vapidKeys) {
    vapidKeys = loadOrCreateVapidKeys();
    // Let the next call retry after a failure.
    vapidKeys.catch(() => {
      vapidKeys = null;
    });
  }
  return vapidKeys;
}

export async function getVapidPublicKey(): Promise<string> {
  return (await getVapidKeys()).publicKey;
}

const TEXTS: Record<string, { ding: string; test: string }> = {
  en: { ding: 'Someone is at the door', test: 'Notifications are working' },
  it: { ding: 'Qualcuno ha suonato al citofono', test: 'Le notifiche funzionano' },
  es: { ding: 'Alguien está llamando a la puerta', test: 'Las notificaciones funcionan' },
  de: { ding: 'Jemand hat geklingelt', test: 'Benachrichtigungen funktionieren' }
};

export const PUSH_LANGUAGES = Object.keys(TEXTS);

type PushMessage = { title: string; kind: 'ding' | 'test'; tag: string };

/** Send a message to every browser of a user. Returns how many accepted it. */
export async function sendPushToUser(
  userId: number,
  message: PushMessage
): Promise<{ sent: number; failed: number }> {
  const subscriptions = await listPushSubscriptionsForUser(userId);
  if (subscriptions.length === 0) return { sent: 0, failed: 0 };
  const keys = await getVapidKeys();
  const results = await Promise.all(
    subscriptions.map((subscription) => sendOne(subscription, message, keys))
  );
  const sent = results.filter(Boolean).length;
  return { sent, failed: results.length - sent };
}

async function sendOne(
  subscription: PushSubscriptionRow,
  message: PushMessage,
  keys: VapidKeys
): Promise<boolean> {
  const texts = TEXTS[subscription.language] ?? TEXTS.en;
  try {
    await webPush.sendNotification(
      {
        endpoint: subscription.endpoint,
        keys: { p256dh: subscription.p256dh, auth: subscription.auth }
      },
      JSON.stringify({
        title: message.title,
        body: texts[message.kind],
        tag: message.tag
      }),
      {
        TTL: DING_TTL_SECONDS,
        urgency: 'high',
        timeout: SEND_TIMEOUT_MS,
        vapidDetails: { subject: VAPID_SUBJECT, ...keys }
      }
    );
    return true;
  } catch (err: any) {
    // The endpoint is a secret URL, so log the row id only.
    if (err?.statusCode === 404 || err?.statusCode === 410) {
      logger.debug(`Push subscription ${subscription.id} expired; removing it`);
      await deletePushSubscriptionByEndpoint(subscription.endpoint).catch(() => {});
    } else {
      logger.warn(
        `Push notification to subscription ${subscription.id} failed: ${err?.statusCode ?? err?.message ?? err}`
      );
    }
    return false;
  }
}
