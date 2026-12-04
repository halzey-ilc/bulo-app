import { api } from './client';
import { uploadImage } from './upload';
import type {
  Address,
  AuthResponse,
  Branch,
  Category,
  CourierRoute,
  GeoHit,
  Info,
  Loyalty,
  Notification,
  Order,
  OrderRules,
  OtpResponse,
  PartnerDebt,
  PaymentInfo,
  PaymentMethod,
  PickupSlots,
  Product,
  ProductionSheet,
  ProductionSummary,
  StoryItem,
  Tracking,
  User,
} from './types';
import type { OrderStatus } from '../shared';

export * from './client';
export * from './types';

const qs = (o: Record<string, string | number | undefined | null | false>) => {
  const p = Object.entries(o)
    .filter(([, v]) => v !== undefined && v !== null && v !== '' && v !== false)
    .map(([k, v]) => `${k}=${encodeURIComponent(String(v))}`);
  return p.length ? `?${p.join('&')}` : '';
};

export const Auth = {
  requestOtp: (phone: string, purpose: 'LOGIN' | 'REGISTER' | 'CHANGE_PHONE') =>
    api.post<OtpResponse>('/auth/otp', { phone, purpose }),
  /** Вход по коду; name — для нового гостя (аккаунт создаётся сразу) */
  loginOtp: (phone: string, code: string, name?: string) =>
    api.post<AuthResponse>('/auth/login/otp', { phone, code, name: name?.trim() || undefined }),
  loginPassword: (login: string, password: string) => api.post<AuthResponse>('/auth/login', { login, password }),
  register: (dto: {
    phone: string;
    code: string;
    partnerName: string;
    inn?: string;
    contactName: string;
    email?: string;
    address: string;
  }) => api.post<AuthResponse>('/auth/register', dto),
  me: () => api.get<User>('/auth/me'),
  updateMe: (dto: { name?: string; email?: string }) => api.patch<User>('/auth/me', dto),
  changePhone: (phone: string, code: string) => api.post<User>('/auth/me/phone', { phone, code }),
  pushToken: (token: string, platform: string) => api.post('/auth/push-token', { token, platform }),
  /** Удалить свой аккаунт */
  deleteMe: () => api.del<{ ok: true }>('/auth/me'),
};

export const Catalog = {
  categories: (branchId?: string | null) => api.get<Category[]>(`/catalog/categories${qs({ branchId })}`),
  products: (q: { categoryId?: string; search?: string; isNew?: boolean; branchId?: string | null } = {}) =>
    api.get<Product[]>(
      `/catalog/products${qs({ categoryId: q.categoryId, search: q.search, isNew: q.isNew ? 'true' : undefined, branchId: q.branchId })}`,
    ),
  product: (id: string, branchId?: string | null) => api.get<Product>(`/catalog/products/${id}${qs({ branchId })}`),
  info: () => api.get<Info>('/info'),
  branches: () => api.get<Branch[]>('/branches'),
  slots: (branchId: string) => api.get<PickupSlots>(`/branches/${branchId}/slots`),
  stories: () => api.get<StoryItem[]>('/stories'),
};

export const Orders = {
  rules: () => api.get<OrderRules>('/orders/rules'),
  list: (status?: OrderStatus[]) => api.get<Order[]>(`/orders${qs({ status: status?.join(',') })}`),
  get: (id: string) => api.get<Order>(`/orders/${id}`),
  create: (dto: {
    deliveryDate?: string;
    addressId?: string;
    comment?: string;
    paymentMethod?: PaymentMethod;
    branchId?: string;
    pickupAt?: string;
    items: { productId: string; qty: number }[];
  }) => api.post<Order>('/orders', dto),
  setStatus: (
    id: string,
    status: OrderStatus,
    extra: { comment?: string; receivedBy?: string; cashReceived?: boolean } = {},
  ) => api.post<Order>(`/orders/${id}/status`, { status, ...extra }),
  /** Отметить, что деньги получены (наличные при выдаче/доставке). */
  markPaid: (id: string, extra: { paymentMethod?: string; comment?: string; amount?: number } = {}) => api.post<Order>(`/orders/${id}/payment`, extra),
  setFreeDelivery: (id: string, free: boolean) => api.post<Order>(`/orders/${id}/free-delivery`, { free }),
  /** Нехватка в цеху: уменьшить позицию (0 — убрать) */
  shortage: (id: string, productId: string, qty: number, reason?: string) =>
    api.post<Order>(`/orders/${id}/shortage`, { productId, qty, reason }),
  debt: (partnerId?: string) => api.get<PartnerDebt>(`/orders/debt${partnerId ? `?partnerId=${encodeURIComponent(partnerId)}` : ''}`),
  /** Кабинет партнёра: долг, месяц, 6 месяцев, топ товаров, ближайшие поставки */
  summary: (partnerId?: string) => api.get<PartnerSummary>(`/orders/summary${partnerId ? `?partnerId=${encodeURIComponent(partnerId)}` : ''}`),
  /** Подтвердить заказ после оплаты (админ, менеджер; бронь кофейни — ещё и кассир). */
  /** Менеджер принимает заказ после 20:00 — товар резервируется */
  accept: (id: string) => api.post<Order>(`/orders/${id}/accept`),
  setPaymentMethod: (id: string, paymentMethod: PaymentMethod) => api.post<Order>(`/orders/${id}/payment-method`, { paymentMethod }),
  confirm: (id: string, dto: { paymentMethod?: PaymentMethod; paid?: boolean; comment?: string; amount?: number } = {}) =>
    api.post<Order>(`/orders/${id}/confirm`, dto),
  payment: (id: string) => api.get<PaymentInfo>(`/orders/${id}/payment`),
  /** «Я оплатил» — только с чеком или скриншотом перевода */
  claimPaid: (id: string, receipt: { uri: string; mimeType?: string | null; fileName?: string | null; file?: Blob | null }) =>
    uploadImage<Order>(`/orders/${id}/paid`, receipt),
  /** Сотрудник: оплата по чеку не найдена */
  rejectPayment: (id: string, reason: string) => api.post<Order>(`/orders/${id}/payment/reject`, { reason }),
  loyalty: () => api.get<Loyalty>('/orders/loyalty'),
  tracking: (id: string) => api.get<Tracking>(`/orders/${id}/tracking`),
};

