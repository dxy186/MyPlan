/**
 * 日期输入框：点进去就能打字，同时下面弹出小日历点选；同时也能直接打字（12-03、12/3、2026-12-03），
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

const POP_W = 236;
const POP_H = 270;
// 小一号的日历
const SMALL_THEME = {
  textDayFontSize: 12,
  textMonthFontSize: 13,
  textDayHeaderFontSize: 10,
  arrowColor: '#7E57C2',
  todayTextColor: '#7E57C2',
  'stylesheet.calendar.header': {
    header: { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center', marginTop: 0, paddingHorizontal: 2 },
    week: { marginTop: 2, flexDirection: 'row', justifyContent: 'space-around' },
  },
  'stylesheet.calendar.main': {
    container: { paddingLeft: 2, paddingRight: 2 },
    week: { marginVertical: 1, flexDirection: 'row', justifyContent: 'space-around' },
  },
  'stylesheet.day.basic': {
    base: { width: 26, height: 26, alignItems: 'center', justifyContent: 'center' },
    text: { marginTop: 0, fontSize: 12 },
  },
} as unknown as Record<string, unknown>;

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
                theme={SMALL_THEME as never}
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
        onFocus={() => setOpen(true)}
        onBlur={() => {
          setOpen(false);
          onBlur?.();
        }}
        onKeyPress={(e: { nativeEvent: { key: string } }) => {
          if (e.nativeEvent.key === 'Escape') setOpen(false);
        }}
        placeholder={placeholder ?? '选日期'}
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
    padding: 4,
    borderWidth: 1,
    borderColor: '#E0E6F0',
    shadowColor: '#000',
    shadowOpacity: 0.15,
    shadowRadius: 12,
    shadowOffset: { width: 0, height: 4 },
  },
  clearBtn: { alignSelf: 'flex-start', paddingHorizontal: 8, paddingVertical: 2 },
  clear: { color: '#E53935', fontSize: 12 },
});
