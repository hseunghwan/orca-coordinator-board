// Orca-only additions to Paseo's worker contract, shared by the worker and the dashboard frame.
import { z } from "zod";
import { defineRpc } from "./paseo/plugin-shim";
import { workspaceChoiceSchema } from "./paseo/shared/dispatch";
import { operationState, setupCoordinator } from "./paseo/shared/operations";
import { repositorySlug } from "./paseo/shared/prs";
import { boardSnapshot } from "./paseo/shared/contract";

/** A terminal session is focused, a chat session's workspace is opened. */
export const openSession = defineRpc({
  name: "board.open-session",
  input: z.object({ sessionId: z.string().min(1).max(256) }),
  output: z.object({ opened: z.boolean() }),
});

/** Where a new coordinator may start: the board's coordinator home (home), or a workspace the person picks. */
export const coordinatorWorkspace = workspaceChoiceSchema.extend({ focused: z.boolean().optional(), home: z.boolean().optional() });
export const operations = defineRpc({
  name: operationState.name,
  input: operationState.input,
  output: operationState.output.extend({ workspaces: z.array(coordinatorWorkspace).optional() }),
});
/** Orca's hosts (orca host list, this machine current) and what runs on the paired ones; read only. */
export const hostStatus = z.enum(["online", "connecting", "idle", "offline", "error", "unknown"]);
export const boardHosts = defineRpc({
  name: "board.hosts",
  input: z.strictObject({}),
  output: z.object({
    hosts: z.array(z.object({ id: z.string().min(1), label: z.string(), status: hostStatus.catch("unknown"), current: z.boolean() })),
    /** Running sessions on paired environments that answered, matched to a local project when one fits. */
    remoteRunning: z.array(z.object({
      hostId: z.string(), hostName: z.string(), sessionId: z.string(), title: z.string(), projectId: z.string().nullable(),
      repo: z.string().nullable(), workspace: z.string().nullable(), activityAt: z.string().nullable(),
    })),
    checkedAt: z.string().nullable(),
    /** Why remoteRunning is empty, when it is because no paired environment answered. */
    note: z.string().optional(),
  }),
});

/** Sessions in workspaces an Orca bot owns, by session id, with the bot's name. The board does not judge them (src/orca/view.ts). */
export const boardBotSessions = defineRpc({
  name: "board.bot-sessions",
  input: z.strictObject({}),
  output: z.object({ sessions: z.record(z.string(), z.string()) }),
});

/**
 * The board the worker last served, so a dashboard tab that Orca rebuilt (the person left the tab and came back)
 * shows it at once while the fresh read runs. Kept in the worker's memory only, and only for the current project
 * scope; null before the first read or after the scope changed.
 */
export const boardLastView = defineRpc({
  name: "board.last-view",
  input: z.strictObject({}),
  output: z.object({ snapshot: boardSnapshot.output.nullable(), bots: boardBotSessions.output.shape.sessions.nullable(), at: z.number().nullable() }),
});

/** The sidebar's focus queue: the dashboard's decision rows in Focus order, each drawn as one card the panel can answer. */
const focusOption = z.object({ label: z.string(), reply: z.string() });
export const focusAnswer = z.discriminatedUnion("kind", [
  /** A session decision answered with board.send-decision; the recipient is the session itself. */
  z.object({ kind: z.literal("reply"), projectId: z.string(), sessionId: z.string(), version: z.string(), suggested: z.string(), options: z.array(focusOption) }),
  /** Paseo clears a pending permission when the session gets a message, so it is approved in the session. */
  z.object({ kind: z.literal("permission") }),
  /** Nothing to send from here: the session holds the question. */
  z.object({ kind: z.literal("session") }),
  /** A ledger record or pull request, answered on the board. */
  z.object({ kind: z.literal("board") }),
]);
export const focusCard = z.object({
  key: z.string(),
  tone: z.enum(["danger", "warning", "success", "muted"]),
  priority: z.string(),
  projects: z.string(),
  session: z.string().nullable(),
  headline: z.string(),
  body: z.string().nullable(),
  recommendation: z.string().nullable(),
  recommendationReason: z.string().nullable(),
  openSessionId: z.string().nullable(),
  answer: focusAnswer,
});
export const focusCards = defineRpc({
  name: "board.focus-cards",
  input: z.strictObject({}),
  output: z.object({ configured: z.boolean(), incomplete: z.boolean(), cards: z.array(focusCard) }),
});
export type FocusCard = z.output<typeof focusCard>;
export type FocusDeck = z.output<typeof focusCards.output>;

export const startCoordinator = defineRpc({
  name: setupCoordinator.name,
  input: setupCoordinator.input.extend({ workspaceId: z.string().min(1).max(256).optional() }),
  output: setupCoordinator.output,
});

