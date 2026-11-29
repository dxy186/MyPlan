/**
 * 「撤销这次应用」：应用 AI 方案前存一份快照，只保留最近一次。
 */
import { loadJSON, saveJSON } from '@/app/utils/planning';
import type { PlanState } from './plan-store';

export type UndoSnapshot = { id: string; state: PlanState; events: unknown[]; diary: unknown[] };
const KEY = '@myplan__undo_apply';

export const saveUndo = (s: UndoSnapshot) => saveJSON(KEY, s);
export const loadUndo = () => loadJSON<UndoSnapshot | null>(KEY, null);
export const clearUndo = () => saveJSON(KEY, null);
