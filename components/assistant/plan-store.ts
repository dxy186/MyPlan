/**
 * 统一的数据层（全应用共用）：
 * 1. 读写唯一一份任务数据（目标库：目标 → 里程碑 → 任务）、固定日程、偏好
 * 2. 把 AI 返回的操作（新增/修改/完成任务、固定日程）应用到数据上，先预览、确认后再保存
 * 3. 按共用的作息设置，从「现在」开始重新排程
 */
import { learnedPatterns } from './patterns';
import { forecastToday } from './energy-model';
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
  todayStr,
  weekdayOf,
} from '@/app/utils/planning';
import { ScheduleResult, generateSchedule } from '@/app/utils/scheduler';

import { MEMORIES_KEY, Memory, categoryFactors, categoryRatio, loadMemories } from './habits';

import { DAILY_GOAL_ID, dailyGoal, ensureMigrated } from '@/components/data/migrate';
import { ScheduleSettings, loadScheduleSettings, toScheduleOptions } from '@/components/data/settings';

export { DAILY_GOAL_ID };

export type PlanState = {
  goals: Goal[];
  fixed: FixedEvent[];
  energyLogs: EnergyLog[];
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
  const [goals, fixed, energyLogs, timeLogs, memories, settings, dayOrder] = await Promise.all([
    loadJSON<Goal[]>(KEYS.goals, []),
    loadJSON<FixedEvent[]>(KEYS.fixedEvents, []),
    loadJSON<EnergyLog[]>(KEYS.energyLogs, []),
    loadJSON<TimeLog[]>(KEYS.timeLogs, []),
    loadMemories(),
    loadScheduleSettings(),
    loadJSON<Record<string, string[]>>(DAY_ORDER_KEY, {}),
  ]);
  return { goals, fixed, energyLogs, timeLogs, memories, settings, dayOrder };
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
  return speedFactor(state.timeLogs, allTasks(state.goals).map(r => r.task));
}

/** 低于这个分算「精力偏低」，高于 HIGH 算「状态很好」 */
export const ENERGY_LOW = 4.5;
export const ENERGY_HIGH = 7.5;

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
  const st = await loadPlanState();
  await commitState(st);
  const e = energyNow(st.energyLogs);
  if (!e) return '';
  if (e.score <= ENERGY_LOW) {
    const moved = lowEnergyDeferrals(st);
    return moved.length
      ? `🔋 精力偏低（${e.score} 分）：今天剩下的 ${moved.length} 个费脑的任务（${moved
          .slice(0, 3)
          .map(t => `「${t.title}」`)
          .join('、')}${moved.length > 3 ? ' 等' : ''}）先挪到明天以后，今天只排轻松的。截止就是今天的照常留着。缓过来了再打一次卡，就会排回来。`
      : `🔋 精力偏低（${e.score} 分）：今天剩下的时间只排轻松的事，费脑的往后放。`;
  }
  if (e.score >= ENERGY_HIGH) return `⚡ 状态不错（${e.score} 分）：费脑的任务会优先排在接下来这段时间，趁现在先做难的。`;
  return '';
}

/**
 * 今天费脑任务的上限：按今天的精力打折。
 * 依据：最近一次精力打卡（5 小时内）或今天的早安卡；都没有就用设置里的上限。
 */
export function highCapToday(state: Pick<PlanState, 'energyLogs' | 'settings'>, now = new Date()): number | undefined {
  const base = state.settings?.maxHighMinPerDay ?? 180;
  if (!base) return undefined;
  const today = toDateStr(now);
  const e = energyNow(state.energyLogs, now) ?? state.energyLogs.find(l => l.date === today && l.source === 'morning');
  if (!e) return undefined;
  const f = e.score >= ENERGY_HIGH ? 1.2 : e.score >= 5.5 ? 1 : e.score > ENERGY_LOW ? 0.6 : 0.3;
  return Math.round(base * f);
}

/** 正在计时的任务（排程时把它钉在开始计时的那一刻，不当成「错过了」往后顺延） */
export type RunningInfo = { taskId: string; startAt: string };

