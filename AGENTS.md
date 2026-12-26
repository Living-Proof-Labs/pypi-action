<!-- SPDX-License-Identifier: Apache-2.0 -->
# Agent instructions

<!-- renovate: guidelines -->
[collaboration-guidelines v10.0.55](https://github.com/Living-Proof-Labs/collaboration-guidelines/blob/v10.0.55/AGENTS.md)
applies, with its procedures, to every change in this repository.

Local additions:

- This repository hosts the reusable Living Proof Labs PyPI publication and
  verification composite actions.
- Keep OIDC credentials isolated to the final publication job and preserve all
  metadata, checksum, and provenance checks.
- Original repository content is Apache-2.0.
- Use `task setup` and `task verify` locally and in continuous integration.
- Substantive changes stay in a draft pull request until independent review.
- Do not enable new registry/security permissions or alter organization settings.
