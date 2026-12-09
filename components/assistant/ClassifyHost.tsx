/** 后台：任务一有变化，几秒后让 AI 判断还没判断过的任务的认知层级（不显示任何界面） */
import { useEffect } from 'react';

import { runClassify } from './classify';

export default function ClassifyHost() {
  useEffect(() => {
    let timer: ReturnType<typeof setTimeout> | null = null;
    let alive = true;
    const go = async () => {
      // 一次最多 25 个，旧任务多的话分几轮
      for (let i = 0; i < 4 && alive; i++) if ((await runClassify()) === 0) break;
    };
    const schedule = (ms: number) => {
      if (timer) clearTimeout(timer);
      timer = setTimeout(go, ms);
    };
    const on = () => schedule(3000);
    schedule(6000);
    // 失败的过几分钟自动再试
    const iv = setInterval(() => schedule(0), 3 * 60000);
    window.addEventListener('myplan:data-changed', on);
    return () => {
      alive = false;
      clearInterval(iv);
      if (timer) clearTimeout(timer);
      window.removeEventListener('myplan:data-changed', on);
    };
  }, []);
  return null;
}
