/**
 * 精力 → 排程：你说「累 / 还行 / 有劲」，就按此刻的状态把接下来的子任务调一遍，做成一个方案（确认才生效）。
 *
 * 累：
 *   - 今天接下来费脑的子任务 → 挪到明天（明天排在你历来最有劲的时段）
 *   - 今天必须做完的（截止就是今天、或者你定了就今天做）→ 列出来问你：拆成小段 / 晚点再做 / 照原样
 *   - 先补上一两个轻松的子任务（最多约 1 小时），让你现在也有事可做
 * 有劲：
 *   - 把接下来几天费脑的子任务提前到今天（今天剩下的空能装多少装多少，最多 3 个）
 * 还行：不动。
 *
 * 累还可以细分（研究里这三种不是一回事，调法也不一样）：
 *   困（嗜睡）：建议小睡 15–20 分钟；费脑的挪到清醒曲线回升的时段（今天傍晚够清醒就今天，不够就明天）
 *   脑子累（认知疲劳）：先歇 15 分钟、做轻松的换换脑子，费脑的往后推但还在今天
 *   不想动（动力低）：不挪任务，把接下来那个拆出一个 5 分钟就能开始的小头
 */
import { addDays, minutesToHM, PlanTask, todayStr } from '@/app/utils/planning';
import { curveLogs, dayCurve, hm } from '@/app/utils/circadian';
import type { ScheduleItem, ScheduleResult } from '@/app/utils/scheduler';

import { AssistantAction, PlanState, allTasks } from './plan-store';

export type EnergyLevel = 'low' | 'ok' | 'high';
export const ENERGY_LEVELS: { v: EnergyLevel; label: string; score: number; say: string }[] = [
  { v: 'low', label: '😫 累', score: 3, say: '😫 我现在有点累' },
  { v: 'ok', label: '🙂 还行', score: 6, say: '🙂 我现在状态还行' },
  { v: 'high', label: '⚡ 有劲', score: 9, say: '⚡ 我现在挺有劲的' },
];
export const levelOfScore = (s: number): EnergyLevel => (s <= 4.5 ? 'low' : s >= 7.5 ? 'high' : 'ok');

export type TiredKind = 'sleepy' | 'mental' | 'unmotivated';
export const TIRED_KINDS: { v: TiredKind; label: string; say: string; re: RegExp }[] = [
  { v: 'sleepy', label: '😪 其实是困', say: '😪 其实是困', re: /困|想睡/ },
  { v: 'mental', label: '🧠 其实是脑子累', say: '🧠 其实是脑子累', re: /脑子|脑袋|用脑/ },
  { v: 'unmotivated', label: '😶 其实是不想动', say: '😶 其实是不想动', re: /不想动|不想做|没动力|懒/ },
];
export const tiredKindOf = (text: string): TiredKind | undefined => TIRED_KINDS.find(k => k.re.test(text))?.v;

export type MustToday = { id: string; title: string; due?: string; minutes: number };
export type EnergyPlan = { level: EnergyLevel; actions: AssistantAction[]; lines: string[]; must: MustToday[] };

const nowMin = (d: Date) => d.getHours() * 60 + d.getMinutes();
const md = (d: string) => `${Number(d.slice(5, 7))}/${Number(d.slice(8, 10))}`;

function firstItems(schedule: ScheduleResult | null) {
  const m = new Map<string, ScheduleItem>();
  for (const i of schedule?.items ?? []) {
    if (i.type !== 'task' || !i.taskId) continue;
    const cur = m.get(i.taskId);
    if (!cur || i.date < cur.date || (i.date === cur.date && i.startMin < cur.startMin)) m.set(i.taskId, i);
  }
  return m;
}

