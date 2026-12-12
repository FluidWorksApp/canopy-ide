// The companion, floating.
//
// One layer, mounted once in App beside <Dictation /> and <TooltipLayer />,
// deliberately above every project rather than inside one — the companion
// belongs to the workspace, and a per-project instance would be a different
// feature (and a different conversation) per tab.
//
// The host boundary is real: everything below positions itself against a
// `Viewport` it is handed, and nothing reads `window.innerWidth` directly. That
// is what would let the whole thing move into a separate always-on-top window
// later without touching the mascot, the drag or the panel — only what supplies
// the viewport changes.

import { AGENT_CLIS } from "../projects";
import { isWorkspaceHost } from "../host";
import { signInSteps, startBrainSignIn } from "../brainConnect";
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import {
  COMPANION_SUMMON_EVENT,
  DEFAULT_SPOT,
  PANEL,
  clampSpot,
  companionName,
  panelPlacement,
  panelSize,
  pixelsToSpot,
  spotToPixels,
  type CompanionSpot,
} from "../companion";
import {
  companionState,
  cancelCompanionTurn,
  retryCompanion,
  selectCompanionModel,
  sendToCompanion,
  subscribeCompanion,
  type CompanionProposal,
  type CompanionState,
} from "../companionSession";
import { ashStateFor, isOutstanding, type AttentionItem } from "../attention";
import { useNativeSurface } from "../activeView";
import { useEscape } from "../useEscape";
import { getSettings, updateSettings, SETTINGS_CHANGE_EVENT } from "../settings";
import { Mascot } from "./Mascot";
import { CompanionChat } from "./CompanionChat";
import type { AshState } from "../ash";

/** The mascot's rendered box. Everything else measures against it, so it is one
 *  number rather than a magic constant in three files. */
const MASCOT = 54;
/** The card's width, which is the panel's resting width — the notice and the
 *  chat are the same column of the same companion, and the chat growing does
 *  not widen a one-line notice. */
const PANEL_WIDTH = PANEL.width;
/** What a notice card is taken to be tall before it has been measured — one
 *  line of title, one of body. Only the bottom clamp reads it, so being wrong
 *  for a frame costs nothing; being wrong forever is what `PANEL_HEIGHT` was. */
const NOTICE_HEIGHT = 76;
const GAP = 14;
/** How far the pointer has to travel before a press counts as a drag rather
 *  than a click. Below this, a click with a shaky hand would move the companion
 *  instead of opening it. */
const DRAG_SLOP = 4;
const ANTICS = {
  idle: ["hop", "look", "stretch", "twirl", "sway"],
  working: ["scan", "ponder", "nod"],
  sleeping: ["snore", "dream", "stir"],
  blocked: ["sigh", "recoil"],
} as const;
type AnticMood = keyof typeof ANTICS;
type CompanionAntic = (typeof ANTICS)[AnticMood][number];
const ANTIC_DURATION = 1600;
const ANTIC_DELAY_MIN = 14_000;
const ANTIC_DELAY_RANGE = 20_000;

function nextAntic(mood: AnticMood, last: CompanionAntic | null): CompanionAntic {
  const repertoire: readonly CompanionAntic[] = ANTICS[mood];
  const choices = last ? repertoire.filter((antic) => antic !== last) : repertoire;
  return choices[Math.floor(Math.random() * choices.length)] ?? "look";
}

function anticMood(status: CompanionState["status"]): AnticMood {
  switch (status) {
    case "working":
      return "working";
    case "starting":
    case "unavailable":
      return "sleeping";
    case "failed":
      return "blocked";
    default:
      return "idle";
  }
}

interface CompanionProps {
  /** What would otherwise have been a corner toast. Presented from wherever
   *  the companion is instead — see the note in App. */
  notices: AttentionItem[];
  onDismissNotice: (id: string) => void;
  onFollowNotice: (item: AttentionItem) => void;
  /** An action the companion is blocked on. */
  proposal: CompanionProposal | null;
  onAnswerProposal: (accepted: boolean) => void;
  /** Open Settings where an agent CLI can be installed. */
  onInstallCli: () => void;
  /** Start the session again after it died. */
  onRetry: () => void;
}

function useViewport() {
  const [view, setView] = useState(() => ({
    width: typeof window === "undefined" ? 1440 : window.innerWidth,
    height: typeof window === "undefined" ? 900 : window.innerHeight,
  }));
  useEffect(() => {
    const onResize = () =>
      setView({ width: window.innerWidth, height: window.innerHeight });
    window.addEventListener("resize", onResize);
    return () => window.removeEventListener("resize", onResize);
  }, []);
  return view;
}

