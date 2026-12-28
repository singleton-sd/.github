- **@v1 preview paths warn** (.github#322). `pages-deploy.yml` with
  `mode: preview`, `pages-build.yml` or `pages-build-app-config.yml` with
  `preview_base_path`, and `pages-visual.yml` with `preview_url` still work,
  but print a `::warning::` naming .github#277 (previews retired) and
  .github#283 (v2 removes them). The build workflows'
  warning reaches leasemate-marketing's `preview.yml`, which never calls
  `pages-deploy.yml`. Tests in `scripts/pages-preview-deprecation.test.sh`.
