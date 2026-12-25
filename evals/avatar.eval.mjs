// Profile picture: initials fallback, square crop, and the upload. The app's real
// api.ts talks to the real avatar routes through a fake fetch, so the request the
// app builds is checked against what the server accepts. The database and blob
// store are in-memory fakes.
import assert from 'node:assert/strict';
import { beforeEach, describe, it } from 'node:test';
import { loadApp, readSource, TARGET } from './lib/source.mjs';

class NextResponse extends Response {}

let signedInAs, rows, blobs, failOn, requests;
beforeEach(() => {
  signedInAs = 'user-a';
  rows = new Map();
  blobs = new Map();
  failOn = null;
  requests = [];
});
const step = (name) => { if (failOn === name) throw new Error(`fake ${name} failure`); };

const serverImports = {
  'next/server': { NextRequest: Request, NextResponse },
  '@/lib/api-auth': {
    getAuthUserId: async () => signedInAs ?? new NextResponse('{"error":"Unauthorized"}', { status: 401 }),
  },
  '@/lib/prisma': {
    prisma: {
      avatar: {
        findUnique: async ({ where }) => rows.get(where.userId) ?? null,
        upsert: async ({ where, update, create }) => {
          step('upsert');
          const old = rows.get(where.userId);
          rows.set(where.userId, old ? { ...old, ...update } : create);
        },
        deleteMany: async ({ where }) => { rows.delete(where.userId); },
      },
    },
  },
  '@vercel/blob': {
    put: async (pathname, buffer, options) => {
      step('put');
      blobs.set(pathname, { buffer, ...options });
      return { pathname };
    },
    del: async (pathname) => { step('del'); blobs.delete(pathname); },
    get: async (pathname) => {
      const blob = blobs.get(pathname);
      return blob ? { statusCode: 200, stream: new Blob([blob.buffer]).stream(), blob: { contentType: blob.contentType } } : null;
    },
  },
};
const route = await loadApp('src/app/api/fitness/avatar/route.ts', serverImports);
const image = await loadApp('src/app/api/fitness/avatar/image/route.ts');
const avatar = await loadApp('fittrack-mobile/src/services/avatar.ts');

globalThis.__DEV__ = true;
globalThis.fetch = async (url, init) => {
  const { pathname } = new URL(url);
  const method = init?.method ?? 'GET';
  requests.push({ method, pathname, body: init?.body });
  const handlers = { '/api/fitness/avatar': route, '/api/fitness/avatar/image': image }[pathname];
  assert.ok(handlers?.[method], `the server has no ${method} ${pathname}`);
  return handlers[method](new Request(url, init));
};
const api = await loadApp('fittrack-mobile/src/services/api.ts', {
  './auth-storage': { getToken: async () => 'token' },
  './avatar': { ...avatar },
});

const base64 = (text) => Buffer.from(text).toString('base64');
const post = (body) => route.POST(new Request('http://localhost/api/fitness/avatar', {
  method: 'POST', body: typeof body === 'string' ? body : JSON.stringify(body),
}));
// The routes log the failures these evals cause on purpose.
async function quietly(action) {
  const original = console.error;
  console.error = () => {};
  try { return await action(); } finally { console.error = original; }
}

describe(`avatar: initials [${TARGET}]`, () => {
  for (const [name, expected] of [
    ['Ada Lovelace', 'AL'], ['ada', 'A'], ['  ada   lovelace  ', 'AL'], ['Ada King Lovelace', 'AK'],
    ['émile zola', 'ÉZ'], ['💪 Sam', '💪S'], ['', '·'], ['   ', '·'], [null, '·'], [undefined, '·'],
  ]) {
    it(`${JSON.stringify(name)} -> ${expected}`, () => assert.equal(avatar.initials(name), expected));
  }
});

describe(`avatar: square crop [${TARGET}]`, () => {
  it('takes the centre of portrait, landscape and square photos', () => {
    assert.deepEqual(avatar.centerSquare(3000, 4000), { originX: 0, originY: 500, width: 3000, height: 3000 });
    assert.deepEqual(avatar.centerSquare(4001, 3000), { originX: 500, originY: 0, width: 3000, height: 3000 });
    assert.deepEqual(avatar.centerSquare(512, 512), { originX: 0, originY: 0, width: 512, height: 512 });
  });
});

