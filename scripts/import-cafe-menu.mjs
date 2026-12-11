// Загрузка меню филиала кофейни из выгрузки 1С «Наименование | Цена | Ед. изм. | Склад» (xlsx).
//
//   cd apps/api && node ../../scripts/import-cafe-menu.mjs "<файл.xlsx>" "<филиал>"          — только показать план
//   cd apps/api && node ../../scripts/import-cafe-menu.mjs "<файл.xlsx>" "<филиал>" --apply  — записать в базу
//
// Что делает:
//  - читает строки до раздела «Удаленные»; строки без цены — заголовки групп;
//  - убирает из названия хвост филиала («КЖ», «Кок-Жар») и ищет такой же товар кофейни (разделы «Бар»/«Кухня»),
//    в том числе по словарю синонимов ниже (одна и та же позиция в 1С записана по-разному);
//  - не нашёл — создаёт товар в категории кофейни по группе из файла;
//  - ставит цену в тип цен филиала. Цены других филиалов не трогает, повторный запуск безопасен.
import { createRequire } from 'node:module';
import { resolve } from 'node:path';

const require = createRequire(resolve(process.cwd(), 'package.json'));
const ExcelJS = require('exceljs');
const { PrismaClient } = require('@prisma/client');

const [file, branchName] = process.argv.slice(2);
const apply = process.argv.includes('--apply');
if (!file || !branchName) {
  console.error('Укажите файл и филиал: node ../../scripts/import-cafe-menu.mjs "<меню.xlsx>" "Кок-Жар" [--apply]');
  process.exit(1);
}

const norm = (s) =>
  String(s ?? '')
    .toLowerCase()
    .replace(/ё/g, 'е')
    .replace(/\s*\(?7 мкр\)?\s*$/i, '')
    .replace(/\s+(кж|кок-жар)\s*$/i, '')
    .replace(/\s+мл(?=[\s.,]|$)/g, '')
    .replace(/\s+/g, ' ')
    .trim();

/** Название из файла (после norm) → название товара в меню 7 мкр (после norm). */
const ALIASES = {
  'капучино 0,2 альт.': 'капучино 0,2 на альтер.',
  'капучино 0,3 альт.': 'капучино на альт большой',
  'латте 0,2 альт.': 'латте на альт 0,24',
  'чай имбирь': 'чай имбирный',
  'чай облепиха': 'чай облепиховый',
  'слойка груша': 'слойка с грушей',
  'слойка персик': 'слойка с персиком',
  'сочники с творогом': 'сочники',
  'круассан шоколад': 'круассан шоколадный',
  'круассан фисташка-малина': 'круассан фисташковый',
  'максиролл орех': 'максиролл ореховый',
  'максиролл фисташка': 'максиролл фисташковый',
  'миниролл орех': 'миниролл ореховый',
  'миниролл фисташка': 'миниролл фисташковый',
  'синнабон орех': 'синнабон ореховый',
  'синнабон фисташка': 'синнабон фисташковый',
  'синнабон яблоко': 'синнабон яблочный',
  'торт медовый': 'торт медовик',
  'торт напалеон': 'торт наполеон',
  'чизкейк манго-маракуйа': 'чизкейк манго-маракуйя',
};

/** Группа из файла → [раздел, категория кофейни] для новых товаров. */
const GROUPS = [
  [/блины/i, 'Кухня', 'Блины'],
  [/панкейк/i, 'Кухня', 'Панкейки'],
  [/печень|кукис/i, 'Кухня', 'Печенье и кукисы'],
  [/сендвич|сэндвич|панини/i, 'Кухня', 'Сэндвичи и панини'],
  [/смузи/i, 'Бар', 'Смузи'],
  [/^напитки/i, 'Бар', 'Напитки'],
  [/кофе холод/i, 'Бар', 'Холодный кофе'],
  [/айс-?ти/i, 'Бар', 'Айс-ти'],
  [/авторские чаи/i, 'Бар', 'Авторские чаи'],
  [/кофе горяч/i, 'Бар', 'Горячий кофе'],
  [/^матча/i, 'Бар', 'Матча'],
  [/не кофе/i, 'Бар', 'Какао и шоколад'],
  [/ice кофе/i, 'Бар', 'Холодный кофе'],
  [/айсти/i, 'Бар', 'Айс-ти'],
  [/добавки/i, 'Бар', 'Добавки'],
  [/лимонад/i, 'Бар', 'Лимонады'],
  [/милкшейк/i, 'Бар', 'Милкшейки'],
  [/выпечка/i, 'Кухня', 'Выпечка'],
  [/^еда/i, 'Кухня', 'Пирожки'],
  [/круассан/i, 'Кухня', 'Круассаны и шайбы'],
  [/пирог/i, 'Кухня', 'Пироги'],
  [/ролл/i, 'Кухня', 'Роллы'],
  [/синнабон/i, 'Кухня', 'Синнабоны'],
  [/торт/i, 'Кухня', 'Торты и чизкейки'],
];