function useSpot(): [CompanionSpot, (next: CompanionSpot) => void] {
  const stored = useSyncExternalStore(
    (cb) => {
      window.addEventListener(SETTINGS_CHANGE_EVENT, cb);
      return () => window.removeEventListener(SETTINGS_CHANGE_EVENT, cb);
    },
    () => getSettings().companionSpot,
    () => DEFAULT_SPOT,
  );
  const save = useCallback(
    (next: CompanionSpot) => updateSettings({ companionSpot: clampSpot(next) }),
    [],
  );
  return [clampSpot(stored), save];
}

/** The face. The companion wears what it is doing, and — when something is
 *  waiting — what the notice needs, because the notice is being delivered *by*
 *  it and a cheerful idle face over a failure reads as a bug. */
function faceFor(
  state: CompanionState,
  notice: AttentionItem | undefined,
  waiting: boolean,
): AshState {
  // Waiting on an answer outranks everything: the agent is blocked, and a
  // thinking face over a question that needs answering is the one state that
  // actively misleads.
  if (waiting) return "needs";
  if (notice) return ashStateFor(notice);
  switch (state.status) {
    case "working":
      return "thinking";
    case "failed":
      return "blocked";
    // Asleep rather than blocked: with no agent CLI installed there is nothing
    // wrong, it simply has nothing to think with yet. Still on screen — going
    // invisible would leave the user with no way to find out what it needs.
    case "unavailable":
    case "starting":
      return "sleeping";
    default:
      return "idle";
  }
}

