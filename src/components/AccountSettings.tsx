import { clearTeamSessions } from '../teamMessaging/session';
import './accountSettings.css';
import { useEffect, useRef, useState } from 'react';
import { invoke } from '@tauri-apps/api/core';
import { Button } from './ui';
import { FilesIcon, TeamIcon } from './icons';
import { openInOsBrowser } from '../links';
import { ReadableLinksSettings } from './ReadableLinksSettings';

type User = { email: string; name: string };

let accountCache: { user: User } | null = null;
let cacheEpoch = 0;
window.addEventListener('canopy:account-changed', () => {
  accountCache = null;
  cacheEpoch++;
});
const unauthorized = (error: unknown) =>
  /unauthorized|not signed in|sign in required|\b40[13]\b/i.test(String(error));
const request = <T,>(route: string, body?: unknown) =>
  invoke<T>('canopy_account_request', { route, body: body ?? null });

function base64url(bytes: Uint8Array) {
  return btoa(String.fromCharCode(...bytes))
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/, '');
}

export function AccountSettings({
  onTeams,
  onWorkspaces,
}: {
  onTeams?: () => void;
  onWorkspaces?: () => void;
} = {}) {
  const [user, setUser] = useState<User | null>(accountCache?.user ?? null);
  const [message, setMessage] = useState('');
  const [busy, setBusy] = useState(false);
  const [code, setCode] = useState('');
  const generation = useRef(0);
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    let alive = true;
    const refresh = async () => {
      const current = ++generation.current;
      const epoch = cacheEpoch;
      setLoading(true);
      try {
        const result = await request<{ user: User }>('/api/me');
        if (!alive || current !== generation.current || epoch !== cacheEpoch) return;
        accountCache = { user: result.user };
        setUser(result.user);
        setMessage('');
      } catch (error) {
        if (!alive || current !== generation.current || epoch !== cacheEpoch) return;
        if (unauthorized(error)) {
          accountCache = null;
          setUser(null);
        } else {
          setMessage('Account could not refresh. Please try again.');
        }
      } finally {
        if (alive && current === generation.current && epoch === cacheEpoch) setLoading(false);
      }
    };
    const changed = () => {
      setUser(null);
      void refresh();
    };
    void refresh();
    window.addEventListener('canopy:account-changed', changed);
    return () => {
      alive = false;
      generation.current++;
      window.removeEventListener('canopy:account-changed', changed);
    };
  }, []);

  async function signIn() {
    const current = ++generation.current;
    setBusy(true);
    setMessage('Opening secure sign-in…');
    try {
      const verifier = base64url(crypto.getRandomValues(new Uint8Array(48)));
      const challenge = base64url(
        new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(verifier))),
      );
      const pairing = await request<{ id: string; verificationUrl: string; expiresIn: number }>(
        '/api/device',
        { action: 'start', challenge, deviceName: 'Canopy desktop' },
      );
      if (current !== generation.current) return;
      const url = new URL(pairing.verificationUrl);
      if (url.origin !== 'https://canopyide.dev' || url.pathname !== '/connect')
        throw Error('Invalid sign-in destination');
      setCode(pairing.id.slice(0, 8).toUpperCase());
      openInOsBrowser(url.href);
      setMessage('Finish in your browser. Match the request code.');
      const deadline = Date.now() + Math.min(pairing.expiresIn, 600) * 1000;
      while (current === generation.current && Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, 3000));
        if (current !== generation.current) return;
        const result = await request<{ status: string }>('/api/device', {
          action: 'poll',
          id: pairing.id,
          verifier,
        });
        if (current !== generation.current) return;
        if (result.status === 'expired') throw Error('Sign-in expired. Please try again.');
        if (result.status === 'approved') {
          const account = await request<{ user: User }>('/api/me');
          if (current !== generation.current) return;
          clearTeamSessions();
          window.dispatchEvent(new Event('canopy:account-changed'));
          accountCache = { user: account.user };
          setUser(account.user);
          setLoading(false);
          setBusy(false);
          setCode('');
          setMessage('Signed in.');
          return;
        }
      }
      if (current === generation.current) throw Error('Sign-in expired. Please try again.');
    } catch (error) {
      if (current === generation.current) setMessage(String(error));
    } finally {
      if (current === generation.current) setBusy(false);
    }
  }

  if (loading && !user) {
    return (
      <section className="account-settings" aria-busy="true" aria-label="Loading account">
        <div className="account-profile">
          <span className="account-avatar account-shimmer" />
          <div>
            <div className="account-shimmer account-skeleton-name" />
            <div className="account-shimmer account-skeleton-email" />
          </div>
        </div>
        <p role="status">Loading your account…</p>
      </section>
    );
  }

  return (
    <section className="account-settings" aria-busy={loading}>
      <header className="account-profile">
        <span className="account-avatar" aria-hidden="true">
          {user ? (user.name || user.email).slice(0, 1).toUpperCase() : '⌂'}
        </span>
        <div>
          <h3>{user ? user.name || user.email : 'Sign in to Canopy'}</h3>
          {(!user || user.name) && (
            <p className="set-desc">
              {user ? user.email : 'Sign in to sync your machines and team.'}
            </p>
          )}
        </div>
        {user && (
          <nav className="account-header-actions" aria-label="Account actions">
            <Button
              icon
              variant="ghost"
              className="account-header-action"
              aria-label="Machines & workspaces"
              title="Machines & workspaces"
              onClick={() =>
                onWorkspaces
                  ? onWorkspaces()
                  : window.dispatchEvent(new Event('canopy:open-workspaces'))
              }
            >
              <FilesIcon size={20} />
              <span className="account-action-tooltip">Machines & workspaces</span>
            </Button>
            <Button
              icon
              variant="ghost"
              className="account-header-action"
              aria-label="Teams & members"
              title="Teams & members"
              onClick={() =>
                onTeams ? onTeams() : openInOsBrowser('https://canopyide.dev/teams')
              }
            >
              <TeamIcon size={20} />
              <span className="account-action-tooltip">Teams & members</span>
            </Button>
            <Button
              icon
              variant="ghost"
              className="account-header-action"
              aria-label="Sign out"
              title="Sign out"
              disabled={busy}
              onClick={() => {
                setBusy(true);
                void request('/api/device', { action: 'revoke' })
                  .then(() => {
                    clearTeamSessions();
                    window.dispatchEvent(new Event('canopy:account-changed'));
                    setUser(null);
                    setMessage('Signed out.');
                  })
                  .catch((error) => setMessage(String(error)))
                  .finally(() => setBusy(false));
              }}
            >
              <svg
                aria-hidden="true"
                width="20"
                height="20"
                viewBox="0 0 24 24"
                fill="none"
                stroke="currentColor"
                strokeWidth="1.8"
                strokeLinecap="round"
                strokeLinejoin="round"
              >
                <path d="M9 4H4v16h5M14 7l5 5-5 5M8 12h11" />
              </svg>
              <span className="account-action-tooltip">Sign out</span>
            </Button>
          </nav>
        )}
      </header>
      {loading && user && <p role="status">Refreshing your account…</p>}
      {user ? (
        <ReadableLinksSettings />
      ) : (
        <div className="set-inline">
          <Button disabled={busy} onClick={() => void signIn()}>
            {busy ? 'Waiting for sign-in…' : 'Sign in or create account'}
          </Button>
          {busy && (
            <Button
              onClick={() => {
                generation.current++;
                setBusy(false);
                setCode('');
                setMessage('Sign-in cancelled.');
              }}
            >
              Cancel
            </Button>
          )}
        </div>
      )}
      {code && (
        <p>
          Request code: <strong>{code}</strong>
        </p>
      )}
      {message && (
        <p role="status" aria-live="polite">
          {message}
        </p>
      )}
      <p className="set-desc">
        Bring your own machines &amp; agents. Connect any Mac or Linux host with{' '}
        <code>npx -y canopy-host@latest up</code>.
      </p>
    </section>
  );
}
