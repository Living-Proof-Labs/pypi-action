#!/usr/bin/env bash
# SPDX-License-Identifier: Apache-2.0
#
# Build one wheel and one source archive from the caller's locked project.
# Runs in the caller's build job. uv, Python and git come from the caller's
# pinned build image; this script installs none of them.
set -euo pipefail

out_dir="${INPUT_OUT_DIR:-dist}"
version_override="${INPUT_VERSION:-}"
write_checksums="${INPUT_CHECKSUMS:-true}"
smoke_import="${INPUT_SMOKE_IMPORT:-}"

fail() {
  echo "package-python: $*" >&2
  exit "${2:-1}"
}

if [ "$write_checksums" != "true" ] && [ "$write_checksums" != "false" ]; then
  fail "Invalid checksums input '$write_checksums': expected 'true' or 'false'." 2
fi

# Never delete caller files: the destination must be new or empty.
if [ -e "$out_dir" ]; then
  if [ ! -d "$out_dir" ]; then
    fail "out-dir '$out_dir' exists and is not a directory." 2
  fi
  if [ -n "$(ls -A -- "$out_dir")" ]; then
    fail "out-dir '$out_dir' is not empty; use a fresh directory (existing files are left untouched)." 2
  fi
fi

command -v uv >/dev/null 2>&1 ||
  fail "uv is not on PATH. Run this action in a build image with Python and uv preinstalled." 2

work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT

# Fresh environment from the caller's lockfile; never reuse a developer .venv.
export UV_PROJECT_ENVIRONMENT="$work/build-env"
env -u SETUPTOOLS_SCM_PRETEND_VERSION uv sync --locked --no-python-downloads --no-install-project
build_python="$UV_PROJECT_ENVIRONMENT/bin/python"

"$build_python" -c 'import build' 2>/dev/null ||
  fail "The locked environment has no 'build' package. Add build and your build backend to the default dependency groups." 2

mkdir "$work/out"
if [ -n "$version_override" ]; then
  SETUPTOOLS_SCM_PRETEND_VERSION="$version_override" \
    "$build_python" -m build --outdir "$work/out" --no-isolation
else
  env -u SETUPTOOLS_SCM_PRETEND_VERSION \
    "$build_python" -m build --outdir "$work/out" --no-isolation
fi

shopt -s nullglob
wheels=("$work"/out/*.whl)
sdists=("$work"/out/*.tar.gz)
shopt -u nullglob
if [ "${#wheels[@]}" -ne 1 ]; then
  fail "Expected exactly one wheel, found ${#wheels[@]}."
fi
if [ "${#sdists[@]}" -ne 1 ]; then
  fail "Expected exactly one source archive, found ${#sdists[@]}."
fi

wheel_name="$(basename "${wheels[0]}")"
built_version="$("$build_python" - "${wheels[0]}" <<'PY'
import sys
import zipfile
from email.parser import Parser

with zipfile.ZipFile(sys.argv[1]) as wheel:
    name = next(n for n in wheel.namelist() if n.endswith(".dist-info/METADATA"))
    print(Parser().parsestr(wheel.read(name).decode("utf-8"))["Version"])
PY
)"

# A project that ignores the override (for example a static version) must not
# silently produce a candidate with the wrong version.
if [ -n "$version_override" ]; then
  expected_version="$("$build_python" -c \
    'import sys; from packaging.version import Version; print(Version(sys.argv[1]))' \
    "$version_override")" ||
    fail "version input '$version_override' is not a valid PEP 440 version." 2
  if [ "$built_version" != "$expected_version" ]; then
    fail "Built version '$built_version' does not match requested '$expected_version'. The project must take its version from VCS metadata."
  fi
fi

# Install the wheel alone into a clean environment, so dev dependencies and
# preinstalled packages cannot hide a missing declaration. Runtime dependencies
# are exported from the lockfile with hashes and verified by pip --require-hashes
# before installing the wheel itself with --no-deps.
# pip (not uv) installs it: uv rejects the 42-digit .devN candidate versions
# (their numeric segment exceeds 64 bits), while pip and the runtime image accept them.
"$build_python" -m venv "$work/smoke"
smoke_python="$work/smoke/bin/python"
env -u SETUPTOOLS_SCM_PRETEND_VERSION uv export --frozen --no-default-groups --no-emit-project --no-python-downloads -o "$work/smoke-requirements.txt"
"$smoke_python" -m pip install --quiet --disable-pip-version-check --require-hashes -r "$work/smoke-requirements.txt"
"$smoke_python" -m pip install --quiet --disable-pip-version-check --no-deps "${wheels[0]}"
"$smoke_python" -m pip check
if [ -n "$smoke_import" ]; then
  "$smoke_python" -c 'import importlib, sys; importlib.import_module(sys.argv[1])' "$smoke_import" ||
    fail "Importing '$smoke_import' failed in a clean environment with only the wheel's declared dependencies."
fi

if [ "$write_checksums" = "true" ]; then
  (
    cd "$work/out"
    sha256sum -- "$wheel_name" "$(basename "${sdists[0]}")" > SHA256SUMS
  )
fi
mkdir -p "$out_dir"
cp -p -- "$work"/out/* "$out_dir"/

if [ "$write_checksums" = "true" ]; then
  (cd "$out_dir" && sha256sum --strict -c SHA256SUMS)
  wheel_sha256="$(awk -v name="$wheel_name" '$2 == name { print $1 }' "$out_dir/SHA256SUMS")"
else
  wheel_sha256="$(sha256sum "$out_dir/$wheel_name" | awk '{ print $1 }')"
fi

if [ -n "${GITHUB_OUTPUT:-}" ]; then
  {
    echo "version=$built_version"
    echo "wheel-name=$wheel_name"
    echo "wheel-sha256=$wheel_sha256"
  } >> "$GITHUB_OUTPUT"
fi
