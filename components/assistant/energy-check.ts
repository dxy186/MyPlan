/**
 * 精力数据收集（精力管理第 1 阶段）：
 * - 早安卡：昨晚几点睡、今天几点起、起床后清醒不清醒（三档）；手环数据可选
 * - 每段做完后：累不累（1–5）、专注吗（1–5）
 * 都存成 EnergyLog（和原来的精力打卡同一张表），排程已经会用「此刻精力」调整今天的安排。
 */
import { EnergyLog, KEYS, loadJSON, randomId, saveJSON, todayStr } from '@/app/utils/planning';
import { slotOfMinute } from './gap';
import { Chronotype, SLEEP_TIMES_KEY, SleepTimes, chronotypeFromAnswers, curveLogs, usualNight } from '@/app/utils/circadian';
import { loadScheduleSettings, saveScheduleSettings } from '@/components/data/settings';

/** 卡罗林斯卡嗜睡量表，每档的说明 */
export const KSS = [
  { v: 1, label: '非常清醒' },
  { v: 2, label: '很清醒' },
  { v: 3, label: '清醒' },
  { v: 4, label: '比较清醒' },
  { v: 5, label: '说不上清醒也不困' },
  { v: 6, label: '有点困' },
  { v: 7, label: '困，但不费力能撑住' },
  { v: 8, label: '困，要努力撑着' },
  { v: 9, label: '非常困，快睡着了' },
];
export const FATIGUE = [
  { v: 1, label: '很轻松' },
  { v: 2, label: '还行' },
  { v: 3, label: '有点累' },
  { v: 4, label: '挺累' },
  { v: 5, label: '很累' },
];
export const FOCUS = [
  { v: 1, label: '很散' },
  { v: 2, label: '偏散' },
  { v: 3, label: '一般' },
  { v: 4, label: '挺专注' },
  { v: 5, label: '很专注' },
];

const clamp = (x: number, lo: number, hi: number) => Math.max(lo, Math.min(hi, x));
const r1 = (x: number) => Math.round(x * 10) / 10;

/** 早安卡的三档：起床后有多清醒。分数是你自己的感受，用来校准清醒度模型（不和模型混在一起，否则校准就成了自己校自己） */
export type WakeFeel = 'sleepy' | 'ok' | 'alert';
export const WAKE_FEELS: { v: WakeFeel; label: string; score: number; kss: number }[] = [
  { v: 'sleepy', label: '😫 很困', score: 3, kss: 8 },
  { v: 'ok', label: '🙂 还行', score: 6, kss: 5 },
  { v: 'alert', label: '⚡ 很清醒', score: 8.5, kss: 2 },
];

/** 早安卡 → 精力分（旧版 1–9 档的记录仍然按这个换算） */
export function morningScore(m: { kss: number; sleepHours?: number; sleepScore?: number }): number {
  let s = 10 - ((m.kss - 1) * 9) / 8; // 1 → 10，9 → 1
  if (m.sleepScore !== undefined) s = s * 0.6 + (m.sleepScore / 10) * 0.4;
  if (m.sleepHours !== undefined && m.sleepHours < 7) s -= (7 - m.sleepHours) * 0.6; // 每少睡 1 小时扣 0.6
  return r1(clamp(s, 1, 10));
}

/** 「23:30」「2330」「23.5」「7」→ 一天里的分钟数 */
export function parseClock(s: string): number | undefined {
  const t = s.trim().replace('：', ':');
  if (!t) return undefined;
  let h: number;
  let m = 0;
  const mm = t.match(/^(\d{1,2})[:.](\d{1,2})$/);
  if (mm) {
    h = Number(mm[1]);
    m = Number(mm[2]);
    if (t.includes('.') && mm[2].length === 1) m = Number(mm[2]) * 6; // 23.5 → 23:30
  } else if (/^\d{3,4}$/.test(t)) {
    h = Number(t.slice(0, t.length - 2));
    m = Number(t.slice(-2));
  } else if (/^\d{1,2}$/.test(t)) h = Number(t);
  else return undefined;
  if (h > 24 || m > 59) return undefined;
  return (h % 24) * 60 + m;
}
export const clockText = (min: number) => `${String(Math.floor(min / 60) % 24).padStart(2, '0')}:${String(Math.round(min % 60)).padStart(2, '0')}`;