export function Companion({
  notices,
  onDismissNotice,
  onFollowNotice,
  proposal,
  onAnswerProposal,
  onInstallCli,
  onRetry,
}: CompanionProps) {
  const state = useSyncExternalStore(subscribeCompanion, companionState, () => companionState());
  // Whether a native browser view is claiming the pane. One subscription to the
  // one channel (activeView.ts) — not a measurement taken here, and not a timer
  // of its own: a mascot parked over a child webview does not float above it,
  // it makes the host blank the page to keep the mascot readable.
  const browserInFront = useNativeSurface();
  const view = useViewport();
  const [spot, saveSpot] = useSpot();
  const [open, setOpen] = useState(false);
  // Kept across open/close on purpose: someone who grew the panel to read a long
  // answer wants the next one that size too, and re-clicking the control every
  // time it is summoned is exactly the cost the control was added to remove.
  const [expanded, setExpanded] = useState(false);
  // Live position while dragging: settings are only written on release, so a
  // drag does not put a localStorage write on every pointermove.
  const [dragSpot, setDragSpot] = useState<CompanionSpot | null>(null);
  const [antic, setAntic] = useState<CompanionAntic | null>(null);
  const lastAntic = useRef<CompanionAntic | null>(null);
  const drag = useRef<{ dx: number; dy: number; moved: boolean } | null>(null);
  // Read in the pointer handler, which is memoised on inputs that must not
  // include a proposal arriving mid-drag.
  const proposalRef = useRef<CompanionProposal | null>(null);
  proposalRef.current = proposal;
  const name = companionName();

  const at = spotToPixels(dragSpot ?? spot, view, MASCOT);
  const size = useMemo(
    () => panelSize(expanded, view, GAP),
    [expanded, view.width, view.height], // eslint-disable-line react-hooks/exhaustive-deps
  );
  const panel = useMemo(
    () =>
      panelPlacement(at, view, {
        mascot: MASCOT,
        panelWidth: size.width,
        panelHeight: size.height,
        gap: GAP,
      }),
    [at.left, at.top, view.width, view.height, size.width, size.height], // eslint-disable-line react-hooks/exhaustive-deps
  );

  // The notice being shown. One at a time, newest first: the companion is a
  // 54px mark, not a stack, and three cards fanned out from it would cover the
  // work. The rest stay in the notification centre, which is where a queue
  // belongs.
  const notice = notices[notices.length - 1];

  // A small, occasional bit of life rather than another continuous loop. Each
  // lifecycle gets its own repertoire, while conversation and attention still
  // outrank decoration and a background or reduced-motion window stays still.
  const mood = anticMood(state.status);
  const canPlay =
    !open &&
    !dragSpot &&
    !notice &&
    !proposal &&
    !browserInFront;
  useEffect(() => {
    // A lifecycle change must remove the old repertoire immediately. Its end
    // timer belongs to the previous effect and is cancelled during cleanup.
    setAntic(null);
    if (!canPlay) {
      return;
    }
    let startTimer = 0;
    let endTimer = 0;
    const schedule = () => {
      startTimer = window.setTimeout(play, ANTIC_DELAY_MIN + Math.random() * ANTIC_DELAY_RANGE);
    };
    const play = () => {
      const reduceMotion =
        typeof window.matchMedia === "function" &&
        window.matchMedia("(prefers-reduced-motion: reduce)").matches;
      if (document.hidden || reduceMotion) {
        schedule();
        return;
      }
      const next = nextAntic(mood, lastAntic.current);
      lastAntic.current = next;
      setAntic(next);
      endTimer = window.setTimeout(() => {
        setAntic(null);
        schedule();
      }, ANTIC_DURATION);
    };
    schedule();
    return () => {
      window.clearTimeout(startTimer);
      window.clearTimeout(endTimer);
    };
  }, [canPlay, mood]);

  // The card is not the panel, and placing it with the panel's geometry meant
  // the panel's 380px bottom clamp: with the companion parked near the bottom
  // edge — where it starts — the card was pushed a third of the window above
  // the mascot supposedly saying it, floating unattached in the middle of the
  // work. It gets its own placement, off its own height.
  //
  // Measured rather than assumed, because the height is genuinely variable: a
  // title that wraps to four lines is three times a one-liner, and the height's
  // only job here is to keep the card's bottom on screen.
  const [noticeHeight, setNoticeHeight] = useState(NOTICE_HEIGHT);
  const noticeAt = useMemo(
    () =>
      panelPlacement(at, view, {
        mascot: MASCOT,
        panelWidth: PANEL_WIDTH,
        panelHeight: noticeHeight,
        gap: GAP,
      }),
    [at.left, at.top, view.width, view.height, noticeHeight], // eslint-disable-line react-hooks/exhaustive-deps
  );

  const onPointerDown = useCallback(
    (e: React.PointerEvent) => {
      // Left button only — a right click is the context menu everywhere else.
      if (e.button !== 0) return;
      (e.target as Element).setPointerCapture?.(e.pointerId);
      drag.current = { dx: e.clientX - at.left, dy: e.clientY - at.top, moved: false };
    },
    [at.left, at.top],
  );

  const onPointerMove = useCallback(
    (e: React.PointerEvent) => {
      const d = drag.current;
      if (!d) return;
      const left = e.clientX - d.dx;
      const top = e.clientY - d.dy;
      if (
        !d.moved &&
        Math.abs(left - at.left) < DRAG_SLOP &&
        Math.abs(top - at.top) < DRAG_SLOP
      ) {
        return;
      }
      d.moved = true;
      setDragSpot(pixelsToSpot(left, top, view, MASCOT));
    },
    [at.left, at.top, view],
  );

  const onPointerUp = useCallback(
    (e: React.PointerEvent) => {
      const d = drag.current;
      drag.current = null;
      (e.target as Element).releasePointerCapture?.(e.pointerId);
      if (!d) return;
      if (d.moved) {
        // Computed from this event rather than read from `dragSpot`, which is
        // state and therefore one render behind. A flick fast enough that the
        // last move and the release land in the same frame would otherwise
        // save where the drag *started*, and the companion would snap back —
        // rare, unreproducible by hand, and exactly the kind of thing that
        // gets filed as "it sometimes forgets where I put it".
        saveSpot(pixelsToSpot(e.clientX - d.dx, e.clientY - d.dy, view, MASCOT));
        setDragSpot(null);
        return;
      }
      // A click with a notice showing follows the notice rather than opening
      // the chat: the companion just told them something, and the obvious
      // meaning of clicking it is "take me there". A pending proposal beats
      // that — the panel holding the question is where the click should land.
      if (proposalRef.current) setOpen(true);
      else if (notice) onFollowNotice(notice);
      else setOpen((v) => !v);
    },
    [saveSpot, view, notice, onFollowNotice],
  );

  // A proposal opens the panel on its own. The companion is blocked on the
  // answer, and a question asked into a closed panel is a companion that
  // appears to have silently stopped working.
  useEffect(() => {
    if (proposal) setOpen(true);
  }, [proposal]);

  // The keyboard summons it (companion.ts raises this when the chord fires).
  // A toggle rather than an open: the same key that fetches it puts it away,
  // which is what makes it usable as a glance. Never closes on a pending
  // proposal, for the same reason Esc doesn't — the question would still be
  // outstanding with nowhere to answer it.
  useEffect(() => {
    const summon = () => setOpen((v) => (proposalRef.current ? true : !v));
    window.addEventListener(COMPANION_SUMMON_EVENT, summon);
    return () => window.removeEventListener(COMPANION_SUMMON_EVENT, summon);
  }, []);

  // Esc closes the panel, matching every other overlay in the app. Never while
  // a proposal is up: dismissing the surface is not answering the question, and
  // the agent would still be waiting.
  //
  // On the overlay stack, so the press that closes the chat is not also an
  // interrupt for the agent in the terminal. Not a blocking layer: the chat is
  // a panel people keep open while typing in the terminal.
  useEscape(() => setOpen(false), open && !proposal, { blocksTerminal: false });

  const dragging = Boolean(dragSpot);

  // Nothing at all while a browser tab is in front — not hidden with CSS,
  // which would still leave a painted box for the host's occlusion walk to
  // find and answer by blanking the page. The notice and the chat go with it;
  // they hang off the mascot, and a card floating where the mascot isn't would
  // blank the page on its own.
  if (browserInFront) return null;

  return (
    <>
      <div
        className={`companion${dragging ? " companion-dragging" : ""}${antic ? ` companion-antic-${antic}` : ""}`}
        style={{ left: at.left, top: at.top, width: MASCOT, height: MASCOT }}
        onPointerDown={onPointerDown}
        onPointerMove={onPointerMove}
        onPointerUp={onPointerUp}
        onPointerCancel={onPointerUp}
        onKeyDown={(e) => {
          if (e.key === "Enter" || e.key === " ") {
            e.preventDefault();
            setOpen((v) => !v);
          }
        }}
        tabIndex={0}
        role="button"
        aria-label={open ? `Close ${name}` : `Ask ${name}`}
        aria-expanded={open}
        title={dragging ? undefined : `Ask ${name}`}
      >
        <Mascot state={faceFor(state, notice, Boolean(proposal))} size={MASCOT} />
      </div>

      {/* The notice, delivered from wherever the companion is standing. Same
          items, same queue, same urgency rules as the corner toast — only the
          messenger changed. */}
      {notice && !dragging && (
        <CompanionNotice
          item={notice}
          at={noticeAt}
          more={notices.length - 1}
          onDismiss={() => onDismissNotice(notice.id)}
          onFollow={() => onFollowNotice(notice)}
          onHeight={setNoticeHeight}
        />
      )}

      {open && !dragging && (
        <CompanionChat
          state={state}
          name={name}
          at={panel}
          width={size.width}
          height={size.height}
          expanded={expanded}
          onToggleExpand={() => setExpanded((v) => !v)}
          proposal={proposal}
          onAnswer={onAnswerProposal}
          onInstall={onInstallCli}
          onRetry={() => {
            // Keep the host callback as the public retry signal, then let the
            // session replay a one-shot turn when it has one to replay.
            onRetry();
            void retryCompanion();
          }}
          onSignIn={() => {
            const cli = AGENT_CLIS.find((c) => c.name === state.cliName);
            if (!cli) return null;
            // The companion runs on this computer. A project terminal in a
            // cloud workspace would sign in the workspace's copy instead, so
            // there the command is shown to run here.
            if (!isWorkspaceHost() && startBrainSignIn(cli)) return null;
            return signInSteps(cli);
          }}
          onCancel={() => void cancelCompanionTurn()}
          onSend={(text, attachments) => void sendToCompanion(text, attachments)}
          onClose={() => setOpen(false)}
          onModel={(id) => void selectCompanionModel(id)}
        />
      )}
    </>
  );
}

