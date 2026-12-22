import {
  AssetMediaResponseDto,
  AssetVisibility,
  login,
  LoginResponseDto,
  Permission,
  setupPinCode,
  SharedLinkType,
  unlockAuthSession,
} from '@immich/sdk';
import { createUserDto } from 'src/fixtures.js';
import { app, asBearerAuth, asKeyAuth, utils } from 'src/utils.js';
import request from 'supertest';
import { beforeAll, describe, expect, it } from 'vitest';

const pinCode = '123456';

describe('locked albums', () => {
  let admin: LoginResponseDto;
  let owner: LoginResponseDto;
  let partner: LoginResponseDto;
  let plainSessionToken: string;
  let apiKey: string;
  let lockedAsset: AssetMediaResponseDto;
  let normalAsset: AssetMediaResponseDto;
  let lockedAlbumId: string;
  let normalAlbumId: string;

  beforeAll(async () => {
    await utils.resetDatabase();
    admin = await utils.adminSetup();
    [owner, partner] = await Promise.all([
      utils.userSetup(admin.accessToken, createUserDto.user1),
      utils.userSetup(admin.accessToken, createUserDto.user2),
    ]);

    await setupPinCode({ pinCodeSetupDto: { pinCode } }, { headers: asBearerAuth(owner.accessToken) });
    await unlockAuthSession({ sessionUnlockDto: { pinCode } }, { headers: asBearerAuth(owner.accessToken) });

    const plainSession = await login({
      loginCredentialDto: { email: createUserDto.user1.email, password: createUserDto.user1.password },
    });
    plainSessionToken = plainSession.accessToken;
    ({ secret: apiKey } = await utils.createApiKey(owner.accessToken, [Permission.All]));

    [lockedAsset, normalAsset] = await Promise.all([
      utils.createAsset(owner.accessToken, { visibility: AssetVisibility.Locked }),
      utils.createAsset(owner.accessToken),
    ]);
    await utils.createPartner(owner.accessToken, partner.userId);

    const { body: lockedAlbum } = await request(app)
      .post('/albums')
      .set('Authorization', `Bearer ${owner.accessToken}`)
      .send({ albumName: 'Secret', isLocked: true, assetIds: [lockedAsset.id, normalAsset.id] });
    lockedAlbumId = lockedAlbum.id;

    const { body: normalAlbum } = await request(app)
      .post('/albums')
      .set('Authorization', `Bearer ${owner.accessToken}`)
      .send({ albumName: 'Holiday', assetIds: [normalAsset.id] });
    normalAlbumId = normalAlbum.id;
  });

  describe('PIN-unlocked owner session', () => {
    it('should create a locked album with only the locked asset', async () => {
      const { status, body } = await request(app)
        .get(`/albums/${lockedAlbumId}`)
        .set('Authorization', `Bearer ${owner.accessToken}`);

      expect(status).toBe(200);
      expect(body).toEqual(expect.objectContaining({ isLocked: true, assetCount: 1, albumName: 'Secret' }));
    });

    it('should keep locked albums out of the normal album list', async () => {
      const { body } = await request(app).get('/albums').set('Authorization', `Bearer ${owner.accessToken}`);
      expect(body.map(({ id }: { id: string }) => id)).toEqual([normalAlbumId]);
    });

    it('should list locked albums on request', async () => {
      const { status, body } = await request(app)
        .get('/albums?isLocked=true')
        .set('Authorization', `Bearer ${owner.accessToken}`);

      expect(status).toBe(200);
      expect(body.map(({ id }: { id: string }) => id)).toEqual([lockedAlbumId]);
    });

    it('should list the locked album bucket only with locked visibility', async () => {
      const { status, body } = await request(app)
        .get(`/timeline/buckets?albumId=${lockedAlbumId}&visibility=locked`)
        .set('Authorization', `Bearer ${owner.accessToken}`);

      expect(status).toBe(200);
      expect(body).toEqual([expect.objectContaining({ count: 1 })]);
    });

    it('should refuse to share a locked album with a user or a link', async () => {
      const users = await request(app)
        .put(`/albums/${lockedAlbumId}/users`)
        .set('Authorization', `Bearer ${owner.accessToken}`)
        .send({ albumUsers: [{ userId: partner.userId, role: 'viewer' }] });
      expect(users.status).toBe(400);

      const link = await request(app)
        .post('/shared-links')
        .set('Authorization', `Bearer ${owner.accessToken}`)
        .send({ type: SharedLinkType.Album, albumId: lockedAlbumId });
      expect(link.status).toBe(400);
    });

    it('should refuse locked assets in a normal album', async () => {
      const { body } = await request(app)
        .put(`/albums/${normalAlbumId}/assets`)
        .set('Authorization', `Bearer ${owner.accessToken}`)
        .send({ ids: [lockedAsset.id] });

      expect(body).toEqual([expect.objectContaining({ id: lockedAsset.id, success: false, error: 'validation' })]);
    });
  });

  describe.each([
    ['a session without the PIN', () => ({ Authorization: `Bearer ${plainSessionToken}` })],
    ['an API key', () => asKeyAuth(apiKey)],
  ])('%s', (_, headers) => {
    it('should not list locked albums', async () => {
      const list = await request(app).get('/albums').set(headers());
      expect(list.body.map(({ id }: { id: string }) => id)).toEqual([normalAlbumId]);

      const locked = await request(app).get('/albums?isLocked=true').set(headers());
      expect(locked.status).toBe(401);

      const byAsset = await request(app).get(`/albums?assetId=${lockedAsset.id}`).set(headers());
      expect(byAsset.body).toEqual([]);
    });

    it('should not read a locked album or its assets', async () => {
      for (const path of [
        `/albums/${lockedAlbumId}`,
        `/albums/${lockedAlbumId}/map-markers`,
        `/albums/${lockedAlbumId}/contributions`,
        `/timeline/buckets?albumId=${lockedAlbumId}`,
        `/assets/${lockedAsset.id}`,
        `/assets/${lockedAsset.id}/thumbnail`,
        `/assets/${lockedAsset.id}/original`,
      ]) {
        const { status } = await request(app).get(path).set(headers());
        expect([400, 404], path).toContain(status);
      }
    });

    it('should not download a locked album', async () => {
      const { status } = await request(app).post('/download/info').set(headers()).send({ albumId: lockedAlbumId });
      expect(status).toBe(400);
    });

    it('should not find the locked asset in search', async () => {
      const { body } = await request(app).post('/search/metadata').set(headers()).send({});
      const ids = body.assets.items.map(({ id }: { id: string }) => id);
      expect(ids).toContain(normalAsset.id);
      expect(ids).not.toContain(lockedAsset.id);
    });

    it('should not change a locked album', async () => {
      const rename = await request(app).patch(`/albums/${lockedAlbumId}`).set(headers()).send({ albumName: 'Renamed' });
      expect(rename.status).toBe(400);

      const remove = await request(app).delete(`/albums/${lockedAlbumId}`).set(headers());
      expect(remove.status).toBe(400);
    });
  });

  describe('partner', () => {
    it('should not see the locked album or asset', async () => {
      for (const path of [`/albums/${lockedAlbumId}`, `/assets/${lockedAsset.id}`]) {
        const { status } = await request(app).get(path).set('Authorization', `Bearer ${partner.accessToken}`);
        expect(status, path).toBe(400);
      }
    });
  });

  describe('leaving the locked folder', () => {
    it('should remove the asset from its locked albums', async () => {
      await request(app)
        .put('/assets')
        .set('Authorization', `Bearer ${owner.accessToken}`)
        .send({ ids: [lockedAsset.id], visibility: AssetVisibility.Timeline })
        .expect(204);

      const { body } = await request(app)
        .get(`/albums/${lockedAlbumId}`)
        .set('Authorization', `Bearer ${owner.accessToken}`);
      expect(body.assetCount).toBe(0);
    });
  });
});