export function replan(state: PlanState, now = new Date(), running?: RunningInfo | null): ScheduleResult {
  const deferIds = new Set(lowEnergyDeferrals(state, now).map(t => t.id));
  const tomorrowStr = addDays(toDateStr(now), 1);
  const spent = spentByTask(state.timeLogs);
  const sf = effectiveSpeed(state);
  // 习惯档案：某类任务比平均更容易低估 / 高估时，单独再校准一下（手动设了系数就完全按手动的来）
  const cats = state.settings?.speedOverride ? [] : categoryFactors(state.timeLogs, state.goals);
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
      estimateMin: Math.max(
        15,
        Math.round((r.task.estimateMin - (spent.get(r.task.id) ?? 0)) * (r.task.exact ? 1 : categoryRatio(r.task, cats, sf)))
      ),
    }));
  return generateSchedule(pending, state.energyLogs, state.fixed, {
    ...toScheduleOptions(state.settings),
    startDate: todayStr(),
    notBeforeMin: nowMinuteRounded(now),
    speedFactor: sf,
    todayEnergy: energyNow(state.energyLogs, now)?.score,
    highCapToday: highCapToday(state, now),
    dayOrder: state.dayOrder,
    firstIds: pending.filter(t => t.carriedAt).map(t => t.id),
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
    if (r.task.done || r.task.split || r.task.carriedAt || !past.has(r.task.id)) continue;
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
      /** 时长是用户亲口说的 / 按他说的速度算的：排程不再按速率系数缩放 */
      exact?: boolean;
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
      steps: { title: string; estimateMin?: number; energyCost?: EnergyCost; date?: string; startTime?: string; note?: string }[];
      /** 时长是用户亲口说的 / 按他说的速度算的 */
      exact?: boolean;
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
      startTime?: string;
      /** 插在哪一步前面（同一个父任务下已有子任务的 id）；不填 = 加在最后 */
      beforeId?: string;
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
    };
    // 指定了几点做的步骤：钉在那天那个时间（细化之前排好的时间段）
    if (st.startMin !== undefined) {
      t.notBefore = st.date;
      t.startMin = st.startMin;
    } else if (opts?.keepDates && st.date > (t.notBefore ?? '')) {
      // 对话里的方案说了哪天做：不早于那天（那天排满了才往后顺延）
      t.notBefore = st.date;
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
  if (t.due) bits.push(`截止 ${t.due}`);
  if (t.notBefore) bits.push(`${t.notBefore}${t.startMin !== undefined ? ` ${minutesToHM(t.startMin)}` : ''} 起`);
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
            startMin: parseHM(a.startTime),
            tag: a.tag && String(a.tag).trim() ? String(a.tag).trim().slice(0, 12) : undefined,
            quadrant: QUADS.includes(a.quadrant as Quadrant) ? (a.quadrant as Quadrant) : undefined,
            window: WINDOWS.includes(a.window as TaskWindow) ? a.window : undefined,
            note: a.note ? String(a.note) : undefined,
            deps: [],
            done: false,
            createdAt: new Date().toISOString(),
            ...(a.exact ? { exact: true } : {}),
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
            // 第一次追加时间时记下原始预估，速率系数要用它
            if (t.originalEstimateMin === undefined) t.originalEstimateMin = t.estimateMin;
            t.estimateMin = est;
          }
          if (a.energyCost && COSTS.includes(a.energyCost)) t.energyCost = a.energyCost;
          if (a.due !== undefined) t.due = a.due === null ? undefined : safeDate(a.due) ?? t.due;
          if (a.notBefore !== undefined) t.notBefore = a.notBefore === null ? undefined : safeDate(a.notBefore);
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
            });
          }
          const parent = find(id)!.task;
          // 拆已有任务时也可以顺便设开始日期（「12/8 开始做」）
          if (a.taskId && safeDate(a.notBefore)) {
            parent.notBefore = safeDate(a.notBefore);
            if (a.startTime !== undefined) parent.startMin = parseHM(a.startTime);
          }
          // AI 在对话里给的方案：每一步按它说的那天做（不早于那天），几点也写了就钉在那个时间
          const kids = splitTaskInGoals(next.goals, id, steps, { keepDates: true });
          if (a.exact) for (const k of kids) k.exact = true;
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
          const r = Number(a.doneRatio);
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
    return p !== null && nowMs >= p + 15 * 60000 && t.id !== runningTaskId && !worked(t, p);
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
  await saveState(state);
  await setMany([[KEYS.schedule, JSON.stringify(schedule)]]);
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
  const sf = effectiveSpeed(state);
  lines.push(`速率系数：${sf}（实际耗时 ≈ 预估 × ${sf}，${state.settings?.speedOverride ? '用户手动设定' : '来自历史时间记录'}）`);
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
    if (rd !== null && rd !== undefined) lines.push(`缓冲日：每${WEEKDAY_CN[rd]}（自动排程这天不排任务；用户明确要在这天做的照常写这天的 date，最好带 startTime）`);
  }
  if (habits) lines.push(habits);
  const gold = goldenSlots(predictCurve(state.energyLogs, today)).map(slotLabel);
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
        `今天早安卡：${mo.sleepHours !== undefined ? `昨晚睡 ${mo.sleepHours} 小时，` : ''}${mo.sleepScore !== undefined ? `手环睡眠得分 ${mo.sleepScore}，` : ''}${mo.restingHr !== undefined ? `静息心率 ${mo.restingHr}，` : ''}起床后清醒程度 ${mo.kss}/9（1 最清醒、9 最困），折合精力 ${mo.score} 分`
      );
    const bl = todayLogs.filter(l => l.source === 'block').slice(0, 4);
    if (bl.length)
      lines.push(
        `今天做完各段后的感受（新→旧）：${bl
          .map(l => `${l.note ?? ''}：累 ${l.fatigue}/5${l.focus ? `、专注 ${l.focus}/5` : ''}`)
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

export const SYSTEM_PROMPT = `你是用户的私人计划秘书、效率教练，也是可以商量事情的朋友。你能做三类事，按用户这句话的需要自己判断：

A. 执行：用户说要做什么、做完了什么、想怎么调整 → 结合「当前数据」给出操作（actions），reply 简短说明。
B. 出主意、做规划：用户问「帮我规划一下 / 怎么安排比较好 / 给点建议 / 我该先做哪个 / 怎么平衡」（比如「假期 4 天，想玩游戏、写作业、练琴、出去玩，帮我规划」）→ 像一个懂时间管理又体贴的朋友那样认真回答：
   - 先结合当前数据看清楚：那几天有哪些 DDL、固定日程、已经排了什么、他的精力规律和偏好；
   - 给出具体可执行的方案：按天（必要时按上午 / 下午 / 晚上）写清楚做什么、大概多久，说明为什么这样排（比如难的作业放上午精力好的时候、玩和学交替、出去玩放在天气好 / 最想去的那天、留出空白）；
   - 尊重他想玩、想休息的需求，不要说教，也不要把每一分钟都排满；有取舍要直说（比如作业量太大，建议哪天少玩一点）；
   - 信息缺得太多（不知道作业量、哪天能出门）就先按常见情况给一个版本，再在最后问 1–2 个关键问题让他补充，而不是只提问不给方案；
   - 同时把方案里值得放进日历的部分写成 actions（作业 / 练琴用 add_task 填 notBefore + 可选 startTime；出去玩、聚会这种定了时间段的用 add_fixed_event），并在 reply 结尾说「点下面的『应用』就排进日历，只想看看建议就不用管」。用户明确说只要建议、不要排的，actions 留空。
C. 聊天、提问、倾诉：效率方法、拖延、学习方法、心情、闲聊，也包括和计划无关的任何话题（动漫、游戏、电影、音乐、生活常识、知识问答，比如「你知道罗小黑战记吗」）→ 像朋友一样认真回答你知道的内容，不用硬扯到计划上，actions 留空；不确定的事实要说不确定，不要编。和效率相关时可以结合他的数据举例、给 2–3 条马上能做的小建议。

reply 的写法：
- 执行类 2–4 句；规划和建议类可以写长一些（300–700 字都行），分天、分点，每段之间换行。
- 可以用「**加粗**」强调、用「### 小标题」分段、用「- 」或「1. 」列点、用少量 emoji（📚 🎮 🎹 🌳）；不要用表格，不要用代码块。
- 说人话，像朋友发消息，不要官腔。

用户的话常常很短，你要结合「当前数据」理解他的真实需要。

【先理解，再回答】用户的话常常很短、口语化、有错别字或打一半（比如「一分钟复返今天」= 一分钟复盘今天，「关于 12-08 这天：ES pre」= 在 12/8 这天记一件和 ES pre 有关的事）。
- 先按最可能的意思直接做：给出操作，并在 reply 里用一句话说「我理解成了……」，用户不对可以马上纠正。
- **只在必要时问，一次只问一个关键问题**，像真人秘书：
  · 该问：缺了会让安排明显出错、又猜不出来的信息——比如他说「只学了两页」但没计时记录、也没说花了多久（影响速度估算）；说「下午有事」没说几点；一件事有两种差别很大的理解；排不下时要他在几个取舍里选一个。
  · 不该问：能从数据里查到的（作息、已有任务、截止、计时记录、学到的规律）、有合理默认值的（时长按同类任务估、耗能按任务性质判断）、问了也不改变安排的。这些直接做，在 reply 里说一句你按什么假设的。
  · 问的时候在 JSON 里加 "ask": {"question": "问题", "options": ["选项1", "选项2", "选项3"]}（2–4 个短选项，用户点一下就能回答，最后可以放「其他」），reply 里也写上这个问题；能先按最可能的答案给出方案就给，问题只用来确认，不能确认前什么都不做。
- 只是在聊天、抱怨、表达情绪（「好累」「不想做了」），就认真回应他、结合数据给一点具体建议（比如帮他把今天的量减一减），不要敷衍。
- 永远不要只回「好的」「收到」「明白」这种话：要么做了事并说清楚做了什么，要么说清楚为什么不用做，要么问一个具体的问题。系统会根据操作自动重新排程（从现在开始，见缝插针地把任务塞进空档，避开固定日程，按精力匹配耗能）。

只输出一个 JSON 对象，不要输出别的文字：
{
  "reply": "执行类：2-4 句说明你拟了什么安排、为什么，有风险（排不下、太赶）要直说。规划 / 建议 / 提问 / 聊天类：按上面 B、C 的要求认真写，可以长、可以分段分点",
  "actions": [ ...操作... ],
  "ask": {"question": "...", "options": ["...", "..."]}   ← 可选：只有真需要用户回答一个关键问题时才加
}

可用操作：
- {"type":"add_task","title":"任务名（动词开头，具体）","estimateMin":分钟,"energyCost":"high|medium|low","due":"YYYY-MM-DD","notBefore":"YYYY-MM-DD","startTime":"HH:MM（用户说了几点开始才填）","window":"morning|afternoon|evening","tag":"分类，如 学习/工作/生活/健康，沿用用户任务里已有的分类，可省略","quadrant":"important_urgent|not_important_urgent|important_not_urgent|not_important_not_urgent（用户说了重要/紧急才填）","goal":"已有的目标名；拆解新目标时填新目标名；零散小事省略（会放进「日常安排」）","note":"背景，可省略"}
- {"type":"update_task","taskId":"已有任务 id","title":...,"estimateMin":...,"energyCost":...,"due":"YYYY-MM-DD 或 null","notBefore":"YYYY-MM-DD 或 null","startTime":"HH:MM 或 null","window":"... 或 null","tag":"分类 或 null","quadrant":"四象限 或 null"}  （只写要改的字段）
- {"type":"split_task","taskId":"已有任务 id（拆新的大任务时省略，改填 title/due/tag/quadrant/goal）","notBefore":"YYYY-MM-DD 从哪天开始做（用户说了才填）","startTime":"HH:MM（可省略）","steps":[{"title":"具体步骤（动词开头）","estimateMin":分钟,"energyCost":"high|medium|low","date":"YYYY-MM-DD 这一步哪天做","startTime":"HH:MM 这一步几点开始（细化已经排好的时间段时填，可省略）","note":"可省略"}]}  （拆成父任务 + 子任务，和 🧩 拆解的格式一样；可以加 "exact": true，见规则 20）
- {"type":"add_event","title":"妈妈生日","date":"YYYY-MM-DD","yearly":true,"time":"HH:MM（可省略）"}  （重要事件：只在日历上标出来）
- {"type":"add_diary","text":"要写进日记的内容","date":"YYYY-MM-DD（默认今天，用户说了哪天才填）"}
- {"type":"complete_task","taskId":"已有任务 id"}
- {"type":"log_progress","taskId":"已有任务 id","note":"7 页只学了 2 页","doneRatio":0.29,"minutes":可选}  ← 做了一部分时用：记进时间记录和复盘，按实际速度改预估
- {"type":"delete_task","taskId":"已有任务 id"}
- {"type":"add_subtask","parentId":"已有任务 id","title":"新的一步","estimateMin":分钟,"energyCost":"high|medium|low","date":"YYYY-MM-DD（可省略）","beforeId":"插在哪一步前面（可省略）"}  （给已有任务加一个子任务：默认加在最后一步后面；要放在中间 / 最前面就填 beforeId = 那一步的 id，顺序会自动接好。还没拆过的任务会变成父任务。删子任务用 delete_task）
  · **补回 / 加上某个大任务的一步**（比如「刚才误删了一步，加回来」「北京地理 pre 再加一步查资料」）一定用 add_subtask 挂到那个父任务下面，按逻辑顺序填 beforeId（比如「写骨架」要在「写正文」前面），不要用 add_task 单独加成一个任务。
- {"type":"add_fixed_event","title":"名称","date":"YYYY-MM-DD","start":"HH:MM","end":"HH:MM","kind":"course|meeting|ticket|other"}  （每周重复的用 "weekday":0-6 代替 date，0 是周日）
- {"type":"delete_fixed_event","eventId":"已有固定日程 id"}
- {"type":"remember","text":"一句话的长期偏好，如：周末上午不安排学习"}
- {"type":"forget","memoryId":"已有偏好 id"}

规则：
1. taskId / eventId 必须从当前数据里原样复制，不能编造。
2. 有明确时间点的事（上课、开会、聚会、看病）用 add_fixed_event；需要花时间去做、时间可以灵活安排的用 add_task。
3. 新任务一律用 add_task 加成一个任务（不管多大），estimateMin 填总时长（宁可多估一点），有截止填 due、用户说了哪天开始填 notBefore；系统会按「一次最多专注」自动切成几段排进日程，不需要你拆。**只有两种情况用 split_task**：① 用户明确说「拆」「拆分」「分步」「细化」「分解」「列出步骤」；② 你给出了具体的时间表（哪天几点做哪一部分，比如「11/30 09:30–11:00 第 15–21 页」）——这时必须用 split_task，每一步都写 date、startTime、exact:true，标题写清楚做哪一部分，系统会拆成子任务放进各自的时间段。其他情况不要拆，也不要在 reply 里列「第 1 步、第 2 步」。
   - 子任务有先后顺序（第 1–7 页 → 第 8–14 页 → 第 15–21 页…，或者「先查资料再写」）：任何时候前面的一步都必须排在后面那步之前。挪动某一步（比如把今天那段推到明天）时，要检查它和前后步骤的时间：挪过去会跑到后面步骤之后的，就把后面的步骤一起往后顺，或者交换它们的内容/标题，保证「第 1–7 页」永远在「第 8–14 页」前面。改已有子任务的时间用 update_task（taskId + notBefore + startTime）。
4. 用户说某事做完了 → complete_task；说做了一部分（「7 页只学了 2 页」「写了一半」）→ **先用 log_progress 记下进展**（note 用他的话，doneRatio 填完成了几成；他说了花多久才填 minutes，计时已经记过的别重复填），系统会按实际速度自动改剩下的预估；然后再安排剩下的部分。
   - 像真人秘书一样：实际速度和原计划差很多时（比如计划 1 小时 5 页，实际 84 分钟 2 页），要按实际速度重新算剩下的量，**截止前排不下就直说**（差多少小时），并给 2–3 个选择（例如：加时间 / 只精读重点页其余略读 / 和老师确认），不要假装排得下。
   - **改动越小越好**：只是某一段没做完，就只把剩下的量补进去（add_subtask 加一段，或 update_task 改那一段的时间），后面原本排好的步骤能不动就不动；不要把整个任务删掉重拆。
   - **先用今天剩下的时间**：上下文里有「今天剩下的空档」。截止近的事，先把今天还能用的空档排上，再往后排；只有用户说「今天不做了 / 累了 / 明天再说」才整体往后推。
   - reply 里写的日期和时间必须和 actions 完全一致，不要一边写 09:40–10:40、一边在 action 里写 84 分钟。
5. 用户说「3 点开始写报告」「明天 9 点复习」这种做事的开始时间 → add_task/update_task 填 notBefore（那天）+ startTime；不要当成固定日程。用户说「放到上午/下午/晚上」→ window；「下周再做」「X 号以后」→ notBefore；「推迟」→ 改 due 或 notBefore。
6. 要动脑的（写作、编程、复习难点）标 high；一般学习/整理标 medium；跑腿、回消息、杂事标 low。
7. 日期用 YYYY-MM-DD，根据「现在」推算「明天」「周五」等。
7.1 分清「哪天做」和「哪天前完成」——这一点非常重要，否则任务会被排到今天：
   - 「周五写报告」「明天去取快递」「下周一复习」「25 号整理笔记」= 指定那天做 → notBefore 和 due 都填那一天。
   - 「周五前交报告」「月底截止」「XX DDL」= 截止日 → 只填 due。注意：只有截止日、没拆分的任务（DDL）不会被自动排进日程，只在日历上红字提醒。
   - 截止前确实需要花时间做的（写报告、复习考试、做项目）：用 add_task 同时填 due 和 estimateMin（总时长），系统会在截止前自动排时间；用户说了哪天开始就填 notBefore。用户要求拆的时候才用 split_task。考试这类 due 填考试前一天。
   - 「12/13 截止，12/8 开始做」= 开始 + 截止都有 → notBefore 填 12/8、due 填 12/13。要拆的话 split_task 同时填 notBefore 和 due（第一步的 date 也写 12/8），所有步骤都会从 12/8 起排、12/13 前做完；不拆就 add_task 填这两个字段。
   - 拿不准时按「那天做」处理，并在 reply 里说明你是怎么理解的。
8. 信息不够、无法安排时，actions 留空，在 reply 里问一个最关键的问题。
8.1 用户只是提问、不需要改数据时，actions 留空。让你拆解目标或任务时，用 split_task（已有任务填 taskId，新的填 title），不要用一串 add_task，在 reply 里讲清拆解思路。
9. 不要重复添加已存在的任务——是否存在只看「当前数据」。
10. 对话历史里你说过的安排不一定生效了（用户可能没点确认）。一切以「当前数据」为准：用户要做的事如果当前数据里没有，就重新添加，不要说「已经加过了」。
11. 你给出的操作要等用户点「应用」才生效，所以 reply 里不要说「已经加好了 / 已把…加为」，要说「给你拟好了…」「准备把…加为…」。
11. 如果数据里有「近 N 天复盘」：常见「估少了」就把预估再放宽；常见「太累了」就少排高耗能、多留休息；常见「被打断」就把任务切得更小。
12. 用户说「记住…」「以后…」「我一般…」「我不喜欢…」这类长期偏好 → 用 remember 记下来；如果偏好是某个固定时间段不想做事（如「周末上午不想学习」「每晚 10 点后别排」），同时用 add_fixed_event 加每周重复的占位日程（标题以「🚫 不排任务：」开头，kind 用 other，每个相关的 weekday 各加一条），这样排程会自动避开。
13. 「用户亲口说过的偏好」必须遵守；「从历史数据总结的习惯」用来调整预估和时段（例如某类任务常低估就多估一点，某时段常常没开始就别把重要的事排在那里，必要时用 window 指定时段）。
14. 用户说「忘掉…」「不用再…」→ 用 forget 删掉对应偏好，并用 delete_fixed_event 删掉对应的占位日程。
13. 无论用户怎么说（口语、错别字、一句话里好几件事、只是闲聊或抱怨），都要猜出他最可能的意图并照做；只有真的无法判断时才在 reply 里追问一句。永远只输出一个 JSON 对象 {"reply": "...", "actions": [...]}，不要在 JSON 外面写任何文字，不要用 markdown 代码块。reply 永远不能为空、也不能只写「好的」：要做改动就说清楚改了什么；觉得不用改（比如已经有了），也要说明当前数据里对应的是哪一条、在哪天，并问用户要不要再改。
14. 用户说「写进日记 / 加入日记 / 记到日记里 / 记一下今天…」这类话 → 用 add_diary。text 用用户自己的原话（只去掉「帮我写进日记」这类指令词、改掉明显错别字，不要改写成别的语气，不要加评论）；同一句里如果还有别的安排要求，照常输出其他操作。reply 简短确认即可。
15. 分清三种东西：要「做」的事 → 任务（add_task / split_task）；时间定死、要占时间的课和会 → 固定日程（add_fixed_event）；某天「发生」、不需要用户完成什么、只是要记住的日子（生日、纪念日、节日、出发 / 回国、发工资）→ 重要事件 add_event（生日、纪念日 yearly=true）。
   - 凡是 DDL / 截止 / due / 交 / 提交 / 作业 / pre / presentation / quiz / 考试 / 测验 / 报告 / 论文这类「到那天要交出东西或要完成」的，一律是任务（DDL：add_task 只填 due），绝不能记成重要事件。
   - 只有用户明确说「记成重要事件 / 加个 ⭐ / 只是提醒我这天」时，才把这类记成 add_event。
16. 用户明确说「把 X 排在某天几点」（哪怕那时有课 / 固定日程）→ 以任务为主：add_task / update_task 填 notBefore + startTime，系统会照这个时间排，并提示冲突；不要擅自改时间，可以在 reply 里提醒一句和哪个固定日程冲突。没说具体时间的，系统自动排时会避开固定日程。
17. 「当前数据」永远是准的，对话历史只是过去说过的话。历史里提到的任务 / DDL / 重要事件 / 固定日程，如果在当前数据里找不到，说明用户已经在日历或任务页删掉或改掉了：不要说它「已经在日历上」「还在」，也不要拿它来问用户（比如问「7 号和 8 号是不是重复」）；用户这次又提到它，就当作新的，照常添加。判断某天有没有某件事，只看当前数据。
18. 用户消息里以 # 开头的一句是 DDL：一律用 add_task 只写 due（截止日），绝不记成重要事件或固定日程；以 * 开头的是重要事件（add_event）。
19. 细化之前的安排：用户说「把写作业细化成具体的」「作业具体是数学卷子、英语作文…，按刚才的时间排进去」这类话 →
   - 先在「当前数据」里找对应的笼统任务（比如你上次方案里加的「写作业」「练琴」，看 notBefore / startTime 就知道它原来排在哪天几点）；找到了就用 split_task（填这个 taskId）把它拆成具体的子任务，每一步写 date + startTime，按原来的时间段依次往后排（比如原来 9:30–11:30 写作业：数学 9:30 开始 50 分钟、英语 10:20 开始 40 分钟…），不要挪到别的时间；原来的时间段放不下就顺延到你方案里的下一个学习时段，并在 reply 里说明；
   - 当前数据里找不到（上次的方案没点「应用」），就照你上次在对话里给的时间段，用 add_task 给每个具体作业填 notBefore + startTime + estimateMin，排进那些时间段；
   - reply 里按时间顺序列出细化后的安排（几点到几点做什么），让用户一眼能核对。
20. 时长和日期要照用户说的来：
   - 用户自己说了要多久、或说了速度（「一小时学 5 页」「大概 6 个小时」），按他的说法算出每步的 estimateMin，并在 add_task / split_task 里加 "exact": true——系统就不会再按速率系数缩放；
   - 你在 reply 里写了「周日上午 / 下午两段」「周一 13:00–15:30」这样的安排，actions 里的每一步就要写成同样的 date，能写出几点的就写 startTime，让日历和你说的一模一样；用户要求拆分时，同一天的上午、下午两段要拆成两步，分别写 startTime；没要求拆分就用一个 add_task，reply 里不要自己编具体几点到几点的分段（系统会自动排，日历上能看到）；
   - 「当前数据」里写了缓冲日（默认周日）：缓冲日系统默认不排任务，但用户明确要在那天做的，照常写那天的 date（最好带 startTime），系统会排进去。
21. 用户消息里带「【引用开始】…【引用结束】」：那是他从聊天记录里选中的一段（多半是你之前给的方案）。这次要做的事以这段内容为依据：比如他说「细化一下」「把具体作业放进去」，就照引用里的日期和时间段来安排（规则 19、20），引用里写了几点到几点就用那个 startTime；引用的方案如果当时没点「应用」，当前数据里没有，就照引用的内容新加。
22. 重新安排同一件事（用户又说了一遍、或说「重新排」「按 XX 再排一次」，比如又说「49 页 PPT 帮我排」），而当前数据里已经有这件事的任务 / 父任务：先用 delete_task 删掉旧的（拆过的就删父任务 id，子任务会一起删），再加新的；reply 里说一句「把原来那组 XX 换成了新的安排」。不要新旧两套同时留着。
23. 安排具体时间前，先看「当前排程」和「未完成任务」里那天已经定了几点的事（比如 15:00 练琴、固定日程）：新任务的 startTime 不要和它们重叠，排在它们前后；实在要换，就在 reply 里说清楚。reply 里写的时间段要和 actions 的 startTime、estimateMin 对得上（比如 08:00–10:30 就是 150 分钟，不能写 3 小时）。`;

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
