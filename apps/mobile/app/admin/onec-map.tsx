import React, { useMemo, useState } from 'react';
import { ScrollView, StyleSheet, TextInput, View } from 'react-native';
import { errorMessage } from '../../src/api';
import { Admin, ProductMap } from '../../src/api/admin';
import { Segmented, Sheet } from '../../src/components/admin/kit';
import { Icon } from '../../src/components/Icon';
import { Header, Screen } from '../../src/components/layout';
import { EmptyState, ErrorState, Skeleton, T, Touchable } from '../../src/components/ui';
import { money } from '../../src/lib/format';
import { useLoad } from '../../src/lib/useLoad';
import { usePersona } from '../../src/store/auth';
import { toast } from '../../src/store/ui';
import { colors, fonts, radius, shadows, space } from '../../src/theme';

type Prod = ProductMap['products'][number];
type Good = ProductMap['goods'][number];

const norm = (s: string) =>
  s
    .toLowerCase()
    .replace(/ё/g, 'е')
    .replace(/[«»"'“”().,-]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
/** Похожесть названий: доля общих слов (с учётом начала слова: «яблочный» ≈ «яблоко»). */
function score(a: string, b: string) {
  const wa = norm(a).split(' ').filter((w) => w.length > 1);
  const wb = norm(b).split(' ').filter((w) => w.length > 1);
  if (!wa.length || !wb.length) return 0;
  let hit = 0;
  for (const x of wa) if (wb.some((y) => y === x || (x.length > 3 && y.length > 3 && (y.startsWith(x.slice(0, 4)) || x.startsWith(y.slice(0, 4)))))) hit++;
  return hit / Math.max(wa.length, wb.length);
}

/** Товары BULO ↔ товары 1С: без привязки (GUID 1С) заказ с товаром 1С не примет. */
export default function OneCMapScreen() {
  const persona = usePersona();
  const allowed = persona === 'admin' || persona === 'manager' || persona === 'accountant';
  const q = useLoad(() => Admin.productMap(), [], { enabled: allowed });
  const [tab, setTab] = useState<'todo' | 'done' | 'cafe'>('todo');
  const [search, setSearch] = useState('');
  const [picking, setPicking] = useState<Prod | null>(null);

  const list = useMemo(() => {
    const all = q.data?.products ?? [];
    const s = norm(search);
    return all
      .filter((p) => (tab === 'cafe' ? p.cafe : !p.cafe && (tab === 'done' ? !!p.oneCId : !p.oneCId)))
      .filter((p) => !s || norm(p.name).includes(s) || norm(p.oneCTitle ?? '').includes(s));
  }, [q.data, tab, search]);

  const counts = useMemo(() => {
    const p = (q.data?.products ?? []).filter((x) => !x.cafe);
    return { todo: p.filter((x) => !x.oneCId).length, done: p.filter((x) => !!x.oneCId).length };
  }, [q.data]);

  const link = async (prod: Prod, good: Good | null) => {
    try {
      await Admin.linkProduct(prod.id, good?.oneCId ?? null);
      q.setData((d) =>
        d ? { ...d, products: d.products.map((p) => (p.id === prod.id ? { ...p, oneCId: good?.oneCId ?? null, oneCTitle: good?.title ?? null } : p)) } : d,
      );
      toast.success(good ? `«${prod.name}» → «${good.title}»` : 'Привязка снята');
      setPicking(null);
    } catch (e) {
      toast.error(errorMessage(e));
    }
  };

  if (!allowed) {
    return (
      <View style={{ flex: 1, backgroundColor: colors.bg }}>
        <Header title="Товары ↔ 1С" />
        <EmptyState icon="lock" title="Нет доступа" text="Сопоставление доступно админу, менеджеру и бухгалтеру." />
      </View>
    );
  }

  return (
    <View style={{ flex: 1, backgroundColor: colors.bg }}>
      <Header title="Товары ↔ 1С" subtitle={q.data ? `В 1С: ${q.data.goods.length} товаров` : undefined} />
      <Screen refreshing={q.refreshing} onRefresh={q.refresh}>
        <T v="small" color={colors.textMuted}>
          Каждому товару партнёров нужен «двойник» в 1С — иначе 1С не примет заказ. Совпавшие по названию привязаны сами, остальные выберите вручную.
        </T>
        <Segmented
          items={[
            { key: 'todo', label: `Без 1С (${counts.todo})` },
            { key: 'done', label: `Привязаны (${counts.done})` },
            { key: 'cafe', label: 'Кофейня' },
          ]}
          value={tab}
          onChange={setTab}
        />
        <TextInput value={search} onChangeText={setSearch} placeholder="Найти товар" placeholderTextColor={colors.textSoft} style={styles.search} />
        {q.loading && !q.data ? (
          <Skeleton style={{ height: 300, borderRadius: radius.xl }} />
        ) : q.error && !q.data ? (
          <ErrorState message={q.error} onRetry={q.refresh} />
        ) : !q.data?.goods.length ? (
          <EmptyState icon="box" title="Справочник 1С пуст" text="Нажмите «Синхронизировать сейчас» на экране «Обмен с 1С»." />
        ) : !list.length ? (
          <EmptyState icon="check" title={tab === 'todo' ? 'Все товары привязаны' : 'Пусто'} text="" />
        ) : (
          list.map((p) => (
            <Touchable key={p.id} onPress={() => setPicking(p)} style={styles.row} scaleTo={0.99}>
              <View style={{ flex: 1, gap: 2 }}>
                <T v="bodyStrong">{p.name}</T>
                <T v="small" color={p.oneCId ? colors.success : colors.danger} numberOfLines={1}>
                  {p.oneCId ? `1С: ${p.oneCTitle ?? p.oneCId}` : 'Нет в 1С — выберите'}
                </T>
              </View>
              <Icon name="chevronRight" size={18} color={colors.textSoft} />
            </Touchable>
          ))
        )}
      </Screen>
      <PickSheet prod={picking} goods={q.data?.goods ?? []} taken={new Set((q.data?.products ?? []).map((p) => p.oneCId).filter(Boolean) as string[])} onClose={() => setPicking(null)} onPick={link} />
    </View>
  );
}

function PickSheet({ prod, goods, taken, onClose, onPick }: { prod: Prod | null; goods: Good[]; taken: Set<string>; onClose: () => void; onPick: (p: Prod, g: Good | null) => void }) {
  const [search, setSearch] = useState('');
  const options = useMemo(() => {
    if (!prod) return [];
    const s = norm(search);
    return goods
      .filter((g) => !s || norm(g.title).includes(s) || norm(g.category ?? '').includes(s))
      .map((g) => ({ g, sc: score(prod.name, g.title) }))
      .sort((a, b) => b.sc - a.sc || a.g.title.localeCompare(b.g.title))
      .slice(0, 60);
  }, [prod, goods, search]);
  return (
    <Sheet visible={!!prod} onClose={onClose} title={prod?.name} subtitle="Выберите этот товар в 1С">
      <TextInput value={search} onChangeText={setSearch} placeholder="Поиск по товарам 1С" placeholderTextColor={colors.textSoft} style={styles.search} />
      {prod?.oneCId && (
        <Touchable onPress={() => onPick(prod, null)} style={[styles.opt, { backgroundColor: colors.dangerSoft }]}>
          <T v="bodyStrong" color={colors.danger}>
            Снять привязку
          </T>
        </Touchable>
      )}
      <ScrollView style={{ maxHeight: 420 }} keyboardShouldPersistTaps="handled">
        {options.map(({ g, sc }) => {
          const busy = taken.has(g.oneCId) && g.oneCId !== prod?.oneCId;
          return (
            <Touchable key={g.oneCId} onPress={() => prod && onPick(prod, g)} disabled={busy} style={[styles.opt, g.oneCId === prod?.oneCId && styles.optActive, busy && { opacity: 0.4 }]}>
              <View style={{ flex: 1 }}>
                <T v="bodyStrong">{g.title}</T>
                <T v="small" color={colors.textMuted}>
                  {[g.category, g.measure, g.price != null ? money(g.price) : null, busy ? 'уже привязан' : sc >= 0.5 ? 'похоже' : null].filter(Boolean).join(' · ')}
                </T>
              </View>
              {g.oneCId === prod?.oneCId && <Icon name="check" size={20} color={colors.success} />}
            </Touchable>
          );
        })}
      </ScrollView>
    </Sheet>
  );
}

const styles = StyleSheet.create({
  search: { backgroundColor: colors.white, borderRadius: radius.lg, paddingHorizontal: space.md, height: 46, fontFamily: fonts.semibold, color: colors.text, ...shadows.soft },
  row: { flexDirection: 'row', alignItems: 'center', gap: space.md, backgroundColor: colors.white, borderRadius: radius.lg, padding: space.md, ...shadows.soft },
  opt: { flexDirection: 'row', alignItems: 'center', gap: space.md, padding: space.md, borderRadius: radius.lg, backgroundColor: colors.white, marginBottom: 6 },
  optActive: { borderWidth: 2, borderColor: colors.success },
});
