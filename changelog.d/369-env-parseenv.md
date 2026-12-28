- **pages-build-app-config: the committed `.env*` check reads the files as Vite 8 does** (.github#369).
  It now parses `.env`, `.env.local`, `.env.production` and `.env.production.local` with `node:util` `parseEnv`, lets the later file win for a key, and expands `$VAR` as Vite's bundled dotenv-expand does. It replaces a Python model of dotenv.
  - The build fails only when the value Vite would have read is non-empty once trimmed, and the error names the file it comes from.
  - `$VAR` also sees what Vite's `loadEnv` copies from the files first (`NODE_ENV` as `VITE_USER_NODE_ENV`, `BROWSER`, `BROWSER_ARGS`). `NODE_ENV` is `production` when unset, as a Vite build (and `astro build`) sets it before `loadEnv`. Variables only `pnpm build` sets (`npm_*`, `INIT_CWD`) expand empty in the check.
  - A CR anywhere in a line, even inside the key name, is dropped as parseEnv drops it, so `PUBLIC_TURNSTILE_\rSITE_KEY=0xabc` still fails.
  - Lines Vite never sets no longer fail the build: a BOM before the key, `export<TAB>KEY=`, `KEY: x`, `KEY=""x`, `KEY='' ''`, `KEY=$UNSET`, and a key after a lone CR (parseEnv drops the CR and joins the lines).
  - An empty value in a later file now hides a non-empty one in an earlier file, as it does in the build.
  - Checked against Vite 8.3.8's `loadEnv` on 3000 random `.env` sets, with no mismatches.
  - When a file names one of the keys and the build's Vite is older than 8 or missing, the step warns that lines only dotenv reads are not checked. A value the check finds still fails. It finds Vite the way the build does: the one `astro` resolves, else the project's. A Node without `parseEnv` (before 20.12) gets a warning and no check. leasemate-marketing locks Vite 8.3.8 through Astro 7.
  - `$VAR` expands with the build step's variables (`PREVIEW_BASE_PATH` added), not the check's own, and the other unset key is empty, as in the build.
  The tests now run each case against every one of the four files, and cover the lone CR as parseEnv reads it.
