<script lang="ts">
  import { getLockedAlbumsQuery } from '#lib/queries/album.query.ts';
  import { getAuthStatusQuery } from '#lib/queries/auth.query.ts';
  import { createQuery } from '#lib/queries/client.ts';
  import { Field, FormModal, Select, Text } from '@immich/ui';
  import { mdiLockOutline } from '@mdi/js';
  import { t } from 'svelte-i18n';

  type Props = {
    onClose: (result?: { albumId?: string }) => void;
  };

  const { onClose }: Props = $props();

  const authStatus = createQuery(getAuthStatusQuery);
  const isElevated = $derived(!!authStatus.data?.isElevated);
  const lockedAlbums = createQuery(() => ({ ...getLockedAlbumsQuery(), enabled: isElevated }));

  const noAlbum = '';
  let albumId = $state(noAlbum);

  const albumOptions = $derived([
    { label: $t('no_locked_album'), value: noAlbum },
    ...(lockedAlbums.data ?? []).map(({ id, albumName }) => ({ label: albumName, value: id })),
  ]);
</script>

<FormModal
  icon={mdiLockOutline}
  title={$t('move_to_locked_folder')}
  submitText={$t('move')}
  onClose={() => onClose()}
  onSubmit={() => onClose({ albumId: albumId || undefined })}
>
  <div class="flex flex-col gap-4">
    <Text>{$t('move_to_locked_folder_confirmation')}</Text>
    {#if isElevated && (lockedAlbums.data?.length ?? 0) > 0}
      <Field label={$t('move_to_locked_album_optional')}>
        <Select bind:value={albumId} options={albumOptions} />
      </Field>
    {/if}
  </div>
</FormModal>
