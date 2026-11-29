/**
 * 正在计时的任务：全应用共用的状态 hook，以及「还要多久 / 做完了 / 先停下」这几个动作。
 */
import { useEffect, useState } from 'react';

import { spentByTask } from '@/app/utils/planning';
import { GapTimer, TIMER_CHANGED_EVENT, loadGapTimer, recordGapTimer, saveGapTimer } from './gap';
import { allTasks, celebrate, commitState, loadPlanState, setTaskDone } from './plan-store';

/** 打开「这段计时怎么处理」的弹窗（任何页面上的「进行中」按钮都发这个） */
export const TIMER_ASK_EVENT = 'myplan:timer-ask';
export function openTimerAsk() {
  if (typeof window !== 'undefined' && window.dispatchEvent) window.dispatchEvent(new Event(TIMER_ASK_EVENT));
}

/** 正在计时的任务（没有就是 null），计时开始 / 结束时自动更新 */
export function useRunningTimer(): GapTimer | null {
  const [t, setT] = useState<GapTimer | null>(null);
  useEffect(() => {
    let alive = true;
    const sync = () => loadGapTimer().then(x => alive && setT(x));
    sync();
    if (typeof window === 'undefined' || !window.addEventListener) return;
    window.addEventListener(TIMER_CHANGED_EVENT, sync);
    return () => {
      alive = false;
      window.removeEventListener(TIMER_CHANGED_EVENT, sync);
    };
  }, []);
  return t;
}

export function elapsedMin(t: GapTimer, now = new Date()) {
  return Math.max(0, Math.floor((now.getTime() - new Date(t.startAt).getTime()) / 60000));
}

/** 还要再做 addMin 分钟：计时继续，这段的计划时长延长；总预估不够就加上去，重新排程 */
export async function extendTimer(t: GapTimer, addMin: number): Promise<void> {
  const el = elapsedMin(t);
  await saveGapTimer({ ...t, plannedMin: el + addMin });
  const st = await loadPlanState();
  const ref = allTasks(st.goals).find(r => r.task.id === t.taskId);
  if (ref) {
    const need = (spentByTask(st.timeLogs).get(t.taskId) ?? 0) + el + addMin;
    if (need > ref.task.estimateMin) {
      ref.task.originalEstimateMin = ref.task.originalEstimateMin ?? ref.task.estimateMin;
      ref.task.estimateMin = need;
    }
  }
  await commitState(st);
}

/** 结束计时：记下这段时间；整个做完了就勾完成，否则剩下的从现在起重新排 */
export async function stopTimer(t: GapTimer, done: boolean): Promise<number> {
  const minutes = await recordGapTimer(t);
  if (done) {
    await setTaskDone(t.taskId, true);
    celebrate(t.title);
  }
  await commitState(await loadPlanState());
  return minutes;
}
