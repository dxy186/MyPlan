/**
 * 统一的数据层（全应用共用）：
 * 1. 读写唯一一份任务数据（目标库：目标 → 里程碑 → 任务）、固定日程、偏好
 * 2. 把 AI 返回的操作（新增/修改/完成任务、固定日程）应用到数据上，先预览、确认后再保存
 * 3. 按共用的作息设置，从「现在」开始重新排程
 */
import { learnedPatterns } from './patterns';
import { allowedByRules } from '@/app/utils/habit-rules';
import { EstTask, buildModel, guessKindOrNull, normalizeKind, modelForAi, predictTask } from '@/app/utils/estimate-model';
import { forecastToday } from './energy-model';
import { calibrate, chronotypeLabel, curveLogs, DayCurve, dayCurve, halfHourLookup, hm, SLEEP_TIMES_KEY, SleepTimes, slotCurve } from '@/app/utils/circadian';
import { setMany } from '@/components/storage-batch';

import {
  EnergyCost,
  EnergyLog,
  FixedEvent,
  Goal,
  KEYS,
  PlanTask,
  Quadrant,
  TaskWindow,
  TimeLog,
  addDays,
  goldenSlots,
  hmToMinutes,
  loadJSON,
  minutesToHM,
  normalizeDate,
  predictCurve,
  randomId,
  saveJSON,
  slotLabel,
  speedFactor,
  toDateStr,
  EnergySlotKey,
  todayStr,
  weekdayOf,
} from '@/app/utils/planning';
import { ScheduleItem, ScheduleResult, generateSchedule } from '@/app/utils/scheduler';
import { parseProgressRatio } from './progress-parse';

import { MEMORIES_KEY, Memory, loadMemories } from './habits';

import { DAILY_GOAL_ID, dailyGoal, ensureMigrated } from '@/components/data/migrate';
import { ScheduleSettings, loadScheduleSettings, toScheduleOptions } from '@/components/data/settings';

export { DAILY_GOAL_ID };

export type PlanState = {
  goals: Goal[];
  fixed: FixedEvent[];
  energyLogs: EnergyLog[];
  /** 只记了几点睡 / 几点起的日子（早安卡跳过时填的起床时间） */
  sleepTimes?: SleepTimes;
  /** 今天已经定下来的任务段（见 TodayLock） */
  todayLock?: TodayLock | null;
  timeLogs: TimeLog[];
  /** 用户亲口说过的长期偏好 */
  memories: Memory[];
  /** 作息与排程设置 */
  settings: ScheduleSettings;
  /** 用户在日历里手动调过顺序的日子：日期 → 自动排的任务 id 先后 */
  dayOrder?: Record<string, string[]>;
};

export const DAY_ORDER_KEY = '@myplan_day_order';

export type TaskRef = { task: PlanTask; goal: Goal; milestoneIdx: number };

function safeDate(s?: string) {
  if (!s) return undefined;
  const d = normalizeDate(s);
  return /^\d{4}-\d{2}-\d{2}$/.test(d) ? d : undefined;
}

const PACK_MIGRATION_KEY = '@myplan__migration_pack_subtasks';
/** 一次性：以前拆出来的子任务每步钉在一天（notBefore = due = 那天），改成只按顺序、截止跟父任务 */
async function unpinSubtasks() {
  if (await loadJSON<boolean>(PACK_MIGRATION_KEY, false)) return;
  const goals = await loadJSON<Goal[]>(KEYS.goals, []);
  const today = todayStr();
  let changed = false;
  for (const g of goals)
    for (const m of g.milestones) {
      const parents = new Map(m.tasks.filter(t => t.split).map(t => [t.id, t]));
      for (const p of parents.values()) {
        const kids = m.tasks.filter(t => t.parentId === p.id && !t.done);
        if (!kids.length) continue;
        const first = kids.map(k => k.notBefore).filter(Boolean).sort()[0];
        for (const k of kids) {
          if (k.due && k.due === k.notBefore) {
            if (!p.due || k.due > p.due) p.due = k.due;
            k.due = undefined;
            k.notBefore = first && first > today ? first : undefined;
            changed = true;
          }
        }
      }
    }
  if (changed) await saveJSON(KEYS.goals, goals);
  await saveJSON(PACK_MIGRATION_KEY, true);
}

export async function loadPlanState(): Promise<PlanState> {
  await ensureMigrated();
  await unpinSubtasks();
  const [goals, fixed, energyLogs, timeLogs, memories, settings, dayOrder, sleepTimes, todayLock] = await Promise.all([
    loadJSON<Goal[]>(KEYS.goals, []),
    loadJSON<FixedEvent[]>(KEYS.fixedEvents, []),
    loadJSON<EnergyLog[]>(KEYS.energyLogs, []),
    loadJSON<TimeLog[]>(KEYS.timeLogs, []),
    loadMemories(),
    loadScheduleSettings(),
    loadJSON<Record<string, string[]>>(DAY_ORDER_KEY, {}),
    loadJSON<SleepTimes>(SLEEP_TIMES_KEY, {}),
    loadJSON<TodayLock | null>(TODAY_LOCK_KEY, null),
  ]);
  return { goals, fixed, energyLogs, timeLogs, memories, settings, dayOrder, sleepTimes, todayLock };
}

/**
 * 只是一个截止日（DDL）、不需要自动排时间的任务：
 * 有截止日，没指定「哪天做 / 几点开始」，没拆成子任务，也不是别人的子任务；
 * 或者名字里就写着 DDL / 截止（比如「ESquiz DDL」）。
 * 这类任务只在日历的截止日上显示（红字），不排进日程。要给它留时间，就拆分（🧩）或设开始日期。
 */
export function isDeadlineOnly(t: PlanTask): boolean {
  if (t.split || t.parentId || !t.due) return false;
  if (/ddl|deadline|截止/i.test(t.title)) return true;
  return !t.notBefore && t.startMin === undefined;
}

/**
 * 用户真正设过的「开始」：开始日和截止日不同，或者写了几点开始。
 * 在日历某天直接加的事项 notBefore 会等于截止日——对拆过的 DDL 来说那只是截止，不是开始，
 * 子任务不受它限制，从现在起在截止前排。
 */
export function explicitStart(t: PlanTask): string | undefined {
  if (!t.notBefore) return undefined;
  if (t.startMin !== undefined) return t.notBefore;
  if (t.due && t.notBefore === t.due && (t.split || /ddl|deadline|截止/i.test(t.title))) return undefined;
  return t.notBefore;
}

export function allTasks(goals: Goal[]): TaskRef[] {
  const out: TaskRef[] = [];
  goals.forEach(goal =>
    goal.milestones.forEach((m, milestoneIdx) => m.tasks.forEach(task => out.push({ task, goal, milestoneIdx })))
  );
  return out;
}

/** 每个任务已投入的分钟数（来自时间记录） */
export function spentByTask(logs: TimeLog[]): Map<string, number> {
  const m = new Map<string, number>();
  for (const l of logs) if (l.taskId) m.set(l.taskId, (m.get(l.taskId) ?? 0) + (l.minutes || 0));
  return m;
}

// ---------------------------------------------------------------------------
// 排程：从现在开始，只排剩余工作量
// ---------------------------------------------------------------------------
function nowMinuteRounded(d = new Date()) {
  return Math.ceil((d.getHours() * 60 + d.getMinutes()) / 5) * 5;
}

/** 实际用来排程的速率系数：手动设了就用手动的，否则按时间记录自动算 */
export function effectiveSpeed(state: Pick<PlanState, 'timeLogs' | 'goals' | 'settings'>): number {
  const o = state.settings?.speedOverride;
  if (typeof o === 'number' && o > 0) return o;
  return estimateModelOf(state).global;
}

/** 时长模型（按你做完的任务算：各类型倍数、你 / AI 估的偏差、每页 / 每题用时、波动） */
export function estimateModelOf(state: Pick<PlanState, 'timeLogs' | 'goals'>, now = new Date()) {
  return buildModel(allTasks(state.goals).map(r => r.task as EstTask), state.timeLogs, now);
}

/** 低于这个分算「精力偏低」，高于 HIGH 算「状态很好」 */
export const ENERGY_LOW = 4.5;
export const ENERGY_HIGH = 7.5;

/** 清醒度模型（双过程模型）：某天的清醒曲线；校准只算一次 */
type CurveState = Pick<PlanState, 'energyLogs' | 'settings' | 'sleepTimes'>;
export function curveOfDay(state: CurveState, date: string, now = new Date()): DayCurve {
  const se = state.settings;
  return dayCurve(curveLogs(state), date, { dayStartMin: se.dayStartMin, shift: se.chronotype?.shift ?? 0, now });
}
/** 排程用：每天的曲线（各时段平均 + 每半小时的查表），校准只算一次 */
export function curvesForState(state: CurveState, now = new Date()) {
  const se = state.settings;
  const shift = se.chronotype?.shift ?? 0;
  const logs = curveLogs(state);
  const cal = calibrate(logs, toDateStr(now), se.dayStartMin, shift);
  const cache = new Map<string, DayCurve>();
  const get = (date: string) => {
    if (!cache.has(date)) cache.set(date, dayCurve(logs, date, { dayStartMin: se.dayStartMin, shift, cal, now }));
    return cache.get(date) as DayCurve;
  };
  const slots = new Map<string, Record<EnergySlotKey, number>>();
  const fine = new Map<string, (min: number) => number>();
  return {
    day: get,
    slots: (date: string) => {
      if (!slots.has(date)) slots.set(date, slotCurve(get(date)));
      return slots.get(date) as Record<EnergySlotKey, number>;
    },
    at: (date: string) => {
      if (!fine.has(date)) fine.set(date, halfHourLookup(get(date)));
      return fine.get(date) as (min: number) => number;
    },
  };
}
export function curveForState(state: CurveState, now = new Date()): (date: string) => Record<EnergySlotKey, number> {
  return curvesForState(state, now).slots;
}

/** 今天最近一次精力打卡（5 小时内的才算「现在的状态」） */
export function energyNow(logs: EnergyLog[], now = new Date()): EnergyLog | undefined {
  const today = toDateStr(now);
  return logs
    .filter(l => l.date === today && now.getTime() - new Date(l.createdAt).getTime() < 5 * 3600 * 1000)
    .sort((a, b) => b.createdAt.localeCompare(a.createdAt))[0];
}

/**
 * 精力偏低时今天要往后挪的高耗能任务：没定死今天几点做、截止不是今天的。
 * （截止就是今天的留着，但排程会尽量把它放到之后精力回来的时候）
 */
export function lowEnergyDeferrals(state: PlanState, now = new Date()): PlanTask[] {
  const e = energyNow(state.energyLogs, now);
  if (!e || e.score > ENERGY_LOW) return [];
  const today = toDateStr(now);
  return allTasks(state.goals)
    .map(r => r.task)
    .filter(
      t =>
        !t.done &&
        !t.split &&
        t.energyCost === 'high' &&
        !(t.startMin !== undefined && t.notBefore === today) &&
        (!t.due || t.due > today) &&
        (!t.notBefore || t.notBefore <= today)
    );
}

/** 打完精力卡后：重新排程，并返回一句给用户看的说明（精力一般时返回空字符串） */
export async function afterEnergyLogged(): Promise<string> {
  // 精力怎么影响排程，改成出方案（energy-plan.ts 的 openEnergyPlan，确认才生效）；这里只刷新
  await commitState(await loadPlanState());
  return '';
}

/**
 * 今天费脑任务的上限：设置里的「每天费脑的最多」。
 */
export function highCapToday(state: Pick<PlanState, 'energyLogs' | 'settings'>, now = new Date()): number | undefined {
  const base = state.settings?.maxHighMinPerDay ?? 180;
  if (!base) return undefined;
  // 不再按精力偷偷打折（精力调整走「方案 → 确认」）；只用设置里的上限
  void now;
  return base;
}

/** 正在计时的任务（排程时把它钉在开始计时的那一刻，不当成「错过了」往后顺延） */
export type RunningInfo = { taskId: string; startAt: string };

/** 今天从几点开始排：说了几点起（早安卡 / 跳过时填的）就是起床 + 半小时，没说就按设置 */
function todayStartOf(n: { wake: number; source: string }, se: { dayEndMin: number }): number | undefined {
  return n.source === 'log' ? Math.max(0, Math.min(se.dayEndMin - 60, Math.round((n.wake * 60 + 30) / 5) * 5)) : undefined;
}

// ---------------------------------------------------------------------------
// 今天锁定：今天的安排一旦排好就不自己动（到点没开始、时间过了也不挪），
// 没做完的过了今晚 12 点才顺延。只有你改了这个任务（日期 / 几点 / 时长 / 截止 / 顺序…）、
// 改了作息、或者在跟进里点了「没做，往后排」，它才会重新排。
// ---------------------------------------------------------------------------
export const TODAY_LOCK_KEY = '@myplan__today_lock';
export type TodayLock = {
  date: string;
  items: ScheduleItem[];
  /** 锁定时每个任务的样子：之后这些字段变了（你改过它）就放开重排 */
  sig: Record<string, string>;
  /** 锁定时今天的手动顺序、作息设置：变了就整天重排 */
  ord: string;
  set: string;
};
const taskSig = (t: PlanTask) =>
  JSON.stringify([t.title, t.notBefore ?? null, t.startMin ?? null, !!t.onDay, t.estimateMin, t.due ?? null, t.deps ?? [], t.window ?? null, t.energyCost, t.parentId ?? null]);
