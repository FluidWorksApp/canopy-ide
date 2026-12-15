// @vitest-environment jsdom
import { render, screen, fireEvent, cleanup } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { AccountSettings } from './AccountSettings';

const mocks = vi.hoisted(() => ({ invoke: vi.fn(), open: vi.fn() }));
vi.mock('@tauri-apps/api/core', () => ({ invoke: mocks.invoke }));
vi.mock('../links', () => ({ openInOsBrowser: mocks.open }));

afterEach(() => {
  cleanup();
  window.dispatchEvent(new Event('canopy:account-changed'));
  vi.clearAllMocks();
});

it('shows signed-in profile without cloud credit balance polling and opens machine controls', async () => {
  mocks.invoke.mockImplementation(async (_cmd, { route }) =>
    route === '/api/me' ? { user: { name: 'Sam', email: 'sam@example.test' } } : {},
  );
  const onWorkspaces = vi.fn();
  render(<AccountSettings onWorkspaces={onWorkspaces} />);
  await screen.findByText('sam@example.test');
  expect(screen.queryByText(/Available balance/i)).toBeNull();
  expect(
    mocks.invoke.mock.calls.some(
      ([, args]) => (args as { route?: string } | undefined)?.route === '/api/credits',
    ),
  ).toBe(false);
  fireEvent.click(screen.getByRole('button', { name: 'Machines & workspaces' }));
  expect(onWorkspaces).toHaveBeenCalledOnce();
});

it('provides sign-in and account creation when unauthenticated', async () => {
  mocks.invoke.mockRejectedValue(Error('Unauthorized'));
  render(<AccountSettings />);
  expect(await screen.findByRole('button', { name: 'Sign in or create account' })).toBeEnabled();
  expect(screen.queryByText('$0.00')).toBeNull();
});

it('shows a loading skeleton instead of a signed-out flash', async () => {
  let resolve!: (value: unknown) => void;
  mocks.invoke.mockImplementation(
    () =>
      new Promise((r) => {
        resolve = r;
      }),
  );
  render(<AccountSettings />);
  expect(screen.getByRole('status').textContent).toContain('Loading your account');
  expect(screen.queryByRole('button', { name: 'Sign in or create account' })).toBeNull();
  resolve({ user: { name: 'Sam', email: 'sam@example.test' } });
  await screen.findByText('sam@example.test');
});

it('reopens with the cached account while refreshing', async () => {
  mocks.invoke.mockResolvedValue({ user: { name: 'Sam', email: 'sam@example.test' } });
  const first = render(<AccountSettings />);
  await screen.findByText('sam@example.test');
  first.unmount();
  mocks.invoke.mockImplementation(() => new Promise(() => {}));
  render(<AccountSettings />);
  expect(screen.getByText('sam@example.test')).toBeTruthy();
  expect(screen.getByRole('status').textContent).toContain('Refreshing');
});