/** 做完一段后 → 此刻的精力分：累不累为主，专注度小幅修正 */
export function blockScore(fatigue: number, focus?: number): number {
  let s = [9, 7.5, 5.5, 3.5, 2][fatigue - 1] ?? 5.5;
  if (focus !== undefined) s += (focus - 3) * 0.3;
  return r1(clamp(s, 1, 10));
}

function baseLog(score: number, now: Date): EnergyLog {
  return {
    id: randomId(),
    date: todayStr(),
    slot: slotOfMinute(now.getHours() * 60 + now.getMinutes()),
    sleepQuality: score,
    physical: score,
    emotional: score,
    cognitive: score,
    meaning: score,
    score,
    createdAt: now.toISOString(),
  };
}

async function push(log: EnergyLog) {
  const logs = await loadJSON<EnergyLog[]>(KEYS.energyLogs, []);
  await saveJSON(KEYS.energyLogs, [log, ...logs]);
}

export async function saveMorning(m: { feel: WakeFeel; bedMin?: number; wakeMin?: number; sleepScore?: number; restingHr?: number }) {
  const now = new Date();
  const f = WAKE_FEELS.find(x => x.v === m.feel) ?? WAKE_FEELS[1];
  const score = f.score;
  let sleepHours: number | undefined;
  if (m.bedMin !== undefined && m.wakeMin !== undefined) {
    const h = (m.wakeMin - m.bedMin + 1440) % 1440 / 60;
    if (h >= 1 && h <= 16) sleepHours = r1(h);
  }
  const sq = m.sleepScore !== undefined ? r1(m.sleepScore / 10) : sleepHours !== undefined ? r1(clamp(sleepHours / 8, 0, 1) * 10) : score;
  await push({
    ...baseLog(score, now),
    sleepQuality: sq,
    sleepHours,
    bedMin: sleepHours !== undefined ? m.bedMin : undefined,
    wakeMin: sleepHours !== undefined ? m.wakeMin : undefined,
    sleepScore: m.sleepScore,
    restingHr: m.restingHr,
    kss: f.kss,
    source: 'morning',
    note: `早安卡：${f.label}`,
  });
  return score;
}

/** 早安卡默认填的入睡 / 起床时间：最近几次的平均，没有就按设置的一天开始时间 */
export async function usualSleepTimes(dayStartMin: number): Promise<{ bedMin: number; wakeMin: number }> {
  const logs = curveLogs({ energyLogs: await loadJSON<EnergyLog[]>(KEYS.energyLogs, []), sleepTimes: await loadJSON<SleepTimes>(SLEEP_TIMES_KEY, {}) });
  const n = usualNight(logs, dayStartMin);
  const round5 = (x: number) => Math.round(x / 5) * 5;
  return { bedMin: round5(((n.bed * 60) % 1440 + 1440) % 1440), wakeMin: round5(n.wake * 60) };
}

/** 早安卡跳过时只记一下几点起的：睡了多久按平时的长度估（不打分，不参与校准） */
export async function saveWakeOnly(wakeMin: number, dayStartMin: number) {
  const u = await usualSleepTimes(dayStartMin);
  const usualLen = (u.wakeMin - u.bedMin + 1440) % 1440 || 450;
  const bedMin = (wakeMin - usualLen + 1440) % 1440;
  const all = await loadJSON<SleepTimes>(SLEEP_TIMES_KEY, {});
  // 只留最近 60 天
  const from = new Date(Date.now() - 60 * 86400000).toISOString().slice(0, 10);
  const kept = Object.fromEntries(Object.entries(all).filter(([d]) => d >= from));
  await saveJSON(SLEEP_TIMES_KEY, { ...kept, [todayStr()]: { bedMin, wakeMin } });
}

