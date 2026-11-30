/**
 * 秘书的早晚简报：每天一早一晚各一次，由 AI 根据你的数据写几句话，放进 AI 对话里，并发一条系统通知。
 * - 早间（打完早安卡后，或者一天开始 1 小时后）：今天最重要的事、哪里排得紧、一个具体建议
 * - 晚间（玩的时间开始时，最晚 23:00）：今天做完了什么、没做完的去哪了、明天要注意什么
 */
import AsyncStorage from '@react-native-async-storage/async-storage';

import { callChat, getAiConfig } from '@/app/utils/ai';
import { EnergyLog, KEYS, TimeLog, loadJSON, minutesToHM, saveJSON, todayStr } from '@/app/utils/planning';
import type { ScheduleResult } from '@/app/utils/scheduler';
import { chatPersonaPrompt, loadPersona } from './coach';
import { notify } from './followup';
import { allTasks, buildContext, loadPlanState } from './plan-store';

export const ASSISTANT_HISTORY_KEY = '@myplan_assistant_history';
/** 往 AI 对话里加了消息（简报等）：对话页重新读一下记录 */
export const HISTORY_APPENDED_EVENT = 'myplan:history-appended';
const DONE_KEY = '@myplan__briefs';
type Done = { morning?: string; evening?: string };

export type BriefKind = 'morning' | 'evening';

function minNow(d = new Date()) {
  return d.getHours() * 60 + d.getMinutes();
}

/** 现在该不该发简报（发过的不再发） */
export async function dueBrief(now = new Date()): Promise<BriefKind | null> {
  const today = todayStr();
  const done = await loadJSON<Done>(DONE_KEY, {});
  const st = await loadPlanState();
  const se = st.settings;
  const m = minNow(now);
  if (done.morning !== today && m < 14 * 60) {
    const card = (await loadJSON<EnergyLog[]>(KEYS.energyLogs, [])).some(l => l.date === today && l.source === 'morning');
    const skipped = (await loadJSON<string>('@myplan__morning_skip', '')) === today;
    if ((card || skipped) && m >= 4 * 60) return 'morning';
    if (m >= se.dayStartMin + 60) return 'morning';
  }
  const eveningAt = Math.max(18 * 60, Math.min(23 * 60, se.dayEndMin - Math.max(0, se.playMinPerDay || 0)));
  if (done.evening !== today && m >= eveningAt) return 'evening';
  return null;
}

async function todayDone(): Promise<string[]> {
  const today = todayStr();
  const logs = await loadJSON<TimeLog[]>(KEYS.timeLogs, []);
  const st = await loadPlanState();
  const done = allTasks(st.goals).filter(r => r.task.done && (r.task.doneAt || '').slice(0, 10) === today);
  const out = logs
    .filter(l => (l.startAt || l.createdAt || '').slice(0, 10) === today && l.minutes)
    .map(l => `- ${minutesToHM(new Date(l.startAt).getHours() * 60 + new Date(l.startAt).getMinutes())} 做「${l.title}」${l.minutes} 分钟${l.note ? `（${l.note}）` : ''}`);
  if (done.length) out.push(`- 今天勾完成的：${done.map(r => `「${r.task.title}」`).join('、')}`);
  return out;
}

export async function makeBrief(kind: BriefKind): Promise<string> {
  const st = await loadPlanState();
  const sch = await loadJSON<ScheduleResult | null>(KEYS.schedule, null);
  const ctx = buildContext(st, sch);
  const persona = chatPersonaPrompt(await loadPersona()).replace(/reply/g, '简报');
  const task =
    kind === 'morning'
      ? `现在是早上，请写今天的「早间简报」，像私人秘书当面汇报，4–6 句：
1. 今天最重要的 1–2 件事（看截止日和重要程度），以及它们排在几点；
2. 今天哪里排得紧或有风险（截止前时间不够、连着几段费脑的、今天早安卡显示精力偏低、和课程挨得太近……），没有就说今天节奏还行；
3. 给一个具体、马上能做的建议（比如先做哪件、哪段可以缩短、什么时候休息）。
不要把整天的日程逐条念一遍。`
      : `现在是晚上，请写今天的「晚间简报」，像私人秘书下班前汇报，4–6 句：
1. 今天实际做了什么（看下面「今天的时间记录」），肯定做到的部分；
2. 没做完的事现在排到了哪天（看当前排程），有没有因此变紧张；
3. 明天要注意什么：明天第一件事几点开始、最近的截止日、明天有没有特别满的时段；
4. 一句让他好好休息的话。
如果今天几乎没有记录，就温和地问一句今天过得怎么样，不要责怪。`;
  const extra = kind === 'evening' ? `\n\n## 今天的时间记录\n${(await todayDone()).join('\n') || '（今天没有计时记录）'}` : '';
  const text = await callChat(
    [
      {
        role: 'system',
        content: `你是用户的私人计划秘书。下面是他此刻的真实数据。${task}\n只输出简报正文（可以用一两个小标题或列点，但要短），不要输出 JSON，不要说「根据数据」。${persona}`,
      },
      { role: 'user', content: `${ctx}${extra}` },
    ],
    { temperature: 0.5, maxTokens: 700 }
  );
  return text.trim();
}

/** 到点就写一份简报，放进 AI 对话、发通知。返回写了哪种（没写返回 null） */
export async function runBriefIfDue(): Promise<BriefKind | null> {
  const kind = await dueBrief();
  if (!kind) return null;
  const cfg = await getAiConfig().catch(() => null);
  const done = await loadJSON<Done>(DONE_KEY, {});
  // 先记下「今天发过了」，失败也不反复重试打扰
  await saveJSON(DONE_KEY, { ...done, [kind]: todayStr() });
  if (!cfg?.apiUrl) return null;
  const body = await makeBrief(kind).catch(() => '');
  if (!body) return null;
  const head = kind === 'morning' ? '☀️ 早间简报' : '🌙 晚间简报';
  const raw = await AsyncStorage.getItem(ASSISTANT_HISTORY_KEY);
  const h = raw ? (JSON.parse(raw) as unknown[]) : [];
  h.push({ role: 'assistant', content: `**${head}**\n${body}`, at: new Date().toISOString() });
  await AsyncStorage.setItem(ASSISTANT_HISTORY_KEY, JSON.stringify(h));
  if (typeof window !== 'undefined' && window.dispatchEvent) window.dispatchEvent(new Event(HISTORY_APPENDED_EVENT));
  notify(head, body.replace(/[*#>]/g, '').slice(0, 120), `brief-${kind}`, 'today');
  return kind;
}
