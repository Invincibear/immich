<script lang="ts">
  import AlbumPickerModal from '#lib/modals/AlbumPickerModal.svelte';
  import { addAssetsToAlbumsMutation } from '#lib/queries/album.query.ts';
  import { executeMutation } from '#lib/queries/client.ts';
  import { type AlbumResponseDto } from '@immich/sdk';

  type Props = {
    assetIds: string[];
    locked?: boolean;
    onClose: () => void;
  };

  const { assetIds, locked = false, onClose }: Props = $props();

  const handleClose = async (albums?: AlbumResponseDto[]) => {
    const albumIds = (albums ?? []).map(({ id }) => id);
    if (albumIds.length === 0) {
      onClose();
      return;
    }

    await executeMutation(
      () => addAssetsToAlbumsMutation({ isLocked: locked }),
      { albumIds, assetIds },
      { onSuccess: onClose },
    );
  };
</script>

<AlbumPickerModal selectedItemsCount={assetIds.length} {locked} onClose={handleClose} />
