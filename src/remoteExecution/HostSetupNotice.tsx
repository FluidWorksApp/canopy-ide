// The body of the desktop or agent browser panel while the machine is being
// set up for it, or when it can't be: the host's message, the command to run
// on the machine (with Copy), and Try again.
import { useEffect, useState } from "react";
import { Button } from "../components/ui";
import { writeClipboardText } from "../terminalClipboard";
import type { HostSetupStatus } from "./hostSetup";
import "./workspace.css";

const COPIED_MS = 2_000;

export function HostSetupNotice({ status, onRetry }: { status: HostSetupStatus; onRetry?: () => void }) {
  const [copied, setCopied] = useState<boolean | null>(null);
  useEffect(() => {
    if (copied === null) return;
    const timer = setTimeout(() => setCopied(null), COPIED_MS);
    return () => clearTimeout(timer);
  }, [copied]);
  const installing = status.state === "installing";
  const message = status.message ?? (installing ? "Setting up this machine…" : "This machine isn’t set up for this yet.");
  return (
    <div className="host-setup-notice" data-state={status.state}>
      <div className="host-setup-card" role={installing ? undefined : "alert"}>
        {installing && <span className="host-setup-spinner" aria-hidden="true" />}
        <p>{message}</p>
        {status.command && (
          <code className="host-setup-command">
            {/* Lines break between words, so a package name never splits at its
                hyphen; only a path, which can be longer than a line, may break. */}
            {status.command.split(" ").map((word, index) => (
              <span key={index}>
                {index > 0 && " "}
                <span className={word.includes("/") ? undefined : "host-setup-word"}>{word}</span>
              </span>
            ))}
          </code>
        )}
        {(status.command || (!installing && status.state !== "unsupported" && onRetry)) && (
          <div className="host-setup-actions">
            {status.command && (
              <Button size="sm" onClick={() => void writeClipboardText(status.command!).then(setCopied)}>
                {copied === true ? "Copied" : copied === false ? "Couldn’t copy" : "Copy command"}
              </Button>
            )}
            {!installing && status.state !== "unsupported" && onRetry && (
              <Button size="sm" variant="accent" onClick={onRetry}>Try again</Button>
            )}
          </div>
        )}
      </div>
    </div>
  );
}
