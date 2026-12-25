/**
 * 从「做了什么」那句话里读出完成了多少（0–1）。读不出来返回 undefined（那就用你点的按钮）。
 * 能读的写法：
 *   7 页学了 2 页 / 共 10 题做了 3 题 / 10 道做完 4 道
 *   做了 3 题，一共 10 题 / 学了 2 页（共 7 页）
 *   3/10、3 / 10 题
 *   30%、百分之三十
 *   一半、三分之一、四分之三、大半、一点点
 */
const CN_DIGIT: Record<string, number> = { 零: 0, 〇: 0, 一: 1, 二: 2, 两: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9 };

/** 一百以内的中文数字 → 阿拉伯数字（「十二」「二十五」「三十」） */
function cnNum(s: string): number | undefined {
  if (/^\d+(\.\d+)?$/.test(s)) return Number(s);
  if (!/^[零〇一二两三四五六七八九十百]+$/.test(s)) return undefined;
  if (s === '百' || s === '一百') return 100;
  const i = s.indexOf('十');
  if (i < 0) return s.length === 1 ? CN_DIGIT[s] : undefined;
  const tens = i === 0 ? 1 : CN_DIGIT[s[i - 1]];
  const ones = i === s.length - 1 ? 0 : CN_DIGIT[s[i + 1]];
  return tens === undefined || ones === undefined ? undefined : tens * 10 + ones;
}

const N = '(\\d+(?:\\.\\d+)?|[零〇一二两三四五六七八九十百]+)';
const UNIT = '(?:页|题|道|章|节|课|个|篇|段|集|讲|单元|部分|张|份|项|条|遍|关|小节|PPT|ppt|p|P)';
const DID = '(?:学|看|读|做|写|背|刷|改|练|听|整理|复习|完成|搞定|弄|过)(?:完|好)?了?';

const ok = (r: number | undefined) => (r !== undefined && isFinite(r) && r > 0 && r < 1 ? Math.round(r * 100) / 100 : undefined);
const frac = (a?: number, b?: number) => (a !== undefined && b ? ok(a / b) : undefined);

export function parseProgressRatio(raw: string): number | undefined {
  const t = raw.replace(/\s+/g, '').replace(/／/g, '/').replace(/％/g, '%');
  if (!t) return undefined;
  let m: RegExpMatchArray | null;
  // 30% / 百分之三十
  if ((m = t.match(/(\d+(?:\.\d+)?)%/))) return ok(Number(m[1]) / 100);
  if ((m = t.match(/百分之([零〇一二两三四五六七八九十百\d]+)/))) return ok((cnNum(m[1]) ?? NaN) / 100);
  // 三分之一 / 4分之3
  if ((m = t.match(new RegExp(`${N}分之${N}`)))) return frac(cnNum(m[2]), cnNum(m[1]));
  // 3/10
  if ((m = t.match(/(\d+)\/(\d+)/))) return frac(Number(m[1]), Number(m[2]));
  // 7 页学了 2 页 / 共10题做了3题
  if ((m = t.match(new RegExp(`(?:共|一共|总共)?${N}${UNIT}.*?${DID}(?:其中)?${N}`)))) return frac(cnNum(m[2]), cnNum(m[1]));
  // 做了 3 题，一共 10 题 / 学了 2 页（共 7 页）
  if ((m = t.match(new RegExp(`${DID}${N}${UNIT}?.*?(?:共|一共|总共|总|满)${N}`)))) return frac(cnNum(m[1]), cnNum(m[2]));
  if (/一半|50%/.test(t)) return 0.5;
  if (/大半|大部分|快做完|差不多了/.test(t)) return 0.75;
  if (/一小半|一小部分/.test(t)) return 0.33;
  if (/一点点|刚开(了个)?头|开了个头/.test(t)) return 0.1;
  return undefined;
}
