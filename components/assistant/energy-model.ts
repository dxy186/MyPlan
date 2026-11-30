/**
 * 精力模型（电池）：估算「现在的精力」和「今天剩下的走势」。
 * - 起点：今天最近一次精力打卡（早安卡 / 做完一段后的打分 / 一键打卡）；没有就用历史曲线
 * - 做事耗电：费脑 / 中等 / 轻松 每分钟分别 -0.035 / -0.018 / -0.008（费脑的 90 分钟约 -3 分）
 * - 不做事慢慢回到这个时段平常的水平：每分钟 +0.02；玩的时间 +0.03
 * 过去的部分看计时记录，之后的部分看排程。
 */
import { ENERGY_SLOTS, EnergyCost, EnergyLog, EnergySlotKey, TimeLog, predictCurve, todayStr } from '@/app/utils/planning';
import type { ScheduleResult } from '@/app/utils/scheduler';
import type { PlanState } from './plan-store';

const DRAIN: Record<EnergyCost, number> = { high: 0.035, medium: 0.018, low: 0.008 };
const RECOVER = 0.02;
const PLAY_RECOVER = 0.03;

function slotOfMin(m: number): EnergySlotKey {
  const h = Math.floor(m / 60) % 24;
  if (h >= 6 && h < 8) return 'dawn';
  if (h >= 8 && h < 11) return 'morning';
  if (h >= 11 && h < 13) return 'noon';
  if (h >= 13 && h < 17) return 'afternoon';
  if (h >= 17 && h < 19) return 'evening';
  if (h >= 19 && h < 23) return 'night';
  return 'late';
}
const clamp = (x: number) => Math.max(0, Math.min(10, x));
const r1 = (x: number) => Math.round(x * 10) / 10;

export type EnergyForecast = {
  /** 现在大约几分 */
  now: number;
  /** 收工时（玩的时间开始前）大约几分 */
  end: number;
  endMin: number;
  /** 每半小时一个点（从一天开始到收工） */
  points: { min: number; v: number; past: boolean; cost?: EnergyCost | 'play' }[];
  /** 起点从哪来 */
  basis: string;
  /** 今天已经 + 计划做的费脑分钟数 */
  highMin: number;
};

export function forecastToday(state: PlanState, schedule: ScheduleResult | null, now = new Date()): EnergyForecast {
  const today = todayStr();
  const se = state.settings;
  const nowMin = now.getHours() * 60 + now.getMinutes();
  const startMin = se.dayStartMin;
  const endMin = Math.max(startMin + 60, se.dayEndMin - Math.max(0, se.playMinPerDay || 0));
  const curve = predictCurve(state.energyLogs, today);
  // 今天的早安卡：整条曲线往它的方向挪一半
  const morning = state.energyLogs.find(l => l.date === today && l.source === 'morning');
  const shift = morning ? (morning.score - curve[slotOfMin(Math.max(startMin, 8 * 60))]) * 0.5 : 0;
  const target = (m: number) => clamp(curve[slotOfMin(m)] + shift);

  // 起点：今天最近一次打卡（不晚于现在）
  const todayLogs = state.energyLogs
    .filter((l: EnergyLog) => l.date === today && new Date(l.createdAt).getTime() <= now.getTime())
    .sort((a, b) => a.createdAt.localeCompare(b.createdAt));
  const anchor = todayLogs[todayLogs.length - 1];
  const anchorMin = anchor ? new Date(anchor.createdAt).getHours() * 60 + new Date(anchor.createdAt).getMinutes() : startMin;
  let v = anchor ? anchor.score : target(startMin);
  const basis = anchor
    ? `${anchor.source === 'morning' ? '早安卡' : anchor.source === 'block' ? '做完一段后的打分' : '精力打卡'}（${String(Math.floor(anchorMin / 60)).padStart(2, '0')}:${String(anchorMin % 60).padStart(2, '0')}，${anchor.score} 分）`
    : '历史精力规律（今天还没打卡）';

  // 每分钟在做什么：过去看计时记录，之后看排程
  const costOf = new Map<string, EnergyCost>();
  for (const g of state.goals) for (const ms of g.milestones ?? []) for (const t of ms.tasks ?? []) costOf.set(t.id, t.energyCost);
  const acts: { s: number; e: number; c: EnergyCost | 'play' }[] = [];
  for (const l of state.timeLogs as TimeLog[]) {
    const s = new Date(l.startAt);
    if ((l.startAt || '').slice(0, 10) !== today && s.toDateString() !== now.toDateString()) continue;
    const sm = s.getHours() * 60 + s.getMinutes();
    acts.push({ s: sm, e: Math.min(nowMin, sm + (l.minutes || 0)), c: (l.taskId && costOf.get(l.taskId)) || 'medium' });
  }
  for (const i of schedule?.items ?? []) {
    if (i.date !== today) continue;
    if (i.type === 'play') acts.push({ s: Math.max(i.startMin, nowMin), e: i.endMin, c: 'play' });
    else if (i.type === 'task' && i.endMin > nowMin) acts.push({ s: Math.max(i.startMin, nowMin), e: i.endMin, c: i.energyCost ?? 'medium' });
  }
  const at = (m: number) => acts.find(a => m >= a.s && m < a.e)?.c;

  const points: EnergyForecast['points'] = [];
  let nowV = v;
  let highMin = 0;
  for (let m = Math.min(anchorMin, startMin); m <= endMin; m++) {
    const c = at(m);
    if (m >= anchorMin) {
      if (c === 'play') v = Math.min(10, v + PLAY_RECOVER);
      else if (c) v = clamp(v - DRAIN[c]);
      else {
        const t = target(m);
        v = v < t ? Math.min(t, v + RECOVER) : v > t + 0.5 ? v - RECOVER : v;
      }
    }
    if (c === 'high') highMin++;
    if (m === nowMin) nowV = v;
    if (m >= startMin && (m - startMin) % 30 === 0) points.push({ min: m, v: r1(m < anchorMin ? target(m) : v), past: m <= nowMin, cost: c });
  }
  if (nowMin < startMin) nowV = target(nowMin);
  if (nowMin > endMin) nowV = v;
  return { now: r1(nowV), end: r1(v), endMin, points, basis, highMin };
}

export const slotLabelOf = (m: number) => ENERGY_SLOTS.find(s => s.key === slotOfMin(m))?.label ?? '';
