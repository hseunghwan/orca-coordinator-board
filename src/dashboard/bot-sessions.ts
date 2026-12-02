// The sessions an Orca bot manages (board.bot-sessions) by session id, read beside the snapshot and given to every card.
import { createContext } from "react";
import type { BotSessions } from "./board-model";

export const BotSessionsContext = createContext<BotSessions>(new Map());
