/**
 * 日期输入框：可以直接打字（12-03、12/3、2026-12-03），也可以点旁边的 📅 弹出小日历点选。
 * - onChange：输入框内容变了（原样，给外面自己解析）
 * - onPick：从小日历选了一天（YYYY-MM-DD）
 * - onSubmit：按回车
 */
import React, { useState } from 'react';
import { Modal, StyleProp, StyleSheet, Text, TextInput, TextStyle, TouchableOpacity, View } from 'react-native';
import { Calendar } from 'react-native-calendars';

function toIso(v: string): string | undefined {
  const t = v.trim();
  let m = t.match(/^(\d{4})[-/.年](\d{1,2})[-/.月](\d{1,2})日?$/);
  if (m) return `${m[1]}-${m[2].padStart(2, '0')}-${m[3].padStart(2, '0')}`;
  m = t.match(/^(\d{1,2})[-/.月](\d{1,2})[日号]?$/);
  if (m) return `${new Date().getFullYear()}-${m[1].padStart(2, '0')}-${m[2].padStart(2, '0')}`;
  return undefined;
}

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
  const iso = toIso(value);
  return (
    <View style={styles.wrap}>
      <TextInput
        style={[style, bad && styles.bad]}
        value={value}
        onChangeText={onChange}
        onSubmitEditing={onSubmit}
        onBlur={onBlur}
        placeholder={placeholder}
        placeholderTextColor="#aaa"
        autoFocus={autoFocus}
      />
      <TouchableOpacity onPress={() => setOpen(true)} style={styles.btn} accessibilityLabel="用日历选日期">
        <Text style={styles.btnText}>📅</Text>
      </TouchableOpacity>
      {open && (
        <Modal transparent visible animationType="fade" onRequestClose={() => setOpen(false)}>
          <TouchableOpacity style={styles.mask} activeOpacity={1} onPress={() => setOpen(false)}>
            <TouchableOpacity activeOpacity={1} style={styles.card} onPress={() => {}}>
              <Calendar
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
              <View style={styles.row}>
                {value ? (
                  <TouchableOpacity
                    onPress={() => {
                      setOpen(false);
                      onChange('');
                      onPick?.('');
                    }}
                  >
                    <Text style={styles.clear}>清空日期</Text>
                  </TouchableOpacity>
                ) : (
                  <View />
                )}
                <TouchableOpacity onPress={() => setOpen(false)}>
                  <Text style={styles.close}>关闭</Text>
                </TouchableOpacity>
              </View>
            </TouchableOpacity>
          </TouchableOpacity>
        </Modal>
      )}
    </View>
  );
}

const styles = StyleSheet.create({
  wrap: { flexDirection: 'row', alignItems: 'center' },
  bad: { borderColor: '#E53935' },
  btn: { paddingHorizontal: 4, paddingVertical: 2, marginLeft: 2 },
  btnText: { fontSize: 16 },
  mask: { flex: 1, backgroundColor: 'rgba(20,16,40,0.3)', justifyContent: 'center', alignItems: 'center', padding: 20 },
  card: { width: 340, maxWidth: '100%' as unknown as number, backgroundColor: '#fff', borderRadius: 14, padding: 10 },
  row: { flexDirection: 'row', justifyContent: 'space-between', paddingHorizontal: 10, paddingTop: 6 },
  clear: { color: '#E53935', fontSize: 13 },
  close: { color: '#78909C', fontSize: 13 },
});
