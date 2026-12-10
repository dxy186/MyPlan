/**
 * 习惯规则：把「晚上不做费脑的」「周末上午不学习」「数学只在上午做」这类习惯，
 * 变成排程程序能执行的规则（AI 从你的习惯文字里整理出来，排程时对所有没做完的任务生效）。
 */
import { kindOf } from './estimate-model';
import { EnergyCost, PlanTask, parseDate } from './planning';
import type { Interval } from './scheduler';

export type HabitRule = {
  /** 管哪些任务：都不填 = 所有任务 */
  kinds?: string[];
  keywords?: string[];
  energy?: EnergyCost[];
  /** 哪几天生效（0 = 周日 … 6 = 周六）；不填 = 每天 */
  days?: number[];
  /** 这些时间段不排（分钟） */
  avoid?: Interval[];
  /** 只排在这个时间段里（分钟） */
  only?: Interval;
  /** 给人看的一句话 */
  text?: string;
};

const DAY = { start: 0, end: 24 * 60 };

function subtract(list: Interval[], cut: Interval): Interval[] {
  const out: Interval[] = [];
  for (const iv of list) {
    if (cut.end <= iv.start || cut.start >= iv.end) {
      out.push(iv);
      continue;
    }
    if (cut.start > iv.start) out.push({ start: iv.start, end: cut.start });
    if (cut.end < iv.end) out.push({ start: cut.end, end: iv.end });
  }
  return out;
}
function intersect(list: Interval[], keep: Interval): Interval[] {
  return list.map(iv => ({ start: Math.max(iv.start, keep.start), end: Math.min(iv.end, keep.end) })).filter(iv => iv.end > iv.start);
}

export function ruleMatches(r: HabitRule, task: PlanTask & { kind?: string }, date: string): boolean {
  if (r.days?.length) {
    const d = parseDate(date);
    if (!d || !r.days.includes(d.getDay())) return false;
  }
  const hasFilter = !!(r.kinds?.length || r.keywords?.length || r.energy?.length);
  if (!hasFilter) return true;
  if (r.kinds?.length && r.kinds.includes(kindOf(task))) return true;
  if (r.keywords?.length && r.keywords.some(k => k && task.title.toLowerCase().includes(k.toLowerCase()))) return true;
  if (r.energy?.length && r.energy.includes(task.energyCost)) return true;
  return false;
}

/** 这个任务这天允许排的时间段；没有规则管它 → null（不限） */
export function allowedByRules(rules: HabitRule[], task: PlanTask, date: string): Interval[] | null {
  let allowed: Interval[] | null = null;
  for (const r of rules) {
    if (!ruleMatches(r, task, date)) continue;
    let cur: Interval[] = allowed ?? [DAY];
    if (r.only) cur = intersect(cur, r.only);
    for (const a of r.avoid ?? []) cur = subtract(cur, a);
    allowed = cur;
  }
  return allowed;
}

const isIv = (x: any): x is Interval => x && Number.isFinite(x.start) && Number.isFinite(x.end) && x.end > x.start;
const hm = (v: unknown): number | null => {
  if (typeof v === 'number' && Number.isFinite(v)) return v;
  const m = String(v ?? '').match(/^(\d{1,2})[:：](\d{2})$/);
  return m ? Number(m[1]) * 60 + Number(m[2]) : null;
};
/** AI 给的规则可能写成 "18:00"：统一成分钟，跨午夜的拆成两段，不合法的丢掉 */
export function cleanRules(raw: unknown): HabitRule[] {
  if (!Array.isArray(raw)) return [];
  const ivs = (v: any): Interval[] => {
    const s = hm(v?.start);
    const e = hm(v?.end);
    if (s === null || e === null) return [];
    if (e === 0 || e === 24 * 60) return isIv({ start: s, end: 24 * 60 }) ? [{ start: s, end: 24 * 60 }] : [];
    if (e > s) return [{ start: s, end: e }];
    // 跨午夜：22:00–07:00
    return [{ start: s, end: 24 * 60 }, { start: 0, end: e }].filter(isIv);
  };
  const out: HabitRule[] = [];
  for (const r of raw as any[]) {
    if (!r || typeof r !== 'object') continue;
    const rule: HabitRule = {};
    if (Array.isArray(r.kinds)) rule.kinds = r.kinds.filter((x: unknown) => typeof x === 'string');
    if (Array.isArray(r.keywords)) rule.keywords = r.keywords.filter((x: unknown) => typeof x === 'string' && x.trim());
    if (Array.isArray(r.energy)) rule.energy = r.energy.filter((x: unknown) => x === 'high' || x === 'medium' || x === 'low');
    if (Array.isArray(r.days)) rule.days = r.days.map(Number).filter((x: number) => x >= 0 && x <= 6);
    if (Array.isArray(r.avoid)) rule.avoid = r.avoid.flatMap(ivs);
    if (r.only) {
      const o = ivs(r.only);
      if (o.length === 1) rule.only = o[0];
      else if (o.length === 2) rule.avoid = [...(rule.avoid ?? []), { start: o[1].end, end: o[0].start }];
    }
    if (typeof r.text === 'string') rule.text = r.text.slice(0, 80);
    if (!rule.avoid?.length && !rule.only) continue;
    for (const k of ['kinds', 'keywords', 'energy', 'days', 'avoid'] as const) if (Array.isArray(rule[k]) && !(rule[k] as unknown[]).length) delete rule[k];
    out.push(rule);
  }
  return out;
}
