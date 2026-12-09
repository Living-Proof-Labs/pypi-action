#!/usr/bin/env bash
# SPDX-License-Identifier: Apache-2.0
set -euo pipefail

out_dir="${INPUT_OUT_DIR:-dist}"
version_override="${INPUT_VERSION:-}"
write_checksums="${INPUT_CHECKSUMS:-true}"

if [ "$write_checksums" != "true" ] && [ "$write_checksums" != "false" ]; then
  echo "Invalid checksums input '$write_checksums': expected 'true' or 'false'." >&2
  exit 2
fi

rm -rf "$out_dir"

env -u SETUPTOOLS_SCM_PRETEND_VERSION uv sync --locked --no-python-downloads

if [ -n "$version_override" ]; then
  SETUPTOOLS_SCM_PRETEND_VERSION="$version_override" \
    .venv/bin/python -m build --outdir "$out_dir" --no-isolation
else
  env -u SETUPTOOLS_SCM_PRETEND_VERSION \
    .venv/bin/python -m build --outdir "$out_dir" --no-isolation
fi

shopt -s nullglob
wheels=("$out_dir"/*.whl)
shopt -u nullglob
if [ "${#wheels[@]}" -ne 1 ] || [ ! -f "${wheels[0]}" ]; then
  echo "Expected exactly one wheel in $out_dir, found ${#wheels[@]}." >&2
  exit 1
fi

wheel_name="$(basename "${wheels[0]}")"
rest="${wheel_name#*-}"
built_version="${rest%%-*}"

if [ "$write_checksums" = "true" ]; then
  (
    cd "$out_dir"
    sha256sum *.whl *.tar.gz > SHA256SUMS
    sha256sum --strict -c SHA256SUMS
  )
  wheel_sha256="$(awk -v name="$wheel_name" '$2 == name { print $1 }' "$out_dir/SHA256SUMS")"
else
  wheel_sha256="$(sha256sum "${wheels[0]}" | awk '{ print $1 }')"
fi

if [ -n "${GITHUB_OUTPUT:-}" ]; then
  {
    echo "version=$built_version"
    echo "wheel-name=$wheel_name"
    echo "wheel-sha256=$wheel_sha256"
  } >> "$GITHUB_OUTPUT"
fi
