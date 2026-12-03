/**
 * 日期输入框：单击不做什么；双击才进入编辑——可以打字，同时下面弹出小日历点选；同时也能直接打字（12-03、12/3、2026-12-03），
 * 打出来的日期小日历会跟着跳过去。点日历里的一天、按回车、点别处都会收起。
 * - onChange：输入框内容变了（原样，给外面自己解析）
 * - onPick：从小日历选了一天（YYYY-MM-DD）
 * - onSubmit：按回车
 */
import React, { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { StyleProp, StyleSheet, Text, TextInput, TextStyle, TouchableOpacity, View } from 'react-native';
import { Calendar } from 'react-native-calendars';

function toIso(v: string): string | undefined {
  const t = v.trim();
  let m = t.match(/^(\d{4})[-/.年](\d{1,2})[-/.月](\d{1,2})日?$/);
  if (m) return `${m[1]}-${m[2].padStart(2, '0')}-${m[3].padStart(2, '0')}`;
  m = t.match(/^(\d{1,2})[-/.月](\d{1,2})[日号]?$/);
  if (m) return `${new Date().getFullYear()}-${m[1].padStart(2, '0')}-${m[2].padStart(2, '0')}`;
  return undefined;
}

const POP_W = 300;
const POP_H = 360;

export default function DateField({
  value,
  onChange,
  onPick,
  onSubmit,
  placeholder,
  style,
  bad,
  autoFocus,
  onBlur,
}: {
  value: string;
  onChange: (v: string) => void;
  onPick?: (iso: string) => void;
  onSubmit?: () => void;
  placeholder?: string;
  style?: StyleProp<TextStyle>;
  bad?: boolean;
  autoFocus?: boolean;
  onBlur?: () => void;
}) {
  const [open, setOpen] = useState(false);
  // 双击后才能打字（单击不进入编辑）
  const [editing, setEditing] = useState(!!autoFocus);
  const [pos, setPos] = useState<{ top: number; left: number } | null>(null);
  const inputRef = useRef<TextInput>(null);
  const iso = toIso(value);

  // 算小日历的位置：贴在输入框下面，放不下就放上面
  const place = () => {
    const el = inputRef.current as unknown as HTMLElement | null;
    if (!el?.getBoundingClientRect) return;
    const r = el.getBoundingClientRect();
    const below = r.bottom + 4 + POP_H <= window.innerHeight;
    const top = below ? r.bottom + 4 : Math.max(8, r.top - 4 - POP_H);
    const left = Math.min(Math.max(8, r.left), window.innerWidth - POP_W - 8);
    setPos({ top, left });
  };
  // 双击输入框弹出小日历（单击照常打字）
  useEffect(() => {
    const el = inputRef.current as unknown as HTMLElement | null;
    if (!el?.addEventListener) return;
    const on = () => {
      setEditing(true);
      setOpen(true);
      // 变成可编辑后把光标放进去
      setTimeout(() => {
        const node = inputRef.current as unknown as HTMLInputElement | null;
        node?.focus?.();
        const n = node?.value?.length ?? 0;
        node?.setSelectionRange?.(n, n);
      }, 0);
    };
    el.addEventListener('dblclick', on);
    return () => el.removeEventListener('dblclick', on);
  }, []);
  useEffect(() => {
    if (!open) return;
    place();
    const on = () => place();
    window.addEventListener('resize', on);
    window.addEventListener('scroll', on, true);
    return () => {
      window.removeEventListener('resize', on);
      window.removeEventListener('scroll', on, true);
    };
  }, [open]);

  const pop =
    open && pos && typeof document !== 'undefined'
      ? createPortal(
          <div
            style={{ position: 'fixed', top: pos.top, left: pos.left, width: POP_W, zIndex: 100000 }}
            // 点日历时不要让输入框失去焦点（否则日历会先关掉）
            onMouseDown={e => e.preventDefault()}
          >
            <View style={styles.card}>
              <Calendar
                key={iso?.slice(0, 7) ?? 'now'}
                current={iso}
                markedDates={iso ? { [iso]: { selected: true, selectedColor: '#7E57C2' } } : undefined}
                onDayPress={(d: { dateString: string }) => {
                  setOpen(false);
                  onChange(d.dateString);
                  onPick?.(d.dateString);
                }}
                firstDay={0}
                enableSwipeMonths
              />
              {value ? (
                <TouchableOpacity
                  style={styles.clearBtn}
                  onPress={() => {
                    setOpen(false);
                    onChange('');
                    onPick?.('');
                  }}
                >
                  <Text style={styles.clear}>清空日期</Text>
                </TouchableOpacity>
              ) : null}
            </View>
          </div>,
          document.body
        )
      : null;

  return (
    <>
      <TextInput
        ref={inputRef}
        style={[style, bad && styles.bad]}
        value={value}
        onChangeText={onChange}
        onSubmitEditing={() => {
          setOpen(false);
          onSubmit?.();
        }}
        selectTextOnFocus={false}
        onBlur={() => {
          setOpen(false);
          setEditing(false);
          onBlur?.();
        }}
        editable={editing}
        onKeyPress={(e: { nativeEvent: { key: string } }) => {
          if (e.nativeEvent.key === 'Escape') setOpen(false);
        }}
        placeholder={placeholder ? `${placeholder}（双击）` : '双击选日期'}
        placeholderTextColor="#aaa"
        autoFocus={autoFocus}
      />
      {pop}
    </>
  );
}

const styles = StyleSheet.create({
  bad: { borderColor: '#E53935' },
  card: {
    backgroundColor: '#fff',
    borderRadius: 12,
    padding: 6,
    borderWidth: 1,
    borderColor: '#E0E6F0',
    shadowColor: '#000',
    shadowOpacity: 0.15,
    shadowRadius: 12,
    shadowOffset: { width: 0, height: 4 },
  },
  clearBtn: { alignSelf: 'flex-start', paddingHorizontal: 10, paddingVertical: 4 },
  clear: { color: '#E53935', fontSize: 13 },
});
