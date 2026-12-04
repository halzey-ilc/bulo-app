import { Platform } from 'react-native';
import type { ProductionSheet } from '../api';
import type { Invoice } from '../api/admin';
import { toast } from '../store/ui';

/**
 * Печать документов (накладные). На сайте — системное окно печати браузера
 * (можно на принтер или «Сохранить как PDF»). Шаблоны — A4, чёрно-белые, с подписями.
 */

const esc = (s: unknown) =>
  String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);

const num = (n: number) => {
  const r = Math.round(n * 1000) / 1000;
  return String(r).replace('.', ',');
};
const sum = (n: number) =>
  (Math.round(n * 100) / 100)
    .toFixed(2)
    .replace('.', ',')
    .replace(/\B(?=(\d{3})+(?!\d))/g, ' ')
    .replace(/,00$/, '');
const ruDate = (iso: string) => iso.slice(0, 10).split('-').reverse().join('.');

const CSS = `
  @page { size: A4; margin: 12mm 12mm 14mm; }
  * { box-sizing: border-box; }
  body { font-family: Arial, Helvetica, sans-serif; font-size: 12px; color: #000; margin: 0; }
  .doc { page-break-after: always; break-after: page; }
  .doc:last-child { page-break-after: auto; break-after: auto; }
  .top { display: flex; justify-content: space-between; align-items: flex-start; border-bottom: 2px solid #000; padding-bottom: 6px; margin-bottom: 10px; }
  .brand { font-size: 22px; font-weight: 800; letter-spacing: 1px; }
  .brand small { display: block; font-size: 10px; font-weight: 400; letter-spacing: 0; color: #444; }
  h1 { font-size: 17px; margin: 0 0 2px; }
  .muted { color: #444; }
  .meta { margin: 8px 0 10px; line-height: 1.55; }
  .meta b { display: inline-block; min-width: 120px; font-weight: 700; }
  table { width: 100%; border-collapse: collapse; margin-top: 6px; }
  th, td { border: 1px solid #000; padding: 4px 6px; vertical-align: top; }
  th { background: #eee; font-weight: 700; text-align: left; -webkit-print-color-adjust: exact; print-color-adjust: exact; }
  td.n, th.n { text-align: right; white-space: nowrap; }
  td.c, th.c { text-align: center; width: 28px; }
  td.chk { width: 46px; }
  tr.area td { background: #f3f3f3; font-weight: 700; -webkit-print-color-adjust: exact; print-color-adjust: exact; }
  tr.total td { font-weight: 700; }
  .words { margin-top: 6px; }
  .sign { display: flex; gap: 28px; margin-top: 26px; }
  .sign div { flex: 1; }
  .line { border-bottom: 1px solid #000; height: 22px; margin-bottom: 3px; }
  .note { margin-top: 10px; padding: 6px 8px; border: 1px dashed #000; }
  .stamp { margin-top: 14px; font-size: 11px; color: #444; }
  .supp { display: inline-block; border: 2px solid #000; padding: 1px 6px; font-weight: 800; margin-left: 6px; }
`;

function head(title: string, right: string) {
  return `<div class="top"><div class="brand">BULO<small>Taste at Your Pace · выпечка</small></div><div style="text-align:right">${right}</div></div><h1>${title}</h1>`;
}

function signs(a: string, b: string) {
  return `<div class="sign"><div><div class="line"></div>${esc(a)} (подпись, ФИО)</div><div><div class="line"></div>${esc(b)} (подпись, ФИО)</div></div>`;
}

/** Сводная накладная для цеха: что испечь по участкам + список заказов. */
export function sheetHtml(s: ProductionSheet) {
  const rows = s.groups
    .map(
      (g) =>
        `<tr class="area"><td colspan="5">${esc(g.area)}</td></tr>` +
        g.items
          .map((i, k) => `<tr><td class="c">${k + 1}</td><td>${esc(i.name)}</td><td>${esc(i.unit)}</td><td class="n">${num(i.qty)}</td><td class="chk"></td></tr>`)
          .join(''),
    )
    .join('');
  const totalQty = s.groups.reduce((a, g) => a + g.items.reduce((b, i) => b + (i.unit === 'шт' ? i.qty : 0), 0), 0);
  const orders = s.orders.map((o) => `<tr><td>№${o.number}</td><td>${esc(o.partner)}</td><td>${esc(o.deliveryAddress ?? '')}</td></tr>`).join('');
  return `<section class="doc">
    ${head(`Сводная накладная на производство №${s.number}${s.isSupplement ? '<span class="supp">ДОЗАКАЗ</span>' : ''}`, `Дата производства<br><b style="font-size:15px">${ruDate(s.date)}</b>`)}
    <div class="meta"><b>Заказов:</b> ${s.orders.length}${totalQty ? ` &nbsp; <b style="min-width:0">Всего штук:</b> ${num(totalQty)}` : ''}</div>
    <table><thead><tr><th class="c">№</th><th>Продукция</th><th style="width:50px">Ед.</th><th class="n" style="width:80px">Кол-во</th><th style="width:46px">✓</th></tr></thead><tbody>${rows}</tbody></table>
    <h3 style="margin:14px 0 4px;font-size:13px">Заказы в накладной</h3>
    <table><thead><tr><th style="width:60px">Заказ</th><th>Клиент</th><th>Адрес доставки</th></tr></thead><tbody>${orders}</tbody></table>
    ${signs('Выдал (менеджер)', 'Принял (цех)')}
    <div class="stamp">Сформировано в приложении BULO · ${new Date().toLocaleString('ru-RU')}</div>
  </section>`;
}

