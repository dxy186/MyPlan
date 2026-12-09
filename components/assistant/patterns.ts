/**
 * 从你自己的数据里学到的规律（每次对话现算，数据越多越准），给 AI 看：
 * - 哪类任务你实际比预估慢 / 快多少（按标签或所属目标分组）
 * - 星期几、什么时段做完一段后通常比较累 / 状态好
 * - 睡眠和第二天早上精力的关系
 * AI 排同类任务时直接按这些来，不用你每次再说。
 */
import { ENERGY_SLOTS, EnergyLog, PlanTask, TimeLog } from '@/app/utils/planning';

const WK = ['周日', '周一', '周二', '周三', '周四', '周五', '周六'];
const r1 = (x: number) => Math.round(x * 10) / 10;
const avg = (a: number[]) => a.reduce((s, x) => s + x, 0) / a.length;

export type TaskWithGroup = { task: PlanTask; group: string };

export function learnedPatterns(tasks: TaskWithGroup[], logs: TimeLog[], energy: EnergyLog[]): string[] {
  const out: string[] = [];

  // 各类任务的实际速度改由时长模型（app/utils/estimate-model.ts）统一给出
  void tasks;
  void logs;

  // 2) 星期几 × 时段：做完一段后的疲劳
  const cell = new Map<string, number[]>();
  for (const e of energy) {
    if (e.source !== 'block' || !e.fatigue) continue;
    const d = new Date(`${e.date}T12:00:00`);
    const k = `${d.getDay()}|${e.slot}`;
    cell.set(k, [...(cell.get(k) ?? []), e.fatigue]);
  }
  const tired: string[] = [];
  const fresh: string[] = [];
  for (const [k, v] of cell) {
    if (v.length < 2) continue;
    const [wd, slot] = k.split('|');
    const name = `${WK[Number(wd)]}${ENERGY_SLOTS.find(s => s.key === slot)?.label.split(' ')[0] ?? slot}`;
    const a = avg(v);
    if (a >= 3.5) tired.push(`${name}（平均累 ${r1(a)}/5）`);
    else if (a <= 2) fresh.push(`${name}（平均累 ${r1(a)}/5）`);
  }
  if (tired.length) out.push(`做完一段后通常比较累的时候：${tired.join('、')}——这些时段少排费脑的`);
  if (fresh.length) out.push(`做完一段后通常还挺轻松的时候：${fresh.join('、')}——适合放难的`);

  // 3) 睡眠 → 早上精力
  const mornings = energy.filter(e => e.source === 'morning' && typeof e.sleepHours === 'number');
  const short = mornings.filter(e => (e.sleepHours as number) < 6.5);
  const enough = mornings.filter(e => (e.sleepHours as number) >= 7);
  if (short.length >= 2 && enough.length >= 2) {
    const a = avg(short.map(e => e.score));
    const b = avg(enough.map(e => e.score));
    if (b - a >= 0.8)
      out.push(`睡不到 6.5 小时的早上精力平均 ${r1(a)} 分，睡够 7 小时平均 ${r1(b)} 分——睡得少的日子当天少排、难的往后放`);
  }
  if (mornings.length >= 3) out.push(`最近平均睡 ${r1(avg(mornings.map(e => e.sleepHours as number)))} 小时（${mornings.length} 天早安卡）`);
  return out;
}
