# SPDX-License-Identifier: Apache-2.0
FROM node:24.22.3-bookworm-slim@sha256:873f586f3794f52281bd039bf02c048a0be08fde619338f9941bad1eb6b34530 AS tooling
LABEL org.opencontainers.image.title="pypi-action"
RUN apt-get update && apt-get install -y --no-install-recommends git ca-certificates curl python3 python3-venv && rm -rf /var/lib/apt/lists/*
COPY tools/tooling/install-task.sh /tmp/install-task.sh
RUN --mount=type=secret,id=ca,required=false \
    if [ -f /run/secrets/ca ]; then export CURL_CA_BUNDLE=/run/secrets/ca; fi; \
    bash /tmp/install-task.sh && rm /tmp/install-task.sh
COPY .github/actions/check-pypi-metadata/uploader-constraints.txt /tmp/uploader-constraints.txt
RUN --mount=type=secret,id=ca,required=false \
    if [ -f /run/secrets/ca ]; then export SSL_CERT_FILE=/run/secrets/ca PIP_CERT=/run/secrets/ca; fi; \
    python3 -m venv /opt/pypi-action/venv && \
    /opt/pypi-action/venv/bin/pip install --no-cache-dir -c /tmp/uploader-constraints.txt twine==7.0.0 && \
    rm /tmp/uploader-constraints.txt
ENV PYPI_ACTION_TWINE=/opt/pypi-action/venv/bin/twine
WORKDIR /work
COPY package*.json ./
RUN --mount=type=secret,id=ca,required=false \
    if [ -f /run/secrets/ca ]; then export NODE_EXTRA_CA_CERTS=/run/secrets/ca; fi; \
    npm ci --ignore-scripts
COPY . .
CMD ["task", "verify"]
