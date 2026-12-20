<script lang="ts">
  import ActionMenuItem from '#lib/components/ActionMenuItem.svelte';
  import OnEvents from '#lib/components/OnEvents.svelte';
  import UserPageLayout from '#lib/components/layouts/UserPageLayout.svelte';
  import EmptyPlaceholder from '#lib/components/shared-components/EmptyPlaceholder.svelte';
  import ButtonContextMenu from '#lib/components/shared-components/context-menu/ButtonContextMenu.svelte';
  import AssetSelectControlBar from '#lib/components/timeline/AssetSelectControlBar.svelte';
  import Timeline from '#lib/components/timeline/Timeline.svelte';
  import DeleteAssetsAction from '#lib/components/timeline/actions/DeleteAssetsAction.svelte';
  import DownloadAction from '#lib/components/timeline/actions/DownloadAction.svelte';
  import SelectAllAction from '#lib/components/timeline/actions/SelectAllAction.svelte';
  import SetVisibilityAction from '#lib/components/timeline/actions/SetVisibilityAction.svelte';
  import { assetMultiSelectManager } from '#lib/managers/asset-multi-select-manager.svelte.ts';
  import { TimelineManager } from '#lib/managers/timeline-manager/timeline-manager.svelte.ts';
  import AlbumEditModal from '#lib/modals/AlbumEditModal.svelte';
  import { deleteAlbumMutation, getLockedAlbumQuery, removeAssetFromAlbumMutation } from '#lib/queries/album.query.ts';
  import { createPreloadedQuery, executeMutation } from '#lib/queries/client.ts';
  import { Route } from '#lib/route.ts';
  import { getAssetBulkActions } from '#lib/services/asset.service.ts';
  import { getUserActions } from '#lib/services/user.service.ts';
  import { AssetVisibility } from '@immich/sdk';
  import { Button, modalManager, type ActionItem } from '@immich/ui';
  import { mdiArrowLeft, mdiDeleteOutline, mdiDotsVertical, mdiImageRemoveOutline, mdiRenameOutline } from '@mdi/js';
  import { t } from 'svelte-i18n';
  import { goto } from '$app/navigation';
  import type { PageData } from './$types';

  interface Props {
    data: PageData;
  }

  let { data }: Props = $props();

  const albumQuery = createPreloadedQuery(() => getLockedAlbumQuery(data.albumId));
  const album = $derived(albumQuery.data);

  let timelineManager = $state<TimelineManager>() as TimelineManager;
  const options = $derived({ albumId: data.albumId, visibility: AssetVisibility.Locked });

  const removeFromTimeline = (assetIds: string[]) => {
    assetMultiSelectManager.clear();
    timelineManager.removeAssets(assetIds);
  };

  const handleRemoveFromAlbum = async () => {
    const ids = assetMultiSelectManager.assets.map(({ id }) => id);
    await executeMutation(removeAssetFromAlbumMutation, [{ id: data.albumId, bulkIdsDto: { ids } }], {
      onSuccess: () => removeFromTimeline(ids),
    });
  };

  const Back: ActionItem = {
    title: $t('locked_folder'),
    icon: mdiArrowLeft,
    onAction: () => goto(Route.locked()),
  };

  const Rename: ActionItem = {
    title: $t('rename'),
    icon: mdiRenameOutline,
    onAction: () => modalManager.show(AlbumEditModal, { album }),
  };

  const Delete: ActionItem = {
    title: $t('delete_album'),
    icon: mdiDeleteOutline,
    color: 'danger',
    onAction: () =>
      executeMutation(deleteAlbumMutation, [{ id: data.albumId }], {
        confirm: {
          title: $t('delete_album'),
          prompt: `${$t('album_delete_confirmation', { values: { album: album.albumName } })} ${$t('locked_album_delete_confirmation_description')}`,
          confirmText: $t('delete'),
          confirmColor: 'danger',
        },
        onSuccess: () => void goto(Route.locked()),
      }),
  };

  const { LockSession } = $derived(getUserActions($t));

  const onSessionLocked = async () => {
    await goto(Route.photos());
  };
</script>

<OnEvents {onSessionLocked} />

<UserPageLayout
  title={album.albumName}
  actions={[Back, Rename, Delete, LockSession]}
  hideNavbar={assetMultiSelectManager.selectionActive}
  scrollbar={false}
>
  {#key data.albumId}
    <Timeline enableRouting={true} bind:timelineManager {options} assetInteraction={assetMultiSelectManager}>
      {#snippet empty()}
        <EmptyPlaceholder text={$t('no_locked_photos_message')} title={$t('nothing_here_yet')} class="mx-auto mt-10" />
      {/snippet}
    </Timeline>
  {/key}
</UserPageLayout>

{#if assetMultiSelectManager.selectionActive}
  <AssetSelectControlBar>
    {const Actions = $derived(getAssetBulkActions($t))}
    <SelectAllAction withText {timelineManager} assetInteraction={assetMultiSelectManager} />
    <Button
      leadingIcon={mdiImageRemoveOutline}
      size="medium"
      color="secondary"
      variant="ghost"
      onclick={handleRemoveFromAlbum}
    >
      {$t('remove_from_album')}
    </Button>
    <SetVisibilityAction unlock onVisibilitySet={removeFromTimeline} />
    <ButtonContextMenu icon={mdiDotsVertical} title={$t('menu')}>
      <DownloadAction menuItem />
      <ActionMenuItem action={Actions.ChangeDate} />
      <ActionMenuItem action={Actions.ChangeLocation} />
      <DeleteAssetsAction menuItem force onAssetDelete={removeFromTimeline} />
    </ButtonContextMenu>
  </AssetSelectControlBar>
{/if}
