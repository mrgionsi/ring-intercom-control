import { listDingAccounts } from './db.js';
import { describeError, logger } from './logger.js';
import { sendPushToUser } from './pushNotifications.js';
import { onIntercomDing, watchIntercomDings, type IntercomDing } from './ring.js';

const SYNC_INTERVAL_MS = 5 * 60_000;
// The same ring can be reported more than once, for example when two of the
// user's Ring accounts share the intercom.
const DUPLICATE_WINDOW_MS = 5_000;

const lastDingAt = new Map<string, number>();

export async function handleDing(ding: IntercomDing): Promise<void> {
  const key = `${ding.userId}:${ding.intercomId}`;
  const now = Date.now();
  if (now - (lastDingAt.get(key) ?? -Infinity) < DUPLICATE_WINDOW_MS) {
    logger.debug(`Ignoring duplicate ring from intercom ${ding.intercomId}`);
    return;
  }
  lastDingAt.set(key, now);
  const { sent, failed } = await sendPushToUser(ding.userId, {
    kind: 'ding',
    title: ding.intercomName,
    tag: `ding-${ding.intercomId}`
  });
  logger.info(
    `Intercom ${ding.intercomId} rang: ${sent} notification(s) sent to user ${ding.userId}, ${failed} failed`
  );
}

/**
 * Listen on every Ring account whose owner has notifications turned on.
 * Accounts already being watched are left alone, so this can run repeatedly;
 * that is also how a failed connection or a new token is picked up.
 */
export async function syncDingListeners(userId?: number): Promise<void> {
  const accounts = (await listDingAccounts()).filter(
    (account) => userId === undefined || account.user_id === userId
  );
  await Promise.all(
    accounts.map((account) =>
      watchIntercomDings(account.user_id, account.id).catch((err) => {
        logger.warn(
          `Cannot listen for rings on Ring account ${account.id}, will retry: ${err?.message ?? err}`
        );
      })
    )
  );
}

/** Same as syncDingListeners, for callers that must not wait or fail. */
export function syncDingListenersInBackground(userId?: number): void {
  syncDingListeners(userId).catch((err) => {
    logger.error(`Failed to start doorbell listeners: ${describeError(err)}`);
  });
}

export function startDingNotifications(): void {
  onIntercomDing((ding) => {
    handleDing(ding).catch((err) => {
      logger.error(`Failed to send doorbell notification: ${describeError(err)}`);
    });
  });
  syncDingListenersInBackground();
  setInterval(syncDingListenersInBackground, SYNC_INTERVAL_MS).unref();
}