/** Чистое название для нового товара: без хвоста филиала и лишних пробелов. */
const cleanName = (s) =>
  String(s)
    .replace(/\s*\(?7 мкр\)?\s*$/i, '')
    .replace(/\s+(КЖ|Кж|кж|Кок-Жар)\s*$/, '')
    .replace(/\s+/g, ' ')
    .trim();

const skipped = [];

async function readMenu(path) {
  const wb = new ExcelJS.Workbook();
  await wb.xlsx.readFile(path);
  const ws = wb.worksheets[0];
  const rows = [];
  let group = '';
  let stop = false;
  ws.eachRow((row, r) => {
    if (stop || r === 1) return;
    const v = row.values.slice(1).map((c) => (c && typeof c === 'object' && 'result' in c ? c.result : c));
    const name = typeof v[0] === 'string' ? v[0].trim() : '';
    if (!name) return;
    if (/^удален/i.test(name)) {
      stop = true;
      return;
    }
    const hasUnit = typeof v[2] === 'string' && v[2].trim() !== '';
    const price = Number(v[1]);
    if (!hasUnit && (v[1] == null || v[1] === '')) {
      group = name; // строка без единицы и цены — заголовок группы
      return;
    }
    if (!Number.isFinite(price) || v[1] == null || v[1] === '') {
      skipped.push(name); // товар без цены — в меню не ставим
      return;
    }
    if (price <= 1) return; // «Сахарный сироп 1 сом» — служебная позиция кассы
    rows.push({ name, price, unit: typeof v[2] === 'string' && v[2].trim() ? v[2].trim() : 'шт', group });
  });
  return rows;
}

const prisma = new PrismaClient();
try {
  const branch = await prisma.branch.findFirst({ where: { name: branchName } });
  if (!branch) throw new Error(`Нет филиала «${branchName}»`);
  const rows = await readMenu(file);

  const cats = await prisma.category.findMany({ where: { section: { not: null } }, include: { products: true } });
  const byName = new Map();
  for (const c of cats) for (const p of c.products) if (!byName.has(norm(p.name))) byName.set(norm(p.name), p);
  const catByName = new Map(cats.map((c) => [`${c.section}|${c.name}`, c]));

  const plan = { link: [], create: [], newCats: new Set() };
  const seen = new Set();
  for (const r of rows) {
    const key = norm(r.name);
    if (seen.has(key)) continue;
    seen.add(key);
    const found = byName.get(ALIASES[key] ?? key);
    if (found) {
      plan.link.push({ ...r, product: found });
      continue;
    }
    const g = /^чай/i.test(r.name) ? [null, 'Бар', 'Авторские чаи'] : GROUPS.find(([re]) => re.test(r.group));
    const [section, catName] = g ? [g[1], g[2]] : ['Кухня', 'Выпечка'];
    if (!catByName.has(`${section}|${catName}`)) plan.newCats.add(`${section}|${catName}`);
    plan.create.push({ ...r, section, catName, clean: cleanName(r.name) });
  }

  console.log(`Филиал: ${branch.name}. Позиций в файле: ${rows.length}`);
  console.log(`\nНайдены в меню (${plan.link.length}):`);
  for (const l of plan.link) console.log(`  ${l.name}  →  ${l.product.name}  · ${l.price} сом`);
  console.log(`\nНовые товары (${plan.create.length}):`);
  for (const c of plan.create) console.log(`  ${c.clean}  [${c.section} / ${c.catName}]  · ${c.price} сом`);
  if (plan.newCats.size) console.log(`\nНовые категории: ${[...plan.newCats].join(', ')}`);
  if (skipped.length) console.log(`\nБез цены, пропущены (${skipped.length}): ${skipped.join(', ')}`);

  if (!apply) {
    console.log('\nЭто план. Чтобы записать, добавьте --apply');
    process.exit(0);
  }

  for (const key of plan.newCats) {
    const [section, name] = key.split('|');
    const maxSort = Math.max(0, ...cats.filter((c) => c.section === section).map((c) => c.sortOrder));
    const c = await prisma.category.create({ data: { name, section, sortOrder: maxSort + 1, visible: true } });
    catByName.set(key, { ...c, products: [] });
  }
  let created = 0;
  for (const c of plan.create) {
    const cat = catByName.get(`${c.section}|${c.catName}`);
    const p = await prisma.product.create({ data: { name: c.clean, unit: c.unit, categoryId: cat.id, visible: true } });
    c.product = p;
    created++;
  }
  let priced = 0;
  for (const l of [...plan.link, ...plan.create]) {
    await prisma.price.upsert({
      where: { productId_priceTypeId: { productId: l.product.id, priceTypeId: branch.priceTypeId } },
      create: { productId: l.product.id, priceTypeId: branch.priceTypeId, price: l.price },
      update: { price: l.price },
    });
    priced++;
  }
  console.log(`\nГотово: цен ${priced}, новых товаров ${created}, новых категорий ${plan.newCats.size}`);
} finally {
  await prisma.$disconnect();
}