export function energyPlan(
  state: PlanState,
  schedule: ScheduleResult | null,
  level: EnergyLevel,
  now = new Date(),
  runningTaskId?: string,
  kind?: TiredKind
): EnergyPlan {
  const today = todayStr();
  const tomorrow = addDays(today, 1);
  const cur = nowMin(now);
  const refs = allTasks(state.goals);
  const byId = new Map(refs.map(r => [r.task.id, r.task]));
  const effDue = (t: PlanTask) => t.due ?? (t.parentId ? byId.get(t.parentId)?.due : undefined);
  const leaf = (t: PlanTask) => !t.done && !t.split;
  const depsDone = (t: PlanTask) => (t.deps ?? []).every(d => byId.get(d)?.done !== false);
  const first = firstItems(schedule);
  // 今天接下来（还没开始的）排着的任务段
  const upcoming = (schedule?.items ?? []).filter(i => i.type === 'task' && i.taskId && i.date === today && i.startMin >= cur - 5 && i.taskId !== runningTaskId);
  const upcomingIds = [...new Set(upcoming.map(i => i.taskId as string))];
  const minutesToday = (id: string) => upcoming.filter(i => i.taskId === id).reduce((s, i) => s + (i.endMin - i.startMin), 0);

  const actions: AssistantAction[] = [];
  const lines: string[] = [];
  const must: MustToday[] = [];

  // 轻松 / 中等、今天没排上、前置都做完了的子任务（累的时候先做这些）
  const lightPool = refs
    .map(r => r.task)
    .filter(
      t =>
      leaf(t) &&
      t.energyCost !== 'high' &&
      !upcomingIds.includes(t.id) &&
      depsDone(t) &&
      t.startMin === undefined &&
      !(t.onDay && t.notBefore && t.notBefore > today) &&
      (!t.notBefore || t.notBefore <= addDays(today, 7))
    )
    .sort((a, b) => (a.energyCost === 'low' ? 0 : 1) - (b.energyCost === 'low' ? 0 : 1) || (first.get(a.id)?.date ?? '9').localeCompare(first.get(b.id)?.date ?? '9'));

  if (level === 'low' && kind === 'unmotivated') {
    // 不想动：不挪，把接下来那个拆出一个 5 分钟的小头，现在就开始
    const nextId = upcoming.sort((a, b) => a.startMin - b.startMin).map(i => i.taskId as string).find(id => {
      const t = byId.get(id);
      return !!t && leaf(t);
    });
    const t = nextId ? byId.get(nextId) : undefined;
    const at = minutesToHM(Math.ceil((cur + 2) / 5) * 5);
    if (!t) lines.push('今天接下来没有排着的子任务。不想动的时候，挑一件最小的事做 5 分钟就好。');
    else if (t.estimateMin <= 15) {
      actions.push({ type: 'update_task', taskId: t.id, notBefore: today, onDay: true, startTime: at } as AssistantAction);
      lines.push(`😶 不挪任务，只把开头变小：「${t.title}」本来就只要约 ${t.estimateMin} 分钟，${at} 先开始，做完就算赢。`);
    } else {
      actions.push({
        type: 'split_task',
        taskId: t.id,
        by: 'ai',
        steps: [
          { title: `先开个头：${t.title}（只做 5 分钟，打开材料、做第一小步）`, estimateMin: 5, energyCost: 'low', date: today, onDay: true, startTime: at },
          { title: `接着做：${t.title}`, estimateMin: Math.max(10, t.estimateMin - 5), energyCost: t.energyCost },
        ],
      } as unknown as AssistantAction);
      lines.push(`😶 不挪任务，只把开头变小：「${t.title}」拆出一个 5 分钟的小头，${at} 就开始。开了头通常就能接着做下去；做完 5 分钟真不想做了，也可以停。`);
    }
  } else if (level === 'low' && kind === 'mental') {
    // 脑子累：先歇一会儿、做轻松的换换脑子，费脑的往后推，但还在今天
    let at = Math.ceil((cur + 15) / 5) * 5;
    const lights = [
      ...upcomingIds.map(id => byId.get(id)).filter((t): t is PlanTask => !!t && leaf(t) && t.energyCost !== 'high' && t.startMin === undefined),
      ...lightPool.filter(t => t.estimateMin <= 60),
    ];
    const highs = upcomingIds.map(id => byId.get(id)).filter((t): t is PlanTask => !!t && leaf(t) && t.energyCost === 'high' && t.startMin === undefined);
    const order: string[] = [];
    for (const t of [...lights.slice(0, 2), ...highs]) {
      actions.push({ type: 'update_task', taskId: t.id, notBefore: today, onDay: true, startTime: minutesToHM(at) } as AssistantAction);
      order.push(`${minutesToHM(at)}「${t.title}」${t.energyCost === 'high' ? '（费脑）' : ''}`);
      at += Math.min(t.estimateMin, minutesToday(t.id) || t.estimateMin) + 10;
    }
    lines.push('🧠 脑子累通常不用整件推迟：先离开屏幕歇 15 分钟（走走、喝水），再做轻松的换换脑子，费脑的往后放一点，还在今天。');
    if (order.length) lines.push(`接下来的顺序：${order.join(' → ')}`);
    else lines.push('今天接下来没有排着的子任务，歇一会儿就好。');
  } else if (level === 'low') {
    const highs = upcomingIds.map(id => byId.get(id)).filter((t): t is PlanTask => !!t && leaf(t) && t.energyCost === 'high' && t.startMin === undefined);
    const moved: string[] = [];
    const later: PlanTask[] = [];
    for (const t of highs) {
      const due = effDue(t);
      const mustToday = (due !== undefined && due <= today) || (t.onDay === true && t.notBefore === today);
      if (mustToday) {
        must.push({ id: t.id, title: t.title, due, minutes: minutesToday(t.id) || t.estimateMin });
        continue;
      }
      later.push(t);
    }
    // 困：看今天的清醒曲线，傍晚回升得够（≥ 6.5 分）就挪到那时候，不够就明天
    let lateAt: number | undefined;
    if (kind === 'sleepy' && later.length) {
      try {
        const se = state.settings;
        const dc = dayCurve(curveLogs(state), today, { dayStartMin: se.dayStartMin, shift: se.chronotype?.shift ?? 0, now });
        const dayEnd = se.dayEndMin - (se.playMinPerDay || 0);
        // 「够清醒」：6.5 分，或者（你的曲线整体偏低时）今天的平均水平再高一点
        let sum = 0;
        let n = 0;
        for (let m = Math.round((dc.night.wake + 1) * 60); m <= dayEnd; m += 30) {
          sum += dc.at(m);
          n++;
        }
        const good = Math.min(6.5, (n ? sum / n : 6) + 0.3);
        for (let m = Math.ceil((cur + 90) / 15) * 15; m + 45 <= dayEnd; m += 15) {
          if (dc.at(m) >= good && dc.at(m + 45) >= good - 0.5) {
            lateAt = m;
            break;
          }
        }
      } catch {}
    }
    let at = lateAt;
    for (const t of later) {
      if (at !== undefined) {
        actions.push({ type: 'update_task', taskId: t.id, notBefore: today, onDay: true, startTime: minutesToHM(at) } as AssistantAction);
        at += (minutesToday(t.id) || t.estimateMin) + 15;
      } else actions.push({ type: 'update_task', taskId: t.id, notBefore: tomorrow, onDay: false } as AssistantAction);
      moved.push(t.title);
    }
    if (kind === 'sleepy') lines.push('😪 困的话最管用的是小睡 15–20 分钟（别超过 30 分钟，不然醒来更昏），或者出去走走、见见光。');
    if (moved.length)
      lines.push(
        lateAt !== undefined
          ? `🔋 按你的清醒曲线，${hm(lateAt)} 左右会回升，费脑的挪到那时候：${moved.map(x => `「${x}」`).join('、')}`
          : `🔋 挪到明天（排在你平时最有劲的时段）：${moved.map(x => `「${x}」`).join('、')}`
      );
    // 现在先做点轻松的：今天没排上、前置都做完了的轻松 / 中等子任务，补到约 1 小时
    const light = lightPool;
    let budget = 60;
    const pulled: string[] = [];
    for (const t of light) {
      if (budget <= 0 || pulled.length >= 2) break;
      if (t.notBefore && t.notBefore > today) actions.push({ type: 'update_task', taskId: t.id, notBefore: today, onDay: false } as AssistantAction);
      else if (first.get(t.id)?.date !== today) actions.push({ type: 'update_task', taskId: t.id, notBefore: today, onDay: true } as AssistantAction);
      else continue;
      pulled.push(`「${t.title}」（约 ${t.estimateMin} 分钟）`);
      budget -= t.estimateMin;
    }
    if (pulled.length) lines.push(`🍵 现在先做轻松的：${pulled.join('、')}`);
    if (must.length) lines.push(`⚠️ 这些今天必须做完、又费脑：${must.map(m => `「${m.title}」${m.due ? `（${md(m.due)} 截止）` : '（定在今天）'}`).join('、')}——怎么处理？点下面的选项。`);
    if (!lines.length) lines.push('今天接下来没有费脑的子任务，不用调整；累了就先歇一会儿。');
  } else if (level === 'high') {
    const dayEnd = state.settings.dayEndMin - (state.settings.playMinPerDay || 0);
    const used = upcoming.reduce((s, i) => s + (i.endMin - i.startMin), 0);
    let free = Math.max(0, dayEnd - Math.max(cur, state.settings.dayStartMin) - used - 30);
    const later = refs
      .map(r => r.task)
      .filter(t => {
        if (!leaf(t) || t.energyCost !== 'high' || t.startMin !== undefined || upcomingIds.includes(t.id) || !depsDone(t)) return false;
        if (t.onDay && t.notBefore && t.notBefore > today) return false; // 你定了在哪天做的不动
        const f = first.get(t.id);
        return !!f && f.date > today && f.date <= addDays(today, 7);
      })
      .sort((a, b) => (first.get(a.id)?.date ?? '').localeCompare(first.get(b.id)?.date ?? ''));
    const pulled: string[] = [];
    for (const t of later) {
      if (pulled.length >= 3 || free < Math.min(t.estimateMin, 45)) break;
      actions.push({ type: 'update_task', taskId: t.id, notBefore: today, onDay: true } as AssistantAction);
      pulled.push(`「${t.title}」（原 ${md(first.get(t.id)?.date as string)}）`);
      free -= t.estimateMin;
    }
    lines.push(pulled.length ? `⚡ 趁有劲提前到今天：${pulled.join('、')}` : '今天剩下的时间已经排满了（或者后面几天没有费脑的子任务可以提前），保持现在的安排就好。');
  } else {
    lines.push('状态还行，保持现在的安排。');
  }
  return { level, actions, lines, must };
}

