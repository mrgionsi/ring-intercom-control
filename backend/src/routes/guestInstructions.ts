import express, { Router } from 'express';
import path from 'path';
import { requireAuth } from '../middleware/auth.js';
import { asyncHandler } from '../utils/asyncHandler.js';
import { ASSET_CONTENT_TYPES } from '../guestInstructions.js';
import {
  EDITABLE_LANGUAGES,
  MAX_IMAGE_BYTES,
  UPLOADABLE_IMAGE_TYPES,
  isEditableLanguage,
  readUserInstructions,
  saveUserImage,
  uploadedImagePath,
  writeUserInstructions
} from '../guestInstructionsStore.js';

const router = Router();

router.use(requireAuth);

/**
 * Get the current user's guest page instructions for every editable language.
 * @api GET /api/guest-instructions
 * @access Authenticated
 * @success 200 { languages: { en, it, es, de, default } } (null when not set)
 */
router.get('/', asyncHandler(async (req, res) => {
  const languages = await readUserInstructions(req.session.auth!.id);
  res.set('Cache-Control', 'no-store');
  res.json({ languages });
}));

/**
 * Save the current user's guest page instructions for one language.
 * Empty html removes them (the guest page then falls back to other languages
 * and to the host-mounted files).
 * @api PUT /api/guest-instructions/:lang
 * @access Authenticated
 * @body html
 * @success 200 { ok: true }
 * @error 400 Unsupported language or invalid content
 */
router.put('/:lang', asyncHandler(async (req, res) => {
  const { lang } = req.params;
  if (!isEditableLanguage(lang)) {
    return res.status(400).json({
      error: `lang must be one of ${EDITABLE_LANGUAGES.join(', ')}`
    });
  }
  const html = req.body?.html;
  if (typeof html !== 'string') {
    return res.status(400).json({ error: 'html must be a string' });
  }
  try {
    await writeUserInstructions(req.session.auth!.id, lang, html);
  } catch (err: any) {
    if (err?.message?.startsWith('Instructions must be')) {
      return res.status(400).json({ error: err.message });
    }
    throw err;
  }
  res.json({ ok: true });
}));

/**
 * Upload an image for the guest page instructions (raw request body).
 * @api POST /api/guest-instructions/images
 * @access Authenticated
 * @body raw image bytes; Content-Type image/png, image/jpeg, image/gif or image/webp (max 5 MB)
 * @success 200 { name }
 * @error 400 Unsupported, empty, mismatched or too large image
 */
router.post(
  '/images',
  express.raw({ type: UPLOADABLE_IMAGE_TYPES, limit: MAX_IMAGE_BYTES }),
  asyncHandler(async (req, res) => {
    const contentType = req.headers['content-type'] ?? '';
    if (!Buffer.isBuffer(req.body)) {
      return res.status(400).json({
        error: 'Upload a PNG, JPEG, GIF or WebP image'
      });
    }
    try {
      const name = await saveUserImage(req.session.auth!.id, req.body, contentType);
      res.json({ name });
    } catch (err: any) {
      res.status(400).json({ error: err?.message ?? 'Invalid image' });
    }
  })
);

/**
 * Preview an uploaded instructions image in the editor.
 * @api GET /api/guest-instructions/images/:name
 * @access Authenticated
 * @success 200 image
 * @error 404 Image not found
 */
router.get('/images/:name', asyncHandler(async (req, res) => {
  const filePath = await uploadedImagePath(req.session.auth!.id, req.params.name);
  if (!filePath) {
    return res.status(404).json({ error: 'Image not found' });
  }
  res.set({
    'Content-Type': ASSET_CONTENT_TYPES[path.extname(filePath)],
    'Cache-Control': 'private, max-age=300'
  });
  res.sendFile(filePath);
}));

export default router;
