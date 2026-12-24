/**
 * 精力数据收集（精力管理第 1 阶段）：
 * - 早安卡：睡了多久、手环睡眠得分、静息心率、起床后清醒程度（KSS 1–9）
 * - 每段做完后：累不累（1–5）、专注吗（1–5）
 * 都存成 EnergyLog（和原来的精力打卡同一张表），排程已经会用「此刻精力」调整今天的安排。
 */
import { EnergyLog, KEYS, loadJSON, randomId, saveJSON, todayStr } from '@/app/utils/planning';
import { slotOfMinute } from './gap';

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

/** 早安卡 → 精力分（0–10）：清醒程度为主，睡眠得分 / 睡眠时长修正 */
export function morningScore(m: { kss: number; sleepHours?: number; sleepScore?: number }): number {
  let s = 10 - ((m.kss - 1) * 9) / 8; // 1 → 10，9 → 1
  if (m.sleepScore !== undefined) s = s * 0.6 + (m.sleepScore / 10) * 0.4;
  if (m.sleepHours !== undefined && m.sleepHours < 7) s -= (7 - m.sleepHours) * 0.6; // 每少睡 1 小时扣 0.6
  return r1(clamp(s, 1, 10));
}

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

export async function saveMorning(m: { kss: number; sleepHours?: number; sleepScore?: number; restingHr?: number }) {
  const now = new Date();
  const score = morningScore(m);
  const sq = m.sleepScore !== undefined ? r1(m.sleepScore / 10) : m.sleepHours !== undefined ? r1(clamp(m.sleepHours / 8, 0, 1) * 10) : score;
  await push({
    ...baseLog(score, now),
    sleepQuality: sq,
    sleepHours: m.sleepHours,
    sleepScore: m.sleepScore,
    restingHr: m.restingHr,
    kss: m.kss,
    source: 'morning',
    note: '早安卡',
  });
  return score;
}

export async function saveBlockCheck(b: { taskId: string; title: string; minutes: number; fatigue: number; focus?: number; cost?: 'high' | 'medium' | 'low' }) {
  const now = new Date();
  const score = blockScore(b.fatigue, b.focus);
  await push({
    ...baseLog(score, now),
    fatigue: b.fatigue,
    focus: b.focus,
    taskId: b.taskId,
    blockMin: b.minutes,
    cost: b.cost,
    source: 'block',
    note: `做完「${b.title}」${b.minutes} 分钟后`,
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
export async function recordQuickEnergy(score: number, note: string) {
  const log = { ...baseLog(score, new Date()), note, source: 'quick' as const };
  await push(log as EnergyLog);
}
