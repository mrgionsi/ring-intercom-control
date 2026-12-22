import { RingApi } from 'ring-client-api';
import { enableDebug as enableRingDebug, useLogger as setRingLogger } from 'ring-client-api/util';
import { decrypt, encrypt } from './crypto.js';
import { describeError, logger } from './logger.js';
import {
  getDefaultRingAccountForUser,
  getLastDeviceHealthSample,
  getRingAccountByIdForUser,
  getRingAccountToken,
  listRingAccountsForUser,
  recordDeviceHealthSample,
  setRingAccountToken
} from './db.js';

type RingSummary = {
  ringAccountId: number;
  ringAccountLabel: string;
  locationId: string;
  locationName: string;
  intercoms: Array<{
    ringAccountId: number;
    ringAccountLabel: string;
    id: string;
    name: string;
    kind: string;
    data: unknown;
  }>;
  cameras: Array<{
    id: string;
    name: string;
    kind: string;
    data: unknown;
  }>;
};

// The library reports some failures only here, for example when it cannot
// connect to the service that announces rings. describeError keeps response
// objects, which can hold tokens, out of the log.
setRingLogger({
  logInfo: (...message) => {
    // The library also dumps whole push messages as JSON. Leave them out: they
    // hold personal details.
    if (typeof message[0] === 'string' && message[0].startsWith('{')) return;
    logger.debug(`Ring: ${message.map(describeError).join(' ')}`);
  },
  logError: (message) => logger.warn(`Ring: ${describeError(message)}`)
});

// Without this the library drops push messages it cannot decrypt or does not
// recognise without a word. Its output goes to logger.debug above.
enableRingDebug();

const ringApiByUser = new Map<string, RingApi>();
const ringInitByUser = new Map<string, Promise<RingApi>>();

function accountCacheKey(userId: number, ringAccountId: number): string {
  return `${userId}:${ringAccountId}`;
}

export function clearRingAccountCache(
  userId: number,
  ringAccountId: number
): void {
  const key = accountCacheKey(userId, ringAccountId);
  logger.debug(`Clearing cached Ring API client for ${key}`);
  const api = ringApiByUser.get(key);
  ringApiByUser.delete(key);
  ringInitByUser.delete(key);
  if (api) disconnectRingApi(api);
}

/** Close a client's connections (push receiver, timers) so it can be discarded. */
export function disconnectRingApi(api: RingApi): void {
  // A plain disconnect() also clears timers shared by all clients in the
  // process, so close this client's REST client separately.
  api.disconnect({ preserveRestClient: true });
  api.restClient.close();
}

export async function setRingAccountRefreshToken(
  userId: number,
  ringAccountId: number,
  refreshToken: string
): Promise<void> {
  const encrypted = encrypt(refreshToken);
  await setRingAccountToken(userId, ringAccountId, encrypted);
  clearRingAccountCache(userId, ringAccountId);
}

async function getRingAccountRefreshToken(
  userId: number,
  ringAccountId: number
): Promise<string> {
  const encrypted = await getRingAccountToken(userId, ringAccountId);
  if (!encrypted) {
    throw new Error('RING_NOT_CONFIGURED');
  }
  return decrypt(encrypted);
}

export async function getRingApiForAccount(
  userId: number,
  ringAccountId: number
): Promise<RingApi> {
  const key = accountCacheKey(userId, ringAccountId);
  const cached = ringApiByUser.get(key);
  if (cached) {
    return cached;
  }
  const inflight = ringInitByUser.get(key);
  if (inflight) {
    return inflight;
  }

  let init!: Promise<RingApi>;
  init = (async () => {
    logger.debug(`Connecting to Ring API for ${key}`);
    try {
      const refreshToken = await getRingAccountRefreshToken(userId, ringAccountId);
      if (ringInitByUser.get(key) !== init) {
        // The token was changed or removed while this one was being read.
        return getRingApiForAccount(userId, ringAccountId);
      }
      const api = new RingApi({ refreshToken });

      api.onRefreshTokenUpdated.subscribe(async ({ newRefreshToken }) => {
        // Ignore a client that was replaced: its token must not overwrite the new one.
        if (newRefreshToken && ringApiByUser.get(key) === api) {
          logger.debug(`Ring refresh token rotated for ${key}; persisting`);
          try {
            // Keep the client: it already uses the new token, and dropping it
            // would also drop its doorbell listener.
            await setRingAccountToken(userId, ringAccountId, encrypt(newRefreshToken));
          } catch (err) {
            logger.error(
              `Failed to persist rotated Ring refresh token for ${key}: ${describeError(err)}`
            );
          }
        }
      });

      ringApiByUser.set(key, api);
      ringInitByUser.delete(key);
      logger.debug(`Ring API client ready for ${key}`);
      return api;
    } catch (err) {
      if (ringInitByUser.get(key) === init) ringInitByUser.delete(key);
      logger.debug(`Ring API client init failed for ${key}: ${(err as Error)?.message ?? err}`);
      throw err;
    }
  })();

  ringInitByUser.set(key, init);
  return init;
}

