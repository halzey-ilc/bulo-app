import React from 'react';
import { StyleSheet, View } from 'react-native';
import { router } from 'expo-router';
import { Icon, IconName } from '../src/components/Icon';
import { Header, Screen } from '../src/components/layout';
import { ChangePill, compact, MonthBars, monthName, Upcoming } from '../src/components/partner';
import { paymentTitle } from '../src/components/cafe';
import { ProductImage } from '../src/components/product';
import { Button, Card, Divider, EmptyState, ErrorState, Skeleton, T, Touchable } from '../src/components/ui';
import { dayLabel, money, plural } from '../src/lib/format';
import { Q, useQuery } from '../src/lib/queries';
import { colors, fonts, radius, space } from '../src/theme';

/**
 * «Финансы и аналитика» партнёра: долг по заказам с оплатой по QR, покупки за месяц,
 * график за 6 месяцев, что берёте чаще всего, ближайшие поставки.
 */
export default function FinanceScreen() {
  const s = useQuery(Q.summary(), { staleTime: 0 });
  const d = s.data;

  return (
    <View style={{ flex: 1, backgroundColor: colors.bg }}>
      <Header title="Финансы и аналитика" subtitle={d ? `${monthName(d.month.month)} ${d.month.month.slice(0, 4)}` : undefined} />
      {s.loading && !d ? (
        <View style={{ padding: space.lg, gap: space.md }}>
          <Skeleton style={{ height: 180, borderRadius: radius.xl }} />
          <Skeleton style={{ height: 220, borderRadius: radius.xl }} />
        </View>
      ) : s.error || !d ? (
        <ErrorState message={s.error ?? 'Нет данных'} onRetry={s.refresh} />
      ) : (
        <Screen refreshing={s.refreshing} onRefresh={s.refresh} contentStyle={{ gap: space.xl }}>
          {/* Долг */}
          <View style={[styles.debtCard, d.debt.total > 0 ? { backgroundColor: colors.dangerSoft } : { backgroundColor: colors.greenSoft }]}>
            <View style={{ flexDirection: 'row', alignItems: 'center', gap: space.sm }}>
              <Icon name={d.debt.total > 0 ? 'card' : 'check'} size={22} color={d.debt.total > 0 ? colors.danger : colors.success} />
              <T v="h3" style={{ flex: 1 }}>
                {d.debt.total > 0 ? 'К оплате' : 'Долгов нет'}
              </T>
              <T style={{ fontFamily: fonts.extrabold, fontSize: 24, color: d.debt.total > 0 ? colors.danger : colors.success }}>
                {money(d.debt.total)}
              </T>
            </View>
            {d.debt.total > 0 ? (
              <>
                <T v="small" color={colors.textMuted}>
                  Заказы, которые ещё не оплачены. Оплатите по QR — сумма уже в коде, затем отправьте чек.
                </T>
                <View style={styles.debtList}>
                  {d.debt.orders.map((o, i) => (
                    <View key={o.id}>
                      {i > 0 && <Divider />}
                      <View style={styles.debtRow}>
                        <Touchable onPress={() => router.push(`/order/${o.id}`)} style={{ flex: 1 }} scaleTo={0.99}>
                          <T v="bodyStrong">
                            №{o.number} · {money(o.due)}
                          </T>
                          <T v="small" color={colors.textMuted}>
                            {dayLabel(o.deliveryDate)} · {paymentTitle(o.paymentMethod)}
                          </T>
                        </Touchable>
                        <Button title="Оплатить" small icon="qr" onPress={() => router.push({ pathname: '/pay/[id]', params: { id: o.id, back: '1' } })} />
                      </View>
                    </View>
                  ))}
                </View>
              </>
            ) : (
              <T v="small" color={colors.textMuted}>
                Все заказы оплачены. Спасибо!
              </T>
            )}
          </View>

          {/* Месяц в цифрах */}
          <View style={{ gap: space.md }}>
            <View style={{ flexDirection: 'row', alignItems: 'center', gap: space.sm, flexWrap: 'wrap' }}>
              <T v="h2" style={{ flex: 1 }}>
                {monthName(d.month.month).replace(/^./, (c) => c.toUpperCase())} в цифрах
              </T>
              <ChangePill change={d.month.change} month={d.month.month} />
            </View>
            <View style={styles.grid}>
              <Stat icon="bag" label="Куплено" value={money(d.month.total)} accent />
              <Stat icon="receipt" label="Заказов" value={String(d.month.orders)} />
              <Stat icon="chart" label="Средний чек" value={money(Math.round(d.month.avgCheck))} />
              <Stat icon="check" label="Оплачено" value={money(d.month.paid)} />
              <Stat icon="truck" label="За доставку" value={money(d.month.delivery)} />
              <Stat icon="calendar" label={d.byMonth.length > 1 ? monthName(d.byMonth[d.byMonth.length - 2].month).replace(/^./, (c) => c.toUpperCase()) : 'Прошлый месяц'} value={money(d.month.prevTotal)} />
            </View>
          </View>

          {/* 6 месяцев */}
          <Card style={{ gap: space.md }}>
            <T v="h3">Покупки за 6 месяцев</T>
            <MonthBars data={d.byMonth} />
            <T v="small" color={colors.textMuted}>
              Всего {money(d.byMonth.reduce((a, m) => a + m.total, 0))} · {d.byMonth.reduce((a, m) => a + m.orders, 0)} заказов
            </T>
          </Card>

          {/* Что берёте чаще всего */}
          <View style={{ gap: space.md }}>
            <T v="h2">Чаще всего берёте</T>
            {d.topProducts.length === 0 ? (
              <EmptyState icon="bag" title="Пока пусто" text="Здесь появятся товары, которые вы заказываете чаще всего." />
            ) : (
              <Card padded={false}>
                {d.topProducts.map((p, i) => {
                  const max = d.topProducts[0].sum || 1;
                  return (
                    <View key={p.productId}>
                      {i > 0 && <Divider />}
                      <Touchable onPress={() => router.push(`/product/${p.productId}`)} style={styles.topRow} scaleTo={0.99}>
                        <T v="small" color={colors.textSoft} style={{ width: 16, fontFamily: fonts.bold }}>
                          {i + 1}
                        </T>
                        <ProductImage photoUrl={p.photoUrl} category={p.name} style={{ width: 44, height: 44 }} iconSize={22} rounded={12} />
                        <View style={{ flex: 1, gap: 4 }}>
                          <T v="bodyStrong" numberOfLines={1}>
                            {p.name}
                          </T>
                          <View style={styles.track}>
                            <View style={[styles.fill, { width: `${Math.max(6, (p.sum / max) * 100)}%` }]} />
                          </View>
                          <T v="small" color={colors.textMuted}>
                            {p.qty} {p.unit} · в {p.orders} {plural(p.orders, 'заказе', 'заказах', 'заказах')}
                          </T>
                        </View>
                        <T v="bodyStrong">{compact(p.sum)}</T>
                      </Touchable>
                    </View>
                  );
                })}
              </Card>
            )}
            <T v="small" color={colors.textSoft}>
              За последние 90 дней, по сумме
            </T>
          </View>

          {d.upcoming.length > 0 && <Upcoming days={d.upcoming} />}
        </Screen>
      )}
    </View>
  );
}

