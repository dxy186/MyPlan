/** 每 5 分钟看一眼：到点就让秘书写早间 / 晚间简报（放进 AI 对话 + 系统通知） */
import { useEffect } from 'react';

import { runBriefIfDue } from './briefing';

export default function BriefingHost() {
  useEffect(() => {
    let busy = false;
    const tick = async () => {
      if (busy) return;
      busy = true;
      try {
        await runBriefIfDue();
      } catch {
      } finally {
        busy = false;
      }
    };
    // 打开后稍等一下（让早安卡先弹），再看要不要写
    const first = setTimeout(tick, 20000);
    const id = setInterval(tick, 5 * 60000);
    return () => {
      clearTimeout(first);
      clearInterval(id);
    };
  }, []);
  return null;
}