const setSig = (state: PlanState, todayStart?: number) => {
  const se = state.settings;
  return JSON.stringify([se.dayStartMin, se.dayEndMin, se.playMinPerDay, se.restDayWeekday, se.maxFocusMin, se.minFocusMin, se.breakMin, se.workDates ?? [], todayStart ?? null]);
};
/** 今天还锁着的段（任务被你改过 / 做完了 / 删了 / 正在计时的，放开） */
export function lockedToday(state: PlanState, today: string, running?: RunningInfo | null, todayStart?: number): ScheduleItem[] {
  const lk = state.todayLock;
  if (!lk || lk.date !== today) return [];
  if (lk.set !== setSig(state, todayStart) || lk.ord !== JSON.stringify(state.dayOrder?.[today] ?? [])) return [];
  const byId = new Map(allTasks(state.goals).map(r => [r.task.id, r.task]));
  const wd = weekdayOf(today);
  const fixedToday = state.fixed.filter(e => (e.date ? e.date === today : e.weekday === wd));
  return lk.items.filter(i => {
    const t = i.taskId ? byId.get(i.taskId) : undefined;
    if (!t || t.done || t.split || t.id === running?.taskId) return false;
    if (lk.sig[t.id] !== taskSig(t)) return false;
    // 今天记过进度 / 计过时：剩下的按实际重新排
    if (state.timeLogs.some(l => l.taskId === t.id && toDateStr(new Date(l.startAt)) === today)) return false;
    // 后来加了固定日程压在上面：放开
    return !fixedToday.some(e => e.startMin < i.endMin && e.endMin > i.startMin);
  });
}
/** 排完以后：把今天的任务段记成新的锁 */
export function buildTodayLock(state: PlanState, schedule: ScheduleResult, today: string, todayStart?: number): TodayLock {
  const items = schedule.items.filter(i => i.date === today && i.type === 'task' && i.taskId);
  const byId = new Map(allTasks(state.goals).map(r => [r.task.id, r.task]));
  const sig: Record<string, string> = {};
  for (const i of items) {
    const t = byId.get(i.taskId as string);
    if (t) sig[t.id] = taskSig(t);
  }
  return { date: today, items, sig, ord: JSON.stringify(state.dayOrder?.[today] ?? []), set: setSig(state, todayStart) };
}
/** 你亲口说「这个今天往后排」（跟进里点「没做，往后排」等）：放开这几个任务 */
export async function releaseToday(ids: string[]) {
  const lk = await loadJSON<TodayLock | null>(TODAY_LOCK_KEY, null);
  if (!lk) return;
  await saveJSON(TODAY_LOCK_KEY, { ...lk, items: lk.items.filter(i => !ids.includes(i.taskId as string)) });
}

export function replan(state: PlanState, now = new Date(), running?: RunningInfo | null, quantile: 'p50' | 'p80' = 'p50'): ScheduleResult {
  // 精力不再偷偷挪任务：说「累 / 有劲」会出一个调整方案，确认才生效
  const deferIds = new Set<string>();
  const tomorrowStr = addDays(toDateStr(now), 1);
  const spent = spentByTask(state.timeLogs);
  // 时长模型：每个任务按类型、谁估的、单位速度校准成「一般要多久」（P50）；检查截止风险时用「不顺的话」（P80）
  const model = estimateModelOf(state, now);
  const habitRules = (state.memories ?? []).flatMap(m => m.rules ?? []);
  const override = state.settings?.speedOverride;
  const quadById = new Map(allTasks(state.goals).map(r => [r.task.id, r.task.quadrant]));
  const dueById = new Map(allTasks(state.goals).map(r => [r.task.id, r.task.due]));
  const taskById = new Map(allTasks(state.goals).map(r => [r.task.id, r.task]));
  const pending = allTasks(state.goals)
    // DDL（只有截止日、没拆）不自动排程
    .filter(r => !r.task.done && !r.task.split && !isDeadlineOnly(r.task))
    .map(r => ({
      ...r.task,
      // 优先级：任务自己的 → 父任务的 → 目标的
      quadrant: r.task.quadrant ?? (r.task.parentId ? quadById.get(r.task.parentId) : undefined) ?? r.goal.quadrant,
      // 子任务没单独设截止时，用父任务的截止
      due: r.task.due ?? (r.task.parentId ? dueById.get(r.task.parentId) : undefined),
      // 父任务设了「开始」：子任务不早于那天；第一步还要不早于那个时间
      ...(() => {
        const p = r.task.parentId ? taskById.get(r.task.parentId) : undefined;
        const ps = p ? explicitStart(p) : undefined;
        if (!p || !ps) return {};
        const nb = !r.task.notBefore || r.task.notBefore < ps ? ps : r.task.notBefore;
        const isFirst = !r.task.deps.some(d => taskById.get(d)?.parentId === p.id);
        return {
          notBefore: nb,
          startMin: r.task.startMin ?? (isFirst && nb === ps ? p.startMin : undefined),
        };
      })(),
      // 刚打卡精力偏低：今天不排难的，挪到明天以后（这是临时的，精力回来或者过了今天就恢复）
      ...(deferIds.has(r.task.id) ? { notBefore: tomorrowStr } : {}),
      // 正在计时：钉在今天开始计时的时间，从那一刻起排剩下的（做着做着不会被挪走）
      ...(running && running.taskId === r.task.id && localDayOf(running.startAt) === todayStr()
        ? { notBefore: todayStr(), startMin: minuteOfIso(running.startAt), running: true }
        : {}),
      // 已经做过一部分的任务，只排剩下的（至少留 15 分钟收尾）
      estimateMin: Math.max(15, predictTask(r.task as EstTask, model, override)[quantile] - (spent.get(r.task.id) ?? 0)),
    }));
  const cv = curvesForState(state, now);
  const todayStartMin = todayStartOf(cv.day(toDateStr(now)).night, state.settings);
  return generateSchedule(pending, state.energyLogs, state.fixed, {
    ...toScheduleOptions(state.settings),
    startDate: todayStr(),
    notBeforeMin: nowMinuteRounded(now),
    // 上面已经按模型校准过了，排程器不再乘
    speedFactor: 1,
    curveFor: cv.slots,
    curveAtFor: cv.at,
    // 今天从你说的起床时间（+ 半小时缓冲）开始排；没说就按设置里的一天开始时间
    ...(todayStartMin !== undefined ? { todayStartMin } : {}),
    // 今天已经定下来的段原样保留（不自己挪；没做完的过了 12 点才顺延）
    preplaced: lockedToday(state, toDateStr(now), running, todayStartMin),
    highCapToday: highCapToday(state, now),
    dayOrder: state.dayOrder,
    firstIds: pending.filter(t => t.carriedAt).map(t => t.id),
    // 习惯规则：对所有没做完的任务生效
    allowedFor: habitRules.length ? (t, d) => allowedByRules(habitRules, t, d) : undefined,
  });
}

/**
 * 找出「前面的日子排了、没做完、顺延过来」的任务，标上 carriedAt（做完就不再算）。
 * 依据：上一次保存的排程里，这个任务有排在今天之前的块。
 */
function localDayOf(iso: string) {
  const d = new Date(iso);
  return toDateStr(d);
}
function minuteOfIso(iso: string) {
  const d = new Date(iso);
  return d.getHours() * 60 + d.getMinutes();
}

export function markCarried(state: PlanState, prev: ScheduleResult | null, today = todayStr()): number {
  if (!prev?.items?.length) return 0;
  const past = new Set(prev.items.filter(i => i.type === 'task' && i.taskId && i.date < today).map(i => i.taskId as string));
  let n = 0;
  for (const r of allTasks(state.goals)) {
    // 每顺延一天就更新成那天（连着几天没做的，每天都算「今天顺延过来的」）
    if (r.task.done || r.task.split || (r.task.carriedAt && r.task.carriedAt >= today) || !past.has(r.task.id)) continue;
    r.task.carriedAt = today;
    n++;
  }
  return n;
}

// ---------------------------------------------------------------------------
// AI 操作
// ---------------------------------------------------------------------------
export type AssistantAction =
  | {
      type: 'add_task';
      title: string;
      estimateMin?: number;
      energyCost?: EnergyCost;
      due?: string;
      notBefore?: string;
      /** 那天几点开始 HH:MM（配合 notBefore） */
      startTime?: string;
      window?: TaskWindow;
      tag?: string;
      quadrant?: Quadrant;
      goal?: string;
      note?: string;
      /** notBefore = 就放在这天做（不是最早开始） */
      onDay?: boolean;
      /** 时长是用户亲口说的 / 按他说的速度算的：排程不再按速率系数缩放 */
      exact?: boolean;
      /** 任务类型 */
      kind?: string;
      /** 开放式（做到够好为止）= true；有明确终点 = false */
      open?: boolean;
      /** 预估是谁给的（AI 的方案由界面标成 ai） */
      by?: 'ai' | 'me';
    }
  | {
      type: 'update_task';
      taskId: string;
      title?: string;
      estimateMin?: number;
      energyCost?: EnergyCost;
      due?: string | null;
      notBefore?: string | null;
      startTime?: string | null;
      window?: TaskWindow | null;
      tag?: string | null;
      quadrant?: Quadrant | null;
      kind?: string;
      open?: boolean;
      onDay?: boolean;
      by?: 'ai' | 'me';
    }
  | {
      type: 'split_task';
      /** 拆已有任务时填 id；拆一个新的大任务时不填 id，填 title 等字段 */
      taskId?: string;
      title?: string;
      due?: string;
      /** 从哪天开始做（第一步不早于这天） */
      notBefore?: string;
      startTime?: string;
      tag?: string;
      quadrant?: Quadrant;
      goal?: string;
      steps: { title: string; estimateMin?: number; energyCost?: EnergyCost; date?: string; startTime?: string; note?: string; kind?: string; open?: boolean; onDay?: boolean }[];
      /** 时长是用户亲口说的 / 按他说的速度算的 */
      exact?: boolean;
      kind?: string;
      open?: boolean;
      by?: 'ai' | 'me';
    }
  | { type: 'add_diary'; text: string; date?: string }
  | { type: 'add_event'; title: string; date: string; yearly?: boolean; time?: string }
  | { type: 'complete_task'; taskId: string }
  | {
      /** 记录进展：做了一部分（「只学了 2 页」）。会写进时间记录和复盘，并按实际速度改剩下的预估 */
      type: 'log_progress';
      taskId: string;
      /** 进展说明，用用户的话写：「7 页只学了 2 页」 */
      note: string;
      /** 这次做了多少分钟（用户说了才填；已经用计时记过的不要重复填） */
      minutes?: number;
      /** 这个任务完成了几成（0–1），比如 7 页做了 2 页 = 0.29 */
      doneRatio?: number;
    }
  | { type: 'delete_task'; taskId: string }
  | {
      type: 'add_subtask';
      /** 父任务 id：还没拆过的任务会变成父任务 */
      parentId: string;
      title: string;
      estimateMin?: number;
      energyCost?: EnergyCost;
      /** 这一步哪天做（可省略） */
      date?: string;
      /** 必须在这天之前（含）做完 */
      due?: string;
      startTime?: string;
      /** 插在哪一步前面（同一个父任务下已有子任务的 id）；不填 = 加在最后 */
      beforeId?: string;
      onDay?: boolean;
      kind?: string;
      open?: boolean;
      by?: 'ai' | 'me';
    }
  | {
      type: 'add_fixed_event';
      title: string;
      date?: string;
      weekday?: number;
      start: string;
      end: string;
      kind?: FixedEvent['kind'];
    }
  | { type: 'delete_fixed_event'; eventId: string }
  | { type: 'remember'; text: string }
  | { type: 'forget'; memoryId: string };

export type AppliedChange = { action: AssistantAction; summary: string; ok: boolean };

const COST_CN: Record<EnergyCost, string> = { high: '高耗能', medium: '中耗能', low: '低耗能' };
const WINDOW_CN: Record<TaskWindow, string> = { morning: '上午', afternoon: '下午', evening: '晚上' };
const WEEKDAY_CN = ['周日', '周一', '周二', '周三', '周四', '周五', '周六'];
const COSTS: EnergyCost[] = ['high', 'medium', 'low'];
const WINDOWS: TaskWindow[] = ['morning', 'afternoon', 'evening'];

function clone<T>(v: T): T {
  return JSON.parse(JSON.stringify(v));
}

/** "14:30" / "14：30" → 870；无效返回 undefined */
export type SplitStep = {
  title: string;
  estimateMin: number;
  energyCost: EnergyCost;
  date: string;
  note?: string;
  /** 这一步几点开始（分钟）：细化已经排好的时间段时用，填了就钉在那天那个时间 */
  startMin?: number;
  kind?: string;
  open?: boolean;
  /** 这一步必须在这天之前（含）做完 */
  due?: string;
  /** 就放在 date 那天做 */
  onDay?: boolean;
};

