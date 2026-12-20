<script lang="ts">
  import { createAlbumMutation } from '#lib/queries/album.query.ts';
  import { executeMutation } from '#lib/queries/client.ts';
  import { type AlbumResponseDto } from '@immich/sdk';
  import { Field, FormModal, Input } from '@immich/ui';
  import { mdiLockOutline } from '@mdi/js';
  import { t } from 'svelte-i18n';

  type Props = {
    assetIds?: string[];
    onClose: (album?: AlbumResponseDto) => void;
  };

  const { assetIds, onClose }: Props = $props();

  let albumName = $state('');

  const onSubmit = async () => {
    await executeMutation(createAlbumMutation, [{ createAlbumDto: { albumName, isLocked: true, assetIds } }], {
      onSuccess: (album) => onClose(album),
    });
  };
</script>

<FormModal
  icon={mdiLockOutline}
  title={$t('new_locked_album')}
  submitText={$t('create')}
  disabled={albumName.trim().length === 0}
  onClose={() => onClose()}
  {onSubmit}
>
  <Field label={$t('album_name')}>
    <Input bind:value={albumName} />
  </Field>
</FormModal>
