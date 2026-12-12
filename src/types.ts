import type { ViewerKind } from "./components/viewers";

export interface ChangeEntry {
  path: string;
  kind: "create" | "modify" | "remove" | "other";
  ts: number;
}

export interface OpenFile {
  path: string;
  name: string;
  kind: ViewerKind;
  /** 'preview' native viewer; 'source' Monaco; 'diff' vs git HEAD. */
  view: "preview" | "source" | "diff";
  /** Baseline content (git HEAD) when view === 'diff'. */
  diffOriginal?: string | null;
  dirty: boolean;
  /** New disk content pending user review (diff-first workflow). */
  external: string | null;
  /** Raw bytes for native viewer kinds; Monaco-backed files transfer ownership
   * to their model and clear this duplicate representation. */
  bytes: Uint8Array | null;
  /** Set when the file was refused rather than loaded — a binary blob, or past
   *  the size cap for its viewer. `bytes` stays null in that case: the point is
   *  that the contents were never read. */
  blocked?: import("./fileOpen").OpenBlock | null;
}

// The agent-hook event shapes live in shared/notifications.ts, beside the
// `derivePending` that reads them — the portal derives the same cards from the
// same forwarded events, and one definition is what keeps the two honest. They
// are re-exported here so every `from "./types"` in the app still resolves.
export type {
  AgentEventData,
  AgentEventEntry,
  PendingQuestion,
  QuestionOption,
} from "../shared/notifications";

/** Message severity for the toast. Everything used to render with a red
 *  border, so "Switched to origin" looked like a failure. */
export type NoticeKind = "info" | "success" | "warn" | "error";

/** What a notice can say beyond a string and a tone. Every field is optional
 *  and the bag itself is optional, so the hundreds of existing `Notify` call
 *  sites stay valid — but a caller that knows which project it speaks for and
 *  where a click should land no longer has to drop that on the floor. */
export interface NoticeOpts {
  /** Any path inside the project this notice is about — a repo checkout, an
   *  agent's cwd. App resolves it to `projectId`/`projectName` the same way
   *  agent actions are resolved. */
  path?: string;
  /** The project itself, when the caller holds it — beats `path`. */
  projectId?: string;
  /** Where clicking the notification lands. */
  where?: import("./deepLinks").DeepLink;
  /** A second line under the title — the PR's title, the run's name. */
  body?: string;
  /** Identity for a notice that can repeat — clicking the same dead deep link
   *  twice, say. Re-posting refreshes the one item instead of stacking a copy
   *  per repeat (attention.ts `dedupeKey`). */
  dedupe?: string;
}

export type Notify = (
  message: string,
  kind?: NoticeKind,
  opts?: NoticeOpts,
) => void;
