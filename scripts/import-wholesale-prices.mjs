// Загрузка оптового прайса цеха из отчёта 1С «Прайс по типам цен» (xlsx) в каталог партнёров.
//
//   cd apps/api && node ../../scripts/import-wholesale-prices.mjs "<файл.xlsx>"          — только показать, что будет
//   cd apps/api && node ../../scripts/import-wholesale-prices.mjs "<файл.xlsx>" --apply  — записать в базу
//
// Что делает:
//  - читает строки «Номенклатура | Оптовая» (шапка отчёта и «Итого» пропускаются);
//  - ищет товар с таким же названием только в оптовых категориях (без раздела кофейни «Бар»/«Кухня»),
//    иначе создаёт новый в подходящей оптовой категории (по первому слову названия);
//  - ставит цену в типы цен «Оптовая» и «Базовая» (Базовая — по умолчанию для партнёров без своего типа цен);
//  - названия не меняет: по ним потом выполняется привязка к товарам 1С (ONEC_CATALOG_MODE=link).
// Повторный запуск безопасен: обновляет цены, дублей не создаёт. Демо-товары не трогает.
import { createRequire } from 'node:module';
import { resolve } from 'node:path';

const require = createRequire(resolve(process.cwd(), 'package.json'));
const ExcelJS = require('exceljs');
const { PrismaClient } = require('@prisma/client');

const file = process.argv[2];
const apply = process.argv.includes('--apply');
if (!file) {
  console.error('Укажите файл: node ../../scripts/import-wholesale-prices.mjs "<прайс.xlsx>" [--apply]');
  process.exit(1);
}

/** Оптовая категория по названию товара: [проверка, категория, производственный участок]. */
const RULES = [
  [/ пф$/i, 'Полуфабрикаты (замороженные)', 'Выпечка'],
  [/^(синнабон|минибон|миниролл|максиролл)/i, 'Синнабоны', 'Выпечка'],
  [/^круассан/i, 'Круассаны', 'Выпечка'],
  [/^(торт|чизкейк|тирамису|тарт)/i, 'Торты', 'Кондитерский цех'],
  [/^(трайфл|пирожное)/i, 'Авторские десерты', 'Кондитерский цех'],
  [/^(клаб|боул|хот-дог|ролл |салат|блины|сырники)/i, 'Сэндвичи и закуски', 'Холодный цех'],
  [/^чиабатта с (индейкой|курицей|форелью)/i, 'Сэндвичи и закуски', 'Холодный цех'],
  [/^(кукис|печенье|печенья|орешки)/i, 'Печенье и кукисы', 'Кондитерский цех'],
  [/./, 'Сладкая выпечка', 'Выпечка'],
];
const categoryFor = (name) => RULES.find(([re]) => re.test(name.replace(/\s+/g, ' ').trim()));
const norm = (s) => String(s).toLowerCase().replace(/ё/g, 'е').replace(/\s+/g, ' ').trim();

async function readPrices(path) {
  const wb = new ExcelJS.Workbook();
  await wb.xlsx.readFile(path);
  const ws = wb.worksheets[0];
  let col = 0;
  const rows = [];
  ws.eachRow((row) => {
    const v = row.values.slice(1).map((c) => (c && typeof c === 'object' && 'result' in c ? c.result : c));
    if (!col) {
      const i = v.findIndex((c) => norm(c ?? '') === 'оптовая');
      if (i >= 0 && norm(v[0] ?? '') === 'номенклатура') col = i;
      return;
    }
    const name = typeof v[0] === 'string' ? v[0].trim() : '';
    const price = Number(v[col]);
    if (!name || norm(name) === 'итого' || !Number.isFinite(price) || price <= 0) return;
    rows.push({ name, price });
  });
  if (!col) throw new Error('В файле не найдена шапка «Номенклатура | Оптовая»');
  return rows;
}

const prisma = new PrismaClient();
try {
  const rows = await readPrices(file);
  const types = await prisma.priceType.findMany({ where: { OR: [{ name: 'Оптовая' }, { isDefault: true }] } });
  const wholesale = types.find((t) => t.name === 'Оптовая');
  if (!wholesale) throw new Error('Нет типа цен «Оптовая»');
  const priceTypes = [...new Map(types.map((t) => [t.id, t])).values()];

  const cats = await prisma.category.findMany({ where: { section: null }, include: { products: true } });
  const byName = new Map();
  for (const c of cats) for (const p of c.products) byName.set(norm(p.name), p);

  const plan = { update: [], create: [], newCats: new Set() };
  for (const r of rows) {
    const found = byName.get(norm(r.name));
    if (found) plan.update.push({ ...r, product: found });
    else {
      const [, cat, area] = categoryFor(r.name);
      if (!cats.some((c) => c.name === cat)) plan.newCats.add(`${cat}|${area}`);
      plan.create.push({ ...r, cat, area });
    }
  }

  console.log(`Прайс: ${rows.length} товаров. Типы цен: ${priceTypes.map((t) => t.name).join(', ')}`);
  console.log(`Обновить цену: ${plan.update.length}${plan.update.length ? ' — ' + plan.update.map((x) => x.name).join(' | ') : ''}`);
  console.log(`Создать товаров: ${plan.create.length}`);
  const perCat = {};
  for (const x of plan.create) perCat[x.cat] = (perCat[x.cat] ?? 0) + 1;
  for (const [c, n] of Object.entries(perCat)) console.log(`  ${c}: ${n}`);
  if (plan.newCats.size) console.log(`Новые категории: ${[...plan.newCats].map((x) => x.split('|')[0]).join(', ')}`);

  if (!apply) {
    console.log('\nЭто проверка. Чтобы записать, добавьте --apply');
  } else {
    await prisma.$transaction(
      async (tx) => {
        const catId = new Map(cats.filter((c) => c.visible).map((c) => [c.name, c.id]));
        for (const c of cats) if (!catId.has(c.name)) catId.set(c.name, c.id);
        let order = (await tx.category.aggregate({ _max: { sortOrder: true } }))._max.sortOrder ?? 0;
        for (const key of plan.newCats) {
          const [name, workshopArea] = key.split('|');
          const c = await tx.category.create({ data: { name, workshopArea, sortOrder: ++order } });
          catId.set(name, c.id);
        }
        const setPrice = (productId, price) =>
          Promise.all(
            priceTypes.map((t) =>
              tx.price.upsert({
                where: { productId_priceTypeId: { productId, priceTypeId: t.id } },
                create: { productId, priceTypeId: t.id, price },
                update: { price },
              }),
            ),
          );
        for (const x of plan.update) {
          await setPrice(x.product.id, x.price);
          if (!x.product.visible) await tx.product.update({ where: { id: x.product.id }, data: { visible: true } });
        }
        let sort = 0;
        for (const x of plan.create) {
          const unit = /\b1 уп$/i.test(x.name) ? 'уп' : 'шт';
          const p = await tx.product.create({ data: { name: x.name, categoryId: catId.get(x.cat), unit, sortOrder: ++sort } });
          await setPrice(p.id, x.price);
        }
      },
      { timeout: 60_000 },
    );
    console.log('\nГОТОВО: прайс загружен');
  }
} catch (e) {
  console.error('Ошибка:', e.message);
  process.exitCode = 1;
} finally {
  await prisma.$disconnect();
}