/** Накладная на отгрузку одному клиенту: товары, цены, итог, подписи «Отпустил / Получил». */
export function invoiceHtml(inv: Invoice) {
  const itemsSum = inv.items.reduce((a, i) => a + i.sum, 0);
  const delivery = Math.round((inv.total - itemsSum) * 100) / 100;
  const rows = inv.items
    .map(
      (i, k) =>
        `<tr><td class="c">${k + 1}</td><td>${esc(i.name)}</td><td>${esc(i.unit)}</td><td class="n">${num(i.qty)}</td><td class="n">${sum(i.price)}</td><td class="n">${sum(i.sum)}</td></tr>`,
    )
    .join('');
  const deliveryRow =
    delivery > 0 ? `<tr><td class="c">${inv.items.length + 1}</td><td>Доставка</td><td>усл.</td><td class="n">1</td><td class="n">${sum(delivery)}</td><td class="n">${sum(delivery)}</td></tr>` : '';
  const p = inv.partner;
  return `<section class="doc">
    ${head(`Накладная на отгрузку №${inv.number}`, `от <b style="font-size:15px">${ruDate(inv.date)}</b>`)}
    <div class="meta">
      <div><b>Поставщик:</b> BULO</div>
      <div><b>Покупатель:</b> ${esc(p.name)}${p.inn ? `, ИНН ${esc(p.inn)}` : ''}</div>
      <div><b>Адрес доставки:</b> ${esc(inv.deliveryAddress)}</div>
      ${p.contactName || p.phone ? `<div><b>Контакт:</b> ${esc([p.contactName, p.phone].filter(Boolean).join(', '))}</div>` : ''}
    </div>
    <table><thead><tr><th class="c">№</th><th>Товар</th><th style="width:50px">Ед.</th><th class="n" style="width:70px">Кол-во</th><th class="n" style="width:80px">Цена</th><th class="n" style="width:95px">Сумма</th></tr></thead>
    <tbody>${rows}${deliveryRow}<tr class="total"><td colspan="5" class="n">Итого, сом</td><td class="n">${sum(inv.total)}</td></tr></tbody></table>
    <div class="words">Всего наименований ${inv.items.length}, на сумму <b>${sum(inv.total)} сом</b></div>
    ${inv.comment ? `<div class="note"><b>Комментарий:</b> ${esc(inv.comment)}</div>` : ''}
    ${signs('Отпустил', 'Получил')}
    <div class="stamp">Сформировано в приложении BULO · ${new Date().toLocaleString('ru-RU')}</div>
  </section>`;
}

export function printDocs(title: string, sections: string[]) {
  if (!sections.length) {
    toast.error('Нечего печатать');
    return;
  }
  const html = `<!doctype html><html lang="ru"><head><meta charset="utf-8"><title>${esc(title)}</title><style>${CSS}</style></head><body>${sections.join('')}</body></html>`;
  if (Platform.OS !== 'web') {
    toast.error('Печать доступна на сайте — откройте приложение в браузере на компьютере');
    return;
  }
  // Скрытый iframe: печатается только документ, без интерфейса приложения.
  const frame = document.createElement('iframe');
  frame.style.cssText = 'position:fixed;right:0;bottom:0;width:0;height:0;border:0;';
  document.body.appendChild(frame);
  const doc = frame.contentDocument!;
  doc.open();
  doc.write(html);
  doc.close();
  setTimeout(() => {
    frame.contentWindow?.focus();
    frame.contentWindow?.print();
    setTimeout(() => frame.remove(), 60_000);
  }, 250);
}
