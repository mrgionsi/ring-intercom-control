import { Router, type Request, type Response } from 'express';
import crypto from 'crypto';
import { describeError, logger } from '../logger.js';
import {
  createGuestLink,
  createGuestLinkTemplate,
  disableGuestLink,
  deleteGuestLinkTemplate,
  getGuestLinkByIdForUser,
  getGuestLinkByToken,
  getRingAccountByIdForUser,
  hasActiveGuestLinkWithLabel,
  incrementGuestLinkUses,
  listGuestLinksForUser,
  listGuestLinkTemplatesForUser,
  recordUnlockEvent,
  updateGuestLinkExpiresAt
} from '../db.js';
import { requireAuth } from '../middleware/auth.js';
import { unlockIntercomForUser } from '../ring.js';
import { validateGuestLinkCreateInput } from '../guestLinkValidation.js';
import { validateGuestLinkExpiresAtUpdate } from '../guestLinkEditValidation.js';
import { asyncHandler } from '../utils/asyncHandler.js';
import { loadGuestInstructions, resolveGuestAsset } from '../guestInstructions.js';
import { getManagedUsersDir, getUserInstructionsDir } from '../guestInstructionsStore.js';

const router = Router();

/**
 * Create a guest unlock link.
 * @api POST /api/guest-links
 * @access Authenticated
 * @body label?,intercomId,startsAt,expiresAt,maxUses?,ringAccountId
 * @success 200 { link }
 */
router.post('/guest-links', requireAuth, asyncHandler(async (req, res) => {
  const { label, intercomId, startsAt, expiresAt, maxUses, ringAccountId } = req.body ?? {};
  const validated = validateGuestLinkCreateInput({
    intercomId,
    startsAt,
    expiresAt,
    maxUses
  });
  if (!validated.ok) {
    return res.status(validated.status).json({ error: validated.error });
  }

  const parsedRingAccountId = Number(ringAccountId);
  if (!Number.isFinite(parsedRingAccountId) || parsedRingAccountId <= 0) {
    return res.status(400).json({ error: 'ringAccountId is required' });
  }
  const ringAccount = await getRingAccountByIdForUser(
    req.session.auth!.id,
    parsedRingAccountId
  );
  if (!ringAccount) {
    return res.status(404).json({ error: 'Ring account not found' });
  }

  const normalizedLabel =
    typeof label === 'string' ? label.trim() : '';
  if (normalizedLabel) {
    const duplicateActive = await hasActiveGuestLinkWithLabel(
      req.session.auth!.id,
      normalizedLabel,
      new Date().toISOString(),
      parsedRingAccountId
    );
    if (duplicateActive) {
      return res.status(409).json({
        error: 'An active guest link with the same label already exists'
      });
    }
  }

  const token = crypto.randomBytes(24).toString('hex');
  const link = await createGuestLink({
    token,
    userId: req.session.auth!.id,
    ringAccountId: parsedRingAccountId,
    label: normalizedLabel || undefined,
    intercomId: validated.intercomId,
    startsAt: validated.startsAtIso,
    expiresAt: validated.expiresAtIso,
    maxUses: validated.maxUses
  });

  res.json({ link });
}));

/**
 * List guest links for current user.
 * @api GET /api/guest-links
 * @access Authenticated
 * @success 200 { links[] }
 */
router.get('/guest-links', requireAuth, asyncHandler(async (req, res) => {
  const links = await listGuestLinksForUser(req.session.auth!.id);
  res.json({ links });
}));

/**
 * List guest link templates for current user.
 * @api GET /api/guest-link-templates
 * @access Authenticated
 * @success 200 { templates[] }
 */
router.get('/guest-link-templates', requireAuth, asyncHandler(async (req, res) => {
  const templates = await listGuestLinkTemplatesForUser(req.session.auth!.id);
  res.json({ templates });
}));

/**
 * Create a guest link template.
 * @api POST /api/guest-link-templates
 * @access Authenticated
 * @body name,durationHours,maxUses?
 * @success 200 { template }
 */
router.post('/guest-link-templates', requireAuth, asyncHandler(async (req, res) => {
  const { name, durationHours, maxUses } = req.body ?? {};
  if (!name || !durationHours) {
    return res.status(400).json({ error: 'name and durationHours are required' });
  }
  const template = await createGuestLinkTemplate({
    userId: req.session.auth!.id,
    name,
    durationHours: Number(durationHours),
    maxUses: typeof maxUses === 'number' ? maxUses : null
  });
  res.json({ template });
}));

/**
 * Delete a guest link template.
 * @api DELETE /api/guest-link-templates/:id
 * @access Authenticated
 * @success 200 { ok: true }
 */
