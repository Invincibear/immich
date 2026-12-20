<script lang="ts">
  import AlbumCard from '#lib/components/album-page/AlbumCard.svelte';
  import LockedAlbumCreateModal from '#lib/modals/LockedAlbumCreateModal.svelte';
  import { getLockedAlbumsQuery } from '#lib/queries/album.query.ts';
  import { createQuery } from '#lib/queries/client.ts';
  import { Route } from '#lib/route.ts';
  import { Button, Text, modalManager } from '@immich/ui';
  import { mdiPlus } from '@mdi/js';
  import { t } from 'svelte-i18n';
  import { goto } from '$app/navigation';

  const lockedAlbums = createQuery(getLockedAlbumsQuery);
  const albums = $derived(lockedAlbums.data ?? []);

  const onCreate = async () => {
    const album = await modalManager.show(LockedAlbumCreateModal, {});
    if (album) {
      await goto(Route.viewLockedAlbum(album));
    }
  };
</script>

<section class="mb-4 px-2" data-testid="locked-albums">
  <div class="flex items-center justify-between gap-2">
    <Text size="large" fontWeight="medium">{$t('locked_albums')}</Text>
    <Button leadingIcon={mdiPlus} size="small" variant="ghost" color="secondary" onclick={onCreate}>
      {$t('new_locked_album')}
    </Button>
  </div>
  {#if albums.length > 0}
    <div class="grid grid-cols-[repeat(auto-fill,minmax(10rem,1fr))] gap-1">
      {#each albums as album (album.id)}
        <a href={Route.viewLockedAlbum(album)} data-sveltekit-preload-data="hover">
          <AlbumCard {album} showItemCount />
        </a>
      {/each}
    </div>
  {/if}
</section>
