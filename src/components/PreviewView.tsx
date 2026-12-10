import { PreviewLauncher } from "./PreviewLauncher";
import { activeWorkspace } from "../remoteExecution/workspace";
// The in-app browser: a page, a URL bar, and an annotate mode. In annotate mode
// the injected picker highlights elements in the live page; each click lands
// here as an annotation the user comments on, and the collected feedback goes
// to an agent through the same AgentLaunchButton + PTY-seed path tickets and
// PRs use.
//
// Two engines sit behind the same toolbar (see browserBounds.chooseEngine):
//
//   webview  — a real child webview at the page's real origin, on a persistent
//              profile, so a site you log into stays logged in. It is a native
//              view drawn OVER the window, so this component renders only a
//              placeholder and hands its rect to browserHost, which is what
//              actually positions and hides it.
//   chrome   — the default on this computer: a real headless Chrome
//              (previewHost.ts, preview-host.mjs), one persistent profile per
//              project, streamed onto a canvas (StreamSurface). Cookies are
//              first-party, so logins hold. The person's input takes the page
//              and gives it back when it stops; agent ops run in the host.
//   proxy    — the fallback (no Chrome or Node, or Embedded chosen) and what a
//              workspace uses: an iframe onto a per-origin loopback reverse
//              proxy (preview.rs), with a workspace's server forwarded here
//              (workspace_forward.rs).
//
// Everything below the transport is shared. The same picker script runs in the
// page under both, and answers the same messages; only how those messages
// travel differs — postMessage through the iframe, or an evaluated call
// through browser.rs (see browserTransport.ts).
import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import { open as openFileDialog } from "@tauri-apps/plugin-dialog";
import {
  closePreviewTabSoon,
  keepPreviewTab,
  previewHostState,
  previewOp,
  previewProfile,
  PreviewHostError,
  browserOfferDismissed,
  dismissBrowserOffer,
  installPreviewBrowser,
  previewBrowserState,
  type PreviewInstallerStatus,
  previewStreamUrl,
  retryPreviewHost,
  startPreviewHost,
  subscribePreviewHost,
} from "../previewHost";
import {
  StreamSurface,
  type StreamSurfaceHandle,
} from "../remoteExecution/StreamSurface";
import type { PreviewStreamFileChooser } from "../remoteExecution/browserStream";
import { type BrowserTransport } from "../browserTransport";
import {
  browserPageChanged,
  browserViewChanged,
  forgetBrowserView,
  refreshBrowserViews,
  registerBrowserView,
  setBrowserViewWanted,
  themeRgb,
  useBrowserEngine,
  useBrowserPane,
} from "../browserHost";
import { previewEngine } from "../previewEngine";
import { transportFor } from "../browserTransport";
import * as ipc from "../ipc";
import {
  forgetTabThumb,
  overlayOpen,
  setTabThumb,
  THUMB_CAPTURE_W,
  THUMB_EVERY_MS,
  THUMB_FIRST_MS,
} from "../tabThumbs";
import {
  previewFeedbackContext,
  previewShotContext,
  serverForUrl,
  type PreviewAnnotation,
  type PreviewServer,
  type PreviewShot,
} from "../preview";
import {
  CAPTURE_MODES,
  captureModeLabel,
  cropCapture,
  planAgentShot,
  thumbnail,
  type CaptureMode,
  type CaptureRect,
} from "../pageCapture";
import { getSettings, subscribeSettings, updateSettings } from "../settings";
import { registerBrowserTarget } from "../previewAgent";
import {
  publishVibePreviewContext,
  removeVibePreviewContext,
} from "../vibePreviewContext";
import { AgentLaunchButton, type LaunchPlacement } from "./AgentLaunchButton";
import { ContextMenu, useContextMenu } from "./ContextMenu";
import { CameraIcon } from "./icons";
import type { AgentTarget } from "./TicketsPanel";
import { Button } from "./ui";
import { OpenInBrowserButton } from "./OpenInBrowserButton";

/** A trusted press landed inside a previewed page, forwarded out of it by the
 *  injected picker. The page's own events never reach this window under either
 *  engine, so this is the only way the rest of the app hears about them. */
export const BROWSER_INPUT_EVENT = "canopy:browser-input";

/** What we ask the platform for, before cropping and storing. Bigger than
 *  MAX_STORED_WIDTH on purpose — see shootPane. */
const SHOOT_WIDTH = 2400;

interface PreviewViewProps {
  /** The owning SubTab's id — how agent browser ops address this view. */
  tabId: string;
  /** Which project this page is being previewed for. The proxy origin is scoped
   *  to it, so two projects previewing the same target never share cookies. */
  projectId: string;
  url: string;
  annotations: PreviewAnnotation[];
  /** Screenshots taken of this page, awaiting a note and a destination. */
  shots: PreviewShot[];
  /** Hidden without clearing; owned by the tab so it survives switching away. */
  feedbackPanelHidden?: boolean;
  /** Where captured PNGs are written — the serving component's directory when
   *  the page is linked to one, else the project root. An agent reads them back
   *  by path, so they have to land somewhere it can reach. */
  dir: string;
  /** Whether this tab is the one in front of an open project. Under the proxy
   *  this only tunes the agent-cursor choreography; under the webview engine it
   *  is what puts the native view on screen at all. */
  visible: boolean;
  /** Build mode speaks in outcomes and opens the configured preview itself;
   * Engineer mode keeps the explicit server picker for manual browser tabs. */
  buildMode?: boolean;
  /** A passive PiP is pulling frames from this page. This also creates a native
   *  browser that has never been shown full-size, so an attention-free agent can
   *  work without first taking over the user's tab. */
  streaming?: boolean;
  /** Persist navigation / annotation changes onto the tab, so they survive a
   *  switch away and back (the view itself unmounts like every doc tab). */
  onPatch: (patch: {
    url?: string;
    annotations?: PreviewAnnotation[];
    shots?: PreviewShot[];
    recipientPtyId?: number;
    feedbackPanelHidden?: boolean;
  }) => void;
  /** Servers detected listening in this project's terminals, each tied to its
   *  component — what the empty tab offers, and what links a URL to a codebase. */
  servers: PreviewServer[];
  agentTargets: AgentTarget[];
  /** Best live recipient: explicit sticky choice, preview initiator, or the
   *  agent working in the component that serves this page. */
  primaryTarget?: AgentTarget;
  installed: Record<string, boolean>;
  placement?: LaunchPlacement;
  onSendToAgent: (target: AgentTarget, text: string) => void;
  /** `cwd` is the serving component's directory when the URL is linked to one. */
  onStartNew: (
    agentId: string,
    text: string,
    cwd: string | null,
  ) => Promise<boolean>;
  /** Run a one-off task on this brief, now. The preview knows which component
   *  serves the page, so there is nothing left to ask: opening a composer
   *  pre-filled with the brief and a directory the tab already knows made the
   *  user confirm our own answer. */
  onRunOneOff: (brief: string, dir: string) => void;
  onNotice: (msg: string) => void;
}

const originOf = (url: string): string | null => {
  try {
    return new URL(url).origin;
  } catch {
    return null;
  }
};

/** Everything after the origin — path + query + hash. */
const restOf = (url: string): string => {
  try {
    const u = new URL(url);
    return `${u.pathname}${u.search}${u.hash}` || "/";
  } catch {
    return "/";
  }
};

const normalize = (raw: string): string | null => {
  const t = raw.trim();
  if (!t) return null;
  const withScheme = /^[a-z]+:\/\//i.test(t) ? t : `http://${t}`;
  return originOf(withScheme) ? withScheme : null;
};

