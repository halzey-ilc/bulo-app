/** Общие данные и оформление публичных страниц для магазинов приложений (без входа в панель). */

/** Владелец приложения и контакты — их видят Google Play и App Store. Поменять здесь, если изменятся. */
export const OWNER = {
  name: 'BULO (bulo.factory)',
  email: 'bulo.factory@gmail.com',
  city: 'г. Бишкек, Кыргызстан',
};

export const UPDATED = '26 ноября 2026 г.';

export function LegalPage({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <main className="mx-auto max-w-3xl px-4 py-10 text-[15px] leading-relaxed text-neutral-800">
      <img src="/bulo-logo.svg" alt="BULO" className="mb-6 h-10" />
      <h1 className="mb-1 text-2xl font-bold">{title}</h1>
      <p className="mb-8 text-sm text-neutral-500">Обновлено: {UPDATED}</p>
      <div className="space-y-6 [&_h2]:mb-2 [&_h2]:text-lg [&_h2]:font-semibold [&_li]:ml-5 [&_li]:list-disc [&_a]:text-orange-600 [&_a]:underline">
        {children}
      </div>
      <p className="mt-10 border-t pt-4 text-sm text-neutral-500">
        {OWNER.name}, {OWNER.city}. Связь: <a href={`mailto:${OWNER.email}`}>{OWNER.email}</a>
      </p>
    </main>
  );
}