/** 今天必须做完的费脑子任务：按你的选择变成操作 */
export function mustActions(must: MustToday[], choice: 'split' | 'later' | 'keep', now = new Date()): AssistantAction[] {
  if (choice === 'keep') return [];
  if (choice === 'later') {
    // 歇一会儿再做：一小时后开始（取整到 5 分钟），按顺序一个接一个
    let at = Math.ceil((nowMin(now) + 60) / 5) * 5;
    return must.map(m => {
      const a = { type: 'update_task', taskId: m.id, notBefore: todayStr(), onDay: true, startTime: minutesToHM(at) } as AssistantAction;
      at += m.minutes + 15;
      return a;
    });
  }
  // 拆成 25–30 分钟一段，中间自然会有休息
  return must
    .filter(m => m.minutes > 35)
    .map(m => {
      const n = Math.max(2, Math.round(m.minutes / 30));
      const per = Math.ceil(m.minutes / n / 5) * 5;
      return {
        type: 'split_task',
        taskId: m.id,
        by: 'ai',
        steps: Array.from({ length: n }, (_, i) => ({ title: `${m.title}（${i + 1}/${n}）`, estimateMin: per, energyCost: 'high', date: todayStr(), onDay: true })),
      } as unknown as AssistantAction;
    });
}

// ---------------------------------------------------------------------------
// 从任何地方说「我现在累 / 还行 / 有劲」：切到 AI 页出方案
// ---------------------------------------------------------------------------
export const ENERGY_PLAN_EVENT = 'myplan:energy-plan';
export type EnergyPlanRequest = {
  level: EnergyLevel;
  /** 要不要顺手记一条精力（一键选的要记；早安卡 / 做完一段打分时已经记过了） */
  log: boolean;
  /** 累的时候是哪种累（在方案下面点了「其实是困 / 脑子累 / 不想动」） */
  kind?: TiredKind;
};
let pending: EnergyPlanRequest | null = null;
export function openEnergyPlan(level: EnergyLevel, log = true, kind?: TiredKind) {
  pending = { level, log, ...(kind ? { kind } : {}) };
  if (typeof window !== 'undefined' && window.dispatchEvent) window.dispatchEvent(new CustomEvent(ENERGY_PLAN_EVENT, { detail: pending }));
}
export function takePendingEnergyPlan(): EnergyPlanRequest | null {
  const p = pending;
  pending = null;
  return p;
}
