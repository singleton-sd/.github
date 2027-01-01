#!/usr/bin/env bash
# Passing fixture for app-image-test.yml self-test (.github#528).
set -euo pipefail
if [ "${IMAGE_TEST_REQUIRED:-}" != "1" ]; then
  echo "::error::IMAGE_TEST_REQUIRED must be 1 so a skipped image test fails."
  exit 1
fi
echo "OK image test fixture"
