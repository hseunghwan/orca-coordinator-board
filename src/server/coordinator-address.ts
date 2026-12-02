// The coordinator's live mail address, kept in coordinator.json in the board data folder for agents outside the
// board, such as an Orca bot handing it coding work. A terminal handle changes when the coordinator restarts, and
// Orca 1.4.285 refuses a reply to mail sent to run:<id> (bot_reply_not_yours), so the file names the terminal.
import { randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import type { SessionId, World } from "../orca";

export type CoordinatorAddress =
  | { readonly address: string; readonly sessionId: string }
  | { readonly address: null; readonly reason: "none" | "not-running" };

export function coordinatorAddress(coordinator: string | null, world: World): CoordinatorAddress {
  if (!coordinator) return { address: null, reason: "none" };
  const session = world.sessions.get(coordinator as SessionId);
  if (!session?.livePty) return { address: null, reason: "not-running" };
  const address = session.surface === "chat" ? "orca_session_id:" + session.id : session.handle;
  return address ? { address, sessionId: session.id } : { address: null, reason: "not-running" };
}

/** Rewrites the file only when the address changed, so its modified time says since when it holds. */
export function publishCoordinatorAddress(path: string, value: CoordinatorAddress): boolean {
  const text = JSON.stringify({ version: 1, ...value }, null, 2) + "\n";
  try {
    if (readFileSync(path, "utf8") === text) return false;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const temp = path + "." + randomUUID();
  try {
    writeFileSync(temp, text, { flag: "wx", mode: 0o600 });
    renameSync(temp, path);
  } finally { rmSync(temp, { force: true }); }
  return true;
}