/** 作息类型小测做完：存进设置，重新排程 */
export async function saveChronotype(pts: number[]): Promise<Chronotype> {
  const c = chronotypeFromAnswers(pts);
  const se = await loadScheduleSettings();
  await saveScheduleSettings({ ...se, chronotype: c });
  return c;
}
const QUIZ_LATER = '@myplan__chrono_later';
/** 从别的地方（⚡ 精力走势）打开作息小测 */
export const CHRONO_QUIZ_EVENT = 'myplan:chrono-quiz';
export const openChronoQuiz = () => {
  if (typeof window !== 'undefined' && window.dispatchEvent) window.dispatchEvent(new CustomEvent(CHRONO_QUIZ_EVENT));
};
/** 要不要在早安卡前先做作息小测：没做过、也没点过「以后再说」 */
export async function needChronoQuiz(): Promise<boolean> {
  const se = await loadScheduleSettings();
  if (se.chronotype) return false;
  return !(await loadJSON<string>(QUIZ_LATER, ''));
}
export const chronoQuizLater = () => saveJSON(QUIZ_LATER, todayStr());

/** 做完一段后的感受：和别处的「累 / 还行 / 有劲」同一套三档（fatigue 存成 1–5 方便和以前的记录一起统计） */
export type BlockFeel = 'low' | 'ok' | 'high';
export const BLOCK_FEELS: { v: BlockFeel; label: string; score: number; fatigue: number }[] = [
  { v: 'low', label: '😫 累', score: 3, fatigue: 4 },
  { v: 'ok', label: '🙂 还行', score: 6, fatigue: 2 },
  { v: 'high', label: '⚡ 有劲', score: 8.5, fatigue: 1 },
];

export async function saveBlockCheck(b: {
  taskId: string;
  title: string;
  minutes: number;
  feel: BlockFeel;
  tiredKind?: EnergyLog['tiredKind'];
  cost?: 'high' | 'medium' | 'low';
}) {
  const now = new Date();
  const f = BLOCK_FEELS.find(x => x.v === b.feel) ?? BLOCK_FEELS[1];
  const score = f.score;
  await push({
    ...baseLog(score, now),
    fatigue: f.fatigue,
    ...(b.tiredKind ? { tiredKind: b.tiredKind } : {}),
    taskId: b.taskId,
    blockMin: b.minutes,
    cost: b.cost,
    source: 'block',
    note: `做完「${b.title}」${b.minutes} 分钟后：${f.label}${b.tiredKind ? `（${{ sleepy: '困', mental: '脑子累', unmotivated: '不想动' }[b.tiredKind]}）` : ''}`,
  });
  return score;
}

/** 今天打过早安卡没有（或者今天跳过了） */
const SKIP_KEY = '@myplan__morning_skip';
export async function needMorning(now = new Date()): Promise<boolean> {
  const h = now.getHours();
  if (h < 4 || h >= 14) return false;
  const today = todayStr();
  if ((await loadJSON<string>(SKIP_KEY, '')) === today) return false;
  const logs = await loadJSON<EnergyLog[]>(KEYS.energyLogs, []);
  return !logs.some(l => l.date === today && l.source === 'morning');
}
export const skipMorning = () => saveJSON(SKIP_KEY, todayStr());

/** 一键「累 / 还行 / 有劲」记一条 */
export async function recordQuickEnergy(score: number, note: string, tiredKind?: EnergyLog['tiredKind']) {
  const log = { ...baseLog(score, new Date()), note, source: 'quick' as const, ...(tiredKind ? { tiredKind } : {}) };
  await push(log as EnergyLog);
}
