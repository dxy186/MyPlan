/**
 * 从别的页面（比如日历弹窗）把一句话交给「今天」页的 AI：
 * 先存起来、切到今天页，今天页打开时取走并发送。
 */
export const ASK_AI_EVENT = 'myplan:ask-ai';
let pending: string | null = null;

export function askAi(text: string) {
  pending = text;
  if (typeof window !== 'undefined' && window.dispatchEvent) window.dispatchEvent(new Event(ASK_AI_EVENT));
}

export function takePendingAsk(): string | null {
  const t = pending;
  pending = null;
  return t;
}

/** 打开 AI 页，把一句话填进输入框（不发送）；空字符串 = 只是打开 */
let prefill: string | null = null;
export function openAi(text = '') {
  prefill = text;
  if (typeof window !== 'undefined' && window.dispatchEvent) window.dispatchEvent(new Event(ASK_AI_EVENT));
}
export function takePendingPrefill(): string | null {
  const t = prefill;
  prefill = null;
  return t;
}
