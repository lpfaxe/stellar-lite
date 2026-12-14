async function request(url, opts = {}) {
  const res = await fetch(url, {
    credentials: 'same-origin',
    headers: {
      ...(opts.body ? { 'content-type': 'application/json' } : {}),
      ...(opts.headers || {}),
    },
    ...opts,
  });
  const text = await res.text();
  let data = null;
  try { data = JSON.parse(text); } catch { data = { ok: res.ok, raw: text }; }
  if (res.status === 401) {
    window.location.reload();
    throw new Error('登录状态已过期');
  }
  if (!res.ok) {
    throw new Error(data?.message || data?.error || `HTTP ${res.status}`);
  }
  return data;
}

export const api = {
  get: (url) => request(url, { method: 'GET' }),
  post: (url, body = {}) => request(url, { method: 'POST', body: JSON.stringify(body) }),
};
