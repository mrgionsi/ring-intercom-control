import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { apiFetch } from '../api';
import {
  disablePush,
  enablePush,
  getPushState,
  PushTimeoutError,
  type PushState
} from '../utils/push';
import { Icon } from './Icon';

/** Turns doorbell notifications on or off for the current browser. */
export function NotificationSettings() {
  const { t, i18n } = useTranslation();
  const language = (i18n.resolvedLanguage ?? i18n.language ?? 'en').toLowerCase().split('-')[0];
  const [state, setState] = useState<PushState | null>(null);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let active = true;
    getPushState(language)
      .then((next) => active && setState(next))
      .catch((err: any) => {
        if (!active) return;
        setState('off');
        setError(err?.message ?? t('common.error'));
      });
    return () => {
      active = false;
    };
  }, [language]);

  const run = async (action: () => Promise<void>) => {
    setBusy(true);
    setMessage(null);
    setError(null);
    try {
      await action();
    } catch (err: any) {
      setError(
        err instanceof PushTimeoutError
          ? t('notifications.unreachable')
          : (err?.message ?? t('common.error'))
      );
    } finally {
      setBusy(false);
    }
  };

  const toggle = () =>
    run(async () => setState(state === 'on' ? await disablePush() : await enablePush(language)));

  const sendTest = () =>
    run(async () => {
      const { sent } = await apiFetch<{ sent: number }>('/api/notifications/test', {
        method: 'POST'
      });
      if (sent > 0) setMessage(t('notifications.test_sent'));
      else setError(t('notifications.test_failed'));
    });

  return (
    <section className="card">
      <h2 className="section-title">
        <Icon name="bell" />
        {t('notifications.title')}
      </h2>
      <p>{t('notifications.desc')}</p>
      {state === 'on' || state === 'off' ? (
        <div className="actions">
          <span className={`badge ${state === 'on' ? 'ok' : 'warn'}`}>
            {t(state === 'on' ? 'notifications.on' : 'notifications.off')}
          </span>
          <button
            type="button"
            className={`btn btn-sm ${state === 'on' ? 'ghost' : 'nav-link'}`}
            onClick={toggle}
            disabled={busy}
          >
            {t(state === 'on' ? 'notifications.disable' : 'notifications.enable')}
          </button>
          {state === 'on' ? (
            <button type="button" className="btn ghost btn-sm" onClick={sendTest} disabled={busy}>
              {t('notifications.test')}
            </button>
          ) : null}
        </div>
      ) : state ? (
        <p className="muted">{t(`notifications.${state}`)}</p>
      ) : null}
      {message ? <p className="success">{message}</p> : null}
      {error ? <p className="error">{error}</p> : null}
    </section>
  );
}
