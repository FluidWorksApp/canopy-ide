import { useEffect, useState } from 'react';
import { Button, Checkbox, TextInput } from '../components/ui';
import { CopyIcon } from '../components/icons';
import { writeClipboardText } from '../terminalClipboard';
import { tailscaleStatus, type TailscaleMachine } from '../ipc';
import { RemoteExecutionClient, type RemoteWorkspace } from './client';
import {
  CANOPY_HOST_COMMAND,
  CANOPY_HOST_INSTALL_COMMAND,
  connectError,
  maskedLink,
  routeLabel,
} from './connectLink';
import {
  parseConnectInput,
  redeemPairingLink,
  type ConnectInput,
} from './multiRoute';

type Host = { endpoint: string; token: string };
export type OpenMachine = (
  workspace: RemoteWorkspace,
  host: Host,
  copyAccounts: boolean,
  copyGit?: boolean,
) => Promise<void>;

/** Canopy is BYOM-only: workspaces run on your own Mac or Linux machines via canopy-host. */
export const CANOPY_CLOUD_AVAILABLE = false;

/** "Add a workspace": connect any Mac or Linux machine running canopy-host. */
export function AddWorkspace({
  onCancel,
  onOpen,
}: {
  onCancel: () => void;
  onCreated?: () => void;
  onOpen: OpenMachine;
}) {
  return (
    <div className="workspace-tools add-workspace">
      <ConnectMachine onCancel={onCancel} onOpen={onOpen} />
    </div>
  );
}

