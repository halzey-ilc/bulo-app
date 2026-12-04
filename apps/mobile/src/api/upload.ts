import { Platform } from 'react-native';
import { API_URL, ApiError, getToken } from './client';

export interface PickedImage {
  uri: string;
  mimeType?: string | null;
  fileName?: string | null;
  /** В вебе ImagePicker отдаёт File */
  file?: Blob | null;
}

const UPLOAD_TIMEOUT = 60_000;

/**
 * Отправка картинки (multipart, поле file) и дополнительных полей формы.
 * Через XMLHttpRequest, а не fetch: в Expo 58 fetch на телефоне не умеет файл вида { uri, name, type }
 * и падает с «Network request failed» — так ломалась отправка чека. XHR ещё и даёт прогресс.
 */
export function uploadImage<T>(path: string, img: PickedImage, fields: Record<string, string> = {}, onProgress?: (p: number) => void): Promise<T> {
  return new Promise((resolve, reject) => {
    const form = new FormData();
    const type = normalizeType(img);
    const ext = type.includes('png') ? 'png' : type.includes('webp') ? 'webp' : type.includes('hei') ? 'heic' : 'jpg';
    const name = img.fileName || `photo.${ext}`;
    for (const [k, v] of Object.entries(fields)) form.append(k, v);
    if (Platform.OS === 'web') {
      const finish = (blob: Blob) => {
        form.append('file', blob, name);
        send();
      };
      if (img.file) finish(img.file);
      else
        fetch(img.uri)
          .then((r) => r.blob())
          .then(finish)
          .catch(() => reject(new ApiError('Не удалось прочитать фото', 0)));
    } else {
      form.append('file', { uri: img.uri, name, type } as unknown as Blob);
      send();
    }

    function send() {
      const xhr = new XMLHttpRequest();
      xhr.open('POST', `${API_URL}${path}`);
      xhr.timeout = UPLOAD_TIMEOUT;
      const token = getToken();
      if (token) xhr.setRequestHeader('Authorization', `Bearer ${token}`);
      xhr.setRequestHeader('Accept', 'application/json');
      xhr.upload.onprogress = (e) => {
        if (e.lengthComputable) onProgress?.(e.loaded / e.total);
      };
      xhr.onload = () => {
        let body: any = null;
        try {
          body = JSON.parse(xhr.responseText);
        } catch {}
        if (xhr.status >= 200 && xhr.status < 300) resolve(body as T);
        else {
          const m = body?.message;
          const msg = Array.isArray(m) ? m.join('\n') : typeof m === 'string' && m ? m : xhr.status === 413 ? 'Фото слишком большое' : 'Не удалось отправить фото';
          reject(new ApiError(msg, xhr.status, body));
        }
      };
      xhr.onerror = () => reject(new ApiError('Нет связи с сервером. Проверьте интернет', 0));
      xhr.ontimeout = () => reject(new ApiError('Фото отправляется слишком долго. Проверьте интернет и попробуйте ещё раз', 0));
      xhr.send(form);
    }
  });
}

/** Тип файла: у скриншотов на Android mimeType бывает пустым или «image/jpg» — сервер такой не примет. */
function normalizeType(img: PickedImage): string {
  const t = (img.mimeType || '').toLowerCase();
  if (t === 'image/jpg') return 'image/jpeg';
  if (t.startsWith('image/')) return t;
  const u = (img.fileName || img.uri).toLowerCase();
  if (u.endsWith('.png')) return 'image/png';
  if (u.endsWith('.webp')) return 'image/webp';
  if (u.endsWith('.heic') || u.endsWith('.heif')) return 'image/heic';
  return 'image/jpeg';
}
