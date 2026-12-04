import type { Metadata } from 'next';
import { LegalPage, OWNER } from '../privacy/legal';

export const metadata: Metadata = { title: 'BULO — удаление аккаунта' };

/** Страница удаления аккаунта: Google Play требует ссылку, по которой можно попросить удаление без приложения. */
export default function DeleteAccountPage() {
  return (
    <LegalPage title="Как удалить аккаунт BULO">
      <section>
        <h2>В приложении (сразу)</h2>
        <ul>
          <li>Откройте приложение BULO и войдите.</li>
          <li>Перейдите в «Профиль» → «Удалить аккаунт» и подтвердите.</li>
        </ul>
      </section>

      <section>
        <h2>Без приложения</h2>
        <p>
          Напишите на <a href={`mailto:${OWNER.email}?subject=Удалить аккаунт BULO`}>{OWNER.email}</a> с темой «Удалить аккаунт» и
          укажите номер телефона аккаунта. Мы удалим аккаунт в течение 7 дней и ответим на письмо.
        </p>
      </section>

      <section>
        <h2>Что удаляется</h2>
        <ul>
          <li>Имя, номер телефона, логин и пароль, токены уведомлений — сразу и навсегда. Войти в удалённый аккаунт нельзя.</li>
          <li>
            Сведения о прошлых заказах и оплатах остаются без имени и телефона — их требует хранить закон о бухгалтерском учёте.
          </li>
        </ul>
      </section>
    </LegalPage>
  );
}
