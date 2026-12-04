import React from 'react';
import { ScrollView, StyleSheet, View } from 'react-native';
import { router } from 'expo-router';
import type { PartnerSummary } from '../api';
import { dayLabel, money, plural } from '../lib/format';
import { Q, useQuery } from '../lib/queries';
import { colors, fonts, radius, space } from '../theme';
import { Icon } from './Icon';
import { StatusChip } from './order';
import { Skeleton, T, Touchable } from './ui';

const MONTHS = ['январь', 'февраль', 'март', 'апрель', 'май', 'июнь', 'июль', 'август', 'сентябрь', 'октябрь', 'ноябрь', 'декабрь'];
const MONTHS_SHORT = ['янв', 'фев', 'мар', 'апр', 'май', 'июн', 'июл', 'авг', 'сен', 'окт', 'ноя', 'дек'];
const MONTHS_GEN = ['январю', 'февралю', 'марту', 'апрелю', 'маю', 'июню', 'июлю', 'августу', 'сентябрю', 'октябрю', 'ноябрю', 'декабрю'];

export const monthName = (ym: string) => MONTHS[Number(ym.slice(5, 7)) - 1] ?? ym;
export const monthShort = (ym: string) => MONTHS_SHORT[Number(ym.slice(5, 7)) - 1] ?? ym;
const prevMonthDative = (ym: string) => MONTHS_GEN[(Number(ym.slice(5, 7)) + 10) % 12];

/** 12 400 → «12,4 тыс» — для плиток, где мало места */
export function compact(n: number) {
  if (Math.abs(n) >= 1_000_000) return `${(n / 1_000_000).toFixed(1).replace('.', ',').replace(',0', '')} млн`;
  if (Math.abs(n) >= 10_000) return `${(n / 1000).toFixed(1).replace('.', ',').replace(',0', '')} тыс`;
  return String(Math.round(n)).replace(/\B(?=(\d{3})+(?!\d))/g, ' ');
}

/** Изменение к прошлому месяцу: +12% зелёным, −8% оранжевым */
export function ChangePill({ change, month, light }: { change: number | null; month: string; light?: boolean }) {
  if (change == null) return null;
  const up = change >= 0;
  return (
    <View style={[styles.pill, { backgroundColor: light ? 'rgba(255,255,255,0.14)' : up ? colors.greenSoft : colors.primarySoft }]}>
      <T v="small" color={light ? colors.lime : up ? colors.success : colors.mango} style={{ fontFamily: fonts.bold }}>
        {up ? '↑ +' : '↓ −'}
        {Math.abs(change)}% к {prevMonthDative(month)}
      </T>
    </View>
  );
}

/**
 * Кабинет партнёра на главной: долг, покупки за месяц, средний чек и ближайшие поставки.
 * Всё нажимается: долг и цифры → «Финансы», день поставки → заказ.
 */
export function PartnerCabinet() {
  const s = useQuery(Q.summary(), { staleTime: 30_000 });
  if (s.loading && !s.data) return <Skeleton style={{ height: 210, borderRadius: radius.xl }} />;
  const d = s.data;
  if (!d) return null;
  const debt = d.debt.total;
  return (
    <View style={{ gap: space.md }}>
      <Touchable onPress={() => router.push('/finance')} style={styles.cabinet} scaleTo={0.985}>
        <View style={styles.cabinetDecor} />
        <View style={{ flexDirection: 'row', alignItems: 'center' }}>
          <T v="caption" color="rgba(249,245,230,0.7)" style={{ flex: 1, letterSpacing: 1 }}>
            МОЙ КАБИНЕТ · {monthName(d.month.month).toUpperCase()}
          </T>
          <T v="small" color={colors.lime} style={{ fontFamily: fonts.bold }}>
            Финансы
          </T>
          <Icon name="chevronRight" size={16} color={colors.lime} />
        </View>

        <View style={{ flexDirection: 'row', alignItems: 'flex-end', gap: space.sm, flexWrap: 'wrap' }}>
          <T style={styles.bigNum}>{money(d.month.total)}</T>
          <ChangePill change={d.month.change} month={d.month.month} light />
        </View>
        <T v="small" color="rgba(249,245,230,0.75)">
          куплено за месяц · {d.month.orders} {plural(d.month.orders, 'заказ', 'заказа', 'заказов')}
        </T>

        <View style={styles.tiles}>
          <Tile label="Долг" value={debt > 0 ? compact(debt) : '0'} tone={debt > 0 ? 'danger' : 'ok'} />
          <Tile label="Средний чек" value={compact(d.month.avgCheck)} />
          <Tile label="Оплачено" value={compact(d.month.paid)} />
        </View>

        {debt > 0 ? (
          <View style={styles.debtBar}>
            <Icon name="card" size={18} color={colors.white} />
            <T v="small" color={colors.white} style={{ flex: 1, fontFamily: fonts.bold }}>
              К оплате {money(debt)} · {d.debt.orders.length} {plural(d.debt.orders.length, 'заказ', 'заказа', 'заказов')}
            </T>
            <T v="small" color={colors.white} style={{ fontFamily: fonts.extrabold }}>
              Оплатить
            </T>
          </View>
        ) : (
          <View style={[styles.debtBar, { backgroundColor: 'rgba(255,255,255,0.1)' }]}>
            <Icon name="check" size={18} color={colors.lime} strokeWidth={2.2} />
            <T v="small" color={colors.lime} style={{ flex: 1, fontFamily: fonts.bold }}>
              Долгов нет — всё оплачено
            </T>
          </View>
        )}
        {d.awaitingApproval > 0 && (
          <T v="small" color={colors.softYellow} style={{ fontFamily: fonts.bold }}>
            ⏳ {d.awaitingApproval} {plural(d.awaitingApproval, 'заказ ждёт', 'заказа ждут', 'заказов ждут')} одобрения менеджера
          </T>
        )}
      </Touchable>

      {d.upcoming.length > 0 && <Upcoming days={d.upcoming} />}
    </View>
  );
}

