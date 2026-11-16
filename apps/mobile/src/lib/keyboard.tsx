import React, { useEffect, useRef, useState } from 'react';
import { Dimensions, Keyboard, KeyboardEvent, Platform, ScrollView, TextInput, View } from 'react-native';

/**
 * Клавиатура на Android. С отрисовкой «от края до края» (Expo 54+) система больше не сжимает окно,
 * и клавиатура просто перекрывает нижние поля. Здесь — общий ответ на это:
 * - KeyboardSpacer внутри нижней панели (лист, диалог, карточка на карте) подрастает ровно на ту часть,
 *   которую закрыла клавиатура, и панель поднимается над ней;
 * - useKeyboardScroll для прокручиваемых экранов: добавляет место снизу и докручивает до поля в фокусе.
 * Меряем реальное перекрытие, поэтому если окно всё же сжалось, ничего не задваивается.
 * На iOS это делают KeyboardAvoidingView и automaticallyAdjustKeyboardInsets.
 */
const ANDROID = Platform.OS === 'android';
const GAP = 16;

/** Верхний край клавиатуры в координатах экрана; null — клавиатуры нет. */
export function useKeyboardTop() {
  const [top, setTop] = useState<number | null>(null);
  useEffect(() => {
    if (!ANDROID) return;
    const show = Keyboard.addListener('keyboardDidShow', (e: KeyboardEvent) => setTop(e.endCoordinates.screenY));
    const hide = Keyboard.addListener('keyboardDidHide', () => setTop(null));
    return () => {
      show.remove();
      hide.remove();
    };
  }, []);
  return top;
}

/** Растущая прокладка в самом низу нижней панели: поднимает панель над клавиатурой (только Android). */
export function KeyboardSpacer() {
  const top = useKeyboardTop();
  const ref = useRef<React.ComponentRef<typeof View>>(null);
  const [h, setH] = useState(0);
  useEffect(() => {
    if (top == null) {
      setH(0);
      return;
    }
    // верх прокладки = низ содержимого панели; поднимаем ровно на перекрытие с клавиатурой
    requestAnimationFrame(() =>
      ref.current?.measureInWindow((_x: number, y: number) => {
        setH((cur) => Math.max(0, Math.round(cur + y - top)));
      }),
    );
  }, [top]);
  if (!ANDROID) return null;
  return <View ref={ref} style={{ height: h }} pointerEvents="none" />;
}

/**
 * Для экрана со ScrollView: возвращает отступ снизу (место под клавиатурой) и обработчики,
 * которые докручивают список так, чтобы поле в фокусе было над клавиатурой.
 */
export function useKeyboardScroll(scrollRef: React.RefObject<React.ComponentRef<typeof ScrollView> | null>) {
  const top = useKeyboardTop();
  const offset = useRef(0);
  const [pad, setPad] = useState(0);

  useEffect(() => {
    if (top == null) {
      setPad(0);
      return;
    }
    setPad(Math.max(0, Math.round(Dimensions.get('screen').height - top)));
    const t = setTimeout(() => {
      const input = TextInput.State.currentlyFocusedInput() as unknown as React.ComponentRef<typeof View> | null;
      input?.measureInWindow?.((_x: number, y: number, _w: number, h: number) => {
        const overlap = y + h + GAP - top;
        if (overlap > 0) scrollRef.current?.scrollTo({ y: offset.current + overlap, animated: true });
      });
    }, 60);
    return () => clearTimeout(t);
  }, [top, scrollRef]);

  return {
    pad,
    onScrollY: (y: number) => {
      offset.current = y;
    },
  };
}
