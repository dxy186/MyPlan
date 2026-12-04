/** 删除任务后底部出现「已删除「X」 · 撤销」，10 秒内点撤销就恢复（不管在哪个页面删的） */
import React, { useEffect, useRef, useState } from 'react';
import { StyleSheet, Text, TouchableOpacity, View } from 'react-native';

import { TASK_DELETED_EVENT, undoDelete } from './undo';

export default function DeleteUndoHost() {
  const [title, setTitle] = useState('');
  const [msg, setMsg] = useState('');
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(() => {
    const on = (e: Event) => {
      setMsg('');
      setTitle((e as CustomEvent<{ title: string }>).detail?.title || '任务');
      if (timer.current) clearTimeout(timer.current);
      timer.current = setTimeout(() => setTitle(''), 10000);
    };
    window.addEventListener(TASK_DELETED_EVENT, on);
    return () => window.removeEventListener(TASK_DELETED_EVENT, on);
  }, []);
  if (!title) return null;
  return (
    <View pointerEvents="box-none" style={styles.wrap}>
      <View style={styles.bar}>
        <Text style={styles.text} numberOfLines={1}>
          {msg || `🗑️ 已删除「${title}」`}
        </Text>
        {!msg && (
          <TouchableOpacity
            onPress={async () => {
              const t = await undoDelete().catch(() => null);
              setMsg(t ? `↩ 已恢复「${t}」` : '恢复不了了');
              if (timer.current) clearTimeout(timer.current);
              timer.current = setTimeout(() => setTitle(''), 2500);
            }}
          >
            <Text style={styles.undo}>撤销</Text>
          </TouchableOpacity>
        )}
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  wrap: { position: 'absolute', left: 0, right: 0, bottom: 28, alignItems: 'center', zIndex: 9998 },
  bar: { flexDirection: 'row', alignItems: 'center', gap: 14, maxWidth: 520, backgroundColor: 'rgba(40, 32, 60, 0.92)', borderRadius: 12, paddingVertical: 10, paddingHorizontal: 16 },
  text: { color: '#fff', fontSize: 13, flexShrink: 1 },
  undo: { color: '#FFD54F', fontSize: 13, fontWeight: '700' },
});