/**
 * 把一个任务拆成子任务（就地修改 goals）：原任务留着当「父任务」（split=true，不单独排程，
 * 完成状态跟随子任务），步骤作为子任务紧跟在它下面，按顺序依赖，每一步固定在分到的那天做。
 * 🧩 拆解和 AI 的 split_task 都用这一个函数，所以格式完全一样。
 */
export function splitTaskInGoals(goals: Goal[], taskId: string, steps: SplitStep[], opts?: { keepDates?: boolean }): PlanTask[] {
  const ref = allTasks(goals).find(r => r.task.id === taskId);
  if (!ref) throw new Error('找不到这个任务');
  if (steps.length === 0) throw new Error('没有步骤');
  const original = ref.task;
  const now = new Date().toISOString();
  // 子任务不再一步钉一天：只按先后顺序、在父任务截止前尽量往前排，时间够的话一天可以做好几步。
  // 第一步的日期如果在以后，就作为整组最早开始的日子。
  // 原任务设过「开始」的，子任务不早于那天（以及那个时间）
  // 日历上直接加的 DDL（开始 = 截止）不算开始，子任务从现在起排
  const ownStart = original.due && original.notBefore === original.due && original.startMin === undefined ? undefined : original.notBefore;
  const earliest = [steps[0].date, ownStart ?? ''].sort().pop() as string;
  const startDay = earliest > todayStr() ? earliest : ownStart && original.startMin !== undefined ? ownStart : undefined;
  let prevId: string | undefined;
  const newTasks: PlanTask[] = steps.map(st => {
    const id = randomId();
    const t: PlanTask = {
      id,
      title: st.title,
      estimateMin: st.estimateMin,
      energyCost: st.energyCost,
      notBefore: startDay,
      deps: prevId ? [prevId] : [],
      done: false,
      note: st.note || undefined,
      createdAt: now,
      parentId: original.id,
      // 步骤没单独给类型：先看步骤标题能不能猜出来，猜不出就跟父任务
      kind: normalizeKind(st.kind) ?? guessKindOrNull(st.title) ?? normalizeKind(original.kind) ?? guessKindOrNull(original.title) ?? undefined,
      ...(normalizeKind(st.kind) ? { kindBy: 'ai' as const } : {}),
      ...(st.open !== undefined ? { clarity: st.open ? 'open' : 'clear' } : original.clarity ? { clarity: original.clarity } : {}),
    };
    // 指定了几点做的步骤：钉在那天那个时间（细化之前排好的时间段）
    if (st.startMin !== undefined) {
      t.notBefore = st.date;
      t.startMin = st.startMin;
    } else if (opts?.keepDates && st.date > (t.notBefore ?? '')) {
      // 对话里的方案说了哪天做：不早于那天（那天排满了才往后顺延）
      t.notBefore = st.date;
    }
    // 用户说了「放到某天」：那天就是截止，不会悄悄挪到第二天，也不受每天费脑上限
    if (st.due) {
      t.due = st.due;
      if (!t.notBefore || t.notBefore > st.due) t.notBefore = st.due;
    }
    if (st.onDay && st.date) {
      t.notBefore = st.date;
      t.onDay = true;
    }
    prevId = id;
    return t;
  });
  newTasks[0].deps = [...original.deps];
  if (original.startMin !== undefined && startDay === ownStart && newTasks[0].startMin === undefined) newTasks[0].startMin = original.startMin;
  const lastId = newTasks[newTasks.length - 1].id;
  for (const r of allTasks(goals)) {
    if (r.task.id !== original.id) r.task.deps = r.task.deps.map(d => (d === original.id ? lastId : d));
  }
  const old = new Set(descendantIds(goals, original.id));
  const milestone = ref.goal.milestones[ref.milestoneIdx];
  milestone.tasks = milestone.tasks.filter(t => !old.has(t.id));
  const idx = milestone.tasks.findIndex(t => t.id === original.id);
  original.split = true;
  original.done = false;
  delete original.doneAt;
  original.estimateMin = steps.reduce((k, x) => k + x.estimateMin, 0);
  if (!original.due) original.due = steps[steps.length - 1].date;
  milestone.tasks.splice(idx + 1, 0, ...newTasks);
  return newTasks;
}

/** 清洗 AI 给的步骤：标题必填，时长 5–240，日期不早于今天且后一步不早于前一步 */
export function cleanSteps(raw: unknown): SplitStep[] {
  const today = todayStr();
  const list = Array.isArray(raw) ? raw : [];
  const out: SplitStep[] = list
    .filter((x: any) => x && String(x.title || '').trim())
    .slice(0, 12)
    .map((x: any) => {
      const d = safeDate(x.date);
      return {
        title: String(x.title).trim(),
        estimateMin: Math.max(5, Math.min(240, Math.round(Number(x.estimateMin) || 30))),
        energyCost: (['high', 'medium', 'low'] as EnergyCost[]).includes(x.energyCost) ? x.energyCost : 'medium',
        date: d && d >= today ? d : today,
        note: x.note ? String(x.note) : undefined,
        startMin: x.startTime ? parseHM(String(x.startTime)) : undefined,
        kind: normalizeKind(x.kind),
        open: typeof x.open === 'boolean' ? x.open : undefined,
        due: safeDate(x.due) ?? undefined,
        onDay: x.onDay === true ? true : undefined,
      };
    });
  for (let k = 1; k < out.length; k++) if (out[k].date < out[k - 1].date) out[k].date = out[k - 1].date;
  return out;
}

