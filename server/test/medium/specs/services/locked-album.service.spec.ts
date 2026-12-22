import { BadRequestException, UnauthorizedException } from '@nestjs/common';
import { Kysely } from 'kysely';
import { BulkIdErrorReason } from 'src/dtos/asset-ids.response.dto.js';
import { AlbumUserRole, AssetVisibility, Permission, SharedLinkType, SyncRequestType } from 'src/enum.js';
import { AccessRepository } from 'src/repositories/access.repository.js';
import { AlbumRepository } from 'src/repositories/album.repository.js';
import { AssetRepository } from 'src/repositories/asset.repository.js';
import { EventRepository } from 'src/repositories/event.repository.js';
import { JobRepository } from 'src/repositories/job.repository.js';
import { LoggingRepository } from 'src/repositories/logging.repository.js';
import { PartnerRepository } from 'src/repositories/partner.repository.js';
import { ResourceRepository } from 'src/repositories/resource.repository.js';
import { SharedLinkRepository } from 'src/repositories/shared-link.repository.js';
import { UserRepository } from 'src/repositories/user.repository.js';
import { WebsocketRepository } from 'src/repositories/websocket.repository.js';
import { DB } from 'src/schema/index.js';
import { AlbumService } from 'src/services/album.service.js';
import { AssetService } from 'src/services/asset.service.js';
import { SharedLinkService } from 'src/services/shared-link.service.js';
import { TimelineService } from 'src/services/timeline.service.js';
import { checkAccess } from 'src/utils/access.js';
import { SyncTestContext, newMediumService } from 'test/medium.factory.js';
import { factory } from 'test/small.factory.js';
import { getKyselyDB } from 'test/utils.js';

let defaultDatabase: Kysely<DB>;

const setupAlbumService = () => {
  const setup = newMediumService(AlbumService, {
    database: defaultDatabase,
    real: [AccessRepository, AlbumRepository, AssetRepository, UserRepository],
    mock: [LoggingRepository, ResourceRepository, EventRepository],
  });
  setup.ctx.getMock(EventRepository).emit.mockResolvedValue();
  return setup;
};

type Ctx = ReturnType<typeof setupAlbumService>['ctx'];

const createFixture = async (ctx: Ctx) => {
  const { user: owner } = await ctx.newUser();
  const { user: other } = await ctx.newUser();
  const { asset: lockedAsset } = await ctx.newAsset({ ownerId: owner.id, visibility: AssetVisibility.Locked });
  const { asset: normalAsset } = await ctx.newAsset({ ownerId: owner.id });
  const { album: lockedAlbum } = await ctx.newAlbum({ ownerId: owner.id, isLocked: true }, [lockedAsset.id]);
  const { album: normalAlbum } = await ctx.newAlbum({ ownerId: owner.id }, [normalAsset.id]);

  return {
    owner,
    other,
    lockedAsset,
    normalAsset,
    lockedAlbum,
    normalAlbum,
    unlocked: factory.auth({ user: owner, session: { hasElevatedPermission: true } }),
    locked: factory.auth({ user: owner, session: { hasElevatedPermission: false } }),
    apiKey: factory.auth({ user: owner, apiKey: {} }),
  };
};

const forceAlbumUser = (ctx: Ctx, albumId: string, userId: string) =>
  ctx.database.insertInto('album_user').values({ albumId, userId, role: AlbumUserRole.Editor }).execute();

const forceSharedLink = async (ctx: Ctx, userId: string, albumId: string) => {
  const link = await ctx.database
    .insertInto('shared_link')
    .values({ userId, albumId, type: SharedLinkType.Album, key: Buffer.from(albumId), allowUpload: true })
    .returning('id')
    .executeTakeFirstOrThrow();
  return factory.auth({ user: { id: userId }, sharedLink: { id: link.id, albumId, allowUpload: true } });
};