router.delete('/guest-link-templates/:id', requireAuth, asyncHandler(async (req, res) => {
  const id = Number(req.params.id);
  if (!id) {
    return res.status(400).json({ error: 'Invalid id' });
  }
  await deleteGuestLinkTemplate(id, req.session.auth!.id);
  res.json({ ok: true });
}));

/**
 * Disable a guest link.
 * @api DELETE /api/guest-links/:id
 * @access Authenticated
 * @success 200 { ok: true }
 */
router.delete('/guest-links/:id', requireAuth, asyncHandler(async (req, res) => {
  const id = Number(req.params.id);
  if (!id) {
    return res.status(400).json({ error: 'Invalid id' });
  }
  await disableGuestLink(id, req.session.auth!.id);
  res.json({ ok: true });
}));

const updateExpiresAtHandler = asyncHandler(async (
  req: Request,
  res: Response
) => {
  const id = Number(req.params.id);
  const { expiresAt } = req.body ?? {};
  if (!id) {
    return res.status(400).json({ error: 'id is required' });
  }

  const link = await getGuestLinkByIdForUser(id, req.session.auth!.id);
  if (!link) {
    return res.status(404).json({ error: 'Link not found' });
  }

  const validation = validateGuestLinkExpiresAtUpdate({
    expiresAt,
    startsAtIso: link.startsAt,
    disabled: Boolean(link.disabled)
  });
  if (!validation.ok) {
    return res.status(validation.status).json({ error: validation.error });
  }

  const updated = await updateGuestLinkExpiresAt(
    id,
    req.session.auth!.id,
    validation.expiresAtIso
  );
  if (!updated) {
    return res.status(404).json({ error: 'Link not found' });
  }
  res.json({ ok: true, expiresAt: updated.expiresAt });
});

// Keep compatibility across clients/proxies that may not forward PATCH consistently
/**
 * Update guest link expiration time.
 * @api PATCH /api/guest-links/:id/expires-at
 * @access Authenticated
 * @body expiresAt
 * @success 200 { ok: true, expiresAt }
 */
router.patch('/guest-links/:id/expires-at', requireAuth, updateExpiresAtHandler);
/**
 * Update guest link expiration time (PUT compatibility route).
 * @api PUT /api/guest-links/:id/expires-at
 * @access Authenticated
 * @body expiresAt
 * @success 200 { ok: true, expiresAt }
 */
router.put('/guest-links/:id/expires-at', requireAuth, updateExpiresAtHandler);

type GuestLinkState = 'valid' | 'scheduled' | 'expired' | 'used_up' | 'invalid_date';

/** Validity of a (non-disabled) guest link right now. */
export function guestLinkState(
  link: { startsAt: string; expiresAt: string; maxUses: number | null; uses: number },
  now: number = Date.now()
): GuestLinkState {
  const starts = Date.parse(link.startsAt);
  const expires = Date.parse(link.expiresAt);
  if (!Number.isFinite(starts) || !Number.isFinite(expires)) return 'invalid_date';
  if (starts > now) return 'scheduled';
  if (expires <= now) return 'expired';
  if (link.maxUses !== null && link.uses >= (link.maxUses ?? 0)) return 'used_up';
  return 'valid';
}

/**
 * Guests may read check-in instructions while their link is valid, and also
 * before it starts (to find their way to the property). Expired, used-up,
 * disabled and broken links get nothing.
 */
async function findLinkForInstructions(token: string) {
  const link = await getGuestLinkByToken(token);
  if (!link || link.disabled) return null;
  const state = guestLinkState(link);
  return state === 'valid' || state === 'scheduled' ? link : null;
}

/**
 * Resolve a public guest link and return current validity state.
 * @api GET /api/guest/:token
 * @access Public
 * @success 200 { token, label, startsAt, expiresAt, valid, state }
 * @error 404 Link not found
 */
router.get('/guest/:token', asyncHandler(async (req, res) => {
  const link = await getGuestLinkByToken(req.params.token);
  if (!link || link.disabled) {
    return res.status(404).json({ error: 'Link not found' });
  }
  const state = guestLinkState(link);

  res.json({
    token: link.token,
    label: link.label,
    startsAt: link.startsAt,
    expiresAt: link.expiresAt,
    maxUses: link.maxUses,
    uses: link.uses,
    disabled: link.disabled,
    valid: state === 'valid',
    state
  });
}));

