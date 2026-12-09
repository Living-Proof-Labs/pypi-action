# SPDX-License-Identifier: Apache-2.0
FROM node:24.22.3-bookworm-slim@sha256:873f586f3794f52281bd039bf02c048a0be08fde619338f9941bad1eb6b34530 AS tooling
LABEL org.opencontainers.image.title="pypi-action"
RUN apt-get update && apt-get install -y --no-install-recommends git ca-certificates curl python3 python3-venv && rm -rf /var/lib/apt/lists/*
# uv builds and installs Python projects (package-python and its tests); pinned by multi-arch index digest.
# Integrity of this uv binary rests on that image digest plus Astral's release
# attestation for the image, not on the release-tarball checksum: the binary in
# the image is not byte-identical to the one in the release tarball.
COPY --from=ghcr.io/astral-sh/uv:0.13.13@sha256:b22461f453ec935bce4a4c3f81f6a0b108868936a28d19ba268187a561bb27af /uv /uvx /usr/local/bin/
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
