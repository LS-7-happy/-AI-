export class ApiError extends Error {
  constructor(
    public status: number,
    public code: string,
    message: string,
    public requestId?: string,
    public details?: any,
  ) {
    super(message);
  }
}
let csrf = '';
const retries = new Map<string, string>();
export function setCsrf(value: string) {
  csrf = value;
}
export async function api<T = any>(
  path: string,
  options: { method?: string; body?: any; etag?: string; signal?: AbortSignal; download?: string } = {},
) {
  const method = options.method || 'GET',
    transientSecret = path.startsWith('/model-connection'),
    signature = transientSecret ? '' : method + path + JSON.stringify(options.body || {});
  const headers: Record<string, string> = {};
  if (options.body !== undefined) headers['Content-Type'] = 'application/json';
  if (method !== 'GET') {
    headers['X-CSRF-Token'] = csrf;
    if (!transientSecret) {
      const key = retries.get(signature) || crypto.randomUUID();
      retries.set(signature, key);
      headers['Idempotency-Key'] = key;
    }
  }
  if (options.etag) headers['If-Match'] = options.etag;
  const response = await fetch('/api/v1' + path, {
    method,
    headers,
    credentials: 'same-origin',
    body: options.body !== undefined ? JSON.stringify(options.body) : undefined,
    signal: options.signal,
  });
  if (!response.ok) {
    const value = await response.json().catch(() => ({}));
    if (response.status < 500) retries.delete(signature);
    if (response.status === 401) window.dispatchEvent(new Event('zy-session-expired'));
    throw new ApiError(
      response.status,
      value.error?.code || 'HTTP_ERROR',
      value.error?.message || '网络请求失败',
      value.requestId,
      value.error?.details,
    );
  }
  retries.delete(signature);
  if (options.download) {
    const url = URL.createObjectURL(await response.blob()),
      link = document.createElement('a');
    link.href = url;
    link.download = options.download;
    link.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
    return { data: null as T, etag: response.headers.get('etag') };
  }
  const value = await response.json();
  return { data: value.data as T, etag: response.headers.get('etag') };
}