export type IntercomDing = {
  userId: number;
  ringAccountId: number;
  intercomId: string;
  intercomName: string;
};

const dingWatchedApis = new WeakSet<RingApi>();
let dingHandler: (ding: IntercomDing) => void = () => {};

export function onIntercomDing(handler: (ding: IntercomDing) => void): void {
  dingHandler = handler;
}

/**
 * Report rings from the account's intercoms to the `onIntercomDing` handler.
 * Does nothing if the account's current client is already being watched.
 */
export async function watchIntercomDings(
  userId: number,
  ringAccountId: number
): Promise<void> {
  const api = await getRingApiForAccount(userId, ringAccountId);
  // Loading the locations also connects the client's push receiver.
  const locations = await api.getLocations();
  if (dingWatchedApis.has(api)) return;
  dingWatchedApis.add(api);
  const intercoms = locations.flatMap((location) => location.intercoms);
  for (const intercom of intercoms) {
    intercom.onDing.subscribe(() => {
      dingHandler({
        userId,
        ringAccountId,
        intercomId: String(intercom.id),
        intercomName: intercom.name || `Intercom ${intercom.id}`
      });
    });
  }
  logger.info(
    `Listening for rings from ${intercoms.length} intercom(s) on Ring account ${ringAccountId}`
  );
}

export async function getRingSummaryForUser(
  userId: number
): Promise<RingSummary[]> {
  const accounts = await listRingAccountsForUser(userId);
  const perAccountSummaries = await Promise.all(
    accounts.map(async (account) => {
      if (!account.refresh_token) {
        return [] as RingSummary[];
      }
      const api = await getRingApiForAccount(userId, account.id);
      const locations = await api.getLocations();
      logger.debug(
        `Ring account ${account.id} for user ${userId}: ${(locations as any[]).length} location(s)`
      );
      return (locations as any[]).map((location) => {
      const intercoms = (location.intercoms ?? []).map((intercom: any) => {
      const raw = intercom.data ?? intercom;
      const batteryLifeRaw =
        typeof raw?.battery_life === 'string'
          ? Number(raw.battery_life)
          : raw?.battery_life;
      const batteryFromHealth =
        raw?.health?.battery_percentage ??
        raw?.health?.batteryPercentage ??
        raw?.health?.battery;
      const batteryFromOther =
        raw?.battery_life ??
        raw?.batteryLife ??
        raw?.battery ??
        raw?.battery_percentage;

      const parsedBattery =
        batteryFromHealth ??
        (Number.isFinite(batteryLifeRaw) ? batteryLifeRaw : null) ??
        (typeof batteryFromOther === 'string'
          ? Number(batteryFromOther)
          : batteryFromOther);

      const otaStatus =
        raw?.health?.ota_status ??
        raw?.alerts?.ota_status ??
        raw?.alerts?.otaStatus ??
        null;

      void maybeRecordHealthSample(userId, String(raw.id ?? intercom.id), {
        batteryPercent:
          typeof parsedBattery === 'number' && Number.isFinite(parsedBattery)
            ? parsedBattery
            : null,
        rssi: raw?.health?.rssi ?? null,
        otaStatus: typeof otaStatus === 'string' ? otaStatus : null
      });

      return {
        ringAccountId: account.id,
        ringAccountLabel: account.label,
        id: String(raw.id ?? intercom.id),
        name:
          raw.name ??
          raw.description ??
          `Intercom ${raw.id ?? intercom.id}`,
        kind: raw.kind ?? intercom.kind ?? 'intercom',
        data: raw,
        batteryPercent:
          typeof parsedBattery === 'number' && Number.isFinite(parsedBattery)
            ? parsedBattery
            : null,
        batteryCategory: raw?.health?.battery_percentage_category ?? null,
        connection: raw?.alerts?.connection ?? null,
        rssi: raw?.health?.rssi ?? null,
        firmware:
          raw?.health?.firmware_version_status ??
          raw?.firmware_version ??
          null,
        otaStatus: otaStatus ?? null,
        wifiName: raw?.health?.wifi_name ?? null,
        powerSource: raw?.health?.ac_power ? 'ac' : 'battery'
      };
    });

    const cameras = (location.cameras ?? []).map((camera: any) => ({
      id: String(camera.id),
      name: camera.name ?? camera.description ?? `Camera ${camera.id}`,
      kind: camera.kind ?? 'camera',
      data: camera.data ?? camera
    }));

      return {
        ringAccountId: account.id,
        ringAccountLabel: account.label,
        locationId: String(location.id),
        locationName: location.name ?? `Location ${location.id}`,
        intercoms,
        cameras
      };
      });
    })
  );
  return perAccountSummaries.flat();
}

