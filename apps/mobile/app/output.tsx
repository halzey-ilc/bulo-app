import React, { useMemo, useState } from 'react';
import { StyleSheet, TextInput, View } from 'react-native';
import { useLocalSearchParams } from 'expo-router';
import * as Haptics from 'expo-haptics';
import { errorMessage, OutputItem, Production } from '../src/api';
import { Header, Screen } from '../src/components/layout';
import { ProductImage } from '../src/components/product';
import { Button, Chip, EmptyState, ErrorState, Skeleton, T, Touchable } from '../src/components/ui';
import { addDaysIso, dayLabel, todayIso } from '../src/lib/format';
import { useLoad } from '../src/lib/useLoad';
import { usePersona } from '../src/store/auth';
import { confirmDialog, toast } from '../src/store/ui';
import { colors, fonts, radius, shadows, space } from '../src/theme';

/**
 * Выпуск продукции и склад цеха на дату.
 * Цех вносит, сколько выпустит каждого товара — это остаток для партнёров. Видно, сколько уже
 * зарезервировали заказы и сколько свободно. «Провести в 1С» — документ «Выпуск продукции».
 * Бухгалтер и админ ведут склад здесь же, менеджер только смотрит.
 */
export default function OutputScreen() {
  const persona = usePersona();
  const canEdit = persona === 'workshop' || persona === 'admin' || persona === 'accountant';
  const allowed = canEdit || persona === 'manager';
  const params = useLocalSearchParams<{ date?: string }>();
  const days = useMemo(() => [0, 1, 2, 3].map((i) => addDaysIso(todayIso(), i)), []);
  const [date, setDate] = useState(params.date && /^\d{4}-\d{2}-\d{2}$/.test(params.date) ? params.date : days[1]);
  const q = useLoad(() => Production.output(date), [date], { enabled: allowed, key: `output:${date}`, staleTime: 5_000 });
  const [search, setSearch] = useState('');
  const [posting, setPosting] = useState(false);

  const items = (q.data?.items ?? []).filter((i) => !search.trim() || i.name.toLowerCase().includes(search.trim().toLowerCase()));
  const groups = useMemo(() => {
    const m = new Map<string, OutputItem[]>();
    for (const i of items) m.set(i.category, [...(m.get(i.category) ?? []), i]);
    return [...m];
  }, [items]);

  const patchItem = (productId: string, s: { output: number; reserved: number; left: number }) =>
    q.setData((d) =>
      d
        ? {
            ...d,
            items: d.items.map((i) => (i.productId === productId ? { ...i, ...s, unposted: i.unposted + (s.output - i.output) } : i)),
          }
        : d,
    );

  const post = () =>
    confirmDialog({
      title: 'Провести выпуск в 1С?',
      message: `Уйдёт документ «Выпуск продукции» на ${dayLabel(date).toLowerCase()} — только то, что изменилось с прошлого раза.`,
      confirmText: 'Провести',
      onConfirm: async () => {
        setPosting(true);
        try {
          const r = await Production.postOutput(date);
          Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success).catch(() => {});
          toast.success(`Выпуск проведён: ${r.posted} поз. — документ в очереди 1С`);
          q.reload();
        } catch (e) {
          toast.error(errorMessage(e));
        } finally {
          setPosting(false);
        }
      },
    });

  if (!allowed) {
    return (
      <View style={{ flex: 1, backgroundColor: colors.bg }}>
        <Header title="Выпуск" />
        <EmptyState icon="lock" title="Нет доступа" text="Выпуск и склад ведут цех, бухгалтер и админ." />
      </View>
    );
  }

  const t = q.data?.totals;
  return (
    <View style={{ flex: 1, backgroundColor: colors.bg }}>
      <Header title={persona === 'workshop' ? 'Выпуск продукции' : 'Склад цеха'} subtitle="Остаток для партнёров = выпуск − резерв" />
      <Screen refreshing={q.refreshing} onRefresh={q.refresh} contentStyle={{ paddingBottom: canEdit ? 140 : space.xxxl }}>
        <View style={{ flexDirection: 'row', gap: space.sm, flexWrap: 'wrap' }}>
          {days.map((d) => (
            <Chip key={d} label={dayLabel(d)} active={d === date} onPress={() => setDate(d)} />
          ))}
        </View>

        {t && (
          <View style={{ flexDirection: 'row', gap: space.sm }}>
            <Stat value={t.output} label="выпуск" bg={colors.cambodia} fg={colors.oatMilk} />
            <Stat value={t.reserved} label="заказали" bg={colors.mango} fg={colors.white} />
            <Stat value={t.left} label="свободно" bg={colors.greenSoft} fg={colors.success} />
          </View>
        )}

        <TextInput value={search} onChangeText={setSearch} placeholder="Найти товар" placeholderTextColor={colors.textSoft} style={styles.search} />

        {q.loading && !q.data ? (
          <Skeleton style={{ height: 300, borderRadius: radius.xl }} />
        ) : q.error && !q.data ? (
          <ErrorState message={q.error} onRetry={q.refresh} />
        ) : !items.length ? (
          <EmptyState icon="box" title="Товаров нет" text="Каталог партнёров пуст или ничего не нашлось." />
        ) : (
          groups.map(([cat, list]) => (
            <View key={cat} style={{ gap: space.sm }}>
              <T v="caption" color={colors.textSoft} style={{ fontFamily: fonts.extrabold }}>
                {cat.toUpperCase()}
              </T>
              {list.map((i) => (
                <OutputRow key={i.productId} item={i} date={date} canEdit={canEdit} onSaved={(s) => patchItem(i.productId, s)} />
              ))}
            </View>
          ))
        )}
      </Screen>
      {canEdit && q.data && (
        <View style={styles.bottom}>
          <Button
            title={t?.unposted ? `Провести выпуск в 1С (${t.unposted} поз.)` : 'Всё проведено в 1С'}
            icon="check"
            disabled={!t?.unposted}
            loading={posting}
            onPress={post}
          />
        </View>
      )}
    </View>
  );
}