/**
 * Check-in instructions for a guest link: the link owner's instructions from
 * the Guest Links editor, else the host-mounted files. Language fallback:
 * requested, base language, `default.html`, then `en.html`.
 * The HTML is returned raw; the frontend sanitizes it before rendering.
 * @api GET /api/guest/:token/instructions?lang=it
 * @access Public (guest token that is valid or not started yet)
 * @success 200 { lang, html } (both null when no file exists)
 * @error 404 Link not found, disabled, expired or used up
 */
router.get('/guest/:token/instructions', asyncHandler(async (req, res) => {
  const link = await findLinkForInstructions(req.params.token);
  if (!link) {
    return res.status(404).json({ error: 'Link not found' });
  }
  // Instructions edited in the web UI by the link's owner win; the
  // host-mounted folder is the fallback.
  const edited = await loadGuestInstructions(
    req.query.lang,
    getUserInstructionsDir(link.userId)
  );
  const instructions = edited.html !== null
    ? edited
    : await loadGuestInstructions(req.query.lang);
  res.set('Cache-Control', 'no-store');
  res.json(instructions);
}));

/**
 * Image (or PDF) referenced by the guest instructions: the link owner's
 * uploaded images first, then the host-mounted instructions directory.
 * @api GET /api/guest/:token/instructions/assets/*
 * @access Public (guest token that is valid or not started yet)
 * @success 200 file contents
 * @error 404 Link or file not found
 */
router.get('/guest/:token/instructions/assets/*', asyncHandler(async (req, res) => {
  const link = await findLinkForInstructions(req.params.token);
  if (!link) {
    return res.status(404).json({ error: 'Link not found' });
  }
  const requested = (req.params as Record<string, string>)[0];
  // The host-mounted fallback must never reach into the per-account storage,
  // even when both folders are configured to overlap.
  const asset =
    (await resolveGuestAsset(requested, getUserInstructionsDir(link.userId))) ??
    (await resolveGuestAsset(requested, undefined, getManagedUsersDir()));
  if (!asset) {
    return res.status(404).json({ error: 'File not found' });
  }
  res.set({
    'Content-Type': asset.contentType,
    'Cache-Control': 'private, max-age=300',
    // Assets are opened directly by URL too: never let them run scripts.
    'Content-Security-Policy': "default-src 'none'; img-src 'self' data:; style-src 'unsafe-inline'; sandbox"
  });
  res.sendFile(asset.filePath);
}));

/**
 * Unlock via public guest token if link is currently valid.
 * @api POST /api/guest/:token/unlock
 * @access Public
 * @success 200 { ok: true }
 * @error 403 Link not active yet
 * @error 404 Link not found
 * @error 410 Link expired/used up
 */
router.post('/guest/:token/unlock', asyncHandler(async (req, res) => {
  const link = await getGuestLinkByToken(req.params.token);
  if (!link || link.disabled) {
    return res.status(404).json({ error: 'Link not found' });
  }

  const now = Date.now();
  const starts = Date.parse(link.startsAt);
  if (Number.isFinite(starts) && starts > now) {
    logger.debug(`Guest unlock rejected: link ${link.id} not active yet`);
    return res.status(403).json({ error: 'Link not active yet' });
  }
  const expires = Date.parse(link.expiresAt);
  if (Number.isFinite(expires) && expires <= now) {
    logger.debug(`Guest unlock rejected: link ${link.id} expired`);
    return res.status(410).json({ error: 'Link expired' });
  }
  if (link.maxUses !== null && link.uses >= link.maxUses) {
    logger.debug(`Guest unlock rejected: link ${link.id} used up`);
    return res.status(410).json({ error: 'Link used up' });
  }

  logger.debug(
    `Guest unlock requested via link ${link.id} for intercom ${link.intercomId}`
  );
  try {
    await unlockIntercomForUser(link.userId, link.intercomId, link.ringAccountId);
    await incrementGuestLinkUses(link.id);
    await recordUnlockEvent({
      userId: link.userId,
      intercomId: link.intercomId,
      source: 'guest',
      guestLinkId: link.id,
      success: true
    });
    logger.info(`Intercom ${link.intercomId} unlocked via guest link ${link.id}`);
    res.json({ ok: true });
  } catch (err: any) {
    logger.warn(
      `Guest unlock via link ${link.id} failed: ${err?.message ?? err}`
    );
    logger.debug(`Guest unlock failure details: ${describeError(err)}`);
    try {
      await recordUnlockEvent({
        userId: link.userId,
        intercomId: link.intercomId,
        source: 'guest',
        guestLinkId: link.id,
        success: false,
        errorMessage: err.message ?? 'Unlock failed'
      });
    } catch (recordErr) {
      logger.error('Failed to record guest unlock event', recordErr);
    }
    res.status(500).json({ error: err.message ?? 'Unlock failed' });
  }
}));

export default router;
