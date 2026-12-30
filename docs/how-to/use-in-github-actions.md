# Use secrets in GitHub Actions

A workflow reads one environment of a project, for example Production of
"Payments API", without anyone pasting values into GitHub.

## Link the repository

Only admins who are in the project's team can link.

### With Connect GitHub

1. Open the project in the console, then the **CI** tab, and select **Connect
   GitHub**. GitHub asks you to authorize the 7key App; the first time, choose
   which repositories it may reach with **Choose repositories on GitHub**.
2. Pick the repository and the 7key environment, then where reads are allowed
   from: a branch (the repository's default branch is filled in) or one of the
   repository's GitHub environments.
3. Select **Link and write to GitHub**. The console writes `SEVENKEY_KEY` as a
   secret and `SEVENKEY_LINK` as a variable: into the repository's Actions
   secrets and variables for a branch rule, or into the GitHub environment for
   an environment rule. Both are written from your browser; the 7key server
   never sees the key and keeps no GitHub token.

If writing to GitHub fails after the link is made, the console shows
`SEVENKEY_KEY` once, as in the manual flow, so you can add it by hand.

The button appears only when the server has a GitHub App; on your own server,
see [Set up the GitHub App](#set-up-the-github-app).

### By hand

1. In the **CI** tab, select **Link manually** (or **Link a repository** when
   the server has no GitHub App), enter `owner/repo`, choose the environment,
   and say where reads are allowed from: a branch (`main`) or a GitHub
   environment (`production`).
2. Copy **SEVENKEY_KEY** into the repository's secrets (Settings, Secrets and
   variables, Actions, New repository secret). The console shows it once and
   7key does not keep it; if it is lost, unlink and link again.

## From the terminal

An admin can do the same with the `7key` CLI and the
[GitHub CLI](https://cli.github.com) logged in (`gh auth login`):

```bash
7key ci link --repo acme/api --github-env production --project payments-api --env production
7key ci link --repo acme/api --branch main
```

The CLI makes the repository key on your machine, sends the server only the
wrapped key, then stores the key with `gh secret set SEVENKEY_KEY` (on standard
input, never in the command line) and the link with
`gh variable set SEVENKEY_LINK`. With `--github-env` both go on that GitHub
environment, which must already exist; with `--branch` they go on the
repository. If `gh` cannot store the key, the link is removed again. It asks
before linking; `--yes` skips. Without `--project` and `--env` it uses the
folder linked by `7key link`.

With `--no-gh`, or without `gh`, it prints the link, the key once and the two
`gh` commands to run yourself. It shows the key only in a terminal, and refuses
before linking anything otherwise.

`7key ci links` lists the repositories linked to the project, and
`7key ci unlink --repo acme/api --branch main` removes one. In the workflow,
use `link: ${{ vars.SEVENKEY_LINK }}`.

## Add the step

```yaml
permissions:
  id-token: write
  contents: read

jobs:
  deploy:
    runs-on: ubuntu-latest
    steps:
      - uses: Linhv14/7key-action@v1
        with:
          link: ${{ vars.SEVENKEY_LINK }} # or the link shown in the console
          key: ${{ secrets.SEVENKEY_KEY }}
      - run: ./deploy.sh
```

With an environment rule, add `environment: <name>` to the job so it can read
the environment's secret and variable.

Every value becomes an environment variable for the later steps of the job.
Secret values are masked in the logs; variables are not. `id-token: write` lets
the job ask GitHub for the token that proves its repository and branch.

The Action lives in the public repository
[`Linhv14/7key-action`](https://github.com/Linhv14/7key-action),
so any repository can use it. `@v1` follows the latest 1.x release; pin
`@v1.0.0` or a commit SHA to control upgrades. Add `server:` when your vault is
not `https://7key.online`.

## Without the Action

The `7key` CLI does the same from a shell (Node 20 or later), with
`SEVENKEY_KEY` and `SEVENKEY_LINK` in the environment:

```bash
npx @7key/cli run -- npm run deploy    # values only for this command
npx @7key/cli env                      # values for the later steps
npx @7key/cli dotenv > .env            # a .env file
```

Pin a version in CI, for example `npx @7key/cli@1.3.1`.

## Set up the GitHub App

On a server you run, create the App once from the repository root:

```bash
npm run github-app                  # under your GitHub account
npm run github-app -- --org acme    # under an organization
```

A browser opens GitHub with the App filled in; select **Create GitHub App**.
The script stores the client secret on the Worker and the client ID and slug in
`.cf-state.json` (`--production`: `deploy/production.json`), then
`npm run deploy` turns the button on. The App asks for Metadata (read), Actions
(read, to list environments), Environments, Secrets and Variables (write) on
repositories, has no webhook, and only acts with the token of the person using
the console. Add `--public` when people outside your account or organization
should install it. `CLOUDFLARE_API_TOKEN` and `CLOUDFLARE_ACCOUNT_ID` work as for
`deploy`.

## What is checked

The server answers only when GitHub's signature on the token is valid, the
token was issued for this server, the repository matches exactly, and the
branch or GitHub environment matches the link. `pull_request_target` runs are
refused. Every read appears in the activity log as the repository and ref.
Unlinking stops reads at once.

## Publish a new version

From this repository, with the GitHub CLI signed in:

```bash
npm run publish:action -- 1.0.1
```

It builds, copies `action.yml`, the bundle and the README into the public
repository, tags `v1.0.1`, moves `v1`, and attaches `7key.mjs` with its
checksum to a release.

Then publish the same CLI to npm and Homebrew, after `npm login`:

```bash
npm run publish:cli -- 1.0.1              # --dry-run to only pack and print
```

It publishes the `@7key/cli` package, then writes the `sevenkey` formula (with a
`7key` alias) built from that npm tarball to the `Linhv14/homebrew-7key` tap,
creating the tap the first time.