function OutputRow({ item, date, canEdit, onSaved }: { item: OutputItem; date: string; canEdit: boolean; onSaved: (s: { output: number; reserved: number; left: number }) => void }) {
  const [value, setValue] = useState(String(item.output || ''));
  const [saving, setSaving] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const dirty = Number(value || 0) !== item.output;

  const save = async (next = Number(value || 0)) => {
    if (!Number.isFinite(next) || next < 0) {
      setErr('Введите число');
      return;
    }
    setSaving(true);
    setErr(null);
    try {
      const s = await Production.setOutput(date, item.productId, next);
      setValue(String(s.output || ''));
      onSaved(s);
      Haptics.selectionAsync().catch(() => {});
    } catch (e) {
      setErr(errorMessage(e));
      setValue(String(item.output || ''));
    } finally {
      setSaving(false);
    }
  };

  const step = item.multiplicity > 0 ? item.multiplicity : 1;
  const bump = (d: number) => {
    const next = Math.max(item.reserved, Math.max(0, Number(value || 0) + d));
    setValue(String(next));
    void save(next);
  };

  return (
    <View style={styles.row}>
      <ProductImage photoUrl={item.photoUrl} category={item.category} seed={item.productId} style={{ width: 44, height: 44 }} iconSize={22} rounded={12} />
      <View style={{ flex: 1, gap: 2 }}>
        <T v="bodyStrong" numberOfLines={2}>
          {item.name}
        </T>
        <T v="small" color={item.left > 0 ? colors.textMuted : item.output > 0 ? colors.danger : colors.textSoft}>
          {item.output > 0 ? `заказали ${item.reserved} · свободно ${item.left} ${item.unit}` : 'нет выпуска — партнёры не видят товар'}
          {item.unposted !== 0 ? ' · не проведено' : ''}
        </T>
        {!!err && (
          <T v="small" color={colors.danger}>
            {err}
          </T>
        )}
      </View>
      {canEdit ? (
        <View style={styles.qty}>
          <Touchable onPress={() => bump(-step)} style={styles.qtyBtn} disabled={saving} accessibilityLabel="Меньше">
            <T v="h3">−</T>
          </Touchable>
          <TextInput
            value={value}
            onChangeText={(v) => setValue(v.replace(/[^\d.]/g, ''))}
            onEndEditing={() => dirty && void save()}
            onSubmitEditing={() => dirty && void save()}
            keyboardType="decimal-pad"
            placeholder="0"
            placeholderTextColor={colors.textSoft}
            style={[styles.qtyInput, dirty && { borderColor: colors.mango }]}
            selectTextOnFocus
          />
          <Touchable onPress={() => bump(step)} style={styles.qtyBtn} disabled={saving} accessibilityLabel="Больше">
            <T v="h3">+</T>
          </Touchable>
        </View>
      ) : (
        <T v="h3">{item.output}</T>
      )}
    </View>
  );
}

function Stat({ value, label, bg, fg }: { value: number; label: string; bg: string; fg: string }) {
  return (
    <View style={[styles.stat, { backgroundColor: bg }]}>
      <T v="h2" color={fg}>
        {Math.round(value * 1000) / 1000}
      </T>
      <T v="caption" color={fg} style={{ opacity: 0.85 }}>
        {label}
      </T>
    </View>
  );
}

const styles = StyleSheet.create({
  stat: { flex: 1, borderRadius: radius.lg, padding: space.md, gap: 2 },
  search: { backgroundColor: colors.white, borderRadius: radius.lg, paddingHorizontal: space.md, height: 46, fontFamily: fonts.semibold, color: colors.text, ...shadows.soft },
  row: { flexDirection: 'row', alignItems: 'center', gap: space.md, backgroundColor: colors.white, borderRadius: radius.lg, padding: space.md, ...shadows.soft },
  qty: { flexDirection: 'row', alignItems: 'center', gap: 4 },
  qtyBtn: { width: 34, height: 40, borderRadius: 10, backgroundColor: colors.bg, alignItems: 'center', justifyContent: 'center' },
  qtyInput: { width: 64, height: 40, borderRadius: 10, borderWidth: 1.5, borderColor: colors.border, textAlign: 'center', fontFamily: fonts.extrabold, fontSize: 16, color: colors.text },
  bottom: { position: 'absolute', left: 0, right: 0, bottom: 0, padding: space.lg, paddingBottom: space.xl, backgroundColor: colors.bg, borderTopWidth: 1, borderTopColor: colors.border },
});