/**
 * A unit of work the board tracks for one session, as Orca's orchestration tracks a worker: started by assign,
 * linked to the session once it reports, moved by explicit reports and Orca state (src/server/work-items.ts).
 * running: working or idle without a report. awaiting-input: blocked, waiting or asked a question.
 * reported: the session said it is done (its own word, not yet checked). verifying: its pull request merged, or
 * the coordinator is checking. done: confirmed by the coordinator's verify or a person. stale: left running idle
 * too long, no answer to the board's done check, or the session is gone. Waiting for input is never stale by time,
 * as a person's answer wakes it. escalated: the coordinator's verify failed after the fix attempts ran out, so the
 * work waits for a person's decision card, as Orca's orchestration hands a worker to Needs you.
 */
export const workPhase = z.enum(["running", "awaiting-input", "reported", "verifying", "done", "stale", "escalated"]);
export type WorkPhase = z.output<typeof workPhase>;
/** How a board message about a work item went: queued waits for the recipient to be idle. */
export const noticeStatus = z.enum(["queued", "sent", "unconfirmed", "unavailable"]);
/**
 * A hint that the work may be done, never the done itself: a turn ended without a report, or its pull request
 * merged or closed. The board asks the session once (ask) and waits for its report.
 */
export const workCandidate = z.object({
  reason: z.enum(["turn-ended", "pr-merged", "pr-closed"]), at: z.number(),
  ask: z.object({ messageId: z.string(), status: noticeStatus, at: z.number() }).optional(),
});
export const staleReason = z.enum(["idle", "no-answer", "gone"]);
export const workPull = z.object({ repo: z.string(), number: z.number().int().positive(), state: z.enum(["OPEN", "CLOSED", "MERGED", "UNKNOWN"]).optional() });
export const workItemView = z.object({
  itemId: z.string(), phase: workPhase, phaseAt: z.number(), title: z.string(), doneMeans: z.string().nullable(),
  candidate: workCandidate.optional(),
  report: z.object({ text: z.string(), at: z.number() }).optional(),
  staleReason: staleReason.optional(),
  pull: workPull.optional(),
  /** How many times the coordinator's verify sent the work back. */
  attempts: z.number().int().nonnegative().optional(),
});
export type WorkItemView = z.output<typeof workItemView>;
/** The tracked work by session id, read beside board.snapshot (whose session rows are Paseo's). */
export const boardWorkItems = defineRpc({
  name: "board.work-items",
  input: z.strictObject({}),
  output: z.object({ items: z.record(z.string(), workItemView) }),
});
/** When tracked work counts as stale: idle that long since its phase began, or that long without an answer to the done check. */
export const workSettings = z.object({ idleMinutes: z.number().int().min(5).max(7 * 24 * 60), askMinutes: z.number().int().min(5).max(7 * 24 * 60) });
export type WorkSettings = z.output<typeof workSettings>;
export const boardWorkSettings = defineRpc({ name: "board.work-settings", input: z.strictObject({}), output: workSettings });
export const setWorkSettings = defineRpc({ name: "board.set-work-settings", input: workSettings, output: workSettings });

/**
 * Two ways to take an open pull request off the board without merging it: back to draft (GitHub's
 * "Ready for review" undoes it) or closed (the branch stays; GitHub's "Reopen" undoes it). Both are a
 * preview, then a person's confirm, like the merge (src/server/pr-actions.ts).
 */
export const pullAction = z.enum(["draft", "close"]);
export type PullAction = z.output<typeof pullAction>;
const pullTarget = z.strictObject({
  projectId: z.string().min(1).max(4096), repo: repositorySlug, number: z.number().int().positive().max(2147483647),
  action: pullAction,
});
export const pullActionReason = z.enum(["ready", "draft", "closed", "merged", "permission", "blocked", "unknown",
  "changed", "expired", "scope", "unavailable", "unconfirmed"]);
export type PullActionReason = z.output<typeof pullActionReason>;
export const pullActionPreview = z.object({
  /** done: the pull request is already where the action would put it. */
  status: z.enum(["ready", "blocked", "done"]), reason: pullActionReason, action: pullAction,
  title: z.string(), headSha: z.string(), headRef: z.string(), baseRef: z.string(), token: z.string().uuid().nullable(),
});
export type PullActionPreview = z.output<typeof pullActionPreview>;
export const pullActionResult = z.object({
  status: z.enum(["done", "already", "changed", "blocked", "unconfirmed"]), reason: pullActionReason, action: pullAction,
});
export type PullActionResult = z.output<typeof pullActionResult>;
export const previewPullRequestAction = defineRpc({ name: "board.preview-pull-request-action", input: pullTarget, output: pullActionPreview });
export const confirmPullRequestAction = defineRpc({
  name: "board.confirm-pull-request-action", input: pullTarget.extend({ token: z.string().uuid() }), output: pullActionResult,
});