export function PreviewView({
  tabId,
  projectId,
  url,
  annotations,
  shots,
  feedbackPanelHidden = false,
  dir,
  visible,
  buildMode = false,
  streaming = false,
  onPatch,
  servers,
  agentTargets,
  primaryTarget,
  installed,
  placement,
  onSendToAgent,
  onStartNew,
  onRunOneOff,
  onNotice,
}: PreviewViewProps) {
  const chosenEngine = useBrowserEngine();
  // Build floats its composer over the page, and that decides the engine — it is
  // not a preference here.
  //
  // A native webview is composited above the window: nothing in the DOM can be
  // painted on top of it. browserHost's only answer is to hide the whole view
  // the moment any element overlaps it (browserOcclusion.occludes — "covers any
  // part of the view"), so the small glass island at the bottom blanked the
  // entire preview, and because the island is present from the first render the
  // view never painted a frame to fall back to. The person was shown a black
  // rectangle where their app should be.
  //
  // The proxy engine is an iframe — ordinary DOM the island can genuinely float
  // over while the page stays live and interactive. It was not safe to force
  // until the proxy's origin became project-scoped and stable, because its
  // cookies were host-shared and its port ephemeral; that is what preview.rs
  // now provides.
  const remoteWorkspace = activeWorkspace();
  const previewChrome = useSyncExternalStore(
    subscribeSettings,
    () => getSettings().previewChrome,
  );
  // The Chrome engine runs on this computer only. A workspace keeps the proxy
  // until its forwarded ports are mapped for Chrome (workspace_forward.rs).
  const wantChrome = !remoteWorkspace && previewChrome;
  const hostState = useSyncExternalStore(subscribePreviewHost, previewHostState);
  // Started on demand, and again if the host went away (forget() publishes "starting").
  useEffect(() => {
    if (wantChrome && hostState.status === "starting") void startPreviewHost().catch(() => {});
  }, [wantChrome, hostState.status]);
  /** This tab's page would not open in Chrome (a locked profile, a launch failure). */
  const [tabError, setTabError] = useState<string | null>(null);
  /** Remounts the stream after the host closed the tab (a crash, Sign out, window.close()). */
  const [streamAttempt, setStreamAttempt] = useState(0);
  const chromeFailed = wantChrome ? (hostState.status === "failed" ? hostState.error : tabError) : null;
  // No Chrome-family browser on this computer: the host runs, and the strip
  // offers Chromium (previewHost.ts). The embedded browser serves meanwhile.
  const browser = useSyncExternalStore(subscribePreviewHost, previewBrowserState);
  const offerDismissed = useSyncExternalStore(subscribePreviewHost, browserOfferDismissed);
  const needsBrowser = wantChrome && hostState.status === "ready" && browser?.executable === "";
  const proxyOrWebview = previewEngine({ remote: !!remoteWorkspace, buildMode, chosen: chosenEngine });
  const engine: "webview" | "proxy" | "chrome" | null =
    wantChrome && !chromeFailed && !needsBrowser ? (hostState.status === "ready" ? "chrome" : null) : proxyOrWebview;
  const native = engine === "webview";
  const chrome = engine === "chrome";
  const profile = previewProfile(projectId);
  const surfaceRef = useRef<StreamSurfaceHandle | null>(null);
  const popupRef = useRef<StreamSurfaceHandle | null>(null);
  /** A sign-in popup the page opened, shown in this pane until it closes. */
  const [popup, setPopup] = useState<{ tabId: string; url: string } | null>(null);
  // What the placeholder stands in with while the native view is out of the
  // way: a still of the page, or the app's own background — never a white hole.
  const pane = useBrowserPane(tabId, native);

  const [proxy, setProxy] = useState<ipc.PreviewInfo | null>(null);
  const [frameSrc, setFrameSrc] = useState<string | null>(null);
  const [draft, setDraft] = useState(url);
  const [picking, setPicking] = useState(false);
  const [proxyError, setProxyError] = useState<string | null>(null);
  const [proxyAttempt, setProxyAttempt] = useState(0);
  const proxyFailures = useRef(0);
  const [capturing, setCapturing] = useState(false);
  // The mode the plain click uses, remembered across sessions. Held in state as
  // well as settings so the menu's "default" hint updates without a reload.
  const [captureMode, setCaptureMode] = useState<CaptureMode>(
    () => getSettings().previewCaptureMode,
  );
  const iframeRef = useRef<HTMLIFrameElement>(null);
  const hostRef = useRef<HTMLDivElement>(null);
  const draftFocused = useRef(false);

  const annotationsRef = useRef(annotations);
  annotationsRef.current = annotations;
  const proxyRef = useRef(proxy);
  proxyRef.current = proxy;
  const urlRef = useRef(url);
  urlRef.current = url;
  const pickingRef = useRef(picking);
  pickingRef.current = picking;
  const shotsRef = useRef(shots);
  shotsRef.current = shots;
  const visibleRef = useRef(visible);
  visibleRef.current = visible;
  const streamingRef = useRef(streaming);
  streamingRef.current = streaming;
  // ProjectView hands down a fresh arrow every render, so an effect that
  // depends on it re-subscribes constantly — and a Tauri listener is registered
  // asynchronously, so each churn leaves a window with nothing listening. A
  // navigation event lost in one of those windows used to strand the freeze
  // frame forever; now nothing that matters depends on this identity.
  const onPatchRef = useRef(onPatch);
  onPatchRef.current = onPatch;
  // Same story, same owner: `onNotice` is a fresh arrow too, and it was the
  // last thing keeping `navigate` — and through it `handleMessage` and the
  // listeners that close over them — changing identity on every render.
  const onNoticeRef = useRef(onNotice);
  onNoticeRef.current = onNotice;
  // Read inside callbacks that must not re-create on every engine probe.
  const engineRef = useRef(engine);
  engineRef.current = engine;
  const nativeRef = useRef(native);
  nativeRef.current = native;
  const chromeRef = useRef(chrome);
  chromeRef.current = chrome;
  /** The page is at its real origin (no proxy address to map back). */
  const realOrigin = useCallback(
    () => nativeRef.current || chromeRef.current,
    [],
  );
  const profileRef = useRef(profile);
  profileRef.current = profile;
  // The Chrome engine's wire is the stream: navigation and picker commands go
  // to the page as viewer input, so they take the page like a person's click.
  const chromeTransport = useMemo<BrowserTransport>(
    () => ({
      navigate: async (id, target, action) => {
        const input = target
          ? ({ type: "navigate", url: target } as const)
          : action === "back" || action === "forward"
            ? ({ type: "history", delta: action === "back" ? -1 : 1 } as const)
            : ({ type: "reload" } as const);
        if (surfaceRef.current?.send(input)) return;
        // Not connected (hidden tab): the host navigates it directly.
        await previewOp(
          id,
          "navigate",
          target ? { url: target } : { action: action ?? "reload" },
          {
            url: urlRef.current,
            profile: profileRef.current,
          },
        );
      },
      runOp: async () => null,
      command: async (_id, message) => {
        surfaceRef.current?.send({ type: "picker", message });
      },
      here: async () => ({ url: urlRef.current, title: "" }),
      close: async (id) => closePreviewTabSoon(id),
    }),
    [],
  );
  // How picker messages and ops travel on this engine. Null under the proxy
  // (and while the engine is still being probed): the page is our own iframe,
  // and postMessage is the wire.
  const transport =
    engine === null
      ? null
      : engine === "chrome"
        ? chromeTransport
        : transportFor(engine);
  const transportRef = useRef(transport);
  transportRef.current = transport;

  const origin = originOf(url);

  const post = useCallback((msg: Record<string, unknown>) => {
    const t = transportRef.current;
    if (t) void t.command(tabId, msg).catch(() => {});
    else iframeRef.current?.contentWindow?.postMessage(msg, "*");
  }, [tabId]);

  // ---------- proxy engine: one proxy per origin ----------
  // (Re)acquired when the tab's origin changes. The proxy is shared and cheap,
  // so it's left running on unmount — the tab may come right back, and app exit
  // sweeps them all. Gated on the engine being decided, not just non-native,
  // so a proxy is never started for a page another engine is about to open.
  useEffect(() => {
    if (engine !== "proxy" || !origin) return;
    let stale = false;
    setProxyError(null);
    ipc
      .previewStart(projectId, origin)
      .then((p) => {
        if (stale) return;
        proxyFailures.current = 0;
        setProxy(p);
        setFrameSrc(`http://${p.host}:${p.port}${restOf(urlRef.current)}`);
      })
      .catch((err) => {
        if (stale) return;
        proxyFailures.current++;
        setProxyError(String(err));
      });
    return () => {
      stale = true;
    };
  }, [engine, origin, proxyAttempt]);

  // A workspace that is waking or reconnecting refuses a start for a moment.
  // Keep asking while the tab is in view, so that recovers without a click.
  useEffect(() => {
    if (engine !== "proxy" || !proxyError || !visible) return;
    const timer = window.setTimeout(
      () => setProxyAttempt((n) => n + 1),
      Math.min(500 * 2 ** Math.min(proxyFailures.current, 5), 10_000),
    );
    return () => window.clearTimeout(timer);
  }, [engine, proxyError, visible, proxyAttempt]);

  // ---------- chrome engine: the host's tab lives as long as this tab ----------
  // Closed a little after unmount, so a remount (a project switch, a pane
  // move) finds its page, history and session storage where it left them.
  useEffect(() => {
    if (!chrome) return;
    keepPreviewTab(tabId);
    return () => closePreviewTabSoon(tabId);
  }, [chrome, tabId]);

  // ---------- webview engine: the native view's lifecycle ----------
  // The placeholder's rect is measured by browserHost on demand rather than
  // pushed from here — a pane drag moves this div without re-rendering it.
  useEffect(() => {
    if (!native) return;
    registerBrowserView(tabId, () => hostRef.current);
    return () => {
      forgetBrowserView(tabId);
      void ipc.browserClose(tabId);
    };
  }, [native, tabId]);

  useEffect(() => {
    if (!native) return;
    setBrowserViewWanted(tabId, visible && !!url);
  }, [native, tabId, visible, url]);

  // The page is created the first time its tab is actually shown, not when the
  // tab opens: a session restored from hibernation can hold a dozen preview
  // tabs, and a dozen webviews loading at once is not a startup. The
  // placeholder often has no size on the render that reveals it, so the
  // observer — not the effect — is what finally triggers this.
  const opened = useRef(false);
  const ensureOpen = useRef<() => void>(() => {});
  ensureOpen.current = () => {
    if (
      !nativeRef.current ||
      opened.current ||
      (!visibleRef.current && !streamingRef.current) ||
      !urlRef.current
    ) return;
    const measured = hostRef.current?.getBoundingClientRect();
    const r = measured && measured.width >= 2 && measured.height >= 2
      ? measured
      : streamingRef.current
        ? { x: 0, y: 0, width: 1280, height: 720 }
        : null;
    if (!r) return;
    const target = urlRef.current;
    opened.current = true;
    void ipc.browserOpen(
      tabId,
      target,
      r.x,
      r.y,
      r.width,
      r.height,
      themeRgb(),
      visibleRef.current,
    ).then(
      () => refreshBrowserViews(),
      (err) => {
        opened.current = false;
        onNotice(`Couldn't open ${target}: ${String(err)}`);
      },
    );
  };

  useEffect(() => {
    if (!native) {
      opened.current = false;
      return;
    }
    const el = hostRef.current;
    if (!el) return;
    const ro = new ResizeObserver(() => ensureOpen.current());
    ro.observe(el);
    ensureOpen.current();
    return () => ro.disconnect();
  }, [native, tabId]);

  useEffect(() => {
    ensureOpen.current();
  }, [native, url, visible, streaming]);

  // ---------- agent browser control ----------
  // Ops arrive from the MCP bridge via ProjectView (see previewAgent.ts) and
  // are answered through ipc.browserResult, which releases the agent's held
  // HTTP request. In-page ops go to the picker as {canopy:"agent"} messages and
  // come back as {canopy:"agent-result"} — by postMessage under the proxy, by
  // an evaluated call and a drained outbox under the webview engine. A page
  // that's still loading swallows either, so unanswered ops are re-sent when
  // the (new) document announces ready.
  const pendingOps = useRef(new Map<number, { op: ipc.AgentBrowserOp; timer: number }>());
  const navWaiters = useRef<{ id: number; timer: number }[]>([]);
  const [viewport, setViewport] = useState<{ width: number; height: number } | null>(null);
  /** The in-flight "drag a region" ask, settled by the page's answer. */
  const regionWaiter = useRef<{
    resolve: (r: CaptureRect | null) => void;
    timer: number;
  } | null>(null);

  /** Whether this preview is actually painted right now. Under the proxy a
   *  background tab stays laid out — that's what keeps snapshot and click
   *  honest — but it isn't on screen, so the page's cursor choreography is
   *  playing to nobody. Under the webview engine an unpainted view is genuinely
   *  hidden, and `visible` is the whole truth. */
  const painted = useCallback(() => {
    if (nativeRef.current || chromeRef.current) return visibleRef.current;
    return (
      iframeRef.current?.checkVisibility?.({
        visibilityProperty: true,
        opacityProperty: true,
      }) ?? true
    );
  }, []);

  // Where the keyboard was before an unwatched op ran. A click or a type ends
  // with the page focusing the element it acted on, and focus inside an iframe
  // is focus taken from whatever the user was typing in. Recorded before the op
  // and given back after it — only if the iframe really did take it. The
  // webview engine can't steal it: a hidden native view takes no focus.
  const focusBefore = useRef<HTMLElement | null>(null);

  const restoreFocus = useCallback(() => {
    const back = focusBefore.current;
    focusBefore.current = null;
    if (!back || !back.isConnected) return;
    if (document.activeElement !== iframeRef.current) return;
    back.focus();
  }, []);

  /** The previewed page's real URL for a proxied one the iframe reports. Under
   *  the webview engine the page lives at its real origin, so what it reports
   *  is already the truth. */
  const unproxied = useCallback((pageUrl: string): string | null => {
    if (realOrigin()) return pageUrl;
    const p = proxyRef.current;
    if (!p) return null;
    try {
      const u = new URL(pageUrl);
      if (u.host !== `${p.host}:${p.port}`) return null;
      return `${p.origin}${u.pathname}${u.search}${u.hash}`;
    } catch {
      return null;
    }
  }, [realOrigin]);
  const unproxiedRef = useRef(unproxied);
  unproxiedRef.current = unproxied;

  /** Answer one op, mapping the page's own idea of its address back to the real
   *  one. Under the proxy the page knows itself as <project-host>:<port>, and agents
   *  must never be told that is where the server lives. */
  const answer = useCallback(
    (id: number, ok: boolean, data: unknown) => {
      let out = data;
      if (!realOrigin() && out && typeof out === "object") {
        const d = out as { url?: unknown };
        if (typeof d.url === "string") out = { ...d, url: unproxiedRef.current(d.url) ?? d.url };
      }
      // An agent that clicked or typed has changed what the page looks like, so
      // the frame held for the next overlay is of a page that no longer exists.
      if (nativeRef.current) browserPageChanged(tabId);
      void ipc.browserResult(id, ok, out);
    },
    [realOrigin, tabId],
  );

  const postAgentOp = useCallback(
    (op: ipc.AgentBrowserOp) => {
      const bg = !painted();
      // Only the proxy's iframe can steal focus — the webview engine's page
      // lives outside this window's focus tree entirely.
      if (bg && !nativeRef.current) {
        const active = document.activeElement;
        focusBefore.current =
          active instanceof HTMLElement && active !== iframeRef.current ? active : null;
      }
      const message = {
        canopy: "agent",
        id: op.id,
        op: op.op,
        // Unwatched: the page skips the animated cursor and answers at once.
        bg,
        ref: op.ref ?? undefined,
        selector: op.selector ?? undefined,
        text: op.text ?? undefined,
        label: op.label ?? undefined,
        submit: op.submit ?? undefined,
        append: op.append ?? undefined,
        code: op.code ?? undefined,
        lines: op.lines ?? undefined,
        clear: op.clear ?? undefined,
        max: op.max ?? undefined,
      };
      const t = transportRef.current;
      if (!t) {
        iframeRef.current?.contentWindow?.postMessage(message, "*");
        return;
      }
      // The read-only ops finish inside the call and come straight back;
      // anything cursor-led answers later, through the drained outbox.
      void t.runOp(tabId, message).then(
        (ack) => {
          if (!ack) {
            const p = pendingOps.current.get(op.id);
            if (!p) return;
            clearTimeout(p.timer);
            pendingOps.current.delete(op.id);
            answer(
              op.id,
              false,
              "The page isn't ready to be driven yet — it may still be loading. Try canopy_browser_snapshot again in a moment.",
            );
            return;
          }
          if (!ack.done) return;
          const p = pendingOps.current.get(op.id);
          if (!p) return;
          clearTimeout(p.timer);
          pendingOps.current.delete(op.id);
          answer(op.id, !!ack.ok, ack.data);
        },
        (err) => {
          const p = pendingOps.current.get(op.id);
          if (!p) return;
          clearTimeout(p.timer);
          pendingOps.current.delete(op.id);
          answer(op.id, false, String(err));
        },
      );
    },
    [answer, painted, tabId],
  );

  const navigate = useCallback(
    (raw: string) => {
      const target = normalize(raw);
      if (!target) {
        onNoticeRef.current(`Not a URL: ${raw}`);
        return;
      }
      setDraft(target);
      onPatchRef.current({ url: target });
      const t = transportRef.current;
      if (t) {
        if (opened.current || chromeRef.current) void t.navigate(tabId, target, null).catch(() => {});
        // Not open yet: the create effect picks the new URL up when the tab is
        // next shown, which is the same moment it would have loaded anyway.
        return;
      }
      const p = proxyRef.current;
      if (p && p.origin === originOf(target)) {
        setFrameSrc(`http://${p.host}:${p.port}${restOf(target)}`);
      }
      // A different origin re-runs the proxy effect via the `origin` dep.
    },
    [tabId, post],
  );

  /** Consecutive off-origin redirects followed, so a redirect loop between two
   *  hosts can't drive the tab forever. Reset by any page that loads. Proxy
   *  only: a real webview follows its own redirects, as a browser should. */
  const redirects = useRef(0);

  /** One picker message, whichever transport carried it. */
  const handleMessage = useCallback(
    (d: Record<string, unknown>) => {
      if (!d || typeof d !== "object" || !("canopy" in d)) return;
      if (d.canopy === "retarget" && typeof d.url === "string") {
        // The page redirected off the proxied origin — most often a public host
        // bumping http to https. The proxy can't serve another origin, so it
        // handed us the destination: re-point the tab, which starts a proxy for
        // the new origin and keeps the page annotatable and drivable. Bounded,
        // because two hosts redirecting to each other would otherwise loop.
        if (redirects.current++ < 5) navigate(d.url);
        else
          onNoticeRef.current(
            `${d.url} keeps redirecting — the preview stopped following it.`,
          );
        return;
      }
      if (d.canopy === "input") {
        // Someone pressed inside the page. The press happened outside this
        // window's event tree — a native child view, or a cross-origin frame —
        // so re-emit it here as the plain fact it is: a click landed in the
        // app, on the browser. Whoever dismisses on clicks elsewhere (the side
        // panel) can then treat the browser like any other surface instead of
        // a hole in the window that clicks fall into.
        window.dispatchEvent(new CustomEvent(BROWSER_INPUT_EVENT));
        return;
      }
      if (d.canopy === "ready") {
        // A document that loads ends the redirect chain.
        redirects.current = 0;
        // Fresh document (first load or in-page navigation): restore mode and
        // the badges for annotations the tab still holds.
        post({ canopy: "mode", on: pickingRef.current });
        post({
          canopy: "sync",
          marks: annotationsRef.current.map((a) => ({ n: a.n, selector: a.selector })),
        });
        // A new document dropped any in-flight agent ops with it.
        for (const p of pendingOps.current.values()) postAgentOp(p.op);
      }
      if (d.canopy === "ready" || d.canopy === "nav") {
        const real = typeof d.url === "string" ? unproxied(d.url) : null;
        if (real && real !== urlRef.current) {
          onPatchRef.current({ url: real });
          if (!draftFocused.current) setDraft(real);
        }
        const arrived = navWaiters.current;
        navWaiters.current = [];
        for (const w of arrived) {
          clearTimeout(w.timer);
          void ipc.browserResult(w.id, true, {
            url: real ?? urlRef.current,
            title: typeof d.title === "string" ? d.title : "",
          });
        }
      } else if (d.canopy === "agent-result") {
        const id = Number(d.id);
        const p = pendingOps.current.get(id);
        if (p) {
          clearTimeout(p.timer);
          pendingOps.current.delete(id);
          restoreFocus();
          answer(id, !!d.ok, d.data);
        }
      } else if (d.canopy === "region-done" || d.canopy === "region-cancel") {
        // The drag finished (or Escape did). Either way the overlay is already
        // gone in the page; here we only settle the promise capture() is on.
        const w = regionWaiter.current;
        if (!w) return;
        regionWaiter.current = null;
        clearTimeout(w.timer);
        w.resolve(d.canopy === "region-done" ? (d.rect as CaptureRect) : null);
      } else if (d.canopy === "annotation" && d.payload) {
        const payload = d.payload as Omit<PreviewAnnotation, "comment" | "n">;
        const next: PreviewAnnotation = {
          ...payload,
          pageUrl: unproxied(payload.pageUrl) ?? urlRef.current,
          n: annotationsRef.current.length + 1,
          comment: "",
        };
        onPatchRef.current({
          annotations: [...annotationsRef.current, next],
          feedbackPanelHidden: buildMode,
        });
      }
    },
    // Every entry here is now identity-stable, so this callback is too — which
    // is what stops the listener effects below re-registering per render.
    [answer, buildMode, navigate, post, postAgentOp, restoreFocus, unproxied],
  );

  // The picker inside a proxied page talks postMessage; accept only messages
  // from our own iframe's window.
  useEffect(() => {
    if (engine !== "proxy") return;
    const onMessage = (e: MessageEvent) => {
      if (e.source !== iframeRef.current?.contentWindow) return;
      handleMessage(e.data);
    };
    window.addEventListener("message", onMessage);
    return () => window.removeEventListener("message", onMessage);
  }, [engine, handleMessage]);

  // A native page's messages arrive drained, in batches, addressed by tab.
  useEffect(() => {
    if (!native) return;
    let un: (() => void) | undefined;
    let cancelled = false;
    void ipc
      .onBrowserEvents((e) => {
        if (e.tabId !== tabId) return;
        for (const ev of e.events) handleMessage(ev);
      })
      .then((u) => {
        // Torn down before the listener landed: drop it now, or it (and the
        // closure it holds) outlives this effect.
        if (cancelled) u();
        else un = u;
      });
    return () => {
      cancelled = true;
      un?.();
    };
  }, [native, tabId, handleMessage]);

  // Real navigations, straight from the platform: the URL bar must be right
  // even for a page that never runs our script (an error page, a download).
  useEffect(() => {
    if (!native) return;
    let un: (() => void) | undefined;
    let cancelled = false;
    void ipc
      .onBrowserNav((n) => {
        if (n.tabId !== tabId) return;
        // A frame of the page being navigated away from would freeze the wrong
        // page, so loading throws it away and the next capture earns a new one.
        browserViewChanged(tabId, n.loading);
        if (n.loading) return;
        if (n.url !== urlRef.current) {
          onPatchRef.current({ url: n.url });
          if (!draftFocused.current) setDraft(n.url);
        }
      })
      .then((u) => {
        // Torn down before the listener landed: drop it now, or it (and the
        // closure it holds) outlives this effect.
        if (cancelled) u();
        else un = u;
      });
    return () => {
      cancelled = true;
      un?.();
    };
  }, [native, tabId]);

  // target=_blank and window.open. A second OS window would be a webview
  // outside every rule the host keeps about where browser pixels may be, so
  // the tab follows the link itself — one tab, one page.
  useEffect(() => {
    if (!native) return;
    let un: (() => void) | undefined;
    let cancelled = false;
    void ipc
      .onBrowserPopup((p) => {
        if (p.tabId === tabId) navigate(p.url);
      })
      .then((u) => {
        // Torn down before the listener landed: drop it now, or it (and the
        // closure it holds) outlives this effect.
        if (cancelled) u();
        else un = u;
      });
    return () => {
      cancelled = true;
      un?.();
    };
  }, [native, tabId, navigate]);

  // Receive agent ops for this tab. Every op carries its own timer, which is
  // what guarantees the bridge always gets an answer — so unmounting flushes
  // nothing. (It used to: with `onPatch` a fresh arrow each ProjectView render,
  // this effect re-ran constantly, and the flush answered in-flight ops with a
  // pre-load URL — or nothing at all if the invoke failed. The timers survive a
  // remount in refs; a re-render must not look like a closed tab.)
  const runOpRef = useRef<(op: ipc.AgentBrowserOp) => void>(() => {});
  runOpRef.current = (op: ipc.AgentBrowserOp) => {
    if (chromeRef.current) {
      // The host runs the op on the page itself, with T3's control rules: a
      // person using the page refuses the agent's writes until they stop.
      const {
        id,
        op: name,
        ...rest
      } = op as unknown as Record<string, unknown> & { id: number; op: string };
      const args = Object.fromEntries(
        Object.entries(rest).filter(
          ([key, value]) => value != null && key !== "scope",
        ),
      );
      void previewOp(tabId, name, args, {
        url: urlRef.current,
        profile: profileRef.current,
      }).then(
        (data) => {
          if (
            name === "navigate" &&
            data &&
            typeof data === "object" &&
            typeof (data as { url?: unknown }).url === "string"
          ) {
            const next = (data as { url: string }).url;
            if (next !== urlRef.current) {
              onPatchRef.current({ url: next });
              if (!draftFocused.current) setDraft(next);
            }
          }
          void ipc.browserResult(id, true, data);
        },
        (error: unknown) =>
          void ipc.browserResult(
            id,
            false,
            String((error as Error)?.message ?? error),
          ),
      );
      return;
    }
    if (op.op === "navigate") {
      if (op.url) navigate(op.url);
      else if (transportRef.current)
        void transportRef.current.navigate(tabId, null, op.action ?? "reload").catch(() => {});
      else
        post({
          canopy: "navigate",
          delta: op.action === "back" ? -1 : op.action === "forward" ? 1 : 0,
        });
      // Answered when the page announces itself (ready/nav above); if it never
      // does, report where we got to rather than failing — the navigation
      // itself was issued.
      const timer = window.setTimeout(() => {
        navWaiters.current = navWaiters.current.filter((w) => w.id !== op.id);
        void ipc.browserResult(op.id, true, {
          url: urlRef.current,
          note: "Navigation was issued but the page hasn't finished loading — call canopy_browser_snapshot to check on it.",
        });
      }, 10000);
      navWaiters.current.push({ id: op.id, timer });
      return;
    }
    if (op.op === "resize") {
      const next = op.reset ? null : { width: op.width!, height: op.height! };
      setViewport(next);
      // Let React commit the box and browserHost's ResizeObserver move the
      // native view before reporting the viewport the page now has. A timer is
      // deliberate: animation frames stop when the IDE window is occluded.
      window.setTimeout(() => {
        const el = nativeRef.current ? hostRef.current : iframeRef.current;
        void ipc.browserResult(op.id, true, {
          url: urlRef.current,
          width: Math.round(el?.clientWidth ?? next?.width ?? 0),
          height: Math.round(el?.clientHeight ?? next?.height ?? 0),
          reset: next === null,
        });
      }, 80);
      return;
    }
    if (op.op === "screenshot") {
      // Pixels, not structure: the DOM snapshot can say a button exists, not
      // that it's sitting on top of the heading.
      //
      // Nothing brings the tab forward to make this work. It used to: an agent
      // asking for a screenshot moved the user's front tab, every time, which
      // for an agent that photographs its own work is a window that will not sit
      // still. Under the webview engine that costs nothing — the page paints its
      // own snapshot, front tab or not — so a background preview is captured
      // where it stands. planAgentShot holds the rule and the proxy engine's one
      // real limit. The delay lets a paint land for a tab that has only just
      // come forward.
      setTimeout(() => {
        const el = nativeRef.current ? hostRef.current : iframeRef.current;
        const plan = planAgentShot({
          native: !!nativeRef.current,
          opened: opened.current,
          painted: painted(),
          rect: el?.getBoundingClientRect() ?? null,
        });
        if (plan.take === "no" && !nativeRef.current) {
          // The proxy engine cannot photograph a tab that isn't in front, and
          // nothing moves the user's tab to make it. So the same URL is loaded
          // in a throwaway hidden view, photographed, and closed: a fresh render
          // of the page, never the user's own tab.
          const size = el?.getBoundingClientRect();
          const width = size && size.width >= 1 ? Math.round(size.width) : 1280;
          const height = size && size.height >= 1 ? Math.round(size.height) : 800;
          void captureInBackground(urlRef.current, width, height, op.max ?? undefined)
            .then(({ image, width: w, height: h, mimeType }) =>
              ipc.browserResult(op.id, true, {
                image,
                mimeType,
                url: urlRef.current,
                width: Math.round(w),
                height: Math.round(h),
              }),
            )
            .catch(() => ipc.browserResult(op.id, false, plan.reason));
          return;
        }
        if (plan.take === "no") {
          void ipc.browserResult(op.id, false, plan.reason);
          return;
        }
        // Under the webview engine the page is its own view, so it is captured
        // whole and reports its own size; under the proxy it is one rectangle of
        // this window's webview.
        const shot =
          plan.take === "view"
            ? ipc.browserSnapshot(tabId, op.max ?? undefined)
            : ipc
                .webviewSnapshot(
                  plan.rect.x,
                  plan.rect.y,
                  plan.rect.width,
                  plan.rect.height,
                  op.max ?? undefined,
                )
                .then((image) => ({
                  image,
                  width: plan.rect.width,
                  height: plan.rect.height,
                  mimeType: "image/png",
                }));
        void shot
          .then(({ image, width, height, mimeType }) =>
            ipc.browserResult(op.id, true, {
              image,
              mimeType,
              url: urlRef.current,
              width: Math.round(width),
              height: Math.round(height),
            }),
          )
          .catch((err) => ipc.browserResult(op.id, false, String(err)));
      }, 60);
      return;
    }
    const timer = window.setTimeout(() => {
      pendingOps.current.delete(op.id);
      restoreFocus();
      void ipc.browserResult(
        op.id,
        false,
        "The page didn't answer — it may still be loading, or stuck. Try canopy_browser_navigate (reload) or check the server with canopy_server_output.",
      );
    }, 12000);
    pendingOps.current.set(op.id, { op, timer });
    postAgentOp(op);
  };

  useEffect(() => registerBrowserTarget(tabId, (op) => runOpRef.current(op)), [tabId]);

  const togglePicking = () => {
    const on = !picking;
    setPicking(on);
    if (on && !buildMode) onPatch({ feedbackPanelHidden: false });
    post({ canopy: "mode", on });
  };

  const hideFeedbackPanel = () => {
    if (pickingRef.current) {
      setPicking(false);
      post({ canopy: "mode", on: false });
    }
    onPatch({ feedbackPanelHidden: true });
  };

  const setComment = (n: number, comment: string) => {
    onPatch({
      annotations: annotationsRef.current.map((a) =>
        a.n === n ? { ...a, comment, sent: false } : a,
      ),
    });
  };

  const removeAnnotation = (n: number) => {
    const renumbered = annotationsRef.current
      .filter((a) => a.n !== n)
      .map((a, i) => ({ ...a, n: i + 1 }));
    onPatch({ annotations: renumbered });
    post({ canopy: "sync", marks: renumbered.map((a) => ({ n: a.n, selector: a.selector })) });
  };

  const clearAnnotations = () => {
    onPatch({ annotations: [] });
    post({ canopy: "sync", marks: [] });
  };

  // ---------- screenshots ----------

  /** The pane's pixels as the platform gives them, plus the CSS width they
   *  correspond to — the pair pageCapture needs to turn a page-space rect into
   *  an image-space one. Under the webview engine the page is its own view and
   *  is captured whole; under the proxy it is one rectangle of this window. */
  const shootPane = useCallback(async (): Promise<{ png: string; cssWidth: number }> => {
    if (chromeRef.current) {
      // Chrome photographs its own page, front tab or not.
      const shot = (await previewOp(tabId, "screenshot", { scale: "device" }, { url: urlRef.current, profile: profileRef.current })) as {
        image: string;
        width: number;
      };
      return { png: shot.image, cssWidth: shot.width };
    }
    const el = nativeRef.current ? hostRef.current : iframeRef.current;
    const rect = el?.getBoundingClientRect();
    if (!rect || !painted() || rect.width < 1 || rect.height < 1) {
      throw new Error("the page isn't on screen right now");
    }
    // Asked for at more than we keep: the snapshot is capped before we see it,
    // and a region crop out of a 1200px-wide still of a retina page is mush.
    const png = nativeRef.current
      ? (await ipc.browserSnapshot(tabId, SHOOT_WIDTH)).image
      : await ipc.webviewSnapshot(rect.x, rect.y, rect.width, rect.height, SHOOT_WIDTH);
    return { png, cssWidth: rect.width };
  }, [painted, tabId]);

  // Keep a small picture of the page for the tab's hover card and the switcher
  // (tabThumbs.ts). Only while the page is in front and painted under the proxy
  // engine, and never while something floats over the window, so the picture is
  // the page and not the card that is showing it.
  useEffect(() => {
    if (engine !== "proxy" || !visible || !url) return;
    let live = true;
    const take = async () => {
      const el = iframeRef.current;
      const rect = el?.getBoundingClientRect();
      if (!live || !rect || rect.width < 1 || rect.height < 1 || !painted() || overlayOpen()) return;
      try {
        const png = await ipc.webviewSnapshot(rect.x, rect.y, rect.width, rect.height, THUMB_CAPTURE_W);
        if (live && !overlayOpen()) setTabThumb(tabId, png);
      } catch {
        /* a thumbnail is a convenience; the tile stands in */
      }
    };
    const first = window.setTimeout(() => void take(), THUMB_FIRST_MS);
    const every = window.setInterval(() => void take(), THUMB_EVERY_MS);
    return () => {
      live = false;
      window.clearTimeout(first);
      window.clearInterval(every);
    };
  }, [engine, visible, url, tabId, painted]);
  useEffect(() => () => forgetTabThumb(tabId), [tabId]);

  /** Put the page into region-drag mode and wait for what the user drew.
   *  Resolves null if they pressed Escape, clicked without dragging, or walked
   *  away — the timeout exists so an abandoned drag can't wedge the button. */
  const askRegion = useCallback((): Promise<CaptureRect | null> => {
    const pending = regionWaiter.current;
    if (pending) {
      regionWaiter.current = null;
      clearTimeout(pending.timer);
      pending.resolve(null);
    }
    return new Promise((resolve) => {
      const timer = window.setTimeout(() => {
        regionWaiter.current = null;
        post({ canopy: "region", on: false });
        resolve(null);
      }, 60_000);
      regionWaiter.current = { resolve, timer };
      post({ canopy: "region", on: true });
    });
  }, [post]);

  const capturingRef = useRef(false);

  const capture = useCallback(
    async (mode: CaptureMode) => {
      if (capturingRef.current) return;
      capturingRef.current = true;
      setCapturing(true);
      try {
        let region: CaptureRect | null = null;
        if (mode === "region") {
          // The page drops annotate mode to take the crosshair; the toggle up
          // here has to agree, or it reads "on" while clicks do nothing.
          if (pickingRef.current) setPicking(false);
          region = await askRegion();
          if (!region) return;
          // The page tears its overlay down before answering, but the frame
          // that removes it still has to reach the screen — snapshot too soon
          // and the picture is of the dimming, not the page.
          await new Promise((r) => setTimeout(r, 90));
        }
        const { png, cssWidth } = await shootPane();
        const image = await cropCapture(png, region, cssWidth);
        const [path, thumb] = await Promise.all([
          ipc.spotSaveContextImage(dir, image.png),
          thumbnail(image.png),
        ]);
        onPatchRef.current({
          feedbackPanelHidden: buildMode,
          shots: [
            ...shotsRef.current,
            {
              n: shotsRef.current.length + 1,
              path,
              thumb,
              width: image.width,
              height: image.height,
              region: !!region,
              pageUrl: urlRef.current,
              note: "",
            },
          ],
        });
      } catch (err) {
        onNotice(`Couldn't take the screenshot — ${String(err)}`);
      } finally {
        capturingRef.current = false;
        setCapturing(false);
      }
    },
    [askRegion, buildMode, dir, onNotice, shootPane],
  );

  /** Take one, and remember the mode as the button's one-click default. */
  const runCapture = (mode: CaptureMode) => {
    if (mode !== captureMode) {
      setCaptureMode(mode);
      updateSettings({ previewCaptureMode: mode });
    }
    void capture(mode);
  };

  const captureMenu = useContextMenu();
  const openCaptureMenu = (e: React.MouseEvent) =>
    captureMenu.open(
      e,
      CAPTURE_MODES.map((m) => ({
        label: m.label,
        hint: m.id === captureMode ? "default" : m.hint,
        onClick: () => runCapture(m.id),
      })),
    );

  const setShotNote = (n: number, note: string) => {
    onPatch({
      shots: shotsRef.current.map((s) => (s.n === n ? { ...s, note, sent: false } : s)),
    });
  };

  const removeShot = (n: number) => {
    onPatch({
      shots: shotsRef.current.filter((s) => s.n !== n).map((s, i) => ({ ...s, n: i + 1 })),
    });
  };

  /** The codebase behind whatever page is currently shown — re-derived on
   *  every navigation, so crossing to another server's port relinks. */
  const linked = serverForUrl(url, servers);
  const pendingAnnotations = annotations.filter((a) => !a.sent);
  const pendingShots = shots.filter((s) => !s.sent);

  const feedback = () =>
    previewFeedbackContext(
      urlRef.current,
      annotationsRef.current,
      serverForUrl(urlRef.current, servers),
    );

  const shotBrief = () =>
    previewShotContext(urlRef.current, shotsRef.current, serverForUrl(urlRef.current, servers));

  const annotationVersion = (annotation: PreviewAnnotation) =>
    JSON.stringify({ ...annotation, sent: undefined });
  const shotVersion = (shot: PreviewShot) =>
    JSON.stringify({ ...shot, sent: undefined });

  const markAnnotationsSent = (versions?: Set<string>) =>
    onPatch({
      annotations: annotationsRef.current.map((annotation) =>
        annotation.sent || (versions && !versions.has(annotationVersion(annotation)))
          ? annotation
          : { ...annotation, sent: true },
      ),
    });

  const markShotsSent = (versions?: Set<string>) =>
    onPatch({
      shots: shotsRef.current.map((shot) =>
        shot.sent || (versions && !versions.has(shotVersion(shot)))
          ? shot
          : { ...shot, sent: true },
      ),
    });

  const sendFeedback = (target: AgentTarget) => {
    onSendToAgent(target, feedback());
    onPatch({ recipientPtyId: target.ptyId });
    markAnnotationsSent();
  };

  const startFeedback = async (agentId: string) => {
    const versions = new Set(
      annotationsRef.current.filter((item) => !item.sent).map(annotationVersion),
    );
    const brief = feedback();
    if (await onStartNew(agentId, brief, linked?.componentPath ?? null))
      markAnnotationsSent(versions);
  };

  const sendShots = (target: AgentTarget) => {
    onSendToAgent(target, shotBrief());
    onPatch({ recipientPtyId: target.ptyId });
    markShotsSent();
  };

  const startShots = async (agentId: string) => {
    const versions = new Set(
      shotsRef.current.filter((item) => !item.sent).map(shotVersion),
    );
    const brief = shotBrief();
    if (await onStartNew(agentId, brief, linked?.componentPath ?? null))
      markShotsSent(versions);
  };

  const runShotsOneOff = () => {
    onRunOneOff(shotBrief(), linked?.componentPath ?? dir);
    markShotsSent();
  };

  const go = (delta: -1 | 0 | 1) => {
    if (transport) {
      void transport
        .navigate(tabId, null, delta === 0 ? "reload" : delta < 0 ? "back" : "forward")
        .catch(() => {});
    } else {
      post({ canopy: "navigate", delta });
    }
  };

  useEffect(() => {
    if (!buildMode || !visible) {
      removeVibePreviewContext(projectId, tabId);
      return;
    }
    publishVibePreviewContext({
      projectId,
      tabId,
      url,
      server: linked,
      annotations,
      shots,
      picking,
      capturing,
      captureMode,
      go,
      navigate,
      togglePicking,
      capture: runCapture,
      setAnnotationComment: setComment,
      removeAnnotation,
      clearAnnotations,
      setShotNote,
      removeShot,
      clearShots: () => onPatch({ shots: [] }),
      markSent: (sentAnnotations, sentShots) => {
        if (sentAnnotations.length > 0) {
          markAnnotationsSent(new Set(sentAnnotations.map(annotationVersion)));
        }
        if (sentShots.length > 0) {
          markShotsSent(new Set(sentShots.map(shotVersion)));
        }
      },
    });
    return () => removeVibePreviewContext(projectId, tabId);
  });

  const body = useMemo(() => {
    if (engine === null) return null;
    if (chrome) {
      // Read when the stream connects, so a reconnect opens where the tab is now.
      const streamUrl = (id: string, path: string) =>
        previewStreamUrl(id, path, { url: id === tabId ? urlRef.current : undefined, profile }).catch((error: unknown) => {
          const status = error instanceof PreviewHostError ? error.status : 0;
          if (id !== tabId) {
            if (status === 404) setPopup((current) => (current?.tabId === id ? null : current));
          } else if (status === 409 || status === 429 || status >= 500) {
            setTabError(String((error as Error).message));
          }
          throw error;
        });
      return (
        <div className="preview-frame preview-chrome">
          {popup && (
            <div className="preview-chrome-popup-bar">
              <span>Sign-in window · {hostOf(popup.url)}</span>
              <Button
                size="sm"
                variant="ghost"
                onClick={() => {
                  closePreviewTabSoon(popup.tabId, 0);
                  setPopup(null);
                }}
              >
                ← Back to page
              </Button>
            </div>
          )}
          <StreamSurface
            key={`${tabId}:${streamAttempt}`}
            className={popup ? "preview-chrome-hidden" : undefined}
            connectKey={tabId}
            visible={visible && !popup}
            autoControl
            dialogHint="Click the page to respond."
            handleRef={surfaceRef}
            streamUrl={(path) => streamUrl(tabId, path)}
            onGone={() => window.setTimeout(() => setStreamAttempt((n) => n + 1), 300)}
            onNavigated={(nav) => {
              browserViewChanged(tabId, false);
              if (
                nav.url &&
                nav.url !== urlRef.current &&
                /^https?:/i.test(nav.url)
              ) {
                onPatchRef.current({ url: nav.url });
                if (!draftFocused.current) setDraft(nav.url);
              }
            }}
            onPicker={handleMessage}
            onPopup={(next) => setPopup({ tabId: next.tabId, url: next.url })}
            onFileChooser={(chooser) =>
              void answerFileChooser(surfaceRef.current, chooser)
            }
            onNote={(text) => onNoticeRef.current(text)}
          />
          {popup && (
            <StreamSurface
              key={popup.tabId}
              connectKey={popup.tabId}
              visible={visible}
              autoControl
              dialogHint="Click the page to respond."
              handleRef={popupRef}
              streamUrl={(path) => streamUrl(popup.tabId, path)}
              onPopup={(next) => setPopup({ tabId: next.tabId, url: next.url })}
              onFileChooser={(chooser) =>
                void answerFileChooser(popupRef.current, chooser)
              }
              onNote={(text) => onNoticeRef.current(text)}
              onGone={() =>
                setPopup((current) =>
                  current?.tabId === popup.tabId ? null : current,
                )
              }
            />
          )}
        </div>
      );
    }
    if (native) {
      // Almost nothing is rendered into this div — it exists to be measured,
      // and the page is a native view browserHost parks on top of it. The one
      // exception is the freeze-frame: while an overlay has pushed the view off
      // screen, this is what stands in for the page.
      return (
        <div ref={hostRef} className="preview-frame preview-webview-host">
          {pane.state === "frozen" && pane.frame && (
            <img className="preview-frozen" src={pane.frame} alt="" draggable={false} />
          )}
        </div>
      );
    }
    if (proxyError) {
      return (
        <div className="preview-error">
          <p>Couldn't reach {origin}.</p>
          <pre>{proxyError}</pre>
          <Button onClick={() => setProxyAttempt((n) => n + 1)}>
            Retry
          </Button>
        </div>
      );
    }
    return frameSrc ? (
      <iframe ref={iframeRef} className="preview-frame" src={frameSrc} title="preview" />
    ) : null;
  }, [
    engine,
    native,
    chrome,
    popup,
    profile,
    visible,
    tabId,
    streamAttempt,
    handleMessage,
    proxyError,
    origin,
    frameSrc,
    pane,
  ]);

  // ---------- empty tab: pick one of the project's own servers ----------
  // Suggest servers tied to this project's components for feedback routing.
  // A manual URL remains available when process/port discovery has no result;
  // those pages simply have no component link until discovery catches up.
  if (!origin) {
    if (buildMode) {
      return (
        <div className="preview-empty preview-empty-vibe">
          <div className="vibe-preview-copy">
            <span className="vibe-preview-kicker">Live preview</span>
            <h2>Your idea is taking shape</h2>
            <p>It will appear here automatically.</p>
          </div>
          <div className="vibe-preview-mockup" aria-hidden>
            <div className="vibe-preview-mockup-bar">
              <span />
              <span />
              <span />
            </div>
            <div className="vibe-preview-mockup-body">
              <div className="vibe-preview-mockup-rail" />
              <div className="vibe-preview-mockup-page">
                <div className="vibe-preview-skeleton vibe-preview-skeleton-title" />
                <div className="vibe-preview-skeleton vibe-preview-skeleton-copy" />
                <div className="vibe-preview-skeleton vibe-preview-skeleton-action" />
                <div className="vibe-preview-mockup-cards">
                  <span />
                  <span />
                  <span />
                </div>
              </div>
            </div>
          </div>
          <div className="vibe-preview-status" role="status">
            <span aria-hidden />
            Preparing your preview
          </div>
        </div>
      );
    }
    return <PreviewLauncher servers={servers} onNavigate={navigate} />;
  }

  return (
    <div className="preview-view">
      {captureMenu.menu && (
        <ContextMenu
          x={captureMenu.menu.x}
          y={captureMenu.menu.y}
          items={captureMenu.menu.items}
          onClose={captureMenu.close}
        />
      )}
      {!buildMode && <div className="preview-toolbar">
        <Button icon title="Back" onClick={() => go(-1)}>
          ‹
        </Button>
        <Button icon title="Forward" onClick={() => go(1)}>
          ›
        </Button>
        <Button icon title="Reload" onClick={() => go(0)}>
          ↻
        </Button>
        <OpenInBrowserButton url={url} />
        <form
          className="preview-url-form"
          onSubmit={(e) => {
            e.preventDefault();
            navigate(draft);
            (e.currentTarget.firstElementChild as HTMLInputElement | null)?.blur();
          }}
        >
          <input
            className="preview-url-input"
            value={draft}
            spellCheck={false}
            onFocus={() => (draftFocused.current = true)}
            onBlur={() => {
              draftFocused.current = false;
              setDraft(urlRef.current);
            }}
            onChange={(e) => setDraft(e.target.value)}
          />
        </form>
        {linked && (
          <span
            className="preview-component-badge"
            title={`Served by "${linked.title}"${linked.command ? ` (${linked.command})` : ""} — ${
              linked.componentPath
            }\nFeedback from this page goes to an agent in this component.`}
          >
            {linked.componentLabel ?? linked.title}
          </span>
        )}
        <Button
          size="sm"
          className={`preview-annotate-toggle ${picking ? "preview-annotate-on" : ""}`}
          title="Annotate: click any element on the page to attach feedback to it"
          onClick={togglePicking}
        >
          ◎ Annotate{annotations.length > 0 ? ` (${annotations.length})` : ""}
        </Button>
        {feedbackPanelHidden && (annotations.length > 0 || shots.length > 0) && (
          <Button
            size="sm"
            title="Show retained annotations and screenshots"
            onClick={() => onPatch({ feedbackPanelHidden: false })}
          >
            Feedback ({annotations.length + shots.length})
          </Button>
        )}
        {/* One click takes the shot the way you took the last one; the caret is
            for changing your mind. Same split shape as the agent launcher. */}
        <span className="split-btn split-btn-mini">
          <Button size="sm" className="split-btn-main"
            title={`Screenshot — ${captureModeLabel(captureMode).toLowerCase()}`}
            disabled={capturing}
            onClick={() => runCapture(captureMode)}>
            <CameraIcon size={12} /> Screenshot{shots.length > 0 ? ` (${shots.length})` : ""}
          </Button>
          <Button size="sm" className="split-btn-caret"
            title="Choose what to capture"
            disabled={capturing}
            onClick={openCaptureMenu}>
            ▾
          </Button>
        </span>
      </div>}
      <div className="preview-body">
        {/* The emulated viewport scrolls inside this box, not in .preview-body:
            a page wider than the window has to push against a scrollbar, not
            against the feedback panel beside it. */}
        <div
          className="preview-scroll"
          style={viewport ? { overflow: "auto", alignItems: "flex-start" } : undefined}
        >
          <div
            className="preview-frame-wrap"
            style={
              viewport
                ? {
                    width: viewport.width,
                    height: viewport.height,
                    flex: "0 0 auto",
                    marginInline: "auto",
                  }
                : undefined
            }
          >
            {needsBrowser && !chromeFailed && !offerDismissed && <BrowserOfferStrip status={browser?.installer ?? null} />}
            {chromeFailed && (
              <div className="preview-chrome-fallback" role="status">
                <span>
                  {chromeFailed} Using the embedded browser; logins won't stick.
                </span>
                <Button
                  size="sm"
                  onClick={() => {
                    setTabError(null);
                    if (hostState.status === "failed") void retryPreviewHost().catch(() => {});
                  }}
                >
                  Retry
                </Button>
              </div>
            )}
            {body}
          </div>
        </div>
        {!buildMode && !feedbackPanelHidden && (annotations.length > 0 || picking || shots.length > 0) && (
          <div className="preview-panel">
            {shots.length > 0 && (
              <>
                <div className="preview-panel-head">
                  <span>Screenshots</span>
                  <span className="preview-panel-head-actions">
                    <Button size="sm" onClick={() => onPatch({ shots: [] })}>
                      Clear all
                    </Button>
                    <Button
                      icon
                      className="preview-panel-hide"
                      title="Hide feedback panel"
                      onClick={hideFeedbackPanel}
                    >
                      ✕
                    </Button>
                  </span>
                </div>
                <div className="preview-panel-list">
                  {shots.map((s) => (
                    <div
                      className={`preview-note preview-shot${s.sent ? " preview-note-sent" : ""}`}
                      key={s.n}
                    >
                      <div className="preview-note-head">
                        <span className="preview-note-badge">{s.n}</span>
                        <span className="preview-note-what" title={s.path}>
                          {s.region ? "region" : "page"} · {s.width}×{s.height}
                        </span>
                        {s.sent && <span className="preview-note-status">Sent</span>}
                        <Button icon className="preview-note-remove"
                          title="Remove"
                          onClick={() => removeShot(s.n)}>
                          ✕
                        </Button>
                      </div>
                      <img className="preview-shot-thumb" src={s.thumb} alt={`Screenshot ${s.n}`} />
                      <textarea
                        className="preview-note-comment"
                        placeholder="What should the agent do with this?"
                        value={s.note}
                        onChange={(e) => setShotNote(s.n, e.target.value)}
                      />
                    </div>
                  ))}
                </div>
                {pendingShots.length > 0 && (
                  <div className="preview-panel-foot">
                    <AgentLaunchButton
                      label="Send screenshot"
                      agentTargets={agentTargets}
                      primaryTarget={primaryTarget}
                      installed={installed}
                      placement={placement}
                      newAgentLabel={
                        linked?.componentLabel
                          ? `New agent in ${linked.componentLabel}`
                          : "New agent on this screenshot"
                      }
                      primaryTitle={(cli) =>
                        `Start ${cli} on these screenshots${
                          linked?.componentLabel
                            ? ` in the ${linked.componentLabel} component`
                            : ""
                        }`
                      }
                      onStart={startShots}
                      onSend={sendShots}
                      extras={[
                        {
                          label: "⚡ One-off task",
                          hint: linked?.componentLabel ?? undefined,
                          onClick: runShotsOneOff,
                        },
                      ]}
                    />
                  </div>
                )}
              </>
            )}
            {(annotations.length > 0 || picking) && (
              <>
              <div className="preview-panel-head">
                <span>Feedback</span>
                <span className="preview-panel-head-actions">
                  {annotations.length > 0 && (
                    <Button size="sm" onClick={clearAnnotations}>
                      Clear all
                    </Button>
                  )}
                  {shots.length === 0 && (
                    <Button
                      icon
                      className="preview-panel-hide"
                      title="Hide feedback panel"
                      onClick={hideFeedbackPanel}
                    >
                      ✕
                    </Button>
                  )}
                </span>
              </div>
              {annotations.length === 0 && (
                <p className="preview-panel-hint">
                  Click to tag.
                </p>
              )}
              <div className="preview-panel-list">
                {annotations.map((a) => (
                  <div className={`preview-note${a.sent ? " preview-note-sent" : ""}`} key={a.n}>
                    <div className="preview-note-head">
                      <span className="preview-note-badge">{a.n}</span>
                      <span className="preview-note-what" title={a.selector}>
                        {a.components[0] ? `⟨${a.components[0]}⟩ ` : ""}
                        {`<${a.tag}${a.id ? `#${a.id}` : ""}>`}
                      </span>
                      {a.sent && <span className="preview-note-status">Sent</span>}
                      <Button icon className="preview-note-remove"
                        title="Remove"
                        onClick={() => removeAnnotation(a.n)}>
                        ✕
                      </Button>
                    </div>
                    {a.text && <div className="preview-note-text">“{a.text.slice(0, 120)}”</div>}
                    <textarea
                      className="preview-note-comment"
                      placeholder="What should change here?"
                      value={a.comment}
                      onChange={(e) => setComment(a.n, e.target.value)}
                    />
                  </div>
                ))}
              </div>
              {pendingAnnotations.length > 0 && (
                <div className="preview-panel-foot">
                  <AgentLaunchButton
                    label="Send feedback"
                    agentTargets={agentTargets}
                    primaryTarget={primaryTarget}
                    installed={installed}
                    placement={placement}
                    newAgentLabel={
                      linked?.componentLabel
                        ? `New agent in ${linked.componentLabel}`
                        : "New agent on this feedback"
                    }
                    primaryTitle={(cli) =>
                      `Start ${cli} on this feedback${
                        linked?.componentLabel ? ` in the ${linked.componentLabel} component` : ""
                      }`
                    }
                    onStart={startFeedback}
                    onSend={sendFeedback}
                  />
                </div>
              )}
              </>
            )}
          </div>
        )}
      </div>
    </div>
  );
}

/** Photograph `url` in a throwaway hidden native view, off screen, and close it. */
async function captureInBackground(url: string, width: number, height: number, max?: number) {
  const id = `agent-shot-${Date.now().toString(36)}`;
  let unlisten: (() => void) | undefined;
  try {
    const loaded = new Promise<void>((resolve) => {
      const finish = () => resolve();
      void ipc
        .onBrowserNav((n) => {
          if (n.tabId === id && !n.loading) setTimeout(finish, 500);
        })
        .then((off) => {
          unlisten = off;
        });
      setTimeout(finish, 8000);
    });
    await ipc.browserOpen(id, url, -30000, -30000, width, height, undefined, false);
    await loaded;
    return await ipc.browserSnapshot(id, max);
  } finally {
    unlisten?.();
    void ipc.browserClose(id);
  }
}

function hostOf(url: string): string {
  try {
    return new URL(url).host;
  } catch {
    return "";
  }
}

/** The page asked for a file: the native file dialog answers, and cancelling answers with none. */
async function answerFileChooser(
  surface: StreamSurfaceHandle | null,
  chooser: PreviewStreamFileChooser,
) {
  const extensions = chooser.accept
    .split(",")
    .map((part) => part.trim())
    .filter((part) => part.startsWith(".") && part.length > 1)
    .map((part) => part.slice(1));
  let picked: string | string[] | null = null;
  try {
    picked = await openFileDialog({
      multiple: chooser.multiple,
      directory: false,
      ...(extensions.length
        ? { filters: [{ name: "Allowed files", extensions }] }
        : {}),
    });
  } catch {
    picked = null;
  }
  const paths =
    picked === null ? [] : Array.isArray(picked) ? picked : [picked];
  surface?.send({ type: "fileChooser", id: chooser.id, paths });
}

const megabytes = (bytes: number) => Math.round(bytes / 1_000_000);

/** The offer to download Chromium, its progress, and its failure (approved mock, 2026-11-12). */
function BrowserOfferStrip({ status }: { status: PreviewInstallerStatus | null }) {
  const [asking, setAsking] = useState(false);
  const install = () => {
    setAsking(true);
    void installPreviewBrowser()
      .catch(() => {})
      .finally(() => setAsking(false));
  };
  if (status?.state === "downloading" || (asking && status?.state !== "failed")) {
    const percent = status && status.total > 0 ? Math.floor((100 * status.received) / status.total) : 0;
    return (
      <div className="preview-chrome-fallback" role="status">
        <span>
          Downloading Chromium… {percent}%{status?.total ? ` of ${megabytes(status.total)} MB` : ""}
        </span>
      </div>
    );
  }
  if (status?.state === "failed") {
    return (
      <div className="preview-chrome-fallback" role="status">
        <span>Download failed: {status.error ?? "unknown error"}</span>
        <Button size="sm" onClick={install}>
          Try again
        </Button>
      </div>
    );
  }
  const unsupported = status?.state === "unsupported";
  return (
    <div className="preview-chrome-fallback" role="status">
      <span>
        No Chrome found — logins won't stick here.{unsupported ? " Install Google Chrome to keep them." : ""}
      </span>
      <span className="preview-chrome-actions">
        {!unsupported && (
          <Button size="sm" variant="accent" onClick={install}>
            Download Chromium{status?.total ? ` (~${megabytes(status.total)} MB)` : ""}
          </Button>
        )}
        <Button size="sm" variant="ghost" onClick={dismissBrowserOffer}>
          Not now
        </Button>
      </span>
    </div>
  );
}