describe(`avatar: app to server [${TARGET}]`, () => {
  it('sends base64 and a media type, stored as a private blob under the user', async () => {
    const version = await api.uploadAvatar(base64('picture'));
    assert.deepEqual(JSON.parse(requests[0].body), { image: base64('picture'), mediaType: 'image/jpeg' });
    const [[pathname, blob]] = blobs;
    assert.equal(pathname, `avatars/user-a/${version}.jpg`);
    assert.equal(blob.buffer.toString(), 'picture');
    assert.equal(blob.access, 'private');
    assert.equal(blob.contentType, 'image/jpeg');
    assert.equal(await api.getAvatarVersion(), version);
  });

  it('the image URL returns the picture, with the token in a header and not the URL', async () => {
    const source = await api.getAvatarImageSource(await api.uploadAvatar(base64('picture')));
    assert.deepEqual(source.headers, { Authorization: 'Bearer token' });
    assert.doesNotMatch(source.uri, /token/);
    const res = await fetch(source.uri, { headers: source.headers });
    assert.equal(await res.text(), 'picture');
    assert.equal(res.headers.get('content-type'), 'image/jpeg');
    assert.match(res.headers.get('cache-control'), /private/);
  });

  it('changing it gives a new image URL and leaves no old blob behind', async () => {
    const first = await api.getAvatarImageSource(await api.uploadAvatar(base64('one')));
    const second = await api.getAvatarImageSource(await api.uploadAvatar(base64('two')));
    assert.notEqual(first.uri, second.uri);
    assert.deepEqual([...blobs.values()].map((b) => b.buffer.toString()), ['two']);
  });

  it('removing it deletes the blob and falls back to none; removing again is fine', async () => {
    await api.uploadAvatar(base64('picture'));
    await api.deleteAvatar();
    assert.equal(blobs.size, 0);
    assert.equal(await api.getAvatarVersion(), null);
    await api.deleteAvatar();
  });

  it('one user never sees or removes another user\'s picture', async () => {
    await api.uploadAvatar(base64('a'));
    signedInAs = 'user-b';
    assert.equal(await api.getAvatarVersion(), null);
    assert.equal((await image.GET()).status, 404);
    await api.deleteAvatar();
    assert.equal(blobs.size, 1);
  });
});

describe(`avatar: failures [${TARGET}]`, () => {
  it('every route needs a signed-in user', async () => {
    signedInAs = null;
    const responses = [await route.GET(), await post({ image: 'x', mediaType: 'image/jpeg' }), await route.DELETE(), await image.GET()];
    assert.deepEqual(responses.map((r) => r.status), [401, 401, 401, 401]);
  });

  it('rejects missing, non-image, empty and oversized uploads, storing nothing', async () => {
    const jpeg = { mediaType: 'image/jpeg' };
    const cases = [
      ['not json', 400], [{}, 400], [{ image: base64('x') }, 400], [{ image: 5, ...jpeg }, 400],
      [{ image: base64('<script>'), mediaType: 'text/html' }, 400],
      [{ image: base64('<svg/>'), mediaType: 'image/svg+xml' }, 400],
      [{ image: '', ...jpeg }, 400], [{ image: 'A'.repeat(2_000_001), ...jpeg }, 413],
    ];
    for (const [body, status] of cases) assert.equal((await post(body)).status, status, JSON.stringify(body).slice(0, 80));
    assert.equal(blobs.size, 0);
  });

  it('a failed save keeps the old picture and leaves no stray blob', async () => {
    const version = await api.uploadAvatar(base64('old'));
    for (const failure of ['put', 'upsert']) {
      failOn = failure;
      const res = await quietly(() => post({ image: base64('new'), mediaType: 'image/jpeg' }));
      assert.equal(res.status, 500);
      assert.doesNotMatch(await res.text(), /fake/, 'internal error shown to the user');
      assert.equal(rows.get('user-a').version, version);
      assert.deepEqual([...blobs.values()].map((b) => b.buffer.toString()), ['old']);
    }
  });

  it('a failed removal can be retried', async () => {
    await api.uploadAvatar(base64('picture'));
    failOn = 'del';
    await assert.rejects(() => route.DELETE());
    failOn = null;
    await api.deleteAvatar();
    assert.equal(blobs.size, 0);
    assert.equal(rows.size, 0);
  });
});

describe(`avatar: app wiring (static) [${TARGET}]`, () => {
  const read = (file) => readSource(`fittrack-mobile/src/${file}`);

  it('Today and Profile show the shared avatar, with no initials logic of their own', () => {
    for (const name of ['DashboardScreen', 'SettingsScreen']) {
      assert.match(read(`screens/${name}.tsx`), /<Avatar colors=\{colors\}/);
      assert.doesNotMatch(read(`screens/${name}.tsx`), /initials\(/);
    }
  });

  it('the avatar always has initials behind it, and drops a picture that fails to load', () => {
    const source = read('components/Avatar.tsx');
    assert.match(source, /\{initials\(user\?\.name\)\}/);
    assert.match(source, /\{source && !failed && \(\s*<Image/);
    assert.match(source, /onError=\{\(\) => setFailed\(true\)\}/);
  });

  it('Edit profile has the editor: square crop, camera denial handled, no library permission needed', () => {
    assert.match(read('screens/EditProfileScreen.tsx'), /<AvatarEditor colors=\{colors\} \/>/);
    const editor = read('components/AvatarEditor.tsx');
    assert.match(editor, /allowsEditing: true, aspect: \[1, 1\]/);
    assert.match(editor, /if \(!perm\.granted\) \{[\s\S]*?Linking\.openSettings\(\)[\s\S]*?return;\s*\}[\s\S]*?launchCameraAsync/);
    assert.doesNotMatch(editor, /requestMediaLibraryPermissionsAsync/);
  });

  it('the migration script and the Prisma schema have the same Avatar columns', () => {
    const model = readSource('prisma/schema.prisma').match(/model Avatar \{([\s\S]*?)\n\}/)[1];
    const table = readSource('scripts/migrate-fitness-tables.mjs').match(/EXISTS "Avatar" \(([\s\S]*?)\n {2}\)`/)[1];
    const fields = [...model.matchAll(/^ {2}(\w+) +(?:String|DateTime)\b/gm)].map((m) => m[1]);
    assert.deepEqual([...table.matchAll(/^ {4}"(\w+)"/gm)].map((m) => m[1]), fields);
    assert.equal(fields.length, 4);
  });
});
