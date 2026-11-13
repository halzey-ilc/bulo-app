import { Platform } from 'react-native';
import * as Location from 'expo-location';
import * as TaskManager from 'expo-task-manager';
import { Courier } from '../api';
import { colors } from '../theme';

/**
 * Геопозиция курьера в фоне — как в такси: точки уходят на сервер, даже когда телефон заблокирован
 * или открыто другое приложение. На Android это служба с постоянным уведомлением «Идёт доставка».
 * Задачу нужно объявить при запуске приложения — модуль импортируется в app/_layout.tsx.
 */
export const COURIER_TASK = 'bulo-courier-location';
/** Не чаще раза в 8 секунд — и из фона, и из открытого приложения (общий счётчик). */
const MIN_GAP = 8_000;
let lastSentAt = 0;

/** Отправить точку, если с прошлой прошло достаточно времени. Возвращает, ушла ли точка. */
export async function sendFix(l: { lat: number; lng: number; accuracy?: number | null; heading?: number | null; speed?: number | null; at: number }, force = false) {
  if (!force && l.at - lastSentAt < MIN_GAP) return false;
  const prev = lastSentAt;
  lastSentAt = l.at;
  try {
    await Courier.location({
      lat: l.lat,
      lng: l.lng,
      ...(l.accuracy != null ? { accuracy: Math.round(l.accuracy) } : {}),
      ...(l.heading != null && l.heading >= 0 ? { heading: l.heading } : {}),
      ...(l.speed != null && l.speed >= 0 ? { speed: l.speed } : {}),
    });
    return true;
  } catch {
    // нет связи — следующая точка уйдёт сразу
    lastSentAt = prev === 0 ? 0 : Math.min(prev, l.at - MIN_GAP);
    return false;
  }
}

const supported = Platform.OS === 'android' || Platform.OS === 'ios';

if (supported && !TaskManager.isTaskDefined(COURIER_TASK)) {
  TaskManager.defineTask<{ locations?: Location.LocationObject[] }>(COURIER_TASK, async ({ data, error }) => {
    if (error || !data?.locations?.length) return;
    const l = data.locations[data.locations.length - 1];
    await sendFix({
      lat: l.coords.latitude,
      lng: l.coords.longitude,
      accuracy: l.coords.accuracy,
      heading: l.coords.heading,
      speed: l.coords.speed,
      at: l.timestamp || Date.now(),
    });
  });
}

/**
 * Включить фоновую передачу. 'on' — работает в фоне; 'foreground' — курьер не разрешил «Всегда»,
 * точки идут, только пока приложение открыто.
 */
export async function startBackgroundTracking(): Promise<'on' | 'foreground'> {
  if (!supported) return 'foreground';
  try {
    let bg = await Location.getBackgroundPermissionsAsync();
    if (!bg.granted && bg.canAskAgain) bg = await Location.requestBackgroundPermissionsAsync();
    if (!bg.granted) return 'foreground';
    if (await Location.hasStartedLocationUpdatesAsync(COURIER_TASK)) return 'on';
    await Location.startLocationUpdatesAsync(COURIER_TASK, {
      accuracy: Location.Accuracy.High,
      timeInterval: 10_000,
      distanceInterval: 15,
      deferredUpdatesInterval: 10_000,
      pausesUpdatesAutomatically: false,
      activityType: Location.ActivityType.AutomotiveNavigation,
      showsBackgroundLocationIndicator: true,
      foregroundService: {
        notificationTitle: 'BULO: вы на линии',
        notificationBody: 'Получатели видят, где их заказ',
        notificationColor: colors.primary,
        killServiceOnDestroy: false,
      },
    });
    return 'on';
  } catch {
    return 'foreground';
  }
}

/** Сход с линии или выход из аккаунта — фоновая передача останавливается. */
export async function stopBackgroundTracking() {
  if (!supported) return;
  try {
    if (await Location.hasStartedLocationUpdatesAsync(COURIER_TASK)) await Location.stopLocationUpdatesAsync(COURIER_TASK);
  } catch {
    // задача не запущена
  }
  lastSentAt = 0;
}
