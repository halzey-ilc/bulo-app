import React, { useState } from 'react';
import { StyleSheet, View } from 'react-native';
import { router, useLocalSearchParams } from 'expo-router';
import { errorMessage, Orders, Production, ProductionIssue } from '../src/api';
import { Icon } from '../src/components/Icon';
import { Header, Screen } from '../src/components/layout';
import { Button, Card, Chip, Divider, EmptyState, ErrorState, Skeleton, T, Touchable } from '../src/components/ui';
import { addDaysIso, dateTime, dayLabel, todayIso } from '../src/lib/format';
import { useLoad } from '../src/lib/useLoad';
import { isOffice, usePersona } from '../src/store/auth';
import { confirmDialog, toast } from '../src/store/ui';
import { colors, fonts, radius, space } from '../src/theme';

const num = (v: string) => Number(v.replace(',', '.').replace(/[^\d.]/g, ''));

/**
 * «Не хватает в цеху»: цех сообщил, что нет ингредиента на товар.
 * Менеджер видит все заказы с этим товаром и по каждому решает: уменьшить или убрать позицию.
 * Партнёр получает уведомление, сумма пересчитывается. Потом менеджер закрывает вопрос — цех узнаёт решение.
 */
export default function IssuesScreen() {
  const params = useLocalSearchParams<{ date?: string }>();
  const today = todayIso();
  const days = [today, addDaysIso(today, 1), addDaysIso(today, 2)];
  const [date, setDate] = useState(params.date ?? days[1]);
  const office = isOffice(usePersona());
  const list = useLoad(() => Production.issues(date), [date], { key: `issues:${date}`, staleTime: 10_000 });

  const reduce = (issue: ProductionIssue, o: ProductionIssue['orders'][number], remove: boolean) =>
    confirmDialog({
      title: remove ? `Убрать «${issue.product}» из №${o.number}?` : `Сколько оставить в №${o.number}?`,
      message: remove
        ? `${o.partner}: ${o.qty} ${o.unit} уберутся из заказа. Партнёр получит уведомление, сумма пересчитается.`
        : `${o.partner} заказал ${o.qty} ${o.unit}. Введите новое количество — партнёр получит уведомление.`,
      confirmText: remove ? 'Убрать' : 'Сохранить',
      destructive: remove,
      input: remove ? undefined : { placeholder: `Меньше ${o.qty}`, required: true },
      onConfirm: async (v) => {
        const qty = remove ? 0 : num(v);
        if (!remove && !(qty >= 0 && qty < o.qty)) {
          toast.error(`Введите число меньше ${o.qty}`);
          return;
        }
        try {
          await Orders.shortage(o.id, issue.productId, qty, `нет ингредиента: ${issue.note}`);
          toast.success(remove ? 'Позиция убрана' : 'Количество изменено');
          list.reload();
        } catch (e) {
          toast.error(errorMessage(e));
        }
      },
    });

  const resolve = (issue: ProductionIssue) =>
    confirmDialog({
      title: 'Закрыть вопрос',
      message: `«${issue.product}»: что решили? Цех получит ответ.`,
      confirmText: 'Закрыть',
      input: { placeholder: 'Например: докупили, печём всё / уменьшили заказы', required: true },
      onConfirm: async (v) => {
        try {
          await Production.resolveIssue(issue.id, v);
          toast.success('Цех получил ответ');
          list.reload();
        } catch (e) {
          toast.error(errorMessage(e));
        }
      },
    });

  return (
    <View style={{ flex: 1, backgroundColor: colors.bg }}>
      <Header title="Нехватка в цеху" subtitle="Нет ингредиентов — решение по заказам" />
      <Screen refreshing={list.refreshing} onRefresh={list.refresh} contentStyle={{ gap: space.lg }}>
        <View style={{ flexDirection: 'row', gap: space.sm }}>
          {days.map((d) => (
            <Chip key={d} label={dayLabel(d)} active={d === date} onPress={() => setDate(d)} />
          ))}
        </View>

        {list.loading ? (
          <Skeleton style={{ height: 200, borderRadius: radius.xl }} />
        ) : list.error ? (
          <ErrorState message={list.error} onRetry={list.refresh} />
        ) : !list.data?.length ? (
          <EmptyState icon="check" title="Всего хватает" text={`На ${dayLabel(date).toLowerCase()} цех ни о чём не сообщал.`} />
        ) : (
          list.data.map((issue) => {
            const open = !issue.resolvedAt;
            return (
              <Card key={issue.id} style={{ gap: space.md }}>
                <View style={{ flexDirection: 'row', gap: space.md, alignItems: 'flex-start' }}>
                  <View style={[styles.icon, { backgroundColor: open ? colors.dangerSoft : colors.greenSoft }]}>
                    <Icon name={open ? 'info' : 'check'} size={22} color={open ? colors.danger : colors.success} />
                  </View>
                  <View style={{ flex: 1, gap: 2 }}>
                    <T v="h3">{issue.product}</T>
                    <T v="body" color={open ? colors.danger : colors.textMuted}>
                      {issue.note}
                    </T>
                    <T v="small" color={colors.textSoft}>
                      {issue.createdBy ?? 'Цех'} · {dateTime(issue.createdAt)}
                    </T>
                  </View>
                </View>

                <View style={styles.numbers}>
                  <Num label="заказано" value={`${issue.ordered} ${issue.unit}`} />
                  <Num label="смогут испечь" value={issue.canMake == null ? '—' : `${issue.canMake} ${issue.unit}`} />
                  <Num label="заказов" value={String(issue.orders.length)} />
                </View>

                {issue.orders.length > 0 && (
                  <View style={styles.orders}>
                    {issue.orders.map((o, i) => (
                      <View key={o.id}>
                        {i > 0 && <Divider />}
                        <View style={styles.orderRow}>
                          <Touchable onPress={() => router.push(`/order/${o.id}`)} style={{ flex: 1 }} scaleTo={0.99}>
                            <T v="bodyStrong">
                              №{o.number} · {o.partner}
                            </T>
                            <T v="small" color={colors.textMuted}>
                              {o.qty} {o.unit}
                            </T>
                          </Touchable>
                          {office && open && (
                            <View style={{ flexDirection: 'row', gap: 6 }}>
                              <Button title="Меньше" kind="secondary" small onPress={() => reduce(issue, o, false)} />
                              <Button title="Убрать" kind="ghost" small onPress={() => reduce(issue, o, true)} />
                            </View>
                          )}
                        </View>
                      </View>
                    ))}
                  </View>
                )}

                {open ? (
                  office ? (
                    <Button title="Закрыть вопрос — ответить цеху" icon="check" onPress={() => resolve(issue)} />
                  ) : (
                    <T v="small" color={colors.blueberry} style={{ fontFamily: fonts.bold }}>
                      Ждём решения менеджера
                    </T>
                  )
                ) : (
                  <View style={[styles.answer]}>
                    <T v="small" color={colors.success} style={{ fontFamily: fonts.bold }}>
                      Решение менеджера
                    </T>
                    <T v="body">{issue.resolution}</T>
                  </View>
                )}
              </Card>
            );
          })
        )}
      </Screen>
    </View>
  );
}

function Num({ label, value }: { label: string; value: string }) {
  return (
    <View style={{ flex: 1 }}>
      <T style={{ fontFamily: fonts.extrabold, fontSize: 20, color: colors.text }}>{value}</T>
      <T v="small" color={colors.textMuted}>
        {label}
      </T>
    </View>
  );
}

const styles = StyleSheet.create({
  icon: { width: 44, height: 44, borderRadius: 16, alignItems: 'center', justifyContent: 'center' },
  numbers: { flexDirection: 'row', gap: space.sm, backgroundColor: colors.oatMilk, borderRadius: radius.lg, padding: space.md },
  orders: { borderRadius: radius.lg, borderWidth: StyleSheet.hairlineWidth, borderColor: colors.border, overflow: 'hidden' },
  orderRow: { flexDirection: 'row', alignItems: 'center', gap: space.sm, padding: space.md },
  answer: { backgroundColor: colors.greenSoft, borderRadius: radius.lg, padding: space.md, gap: 2 },
});
