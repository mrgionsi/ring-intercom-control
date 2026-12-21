import crypto from 'crypto';
import path from 'path';
import { createRequire } from 'module';
import { pathToFileURL } from 'url';
import { logger } from './logger.js';

const require = createRequire(import.meta.url);
let cachedRingRestClient: any;

const AUTH_TTL_MS = 5 * 60 * 1000;

type PendingAuth = {
  id: string;
  userId: number;
  restClient: any;
  expiresAt: number;
  timer: NodeJS.Timeout;
};

const pendingAuthById = new Map<string, PendingAuth>();

function clearPendingAuth(id: string) {
  const pending = pendingAuthById.get(id);
  if (pending) {
    clearTimeout(pending.timer);
    pendingAuthById.delete(id);
  }
}

function clearPendingAuthForUser(userId: number) {
  for (const [id, pending] of pendingAuthById.entries()) {
    if (pending.userId === userId) {
      clearPendingAuth(id);
    }
  }
}

function createPendingAuth(userId: number, restClient: any) {
  clearPendingAuthForUser(userId);
  const id = crypto.randomUUID();
  const expiresAt = Date.now() + AUTH_TTL_MS;
  const timer = setTimeout(() => {
    pendingAuthById.delete(id);
    logger.debug(`Pending Ring 2FA session expired for user ${userId}`);
  }, AUTH_TTL_MS);
  pendingAuthById.set(id, { id, userId, restClient, expiresAt, timer });
  return { id, expiresAt };
}

async function getRingRestClientClass() {
  if (cachedRingRestClient) return cachedRingRestClient;
  const entryPath = require.resolve('ring-client-api');
  const modulePath = pathToFileURL(
    path.resolve(path.dirname(entryPath), 'rest-client.js')
  ).href;
  const mod: any = await import(modulePath);
  cachedRingRestClient = mod.RingRestClient;
  if (!cachedRingRestClient) {
    throw new Error('RingRestClient not available');
  }
  return cachedRingRestClient;
}

export async function startRingAuth(
  userId: number,
  email: string,
  password: string
) {
  const RingRestClient = await getRingRestClientClass();
  const restClient = new RingRestClient({ email, password });
  logger.debug(`Starting Ring auth for user ${userId}`);
  try {
    const auth = await restClient.getCurrentAuth();
    logger.debug(`Ring auth succeeded without 2FA for user ${userId}`);
    return { refreshToken: auth.refresh_token };
  } catch (err) {
    if (restClient.promptFor2fa) {
      const { id, expiresAt } = createPendingAuth(userId, restClient);
      logger.debug(`Ring auth requires 2FA for user ${userId}`);
      return { authSessionId: id, prompt: restClient.promptFor2fa, expiresAt };
    }
    logger.debug(`Ring auth failed for user ${userId}: ${(err as Error)?.message ?? err}`);
    throw err;
  }
}

export async function verifyRingAuth(
  userId: number,
  authSessionId: string,
  code: string
) {
  const pending = pendingAuthById.get(authSessionId);
  if (!pending || pending.userId !== userId) {
    logger.debug(`Ring 2FA verify for user ${userId}: no matching pending session`);
    const error = new Error('Auth session expired. Please start again.');
    (error as any).status = 400;
    throw error;
  }

  try {
    const auth = await pending.restClient.getAuth(code);
    clearPendingAuth(authSessionId);
    logger.debug(`Ring 2FA verification succeeded for user ${userId}`);
    return { refreshToken: auth.refresh_token };
  } catch (err) {
    if (pending.restClient.promptFor2fa) {
      const error = new Error(pending.restClient.promptFor2fa);
      (error as any).status = 400;
      throw error;
    }
    throw err;
  }
}
