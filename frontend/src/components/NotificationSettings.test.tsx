import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { NotificationSettings } from './NotificationSettings';
import { decodeKey } from '../utils/push';

const apiFetchMock = vi.fn();
vi.mock('../api', () => ({ apiFetch: (...args: any[]) => apiFetchMock(...args) }));
vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key, i18n: { resolvedLanguage: 'it' } })
}));

/** A browser with push support whose server side remembers one endpoint. */
function fakeBrowser(options: { permission?: string; answer?: string } = {}) {
  let subscription: any = null;
  const pushManager = {
    getSubscription: async () => subscription,
    subscribe: vi.fn(async () => {
      subscription = {
        endpoint: 'https://push/x',
        toJSON: () => ({ endpoint: 'https://push/x' }),
        unsubscribe: vi.fn(async () => {
          subscription = null;
        })
      };
      return subscription;
    })
  };
  const registration = { pushManager };
  vi.stubGlobal('isSecureContext', true);
  vi.stubGlobal('PushManager', class {});
  vi.stubGlobal('Notification', {
    permission: options.permission ?? 'default',
    requestPermission: async () => options.answer ?? 'granted'
  });
  Object.defineProperty(navigator, 'serviceWorker', {
    configurable: true,
    value: {
      register: vi.fn(async () => registration),
      getRegistration: async () => registration,
      ready: Promise.resolve(registration)
    }
  });
  let saved = false;
  apiFetchMock.mockImplementation(async (path: string, init?: RequestInit) => {
    if (path.endsWith('/public-key')) return { publicKey: 'AQID' };
    if (path.endsWith('/status')) return { subscribed: saved };
    if (path.endsWith('/subscriptions')) saved = init?.method === 'POST';
    if (path.endsWith('/test')) return { sent: 1, failed: 0 };
    return { ok: true };
  });
  return { pushManager };
}

beforeEach(() => {
  apiFetchMock.mockReset();
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  delete (navigator as any).serviceWorker;
});

describe('NotificationSettings', () => {
  it('turns notifications on, tests them and turns them off', async () => {
    const { pushManager } = fakeBrowser();
    render(<NotificationSettings />);
    fireEvent.click(await screen.findByText('notifications.enable'));
    await screen.findByText('notifications.on');
    expect(pushManager.subscribe).toHaveBeenCalledWith({
      userVisibleOnly: true,
      applicationServerKey: new Uint8Array([1, 2, 3])
    });
    const save = apiFetchMock.mock.calls.find(([path]) => path === '/api/notifications/subscriptions')!;
    expect(JSON.parse(save[1].body)).toEqual({
      subscription: { endpoint: 'https://push/x' },
      language: 'it'
    });
    fireEvent.click(screen.getByText('notifications.test'));
    await screen.findByText('notifications.test_sent');
    fireEvent.click(screen.getByText('notifications.disable'));
    await screen.findByText('notifications.off');
    expect(await pushManager.getSubscription()).toBeNull();
  });

  it('explains when the page is not on HTTPS', async () => {
    fakeBrowser();
    vi.stubGlobal('isSecureContext', false);
    render(<NotificationSettings />);
    await screen.findByText('notifications.insecure');
    expect(screen.queryByText('notifications.enable')).not.toBeInTheDocument();
  });

  it('explains when notifications are blocked', async () => {
    fakeBrowser({ answer: 'denied' });
    render(<NotificationSettings />);
    fireEvent.click(await screen.findByText('notifications.enable'));
    await screen.findByText('notifications.blocked');
    expect(apiFetchMock).not.toHaveBeenCalled();
  });

  it('gives up when the push service does not answer', async () => {
    const { pushManager } = fakeBrowser();
    pushManager.subscribe.mockReturnValue(new Promise(() => {}));
    render(<NotificationSettings />);
    const button = await screen.findByText('notifications.enable');
    vi.useFakeTimers();
    try {
      fireEvent.click(button);
      await vi.advanceTimersByTimeAsync(20_000);
    } finally {
      vi.useRealTimers();
    }
    await screen.findByText('notifications.unreachable');
    expect(button).toBeEnabled();
  });

  it('shows a server error', async () => {
    fakeBrowser();
    render(<NotificationSettings />);
    apiFetchMock.mockRejectedValue(new Error('boom'));
    fireEvent.click(await screen.findByText('notifications.enable'));
    await waitFor(() => expect(screen.getByText('boom')).toBeInTheDocument());
  });
});

it('decodes base64url keys', () => {
  expect([...decodeKey('-_8')]).toEqual([251, 255]);
});
