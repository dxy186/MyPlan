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

// ---------- 删除任务后可以「撤销」（误删的找回来） ----------
import { DATA_CHANGED_EVENT } from './breakdown';
import { commitState, loadPlanState } from './plan-store';

const DEL_KEY = '@myplan__undo_delete';
export const TASK_DELETED_EVENT = 'myplan:task-deleted';

/** 删任务之前存一份：删完 10 秒内可以点「撤销」恢复 */
export async function snapshotBeforeDelete(title: string) {
  await saveJSON(DEL_KEY, { title, at: Date.now(), state: await loadPlanState() });
}
export function announceDeleted(title: string) {
  if (typeof window !== 'undefined' && window.dispatchEvent) window.dispatchEvent(new CustomEvent(TASK_DELETED_EVENT, { detail: { title } }));
}
/** 恢复到删之前（只恢复任务，不动其他数据）；返回恢复的任务名 */
export async function undoDelete(): Promise<string | null> {
  const snap = await loadJSON<{ title: string; at: number; state: PlanState } | null>(DEL_KEY, null);
  if (!snap) return null;
  const cur = await loadPlanState();
  // 只把任务恢复回去；计时记录、精力、记忆等用现在的
  await commitState({ ...cur, goals: snap.state.goals, dayOrder: snap.state.dayOrder ?? cur.dayOrder });
  await saveJSON(DEL_KEY, null);
  if (typeof window !== 'undefined' && window.dispatchEvent) {
    window.dispatchEvent(new Event(DATA_CHANGED_EVENT));
    window.dispatchEvent(new Event('myplan:schedule-updated'));
  }
  return snap.title;
}
