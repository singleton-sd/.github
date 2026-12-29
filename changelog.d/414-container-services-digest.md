- **lint-contract requires job `container:` and `services:` images pinned by
  digest** (.github#414). A job's `container:` (a string, or `.image`) and
  each `services.<id>.image` name an image by a tag that can move, as a
  `docker://` step did before .github#410. This repo's own workflows already
  pin their three service images by digest; now lint-contract enforces it.
  An image without `@sha256:<64 lowercase hex>`, or set by an expression the
  lint can't check, is an error. `scripts/redis-image-pin.test.sh` stays: it
  checks that `lib-publish.yml`'s `docker run` uses the same Redis digest as
  `app-verify.yml`. This applies to this repository's own workflows only;
  callers' images are #412's concern.
