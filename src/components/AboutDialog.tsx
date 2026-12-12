// About: name and version.
import { getVersion } from "@tauri-apps/api/app";
import { useEffect, useState } from "react";
import { useEscape } from "../useEscape";
import { Button } from "./ui";

interface AboutDialogProps {
  onClose: () => void;
}

export function AboutDialog({ onClose }: AboutDialogProps) {
  useEscape(onClose, true);
  const [version, setVersion] = useState("");
  useEffect(() => {
    void getVersion().then(setVersion);
  }, []);

  return (
    <div className="confirm-backdrop" onMouseDown={onClose}>
      <div
        className="confirm about-dialog"
        onMouseDown={(e) => e.stopPropagation()}
      >
        <div className="about-body">
          <div className="about-name">ztide</div>
          {version && <div className="about-version">Version {version}</div>}
        </div>
        <div className="confirm-actions">
          <Button variant="accent" onClick={onClose}>
            Done
          </Button>
        </div>
      </div>
    </div>
  );
}
