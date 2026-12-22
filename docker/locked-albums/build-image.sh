#!/usr/bin/env bash
set -euo pipefail

FORK_REF="${FORK_REF:?set FORK_REF to a tag on the fork, e.g. v4.0.1-locked-albums.1}"
FORK_REPO="${FORK_REPO:-https://github.com/Invincibear/immich}"
UPSTREAM_VERSION="${UPSTREAM_VERSION:-v4.0.1}"
IMAGEGENIUS_REF="${IMAGEGENIUS_REF:-710affcc1f73908ba909a091bc2e7525ba664c23}"
IMAGE="${IMAGE:-ghcr.io/invincibear/immich:${FORK_REF}}"

workdir=$(mktemp -d)
trap 'rm -rf "$workdir"' EXIT

git clone -q https://github.com/imagegenius/docker-immich "$workdir"
git -C "$workdir" checkout -q "$IMAGEGENIUS_REF"

upstream_source='https://github.com/immich-app/immich/archive/${IMMICH_VERSION}.tar.gz'
fork_source="${FORK_REPO}/archive/refs/tags/\${IMMICH_VERSION}.tar.gz"
grep -qF "$upstream_source" "$workdir/Dockerfile"
sed -i "s#$upstream_source#$fork_source#" "$workdir/Dockerfile"
grep -qF "${FORK_REPO}/archive/refs/tags/" "$workdir/Dockerfile"

cd "$workdir"
inputs=$(VERSION="$UPSTREAM_VERSION" bash .github/scripts/upstream-inputs.sh)
while IFS='=' read -r name value; do
  [[ -n $value ]] || { echo "missing build input $name" >&2; exit 1; }
  export "$name=$value"
done <<<"$inputs"

VERSION="$FORK_REF" SOURCE="$FORK_REPO" docker buildx bake image-main-local \
  --set "image-main-local.tags=$IMAGE" \
  --set "image-main-local.labels.org.opencontainers.image.version=$FORK_REF"

echo "built $IMAGE"