function Tile({ label, value, tone }: { label: string; value: string; tone?: 'danger' | 'ok' }) {
  const fg = tone === 'danger' ? '#FFB4A3' : tone === 'ok' ? colors.lime : colors.oatMilk;
  return (
    <View style={styles.tile}>
      <T style={{ fontFamily: fonts.extrabold, fontSize: 18, lineHeight: 22, color: fg }} numberOfLines={1}>
        {value}
      </T>
      <T v="small" color="rgba(249,245,230,0.7)" numberOfLines={1}>
        {label}
      </T>
    </View>
  );
}

/** Ближайшие поставки по дням: сколько заказов и на какую сумму, статус каждого. */
export function Upcoming({ days }: { days: PartnerSummary['upcoming'] }) {
  return (
    <View style={{ gap: space.sm }}>
      <T v="h3">Ближайшие поставки</T>
      <ScrollView
        horizontal
        showsHorizontalScrollIndicator={false}
        style={{ marginHorizontal: -space.lg }}
        contentContainerStyle={{ paddingHorizontal: space.lg, gap: space.sm }}
      >
        {days.map((d) => (
          <Touchable
            key={d.date}
            onPress={() => (d.items.length === 1 ? router.push(`/order/${d.items[0].id}`) : router.navigate('/orders'))}
            style={styles.day}
            scaleTo={0.97}
          >
            <T v="bodyStrong">{dayLabel(d.date)}</T>
            <T v="small" color={colors.textMuted}>
              {d.orders} {plural(d.orders, 'заказ', 'заказа', 'заказов')} · {money(d.total)}
            </T>
            <View style={{ gap: 4, marginTop: 4 }}>
              {d.items.slice(0, 3).map((o) => (
                <View key={o.id} style={{ flexDirection: 'row', alignItems: 'center', gap: 6 }}>
                  <T v="small" style={{ fontFamily: fonts.bold }}>
                    №{o.number}
                  </T>
                  <StatusChip status={o.status} small />
                </View>
              ))}
              {d.items.length > 3 && (
                <T v="small" color={colors.textSoft}>
                  и ещё {d.items.length - 3}
                </T>
              )}
            </View>
          </Touchable>
        ))}
      </ScrollView>
    </View>
  );
}

/** Столбики по месяцам: высота — сумма покупок. */
export function MonthBars({ data }: { data: PartnerSummary['byMonth'] }) {
  const max = Math.max(1, ...data.map((m) => m.total));
  return (
    <View style={styles.bars}>
      {data.map((m, i) => {
        const last = i === data.length - 1;
        const h = Math.max(4, Math.round((m.total / max) * 120));
        return (
          <View key={m.month} style={{ flex: 1, alignItems: 'center', gap: 6 }}>
            <T v="small" color={last ? colors.mango : colors.textMuted} style={{ fontFamily: fonts.bold, fontSize: 11 }} numberOfLines={1}>
              {m.total > 0 ? compact(m.total) : ''}
            </T>
            <View style={[styles.bar, { height: h, backgroundColor: last ? colors.mango : colors.softYellow }]} />
            <T v="small" color={last ? colors.text : colors.textMuted} style={{ fontFamily: last ? fonts.bold : undefined }}>
              {monthShort(m.month)}
            </T>
          </View>
        );
      })}
    </View>
  );
}

const styles = StyleSheet.create({
  cabinet: { backgroundColor: colors.cambodia, borderRadius: radius.xl, padding: space.lg, gap: space.sm, overflow: 'hidden' },
  cabinetDecor: { position: 'absolute', right: -50, top: -60, width: 180, height: 180, borderRadius: 90, backgroundColor: 'rgba(255,255,255,0.06)' },
  bigNum: { fontFamily: fonts.extrabold, fontSize: 32, lineHeight: 38, color: colors.oatMilk, letterSpacing: -0.5 },
  pill: { flexDirection: 'row', alignItems: 'center', gap: 3, paddingHorizontal: 8, paddingVertical: 3, borderRadius: radius.pill, marginBottom: 6 },
  tiles: { flexDirection: 'row', gap: space.sm, marginTop: space.xs },
  tile: { flex: 1, backgroundColor: 'rgba(255,255,255,0.08)', borderRadius: radius.lg, paddingVertical: space.sm, paddingHorizontal: space.md, gap: 2 },
  debtBar: { flexDirection: 'row', alignItems: 'center', gap: space.sm, backgroundColor: colors.mango, borderRadius: radius.lg, paddingHorizontal: space.md, paddingVertical: 12 },
  day: { width: 170, backgroundColor: colors.white, borderRadius: radius.xl, padding: space.md, gap: 2 },
  bars: { flexDirection: 'row', alignItems: 'flex-end', gap: space.sm, height: 170 },
  bar: { width: '70%', borderRadius: 8 },
});