function ConnectMachine({
  onCancel,
  onOpen,
}: {
  onCancel: () => void;
  onOpen: OpenMachine;
}) {
  const [link, setLink] = useState('');
  const [copyAccounts, setCopyAccounts] = useState(false);
  const [copyGit, setCopyGit] = useState(false);
  const [busy, setBusy] = useState(false);
  const [phase, setPhase] = useState<'connecting' | 'saving' | null>(null);
  const [error, setError] = useState('');
  const [choices, setChoices] = useState<{
    host: Host;
    hostName?: string;
    workspaces: RemoteWorkspace[];
  } | null>(null);
  const [picked, setPicked] = useState('');
  const [copied, setCopied] = useState<'npx' | 'curl' | null>(null);
  const [tailscalePeers, setTailscalePeers] = useState<TailscaleMachine[]>([]);

  useEffect(() => {
    let alive = true;
    void tailscaleStatus()
      .then((view) => {
        if (!alive || view?.kind !== 'running') return;
        const online = (view.machines ?? []).filter((m) => m.online && m.dnsName);
        setTailscalePeers(online);
      })
      .catch(() => {});
    return () => {
      alive = false;
    };
  }, []);

  let parsed: ConnectInput | null = null;
  try {
    parsed = link.trim() ? parseConnectInput(link) : null;
  } catch {
    parsed = null;
  }
  const shown = maskedLink(link);

  // The machine's own name reads better in the list than its folder ("work").
  const named = (workspace: RemoteWorkspace, hostName: string | undefined, count: number) =>
    hostName
      ? { ...workspace, name: count === 1 ? hostName : `${hostName} · ${workspace.name}` }
      : workspace;

  async function open(workspace: RemoteWorkspace, host: Host) {
    setPhase('saving');
    await onOpen(workspace, host, copyAccounts, copyGit);
  }

  async function connect() {
    setError('');
    let input: ConnectInput;
    try {
      input = parseConnectInput(link);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
      return;
    }
    setBusy(true);
    setPhase('connecting');
    try {
      let host: Host;
      let hostName: string | undefined;
      let workspaces: RemoteWorkspace[];
      if (input.kind === 'pair') {
        const redeemed = await redeemPairingLink(input.endpoint, input.code);
        host = { endpoint: redeemed.endpoint, token: redeemed.token };
        hostName = redeemed.hostName ?? undefined;
        workspaces = redeemed.workspaces;
        if (!workspaces.length) {
          const listed = await new RemoteExecutionClient(host.endpoint, host.token).list();
          hostName = hostName ?? listed.host;
          workspaces = listed.workspaces;
        }
      } else {
        host = { endpoint: input.endpoint, token: input.token };
        const listed = await new RemoteExecutionClient(host.endpoint, host.token).list();
        hostName = listed.host;
        workspaces = listed.workspaces;
      }
      if (!workspaces.length) {
        setError('This machine has no workspaces you can open.');
        return;
      }
      if (workspaces.length === 1) {
        await open(named(workspaces[0], hostName, 1), host);
        return;
      }
      setChoices({ host, hostName, workspaces });
      setPicked(workspaces[0].id);
    } catch (e) {
      setError(connectError(e, input.endpoint));
    } finally {
      setBusy(false);
      setPhase(null);
    }
  }

  async function openPicked() {
    if (!choices) return;
    const workspace = choices.workspaces.find((w) => w.id === picked);
    if (!workspace) return;
    setBusy(true);
    setPhase('saving');
    setError('');
    try {
      await open(
        named(workspace, choices.hostName, choices.workspaces.length),
        choices.host,
      );
    } catch (e) {
      setError(connectError(e, choices.host.endpoint));
    } finally {
      setBusy(false);
      setPhase(null);
    }
  }

  function copyCommand(kind: 'npx' | 'curl', text: string) {
    void writeClipboardText(text).then((ok) => {
      if (!ok) return;
      setCopied(kind);
      setTimeout(() => setCopied((cur) => (cur === kind ? null : cur)), 1500);
    });
  }

  if (choices) {
    const host = new URL(choices.host.endpoint).hostname;
    return (
      <div className="add-workspace-machine">
        <p className="add-workspace-ok" role="status">
          ✓ Connected to {host}
        </p>
        <fieldset className="add-workspace-choices">
          <legend>Which workspace do you want to open?</legend>
          <div className="add-workspace-choice-list">
            {choices.workspaces.map((w) => (
              <label key={w.id} className={picked === w.id ? 'is-selected' : undefined}>
                <input
                  type="radio"
                  name="add-workspace-pick"
                  checked={picked === w.id}
                  onChange={() => setPicked(w.id)}
                />
                <span className="add-workspace-choice-name">{w.name}</span>
                {w.root && <code>{w.root}</code>}
              </label>
            ))}
          </div>
        </fieldset>
        {error && (
          <p className="workspace-feedback error" role="alert">
            {error}
          </p>
        )}
        <footer className="add-workspace-footer">
          <span />
          <div className="workspace-inline-actions">
            <Button
              disabled={busy}
              onClick={() => {
                setChoices(null);
                setError('');
              }}
            >
              Back
            </Button>
            <Button
              variant="accent"
              disabled={busy || !picked}
              onClick={() => void openPicked()}
            >
              {busy ? 'Opening…' : 'Open'}
            </Button>
          </div>
        </footer>
      </div>
    );
  }

  return (
    <div className="add-workspace-machine">
      <ol className="add-workspace-steps">
        <li>
          <strong>On the machine, run</strong>
          <div className="add-workspace-command">
            <code>{CANOPY_HOST_COMMAND}</code>
            <Button
              size="sm"
              variant="ghost"
              onClick={() => copyCommand('npx', CANOPY_HOST_COMMAND)}
            >
              <CopyIcon size={13} /> {copied === 'npx' ? 'Copied' : 'Copy'}
            </Button>
          </div>
          <small>
            macOS or Linux (Node 22+). No root or Docker needed. No Node yet?{' '}
            <button
              type="button"
              className="add-workspace-inline-copy"
              onClick={() => copyCommand('curl', CANOPY_HOST_INSTALL_COMMAND)}
            >
              {copied === 'curl' ? 'Copied installer command' : 'Copy one-line installer'}
            </button>
          </small>
        </li>
        {tailscalePeers.length > 0 && (
          <li>
            <strong>Online on your tailnet</strong>
            <div className="add-workspace-peers" role="list">
              {tailscalePeers.slice(0, 6).map((peer) => {
                const dns = peer.dnsName.replace(/\.$/, '');
                return (
                  <div key={peer.dnsName} className="add-workspace-peer" role="listitem">
                    <span>
                      <strong>{peer.name}</strong> <small>{dns}</small>
                    </span>
                    <Button
                      size="sm"
                      variant="ghost"
                      onClick={() => {
                        setError('');
                        setLink(`http://${dns}:8787/connect#token=`);
                      }}
                    >
                      Use host
                    </Button>
                  </div>
                );
              })}
            </div>
          </li>
        )}
        <li>
          <label htmlFor="add-workspace-link">
            <strong>Paste the link it prints</strong>
          </label>
          <TextInput
            id="add-workspace-link"
            data-autofocus
            width="full"
            value={shown}
            placeholder="http://…/connect#token=…"
            autoComplete="off"
            spellCheck={false}
            // A hidden token can't be edited in place, so changing a link that shows one starts over.
            onChange={(e) => {
              const value = e.target.value;
              setError('');
              setLink(shown !== link && value.includes('•') ? '' : value);
            }}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && parsed && !busy) void connect();
            }}
          />
          {parsed && !error && <p className="add-workspace-ok">✓ {routeLabel(parsed.endpoint)}</p>}
          {busy && parsed && (
            <p className="add-workspace-busy" role="status">
              {phase === 'saving'
                ? `Saving and opening ${new URL(parsed.endpoint).hostname}…`
                : `Connecting to ${new URL(parsed.endpoint).hostname}…`}
            </p>
          )}
          {error && (
            <p className="workspace-feedback error" role="alert">
              {error}
            </p>
          )}
        </li>
      </ol>
      <Checkbox
        checked={copyAccounts}
        onChange={setCopyAccounts}
        label="Copy my Claude and Codex sign-ins to it"
      />
      <Checkbox
        checked={copyGit}
        onChange={setCopyGit}
        label="Also copy my GitHub CLI login"
      />
      <footer className="add-workspace-footer">
        <span />
        <div className="workspace-inline-actions">
          <Button disabled={busy} onClick={onCancel}>
            Cancel
          </Button>
          <Button
            variant="accent"
            disabled={busy || !link.trim()}
            onClick={() => void connect()}
          >
            {busy ? (phase === 'saving' ? 'Saving…' : 'Connecting…') : error ? 'Try again' : 'Connect'}
          </Button>
        </div>
      </footer>
    </div>
  );
}