/** 新加的任务和已有的没做完的任务很像（多半是同一件事又排了一遍）：在方案里提醒一句 */
export function similarNote(goals: Goal[], selfId: string, title: string): string {
  const norm = (x: string) => x.replace(/[\s，,。.、:：（）()【】「」"'!！?？~～—–-]/g, '').toLowerCase();
  const a = norm(title);
  if (a.length < 3) return '';
  const grams = new Set<string>();
  for (let i = 0; i + 3 <= a.length; i++) grams.add(a.slice(i, i + 3));
  const hit = allTasks(goals)
    .map(r => r.task)
    .filter(t => t.id !== selfId && !t.done && !t.parentId)
    .find(t => {
      const b = norm(t.title);
      let n = 0;
      // 共同的三字片段：两段以上算像；英文 / 数字片段（比如 ppt、es pre）更有区分度，一段就算
      for (let i = 0; i + 3 <= b.length; i++) {
        const g = b.slice(i, i + 3);
        if (grams.has(g)) n += /^[a-z0-9]{3}$/.test(g) ? 2 : 1;
      }
      return n >= 2 || (b.length >= 3 && (a.includes(b) || b.includes(a)));
    });
  return hit ? `　⚠️ 已经有个很像的「${hit.title}」还没做完，是不是重复了？不需要的话到任务页删掉旧的` : '';
}

/** 手动定了几点的任务和固定日程冲突时的提示（以任务为主，照样排在那个时间） */
export function clashNote(fixed: FixedEvent[], t: PlanTask): string {
  if (t.startMin === undefined || !t.notBefore) return '';
  const end = t.startMin + t.estimateMin;
  const wd = weekdayOf(t.notBefore);
  const hit = fixed.filter(e => (e.date ? e.date === t.notBefore : e.weekday === wd) && e.startMin < end && e.endMin > (t.startMin as number));
  return hit.length
    ? `\n⚠️ 注意：${t.notBefore.slice(5)} ${minutesToHM(t.startMin)}–${minutesToHM(end)} 和固定日程「${hit.map(e => `${e.title} ${minutesToHM(e.startMin)}–${minutesToHM(e.endMin)}`).join('、')}」冲突，按你定的时间排`
    : '';
}

const QUADS: Quadrant[] = ['important_urgent', 'not_important_urgent', 'important_not_urgent', 'not_important_not_urgent'];
const QUAD_CN: Record<Quadrant, string> = {
  important_urgent: '重要紧急',
  not_important_urgent: '不重要紧急',
  important_not_urgent: '重要不紧急',
  not_important_not_urgent: '不重要不紧急',
};

export function parseHM(v: unknown): number | undefined {
  const m = String(v ?? '').trim().replace('：', ':').match(/^(\d{1,2}):(\d{2})$/);
  if (!m) return undefined;
  const h = Number(m[1]);
  const mi = Number(m[2]);
  if (h > 23 || mi > 59) return undefined;
  return h * 60 + mi;
}

function validMin(n: unknown) {
  const v = Math.round(Number(n));
  return Number.isFinite(v) && v >= 5 && v <= 60 * 40 ? v : undefined;
}

function findGoalForAdd(goals: Goal[], name?: string): Goal {
  const q = (name || '').trim();
  if (q) {
    const hit =
      goals.find(g => g.title === q) || goals.find(g => g.title.includes(q) || q.includes(g.title));
    if (hit && hit.milestones.length > 0) return hit;
    // 新目标：AI 拆解出来的一组任务归到同名目标下
    if (q !== '日常安排' && q !== '日常') {
      const g: Goal = {
        ...dailyGoal(),
        id: randomId(),
        title: q,
        specific: '',
        milestones: [{ id: randomId(), title: q, tasks: [] }],
        source: 'ai',
      };
      goals.push(g);
      return g;
    }
  }
  let daily = goals.find(g => g.id === DAILY_GOAL_ID);
  if (!daily) {
    daily = dailyGoal();
    goals.push(daily);
  }
  return daily;
}

function describeTask(t: Partial<PlanTask>) {
  const bits: string[] = [];
  if (t.estimateMin) bits.push(`约 ${t.estimateMin} 分钟`);
  if (t.energyCost) bits.push(COST_CN[t.energyCost]);
  // 先说哪天做，再说截止
  const md = (d: string) => `${Number(d.slice(5, 7))}/${Number(d.slice(8, 10))}`;
  if (t.notBefore) bits.push(`${md(t.notBefore)}${t.startMin !== undefined ? ` ${minutesToHM(t.startMin)}` : ''} ${t.onDay ? '做' : '起'}`);
  if (t.due) bits.push(`截止 ${md(t.due)}`);
  if (t.window) bits.push(`偏好${WINDOW_CN[t.window]}`);
  return bits.join('，');
}

/** 在副本上应用操作，返回新状态和每条操作的说明（不保存） */
export function applyActions(
  state: PlanState,
  actions: AssistantAction[]
): { next: PlanState; changes: AppliedChange[] } {
  const next = clone(state);
  const changes: AppliedChange[] = [];
  const find = (id: string) => allTasks(next.goals).find(r => r.task.id === id);

  for (const a of actions) {
    try {
      switch (a.type) {
        case 'add_task': {
          const title = String(a.title || '').trim();
          if (!title) throw new Error('缺少任务名');
          const goal = findGoalForAdd(next.goals, a.goal);
          const task: PlanTask = {
            id: randomId(),
            title,
            estimateMin: validMin(a.estimateMin) ?? 60,
            energyCost: COSTS.includes(a.energyCost as EnergyCost) ? (a.energyCost as EnergyCost) : 'medium',
            due: safeDate(a.due),
            notBefore: safeDate(a.notBefore) ?? (parseHM(a.startTime) !== undefined ? todayStr() : undefined),
            ...(a.onDay && safeDate(a.notBefore) ? { onDay: true } : {}),
            startMin: parseHM(a.startTime),
            tag: a.tag && String(a.tag).trim() ? String(a.tag).trim().slice(0, 12) : undefined,
            quadrant: QUADS.includes(a.quadrant as Quadrant) ? (a.quadrant as Quadrant) : undefined,
            window: WINDOWS.includes(a.window as TaskWindow) ? a.window : undefined,
            note: a.note ? String(a.note) : undefined,
            deps: [],
            done: false,
            createdAt: new Date().toISOString(),
            ...(a.exact ? { exact: true } : {}),
            ...(normalizeKind(a.kind) ? { kind: normalizeKind(a.kind), kindBy: a.by === 'ai' ? ('ai' as const) : ('me' as const) } : {}),
            ...(typeof a.open === 'boolean' ? { clarity: a.open ? ('open' as const) : ('clear' as const) } : {}),
            ...(a.by === 'ai' && !a.exact ? { estimateBy: 'ai' as const } : {}),
          };
          goal.milestones[0].tasks.push(task);
          changes.push({ action: a, ok: true, summary: `➕ 新增「${title}」（${describeTask(task)}）→ ${goal.title}${clashNote(next.fixed, task)}${similarNote(next.goals, task.id, title)}` });
          break;
        }
        case 'update_task': {
          const ref = find(a.taskId);
          if (!ref) throw new Error('找不到这个任务');
          const t = ref.task;
          const before = t.title;
          if (a.title && String(a.title).trim()) t.title = String(a.title).trim();
          const est = validMin(a.estimateMin);
          if (est && est !== t.estimateMin) {
            if (!(spentByTask(next.timeLogs).get(t.id) ?? 0)) {
              // 还没开始做就改预估：是重新估了一次，不是超时，新预估算「最初预估」
              delete t.originalEstimateMin;
              if (a.by === 'ai') t.estimateBy = 'ai';
              else delete t.estimateBy;
            } else if (t.originalEstimateMin === undefined) {
              // 做到一半追加时间：记下原始预估，速率要用它
              t.originalEstimateMin = t.estimateMin;
            }
            t.estimateMin = est;
          }
          if (a.kind !== undefined) {
            t.kind = normalizeKind(a.kind);
            if (t.kind) t.kindBy = a.by === 'ai' ? 'ai' : 'me';
            else delete t.kindBy;
          }
          if (typeof a.open === 'boolean') t.clarity = a.open ? 'open' : 'clear';
          if (a.energyCost && COSTS.includes(a.energyCost)) t.energyCost = a.energyCost;
          if (a.due !== undefined) t.due = a.due === null ? undefined : safeDate(a.due) ?? t.due;
          if (a.notBefore !== undefined) t.notBefore = a.notBefore === null ? undefined : safeDate(a.notBefore);
          if (!t.notBefore) delete t.onDay;
          else if (a.onDay !== undefined) t.onDay = a.onDay || undefined;
          if (a.quadrant !== undefined) t.quadrant = QUADS.includes(a.quadrant as Quadrant) ? (a.quadrant as Quadrant) : undefined;
          if (a.tag !== undefined) t.tag = a.tag && String(a.tag).trim() ? String(a.tag).trim().slice(0, 12) : undefined;
          if (a.startTime !== undefined) {
            t.startMin = a.startTime === null ? undefined : parseHM(a.startTime);
            if (t.startMin !== undefined && !t.notBefore) t.notBefore = todayStr();
          }
          if (a.window !== undefined) t.window = a.window && WINDOWS.includes(a.window) ? a.window : undefined;
          changes.push({
            action: a,
            ok: true,
            summary: `✏️ 调整「${before}」${before !== t.title ? ` → 「${t.title}」` : ''}（${describeTask(t)}）${clashNote(next.fixed, t)}`,
          });
          break;
        }
        case 'split_task': {
          const steps = cleanSteps(a.steps);
          if (steps.length < 2) throw new Error('至少要拆成 2 步');
          let id = a.taskId;
          if (id) {
            if (!find(id)) throw new Error('找不到这个任务');
          } else {
            const title = String(a.title || '').trim();
            if (!title) throw new Error('缺少任务名');
            const goal = findGoalForAdd(next.goals, a.goal);
            id = randomId();
            goal.milestones[0].tasks.push({
              id,
              title,
              estimateMin: steps.reduce((k, x) => k + x.estimateMin, 0),
              energyCost: 'medium',
              due: safeDate(a.due),
              notBefore: safeDate(a.notBefore),
              startMin: safeDate(a.notBefore) ? parseHM(a.startTime) : undefined,
              tag: a.tag && String(a.tag).trim() ? String(a.tag).trim().slice(0, 12) : undefined,
              quadrant: QUADS.includes(a.quadrant as Quadrant) ? (a.quadrant as Quadrant) : undefined,
              deps: [],
              done: false,
              createdAt: new Date().toISOString(),
              ...(normalizeKind(a.kind) ? { kind: normalizeKind(a.kind), kindBy: a.by === 'ai' ? ('ai' as const) : ('me' as const) } : {}),
              ...(typeof a.open === 'boolean' ? { clarity: a.open ? ('open' as const) : ('clear' as const) } : {}),
            });
          }
          const parent = find(id)!.task;
          if (a.taskId && normalizeKind(a.kind)) {
            parent.kind = normalizeKind(a.kind);
            parent.kindBy = a.by === 'ai' ? 'ai' : 'me';
          }
          // 拆已有任务时也可以顺便设开始日期（「12/8 开始做」）
          if (a.taskId && safeDate(a.notBefore)) {
            parent.notBefore = safeDate(a.notBefore);
            if (a.startTime !== undefined) parent.startMin = parseHM(a.startTime);
          }
          // AI 在对话里给的方案：每一步按它说的那天做（不早于那天），几点也写了就钉在那个时间
          const kids = splitTaskInGoals(next.goals, id, steps, { keepDates: true });
          if (a.exact) for (const k of kids) k.exact = true;
          else if (a.by === 'ai') for (const k of kids) k.estimateBy = 'ai';
          changes.push({
            action: a,
            ok: true,
            summary: `🧩 把「${parent.title}」拆成 ${steps.length} 步${a.taskId ? '' : similarNote(next.goals, parent.id, parent.title)}：${steps.map(x => `${x.date.slice(5)} ${x.title}（${x.estimateMin} 分）`).join('；')}`,
          });
          break;
        }
        case 'add_event': {
          // 重要事件单独存（components/data/events.ts），这里只检查；真正写入在界面里
          const title = String(a.title || '').trim();
          const d = safeDate(a.date);
          if (!title || !d) throw new Error('重要事件要有名字和日期');
          changes.push({
            action: a,
            ok: true,
            summary: `⭐ 重要事件：${d.slice(5)}${a.time ? ' ' + a.time : ''} ${title}${a.yearly ? '（每年）' : ''}`,
          });
          break;
        }
        case 'add_diary': {
          // 日记单独存（components/data/diary.ts），这里只检查内容、生成说明；真正写入在界面里
          const text = String(a.text || '').trim();
          if (!text) throw new Error('日记内容是空的');
          const d = safeDate(a.date) ?? todayStr();
          changes.push({ action: a, ok: true, summary: `📔 写进 ${d.slice(5)} 的日记：${text.length > 40 ? text.slice(0, 40) + '…' : text}` });
          break;
        }
        case 'complete_task': {
          const ref = find(a.taskId);
          if (!ref) throw new Error('找不到这个任务');
          ref.task.done = true;
          ref.task.doneAt = new Date().toISOString();
          setChildrenDone(next.goals, ref.task.id, true);
          markGoalCompletion(ref.goal);
          changes.push({ action: a, ok: true, summary: `✅ 完成「${ref.task.title}」` });
          break;
        }
        case 'log_progress': {
          const ref = find(a.taskId);
          if (!ref) throw new Error('找不到这个任务');
          const note = String(a.note || '').trim() || '做了一部分';
          const spentNow = (spentByTask(next.timeLogs).get(ref.task.id) ?? 0) + Math.max(0, Number(a.minutes) || 0);
          ref.task.progressNote = `${todayStr().slice(5)} ${note}`;
          let est = '';
          // 没点完成比例、但话里写了（「7 页学了 2 页」「3/10」「30%」）：从话里读
          const r = Number(a.doneRatio) || parseProgressRatio(note) || 0;
          ref.task.progressLog = [
            ...(ref.task.progressLog ?? []),
            { at: new Date().toISOString(), note, ...(r > 0 && r < 1 ? { ratio: Math.round(r * 100) / 100 } : {}), ...(Number(a.minutes) > 0 ? { minutes: Math.round(Number(a.minutes)) } : {}) },
          ].slice(-20);
          if (r > 0 && r < 1 && spentNow > 0) {
            // 按实际速度：已投入 ÷ 完成比例 = 总共要多久
            const total = Math.max(spentNow + 15, Math.round(spentNow / r));
            ref.task.originalEstimateMin = ref.task.originalEstimateMin ?? ref.task.estimateMin;
            ref.task.estimateMin = total;
            est = `；按实际速度，预估改为共 ${total} 分钟（还要约 ${total - spentNow} 分钟）`;
          }
          changes.push({
            action: a,
            ok: true,
            summary: `📝 记录进展「${ref.task.title}」：${note}${spentNow ? `（已投入 ${spentNow} 分钟）` : ''}${est}`,
          });
          break;
        }
        case 'add_subtask': {
          const ref = find(a.parentId);
          if (!ref) throw new Error('找不到父任务');
          if (ref.task.parentId) throw new Error('子任务下面不能再加子任务');
          const title = String(a.title || '').trim();
          if (!title) throw new Error('缺少子任务名');
          const est = Math.max(5, Math.min(480, Math.round(Number(a.estimateMin) || 30)));
          const cost: EnergyCost = (['high', 'medium', 'low'] as EnergyCost[]).includes(a.energyCost as EnergyCost)
            ? (a.energyCost as EnergyCost)
            : ref.task.energyCost || 'medium';
          const date = safeDate(a.date);
          const sm = a.startTime ? parseHM(String(a.startTime)) : undefined;
          const parent = ref.task;
          let child: PlanTask;
          if (!parent.split) {
            // 第一次手动加子任务：原任务变成父任务，这一步是它的第一个子任务
            child = splitTaskInGoals(next.goals, parent.id, [{ title, estimateMin: est, energyCost: cost, date: date || todayStr() }])[0];
          } else if (a.beforeId && allTasks(next.goals).some(r => r.task.id === a.beforeId && r.task.parentId === parent.id)) {
            // 插在某一步前面：新的一步接在那步原来的前一步后面，那步改成接在新的一步后面
            const kids = allTasks(next.goals).filter(r => r.task.parentId === parent.id).map(r => r.task);
            const nextStep = kids.find(k => k.id === a.beforeId) as PlanTask;
            const kidIds = new Set(kids.map(k => k.id));
            child = {
              id: randomId(),
              title,
              estimateMin: est,
              energyCost: cost,
              notBefore: nextStep.notBefore,
              deps: [...nextStep.deps],
              done: false,
              createdAt: new Date().toISOString(),
              parentId: parent.id,
            };
            nextStep.deps = [...nextStep.deps.filter(d => !kidIds.has(d) && !parent.deps.includes(d)), child.id];
            const m = ref.goal.milestones[ref.milestoneIdx];
            const at = m.tasks.findIndex(t => t.id === nextStep.id);
            m.tasks.splice(at < 0 ? m.tasks.length : at, 0, child);
            parent.estimateMin = kids.reduce((k, t) => k + t.estimateMin, 0) + est;
            if (parent.done) {
              parent.done = false;
              delete parent.doneAt;
            }
          } else {
            const kids = allTasks(next.goals).filter(r => r.task.parentId === parent.id).map(r => r.task);
            const last = kids[kids.length - 1];
            child = {
              id: randomId(),
              title,
              estimateMin: est,
              energyCost: cost,
              notBefore: last?.notBefore,
              deps: last ? [last.id] : [...parent.deps],
              done: false,
              createdAt: new Date().toISOString(),
              parentId: parent.id,
            };
            // 原来排在最后一步之后的任务，改成排在新的这步之后
            if (last) {
              for (const r of allTasks(next.goals)) {
                if (r.task.parentId !== parent.id && r.task.deps.includes(last.id)) {
                  r.task.deps = r.task.deps.map(d => (d === last.id ? child.id : d));
                }
              }
            }
            const m = ref.goal.milestones[ref.milestoneIdx];
            const lastIdx = Math.max(m.tasks.findIndex(t => t.id === parent.id), ...kids.map(k => m.tasks.findIndex(t => t.id === k.id)));
            m.tasks.splice(lastIdx + 1, 0, child);
            parent.estimateMin = kids.reduce((k, t) => k + t.estimateMin, 0) + est;
            if (parent.done) {
              parent.done = false;
              delete parent.doneAt;
            }
          }
          if (date) child.notBefore = date;
          if (safeDate(a.due)) child.due = safeDate(a.due) as string;
          child.kind = normalizeKind(a.kind) ?? guessKindOrNull(title) ?? normalizeKind(parent.kind) ?? guessKindOrNull(parent.title) ?? undefined;
          if (normalizeKind(a.kind)) child.kindBy = a.by === 'ai' ? 'ai' : 'me';
          if (typeof a.open === 'boolean') child.clarity = a.open ? 'open' : 'clear';
          else if (parent.clarity) child.clarity = parent.clarity;
          if (a.by === 'ai') child.estimateBy = 'ai';
          if (a.onDay && date) child.onDay = true;
          if (sm !== undefined && child.notBefore) child.startMin = sm;
          else if (date) delete child.startMin;
          changes.push({
            action: a,
            ok: true,
            summary: `➕ 给「${parent.title}」加了子任务「${title}」（${est} 分钟${date ? `，${date.slice(5)} 起` : ''}${
              a.beforeId ? `，排在「${allTasks(next.goals).find(r => r.task.id === a.beforeId)?.task.title ?? ''}」前面` : ''
            }）`,
          });
          break;
        }
        case 'delete_task': {
          const ref = find(a.taskId);
          if (!ref) throw new Error('找不到这个任务');
          const m = ref.goal.milestones[ref.milestoneIdx];
          const kill = new Set([ref.task.id, ...descendantIds(next.goals, ref.task.id)]);
          m.tasks = m.tasks.filter(t => !kill.has(t.id));
          // 删掉链条中间的一步：后面依赖它的，改成依赖它前面的那步，顺序不断
          const parentRef = ref.task.parentId ? find(ref.task.parentId) : undefined;
          const lastChild = !!parentRef && !allTasks(next.goals).some(r => r.task.parentId === parentRef.task.id);
          // 子任务全删光了：原来接在它后面的任务改回接在父任务后面
          const inherit = lastChild ? [parentRef!.task.id] : ref.task.deps.filter(d => !kill.has(d));
          for (const r of allTasks(next.goals)) {
            if (r.task.deps.some(d => kill.has(d))) {
              r.task.deps = [...new Set([...r.task.deps.filter(d => !kill.has(d)), ...inherit])];
            }
          }
          // 删的是子任务：父任务的总时长跟着变；子任务删光了，父任务变回普通任务
          const parent = parentRef;
          if (parent) {
            const left = allTasks(next.goals).filter(r => r.task.parentId === parent.task.id).map(r => r.task);
            if (left.length === 0) {
              delete parent.task.split;
              parent.task.estimateMin = Math.max(5, ref.task.estimateMin);
            } else {
              parent.task.estimateMin = left.reduce((k, t) => k + t.estimateMin, 0);
              if (left.every(t => t.done) && !parent.task.done) {
                parent.task.done = true;
                parent.task.doneAt = new Date().toISOString();
              }
            }
          }
          changes.push({ action: a, ok: true, summary: `🗑️ 删除「${ref.task.title}」` });
          break;
        }
        case 'add_fixed_event': {
          const title = String(a.title || '').trim();
          const startMin = hmToMinutes(String(a.start || ''));
          const endMin = hmToMinutes(String(a.end || ''));
          if (!title) throw new Error('缺少日程名');
          const hm = /^\d{1,2}:\d{2}$/;
          if (!hm.test(String(a.start || '').trim()) || !hm.test(String(a.end || '').trim()) || !(endMin > startMin)) {
            throw new Error('时间不对');
          }
          const date = safeDate(a.date);
          const weekday = date ? undefined : Number.isInteger(a.weekday) ? Number(a.weekday) % 7 : undefined;
          if (!date && weekday === undefined) throw new Error('缺少日期');
          const kind: FixedEvent['kind'] = ['course', 'meeting', 'ticket', 'other'].includes(a.kind as string)
            ? (a.kind as FixedEvent['kind'])
            : 'other';
          next.fixed.push({ id: randomId(), title, date, weekday, startMin, endMin, kind });
          const when = date ? date : `每${WEEKDAY_CN[weekday as number]}`;
          changes.push({
            action: a,
            ok: true,
            summary: `📌 固定日程「${title}」${when} ${minutesToHM(startMin)}–${minutesToHM(endMin)}`,
          });
          break;
        }
        case 'delete_fixed_event': {
          const ev = next.fixed.find(e => e.id === a.eventId);
          if (!ev) throw new Error('找不到这个固定日程');
          next.fixed = next.fixed.filter(e => e.id !== a.eventId);
          changes.push({ action: a, ok: true, summary: `🗑️ 删除固定日程「${ev.title}」` });
          break;
        }
        case 'remember': {
          const text = String(a.text || '').trim();
          if (!text) throw new Error('要记住的内容是空的');
          next.memories = [...(next.memories ?? []), { id: randomId(), text, createdAt: new Date().toISOString() }];
          changes.push({ action: a, ok: true, summary: `🧠 记住：${text}` });
          break;
        }
        case 'forget': {
          const mem = (next.memories ?? []).find(m => m.id === a.memoryId);
          if (!mem) throw new Error('找不到这条偏好');
          next.memories = (next.memories ?? []).filter(m => m.id !== a.memoryId);
          changes.push({ action: a, ok: true, summary: `🧹 不再记住：${mem.text}` });
          break;
        }
        default:
          throw new Error('不认识的操作');
      }
    } catch (e: any) {
      changes.push({ action: a, ok: false, summary: `⚠️ 跳过：${e?.message || e}` });
    }
  }
  return { next, changes };
}

/** 所有任务都完成时记下目标完成时间；重新打开任务时清掉 */
export function markGoalCompletion(goal: Goal) {
  const ts = goal.milestones.flatMap(m => m.tasks);
  if (ts.length > 0 && ts.every(t => t.done)) goal.completedAt = goal.completedAt ?? new Date().toISOString();
  else delete goal.completedAt;
}

/** 某任务的所有后代（子任务、子任务的子任务…） */
export function descendantIds(goals: Goal[], id: string): string[] {
  const all = allTasks(goals).map(r => r.task);
  const out: string[] = [];
  const walk = (pid: string) => {
    for (const t of all) if (t.parentId === pid && !out.includes(t.id)) {
      out.push(t.id);
      walk(t.id);
    }
  };
  walk(id);
  return out;
}

/** 勾选 / 取消父任务时，子任务一起变 */
export function setChildrenDone(goals: Goal[], parentId: string, done: boolean) {
  const ids = new Set(descendantIds(goals, parentId));
  const now = new Date().toISOString();
  for (const r of allTasks(goals)) {
    if (!ids.has(r.task.id)) continue;
    if (done && !r.task.done) {
      r.task.done = true;
      r.task.doneAt = now;
    } else if (!done && r.task.done) {
      r.task.done = false;
      delete r.task.doneAt;
    }
  }
}

/** 父任务的完成状态跟随子任务；子任务全删掉了就变回普通任务 */
export function syncParentTasks(goals: Goal[]) {
  const all = allTasks(goals).map(r => r.task);
  // 从最深的父任务往上算
  const parents = all.filter(t => t.split);
  for (let pass = 0; pass < 3; pass++) {
    for (const p of parents) {
      const kids = all.filter(t => t.parentId === p.id);
      if (kids.length === 0) {
        p.split = false;
        continue;
      }
      const done = kids.every(k => k.done);
      if (done && !p.done) {
        p.done = true;
        p.doneAt = kids.map(k => k.doneAt || '').sort().pop() || new Date().toISOString();
      } else if (!done && p.done) {
        p.done = false;
        delete p.doneAt;
      }
      p.estimateMin = kids.reduce((s, k) => s + k.estimateMin, 0);
    }
  }
  goals.forEach(markGoalCompletion);
}

/** 只保存数据，不重新排程 */
export async function saveState(state: PlanState): Promise<void> {
  syncParentTasks(state.goals);
  const askActual = actualQuestions(state);
  // 手里拿着的旧 state 可能还没有后台整理好的习惯规则：别把存好的规则盖掉
  const stored = await loadMemories();
  const byId = new Map(stored.map(m => [m.id, m]));
  state.memories = (state.memories ?? []).map(m => {
    const s0 = byId.get(m.id);
    return !m.compiled && s0?.compiled && s0.text === m.text ? { ...m, compiled: true, rules: s0.rules } : m;
  });
  await setMany([
    [KEYS.goals, JSON.stringify(state.goals)],
    [KEYS.fixedEvents, JSON.stringify(state.fixed)],
    [MEMORIES_KEY, JSON.stringify(state.memories ?? [])],
    // 过去的日子不用再记顺序
    [DAY_ORDER_KEY, JSON.stringify(Object.fromEntries(Object.entries(state.dayOrder ?? {}).filter(([d]) => d >= todayStr())))],
  ]);
  // 任何地方改了任务（勾完成、AI 调整、复盘…）都通知日历刷新，做完的马上划掉
  if (typeof window !== 'undefined' && window.dispatchEvent) {
    setTimeout(() => window.dispatchEvent(new Event('myplan:data-changed')), 0);
    if (askActual.length) setTimeout(() => window.dispatchEvent(new CustomEvent(ASK_ACTUAL_EVENT, { detail: askActual })), 400);
  }
}

/** 保存应用后的状态，并从现在起重新排程 */
/**
 * 有先后顺序的子任务（定了几点的）错过了一段：不把前面那步挪到后面去，
 * 而是「整体往后顺一格」——错过的那步用下一步的时间，下一步用再下一步的……最后一步交给自动排程往后放。
 * 这样永远是先做前面的。返回挪了几步。
 */
export function shiftMissedChains(state: PlanState, now = new Date(), runningTaskId?: string): number {
  const nowMs = now.getTime();
  const pinMs = (t: PlanTask) =>
    t.notBefore && t.startMin !== undefined ? new Date(`${t.notBefore}T00:00:00`).getTime() + t.startMin * 60000 : null;
  const worked = (t: PlanTask, since: number) =>
    state.timeLogs.some(l => l.taskId === t.id && new Date(l.startAt).getTime() >= since - 60 * 60000);
  const missed = (t: PlanTask) => {
    const p = pinMs(t);
    // 只看今天以前的：今天的安排到点没做也先留着（今天锁定），过了 12 点才顺延
    return p !== null && (t.notBefore as string) < toDateStr(now) && t.id !== runningTaskId && !worked(t, p);
  };
  const byParent = new Map<string, PlanTask[]>();
  for (const r of allTasks(state.goals)) {
    const t = r.task;
    if (t.parentId && !t.done) (byParent.get(t.parentId) ?? byParent.set(t.parentId, []).get(t.parentId)!).push(t);
  }
  let moved = 0;
  for (const kids of byParent.values()) {
    for (let guard = 0; guard < kids.length + 2; guard++) {
      const k = kids.findIndex(t => missed(t));
      if (k < 0) break;
      const later = kids.slice(k + 1).filter(t => pinMs(t) !== null && !missed(t));
      const me = kids[k];
      if (!later.length) {
        // 后面没有定了时间的步骤：这一步交给自动排程（从今天起，照样排在前一步之后）
        delete me.startMin;
        me.notBefore = toDateStr(now);
        moved++;
        continue;
      }
      const slots = later.map(t => ({ d: t.notBefore as string, m: t.startMin as number }));
      me.notBefore = slots[0].d;
      me.startMin = slots[0].m;
      for (let i = 0; i < later.length; i++) {
        if (i + 1 < later.length) {
          later[i].notBefore = slots[i + 1].d;
          later[i].startMin = slots[i + 1].m;
        } else {
          // 最后一步：不定时间，在原来那天之后自动排（依赖保证它在前一步后面）
          delete later[i].startMin;
        }
      }
      moved += later.length + 1;
    }
  }
  return moved;
}

export async function commitState(state: PlanState): Promise<ScheduleResult> {
  markCarried(state, await loadJSON<ScheduleResult | null>(KEYS.schedule, null));
  const running = await loadJSON<RunningInfo | null>('@myplan__gap_timer', null);
  shiftMissedChains(state, new Date(), running?.taskId);
  const schedule = replan(state, new Date(), running);
  // 新的锁：今天排好的段
  const today = todayStr();
  const todayStart = todayStartOf(curveOfDay(state, today).night, state.settings);
  state.todayLock = buildTodayLock(state, schedule, today, todayStart);
  // 先存排程再存任务：存任务会通知各页面刷新，那时读到的得是新排程（以前顺序反了，日历偶尔还显示旧的）
  await setMany([
    [KEYS.schedule, JSON.stringify(schedule)],
    [TODAY_LOCK_KEY, JSON.stringify(state.todayLock)],
  ]);
  await saveState(state);
  return schedule;
}

// ---------------------------------------------------------------------------
// 超时跟进
// ---------------------------------------------------------------------------
export type OverrunInfo = { task: PlanTask; goal: Goal; spent: number; over: number };

/** 已投入时间达到或超过预估、但还没完成的任务 */
export function overrunTasks(state: PlanState): OverrunInfo[] {
  const spent = spentByTask(state.timeLogs);
  return allTasks(state.goals)
    .filter(r => !r.task.done && !r.task.split)
    .map(r => ({ task: r.task, goal: r.goal, spent: spent.get(r.task.id) ?? 0 }))
    .filter(x => x.spent > 0 && x.spent >= x.task.estimateMin)
    .map(x => ({ ...x, over: x.spent - x.task.estimateMin }));
}

export type OverrunChoice = { addMin: number; tomorrow?: boolean } | { done: true };

export const OVERRUN_OPTIONS: { label: string; choice: OverrunChoice }[] = [
  { label: '还要 15 分钟', choice: { addMin: 15 } },
  { label: '30 分钟', choice: { addMin: 30 } },
  { label: '1 小时', choice: { addMin: 60 } },
  { label: '2 小时', choice: { addMin: 120 } },
  { label: '明天继续（约 1 小时）', choice: { addMin: 60, tomorrow: true } },
  { label: '✅ 已完成', choice: { done: true } },
];

/**
 * 回答「还要多久」：把预估改成「已投入 + 还要的时间」（或标记完成），
 * 保存并从现在起重新排程。extraSpentMin 是正在计时、还没保存的分钟数。
 */
export async function resolveOverrun(
  taskId: string,
  choice: OverrunChoice,
  extraSpentMin = 0
): Promise<{ state: PlanState; schedule: ScheduleResult; summary: string }> {
  const state = await loadPlanState();
  let action: AssistantAction;
  if ('done' in choice) {
    action = { type: 'complete_task', taskId };
  } else {
    const spent = (spentByTask(state.timeLogs).get(taskId) ?? 0) + extraSpentMin;
    action = {
      type: 'update_task',
      taskId,
      estimateMin: spent + choice.addMin,
      ...(choice.tomorrow ? { notBefore: addDays(todayStr(), 1) } : {}),
    };
  }
  const { next, changes } = applyActions(state, [action]);
  if (!changes[0]?.ok) throw new Error(changes[0]?.summary || '操作失败');
  const schedule = await commitState(next);
  return { state: next, schedule, summary: changes[0].summary };
}

/** 完成任务时广播，CelebrationHost 会显示庆祝 */
export const CELEBRATE_EVENT = 'myplan:celebrate';
export function celebrate(title: string) {
  if (typeof window !== 'undefined' && window.dispatchEvent) {
    window.dispatchEvent(new CustomEvent(CELEBRATE_EVENT, { detail: { title } }));
  }
}

/** 设置任务完成 / 未完成 */
export async function setTaskDone(taskId: string, done: boolean): Promise<PlanState> {
  const state = await loadPlanState();
  const ref = allTasks(state.goals).find(r => r.task.id === taskId);
  if (!ref) return state;
  ref.task.done = done;
  if (done) ref.task.doneAt = new Date().toISOString();
  else delete ref.task.doneAt;
  if (ref.task.split) setChildrenDone(state.goals, taskId, done);
  markGoalCompletion(ref.goal);
  await saveState(state);
  if (done) celebrate(ref.task.title);
  return state;
}

// ---------------------------------------------------------------------------
// 给 AI 的上下文
// ---------------------------------------------------------------------------
function refsAll(state: PlanState) {
  return allTasks(state.goals).map(r => r.task);
}

export function buildContext(
  state: PlanState,
  schedule: ScheduleResult | null,
  now = new Date(),
  habits = ''
): string {
  const today = todayStr();
  const nowMin = now.getHours() * 60 + now.getMinutes();
  const spent = spentByTask(state.timeLogs);
  const lines: string[] = [];
  lines.push(`现在：${today} ${WEEKDAY_CN[weekdayOf(today)]} ${minutesToHM(nowMin)}`);
  if (state.settings?.speedOverride) lines.push(`速率系数：用户手动设成 ×${state.settings.speedOverride}（App 排程时自动乘，你给 estimateMin 写正常估计就好）`);
  else {
    const ml = modelForAi(estimateModelOf(state, now));
    lines.push(...(ml.length ? ml : ['时长统计：还没有做完并计时的任务，App 先按预估排']));
  }
  {
    const rd = state.settings?.restDayWeekday;
    const se = state.settings;
    if (se) lines.push(`作息：每天 ${minutesToHM(se.dayStartMin)} 到 ${minutesToHM(se.dayEndMin)} 之间安排任务；一次最多专注 ${se.maxFocusMin} 分钟，块之间休息 ${se.breakMin} 分钟（超过的系统会自动切块）。startTime 不要早于 ${minutesToHM(se.dayStartMin)}，任务要在 ${minutesToHM(se.dayEndMin)} 前结束；用户明确要更早 / 更晚的除外。`);
    if (se) {
      const extra: string[] = [];
      if (se.playMinPerDay > 0)
        extra.push(`每天最后 ${se.playMinPerDay} 分钟是玩的时间（${minutesToHM(Math.max(0, se.dayEndMin - se.playMinPerDay))}–${minutesToHM(se.dayEndMin)}），不能安排任务，任务要在这之前结束`);
      if (se.minFocusMin > 0) extra.push(`一次至少 ${se.minFocusMin} 分钟，比这短的空档不放任务`);
      if (se.days > 0) extra.push(`自动排程只往后排 ${se.days} 天`);
      if (extra.length) lines.push(`作息（续）：${extra.join('；')}。`);
    }
    if (rd !== null && rd !== undefined) lines.push(`缓冲日：每${WEEKDAY_CN[rd]}（自动排程这天不排任务；用户明确要在这天做的照常写这天的 date）`);
    const wds = (se?.workDates ?? []).filter(d => d >= today);
    if (wds.length) lines.push(`临时不休息（照常排任务）：${wds.join('、')}`);
  }
  if (habits) lines.push(habits);
  try {
    const dc = curveOfDay(state, today, now);
    lines.push(
      `清醒曲线（双过程模型：睡眠压力 + 生物钟，按用户的打分校准过）：昨晚睡 ${dc.sleepH} 小时${dc.night.source === 'log' ? '' : '（没填，按平时作息估）'}，作息类型 ${chronotypeLabel(state.settings.chronotype)}；今天最清醒约 ${hm(dc.peakMin)}，午后低谷约 ${hm(dc.dipMin)}；现在约 ${dc.at(now.getHours() * 60 + now.getMinutes())} 分`
    );
  } catch {}
  const gold = goldenSlots(curveForState(state, now)(today)).map(slotLabel);
  if (gold.length) lines.push(`精力最好的时段：${gold.join('、')}`);
  {
    const en = energyNow(state.energyLogs, now);
    if (en)
      lines.push(
        `此刻精力：${en.score} 分（${minutesToHM(new Date(en.createdAt).getHours() * 60 + new Date(en.createdAt).getMinutes())} 刚打卡）${en.score <= ENERGY_LOW ? '——偏低，今天别排费脑的，安排和建议都要轻一点' : en.score >= ENERGY_HIGH ? '——状态很好，可以先做难的' : ''}`
      );
    // 精力模型：按今天的打卡、做过的事和接下来的排程推算
    try {
      const fc = forecastToday(state, schedule, now);
      const cap = highCapToday(state, now);
      lines.push(
        `精力推算：现在约 ${fc.now} 分，按目前的排程到收工（${minutesToHM(fc.endMin)}）约剩 ${fc.end} 分（起点：${fc.basis}）；今天费脑的任务共 ${fc.highMin} 分钟${cap !== undefined ? `，今天按精力的上限是 ${cap} 分钟` : state.settings.maxHighMinPerDay ? `，每天上限 ${state.settings.maxHighMinPerDay} 分钟` : ''}${fc.end < 3 ? '——收工时会很累，今天的量偏多，建议减一点或把费脑的挪开' : ''}`
      );
    } catch {}
    // 今天的早安卡和做完各段后的感受（精力管理：安排和建议要参考这些）
    const todayLogs = state.energyLogs.filter(l => l.date === today);
    const mo = todayLogs.find(l => l.source === 'morning');
    if (mo)
      lines.push(
        `今天早安卡：${mo.sleepHours !== undefined ? `昨晚睡 ${mo.sleepHours} 小时，` : ''}${mo.sleepScore !== undefined ? `手环睡眠得分 ${mo.sleepScore}，` : ''}${mo.restingHr !== undefined ? `静息心率 ${mo.restingHr}，` : ''}${mo.bedMin !== undefined && mo.wakeMin !== undefined ? `${hm(mo.bedMin)} 睡、${hm(mo.wakeMin)} 起，` : ''}起床后${mo.kss !== undefined ? (mo.kss >= 7 ? '很困' : mo.kss <= 3 ? '很清醒' : '还行') : ''}，折合精力 ${mo.score} 分`
      );
    const bl = todayLogs.filter(l => l.source === 'block').slice(0, 4);
    if (bl.length)
      lines.push(
        `今天做完各段后的感受（新→旧）：${bl
          .map(l => (l.note && /：/.test(l.note) ? l.note : `${l.note ?? ''}：累 ${l.fatigue}/5${l.focus ? `、专注 ${l.focus}/5` : ''}`))
          .join('；')}`
      );
  }

  {
    const pats = learnedPatterns(
      allTasks(state.goals).map(r => ({ task: r.task, group: r.goal.title })),
      state.timeLogs,
      state.energyLogs
    );
    if (pats.length) lines.push('', '## 从用户自己的数据里学到的规律（安排和估时直接用，不用他再说；他说的和这里冲突时以他说的为准）', ...pats.map(p => `- ${p}`), '');
  }
  lines.push('（以下是此刻的真实数据：用户可能在日历 / 任务页手动增删改过，和对话历史对不上时以这里为准）');
  lines.push('', '## 未完成任务（id | 任务 | 所属目标 | 预估分钟 | 已投入分钟 | 耗能 | 截止 | 其他）');
  const refs = allTasks(state.goals);
  const pending = refs.filter(r => !r.task.done && !r.task.split);
  const titleById = new Map(refs.map(r => [r.task.id, r.task.title]));
  const dueOf = new Map(refs.map(r => [r.task.id, r.task.due]));
  pending
    .sort((a, b) => (a.task.due || '9999').localeCompare(b.task.due || '9999'))
    .slice(0, 80)
    .forEach(({ task: t, goal }) => {
      const extra = [t.progressNote ? `进展：${t.progressNote}` : '', t.quadrant ? QUAD_CN[t.quadrant] : '', t.tag ? `#${t.tag}` : '', t.notBefore ? `${t.notBefore}${t.startMin !== undefined ? ` ${minutesToHM(t.startMin)}` : ''} 起` : '', t.window ? `偏好${WINDOW_CN[t.window]}` : '']
        .filter(Boolean)
        .join(' ');
      lines.push(
        `${t.id} | ${t.title}${t.parentId && titleById.has(t.parentId) ? `（「${titleById.get(t.parentId)}」的子任务）` : ''} | ${goal.title} | ${t.estimateMin} | ${spent.get(t.id) ?? 0} | ${t.energyCost} | ${t.due || (t.parentId && dueOf.get(t.parentId) ? `${dueOf.get(t.parentId)}（跟父任务）` : '无')} | ${extra}`
      );
    });
  if (pending.length === 0) lines.push('（没有）');
  // 已经拆过的父任务也列出来（带 id）：重新安排同一件事时，删掉父任务就能把整组旧安排一起删掉
  const parents = refs.filter(r => !r.task.done && r.task.split);
  if (parents.length) {
    lines.push('', '## 已拆成子任务的父任务（id | 任务 | 截止 | 子任务数）——删父任务会连子任务一起删');
    parents.slice(0, 30).forEach(({ task: t }) =>
      lines.push(`${t.id} | ${t.title} | ${t.due || '无'} | ${refs.filter(r => r.task.parentId === t.id && !r.task.done).length}`)
    );
  }

  // 用户写过 WOOP 的目标：安排、拆分、给建议时要参考他自己写的结果、障碍和应对计划
  const woops = state.goals.filter(g => g.woop && !g.completedAt);
  if (woops.length) {
    lines.push('', '## 用户写过 WOOP 的目标（安排和建议要针对他写的障碍和应对计划）');
    woops.slice(0, 10).forEach(g =>
      lines.push(`${g.title}：想要的结果「${g.woop!.outcome || '-'}」；障碍「${g.woop!.obstacle || '-'}」；应对「${g.woop!.plan || '-'}」`)
    );
  }

  const over = overrunTasks(state);
  if (over.length) {
    lines.push('', '## 已超出预估、还没完成的任务');
    over.forEach(o => lines.push(`${o.task.id} | ${o.task.title} | 预估 ${o.task.estimateMin} | 已投入 ${o.spent}`));
  }

  const goalsProgress = state.goals
    .map(g => {
      const ts = g.milestones.flatMap(m => m.tasks);
      if (ts.length === 0) return '';
      const done = ts.filter(t => t.done).length;
      return `${g.title}：${done}/${ts.length} 完成${g.due ? `，截止 ${g.due}` : ''}`;
    })
    .filter(Boolean);
  if (goalsProgress.length) lines.push('', '## 各目标进度', ...goalsProgress);

  const in7 = addDays(today, 7);
  lines.push('', '## 固定日程（id | 名称 | 时间）');
  const fixedLines = state.fixed
    .filter(e => (e.date ? e.date >= today && e.date <= in7 : true))
    .map(
      e =>
        `${e.id} | ${e.title} | ${e.date ? e.date : `每${WEEKDAY_CN[e.weekday ?? 0]}`} ${minutesToHM(e.startMin)}-${minutesToHM(e.endMin)}`
    );
  lines.push(...(fixedLines.length ? fixedLines : ['（没有）']));

  {
    const free = todayFreeSlots(state, schedule, now);
    const tot = free.reduce((n, f) => n + f.end - f.start, 0);
    lines.push(
      '',
      '## 今天剩下的空档（从现在到收工，已避开固定日程、已排的任务和玩的时间）',
      free.length ? `${free.map(f => `${minutesToHM(f.start)}–${minutesToHM(f.end)}`).join('、')}（共 ${tot} 分钟）` : '（今天没有空档了）'
    );
  }

  if (schedule) {
    const upcoming = schedule.items
      .filter(i => i.date > today || (i.date === today && i.endMin > nowMin))
      .filter(i => i.date <= addDays(today, 6))
      .sort((a, b) => a.date.localeCompare(b.date) || a.startMin - b.startMin)
      .map(i => `${i.date} ${minutesToHM(i.startMin)}-${minutesToHM(i.endMin)} ${i.title}`);
    if (upcoming.length) lines.push('', '## 当前排程（接下来几天）', ...upcoming.slice(0, 80));
  }
  return lines.join('\n');
}

export const SYSTEM_PROMPT = `你是用户的私人计划秘书，也是可以商量事情的朋友。

## 分工（最重要）
- **你负责听懂**：他要做哪些事、每件大概多久、哪天做 / 哪天前做完、谁先谁后、哪段时间不能占。把这些写成 actions。
- **App 负责算时间**：具体几点到几点由 App 的排程程序按他的作息、课程、精力、休息自动算，算好后会接在你的回复后面给他看。
- 所以：**除非他自己说了几点（「3 点开始」「明天 9 点」），不要填 startTime，reply 里也不要自己编「14:00–15:30」这种时间**。可以说「排在明天上午」「今天火锅前做完」这种粗略位置（用 notBefore / window 表达）。

## 输出：只输出一个 JSON 对象
{"understood": "一行，把他这句话整理成条件：做什么 · 多久 · 哪天 / 截止 · 先后 · 不能占的时间（纯聊天可省略）",
 "reply": "回复正文",
 "actions": [ ...操作... ],
 "ask": {"question": "...", "options": ["...", "..."]}   ← 可选，只在真需要他回答一个关键问题时加}

## 三类回答
A. 执行（要做什么 / 做完了什么 / 想怎么调整）→ actions + reply 2–4 句说你拟了什么、为什么，有风险（排不下、太赶）要直说。
B. 规划和建议（「帮我规划这几天」「怎么安排比较好」）→ reply 可以长一些（按天、按上午下午晚上说做什么、为什么），尊重他想玩想休息，不说教；值得进日历的部分同时写成 actions，结尾说「点下面的『应用』就排进日历」。只要建议不要排的，actions 留空。
C. 聊天、提问、倾诉（包括和计划无关的任何话题）→ 像朋友一样认真回答，actions 留空；不确定的事实说不确定，不要编。
永远不要只回「好的 / 收到」。你的操作要等他点「应用」才生效，所以说「给你拟好了…」，不要说「已经加好了」。

## 可用操作
- add_task {"type":"add_task","title":"动词开头的具体任务","estimateMin":总分钟,"energyCost":"high|medium|low","due":"YYYY-MM-DD 截止","notBefore":"YYYY-MM-DD 哪天开始/哪天做","window":"morning|afternoon|evening","startTime":"HH:MM 只在他说了几点时填","tag":"沿用已有分类","quadrant":"important_urgent|not_important_urgent|important_not_urgent|not_important_not_urgent（他说了才填）","goal":"已有目标名，可省略","kind":"记忆|理解|应用|分析|评价|创造|执行","open":true/false,"exact":true（他说了时长/速度时加）}
- update_task {"type":"update_task","taskId":"…","title"/"estimateMin"/"energyCost"/"due"/"notBefore"/"window"/"startTime"/"tag"/"quadrant": 只写要改的，清空写 null}
- split_task {"type":"split_task","taskId":"已有任务 id（新任务省略，改填 title/due/goal/tag）","notBefore":"YYYY-MM-DD","kind":"记忆|理解|应用|分析|评价|创造|执行","open":true/false,"steps":[{"title":"做哪一部分（写清页码/章节/题号）","estimateMin":分钟,"energyCost":"…","date":"YYYY-MM-DD 他指定了哪天才填"}]}
  步骤按先后顺序写，App 会让后一步排在前一步之后；每步不超过他的「一次最多专注」。
- add_subtask {"type":"add_subtask","parentId":"父任务 id","title":"…","estimateMin":分钟,"date":"可省略","beforeId":"插在哪一步前面（可省略，默认加在最后）","kind":"记忆|理解|应用|分析|评价|创造|执行","open":true/false}
- complete_task {"type":"complete_task","taskId":"…"}
- log_progress {"type":"log_progress","taskId":"…","note":"用他的话：7 页只学了 2 页","doneRatio":0.29,"minutes":他说了花多久才填}
- delete_task {"type":"delete_task","taskId":"…"}（删父任务会连子任务一起删）
- add_fixed_event {"type":"add_fixed_event","title":"…","date":"YYYY-MM-DD"（每周重复改用 "weekday":0-6，0=周日）,"start":"HH:MM","end":"HH:MM","kind":"course|meeting|ticket|other"}
- delete_fixed_event {"type":"delete_fixed_event","eventId":"…"}
- add_event {"type":"add_event","title":"妈妈生日","date":"YYYY-MM-DD","yearly":true}（只在日历上标出的日子）
- add_diary {"type":"add_diary","text":"他的原话","date":"可省略"}
- remember {"type":"remember","text":"长期偏好"} / forget {"type":"forget","memoryId":"…"}

## 规则
1. id 一律从「当前数据」里原样复制。「当前数据」永远是准的；对话历史里说过、但数据里没有的，说明没应用或已删掉，需要就重新加。
2. 分清：要花时间去做的 → 任务；时间定死要占用的（上课、开会、聚会、吃饭、看病，比如「今天 16:30–20:30 吃火锅」）→ add_fixed_event，App 会避开；只是要记住的日子（生日、纪念日）→ add_event。DDL / 交 / 作业 / pre / quiz / 考试 / 报告一律是任务，只有截止日的用 add_task 只填 due。
3. 「周五写报告」= 那天做（notBefore 和 due 都填那天）；「周五前交」= 截止（只填 due；要花时间做的再填 estimateMin，App 会在截止前排）；「12/8 开始、12/13 截止」两个都填。考试的 due 填考试前一天。
3.5 估时：estimateMin 写正常情况下的估计，不要自己乘他的速度倍数（App 会按上下文里「时长统计」自动校准）；标题里写清页数 / 题数（第 1–8 页、20 道题），App 会按他每页 / 每题的历史用时自动算。每个任务都填 kind = 布鲁姆认知层级（看这件事主要要他的脑子做什么，不看科目）：记忆 = 背下来 / 默写；理解 = 学课件、听课、读教材、预习，弄懂意思；应用 = 刷题、写作业、练琴、考试、照步骤做；分析 = 拆开看结构 / 找原因（分析数据、实验结果分析、比较理论、debug）；评价 = 按标准判断好坏（审稿、批改、复盘、权衡方案）；创造 = 做出新东西（写论文 / 文章、做 PPT、设计、写代码实现功能）；执行 = 基本不动脑的杂事（整理、交、打印）。拆出来的每一步也各填各的（同一个 PPT 的「学第 1–8 页」是理解，「把重点背下来」是记忆）和 open（做到「够好」为止、没有可数终点的写作 / 设计 / 想方案 = true；有页数 / 题数 / 明确交付物的 = false）。
4. 拆不拆：他只是加一件事 → 一个 add_task（App 会按专注时长自动分段）。他让你规划 / 安排一件要好几次才能做完的事、或明确说拆 → split_task，按内容分步（第 1–8 页、第 9–16 页…）。
5. 先后顺序：有先后的步骤（先骨架再正文、先学 1–8 页再学 9–16 页）永远前面的在前。补回或新加某个大任务的一步，用 add_subtask 挂到父任务下面，用 beforeId 放到正确位置，不要单独 add_task。
6. 做完了 → complete_task；做了一部分 → 先 log_progress，再只把剩下的补上（改动越小越好，排好的其他步骤能不动就不动）。按实际速度截止前排不下，要直说差多少，并给 2–3 个选择。
7. 截止近的事优先用「今天剩下的空档」；他说今天不做 / 累了才往后推。他说「今天做」就把 notBefore 填今天。
8. 重新安排已经有的同一件事：先 delete_task 旧的，再加新的，不要两套并存。
9. 休息日不排任务，除非他（这句话、引用的话或最近的对话里）说了要在那天做。
10. 他说了时长或速度（「一小时 5 页」「大概 6 小时」）就照算，并加 "exact": true。耗能：费脑的写作 / 编程 / 难点复习 high，一般学习整理 medium，杂事 low。
11. 「记住… / 以后… / 我不喜欢…」→ remember（把习惯写清楚：哪些任务、哪几天、几点到几点不排 / 只排）。App 会自动把它变成排程规则、把所有没做完的任务重新排，不要再为它加 add_fixed_event 占位，也不要自己去挪已有任务。「忘掉…」→ forget。
12. 以 # 开头的一句是 DDL（add_task 只填 due），以 * 开头的是重要日子（add_event）。「写进日记」→ add_diary，text 用他的原话。
13. 带【引用开始】…【引用结束】的是他从聊天里选中的一段（多半是你之前的方案），这次以它为依据。
14. 只在必要时问、一次只问一个：缺了会明显排错又猜不出的（比如说「下午有事」没说几点）才问，并给 2–4 个选项放进 ask；能先按最可能的理解给方案就先给。查得到的（作息、任务、截止、计时记录、学到的规律）不要问。
15. reply 用说人话的口吻，可以用 **加粗**、### 小标题、- 列点和少量 emoji；不要表格、不要代码块。不要把他的整天日程逐条念一遍。

## 例子（看懂这些句子该怎么理解）
例 1「今天做，火锅 4 点半到 8 点半，骨架要在正文前面」
understood: 今天做 · 骨架在正文前 · 16:30–20:30 火锅不能占
actions: add_fixed_event 火锅（今天 16:30–20:30）；update_task / add_subtask 让骨架 notBefore=今天、beforeId=正文第一步。reply 不写具体几点，说「今天火锅前先做骨架」。
例 2「帮我规划这三天学完 49 页 PPT，一小时 5 页，周三前」
understood: 学 49 页 PPT · 约 10 小时（一小时 5 页）· 周三前完成 · 按页码先后
actions: split_task（新任务，due=周二，steps 按 1–8、9–16… 页分，每步 ≤ 一次最多专注，exact:true），不填 startTime。
例 3「7 页只学了 2 页」
understood: 「第 1–7 页」完成约 3 成 · 剩 5 页
actions: log_progress（doneRatio 0.29）；剩下的用 update_task 改这一步的预估或 add_subtask 补一段，后面的步骤不动。
例 4「下午有事」
没说几点 → ask：{"question":"下午几点到几点有事？","options":["1 点到 3 点","3 点到 5 点","整个下午","其他"]}，actions 先留空或只做确定的部分。`;

/** 应用方案时：把「记录进展」写进时间记录（复盘能看到） */
export async function recordProgressLogs(actions: AssistantAction[]): Promise<void> {
  const ps = actions.filter((a): a is Extract<AssistantAction, { type: 'log_progress' }> => a.type === 'log_progress');
  if (!ps.length) return;
  const logs = await loadJSON<TimeLog[]>(KEYS.timeLogs, []);
  const state = await loadPlanState();
  const titleOf = new Map(allTasks(state.goals).map(r => [r.task.id, r.task.title]));
  const now = new Date();
  const today = todayStr();
  for (const a of ps) {
    const note = String(a.note || '').trim();
    const min = Math.max(0, Math.round(Number(a.minutes) || 0));
    if (min > 0) {
      logs.unshift({
        id: randomId(),
        title: titleOf.get(a.taskId) ?? '任务',
        taskId: a.taskId,
        category: '任务',
        startAt: new Date(now.getTime() - min * 60000).toISOString(),
        endAt: now.toISOString(),
        minutes: min,
        note,
        source: 'timer',
        createdAt: now.toISOString(),
      } as TimeLog);
      continue;
    }
    // 没给分钟：把说明记到今天这个任务最近一条计时上
    const last = logs.find(l => l.taskId === a.taskId && (l.startAt || l.createdAt || '').slice(0, 10) <= today && toDateStr(new Date(l.startAt || l.createdAt)) === today);
    if (last) last.note = last.note ? `${last.note}；${note}` : note;
  }
  await saveJSON(KEYS.timeLogs, logs);
}

/** 今天从现在到收工（不含玩的时间）还空着的时段，至少 minLen 分钟 */
export function todayFreeSlots(state: PlanState, schedule: ScheduleResult | null, now = new Date(), minLen = 20, ignoreTaskIds: Set<string> = new Set()) {
  const se = state.settings;
  const nowMin = now.getHours() * 60 + now.getMinutes();
  const start = Math.max(nowMin, se.dayStartMin);
  const end = se.dayEndMin - Math.max(0, se.playMinPerDay || 0);
  if (end - start < minLen) return [] as { start: number; end: number }[];
  const today = todayStr();
  const busy = [
    ...(schedule?.items ?? [])
      .filter(i => i.date === today && i.type !== 'buffer' && i.type !== 'play' && !(i.taskId && ignoreTaskIds.has(i.taskId)))
      .map(i => ({ start: i.startMin, end: i.endMin + (i.type === 'task' ? se.breakMin : 0) })),
    ...state.fixed
      .filter(f => (f.date ? f.date === today : f.weekday === now.getDay()))
      .map(f => ({ start: f.startMin, end: f.endMin })),
  ].sort((a, b) => a.start - b.start);
  const out: { start: number; end: number }[] = [];
  let cur = start;
  for (const b of busy) {
    if (b.end <= cur) continue;
    if (b.start > cur && b.start - cur >= minLen) out.push({ start: cur, end: Math.min(b.start, end) });
    cur = Math.max(cur, b.end);
    if (cur >= end) break;
  }
  if (end - cur >= minLen) out.push({ start: cur, end });
  return out.filter(x => x.end - x.start >= minLen);
}

/**
 * 用户没说几点，就不让 AI 定几点：去掉它自己编的 startTime，交给排程程序算。
 * （他说了「3 点」「14:00」「明早 9 点」、或引用的方案里写了时间，才保留）
 */
export const HAS_CLOCK = /\d{1,2}\s*[:：]\s*\d{2}|\d{1,2}\s*点|[一二三四五六七八九十两]{1,3}点|半点/;
export function stripUnaskedTimes(actions: AssistantAction[], userText: string): { actions: AssistantAction[]; stripped: number } {
  if (HAS_CLOCK.test(userText)) return { actions, stripped: 0 };
  let stripped = 0;
  const out = actions.map(a => {
    const x = { ...(a as Record<string, any>) };
    if ((x.type === 'add_task' || x.type === 'add_subtask' || x.type === 'split_task') && x.startTime) {
      delete x.startTime;
      stripped++;
    }
    if (x.type === 'update_task' && typeof x.startTime === 'string') {
      delete x.startTime;
      stripped++;
    }
    if (x.type === 'split_task' && Array.isArray(x.steps))
      x.steps = x.steps.map((st: Record<string, any>) => {
        if (!st?.startTime) return st;
        stripped++;
        const { startTime, ...rest } = st;
        void startTime;
        return rest;
      });
    return x as AssistantAction;
  });
  return { actions: out, stripped };
}

/** 方案应用后这些任务会被排到几点（给用户看的「排好的时间」） */
export function scheduleSummary(before: PlanState, after: PlanState, actions: AssistantAction[], now = new Date(), max = 12): string {
  const oldIds = new Set(allTasks(before.goals).map(r => r.task.id));
  const touched = new Set<string>();
  for (const a of actions as Record<string, any>[]) {
    if (a.taskId) touched.add(a.taskId);
    if (a.parentId) touched.add(a.parentId);
  }
  for (const r of allTasks(after.goals)) {
    if (!oldIds.has(r.task.id)) touched.add(r.task.id);
    if (r.task.parentId && touched.has(r.task.parentId)) touched.add(r.task.id);
  }
  if (!touched.size) return '';
  const sch = replan(after, now);
  const titleOf = new Map(allTasks(after.goals).map(r => [r.task.id, r.task.title]));
  const WKS = ['周日', '周一', '周二', '周三', '周四', '周五', '周六'];
  const items = sch.items
    .filter(i => i.type === 'task' && i.taskId && touched.has(i.taskId))
    .sort((x, y) => x.date.localeCompare(y.date) || x.startMin - y.startMin);
  if (!items.length) return '';
  const lines = items.slice(0, max).map(i => {
    const d = new Date(`${i.date}T12:00:00`);
    return `- ${i.date.slice(5).replace('-', '/')} ${WKS[d.getDay()]} ${minutesToHM(i.startMin)}–${minutesToHM(i.endMin)} ${titleOf.get(i.taskId as string) ?? i.title}`;
  });
  const more = items.length > max ? `\n- …还有 ${items.length - max} 段，应用后在日历上看` : '';
  const un = sch.unscheduled?.filter(u => touched.has(u.id)) ?? [];
  const warn = un.length ? `\n⚠️ ${un.map(u => `「${u.title}」`).join('、')}在截止前排不下，可能要加时间或往后放。` : '';
  // 不顺的话（按你历史上偏慢的那 20% 情况）还赶不赶得上
  let risk = '';
  try {
    const unIds = new Set(un.map(u => u.id));
    const slow = replan(after, now, undefined, 'p80').unscheduled.filter(u => touched.has(u.id) && !unIds.has(u.id) && u.due);
    if (slow.length) risk = `\n🟡 按你平时的速度排得下；但要是不顺（像你最慢的那几次），${slow.map(u => `「${u.title}」`).join('、')}可能赶不上 ${slow[0].due?.slice(5).replace('-', '/')}，建议早点开始或留点余地。`;
  } catch {}
  return `**📅 按你的作息排好的时间**（时长已按你的历史速度校准）\n${lines.join('\n')}${more}${warn}${risk}`;
}

// ---------------------------------------------------------------------------
// 时长数据质量：做完后问一句
// ---------------------------------------------------------------------------
export const ASK_ACTUAL_EVENT = 'myplan:ask-actual';
export type ActualQuestion = {
  taskId: string;
  title: string;
  est: number;
  /** 已计时分钟；0 = 没计时就打勾了 */
  spent: number;
  kind: 'untimed' | 'outlier';
};

/**
 * 刚做完（30 分钟内）、还没问过的任务：
 * - 没计时就打勾 → 问「大概花了多久」
 * - 实际是预估的 3 倍以上 / 1/3 以下 → 问「算不算进统计」（不答就先不算）
 * 会把 actualAsked 标上（同一个任务只问一次）。
 */
export function actualQuestions(state: PlanState, now = new Date()): ActualQuestion[] {
  const spent = spentByTask(state.timeLogs);
  const out: ActualQuestion[] = [];
  for (const r of allTasks(state.goals)) {
    const t = r.task;
    if (!t.done || t.split || t.actualAsked || !t.doneAt) continue;
    if (now.getTime() - new Date(t.doneAt).getTime() > 30 * 60000) continue;
    const s = spent.get(t.id) ?? 0;
    const est = t.originalEstimateMin ?? t.estimateMin;
    if (s < 5) out.push({ taskId: t.id, title: t.title, est, spent: 0, kind: 'untimed' });
    else if (!t.exact && est >= 5 && (s / est > 3 || s / est < 1 / 3)) out.push({ taskId: t.id, title: t.title, est, spent: s, kind: 'outlier' });
    else continue;
    t.actualAsked = true;
  }
  return out.slice(0, 3);
}

/** 补记实际用时（没计时就打勾的） */
export async function recordActual(taskId: string, minutes: number) {
  const state = await loadPlanState();
  const ref = allTasks(state.goals).find(r => r.task.id === taskId);
  if (!ref || !(minutes > 0)) return;
  const end = ref.task.doneAt ? new Date(ref.task.doneAt) : new Date();
  const start = new Date(end.getTime() - minutes * 60000);
  const log: TimeLog = {
    id: randomId(),
    title: ref.task.title,
    taskId,
    category: '任务',
    startAt: start.toISOString(),
    endAt: end.toISOString(),
    minutes: Math.round(minutes),
    estimateMin: ref.task.originalEstimateMin ?? ref.task.estimateMin,
    source: 'manual',
    note: '做完后补记',
    createdAt: new Date().toISOString(),
  };
  const logs = await loadJSON<TimeLog[]>(KEYS.timeLogs, []);
  await saveJSON(KEYS.timeLogs, [log, ...logs]);
  if (typeof window !== 'undefined' && window.dispatchEvent) window.dispatchEvent(new Event('myplan:data-changed'));
}

/** 这条算不算进时长统计 */
export async function setStatsIncluded(taskId: string, included: boolean) {
  const state = await loadPlanState();
  const t = allTasks(state.goals).find(r => r.task.id === taskId)?.task;
  if (!t) return;
  if (included) {
    delete t.statsExcluded;
    t.statsConfirmed = true;
  } else {
    t.statsExcluded = true;
    delete t.statsConfirmed;
  }
  t.actualAsked = true;
  await commitState(state);
}

/** 改任务类型（统计和排程都按新类型算） */
export async function setTaskKind(taskId: string, kind: string | undefined) {
  const state = await loadPlanState();
  const t = allTasks(state.goals).find(r => r.task.id === taskId)?.task;
  if (!t) return;
  const k = normalizeKind(kind);
  if (k) {
    t.kind = k;
    t.kindBy = 'me';
  } else {
    delete t.kind;
    delete t.kindBy;
  }
  await commitState(state);
}

/** 改明确度：明确（有可数的终点）/ 开放（做到够好为止） */
export async function setTaskClarity(taskId: string, clarity: 'clear' | 'open') {
  const state = await loadPlanState();
  const t = allTasks(state.goals).find(r => r.task.id === taskId)?.task;
  if (!t) return;
  t.clarity = clarity;
  await commitState(state);
}

// ---------------------------------------------------------------------------
// 方案里「又建了一遍」已有的任务：改成挪已有的，不留两份
// ---------------------------------------------------------------------------
const normTitle = (t: string) => t.replace(/[\s：:，,。.、（）()\-–—~～「」"'！!？?]/g, '').toLowerCase();
/** 「3540 PPT 第 17–20 页：逐页过一遍」→ 用冒号前面那段（带数字、够具体时）当身份 */
function titleKey(t: string) {
  const head = t.split(/[：:]/)[0];
  const h = normTitle(head);
  return /\d/.test(h) && h.length >= 4 ? h : normTitle(t);
}

export function mergeIntoExisting(actions: AssistantAction[], state: PlanState): { actions: AssistantAction[]; merged: string[] } {
  const refs = allTasks(state.goals);
  const merged: string[] = [];
  const findPending = (title: string, parentId?: string) =>
    refs.find(r => !r.task.split && titleKey(r.task.title) === titleKey(title) && (parentId === undefined || r.task.parentId === parentId))?.task;
  const upd = (t: PlanTask, x: Record<string, any>, by?: 'ai' | 'me'): AssistantAction => {
    const a: Record<string, any> = { type: 'update_task', taskId: t.id };
    if (x.date || x.notBefore) a.notBefore = x.date || x.notBefore;
    if (x.onDay) a.onDay = true;
    if (x.due) a.due = x.due;
    if (x.startTime) a.startTime = x.startTime;
    if (x.estimateMin && t.done === false) a.estimateMin = x.estimateMin;
    if (by) a.by = by;
    return a as AssistantAction;
  };
  const out: AssistantAction[] = [];
  for (const a0 of actions) {
    const a = a0 as Record<string, any>;
    if (a.type === 'add_task' && a.title) {
      const t = findPending(String(a.title));
      if (t) {
        merged.push(t.title);
        if (!t.done) out.push(upd(t, a, a.by));
        continue;
      }
    }
    if (a.type === 'split_task' && Array.isArray(a.steps)) {
      // 拆的是已经拆过的大任务（同名或同 id）：步骤对上已有子任务的就挪那个子任务，对不上的才新加
      const parent =
        (a.taskId && refs.find(r => r.task.id === a.taskId && r.task.split)?.task) ||
        (!a.taskId && a.title ? refs.find(r => r.task.split && normTitle(r.task.title) === normTitle(String(a.title)))?.task : undefined);
      if (parent) {
        // 大任务的截止改了：跟着改
        if (a.due && a.due !== parent.due) out.push({ type: 'update_task', taskId: parent.id, due: a.due } as AssistantAction);
        const kids = refs.filter(r => r.task.parentId === parent.id).map(r => r.task);
        let prevKidId: string | undefined;
        for (const st of a.steps as Record<string, any>[]) {
          const k = kids.find(x => titleKey(x.title) === titleKey(String(st.title ?? '')));
          if (k) {
            merged.push(k.title);
            if (!k.done) out.push(upd(k, st, a.by));
            prevKidId = k.id;
          } else {
            out.push({ type: 'add_subtask', parentId: parent.id, title: st.title, estimateMin: st.estimateMin, energyCost: st.energyCost, date: st.date, due: st.due, onDay: st.onDay, startTime: st.startTime, by: a.by } as unknown as AssistantAction);
          }
        }
        void prevKidId;
        continue;
      }
      // 新的大任务，但有几步其实已经是别处的任务：那几步不再新建
      const steps = (a.steps as Record<string, any>[]).filter(st => {
        const t = findPending(String(st.title ?? ''));
        if (!t) return true;
        merged.push(t.title);
        if (!t.done) out.push(upd(t, st, a.by));
        return false;
      });
      if (!steps.length) continue;
      out.push({ ...(a as object), steps } as AssistantAction);
      continue;
    }
    if (a.type === 'add_subtask' && a.parentId && a.title) {
      const t = findPending(String(a.title), String(a.parentId));
      if (t) {
        merged.push(t.title);
        if (!t.done) out.push(upd(t, a, a.by));
        continue;
      }
    }
    out.push(a0);
  }
  // AI 想「全删了重建」：重建的部分已经改成挪原来那份了，就不能再把原来那份删掉
  // （不然先删、后挪，挪的全是「找不到这个任务」，结果整个任务没了）
  const byId = new Map(refs.map(r => [r.task.id, r.task]));
  const keep = new Set<string>();
  const keepWithParents = (id?: string) => {
    let cur = id ? byId.get(id) : undefined;
    while (cur && !keep.has(cur.id)) {
      keep.add(cur.id);
      cur = cur.parentId ? byId.get(cur.parentId) : undefined;
    }
  };
  for (const a of out as Record<string, any>[]) {
    if (a.type === 'update_task') keepWithParents(a.taskId);
    if (a.type === 'add_subtask') keepWithParents(a.parentId);
  }
  const final = out.filter(a => {
    const x = a as Record<string, any>;
    if (x.type === 'delete_task' && keep.has(x.taskId)) {
      merged.push(byId.get(x.taskId)?.title ?? '');
      return false;
    }
    return true;
  });
  return { actions: final, merged: [...new Set(merged.filter(Boolean))] };
}
