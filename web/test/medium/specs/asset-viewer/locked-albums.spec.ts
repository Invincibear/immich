import { Route } from '#lib/route.ts';
import { factory } from '#test/common/factories.ts';
import { expect, test } from '#test/medium/fixtures.ts';
import { AssetVisibility } from '@immich/sdk';

test('creates a locked album from the locked folder', async ({ page, data, api }) => {
  data.setAuthStatus({ pinCode: true, isElevated: true });
  await page.goto(Route.locked());

  await page.getByRole('button', { name: 'new_locked_album', exact: true }).click();
  await page.getByRole('dialog').getByLabel('album_name', { exact: true }).fill('Secret');
  await page.getByRole('dialog').getByRole('button', { name: 'create', exact: true }).click();

  await page.waitForURL(/\/locked\/albums\/[0-9a-f-]+$/);
  expect(api.createAlbum).toHaveBeenCalledWith({ body: { albumName: 'Secret', isLocked: true } });
  await expect(page.getByText('Secret', { exact: true }).first()).toBeVisible();
});

test('opens a locked album and removes an asset from it', async ({ page, data, api, app }) => {
  const [asset, other] = data.addTimeline({ years: 1 });
  data.updateAssets({ ids: [asset.id, other.id], visibility: AssetVisibility.Locked });
  const album = factory.album({ albumName: 'Secret', isLocked: true });
  data.addAlbums(album).addToAlbum(album.id, [asset]);
  data.setAuthStatus({ pinCode: true, isElevated: true });

  await page.goto(Route.locked());
  await page.getByTestId('locked-albums').getByRole('link').first().click();
  await page.waitForURL(Route.viewLockedAlbum(album));

  await expect(app.timeline.thumbnail(asset)).toBeVisible();
  await expect(app.timeline.thumbnail(other)).toHaveCount(0);
  expect(api.getTimeBuckets).toHaveBeenCalledWith(
    expect.objectContaining({ params: expect.objectContaining({ albumId: album.id, visibility: 'locked' }) }),
  );

  await app.timeline.select(asset);
  await page.getByRole('button', { name: 'remove_from_album', exact: true }).click();

  await expect(app.timeline.thumbnail(asset)).toHaveCount(0);
  expect(api.removeAssetFromAlbum).toHaveBeenCalledWith({ params: { id: album.id }, body: { ids: [asset.id] } });
});

test('adds selected locked assets to a locked album', async ({ page, data, api, app }) => {
  const [asset] = data.addTimeline({ years: 1 });
  data.updateAssets({ ids: [asset.id], visibility: AssetVisibility.Locked });
  const album = factory.album({ albumName: 'Secret', isLocked: true });
  data.addAlbums([album, factory.album({ albumName: 'Holiday' })]);
  data.setAuthStatus({ pinCode: true, isElevated: true });
  await page.goto(Route.locked());

  await app.timeline.select(asset);
  await page.getByRole('button', { name: 'add_to_locked_album', exact: true }).click();
  await expect(page.getByRole('dialog').getByText('Holiday', { exact: true })).toHaveCount(0);
  await page.getByRole('dialog').getByText('Secret', { exact: true }).first().click();

  await expect.poll(() => api.addAssetsToAlbum.calls.length).toBe(1);
  expect(api.addAssetsToAlbum).toHaveBeenCalledWith({ params: { id: album.id }, body: { ids: [asset.id] } });
});

test('moves an asset to the locked folder and into a locked album', async ({ page, data, api, app }) => {
  const [asset] = data.addTimeline({ years: 1 });
  const album = factory.album({ albumName: 'Secret', isLocked: true });
  data.addAlbums(album);
  data.setAuthStatus({ pinCode: true, isElevated: true });
  await page.goto(Route.photos());

  await app.timeline.select(asset);
  await page.getByRole('button', { name: 'menu', exact: true }).click();
  await page.getByRole('menuitem', { name: 'move_to_locked_folder' }).click();
  await page.getByRole('dialog').getByRole('button', { name: 'move_to_locked_album_optional', exact: true }).click();
  await page.getByRole('option', { name: 'Secret', exact: true }).click();
  await page.getByRole('dialog').getByRole('button', { name: 'move', exact: true }).click();

  await expect(app.timeline.thumbnail(asset)).toHaveCount(0);
  expect(api.updateAssets).toHaveBeenCalledWith({ body: { ids: [asset.id], visibility: AssetVisibility.Locked } });
  await expect.poll(() => api.addAssetsToAlbum.calls.length).toBe(1);
  expect(api.addAssetsToAlbum).toHaveBeenCalledWith({ params: { id: album.id }, body: { ids: [asset.id] } });
});

test('moves an asset to the locked folder without an album when the session is not unlocked', async ({
  page,
  data,
  api,
  app,
}) => {
  const [asset] = data.addTimeline({ years: 1 });
  data.addAlbums(factory.album({ albumName: 'Secret', isLocked: true }));
  await page.goto(Route.photos());

  await app.timeline.select(asset);
  await app.timeline.selectionBar.moveToLockedFolder();

  await expect(app.timeline.thumbnail(asset)).toHaveCount(0);
  expect(api.updateAssets).toHaveBeenCalledWith({ body: { ids: [asset.id], visibility: AssetVisibility.Locked } });
  expect(api.getAllAlbums).not.toHaveBeenCalledWith(expect.objectContaining({ params: { isLocked: true } }));
  expect(api.addAssetsToAlbum).not.toHaveBeenCalled();
});
