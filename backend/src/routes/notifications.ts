import { Router } from 'express';

import {
  deletePushSubscriptionForUser,
  hasPushSubscription,
  savePushSubscription
} from '../db.js';
import { syncDingListenersInBackground } from '../dingNotifications.js';
import { requireAuth } from '../middleware/auth.js';
import {
  getVapidPublicKey,
  parsePushSubscription,
  PUSH_LANGUAGES,
  sendPushToUser
} from '../pushNotifications.js';
import { asyncHandler } from '../utils/asyncHandler.js';

const router = Router();

/**
 * Return the public key a browser needs to subscribe to push notifications.
 * @api GET /api/notifications/public-key
 * @access Authenticated
 * @success 200 { publicKey }
 */
router.get('/public-key', requireAuth, asyncHandler(async (_req, res) => {
  res.json({ publicKey: await getVapidPublicKey() });
}));

/**
 * Turn on doorbell notifications for this browser. The subscription is the JSON form of a browser PushSubscription.
 * @api POST /api/notifications/subscriptions
 * @access Authenticated
 * @body subscription,language?
 * @success 200 { ok: true }
 * @error 400 Invalid push subscription
 */
router.post('/subscriptions', requireAuth, asyncHandler(async (req, res) => {
  const subscription = parsePushSubscription(req.body?.subscription);
  if (!subscription) {
    return res.status(400).json({ error: 'Invalid push subscription' });
  }
  const language = PUSH_LANGUAGES.includes(req.body?.language) ? req.body.language : 'en';
  const userId = req.session.auth!.id;
  await savePushSubscription({ userId, language, ...subscription });
  syncDingListenersInBackground(userId);
  res.json({ ok: true });
}));

/**
 * Check whether this browser receives the current user's notifications.
 * @api POST /api/notifications/subscriptions/status
 * @access Authenticated
 * @body endpoint
 * @success 200 { subscribed }
 * @error 400 endpoint is required
 */
router.post('/subscriptions/status', requireAuth, asyncHandler(async (req, res) => {
  const { endpoint } = req.body ?? {};
  if (typeof endpoint !== 'string' || !endpoint) {
    return res.status(400).json({ error: 'endpoint is required' });
  }
  res.json({ subscribed: await hasPushSubscription(req.session.auth!.id, endpoint) });
}));

/**
 * Turn off notifications for one browser.
 * @api DELETE /api/notifications/subscriptions
 * @access Authenticated
 * @body endpoint
 * @success 200 { ok: true }
 * @error 400 endpoint is required
 */
router.delete('/subscriptions', requireAuth, asyncHandler(async (req, res) => {
  const { endpoint } = req.body ?? {};
  if (typeof endpoint !== 'string' || !endpoint) {
    return res.status(400).json({ error: 'endpoint is required' });
  }
  await deletePushSubscriptionForUser(req.session.auth!.id, endpoint);
  res.json({ ok: true });
}));

/**
 * Send a test notification to all of the current user's browsers.
 * @api POST /api/notifications/test
 * @access Authenticated
 * @success 200 { sent, failed }
 */
router.post('/test', requireAuth, asyncHandler(async (req, res) => {
  res.json(
    await sendPushToUser(req.session.auth!.id, {
      kind: 'test',
      title: 'Ring Intercom Control',
      tag: 'test'
    })
  );
}));

export default router;
