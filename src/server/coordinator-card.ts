// The coordinator's own card. A coordinator the board started lives in the coordinator home (src/orca/home.ts),
// which is never a managed project, so its card would not be on the board. A question it reports there is still
// a decision for the person: the board shows that card, and only while the question is open.
import type { Note, SessionRow } from "../paseo/shared/contract";
import type { Preferences } from "../paseo/server/preferences";
import { managedSessions } from "./session-links";

/** An agent's question on a card that no reply has answered yet (DecisionSender.finish records the answer). */
export function openAgentQuestion(note: Note | undefined, answers: Preferences["answers"], sessionId: string): boolean {
  return note?.kind === "question" && note.origin === "agent" && answers[sessionId]?.noteRevision !== note.revision;
}

/** The coordinator's row when it sits outside the managed projects. A managed coordinator is a managed row already. */
export function unmanagedCoordinatorRow(rows: SessionRow[], scope: Preferences) {
  const id = scope.coordinator;
  if (!id || managedSessions(rows, scope).some(row => row.id === id)) return undefined;
  return rows.find(row => row.id === id);
}

/** The unmanaged coordinator's row while its card holds an open report question: the one card the board adds. */
export function coordinatorQuestionRow(rows: SessionRow[], scope: Preferences, note: Note | undefined) {
  return scope.coordinator && openAgentQuestion(note, scope.answers, scope.coordinator) ? unmanagedCoordinatorRow(rows, scope) : undefined;
}
