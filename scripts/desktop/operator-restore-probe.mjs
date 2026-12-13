// Executed inside each synthetic API container. Only source metadata and the
// disposable account arrive on stdin. No credentials enter argv or output.
import { createHash } from 'node:crypto';

function checkBytes(bytes, file) {
  if (bytes.length !== file.file_size ||
      createHash('sha256').update(bytes).digest('hex') !== file.checksum_sha256) {
    throw Error('Source byte length or SHA-256 mismatch');
  }
}

export async function probeRestore({ account, files, owner, forbidden_projects }, store, request = fetch) {
  const send = (path, token, body) => request('http://127.0.0.1:3000' + path, {
    method: body ? 'POST' : 'GET',
    headers: { 'content-type': 'application/json', ...(token ? { authorization: 'Bearer ' + token } : {}) },
    body: body ? JSON.stringify(body) : undefined,
    redirect: 'error',
    signal: AbortSignal.timeout(20_000)
  });
  const denied = async (path, token) => {
    const response = await send(path, token);
    await response.body?.cancel();
    if (!(token ? [403, 404] : [401, 403, 404]).includes(response.status)) {
      throw Error('Expected an authorisation denial');
    }
  };
  const route = file => '/v1/projects/' + file.project_id + '/documents/' + file.document_id + '/file';
  // Historical versions have no current-file endpoint. Verify every immutable
  // object directly via the same bounded, private storage driver as the API.
  for (const file of files) checkBytes(await store.getObject(file.file_key), file);
  const current = files.filter(file => file.is_current);
  const first = current.find(file => file.accessible);
  if (!first) throw Error('Authorised file required');
  await denied(route(first));
  const response = await send('/v1/auth/login', null, { ...account, sessionMode: 'bearer' });
  if (!response.ok) throw Error('Login failed');
  const session = (await response.json()).data;
  if (!session?.accessToken || !session.refreshToken) throw Error('Missing bearer session');
  const token = session.accessToken;
  let downloads = 0;
  try {
    if (session.user?.id !== owner) throw Error('Owner identity differs');
    for (const project of forbidden_projects) await denied('/v1/projects/' + project + '/documents', token);
    for (const file of current) {
      if (!file.accessible) {
        await denied(route(file), token);
        continue;
      }
      const download = await send(route(file), token);
      if (download.status !== 200) throw Error('Authenticated file unavailable');
      checkBytes(Buffer.from(await download.arrayBuffer()), file);
      downloads++;
    }
  } finally {
    const logout = await send('/v1/auth/logout', token, { refreshToken: session.refreshToken });
    await logout.body?.cancel();
    if (!logout.ok) throw Error('Logout failed');
  }
  return { objects: files.length, downloads, denied: 1 + forbidden_projects.length + current.length - downloads };
}
