// ===================== API 封装 =====================
export async function api(path, method = 'GET', body = null) {
  const opts = { method, headers: {} };
  if (body != null) {
    opts.headers['content-type'] = 'application/json';
    opts.body = JSON.stringify(body);
  }
  const res = await fetch(`/website/api${path}`, opts);
  let data = null;
  try { data = await res.json(); } catch (e) {}
  if (!res.ok || (data && data.code && data.code !== 0 && data.code !== 200)) {
    throw new Error((data && (data.msg || data.message)) || `HTTP ${res.status}`);
  }
  return data;
}
