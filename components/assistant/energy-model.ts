/**
 * 精力模型：今天每个时刻大约多清醒。
 * 用睡眠科学的「双过程模型」（见 app/utils/circadian.ts）：睡眠压力（昨晚几点睡、几点起，最近几晚欠没欠觉）
 * + 生物钟（早上型 / 夜猫子型），再用你自己的打分校准；今天最近一次打分会把「此刻」拉到你说的状态，之后慢慢回到模型。
 */
import { EnergyCost, TimeLog, todayStr } from '@/app/utils/planning';
import { chronotypeLabel, curveLogs, dayCurve, hm } from '@/app/utils/circadian';
import type { ScheduleResult } from '@/app/utils/scheduler';
import type { PlanState } from './plan-store';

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
  /** 今天最清醒 / 午后低谷的时刻（分钟） */
  peakMin: number;
  dipMin: number;
  /** 昨晚睡了几小时；是不是早安卡上填的 */
  sleepH: number;
  sleepFromLog: boolean;
  chrono: string;
  /** 用了多少条你的打分来校准 */
  calN: number;
};

export function forecastToday(state: PlanState, schedule: ScheduleResult | null, now = new Date()): EnergyForecast {
  const today = todayStr();
  const se = state.settings;
  const nowMin = now.getHours() * 60 + now.getMinutes();
  const startMin = se.dayStartMin;
  const endMin = Math.max(startMin + 60, se.dayEndMin - Math.max(0, se.playMinPerDay || 0));
  const dc = dayCurve(curveLogs(state), today, { dayStartMin: se.dayStartMin, shift: se.chronotype?.shift ?? 0, now });
  const basis = dc.anchor
    ? `你 ${hm(dc.anchor.min)} 说的状态（${dc.anchor.score} 分），之后慢慢回到模型`
    : `睡眠 + 生物钟模型（今天还没打分）`;

  // 今天费脑的分钟数：过去看计时记录，之后看排程
  const costOf = new Map<string, EnergyCost>();
  for (const g of state.goals) for (const ms of g.milestones ?? []) for (const t of ms.tasks ?? []) costOf.set(t.id, t.energyCost);
  let highMin = 0;
  for (const l of state.timeLogs as TimeLog[]) {
    if (new Date(l.startAt).toDateString() !== now.toDateString()) continue;
    if (l.taskId && costOf.get(l.taskId) === 'high') highMin += l.minutes || 0;
  }
  for (const i of schedule?.items ?? []) {
    if (i.date === today && i.type === 'task' && i.energyCost === 'high' && i.endMin > nowMin) highMin += i.endMin - Math.max(i.startMin, nowMin);
  }

  const points: EnergyForecast['points'] = [];
  for (let m = startMin; m <= endMin; m += 30) points.push({ min: m, v: dc.at(m), past: m <= nowMin });
  return {
    now: r1(dc.at(nowMin)),
    end: r1(dc.at(endMin)),
    endMin,
    points,
    basis,
    highMin: Math.round(highMin),
    peakMin: dc.peakMin,
    dipMin: dc.dipMin,
    sleepH: dc.sleepH,
    sleepFromLog: dc.night.source === 'log',
    chrono: chronotypeLabel(se.chronotype),
    calN: dc.cal.n,
  };
}


