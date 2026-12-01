// Adapted from paseo-coordinator-board server/coordinator.ts and server/reporting.ts @ 2e9d128. Orca
// plugins cannot give an agent MCP tools, so each tool is a coordinator-board command answered over the
// channel (src/channel/), and the agent is the session the channel verified. The tool bodies are
// Paseo's. report needs the caller on the board and its reporting flag, which the board keeps
// (./reporting.ts) as Orca sessions have no metadata. read marks the caller's own row "self": true. fact and review are served from ./board-facts.ts and ./tracked-review.ts, plan and assign from ./dispatch.ts.
import { z } from "zod";
import type { PluginHandlerContext } from "../orca";
import type { OrcaCli } from "../orca/cli";
import type { Command } from "../channel/names";
import type { NoteStore } from "../paseo/server/notes";
import { isManagedCoordinator, judgment, type Preferences, type PreferenceStore } from "../paseo/server/preferences";
import { openAgentQuestion } from "./coordinator-card";
import { ConversationReader } from "./conversation";
import { discoverSessions } from "./discovery";
import { isCurrentMembership, managedSessions } from "./session-links";
import type { WorkItemView } from "../contract";

type Sdk = PluginHandlerContext["paseo"];
/** caller: orca run in the calling agent's own shell (channel protocol 2), so Orca sees that agent acting. */
export type ToolContext = { paseo: Sdk; agent: { id: string }; caller?: OrcaCli | null };
export type ToolResult = { text: string; isError?: boolean };
export type Tool = { audience: "coordinator" | "session"; input: z.ZodType; execute(input: never, context: ToolContext): Promise<ToolResult> };

export async function managedRowsForCoordinator(paseo: Sdk, prefs: PreferenceStore, caller: string) {
  const rows = await discoverSessions(paseo);
  const scope = prefs.read();
  const managed = managedSessions(rows, scope);
  if (scope.coordinator !== caller || !(managed.some(r => r.id === caller) || (isManagedCoordinator(scope, caller) && rows.some(r => r.id === caller)))) {
    throw new Error("코디네이터 지정이 해제되었습니다.");
  }
  return managed;
}

const reportInput = z.object({
  kind: z.enum(["question", "review", "done"]),
  text: z.string().trim().min(1).max(2000),
});

const personHeld = "A person has a record on this card";
const questionOpen = "Your earlier question on this card is still open, and the card holds one question until a person answers it";

/**
 * A card holds one note, so a report never replaces a person's record or an agent question no reply has answered:
 * either would leave the board unseen. The refusal says why, and the command exits with an error.
 * held: why the card note stayed, for a caller whose work item took the report anyway.
 */
export function recordReport(store: NoteStore, sessionId: string, report: z.infer<typeof reportInput>,
  answers: Preferences["answers"] = {}): ToolResult & { held?: string } {
  const current = store.visible(new Set([sessionId]))[sessionId];
  if (current && current.kind !== "clear" && current.origin !== "agent") {
    return { isError: true, held: personHeld, text: personHeld + ". Leave your update in the session." };
  }
  if (openAgentQuestion(current, answers, sessionId)) {
    return { isError: true, held: questionOpen, text: questionOpen + ". Report again after the answer arrives, and keep any other question in the session meanwhile." };
  }
  const result = store.update({
    sessionId, ...report, expectedRevision: current?.revision ?? 0,
  }, "agent");
  return result.ok ? { text: "Reported on your own Coordinator Board card." } :
    { isError: true, text: "The card changed. Leave your update in the session." };
}

export function tool<I extends z.ZodType>(audience: Tool["audience"], input: I, execute: (input: z.output<I>, context: ToolContext) => Promise<ToolResult>): Tool {
  return { audience, input, execute: execute as Tool["execute"] };
}

/** The board's work items (./work-items.ts) as the commands see them: read lists the phase, report moves it. */
export type WorkTracking = {
  view(sessionId: string): WorkItemView | undefined;
  /** True when the session has a work item, which took the report. */
  reported(sessionId: string, report: z.infer<typeof reportInput>): boolean;
};

