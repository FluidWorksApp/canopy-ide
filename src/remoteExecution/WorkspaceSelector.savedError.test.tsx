import { afterEach, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';

const mocks = vi.hoisted(() => ({ invoke: vi.fn(), switchMode: vi.fn() }));
vi.mock('@tauri-apps/api/core', () => ({ invoke: mocks.invoke }));
vi.mock('../executionMode', () => ({ canSwitchExecutionMode: () => true, setExecutionMode: mocks.switchMode }));
vi.mock('./workspace', () => ({ activeWorkspace: () => null }));
vi.mock('./ManagedWorkspaces', () => ({ ManagedWorkspaces: () => null }));
vi.mock('../components/WorkspaceSharing', () => ({ WorkspaceSharing: () => null }));
vi.mock('./WorkspaceOwnerTools', () => ({ WorkspaceOwnerTools: () => null }));
vi.mock('./LocalProjectImport', () => ({ LocalProjectImport: () => null }));
vi.mock('./RemoteDesktop', () => ({ RemoteDesktop: () => null }));
vi.mock('./StreamedBrowser', () => ({ StreamedBrowser: () => null }));

import { WorkspaceSelector } from './WorkspaceSelector';

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

it('surfaces credential-store failures instead of silently hiding saved workspaces, and recovers on retry', async () => {
  let fail = true;
  let listCalls = 0;
  mocks.invoke.mockImplementation(async (command: string) => {
    if (command === 'execution_remote_list') {
      listCalls++;
      if (fail) throw new Error('macOS Keychain did not respond in time while trying to read workspace credentials.');
      return [
        { id: 'http://builder.tail1234.ts.net:8787/work-1', endpoint: 'http://builder.tail1234.ts.net:8787', workspaceId: 'work-1', workspaceName: 'everyapp-builder' },
      ];
    }
    return null;
  });

  render(<WorkspaceSelector onboarding />);
  await act(async () => {});

  expect(listCalls).toBe(1);
  expect(screen.getByRole('alert')).toHaveTextContent('macOS Keychain did not respond in time');
  expect(screen.queryByRole('tab', { name: 'everyapp-builder' })).toBeNull();

  fail = false;
  await act(async () => {
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
  });

  expect(listCalls).toBe(2);
  expect(screen.queryByRole('alert')).toBeNull();
  expect(screen.getByRole('tab', { name: 'everyapp-builder' })).toBeInTheDocument();
});