const setupAssetService = () => {
  const setup = newMediumService(AssetService, {
    database: defaultDatabase,
    real: [AccessRepository, AlbumRepository, AssetRepository, UserRepository],
    mock: [LoggingRepository, ResourceRepository, EventRepository, JobRepository, WebsocketRepository],
  });
  setup.ctx.getMock(WebsocketRepository).clientSend.mockReturnValue();
  setup.ctx.getMock(JobRepository).queueAll.mockResolvedValue();
  return setup;
};

const setupTimeline = () =>
  newMediumService(TimelineService, {
    database: defaultDatabase,
    real: [AccessRepository, AlbumRepository, AssetRepository, PartnerRepository, UserRepository],
    mock: [LoggingRepository],
  });

beforeAll(async () => {
  defaultDatabase = await getKyselyDB();
});

describe('locked albums', () => {
  describe('access', () => {
    it('should allow a PIN-unlocked owner session', async () => {
      const { ctx } = setupAlbumService();
      const { unlocked, lockedAlbum, lockedAsset } = await createFixture(ctx);
      const access = ctx.get(AccessRepository);

      for (const permission of [
        Permission.AlbumRead,
        Permission.AlbumUpdate,
        Permission.AlbumDelete,
        Permission.AlbumDownload,
        Permission.AlbumAssetCreate,
        Permission.AlbumAssetDelete,
      ]) {
        await expect(checkAccess(access, { auth: unlocked, permission, ids: [lockedAlbum.id] })).resolves.toEqual(
          new Set([lockedAlbum.id]),
        );
      }
      await expect(
        checkAccess(access, { auth: unlocked, permission: Permission.AssetRead, ids: [lockedAsset.id] }),
      ).resolves.toEqual(new Set([lockedAsset.id]));
    });

    it.each([
      ['a session without the PIN', 'locked'],
      ['an API key', 'apiKey'],
    ] as const)('should deny %s', async (_, authKey) => {
      const { ctx } = setupAlbumService();
      const fixture = await createFixture(ctx);
      const access = ctx.get(AccessRepository);

      for (const permission of [
        Permission.AlbumRead,
        Permission.AlbumUpdate,
        Permission.AlbumDelete,
        Permission.AlbumDownload,
        Permission.AlbumAssetCreate,
        Permission.AlbumAssetDelete,
        Permission.AlbumShare,
        Permission.ActivityCreate,
      ]) {
        await expect(
          checkAccess(access, { auth: fixture[authKey], permission, ids: [fixture.lockedAlbum.id] }),
        ).resolves.toEqual(new Set());
      }
      for (const permission of [Permission.AssetRead, Permission.AssetView, Permission.AssetDownload]) {
        await expect(
          checkAccess(access, { auth: fixture[authKey], permission, ids: [fixture.lockedAsset.id] }),
        ).resolves.toEqual(new Set());
      }
    });

    it('should never allow sharing, even from an unlocked session', async () => {
      const { ctx } = setupAlbumService();
      const { unlocked, lockedAlbum } = await createFixture(ctx);
      const access = ctx.get(AccessRepository);

      await expect(
        checkAccess(access, { auth: unlocked, permission: Permission.AlbumShare, ids: [lockedAlbum.id] }),
      ).resolves.toEqual(new Set());
      await expect(
        checkAccess(access, { auth: unlocked, permission: Permission.ActivityCreate, ids: [lockedAlbum.id] }),
      ).resolves.toEqual(new Set());
    });

    it('should deny a user who was added to a locked album directly in the database', async () => {
      const { ctx } = setupAlbumService();
      const { other, lockedAlbum, lockedAsset } = await createFixture(ctx);
      await forceAlbumUser(ctx, lockedAlbum.id, other.id);
      const access = ctx.get(AccessRepository);
      const auth = factory.auth({ user: other, session: { hasElevatedPermission: true } });

      for (const permission of [Permission.AlbumRead, Permission.AlbumAssetCreate, Permission.AlbumDownload]) {
        await expect(checkAccess(access, { auth, permission, ids: [lockedAlbum.id] })).resolves.toEqual(new Set());
      }
      await expect(
        checkAccess(access, { auth, permission: Permission.AssetRead, ids: [lockedAsset.id] }),
      ).resolves.toEqual(new Set());
    });

    it('should deny a shared link that points at a locked album', async () => {
      const { ctx } = setupAlbumService();
      const { owner, lockedAlbum, lockedAsset } = await createFixture(ctx);
      const auth = await forceSharedLink(ctx, owner.id, lockedAlbum.id);
      const access = ctx.get(AccessRepository);

      for (const permission of [Permission.AlbumRead, Permission.AlbumDownload, Permission.AlbumAssetCreate]) {
        await expect(checkAccess(access, { auth, permission, ids: [lockedAlbum.id] })).resolves.toEqual(new Set());
      }
      for (const permission of [Permission.AssetRead, Permission.AssetView, Permission.AssetDownload]) {
        await expect(checkAccess(access, { auth, permission, ids: [lockedAsset.id] })).resolves.toEqual(new Set());
      }
    });

    it('should deny partners', async () => {
      const { ctx } = setupAlbumService();
      const { owner, other, lockedAlbum, lockedAsset } = await createFixture(ctx);
      await ctx.newPartner({ sharedById: owner.id, sharedWithId: other.id, inTimeline: true });
      const access = ctx.get(AccessRepository);
      const auth = factory.auth({ user: other, session: { hasElevatedPermission: true } });

      await expect(
        checkAccess(access, { auth, permission: Permission.AlbumRead, ids: [lockedAlbum.id] }),
      ).resolves.toEqual(new Set());
      await expect(
        checkAccess(access, { auth, permission: Permission.AssetRead, ids: [lockedAsset.id] }),
      ).resolves.toEqual(new Set());
    });

    it('should not let a shared album expose a locked asset', async () => {
      const { ctx } = setupAlbumService();
      const { owner, other, lockedAsset } = await createFixture(ctx);
      const { album } = await ctx.newAlbum({ ownerId: owner.id });
      await ctx.database.insertInto('album_asset').values({ albumId: album.id, assetId: lockedAsset.id }).execute();
      await forceAlbumUser(ctx, album.id, other.id);
      const access = ctx.get(AccessRepository);

      await expect(
        checkAccess(access, {
          auth: factory.auth({ user: other, session: { hasElevatedPermission: true } }),
          permission: Permission.AssetRead,
          ids: [lockedAsset.id],
        }),
      ).resolves.toEqual(new Set());
    });
  });

  describe(AlbumService.name, () => {
    it('should hide locked albums from the normal album list, even when unlocked', async () => {
      const { sut, ctx } = setupAlbumService();
      const { unlocked, apiKey, normalAlbum } = await createFixture(ctx);

      for (const auth of [unlocked, apiKey]) {
        const albums = await sut.getAll(auth, {});
        expect(albums.map(({ id }) => id)).toEqual([normalAlbum.id]);
        await expect(sut.getStatistics(auth)).resolves.toEqual({ owned: 1, shared: 0, notShared: 1 });
      }
    });

    it('should list locked albums only for an unlocked session', async () => {
      const { sut, ctx } = setupAlbumService();
      const { unlocked, locked, apiKey, lockedAlbum, lockedAsset } = await createFixture(ctx);

      await expect(sut.getAll(locked, { isLocked: true })).rejects.toBeInstanceOf(UnauthorizedException);
      await expect(sut.getAll(apiKey, { isLocked: true })).rejects.toBeInstanceOf(UnauthorizedException);

      const albums = await sut.getAll(unlocked, { isLocked: true });
      expect(albums).toEqual([expect.objectContaining({ id: lockedAlbum.id, isLocked: true, assetCount: 1 })]);

      await expect(sut.getAll(unlocked, { assetId: lockedAsset.id })).resolves.toEqual([]);
      await expect(sut.getAll(unlocked, { assetId: lockedAsset.id, isLocked: true })).resolves.toEqual([
        expect.objectContaining({ id: lockedAlbum.id }),
      ]);
    });

    it('should not return a locked album by id without the PIN', async () => {
      const { sut, ctx } = setupAlbumService();
      const { unlocked, locked, apiKey, lockedAlbum } = await createFixture(ctx);

      await expect(sut.get(unlocked, lockedAlbum.id)).resolves.toEqual(
        expect.objectContaining({ id: lockedAlbum.id, isLocked: true, assetCount: 1 }),
      );
      await expect(sut.get(locked, lockedAlbum.id)).rejects.toBeInstanceOf(BadRequestException);
      await expect(sut.get(apiKey, lockedAlbum.id)).rejects.toBeInstanceOf(BadRequestException);
      await expect(sut.getContributions(unlocked, lockedAlbum.id)).resolves.toEqual([
        expect.objectContaining({ assetCount: 1 }),
      ]);
      await expect(sut.getContributions(locked, lockedAlbum.id)).rejects.toBeInstanceOf(BadRequestException);
      await expect(sut.getContributions(apiKey, lockedAlbum.id)).rejects.toBeInstanceOf(BadRequestException);
    });

    it('should require the PIN to create a locked album', async () => {
      const { sut, ctx } = setupAlbumService();
      const { locked, apiKey } = await createFixture(ctx);

      await expect(sut.create(locked, { albumName: 'Secret', isLocked: true })).rejects.toBeInstanceOf(
        UnauthorizedException,
      );
      await expect(sut.create(apiKey, { albumName: 'Secret', isLocked: true })).rejects.toBeInstanceOf(
        UnauthorizedException,
      );
    });

    it('should refuse to create a shared locked album', async () => {
      const { sut, ctx } = setupAlbumService();
      const { unlocked, other } = await createFixture(ctx);

      await expect(
        sut.create(unlocked, {
          albumName: 'Secret',
          isLocked: true,
          albumUsers: [{ userId: other.id, role: AlbumUserRole.Viewer }],
        }),
      ).rejects.toThrow('Locked albums cannot be shared');
    });

    it('should only put locked assets in a new locked album', async () => {
      const { sut, ctx } = setupAlbumService();
      const { unlocked, lockedAsset, normalAsset } = await createFixture(ctx);

      const album = await sut.create(unlocked, {
        albumName: 'Secret',
        isLocked: true,
        assetIds: [lockedAsset.id, normalAsset.id],
      });

      expect(album).toEqual(expect.objectContaining({ isLocked: true, isActivityEnabled: false, assetCount: 1 }));
      await expect(ctx.get(AlbumRepository).getAssetIds(album.id, [lockedAsset.id, normalAsset.id])).resolves.toEqual(
        new Set([lockedAsset.id]),
      );
    });

    it('should not put locked assets in a new normal album', async () => {
      const { sut, ctx } = setupAlbumService();
      const { unlocked, lockedAsset, normalAsset } = await createFixture(ctx);

      const album = await sut.create(unlocked, { albumName: 'Trip', assetIds: [lockedAsset.id, normalAsset.id] });

      expect(album.isLocked).toBe(false);
      await expect(ctx.get(AlbumRepository).getAssetIds(album.id, [lockedAsset.id, normalAsset.id])).resolves.toEqual(
        new Set([normalAsset.id]),
      );
    });

    it('should reject normal assets added to a locked album and locked assets added to a normal album', async () => {
      const { sut, ctx } = setupAlbumService();
      const { unlocked, owner, lockedAlbum, normalAlbum, normalAsset } = await createFixture(ctx);
      const { asset: lockedAsset2 } = await ctx.newAsset({ ownerId: owner.id, visibility: AssetVisibility.Locked });
      const { asset: normalAsset2 } = await ctx.newAsset({ ownerId: owner.id });

      await expect(
        sut.addAssets(unlocked, lockedAlbum.id, { ids: [lockedAsset2.id, normalAsset.id] }),
      ).resolves.toEqual([
        { id: lockedAsset2.id, success: true },
        expect.objectContaining({ id: normalAsset.id, success: false, error: BulkIdErrorReason.VALIDATION }),
      ]);
      await expect(
        sut.addAssets(unlocked, normalAlbum.id, { ids: [normalAsset2.id, lockedAsset2.id] }),
      ).resolves.toEqual([
        { id: normalAsset2.id, success: true },
        expect.objectContaining({ id: lockedAsset2.id, success: false, error: BulkIdErrorReason.VALIDATION }),
      ]);
    });

    it('should keep results in request order with duplicates and rejected assets', async () => {
      const { sut, ctx } = setupAlbumService();
      const { unlocked, owner, lockedAlbum, normalAsset } = await createFixture(ctx);
      const { asset: lockedAsset2 } = await ctx.newAsset({ ownerId: owner.id, visibility: AssetVisibility.Locked });

      await expect(
        sut.addAssets(unlocked, lockedAlbum.id, { ids: [lockedAsset2.id, normalAsset.id, lockedAsset2.id] }),
      ).resolves.toEqual([
        { id: lockedAsset2.id, success: true },
        expect.objectContaining({ id: normalAsset.id, success: false, error: BulkIdErrorReason.VALIDATION }),
        { id: lockedAsset2.id, success: false, error: BulkIdErrorReason.DUPLICATE },
      ]);
    });

    it('should route assets to matching albums when adding to several albums at once', async () => {
      const { sut, ctx } = setupAlbumService();
      const { unlocked, owner, lockedAlbum, normalAlbum } = await createFixture(ctx);
      const { asset: lockedAsset2 } = await ctx.newAsset({ ownerId: owner.id, visibility: AssetVisibility.Locked });
      const { asset: normalAsset2 } = await ctx.newAsset({ ownerId: owner.id });
      const albumRepository = ctx.get(AlbumRepository);

      await sut.addAssetsToAlbums(unlocked, {
        albumIds: [lockedAlbum.id, normalAlbum.id],
        assetIds: [lockedAsset2.id, normalAsset2.id],
      });

      await expect(albumRepository.getAssetIds(lockedAlbum.id, [lockedAsset2.id, normalAsset2.id])).resolves.toEqual(
        new Set([lockedAsset2.id]),
      );
      await expect(albumRepository.getAssetIds(normalAlbum.id, [lockedAsset2.id, normalAsset2.id])).resolves.toEqual(
        new Set([normalAsset2.id]),
      );
    });

    it('should refuse to add users to a locked album', async () => {
      const { sut, ctx } = setupAlbumService();
      const { unlocked, other, lockedAlbum } = await createFixture(ctx);

      await expect(
        sut.addUsers(unlocked, lockedAlbum.id, { albumUsers: [{ userId: other.id, role: AlbumUserRole.Viewer }] }),
      ).rejects.toBeInstanceOf(BadRequestException);
    });

    it('should let an unlocked owner rename and delete a locked album', async () => {
      const { sut, ctx } = setupAlbumService();
      const { unlocked, locked, lockedAlbum } = await createFixture(ctx);

      await expect(sut.update(locked, lockedAlbum.id, { albumName: 'Nope' })).rejects.toBeInstanceOf(
        BadRequestException,
      );
      await expect(sut.update(unlocked, lockedAlbum.id, { albumName: 'Renamed' })).resolves.toEqual(
        expect.objectContaining({ albumName: 'Renamed', isLocked: true }),
      );
      await expect(sut.delete(locked, lockedAlbum.id)).rejects.toBeInstanceOf(BadRequestException);
      await sut.delete(unlocked, lockedAlbum.id);
      await expect(ctx.get(AlbumRepository).getById(lockedAlbum.id)).resolves.toBeUndefined();
    });
  });

  describe(AlbumRepository.name, () => {
    it('should block mismatched album memberships at the database layer', async () => {
      const { ctx } = setupAlbumService();
      const { lockedAlbum, normalAlbum, lockedAsset, normalAsset } = await createFixture(ctx);
      const albumRepository = ctx.get(AlbumRepository);

      await albumRepository.addAssetIds(lockedAlbum.id, [normalAsset.id]);
      await albumRepository.addAssetIdsToAlbums([{ albumId: normalAlbum.id, assetId: lockedAsset.id }]);
      await albumRepository.copyAlbums({ sourceAssetId: lockedAsset.id, targetAssetId: normalAsset.id });

      await expect(albumRepository.getAssetIds(lockedAlbum.id, [normalAsset.id])).resolves.toEqual(new Set());
      await expect(albumRepository.getAssetIds(normalAlbum.id, [lockedAsset.id])).resolves.toEqual(new Set());
    });

    it('should leave locked albums out of the storage template, map and duplicate lookups', async () => {
      const { ctx } = setupAlbumService();
      const { owner, lockedAsset, normalAlbum } = await createFixture(ctx);
      const albumRepository = ctx.get(AlbumRepository);

      await expect(albumRepository.getByAssetId(owner.id, lockedAsset.id)).resolves.toEqual([]);
      await expect(albumRepository.getByAssetIds(owner.id, [lockedAsset.id])).resolves.toEqual(new Map());
      await expect(albumRepository.getAllIds(owner.id)).resolves.toEqual([normalAlbum.id]);
    });
  });

  describe(SharedLinkService.name, () => {
    it('should refuse to create a shared link for a locked album', async () => {
      const { sut, ctx } = newMediumService(SharedLinkService, {
        database: defaultDatabase,
        real: [AccessRepository, AlbumRepository, AssetRepository, SharedLinkRepository, UserRepository],
        mock: [LoggingRepository, ResourceRepository],
      });
      const { user: owner } = await ctx.newUser();
      const { asset } = await ctx.newAsset({ ownerId: owner.id, visibility: AssetVisibility.Locked });
      const { album } = await ctx.newAlbum({ ownerId: owner.id, isLocked: true }, [asset.id]);
      const auth = factory.auth({ user: owner, session: { hasElevatedPermission: true } });

      await expect(sut.create(auth, { type: SharedLinkType.Album, albumId: album.id })).rejects.toBeInstanceOf(
        BadRequestException,
      );
      await expect(sut.create(auth, { type: SharedLinkType.Individual, assetIds: [asset.id] })).rejects.toBeInstanceOf(
        BadRequestException,
      );
    });
  });

  describe(AssetService.name, () => {
    it('should drop an asset from its locked albums when it leaves the locked folder', async () => {
      const { sut, ctx } = setupAssetService();
      const { user: owner } = await ctx.newUser();
      const { asset } = await ctx.newAsset({ ownerId: owner.id, visibility: AssetVisibility.Locked });
      const { album } = await ctx.newAlbum({ ownerId: owner.id, isLocked: true }, [asset.id]);
      const auth = factory.auth({ user: owner, session: { hasElevatedPermission: true } });

      await sut.updateAll(auth, { ids: [asset.id], visibility: AssetVisibility.Timeline });

      await expect(ctx.get(AlbumRepository).getAssetIds(album.id, [asset.id])).resolves.toEqual(new Set());
    });

    it('should drop an asset from its normal albums when it enters the locked folder', async () => {
      const { sut, ctx } = setupAssetService();
      const { user: owner } = await ctx.newUser();
      const { asset } = await ctx.newAsset({ ownerId: owner.id });
      const { album } = await ctx.newAlbum({ ownerId: owner.id }, [asset.id]);
      const auth = factory.auth({ user: owner, session: { hasElevatedPermission: true } });

      await sut.update(auth, asset.id, { visibility: AssetVisibility.Locked });

      await expect(ctx.get(AlbumRepository).getAssetIds(album.id, [asset.id])).resolves.toEqual(new Set());
    });

    it('should keep locked album membership when an asset moves between locked states', async () => {
      const { sut, ctx } = setupAssetService();
      const { user: owner } = await ctx.newUser();
      const { asset } = await ctx.newAsset({ ownerId: owner.id, visibility: AssetVisibility.Locked });
      const { album } = await ctx.newAlbum({ ownerId: owner.id, isLocked: true }, [asset.id]);
      const auth = factory.auth({ user: owner, session: { hasElevatedPermission: true } });

      await sut.updateAll(auth, { ids: [asset.id], visibility: AssetVisibility.Locked });

      await expect(ctx.get(AlbumRepository).getAssetIds(album.id, [asset.id])).resolves.toEqual(new Set([asset.id]));
    });
  });

  describe(TimelineService.name, () => {
    it('should only return locked album buckets to an unlocked owner', async () => {
      const { sut, ctx } = setupTimeline();
      const { user: owner } = await ctx.newUser();
      const { asset } = await ctx.newAsset({ ownerId: owner.id, visibility: AssetVisibility.Locked });
      const { album } = await ctx.newAlbum({ ownerId: owner.id, isLocked: true }, [asset.id]);
      const unlocked = factory.auth({ user: owner, session: { hasElevatedPermission: true } });
      const apiKey = factory.auth({ user: owner, apiKey: {} });

      await expect(
        sut.getTimeBuckets(unlocked, { albumId: album.id, visibility: AssetVisibility.Locked }),
      ).resolves.toEqual([expect.objectContaining({ count: 1 })]);
      await expect(sut.getTimeBuckets(unlocked, { albumId: album.id })).resolves.toEqual([]);
      await expect(sut.getTimeBuckets(apiKey, { albumId: album.id })).rejects.toBeInstanceOf(BadRequestException);
      await expect(
        sut.getTimeBuckets(apiKey, { albumId: album.id, visibility: AssetVisibility.Locked }),
      ).rejects.toBeInstanceOf(UnauthorizedException);
    });
  });

  describe('sync', () => {
    it('should never send a locked album, its assets or its users to the mobile app', async () => {
      const ctx = new SyncTestContext(defaultDatabase);
      const { auth, user } = await ctx.newSyncAuthUser();
      const { asset: lockedAsset } = await ctx.newAsset({ ownerId: user.id, visibility: AssetVisibility.Locked });
      const { asset: normalAsset } = await ctx.newAsset({ ownerId: user.id });
      await ctx.newExif({ assetId: lockedAsset.id, make: 'Canon' });
      await ctx.newExif({ assetId: normalAsset.id, make: 'Canon' });
      const { album: lockedAlbum } = await ctx.newAlbum({ ownerId: user.id, isLocked: true }, [lockedAsset.id]);
      const { album: normalAlbum } = await ctx.newAlbum({ ownerId: user.id }, [normalAsset.id]);

      const response = await ctx.syncStream(auth, [
        SyncRequestType.AlbumsV2,
        SyncRequestType.AlbumsV3,
        SyncRequestType.AlbumUsersV1,
        SyncRequestType.AlbumToAssetsV1,
        SyncRequestType.AlbumAssetsV2,
        SyncRequestType.AlbumAssetExifsV1,
      ]);

      const serialized = JSON.stringify(response);
      expect(serialized).toContain(normalAlbum.id);
      expect(serialized).not.toContain(lockedAlbum.id);
      expect(serialized).not.toContain(lockedAsset.id);

      await ctx.syncAckAll(auth, response);
      await ctx.get(AlbumRepository).removeAssetIds(lockedAlbum.id, [lockedAsset.id]);
      await ctx.database.deleteFrom('album').where('id', '=', lockedAlbum.id).execute();

      const after = await ctx.syncStream(auth, [SyncRequestType.AlbumToAssetsV1, SyncRequestType.AlbumUsersV1]);
      expect(JSON.stringify(after)).not.toContain(lockedAsset.id);
    });
  });
});
