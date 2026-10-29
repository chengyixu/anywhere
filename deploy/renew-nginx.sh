#!/bin/sh
set -eu
case "${RENEWED_LINEAGE:-}" in
  /etc/letsencrypt/live/anywhere-selfhost)
    /usr/sbin/nginx -t
    /bin/systemctl reload nginx
    ;;
esac
