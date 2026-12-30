- **`scripts/git-data.mjs`: commit a folder and tag it without git** (.github#450, part of .github#440).
  It checks the folder with `verify-artifacts.mjs`, then makes the blobs, tree and commit through GitHub's REST API and moves the branch, never forced. The optional tag comes last, and a run that stopped in between can be repeated. No workflow calls it yet.
