# Locked albums (fork feature)

This fork of Immich (currently v4.0.1) adds **locked albums**: albums that live inside the locked folder, hold only locked
assets, and are protected by the same PIN as the locked folder. Upstream discussion: immich-app/immich#18429
(see also #2451).

Branch: `feature/locked-albums`. Image tags: `ghcr.io/invincibear/immich:v4.0.0-locked-albums.N`.

## Design

### Data model

One additive column, `album."isLocked" boolean NOT NULL DEFAULT false`, set when the album is created and never
changed afterwards. Migration `1797600000000-AddAlbumIsLocked`.

Invariant: an album and its assets always agree. A locked album holds only `visibility = locked` assets; a normal
album never holds a locked asset. It is enforced in three places:

1. `AlbumService` filters asset ids by visibility before adding (`create`, `addAssets`, `addAssetsToAlbums`) and
   reports mismatches as `BulkIdErrorReason.VALIDATION`.
2. Every `album_asset` insert in `AlbumRepository` (`create`, `addAssetIds`, `addAssetIdsToAlbums`, `copyAlbums`)
   joins `album` and `asset` and only inserts matching pairs, so other callers (workflows, duplicate merge, asset
   copy) can't break it either.
3. Visibility changes prune memberships: moving into the locked folder removes the asset from normal albums (as
   upstream did for all albums), and moving out removes it from locked albums. This covers `PUT /assets`,
   `PUT /assets/:id` and duplicate merging.

### Access rules

A *PIN-unlocked session* is a user session whose `pinExpiresAt` is in the future (`auth.session.hasElevatedPermission`),
the same check the locked folder uses. API keys and shared links never have one.

| Path | Unlocked owner session | Owner without PIN | API key | Album member / partner | Shared link |
| --- | --- | --- | --- | --- | --- |
| `GET /albums` | locked albums excluded | excluded | excluded | excluded | n/a |
| `GET /albums?isLocked=true` | owner's locked albums | 401 | 401 | 401 | n/a |
| `GET /albums?assetId=…` | locked excluded unless `isLocked=true` | excluded | excluded | excluded | n/a |
| `GET /albums/statistics` | locked excluded | excluded | excluded | excluded | n/a |
| `GET/PATCH/DELETE /albums/:id`, `/map-markers`, assets add/remove, download | allowed | 400 | 400 | 400 | 400 |
| `PUT /albums/:id/users`, album shared link, activity | 400 (never shareable) | 400 | 400 | 400 | 400 |
| `GET /timeline/buckets?albumId=…&visibility=locked` | own assets only | 401 | 401 | 401 | 401 |
| Assets in a locked album (`/assets/:id`, thumbnails, originals, search, map, memories, people, duplicates) | unchanged upstream locked-folder rules | hidden | hidden | hidden | hidden |
| Mobile sync (`AlbumsV2/V3`, `AlbumUsersV1`, `AlbumToAssetsV1`, `AlbumAssetsV2`, `AlbumAssetExifsV1`) | never sent | never sent | never sent | never sent | n/a |
| Storage template `{{album}}` | locked album names never used | | | | |

Enforcement lives in `AccessRepository` (`album.checkOwnerAccess` takes the elevation flag; shared-album,
shared-link and activity checks always exclude locked albums) and in the album list queries
(`buildAlbumBaseQuery`, `getByAssetId`, `getByAssetIds`). As defence in depth, album- and shared-link-based asset
access also exclude `visibility = locked` assets outright, which upstream relied on "locked assets are in no album"
for.

Workflows run with an elevated system auth upstream, so a workflow can add a user's own locked assets to that
user's locked albums. It can't move them into normal albums.

### Web UI

- Locked folder page: a "Locked albums" grid with "New locked album".
- `/locked/albums/:id`: the album's locked assets, with rename, delete, lock session, and for selected assets:
  remove from album, move off locked folder, download, change date/location, delete.
- Locked folder selection bar: "Add to locked album" (album picker in locked mode, including create).
- "Move to locked folder" (selection bar and viewer): when the session is already unlocked, the confirmation offers
  an optional locked album to add the assets to.
- Moving assets off the locked folder removes them from their locked albums (server side).

The stock mobile apps never see locked albums or receive them through sync. There is no mobile UI.

## Migration, rollback and upstream merges

- `up`: `ALTER TABLE "album" ADD COLUMN IF NOT EXISTS "isLocked" boolean NOT NULL DEFAULT false`.
- `down`: deletes locked albums, then drops the column. Assets stay in the locked folder.
- `docker/locked-albums/rollback.sql` does the same plus removes the `kysely_migrations` row. Run it before going
  back to an upstream image, otherwise upstream refuses to start ("previously executed migration … is missing").

Kysely normally refuses to run a migration that sorts before one already applied. Upstream releases merged on top
of this fork can contain such migrations (written before this fork's timestamp, released after). The fork therefore
sets `allowUnorderedMigrations: true` in `DatabaseRepository.createMigrator`. The fork's migration only touches
`album."isLocked"`, so ordering relative to upstream migrations doesn't matter.

Merging a new upstream release:

1. `git fetch upstream --tags && git merge vX.Y.Z` on `feature/locked-albums` (or rebase).
2. Resolve conflicts, keep the fork migration file and its `ORDER` entry (append it after upstream's entries if
   `ORDER` conflicts).
3. If upstream added an `isLocked`-like column or locked albums of its own, stop and reconcile the schema first.
4. `mise //:open-api`, `mise //:sql` (needs a migrated Postgres), `mise //server:test`, `mise //server:test-medium`,
   `mise //web:test`, web medium tests, and the e2e API specs (`e2e/src/specs/server/api`).
5. Check the release for new album endpoints or access paths and add them to the locked album specs (v4.0.1 added
   `GET /albums/:id/contributions`, which goes through `AlbumRead` and is covered).
6. Tag `vX.Y.Z-locked-albums.1`, bump `IMAGEGENIUS_REF`/`UPSTREAM_VERSION` in `build-image.sh`, build the image.
7. Run the upgrade-path harness (below) before deploying.

### Upgrade-path harness

`docker/locked-albums/upgrade-paths.sh` rehearses every path on throwaway containers with synthetic data (two users,
normal/archived/locked assets, a shared album, a shared link, a partner and an API key), seeded by the stock image the
server runs today:

| Scenario | Path | Checks |
| --- | --- | --- |
| `stock-to-fork` | stock (today) → fork (new) | migration applied once, existing data identical, access rules |
| `fork-to-fork` | stock → fork (old) + locked album → fork (new) | no re-run, data identical, locked album kept, access rules |
| `stock-upgrade-then-fork` | stock → stock (new) → fork (new) | as above |
| `rollback-to-stock` | fork (new) + locked album → `rollback.sql` → stock (new) → fork again | column and migration row removed, only the locked album gone, locked assets still locked, stock starts, re-apply works |
| `unordered-migration` | fork (new) restarted with a fake upstream migration that sorts before the fork's | it runs, server healthy |
| `unordered-control` | stock (new) with the same kind of fake migration | stock refuses ("corrupted migrations"), proving the check discriminates |
| `companions` | fork (new) + folder album creator + ImmichFrame | album creator run completes and never touches locked assets or albums; ImmichFrame serves images, never a locked one |

```sh
STOCK_OLD=ghcr.io/imagegenius/immich@sha256:<digest running today> \
STOCK_NEW=ghcr.io/imagegenius/immich:4.0.1 \
FORK_OLD=ghcr.io/invincibear/immich:v4.0.0-locked-albums.1 \
FORK_NEW=ghcr.io/invincibear/immich:v4.0.1-locked-albums.1 \
docker/locked-albums/upgrade-paths.sh
```

Pin `AUTOALBUMS_IMAGE` and `IMMICHFRAME_IMAGE` to the digests you run. `SCENARIOS="stock-to-fork companions"` runs a
subset.

## Building the image

`docker/locked-albums/build-image.sh` builds the imagegenius all-in-one image (`final-main`, CPU machine learning
included) from a tag on this fork instead of upstream, using the same build inputs upstream pins for the base
version. Container paths and environment are identical to `ghcr.io/imagegenius/immich`.

```sh
git tag v4.0.1-locked-albums.1 && git push origin v4.0.1-locked-albums.1
FORK_REF=v4.0.1-locked-albums.1 docker/locked-albums/build-image.sh
docker push ghcr.io/invincibear/immich:v4.0.1-locked-albums.1
```

The server reports the upstream version (4.0.1), so clients pinned to the server API version keep working. The machine
learning service is unchanged; keep any external ML container on the matching upstream version.

## Deploy and rollback (generic)

Deploy: `pg_dump` the database, switch the container image to the fork tag, restart, check the logs for
`Migration "1797600000000-AddAlbumIsLocked" succeeded`.

Rollback: stop the server, run `rollback.sql` (or restore the dump), switch back to the upstream image, start.

## Known gaps

- No mobile UI; mobile users can't see or manage locked albums (they also can't see them by accident).
- One PIN for the whole locked folder; no per-album PIN.
- A locked album can't be converted to a normal album or the other way round.
- Album deletion audit rows still reach the mobile sync stream as a bare album id for a locked album that was
  deleted; no name or contents are included.
