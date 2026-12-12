import { useEffect, useMemo, useRef, useState } from "react";
import { useEscapeLayer } from "../useEscape";
import {
  completion,
  componentAt,
  lastFolder,
  orderComponents,
  rankComponents,
  type PickerComponent,
} from "../componentPicker";

/** Selects the component an agent or shell opens in, and the CLI account. */
export function ComponentPicker({
  title,
  components,
  recents,
  activePath,
  preferPath,
  accounts,
  fixedComponent,
  onPick,
  onCancel,
}: {
  /** What is being opened: "New shell", "New Claude Code"… */
  title: string;
  components: PickerComponent[];
  /** Component ids, most recently used first. */
  recents: string[];
  /** The tab in front, if any, so "current tab" can be flagged. */
  activePath?: string | null;
  /** A component the person pointed at (a right-click on it): it comes first and is preselected, ahead of recents. */
  preferPath?: string | null;
  /** Present for an agent launch whose CLI has several accounts. */
  accounts?: { profiles: { id: string; label: string }[]; initial: string };
  /** The component is already decided (an agent starts in the one in front), so
   *  the list and the question are left out and only the choices that remain
   *  (which account) are asked. */
  fixedComponent?: PickerComponent;
  onPick: (component: PickerComponent, profileId?: string) => void;
  onCancel: () => void;
}) {
  useEscapeLayer(true, { onEscape: () => cancel() });
  const [query, setQuery] = useState("");
  const [selectedRow, setSelectedRow] = useState(0);
  const [profileId, setProfileId] = useState<string | undefined>(accounts?.initial);
  const fixed = fixedComponent;
  const inputRef = useRef<HTMLInputElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const before = useRef<Element | null>(document.activeElement);

  const ordered = useMemo(
    () => orderComponents(components, preferPath ? [] : recents, preferPath ?? activePath),
    [components, recents, activePath, preferPath],
  );
  const rows = useMemo(() => rankComponents(query, ordered), [query, ordered]);
  const ghost = completion(query, rows[0]);
  const lastUsed = recents.length ? ordered[0]?.id : undefined;
  const current = preferPath ? undefined : componentAt(components, activePath)?.id;

  useEffect(() => inputRef.current?.focus(), []);
  useEffect(() => setSelectedRow(0), [query]);
  useEffect(() => {
    listRef.current?.querySelector(".palette-row-active")?.scrollIntoView({ block: "nearest" });
  }, [selectedRow]);

  function cancel() {
    onCancel();
    const element = before.current;
    if (element instanceof HTMLElement && element.isConnected) requestAnimationFrame(() => element.focus());
  }

  // The account is passed only when this launch offered a choice, so a picker
  // without one calls `onPick` exactly as it always did.
  const pick = (component: PickerComponent) => {
    if (profileId === undefined) onPick(component);
    else onPick(component, profileId);
  };

  return (
    <div className="palette-backdrop" onMouseDown={cancel}>
      <div
        className="palette cpick"
        role="dialog"
        aria-modal="true"
        aria-label={title}
        onMouseDown={(event) => event.stopPropagation()}
        onKeyDown={(event) => {
          // Enter opens from anywhere in the picker, including a chosen chip.
          if (event.key !== "Enter" || !(event.target as HTMLElement).matches?.("button[role=radio]")) return;
          const target = fixed ?? rows[selectedRow] ?? ordered[0];
          if (!target) return;
          event.preventDefault();
          event.stopPropagation();
          pick(target);
        }}
      >
        <div className="cpick-title">
          {title}
          {fixed ? (
            <span className="cpick-title-dim"> in {fixed.label}</span>
          ) : (
            <span className="cpick-title-dim"> in which component?</span>
          )}
        </div>
        {accounts && (
          <div className="cpick-machine">
            <span className="cpick-machine-label">Account</span>
            <div className="cpick-machine-options" role="radiogroup" aria-label="Account">
              {accounts.profiles.map((profile, index, all) => {
                const checked = profileId === profile.id;
                return (
                  <button
                    type="button"
                    role="radio"
                    aria-checked={checked}
                    tabIndex={checked ? 0 : -1}
                    className={checked ? "is-selected" : ""}
                    key={profile.id}
                    onClick={() => setProfileId(profile.id)}
                    onKeyDown={(event) => {
                      if (!["ArrowLeft", "ArrowRight", "ArrowUp", "ArrowDown"].includes(event.key)) return;
                      event.preventDefault();
                      const direction = event.key === "ArrowLeft" || event.key === "ArrowUp" ? -1 : 1;
                      const next = (index + direction + all.length) % all.length;
                      setProfileId(all[next].id);
                      event.currentTarget.parentElement
                        ?.querySelectorAll<HTMLButtonElement>("button[role=radio]")[next]
                        ?.focus();
                    }}
                  >
                    {profile.label}
                  </button>
                );
              })}
            </div>
          </div>
        )}
        {fixed && (
          <div className="cpick-fixed">
            <button
              type="button"
              className="cpick-launch"
              autoFocus
              onClick={() => pick(fixed!)}
              onKeyDown={(event) => {
                if (event.key === "Enter") {
                  event.preventDefault();
                  event.stopPropagation();
                  pick(fixed!);
                }
              }}
            >
              Open ↵
            </button>
            <span className="cpick-hint-inline">Esc cancel</span>
          </div>
        )}
        {!fixed && (<>
        <div className="cpick-field">
          <div className="cpick-ghost" aria-hidden="true">
            <span className="cpick-ghost-typed">{query}</span>
            {ghost?.rest}
          </div>
          <input
            ref={inputRef}
            className="cpick-input"
            value={query}
            placeholder={ordered[0]?.label ?? "Component"}
            aria-label="Component"
            autoComplete="off"
            spellCheck={false}
            onChange={(event) => setQuery(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === "ArrowDown") {
                event.preventDefault();
                setSelectedRow((index) => Math.min(index + 1, rows.length - 1));
              } else if (event.key === "ArrowUp") {
                event.preventDefault();
                setSelectedRow((index) => Math.max(index - 1, 0));
              } else if (event.key === "Tab" && !event.shiftKey && ghost && query.trim() && ghost.full !== query) {
                event.preventDefault();
                setQuery(ghost.full);
              } else if (event.key === "Enter") {
                event.preventDefault();
                event.stopPropagation();
                if (rows[selectedRow]) pick(rows[selectedRow]);
              }
            }}
          />
        </div>
        <div className="palette-list" ref={listRef} role="listbox" aria-label="Components">
          {rows.length === 0 && <div className="palette-empty">No component matches “{query.trim()}”</div>}
          {rows.map((component, index) => (
            <div
              key={component.id}
              role="option"
              aria-selected={index === selectedRow}
              className={`palette-row cpick-row ${index === selectedRow ? "palette-row-active" : ""}`}
              onMouseEnter={() => setSelectedRow(index)}
              onClick={() => pick(component)}
            >
              <span className="cpick-name">{component.label}</span>
              <span className="cpick-path">{lastFolder(component.path)}</span>
              {component.id === lastUsed && <span className="cpick-tag">last used</span>}
              {component.id === current && <span className="cpick-tag cpick-tag-current">this tab</span>}
            </div>
          ))}
        </div>
        <div className="cpick-hint">
          <span>↵ open</span>
          <span>Tab complete / options</span>
          <span>↑↓ choose</span>
          <span>Esc cancel</span>
        </div>
        </>)}
      </div>
    </div>
  );
}