function Stat({ icon, label, value, accent }: { icon: IconName; label: string; value: string; accent?: boolean }) {
  return (
    <View style={[styles.stat, accent && { backgroundColor: colors.mango }]}>
      <Icon name={icon} size={18} color={accent ? colors.white : colors.mango} />
      <T style={{ fontFamily: fonts.extrabold, fontSize: 17, lineHeight: 22, color: accent ? colors.white : colors.text }} numberOfLines={1}>
        {value}
      </T>
      <T v="small" color={accent ? 'rgba(255,255,255,0.85)' : colors.textMuted} numberOfLines={1}>
        {label}
      </T>
    </View>
  );
}

const styles = StyleSheet.create({
  debtCard: { borderRadius: radius.xl, padding: space.lg, gap: space.sm },
  debtList: { backgroundColor: colors.white, borderRadius: radius.lg, overflow: 'hidden', marginTop: space.xs },
  debtRow: { flexDirection: 'row', alignItems: 'center', gap: space.sm, padding: space.md },
  grid: { flexDirection: 'row', flexWrap: 'wrap', gap: space.sm },
  stat: { width: '31.5%', flexGrow: 1, backgroundColor: colors.white, borderRadius: radius.lg, padding: space.md, gap: 4 },
  topRow: { flexDirection: 'row', alignItems: 'center', gap: space.md, paddingHorizontal: space.lg, paddingVertical: space.md },
  track: { height: 6, borderRadius: 3, backgroundColor: colors.oatMilk, overflow: 'hidden' },
  fill: { height: 6, borderRadius: 3, backgroundColor: colors.mango },
});
