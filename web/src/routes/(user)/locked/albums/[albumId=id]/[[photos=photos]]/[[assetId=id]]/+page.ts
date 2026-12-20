import { getLockedAlbumQuery } from '#lib/queries/album.query.ts';
import { getAuthStatusQuery } from '#lib/queries/auth.query.ts';
import { queryClient } from '#lib/queries/client.ts';
import { Route } from '#lib/route.ts';
import { authenticate } from '#lib/utils/auth.ts';
import { redirect } from '@sveltejs/kit';
import type { PageLoad } from './$types';

export const load = (async ({ params, url }) => {
  await authenticate(url);

  const { isElevated, pinCode } = await queryClient.query(getAuthStatusQuery());
  if (!isElevated || !pinCode) {
    redirect(307, Route.pinPrompt({ continue: url.pathname + url.search }));
  }

  const album = await queryClient.query(getLockedAlbumQuery(params.albumId));

  return {
    albumId: params.albumId,
    meta: {
      title: album.albumName,
    },
  };
}) satisfies PageLoad;
