/**
 * 后台：任务 / 习惯一有变化，几秒后
 * - 让 AI 判断还没判断过的任务的认知层级
 * - 把新记住的习惯整理成排程规则，并按新规则把没做完的任务重排（右下角告诉你哪些换了时间）
 */
import React, { useEffect, useState } from 'react';
import { StyleSheet, Text, TouchableOpacity, View } from 'react-native';

import { runClassify } from './classify';
import { HABIT_APPLIED_EVENT, HabitApplied, runHabitCompile } from './habit-compile';

export default function ClassifyHost() {
  const [applied, setApplied] = useState<HabitApplied | null>(null);

  useEffect(() => {
    let timer: ReturnType<typeof setTimeout> | null = null;
    let alive = true;
    const go = async () => {
      await runHabitCompile();
      // 一次最多 12 个，旧任务多的话分几轮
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
    const onApplied = (e: Event) => setApplied((e as CustomEvent<HabitApplied>).detail);
    window.addEventListener('myplan:data-changed', on);
    window.addEventListener(HABIT_APPLIED_EVENT, onApplied);
    return () => {
      alive = false;
      clearInterval(iv);
      if (timer) clearTimeout(timer);
      window.removeEventListener('myplan:data-changed', on);
      window.removeEventListener(HABIT_APPLIED_EVENT, onApplied);
    };
  }, []);

  if (!applied) return null;
  const { habits, moved } = applied;
  return (
    <View style={styles.wrap}>
      <View style={styles.card}>
        <Text style={styles.title}>🧠 已按{habits.length ? `习惯「${habits.slice(0, 2).join('」「')}」` : '新的习惯'}重新排了没做完的任务</Text>
        {moved.length ? (
          <>
            {moved.slice(0, 6).map((m, i) => (
              <Text key={i} style={styles.row}>
                • {m.title}：{m.from} → <Text style={styles.strong}>{m.to}</Text>
              </Text>
            ))}
            {moved.length > 6 ? <Text style={styles.muted}>…还有 {moved.length - 6} 个，在日历上看</Text> : null}
          </>
        ) : (
          <Text style={styles.muted}>现在的安排本来就符合，没有任务需要挪。</Text>
        )}
        <TouchableOpacity onPress={() => setApplied(null)}>
          <Text style={styles.ok}>知道了</Text>
        </TouchableOpacity>
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  wrap: { position: 'absolute', left: 90, bottom: 24, zIndex: 9996 },
  card: {
    width: 380,
    backgroundColor: '#fff',
    borderRadius: 14,
    padding: 14,
    borderWidth: 1,
    borderColor: '#E3E8F0',
    shadowColor: '#101523',
    shadowOpacity: 0.16,
    shadowOffset: { width: 0, height: 6 },
    shadowRadius: 16,
    elevation: 6,
  },
  title: { fontSize: 14, fontWeight: '700', color: '#1a1a2e', marginBottom: 6 },
  row: { fontSize: 13, color: '#283147', lineHeight: 20 },
  strong: { fontWeight: '700', color: '#1976D2' },
  muted: { fontSize: 12, color: '#7b8ba2' },
  ok: { fontSize: 13, color: '#1976D2', fontWeight: '700', marginTop: 8, alignSelf: 'flex-end' },
});
