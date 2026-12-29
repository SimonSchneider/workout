# Workout

See README.md for what the app does, how it is laid out and how to run it.

## Pull requests

- Merge your own pull requests, without waiting for Simon, who doesn't review
  them. Don't request a review or ask for approval to merge.
- Squash merge, and only once the `test` and `cloudflare` checks from GitHub
  Actions have passed on the latest commit. Merging to `main` publishes the
  server image and deploys to Cloudflare, which doesn't wait for the tests.
- Ignore a failed `Workers Builds: workout` check on a pull request. It is
  Cloudflare's preview build, which the app doesn't use.
