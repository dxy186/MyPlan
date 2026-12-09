/**
 * 日程变动提醒：什么时候弹窗
 * 1. 前几天没做完的任务顺延到了今天（排在今天最前面）
 * 2. 今天有任务块到点没开始、已经结束，被往后顺延了（挪到了哪里）
 * 3. 因为前面没做完 / 顺延，有任务在截止前排不下了
 * 同一件事只提醒一次（顺延按天记，排不下按「任务 + 截止日」记）。
 */
import { KEYS, loadJSON, saveJSON, todayStr } from '@/app/utils/planning';
import { ScheduleItem, ScheduleResult } from '@/app/utils/scheduler';

import { MissedBlock, filterUnseenMissed, findMissed, markMissedSeen, matchMoved } from './followup';
import { PlanState, allTasks } from './plan-store';

export type CarryAlert = {
  carried: { taskId: string; title: string; next: ScheduleItem | null }[];
  missed: MissedBlock[];
  /** causes：它前面没做完、被顺延的步骤；crowded：没有直接关系，但时间被顺延过来的任务占了 */
  late: { taskId: string; title: string; due: string; causes: string[]; crowded: boolean }[];
};

export const isEmptyAlert = (a: CarryAlert) => !a.carried.length && !a.missed.length && !a.late.length;

const SEEN_KEY = '@myplan__carry_alert_seen';
type Seen = { carried: string[]; late: string[] };

function firstItem(cur: ScheduleResult, taskId: string): ScheduleItem | null {
  return (
    cur.items
      .filter(i => i.taskId === taskId)
      .sort((a, b) => a.date.localeCompare(b.date) || a.startMin - b.startMin)[0] ?? null
  );
}

/** 纯计算（不读写存储），方便测试 */
export function computeAlert(
  prev: ScheduleResult | null,
  cur: ScheduleResult,
  state: PlanState,
  seen: Seen,
  now = new Date(),
  runningTaskId?: string,
  missedSeen: (items: ScheduleItem[]) => ScheduleItem[] = x => x
): CarryAlert & { seen: Seen } {
  const today = todayStr();
  const refs = allTasks(state.goals);
  const byId = new Map(refs.map(r => [r.task.id, r.task]));
  const titleOf = (id: string) => byId.get(id)?.title ?? '';

  const carried = refs
    .filter(r => r.task.carriedAt === today && !r.task.done && !r.task.split && !seen.carried.includes(`${today}|${r.task.id}`))
    .map(r => ({ taskId: r.task.id, title: r.task.title, next: firstItem(cur, r.task.id) }));

  const missed = matchMoved(missedSeen(findMissed(prev, state, now, runningTaskId)), cur);

  // 排不下的：有截止日、还没做完
  const causeIds = new Set([...carried.map(c => c.taskId), ...missed.map(m => m.item.taskId as string)]);
  const allCarriedToday = refs.filter(r => r.task.carriedAt === today && !r.task.done).map(r => r.task.id);
  const upstream = (id: string) => {
    // 它前面的步骤（依赖、同一个父任务里排在前面的）
    const out = new Set<string>();
    const walk = (x: string, depth: number) => {
      if (depth > 12) return;
      for (const d of byId.get(x)?.deps ?? []) if (!out.has(d)) {
        out.add(d);
        walk(d, depth + 1);
      }
    };
    walk(id, 0);
    return out;
  };
  const late = (cur.unscheduled ?? [])
    .filter(t => t.due && !byId.get(t.id)?.done && !seen.late.includes(`${t.id}|${t.due}`))
    .map(t => {
      const up = upstream(t.id);
      const direct = [...causeIds, ...allCarriedToday].filter(id => up.has(id) || id === t.id);
      const causes = [...new Set(direct.map(titleOf).filter(Boolean))].slice(0, 3);
      return { taskId: t.id, title: t.title, due: t.due as string, causes, crowded: !causes.length && causeIds.size > 0 };
    });

  return {
    carried,
    missed,
    late,
    seen: {
      carried: [...seen.carried.filter(k => k.startsWith(today)), ...carried.map(c => `${today}|${c.taskId}`)],
      late: [...seen.late, ...late.map(l => `${l.taskId}|${l.due}`)].slice(-300),
    },
  };
}

/** 读存储、算提醒、记下已提醒的 */
export async function detectAlert(prev: ScheduleResult | null, cur: ScheduleResult, state: PlanState, now = new Date()): Promise<CarryAlert> {
  const seen = await loadJSON<Seen>(SEEN_KEY, { carried: [], late: [] });
  const running = await loadJSON<{ taskId?: string } | null>('@myplan__gap_timer', null);
  const rawMissed = findMissed(prev, state, now, running?.taskId);
  const unseen = await filterUnseenMissed(rawMissed);
  const unseenIds = new Set(unseen.map(m => m.id));
  const r = computeAlert(prev, cur, state, seen, now, running?.taskId, items => items.filter(i => unseenIds.has(i.id)));
  if (unseen.length) await markMissedSeen(unseen.map(m => m.id));
  await saveJSON(SEEN_KEY, r.seen);
  return { carried: r.carried, missed: r.missed, late: r.late };
}

export async function loadSavedSchedule() {
  return loadJSON<ScheduleResult | null>(KEYS.schedule, null);
}
