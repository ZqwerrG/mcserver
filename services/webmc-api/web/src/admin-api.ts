import type { BrowserSession, Overview, Settings } from './types';

let csrfToken = '';
async function request<T>(path: string, body?: object): Promise<T> {
  const response = await fetch(path, {
    credentials: 'same-origin', cache: 'no-store', redirect: 'error',
    method: body ? 'POST' : 'GET', signal: AbortSignal.timeout(30000),
    headers: body ? { 'Content-Type': 'application/json', 'X-CSRF-Token': csrfToken } : {},
    body: body ? JSON.stringify(body) : undefined,
  });
  if (!response.ok) throw new Error(String(response.status));
  return response.json();
}

export async function session() {
  const data = await request<BrowserSession>('/api/browser/session');
  if (!/^[a-f0-9]{64}$/.test(data.csrfToken)) throw new Error('401');
  csrfToken = data.csrfToken;
  return data.account;
}
export const overview = () => request<Overview>('/api/admin/overview');
export const saveSettings = (settings: Settings) => request<{ settings: Settings }>('/api/admin/settings', settings);
export const setActive = (id: string, active: boolean) =>
  request<{ id: string; active: boolean }>(`/api/admin/accounts/${encodeURIComponent(id)}/status`, { active });
export const logout = () => request('/api/browser/logout', {});