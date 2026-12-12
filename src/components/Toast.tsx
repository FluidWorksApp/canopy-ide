import { memo } from "react";
import { ashStateFor, type AttentionItem } from "../attention";
import { Mascot } from "./Mascot";
import { CloseIcon } from "./icons";


interface NoticeToastProps {
  item: AttentionItem;
  onDismiss: () => void;
  onFollow: () => void;
}

// One item from the attention channel, as a strip in the corner.
//
// The click used to mean "dismiss", because there was nothing else it could
// mean — a notice was a string with no idea what it was about. An item carries
// a target, so the body follows it and dismissing moves to its own affordance.
// Without a target it keeps the old behaviour rather than offering a click that
// would land nowhere.
function NoticeToastImpl({ item, onDismiss, onFollow }: NoticeToastProps) {
  const clickable = item.where != null;
  return (
    <div
      className={`notice notice-${item.tone}${
        item.kind === "question" ? " notice-question" : ""
      }${clickable ? " notice-clickable" : ""}`}
      onClick={clickable ? onFollow : onDismiss}
      title={clickable ? "Open" : "dismiss"}
    >
      {/* Compact tier, for the same reason as the list rows: below 25 the
          ladder turns expression off and a question would read as a tinted
          blob rather than a face. */}
      <Mascot state={ashStateFor(item)} size={26} className="notice-ash" />
      <div className="notice-text">
        {item.projectName && (
          <span className="notice-project">{item.projectName}</span>
        )}
        {item.title}
        {item.body && <span className="notice-body">{item.body}</span>}
      </div>
      {clickable && (
        <button
          className="notice-x"
          title="Dismiss"
          aria-label="Dismiss"
          onClick={(e) => {
            e.stopPropagation();
            onDismiss();
          }}
        >
          <CloseIcon size={11} />
        </button>
      )}
    </div>
  );
}

export const NoticeToast = memo(NoticeToastImpl);
