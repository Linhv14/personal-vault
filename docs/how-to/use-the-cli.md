# Use the CLI

The `7key` command gives your own commands, AI agents and CI the secrets of a
project, decrypted on the machine that runs them.

## Install

```bash
npm install -g @7key/cli               # Node 20 or later
brew install linhv14/7key/sevenkey     # or Homebrew
```

## Sign in and link a folder

```bash
7key login                                    # 7key.online
7key login --server https://vault.example.com # or your own server
cd ~/code/payments
7key link
```

If your organization signs in through single sign-on, run `7key login --sso`
instead: it opens your identity provider in the browser, then asks for your
master password, which still decrypts the vault on your machine.

The CLI remembers the server from the login, and `.7key.json` records it for
the folder, so you name your server once. `npm run deploy` prints the login
line with your Worker's address; `SEVENKEY_SERVER` overrides it for one
command.

`7key login` asks for your email and master password once. The session lasts
30 days and lives in the macOS Keychain, the Linux Secret Service keyring
(`secret-tool`). Without a keyring, login stops and asks you to install
`secret-tool`; `--insecure-file-store` (or `SEVENKEY_INSECURE_FILE_STORE=1`)
keeps the session unencrypted in a file only you can read instead.

`7key link` lists your organizations, projects and environments and writes the
choice to `.7key.json`. Move with the arrow keys (or `j`/`k`), press Enter to
choose and Esc to cancel; in a list of more than ten, type to filter. Without a
terminal (CI, a pipe, an agent), it stops and names the flag to pass instead:
`--org`, `--project` or `--env`. The file holds names and ids, never a secret, so commit
it and teammates only need `7key login`. 7key looks for it in the current
folder and its parents.

## Run with secrets

```bash
7key run -- npm run dev          # secrets as environment variables
7key dotenv > .env               # or as a .env file
7key secrets                     # names and agent hosts, no values
7key run --env production -- npm run migrate
```

## Read one value or fill a template

```bash
7key read STRIPE_KEY                                  # linked project and environment
7key read 7key://payments-api/production/STRIPE_KEY   # <project>/<env>/<NAME>
7key inject -i config.yml.tpl -o config.yml
```

`7key read` prints the value alone, without a trailing newline when piped, so
`"$(7key read STRIPE_KEY)"` works in scripts. `7key inject` reads a template
from `-i` or standard input and replaces `{{ 7key:NAME }}` with a value from
the linked project and environment (or `--project` and `--env`), and
`{{ 7key://<project>/<env>/<NAME> }}` with a value from anywhere you have
access to. When a reference is unknown, it lists every one and writes nothing.
With `-o`, the file is created readable only by you; pass `--force` to replace
an existing one.

## Add or change secrets

```bash
7key import .env --dry-run        # show what would change, by name only
7key import .env                  # asks before writing; --yes skips the question
printf %s "$TOKEN" | 7key set API_TOKEN
7key set API_TOKEN                # in a terminal: asks for the value, hidden
7key unset OLD_TOKEN LEGACY_URL   # asks before deleting; --yes skips the question
```

`7key import` reads a `.env` file (`NAME=value`, single or double quotes,
`\n` `\t` `\"` `\\` escapes inside double quotes, `export ` prefixes, `#`
comments, empty values) and compares it with the linked environment. It prints
how many names it would add, change and leave as they are, and the names in
each group, never a value. Names the environment has but the file lacks are
kept, and a changed secret keeps its note and agent hosts. A duplicate or
invalid name stops the import with its line number before anything is sent.

`7key set` reads the value from standard input, so it never sits on the command
line or in your shell history; one trailing newline is dropped. An empty value
is refused unless you pass `--allow-empty`. Both commands encrypt on your
machine, like the console, and take `--project`, `--env` and `--org`. A
protected environment refuses writes until you turn protection off in the
console.

## Name a project without linking

`--org`, `--project` and `--env` take an id, a handle or the name:

| Form   | Example           | Notes                              |
| ------ | ----------------- | ---------------------------------- |
| id     | `8f0c2b1e-…`      | Survives renames; best for scripts |
| handle | `trust1-portal`   | The name, lowercase with dashes    |
| name   | `"Trust1 Portal"` | Case does not matter               |

```bash
7key run --project trust1-portal --env production -- ./deploy.sh
```

In the console, a project's **More** menu has **Copy CLI command** and **Copy
project ID**. When two projects share a handle, 7key asks for `--org` or the id.

## Manage organizations, teams and projects

```bash
7key org list
7key team create "Core" --org acme
7key project create "Payments API" --org acme --team core
7key team list
7key project list
7key project delete payments-api
```

Only organization admins can create teams and delete projects. Deleting removes
the project's secrets and repository links for good, so it names the team and
the number of secrets and asks first. `--yes` skips the question only for a
project without secrets; add `--force` for one that has them.

`7key org delete <ref>` deletes an organization you own, once it has no teams and
no other members. It always asks for your master password in the terminal, so a
script or an AI agent cannot do it with the stored session.

## AI agents

```bash
7key agent -- claude
```

The agent gets placeholders instead of values, and a local proxy puts the real
value only into requests to the hosts allowed for each secret. While it runs,
your login is taken out of the keychain so the agent cannot use `7key run`. See
[Use secrets with AI agents](use-secrets-with-ai-agents.md).

## CI

In GitHub Actions, use the [7key Action](use-in-github-actions.md), or the CLI
with `SEVENKEY_LINK` and `SEVENKEY_KEY` set: `run`, `env` and `dotenv` then
authenticate with GitHub OIDC instead of a login.

## Sign out

```bash
7key whoami     # account, session expiry and linked project
7key logout     # revokes the session on the server and removes it locally
```

While you are logged in, any program you run can use the session, as it could
read a `.env` file. Log out on shared machines.
