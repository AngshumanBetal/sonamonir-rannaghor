let csrfToken = '';

export function setCsrfToken(token) {
  if (token) csrfToken = String(token);
}

export function getCsrfToken() {
  return csrfToken;
}

async function parseResponse(resp) {
  const ct = resp.headers.get('content-type') || '';
  if (ct.includes('application/json')) {
    const data = await resp.json();
    if (data?.csrfToken) setCsrfToken(data.csrfToken);
    if (!resp.ok) {
      const err = new Error(data?.error || data?.message || `Request failed (${resp.status})`);
      err.status = resp.status;
      err.data = data;
      throw err;
    }
    return data;
  }
  const text = await resp.text();
  if (!resp.ok) {
    const err = new Error(text || `Request failed (${resp.status})`);
    err.status = resp.status;
    throw err;
  }
  return text;
}

export async function apiGet(url) {
  const resp = await fetch(url, {
    method: 'GET',
    credentials: 'include',
    headers: { Accept: 'application/json' },
  });
  return parseResponse(resp);
}

export async function apiPost(url, body = {}) {
  const resp = await fetch(url, {
    method: 'POST',
    credentials: 'include',
    headers: {
      'Content-Type': 'application/json',
      Accept: 'application/json',
      ...(csrfToken ? { 'X-CSRF-Token': csrfToken } : {}),
    },
    body: JSON.stringify(body),
  });
  return parseResponse(resp);
}

export async function apiPostForm(url, formData) {
  const resp = await fetch(url, {
    method: 'POST',
    credentials: 'include',
    headers: {
      Accept: 'application/json',
      ...(csrfToken ? { 'X-CSRF-Token': csrfToken } : {}),
    },
    body: formData,
  });
  return parseResponse(resp);
}

export function formatInr(amount) {
  const num = Number(amount || 0);
  if (!Number.isFinite(num)) return '₹0';
  const isWhole = Math.abs(num - Math.round(num)) < 0.005;
  return `₹${num.toLocaleString('en-IN', {
    minimumFractionDigits: isWhole ? 0 : 2,
    maximumFractionDigits: 2,
  })}`;
}

export function assetUrl(relPath) {
  if (!relPath) return '';
  if (relPath.startsWith('http://') || relPath.startsWith('https://') || relPath.startsWith('/')) {
    return relPath;
  }
  return `/static/${relPath.replace(/^static\//, '')}`;
}
