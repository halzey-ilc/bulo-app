// Дополняет app.json. Ключ Firebase (google-services.json) не хранится в git:
// в облачной сборке EAS он приходит из переменной-файла GOOGLE_SERVICES_JSON, локально — из файла рядом.
// Без ключа приложение собирается, но push-уведомления на Android не работают.
const { existsSync } = require('node:fs');

module.exports = ({ config }) => {
  const file = process.env.GOOGLE_SERVICES_JSON || (existsSync('./google-services.json') ? './google-services.json' : null);
  const android = { ...config.android };
  if (file) android.googleServicesFile = file;
  else delete android.googleServicesFile;
  return { ...config, android };
};