export const Courier = {
  route: () => api.get<CourierRoute>('/courier/route'),
  shift: (on: boolean) => api.post<{ onShift: boolean }>('/courier/shift', { on }),
  location: (p: { lat: number; lng: number; accuracy?: number; heading?: number; speed?: number }) =>
    api.post('/courier/location', p),
  arrived: (orderId: string) => api.post(`/courier/orders/${orderId}/arrived`),
};

export type AddressDto = {
  address: string;
  label?: string;
  isDefault?: boolean;
  lat?: number | null;
  lng?: number | null;
  entrance?: string | null;
};

export const Addresses = {
  list: () => api.get<Address[]>('/me/addresses'),
  create: (dto: AddressDto) => api.post<Address>('/me/addresses', dto),
  update: (id: string, dto: AddressDto) =>
    api.patch<Address>(`/me/addresses/${id}`, dto),
  remove: (id: string) => api.del(`/me/addresses/${id}`),
};

export const Geo = {
  suggest: (q: string, near?: { lat: number; lng: number } | null) =>
    api.get<GeoHit[]>(`/geo/suggest${qs({ q, lat: near?.lat, lng: near?.lng })}`),
  reverse: (p: { lat: number; lng: number }) => api.get<GeoHit | null>(`/geo/reverse${qs({ lat: p.lat, lng: p.lng })}`),
};

export const Notifications = {
  list: () => api.get<{ items: Notification[]; unread: number }>('/notifications'),
  readAll: () => api.post('/notifications/read'),
};

export const Production = {
  summary: (date: string) => api.get<ProductionSummary>(`/production/summary${qs({ date })}`),
  createSheet: (date: string) => api.post<ProductionSheet>('/production/sheets', { date }),
  sheet: (id: string) => api.get<ProductionSheet>(`/production/sheets/${id}`),
  /** Выпуск цеха на дату: выпуск, резерв партнёров, остаток */
  output: (date: string) => api.get<OutputDay>(`/production/output${qs({ date })}`),
  setOutput: (date: string, productId: string, qty: number) =>
    api.put<OutputStock>('/production/output', { date, productId, qty }),
  postOutput: (date: string) => api.post<{ posted: number; documentId: string }>('/production/output/post', { date }),
  /** Нехватка ингредиентов на дату и затронутые заказы */
  issues: (date: string) => api.get<ProductionIssue[]>(`/production/issues${qs({ date })}`),
  reportIssue: (dto: { date: string; productId: string; note: string; canMake?: number }) => api.post<{ id: string }>('/production/issues', dto),
  resolveIssue: (id: string, resolution: string) => api.post(`/production/issues/${id}/resolve`, { resolution }),
};

export interface PartnerSummary {
  today: string;
  debt: PartnerDebt;
  /** Заказы, которые ждут одобрения менеджера */
  awaitingApproval: number;
  month: {
    month: string;
    total: number;
    orders: number;
    avgCheck: number;
    paid: number;
    delivery: number;
    prevTotal: number;
    change: number | null;
  };
  byMonth: { month: string; total: number; orders: number }[];
  topProducts: { productId: string; name: string; unit: string; qty: number; sum: number; photoUrl: string | null; orders: number }[];
  upcoming: {
    date: string;
    orders: number;
    total: number;
    items: { id: string; number: number; status: OrderStatus; total: number; paid: boolean; paymentMethod: string | null }[];
  }[];
}

export interface ProductionIssue {
  id: string;
  date: string;
  productId: string;
  product: string;
  unit: string;
  note: string;
  canMake: number | null;
  createdBy: string | null;
  createdAt: string;
  resolvedAt: string | null;
  resolution: string | null;
  /** Всего заказано по затронутым заказам */
  ordered: number;
  orders: { id: string; number: number; partner: string; status: string; qty: number; unit: string }[];
}

export interface OutputStock {
  output: number;
  reserved: number;
  left: number;
}

export interface OutputItem extends OutputStock {
  productId: string;
  name: string;
  unit: string;
  multiplicity: number;
  category: string;
  photoUrl: string | null;
  unposted: number;
}

export interface OutputDay {
  date: string;
  items: OutputItem[];
  totals: { output: number; reserved: number; left: number; unposted: number };
}
