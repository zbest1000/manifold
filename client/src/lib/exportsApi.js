// REST calls for exports (/api/exports). Kept apart from lib/api.js because a download returns
// a ZIP, not JSON, and because a refused import carries the list of missing dependencies.
import { getAuthToken, setAuthToken } from '@/lib/api';
import { fileNameFrom } from '@/components/exports/exportModel';

async function call(path, body) {
  const token = getAuthToken();
  let res;
  try {
    res = await fetch(path, {
      method: body === undefined ? 'GET' : 'POST',
      headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) },
      body: body === undefined ? undefined : JSON.stringify(body)
    });
  } catch {
    throw new Error('The server could not be reached.');
  }
  if (res.status === 401 && token) {
    setAuthToken('');
    window.location.reload();
  }
  if (!res.ok) {
    let data = {};
    try {
      data = await res.json();
    } catch {
      /* not JSON */
    }
    const err = new Error(data.error || `Request failed (${res.status})`);
    err.status = res.status;
    if (Array.isArray(data.details)) err.details = data.details;
    if (Array.isArray(data.missing)) err.missing = data.missing;
    throw err;
  }
  return res;
}

const json = async (path, body) => (await call(path, body)).json();

export const exportsApi = {
  list: () => json('/api/exports'),
  preview: (request) => json('/api/exports/preview', request),
  async download(request) {
    const res = await call('/api/exports/download', request);
    return { blob: await res.blob(), fileName: fileNameFrom(res.headers.get('content-disposition'), 'manifold-export.zip') };
  },
  inspectBundle: (bundle) => json('/api/exports/bundle/inspect', { bundle }),
  importBundle: (bundle, mapping, existing) => json('/api/exports/bundle/import', { bundle, mapping, existing })
};
