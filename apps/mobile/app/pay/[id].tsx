import React from 'react';
import { View } from 'react-native';
import { router, useLocalSearchParams } from 'expo-router';
import { Order } from '../../src/api';
import { PaymentBody } from '../../src/components/cafe';
import { BottomBar, Header, Screen } from '../../src/components/layout';
import { Button, ErrorState, Skeleton, T } from '../../src/components/ui';
import { money } from '../../src/lib/format';
import { invalidate } from '../../src/lib/cache';
import { Q, useQuery } from '../../src/lib/queries';
import { colors, radius, space } from '../../src/theme';

/**
 * Оплата сразу после оформления: QR уже с суммой заказа — в банке остаётся нажать «Оплатить».
 * Отправили чек → экран «Заказ оформлен». «Оплачу позже» — оплату можно найти в заказе.
 */
export default function PayNow() {
  const { id, date, cafe, time, back } = useLocalSearchParams<{ id: string; date?: string; cafe?: string; time?: string; back?: string }>();
  const { data: order, error, loading, refresh } = useQuery(Q.order(id), { staleTime: 0 });

  const done = (o?: Order) => {
    // оплата долга из «Финансов» — возвращаемся туда же
    if (back === '1') {
      invalidate('summary:');
      if (router.canGoBack()) router.back();
      else router.replace('/finance');
      return;
    }
    const ord = o ?? order;
    router.replace({
      pathname: '/order-success',
      params: { id, number: String(ord?.number ?? ''), date: date ?? ord?.deliveryDate, cafe, time, method: ord?.paymentMethod ?? 'QR', paid: o?.paymentClaimedAt ? '1' : '' },
    });
  };

  return (
    <View style={{ flex: 1, backgroundColor: colors.oatMilk }}>
      <Header title={order ? `Оплата · №${order.number}` : 'Оплата'} onBack={() => done()} />
      {loading || !order ? (
        error ? (
          <ErrorState message={error} onRetry={refresh} />
        ) : (
          <View style={{ padding: space.lg }}>
            <Skeleton style={{ height: 360, borderRadius: radius.xl }} />
          </View>
        )
      ) : (
        <Screen contentStyle={{ padding: space.lg, gap: space.lg }}>
          <View style={{ gap: space.xs }}>
            <T v="display" style={{ fontSize: 28, lineHeight: 34 }}>
              Оплатите {money(order.total - (order.paidAmount ?? 0))}
            </T>
            <T v="body" color={colors.textMuted}>
              Сумма уже в QR — в MBank, О!Деньги, Optima и других банках останется только нажать «Оплатить». Затем отправьте чек.
            </T>
          </View>
          <PaymentBody
            order={order}
            onChanged={(o) => {
              if (o.paymentClaimedAt || o.paidAt) done(o);
            }}
          />
        </Screen>
      )}
      <BottomBar>
        <Button title={back === '1' ? 'Назад' : 'Оплачу позже'} kind="ghost" onPress={() => done()} />
      </BottomBar>
    </View>
  );
}