export function coordinatorCommands(prefs: PreferenceStore, reader: ConversationReader, notes: NoteStore, served: Record<"plan" | "assign" | "fact" | "review" | "verify", Tool>,
  canReport: (sessionId: string) => boolean = () => false, work?: WorkTracking): Record<Command, Tool> {
  const read = tool("coordinator", z.object({ sessionId: z.string().optional() }), async ({ sessionId }, { paseo, agent }) => {
    const rows = await managedRowsForCoordinator(paseo, prefs, agent.id);
    if (!sessionId) {
      const listing = [];
      const current = prefs.read();
      for (const r of rows) {
        if (!isCurrentMembership(r,current)) continue;
        const j = current.judgments[r.id];
        const incomplete = j?.projectId === r.projectId && j.kind === "question" && !j.content?.recommendation && !j.content?.needsInput;
        let needsRecommendation = false;
        const item = work?.view(r.id);
        if (incomplete && r.status === "idle" && !r.nativePending) {
          const evidence = await reader.read(paseo,r).catch(() => null);
          needsRecommendation = j.evidenceId === evidence?.id;
        }
        listing.push({ id:r.id, projectId:r.projectId, sourceProjectId:r.sourceProjectId, project:r.projectTitle, title:r.title,
          status:r.status, activityAt:r.activityAt, ...(r.id === agent.id ? {self:true}:{}), ...(needsRecommendation ? {needsRecommendation:true}:{}),
          ...(item ? { work: { itemId:item.itemId, phase:item.phase, ...(item.doneMeans ? {doneMeans:item.doneMeans}:{}), ...(item.candidate ? {candidate:item.candidate.reason}:{}) } } : {}),
          ...(current.factCycle?.coordinator === agent.id && current.factCycle.expires > Date.now() && current.factCycle.candidates[r.id] ? {factCandidate:true} : {}) });
      }
      const final = prefs.read();
      if (final.coordinator !== agent.id) throw new Error("코디네이터 지정이 해제되었습니다.");
      const included = new Set(rows.filter(r => isCurrentMembership(r,final)).map(r => r.id));
      return { text: JSON.stringify(listing.filter(r => included.has(r.id))) };
    }
    const target = rows.find(r => r.id === sessionId);
    if (!target) throw new Error("관리 대상 세션을 찾을 수 없습니다.");
    const data = await reader.read(paseo, target, true);
    const scope = prefs.read();
    if (scope.coordinator !== agent.id || !isCurrentMembership(target, scope)) throw new Error("관리 범위가 바뀌었습니다.");
    const item = work?.view(sessionId);
    const tracked = item ? { work: { itemId: item.itemId, phase: item.phase, doneMeans: item.doneMeans, ...(item.candidate ? { candidate: item.candidate.reason } : {}), ...(item.report ? { report: item.report.text } : {}) } } : {};
    return { text: JSON.stringify(data ? { sessionId, evidenceId: data.id, turns: data.turns, ...tracked } : { sessionId, status: target.status, turns: [], ...tracked }) };
  });
  const classify = tool("coordinator", judgment.extend({ sessionId: z.string() }), async (input, { paseo, agent }) => {
    const rows = await managedRowsForCoordinator(paseo, prefs, agent.id);
    const row = rows.find(r => r.id === input.sessionId);
    if (!row || row.status !== "idle" || row.nativePending || row.lane === "running") throw new Error("대기 중인 관리 세션을 확인해 주세요.");
    const latest = await reader.read(paseo, row, true);
    if (!latest?.turns.length || latest.id !== input.evidenceId) throw new Error("대화가 바뀌었습니다. 최신 발췌를 다시 확인하세요.");
    prefs.change(scope => {
      if (scope.coordinator !== agent.id || !isCurrentMembership(row, scope)) throw new Error("관리 범위가 바뀌었습니다.");
      const previous = scope.judgments[row.id];
      const previousQuestion = previous?.kind === "question" && previous.evidenceId === input.evidenceId && previous.projectId === row.projectId;
      scope.judgments[row.id] = { ...judgment.parse(input), projectId: row.projectId,
        ...(input.kind === "question" ? { requestedAt:previousQuestion ? previous.requestedAt : new Date().toISOString() } : {}) };
    });
    return { text: "판단을 해당 세션 카드에 기록했습니다." };
  });
  const report = tool("session", reportInput, async (input, { paseo, agent }) => {
    const rows = await discoverSessions(paseo);
    const scope = prefs.read();
    // Paseo gives report_to_board only to a session whose reporting metadata is set; the coordinator reports on its own card.
    if (scope.coordinator !== agent.id && (!canReport(agent.id) || !managedSessions(rows, scope).some(r => r.id === agent.id))) {
      return { isError: true, text: "Board reporting is disabled for this session." };
    }
    // The work item hears the report first and on its own: the card note is a display a person may hold, the
    // work item's phase is the record, and a person's note must not swallow a worker's done.
    const tracked = scope.coordinator !== agent.id && !!work?.reported(agent.id, input);
    const { held, ...result } = recordReport(notes, agent.id, input, scope.answers);
    if (held && tracked) return { text: "Recorded the report on your board work item. " + held + ", so the card note was left as is." };
    return result;
  });
  return { read, classify, report, ...served };
}

/** Parses the input the way Paseo's tool host does, and runs the tool's body. */
export async function runCommand(table: Record<Command, Tool>, command: Command, input: unknown, context: ToolContext): Promise<ToolResult> {
  const entry = table[command];
  const parsed = entry.input.safeParse(input);
  if (!parsed.success) throw new Error("입력이 맞지 않습니다: " + parsed.error.issues.map(i => (i.path.join(".") || "input") + " " + i.message).join("; "));
  return entry.execute(parsed.data as never, context);
}
