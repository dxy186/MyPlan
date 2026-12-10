/**
 * 习惯一有变化（新记住一条、改了、删了），后台让 AI 把它整理成排程规则，
 * 然后把所有没做完的任务按新规则重新排，并告诉你哪些任务换了时间。
 */
import { callChatJSON, getAiConfig } from '@/app/utils/ai';
import { cleanRules } from '@/app/utils/habit-rules';
import { KIND_HINT, TASK_KINDS } from '@/app/utils/estimate-model';
import { KEYS, loadJSON, minutesToHM } from '@/app/utils/planning';
import type { ScheduleResult } from '@/app/utils/scheduler';

import { Memory, loadMemories, saveMemories } from './habits';
import { commitState, loadPlanState } from './plan-store';

export const HABIT_APPLIED_EVENT = 'myplan:habit-applied';
export type HabitApplied = { habits: string[]; moved: { title: string; from: string; to: string }[]; rules: number };

const tried = new Map<string, number>();
let busy = false;

export const HABIT_PROMPT = `把用户的习惯 / 偏好变成排程规则。只管「什么任务、哪几天、几点不排或只排在几点」这类和时间安排有关的；
说话风格、喜好、身体状况这类不影响排程的，rules 给空数组。
每条规则：
{"text":"一句话说明","kinds":["记忆|理解|应用|分析|评价|创造|执行"（可省）],"keywords":["标题里出现就算（可省）"],"energy":["high|medium|low"（可省，费脑的 = high）],"days":[0-6，0 是周日（可省 = 每天）],"avoid":[{"start":"HH:MM","end":"HH:MM"}]（这些时间不排）,"only":{"start":"HH:MM","end":"HH:MM"}（只排在这段，可省）}
kinds / keywords / energy 都不写 = 对所有任务生效。「晚上」= 18:00–24:00，「上午」= 08:00–12:00，「下午」= 12:00–18:00，「睡前」按 22:00 起算。
认知层级：${TASK_KINDS.map(k => `${k}（${KIND_HINT[k]}）`).join('；')}
只输出 JSON：{"items":[{"id":"…","rules":[…]}]}，每条习惯一项。`;

/** 还没整理成规则的习惯 */
export function pendingHabits(ms: Memory[], now = Date.now()) {
  return ms.filter(m => !m.compiled && now - (tried.get(m.id) ?? 0) > 3 * 60000);
}

function firstStarts(s: ScheduleResult | null) {
  const out = new Map<string, { title: string; date: string; startMin: number }>();
  for (const i of s?.items ?? []) {
    if (i.type !== 'task' || !i.taskId) continue;
    const cur = out.get(i.taskId);
    if (!cur || i.date < cur.date || (i.date === cur.date && i.startMin < cur.startMin)) out.set(i.taskId, { title: i.title, date: i.date, startMin: i.startMin });
  }
  return out;
}
const fmt = (x: { date: string; startMin: number }) => `${Number(x.date.slice(5, 7))}/${Number(x.date.slice(8, 10))} ${minutesToHM(x.startMin)}`;

/** 按现在的习惯重排一次，返回哪些任务换了时间 */
export async function replanForHabits(habits: string[]): Promise<HabitApplied> {
  const before = firstStarts(await loadJSON<ScheduleResult | null>(KEYS.schedule, null));
  const st = await loadPlanState();
  const after = firstStarts(await commitState(st));
  const moved: HabitApplied['moved'] = [];
  for (const [id, a] of after) {
    const b = before.get(id);
    if (b && (b.date !== a.date || b.startMin !== a.startMin)) moved.push({ title: a.title, from: fmt(b), to: fmt(a) });
  }
  const rules = (st.memories ?? []).reduce((n, m) => n + (m.rules?.length ?? 0), 0);
  return { habits, moved, rules };
}

export async function runHabitCompile(): Promise<number> {
  if (busy) return 0;
  busy = true;
  try {
    const cfg = await getAiConfig();
    if (!cfg.apiKey) return 0;
    const todo = pendingHabits(await loadMemories()).slice(0, 10);
    if (!todo.length) return 0;
    const now = Date.now();
    todo.forEach(m => tried.set(m.id, now));
    const raw = await callChatJSON<{ items?: { id?: string; rules?: unknown }[] }>(
      [
        { role: 'system', content: HABIT_PROMPT },
        { role: 'user', content: todo.map((m, i) => `${i + 1} | ${m.text}`).join('\n') + '\n（id 填序号）' },
      ],
      { model: cfg.model }
    );
    const got = new Map<string, ReturnType<typeof cleanRules>>();
    for (const it of raw?.items ?? []) {
      const m = todo[Number(String(it?.id ?? '').replace(/\D/g, '')) - 1];
      if (m) got.set(m.id, cleanRules(it?.rules));
    }
    if (!got.size) return 0;
    // 重新读：整理期间可能又改了
    const ms = await loadMemories();
    const changed: string[] = [];
    for (const m of ms) {
      if (!got.has(m.id) || m.compiled) continue;
      m.rules = got.get(m.id);
      m.compiled = true;
      if (m.rules?.length) changed.push(m.text);
    }
    await saveMemories(ms);
    // 有影响排程的规则：所有没做完的任务重排，并告诉用户
    if (changed.length) {
      const r = await replanForHabits(changed);
      if (typeof window !== 'undefined') window.dispatchEvent(new CustomEvent(HABIT_APPLIED_EVENT, { detail: r }));
    }
    return got.size;
  } catch (e) {
    console.warn('[MyPlan] 整理习惯规则失败，过一会儿再试', e);
    return 0;
  } finally {
    busy = false;
  }
}