function CompanionNotice({
  item,
  at,
  more,
  onDismiss,
  onFollow,
  onHeight,
}: {
  item: AttentionItem;
  at: { left: number; top: number; side: "left" | "right" };
  more: number;
  onDismiss: () => void;
  onFollow: () => void;
  onHeight: (px: number) => void;
}) {
  // The standing accent edge means "outstanding" — a question nobody has
  // answered yet. It used to be drawn for anything that does not fade, which an
  // *error* also satisfies (high urgency, no timer), so a failure wore the
  // question's accent while Ash wore `blocked` red for the same item. That is
  // precisely the disagreement the corner strip removed when it dropped its own
  // stripe. `isOutstanding` is the queue's own predicate; this does not get to
  // invent a second one, and the tone gets its own quiet tint below instead.
  const held = isOutstanding(item);
  const box = useRef<HTMLDivElement>(null);
  // Before paint, so the card is never drawn once at the assumed height and
  // again where it belongs.
  useLayoutEffect(() => {
    const h = box.current?.offsetHeight;
    if (h) onHeight(h);
  }, [item.id, item.title, item.body, item.projectName, onHeight]);
  return (
    <div
      ref={box}
      className={`companion-notice companion-notice-${at.side} companion-notice-${item.tone}${held ? " companion-notice-held" : ""}`}
      style={{ left: at.left, top: at.top, width: PANEL_WIDTH }}
      role="status"
    >
      <button className="companion-notice-body" onClick={onFollow} type="button">
        <span className="companion-notice-title">{item.title}</span>
        {item.body && <span className="companion-notice-text">{item.body}</span>}
        {item.projectName && (
          <span className="companion-notice-where">{item.projectName}</span>
        )}
      </button>
      {more > 0 && <span className="companion-notice-more">+{more}</span>}
      <button
        className="companion-notice-x"
        onClick={onDismiss}
        aria-label="Dismiss"
        type="button"
      >
        ✕
      </button>
    </div>
  );
}