async function maybeRecordHealthSample(
  userId: number,
  intercomId: string,
  sample: { batteryPercent: number | null; rssi: number | null; otaStatus: string | null }
): Promise<void> {
  try {
    const last = await getLastDeviceHealthSample(userId, intercomId);
    if (last?.created_at) {
      const lastTime = Date.parse(last.created_at);
      if (Number.isFinite(lastTime) && Date.now() - lastTime < 10 * 60 * 1000) {
        return;
      }
    }
    if (sample.batteryPercent === null && sample.rssi === null && !sample.otaStatus) {
      return;
    }
    await recordDeviceHealthSample({
      userId,
      intercomId,
      batteryPercent: sample.batteryPercent,
      rssi: sample.rssi,
      otaStatus: sample.otaStatus
    });
  } catch (err) {
    // best-effort only
    logger.debug(`Failed to record health sample for intercom ${intercomId}`, err);
  }
}

export async function unlockIntercomForUser(
  userId: number,
  intercomId: string,
  ringAccountId?: number
): Promise<void> {
  if (typeof ringAccountId === 'number') {
    const account = await getRingAccountByIdForUser(userId, ringAccountId);
    if (!account || !account.refresh_token) {
      throw new Error('RING_NOT_CONFIGURED');
    }
    const api = await getRingApiForAccount(userId, ringAccountId);
    const locations = await api.getLocations();
    const allIntercoms: any[] = [];
    for (const location of locations as any[]) {
      allIntercoms.push(...(location.intercoms ?? []));
    }
    const intercom = allIntercoms.find(
      (item) => String(item.id) === String(intercomId)
    );
    if (!intercom) {
      logger.debug(
        `Intercom ${intercomId} not found in ring account ${ringAccountId} (${allIntercoms.length} intercom(s) available)`
      );
      throw new Error('INTERCOM_NOT_FOUND');
    }
    logger.debug(`Unlocking intercom ${intercomId} via ring account ${ringAccountId}`);
    await tryUnlock(intercom);
    return;
  }

  const fallback = await getDefaultRingAccountForUser(userId);
  if (fallback && fallback.refresh_token) {
    await unlockIntercomForUser(userId, intercomId, fallback.id);
    return;
  }
  const accounts = await listRingAccountsForUser(userId);
  for (const account of accounts) {
    if (!account.refresh_token) continue;
    try {
      await unlockIntercomForUser(userId, intercomId, account.id);
      return;
    } catch (err) {
      logger.debug(
        `Unlock via ring account ${account.id} failed, trying next: ${(err as Error)?.message ?? err}`
      );
    }
  }
  throw new Error('INTERCOM_NOT_FOUND');
}

async function tryUnlock(device: any): Promise<void> {
  const method = ['unlock', 'openDoor', 'unlockDoor', 'open'].find(
    (name) => typeof device[name] === 'function'
  );
  logger.debug(`Unlock method for intercom ${device?.id}: ${method ?? 'none'}`);
  if (typeof device.unlock === 'function') {
    await device.unlock();
    return;
  }
  if (typeof device.openDoor === 'function') {
    await device.openDoor();
    return;
  }
  if (typeof device.unlockDoor === 'function') {
    await device.unlockDoor();
    return;
  }
  if (typeof device.open === 'function') {
    await device.open();
    return;
  }
  throw new Error('UNLOCK_NOT_SUPPORTED');
}
