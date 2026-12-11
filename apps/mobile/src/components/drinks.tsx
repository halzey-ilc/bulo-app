import React, { useMemo, useState } from 'react';
import { ScrollView, StyleSheet, View } from 'react-native';
import { router } from 'expo-router';
import type { Category, Product } from '../api';
import { money } from '../lib/format';
import { colors, fonts, radius, space } from '../theme';
import { Sheet } from './admin/kit';
import { Icon } from './Icon';
import { ProductImage } from './product';
import { T, Touchable } from './ui';

/** Раздел меню кофейни, где лежат напитки. */
export const DRINKS_SECTION = 'Бар';

export const isDrinkCategory = (c: Pick<Category, 'section'>) => c.section === DRINKS_SECTION;

/**
 * Плитка «Напитки» на главной: все жидкое одним касанием — открывает шторку
 * с авторскими чаями, кофе, матчей, лимонадами и т.д.
 */
export function DrinksTile({ categories, products }: { categories: Category[]; products: Product[] }) {
  const [open, setOpen] = useState(false);
  const drinkCats = useMemo(() => categories.filter(isDrinkCategory).sort((a, b) => a.sortOrder - b.sortOrder), [categories]);
  const ids = useMemo(() => new Set(drinkCats.map((c) => c.id)), [drinkCats]);
  const drinks = useMemo(() => products.filter((p) => ids.has(p.categoryId)), [products, ids]);
  if (!drinkCats.length) return null;
  const count = drinks.length || drinkCats.reduce((a, c) => a + (c._count?.products ?? 0), 0);
  return (
    <>
      <Touchable onPress={() => setOpen(true)} style={styles.tile} scaleTo={0.97} haptic>
        <View style={styles.tileIcon}>
          <Icon name="coffee" size={26} color={colors.white} strokeWidth={2} />
        </View>
        <View style={{ flex: 1, gap: 2 }}>
          <T v="h3" color={colors.white}>
            Напитки
          </T>
          <T v="small" color="rgba(255,255,255,0.85)" numberOfLines={1}>
            {drinkCats
              .slice(0, 4)
              .map((c) => c.name.toLowerCase())
              .join(', ')}
            {drinkCats.length > 4 ? '…' : ''}
          </T>
        </View>
        <View style={styles.tileCount}>
          <T v="small" color={colors.mango} style={{ fontFamily: fonts.extrabold }}>
            {count}
          </T>
        </View>
        <Icon name="chevronRight" size={18} color={colors.white} />
      </Touchable>
      <DrinksSheet visible={open} onClose={() => setOpen(false)} categories={drinkCats} products={drinks} />
    </>
  );
}

/** Шторка со всеми напитками по разделам; касание напитка — его карточка. */
function DrinksSheet({
  visible,
  onClose,
  categories,
  products,
}: {
  visible: boolean;
  onClose: () => void;
  categories: Category[];
  products: Product[];
}) {
  const [active, setActive] = useState<string | null>(null);
  const groups = useMemo(
    () =>
      categories
        .map((c) => ({ cat: c, items: products.filter((p) => p.categoryId === c.id).sort((a, b) => a.name.localeCompare(b.name, 'ru')) }))
        .filter((g) => g.items.length > 0),
    [categories, products],
  );
  const shown = active ? groups.filter((g) => g.cat.id === active) : groups;

  const openProduct = (p: Product) => {
    onClose();
    // шторка закрывается анимацией — переход чуть позже, чтобы не мигало
    setTimeout(() => router.push(`/product/${p.id}`), 180);
  };

  return (
    <Sheet visible={visible} onClose={onClose} title="Напитки" subtitle={`${products.length} позиций · выберите, чтобы посмотреть подробнее`}>
      <ScrollView horizontal showsHorizontalScrollIndicator={false} contentContainerStyle={{ gap: space.sm, paddingBottom: space.md }}>
        <Chip label="Все" active={!active} onPress={() => setActive(null)} />
        {groups.map((g) => (
          <Chip key={g.cat.id} label={g.cat.name} active={active === g.cat.id} onPress={() => setActive(g.cat.id)} />
        ))}
      </ScrollView>
      {groups.length === 0 ? (
        <T v="body" color={colors.textMuted} style={{ paddingVertical: space.lg }}>
          В этом филиале напитков пока нет в меню.
        </T>
      ) : (
        <View style={{ gap: space.lg }}>
          {shown.map((g) => (
            <View key={g.cat.id} style={{ gap: space.xs }}>
              <T v="caption" color={colors.textMuted} style={{ letterSpacing: 0.8 }}>
                {g.cat.name.toUpperCase()} · {g.items.length}
              </T>
              <View style={styles.list}>
                {g.items.map((p, i) => (
                  <Touchable key={p.id} onPress={() => openProduct(p)} style={[styles.row, i > 0 && styles.rowBorder]} scaleTo={0.99}>
                    <ProductImage photoUrl={p.photoUrl} category={g.cat.name} seed={p.id} style={{ width: 48, height: 48 }} iconSize={22} rounded={12} />
                    <View style={{ flex: 1, gap: 2 }}>
                      <T v="bodyStrong" numberOfLines={2}>
                        {p.name}
                      </T>
                      {p.isNew && (
                        <T v="small" color={colors.mango} style={{ fontFamily: fonts.bold }}>
                          Новинка
                        </T>
                      )}
                    </View>
                    {p.price != null && !p.pricesHidden && (
                      <T v="bodyStrong" style={{ fontFamily: fonts.extrabold }}>
                        {money(p.price)}
                      </T>
                    )}
                    <Icon name="chevronRight" size={16} color={colors.textSoft} />
                  </Touchable>
                ))}
              </View>
            </View>
          ))}
        </View>
      )}
    </Sheet>
  );
}

function Chip({ label, active, onPress }: { label: string; active: boolean; onPress: () => void }) {
  return (
    <Touchable onPress={onPress} style={[styles.chip, active && { backgroundColor: colors.cambodia }]} scaleTo={0.95}>
      <T v="small" color={active ? colors.oatMilk : colors.text} style={{ fontFamily: fonts.bold }}>
        {label}
      </T>
    </Touchable>
  );
}

const styles = StyleSheet.create({
  tile: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: space.md,
    backgroundColor: colors.mango,
    borderRadius: radius.xl,
    padding: space.lg,
  },
  tileIcon: { width: 48, height: 48, borderRadius: 16, backgroundColor: 'rgba(255,255,255,0.2)', alignItems: 'center', justifyContent: 'center' },
  tileCount: { minWidth: 32, paddingHorizontal: 8, paddingVertical: 4, borderRadius: radius.pill, backgroundColor: colors.white, alignItems: 'center' },
  chip: { paddingHorizontal: 14, paddingVertical: 8, borderRadius: radius.pill, backgroundColor: colors.oatMilk },
  list: { backgroundColor: colors.white, borderRadius: radius.lg, overflow: 'hidden', borderWidth: 1, borderColor: colors.oatMilk },
  row: { flexDirection: 'row', alignItems: 'center', gap: space.md, paddingHorizontal: space.md, paddingVertical: 10 },
  rowBorder: { borderTopWidth: 1, borderTopColor: colors.oatMilk },
});
