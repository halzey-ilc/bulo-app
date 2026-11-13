import React, { useMemo, useRef, useState } from 'react';
import { ScrollView, StyleSheet, useWindowDimensions, View } from 'react-native';
import { router } from 'expo-router';
import { Admin, CourierLive } from '../../src/api/admin';
import { Avatar, PulseDot } from '../../src/components/admin/kit';
import { callPhone } from '../../src/components/contacts';
import { Icon } from '../../src/components/Icon';
import { Header } from '../../src/components/layout';
import { DeliveryMap, DeliveryMapHandle, MapMarker } from '../../src/components/map/DeliveryMap';
import { EmptyState, ErrorState, Skeleton, T, Touchable } from '../../src/components/ui';
import { formatPhone } from '../../src/lib/format';
import { useLoad } from '../../src/lib/useLoad';
import { usePersona } from '../../src/store/auth';
import { colors, fonts, radius, shadows, space } from '../../src/theme';

/** Админ и менеджер: где сейчас курьеры и какие заказы они везут. Обновляется каждые 10 секунд. */
export default function CouriersScreen() {
  const persona = usePersona();
  const allowed = persona === 'admin' || persona === 'manager';
  const q = useLoad(() => Admin.couriers(), [], { enabled: allowed, poll: 10_000, staleTime: 3_000 });
  const map = useRef<DeliveryMapHandle>(null);
  const [selected, setSelected] = useState<string | null>(null);
  const { height } = useWindowDimensions();
  const couriers = q.data?.couriers ?? [];
  const current = couriers.find((c) => c.id === selected) ?? null;

  const markers = useMemo<MapMarker[]>(() => {
    if (!q.data) return [];
    const list: MapMarker[] = [{ id: 'bakery', kind: 'bakery', ...q.data.bakery }];
    for (const c of q.data.couriers) {
      if (c.position) list.push({ id: `c:${c.id}`, kind: 'stop', lat: c.position.lat, lng: c.position.lng, label: initials(c.name), active: c.live && (!selected || selected === c.id) });
      if (selected && selected !== c.id) continue;
      for (const o of c.orders) if (o.point && !o.arrivedAt) list.push({ id: `o:${o.id}`, kind: 'stop', ...o.point, label: String(o.number), active: false });
    }
    return list;
  }, [q.data, selected]);

  if (!allowed) {
    return (
      <View style={{ flex: 1, backgroundColor: colors.bg }}>
        <Header title="Курьеры" />
        <EmptyState icon="lock" title="Нет доступа" text="Карта курьеров доступна администратору и менеджеру." />
      </View>
    );
  }

  return (
    <View style={{ flex: 1, backgroundColor: colors.bg }}>
      <Header title="Курьеры на карте" subtitle={q.data ? `${couriers.filter((c) => c.live).length} на связи · обновляется сама` : undefined} />
      <View style={{ height: height * 0.48 }}>
        <DeliveryMap
          ref={map}
          markers={markers}
          onMarkerPress={(id) => {
            if (id.startsWith('c:')) setSelected((s) => (s === id.slice(2) ? null : id.slice(2)));
            else if (id.startsWith('o:')) router.push(`/order/${id.slice(2)}`);
          }}
        />
      </View>
      <ScrollView contentContainerStyle={{ padding: space.lg, gap: space.md, paddingBottom: space.xxxl }}>
        {q.loading && !q.data ? (
          <Skeleton style={{ height: 120, borderRadius: radius.xl }} />
        ) : q.error && !q.data ? (
          <ErrorState message={q.error} onRetry={q.refresh} />
        ) : !couriers.length ? (
          <EmptyState icon="truck" title="Курьеров на линии нет" text="Когда курьер выйдет на линию или заберёт заказ, он появится здесь." />
        ) : (
          couriers.map((c) => <CourierCard key={c.id} c={c} active={c.id === current?.id} onPress={() => setSelected((s) => (s === c.id ? null : c.id))} />)
        )}
      </ScrollView>
    </View>
  );
}

function CourierCard({ c, active, onPress }: { c: CourierLive; active: boolean; onPress: () => void }) {
  const age = c.position?.ageSec;
  const status = !c.position
    ? 'Ещё не передавал геопозицию'
    : c.live
      ? age != null && age < 60
        ? 'На связи · только что'
        : `На связи · ${Math.round((age ?? 0) / 60)} мин назад`
      : `Нет связи · последняя точка ${Math.round((age ?? 0) / 60)} мин назад`;
  return (
    <Touchable onPress={onPress} style={[styles.card, active && styles.cardActive]} scaleTo={0.99}>
      <View style={{ flexDirection: 'row', alignItems: 'center', gap: space.md }}>
        <Avatar name={c.name} size={44} />
        <View style={{ flex: 1 }}>
          <T v="h3">{c.name}</T>
          <View style={{ flexDirection: 'row', alignItems: 'center', gap: 6 }}>
            {c.live ? <PulseDot color={colors.success} size={8} /> : <View style={[styles.dot, { backgroundColor: c.position ? colors.danger : colors.textSoft }]} />}
            <T v="small" color={c.live ? colors.success : colors.textMuted}>
              {c.onShift ? '' : 'Не на линии · '}
              {status}
            </T>
          </View>
        </View>
        {!!c.phone && (
          <Touchable onPress={() => callPhone(c.phone!)} style={styles.call} accessibilityLabel={`Позвонить ${c.name}`}>
            <Icon name="phone" size={20} color={colors.blueberry} />
          </Touchable>
        )}
      </View>
      {c.orders.length > 0 ? (
        c.orders.map((o) => (
          <Touchable key={o.id} onPress={() => router.push(`/order/${o.id}`)} style={styles.order}>
            <T v="bodyStrong" style={{ fontFamily: fonts.extrabold }}>
              №{o.number}
            </T>
            <View style={{ flex: 1 }}>
              <T v="small" numberOfLines={1}>
                {o.partner}
              </T>
              <T v="caption" color={colors.textMuted} numberOfLines={1} style={{ letterSpacing: 0 }}>
                {o.arrivedAt ? 'На месте · ' : 'В пути · '}
                {o.address}
              </T>
            </View>
            <Icon name="chevronRight" size={18} color={colors.textSoft} />
          </Touchable>
        ))
      ) : (
        <T v="small" color={colors.textMuted}>
          Заказов в пути нет{c.phone ? ` · ${formatPhone(c.phone)}` : ''}
        </T>
      )}
    </Touchable>
  );
}

const initials = (name: string) =>
  name
    .split(/\s+/)
    .filter(Boolean)
    .slice(0, 2)
    .map((w) => w[0]!.toUpperCase())
    .join('');

const styles = StyleSheet.create({
  card: { backgroundColor: colors.white, borderRadius: radius.xl, padding: space.lg, gap: space.sm, ...shadows.soft },
  cardActive: { borderWidth: 2, borderColor: colors.mango },
  dot: { width: 8, height: 8, borderRadius: 4 },
  call: { width: 44, height: 44, borderRadius: 22, backgroundColor: colors.iceCube, alignItems: 'center', justifyContent: 'center' },
  order: { flexDirection: 'row', alignItems: 'center', gap: space.md, backgroundColor: colors.bg, borderRadius: radius.lg, padding: space.md },
});
