#!/usr/bin/env bash

set -euo pipefail
DEPLOY_HOST=your-vps-alias \
DEPLOY_DIR=/opt/replen \
DEPLOY_USER=ubuntu \
SERVICE_PREFIX=replen \
DEPLOY_NGINX_SITE=replen.your-domain.com \
DEPLOY_NGINX_TEMPLATE=nginx-replen.conf \
DEPLOY_LOG_DIR=/var/log/replen \
exec ./scripts/deploy.sh "$@"
