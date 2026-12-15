import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({ list: vi.fn(), tailscaleStatus: vi.fn() }));
vi.mock('./client', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./client')>()),
  RemoteExecutionClient: class {
    list() {
      return mocks.list();
    }
  },
}));
vi.mock('../ipc', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../ipc')>()),
  tailscaleStatus: () => mocks.tailscaleStatus(),
}));
import { AddWorkspace } from './AddWorkspace';

const TOKEN = 'synthetic-token-0123456789abcdef';
const LINK = `http://box.tail1234.ts.net:8787/connect#token=${TOKEN}`;
const ws = (id: string, root?: string) => ({
  id,
  name: id,
  accounts: [],
  memoryMiB: 512,
  cpus: 1,
  ...(root ? { root } : {}),
});

afterEach(() => {
  cleanup();
  mocks.list.mockReset();
  mocks.tailscaleStatus.mockReset();
});

function machineTab(onOpen = vi.fn().mockResolvedValue(undefined)) {
  mocks.tailscaleStatus.mockResolvedValue({ kind: 'notRunning', machines: [] });
  render(<AddWorkspace onCancel={() => {}} onCreated={() => {}} onOpen={onOpen} />);
  expect(screen.queryByRole('radio', { name: 'Canopy cloud' })).toBeNull();
  const field = screen.getByLabelText('Paste the link it prints') as HTMLInputElement;
  return { onOpen, field };
}

it('opens a machine with one workspace under the machine name, with the token hidden', async () => {
  mocks.list.mockResolvedValue({ host: 'box', workspaces: [ws('work', '/home/me/work')] });
  const { onOpen, field } = machineTab();
  fireEvent.change(field, { target: { value: LINK } });
  expect(field.value).toBe('http://box.tail1234.ts.net:8787/connect#token=••••••••••••');
  expect(screen.getByText('✓ box.tail1234.ts.net · over Tailscale')).toBeInTheDocument();
  await act(async () => {
    fireEvent.click(screen.getByRole('button', { name: 'Connect' }));
  });
  expect(onOpen).toHaveBeenCalledWith(
    expect.objectContaining({ id: 'work', name: 'box' }),
    { endpoint: 'http://box.tail1234.ts.net:8787', token: TOKEN },
    false,
    false,
  );
});

it('shows online Tailscale peers and prefills the host link when picked', async () => {
  mocks.tailscaleStatus.mockResolvedValue({
    kind: 'running',
    machines: [
      {
        name: 'mac-mini',
        dnsName: 'mac-mini.tail1234.ts.net.',
        ip: '100.64.0.2',
        stableId: 'n1',
        online: true,
        allowed: true,
      },
    ],
  });
  render(<AddWorkspace onCancel={() => {}} onOpen={vi.fn()} />);
  expect(await screen.findByText('mac-mini')).toBeInTheDocument();
  fireEvent.click(screen.getByRole('button', { name: 'Use host' }));
  const field = screen.getByLabelText('Paste the link it prints') as HTMLInputElement;
  expect(field.value).toBe('http://mac-mini.tail1234.ts.net:8787/connect#token=');
});

it('asks which workspace when the machine has several', async () => {
  mocks.list.mockResolvedValue({
    host: 'box',
    workspaces: [ws('work', '/home/me/work'), ws('api', '/home/me/api')],
  });
  const { onOpen, field } = machineTab();
  fireEvent.change(field, { target: { value: LINK } });
  await act(async () => {
    fireEvent.click(screen.getByRole('button', { name: 'Connect' }));
  });
  expect(screen.getByText('Which workspace do you want to open?')).toBeInTheDocument();
  expect(screen.getByText('/home/me/api')).toBeInTheDocument();
  fireEvent.click(screen.getByRole('radio', { name: /api/ }));
  await act(async () => {
    fireEvent.click(screen.getByRole('button', { name: 'Open' }));
  });
  expect(onOpen).toHaveBeenCalledWith(
    expect.objectContaining({ id: 'api', name: 'box · api' }),
    expect.anything(),
    false,
    false,
  );
});

it('says plainly when the machine rejects the link', async () => {
  mocks.list.mockRejectedValue(new Error('Unauthorized'));
  const { onOpen, field } = machineTab();
  fireEvent.change(field, { target: { value: LINK } });
  await act(async () => {
    fireEvent.click(screen.getByRole('button', { name: 'Connect' }));
  });
  expect(screen.getByRole('alert')).toHaveTextContent("The machine didn't accept this link.");
  expect(screen.getByRole('button', { name: 'Try again' })).toBeInTheDocument();
  expect(onOpen).not.toHaveBeenCalled();
});

it('starts over when a link with a hidden token is edited', () => {
  const { field } = machineTab();
  fireEvent.change(field, { target: { value: LINK } });
  fireEvent.change(field, {
    target: { value: 'http://box.tail1234.ts.net:8787/connect#token=•••••••••••' },
  });
  expect(field.value).toBe('');
});

it('shows saving phase and preserves Keychain timeout errors instead of blaming the network', async () => {
  mocks.list.mockResolvedValue({ host: 'box', workspaces: [ws('work', '/home/me/work')] });
  let rejectOpen!: (err: Error) => void;
  const onOpen = vi.fn().mockImplementation(() => new Promise<void>((_, reject) => { rejectOpen = reject; }));
  const { field } = machineTab(onOpen);
  fireEvent.change(field, { target: { value: LINK } });
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Connect' })); });
  expect(screen.getByRole('status')).toHaveTextContent('Saving and opening box.tail1234.ts.net…');
  expect(screen.getByRole('button', { name: 'Saving…' })).toBeDisabled();
  const msg = 'macOS Keychain did not respond in time while trying to save workspace credentials.';
  await act(async () => { rejectOpen(new Error(msg)); });
  expect(screen.getByRole('alert')).toHaveTextContent(msg);
  expect(screen.getByRole('alert').textContent).not.toMatch(/Can't reach/);
});

it('redeems a one-time #pair= link from canopy-host pair and opens the workspace', async () => {
  const fetcher = vi.fn().mockResolvedValue(
    new Response(
      JSON.stringify({
        token: TOKEN,
        principalId: 'p1',
        hostName: 'linux-box',
        workspaces: [ws('work', '/home/alice/work')],
      }),
      { status: 200 },
    ),
  );
  vi.stubGlobal('fetch', fetcher);
  try {
    const { onOpen, field } = machineTab();
    fireEvent.change(field, { target: { value: 'http://box.tail1234.ts.net:8787/connect#pair=ABCD-EFGH' } });
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Connect' }));
    });
    expect(onOpen).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'work', name: 'linux-box' }),
      { endpoint: 'http://box.tail1234.ts.net:8787', token: TOKEN },
      false,
      false,
    );
  } finally {
    vi.unstubAllGlobals();
  }
});
