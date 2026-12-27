#!/bin/sh
# Installed by pnpm guard:install. Do not execute scripts from a checked-out branch here.
set -eu
while read -r local_ref local_sha remote_ref remote_sha; do
  [ "$remote_ref" = refs/heads/main ] || continue
  case "$local_sha" in
    *[!0]*) ;;
    *) echo "Refusing to delete main." >&2; exit 1 ;;
  esac
  case "$remote_sha" in
    *[!0]*) git merge-base --is-ancestor "$remote_sha" "$local_sha" || {
      echo "Refusing a non-fast-forward update to main. Fetch and integrate the remote changes." >&2
      exit 1
    } ;;
  esac
  state="$(git rev-parse --git-common-dir)/ekiden"
  if [ ! -s "$state/verification-id" ] || [ ! -f "$state/verified-main" ] ||
     [ "$(cat "$state/verified-main")" != "$local_sha $(cat "$state/verification-id")" ]; then
    echo "The commit being pushed to main has not passed pnpm verify:main." >&2
    exit 1
  fi
done
