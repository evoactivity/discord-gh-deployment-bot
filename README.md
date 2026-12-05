<div align="center">
  <img src="./banner.png" alt="Deploy Approvals Bot — GitHub Deployment Notifications for Discord" width="600" />
  <h1 align="center">Deploy Approvals Bot</h1>
</div>

A Discord bot that posts to a channel when a GitHub Actions deployment is waiting for someone to approve it. It edits that message as the deployment moves on, and posts a new message when the deployment succeeds, fails, is rejected, expires or is cancelled.

The bot only reads from GitHub. It can't approve, reject or cancel anything, so approvals still happen on GitHub.

- [How it works](#how-it-works)
- [Requirements](#requirements)
- [GitHub setup](#github-setup)
  - [Rate limit](#rate-limit)
- [Discord setup](#discord-setup)
  - [Create the application](#create-the-application)
  - [Add the bot to your server](#add-the-bot-to-your-server)
  - [Choose the channel](#choose-the-channel)
- [Running the bot](#running-the-bot)
  - [Files](#files)
  - [Start it](#start-it)
  - [Settings](#settings)
  - [Health](#health)
  - [Upgrading](#upgrading)
  - [Backups](#backups)
  - [Changing the token](#changing-the-token)
- [What the bot posts](#what-the-bot-posts)
- [Logs](#logs)
- [Troubleshooting](#troubleshooting)
- [Development](#development)
  - [Scripts](#scripts)
  - [Database changes](#database-changes)
  - [GitHub Actions](#github-actions)
- [License](#license)

## How it works

Every few minutes the bot asks the GitHub API for workflow runs in one repository that are waiting on an environment protection rule. For each environment that needs a person to review it, the bot posts a message to one Discord channel.

On later checks it follows each deployment it has posted about until it finishes. When the state changes, it edits the original message. When the deployment reaches a final state, it also posts a new message, so the channel gets a notification.

The bot keeps track of what it has posted in a SQLite database. After a restart it carries on from where it stopped, without posting the same deployment twice.

## Requirements

| Requirement                                      | Why                                                                                                                                             |
| ------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------- |
| A public GitHub repository                       | The bot reads it without a token, and GitHub hides private repositories from anonymous requests. Private repositories are not supported.        |
| At least one environment with required reviewers | The bot only reports environments that wait for a person. An environment held only by a wait timer continues on its own, so the bot ignores it. |
| A Discord server                                 | You need to be able to add a bot to it, or know an admin who can.                                                                               |
| A machine with Docker and Docker Compose         | It runs the bot. It needs outbound HTTPS to `api.github.com` and Discord, and no inbound ports.                                                 |

## GitHub setup

There's nothing to set up on GitHub, and the bot needs no token.

Everything the bot reads about a public repository is public data. It uses these endpoints, all with `GET`:

| Endpoint                                                                | What the bot reads                          |
| ----------------------------------------------------------------------- | ------------------------------------------- |
| `/repos/{owner}/{repo}`                                                 | Whether the repository exists and is public |
| `/repos/{owner}/{repo}/environments`                                    | Which environments have required reviewers  |
| `/repos/{owner}/{repo}/actions/runs?status=waiting`                     | Runs waiting on an environment              |
| `/repos/{owner}/{repo}/actions/runs/{run_id}`                           | A run's status                              |
| `/repos/{owner}/{repo}/actions/runs/{run_id}/pending_deployments`       | Who can review each waiting environment     |
| `/repos/{owner}/{repo}/actions/runs/{run_id}/approvals`                 | Who approved or rejected, and their comment |
| `/repos/{owner}/{repo}/deployments` and `.../deployments/{id}/statuses` | Whether the deploy job succeeded or failed  |

Running without a token means the bot can't leak one, and can't be given one with more access than it needs.

### Rate limit

GitHub allows 60 requests an hour from each IP address without a token. Every program on the same IP address that calls the GitHub API without a token shares that limit.

When nothing is waiting, each check costs one request. A deployment the bot is following costs about four more per check until it finishes. With the default interval of 180 seconds, an idle bot uses 20 requests an hour. The bot won't accept an interval shorter than 120 seconds.

If fewer than 5 requests are left in the hour, or GitHub refuses a request because the limit is used up, the bot waits until the limit resets and logs a warning.

## Discord setup

These steps are for the person who manages the Discord server.

### Create the application

1. Go to the [Discord developer portal](https://discord.com/developers/applications) and click **New Application**. Give it a name, which becomes the bot's name in your server.
2. On the **Installation** tab:
   1. Untick **User Install**. The bot only works in a server.
   2. Set **Install Link** to **None**. You'll add the bot with the link in the next section.
3. On the **Bot** tab:
   1. Turn off **Public Bot**, so only you can add it to servers. Discord refuses this setting until the install link is **None**.
   2. Leave all three **Privileged Gateway Intents** turned off. The bot needs none of them.
   3. Click **Reset Token** and copy the token. Give it to the person running the bot through a password manager or another private channel. Anyone with the token can post as the bot.
4. On the **General Information** tab, copy the **Application ID** for the next step.

### Add the bot to your server

Open this link with your application ID in place of `APP_ID`, then choose your server:

```
https://discord.com/oauth2/authorize?client_id=APP_ID&scope=bot&permissions=19456
```

`19456` asks for three permissions and nothing else:

| Permission    | Why the bot needs it                                     |
| ------------- | -------------------------------------------------------- |
| View Channels | To see the channel it posts in                           |
| Send Messages | To post and edit its own messages                        |
| Embed Links   | To show each deployment as an embed with links to GitHub |

The authorise screen also lists **Create commands**. Discord adds this to every bot invite and it can't be removed. It lets an app register slash commands in your server. This bot has no commands and never registers any. Under **Server Settings → Integrations** you can see an app's commands and limit who can use them.

Don't give the bot the **Administrator** permission, or a role that has it. The bot checks at startup and refuses to run with it, because Administrator grants every permission in every channel.

### Choose the channel

1. If the channel is private, open its **Edit Channel → Permissions** and add the bot with **View Channel**, **Send Messages** and **Embed Links**.
2. Turn on **User Settings → Advanced → Developer Mode**.
3. Right-click the channel and choose **Copy Channel ID**. Give the ID to the person running the bot.

The bot never mentions anyone. It blocks every mention, so text from GitHub such as a commit title containing `@everyone` can't ping the channel.

## Running the bot

These steps are for the person running the bot. You'll need the bot token and channel ID from the Discord setup.

### Files

Make a folder on the Docker host with this layout:

```
discord-gh-deployment-bot/
├── compose.yaml            from this repository
├── .env                    settings, no secrets
├── secrets/
│   └── discord_token       the bot token, on one line
└── data/                   empty, the bot keeps its database here
```

`.env` needs two settings:

```sh
GITHUB_REPO=emberjs/ember.js
DISCORD_CHANNEL_ID=123456789012345678
```

The container runs as user ID 10001, a number no normal account on the host is likely to use, and needs to read the token and write to `data/`. On Linux, set the owner and permissions like this:

```sh
sudo chown 10001:10001 secrets/discord_token data
sudo chmod 400 secrets/discord_token
sudo chmod 750 data
```

The token is mounted into the container as a [Compose secret](https://docs.docker.com/compose/how-tos/use-secrets/) and read from a file. It never becomes an environment variable, so it doesn't show up in `docker inspect`.

### Start it

```sh
docker compose up -d
docker compose logs -f bot
```

On startup the bot logs each step. It connects to Discord first, then checks the repository on GitHub, and logs `Watching environments that require a reviewer` with the environments it found. Its first check posts any deployment that is already waiting for review.

### Settings

`compose.yaml` passes these settings from `.env` to the container:

| Setting                 | Required | Default  | What it does                                         |
| ----------------------- | -------- | -------- | ---------------------------------------------------- |
| `GITHUB_REPO`           | yes      |          | Repository to watch, in the form `owner/repo`        |
| `DISCORD_CHANNEL_ID`    | yes      |          | Channel to post in                                   |
| `BOT_IMAGE_TAG`         | no       | `latest` | Image version to run, see [Upgrading](#upgrading)    |
| `POLL_INTERVAL_SECONDS` | no       | `180`    | Seconds between checks, at least `120`               |
| `LOG_LEVEL`             | no       | `info`   | `trace`, `debug`, `info`, `warn`, `error` or `fatal` |

`compose.yaml` sets these for you:

| Setting              | Value                        | What it does                      |
| -------------------- | ---------------------------- | --------------------------------- |
| `DISCORD_TOKEN_FILE` | `/run/secrets/discord_token` | File the bot reads its token from |
| `DATABASE_PATH`      | `/data/bot.sqlite`           | SQLite database location          |

Outside Docker you can set `DISCORD_TOKEN` directly instead of `DISCORD_TOKEN_FILE`. Setting both is an error.

### Health

The image has a Docker healthcheck. Before each wait, the bot writes `data/heartbeat.json` with the time of its next check. The healthcheck passes until that time is more than two minutes past. A long wait for the GitHub rate limit to reset still counts as healthy, but a bot that has stopped checking doesn't.

```sh
docker compose ps
```

The `STATUS` column shows `healthy` about a minute after a successful start. Docker Compose doesn't restart an unhealthy container on its own, so use this with your monitoring.

### Upgrading

The publish workflow tags each image three ways:

| Tag               | Points to                             |
| ----------------- | ------------------------------------- |
| `latest`          | The newest build of the `main` branch |
| `sha-1a2b3c4`     | The build of that commit              |
| `1.2.3` and `1.2` | A release, once releases are tagged   |

Pin a specific tag in production, so the version only changes when you choose:

```sh
BOT_IMAGE_TAG=sha-1a2b3c4
```

Then pull and restart:

```sh
docker compose pull
docker compose up -d
```

The bot updates its database on startup when a new version needs it, and logs each change as `Applied database migration`. An older image refuses to open a database that a newer one has changed. To roll back past a database change, restore a backup from before the upgrade.

### Backups

Everything the bot keeps is in `data/`. To copy the database while the bot is running, run this from the folder with `compose.yaml`:

```sh
rm -f data/backup.sqlite
docker compose exec bot node -e "new (require('node:sqlite').DatabaseSync)('/data/bot.sqlite').exec(\"VACUUM INTO '/data/backup.sqlite'\")"
```

This writes a complete copy to `data/backup.sqlite`, which you can move off the host or open in any SQLite tool. It refuses to overwrite an existing copy, which is why the first line deletes the old one. Copying `bot.sqlite` on its own while the bot runs can miss recent changes, because SQLite keeps them in `bot.sqlite-wal` until it merges them.

### Changing the token

1. In the Discord developer portal, open the **Bot** tab and click **Reset Token**. The old token stops working straight away.
2. Replace the contents of `secrets/discord_token` with the new token.
3. Run `docker compose up -d --force-recreate`.

## What the bot posts

The first message about a deployment is its status message. The bot edits it each time the state changes. For a final state, it also posts a short outcome message that links back to the status message.

| State                | Message starts with | Edits the status message | Posts an outcome message |
| -------------------- | ------------------- | ------------------------ | ------------------------ |
| Waiting for approval | 🔔                  | first post               | no                       |
| Approved, deploying  | 🚀                  | yes                      | no                       |
| Deployed             | ✅                  | yes                      | yes                      |
| Deploy failed        | ❌                  | yes                      | yes                      |
| Rejected             | 🚫                  | yes                      | yes                      |
| Expired              | 💤                  | yes                      | yes                      |
| Cancelled            | ⏹️                  | yes                      | yes                      |

The status message shows the repository, environment, branch and commit, who started the run, how long it has waited, and the reviewers. While a deployment waits it also shows when it expires. GitHub fails a job that waits more than 30 days for a review. Once someone decides, the message names them and quotes their comment.

A few cases are worth knowing:

| Case                                 | What happens                                                                                                                                     |
| ------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------ |
| Expired                              | The run ended without anyone approving or rejecting it, either because it timed out or because someone cancelled the run.                        |
| Cancelled                            | The run was cancelled after the deployment was approved.                                                                                         |
| A run is re-run                      | The new attempt gets its own message. If the bot didn't see how the earlier attempt ended, the earlier message says it was replaced by a re-run. |
| Someone deletes a status message     | The bot posts a new one the next time that deployment changes.                                                                                   |
| Discord is down or refuses a message | The bot logs an error and tries again on its next check.                                                                                         |

## Logs

The bot writes one JSON object per line. `trace`, `debug` and `info` lines go to stdout, and `warn`, `error` and `fatal` lines go to stderr. `docker compose logs` shows both.

At the default `info` level the bot logs startup, every Discord message it posts or edits, every change of state, and a summary after each check. At `debug` it also logs every GitHub request with the number of requests left this hour.

The bot never logs its token. Fields named `token`, `discordToken` or `authorization` are replaced with `[redacted]` in case one is ever passed to the logger by mistake.

JSON lines are hard to read directly. Any of these tools make them readable:

```sh
# pino-pretty, needs Node
docker compose logs -f --no-log-prefix bot | npx pino-pretty --ignore pid,hostname

# hl, a single binary. -P prints to the terminal instead of opening a pager
docker compose logs -f --no-log-prefix bot | hl -P

# jq, keeping any lines that aren't JSON
docker compose logs -f --no-log-prefix bot | jq -R 'fromjson? // .'
```

## Troubleshooting

When the bot can't start, it logs one `fatal` line listing the problems and exits with code 1. The `restart: unless-stopped` policy in `compose.yaml` then starts it again, so fix the cause and the next start picks it up.

| Message                                                                               | What to do                                                                                       |
| ------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------ |
| `Configuration is invalid`                                                            | The `problems` field names each setting that is missing or wrong. Check `.env`.                  |
| `... was not found. Check GITHUB_REPO, and note that private repos are not supported` | Check the spelling of `GITHUB_REPO`, and that the repository is public.                          |
| `Discord refused DISCORD_TOKEN`                                                       | The token is wrong or was reset. Reset it on the **Bot** tab and update `secrets/discord_token`. |
| `The bot cannot see channel ...`                                                      | Check `DISCORD_CHANNEL_ID`, and that the bot was added to the server that channel is in.         |
| `... is not a text channel in a server`                                               | The ID belongs to something else, such as a voice channel or a category.                         |
| `The bot is missing the ... permission in #...`                                       | Give the bot that permission in the channel, see [Choose the channel](#choose-the-channel).      |
| `The bot has the Administrator permission in this server`                             | Remove Administrator from the bot's role. It only needs the three permissions above.             |
| `The database has migrations this version of the bot does not have`                   | A newer version changed the database. Run that version or newer, or restore a backup.            |

Some problems don't stop the bot. It logs them as warnings and keeps going:

| Warning                                                           | What it means                                                                                                                                 |
| ----------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------- |
| `No environment in this repo requires a reviewer yet`             | The bot has nothing to report. It keeps checking, so adding a required reviewer later works without a restart.                                |
| `GitHub rate limit reached`, `Few GitHub requests left this hour` | The bot is waiting for the hourly limit to reset.                                                                                             |
| `Could not check the repo on GitHub, will try again`              | GitHub couldn't be reached at startup. The bot tries again after one interval.                                                                |
| `Ignoring open deployments from a repo the bot no longer watches` | `GITHUB_REPO` changed while deployments from the old repo were still waiting or deploying. The bot leaves their Discord messages as they are. |

## Development

These are the versions the project is developed and tested with:

| Tool                                                         | Version | Needed for                                                                             |
| ------------------------------------------------------------ | ------- | -------------------------------------------------------------------------------------- |
| [Node.js](https://nodejs.org/en/download)                    | 24.22.3 | Running the bot and its tests                                                          |
| [pnpm](https://pnpm.io/installation)                         | 10.24.0 | Installing dependencies and running scripts                                            |
| [proto](https://moonrepo.dev/docs/proto/install)             | 0.62.3  | Optional. `proto install` installs the Node and pnpm versions pinned in `.prototools`. |
| [Docker](https://docs.docker.com/get-started/get-docker/)    | 29.8.2  | Building and trying the container                                                      |
| [dotenvx](https://dotenvx.com/docs/install)                  | 2.38.2  | Optional, for keeping `.env` encrypted                                                 |
| [GitHub CLI](https://cli.github.com/)                        | 2.96.0  | Changing workflows, with the extension below                                           |
| [gh-actions-lock](https://github.com/github/gh-actions-lock) | 0.5.1   | Updating `.github/workflows/actions.lock` after a workflow change                      |

To get started:

```sh
pnpm install
cp .env.example .env    # then fill in the values
pnpm start
```

`pnpm start` reads `.env` if it exists. To keep `.env` encrypted with [dotenvx](https://dotenvx.com), run `dotenvx run -- node src/index.ts` instead.

To try the container with your own token, build it locally with the `compose.local.yaml` override. It takes the token from your environment instead of a secret file:

```sh
dotenvx run -- docker compose -f compose.yaml -f compose.local.yaml up --build
```

### Scripts

| Command                            | What it does                                                                        |
| ---------------------------------- | ----------------------------------------------------------------------------------- |
| `pnpm start`                       | Runs the bot                                                                        |
| `pnpm test`                        | Runs the tests with Node's built-in test runner                                     |
| `pnpm lint`                        | Checks formatting with oxfmt and code with oxlint                                   |
| `pnpm format`                      | Fixes formatting and the lint problems oxlint can fix                               |
| `pnpm typecheck`                   | Checks types with TypeScript                                                        |
| `pnpm migration:new <description>` | Creates an empty migration file in `src/migrations/`                                |
| `pnpm preview:messages`            | Posts an example of every message to the configured channel, without calling GitHub |

Run `pnpm lint`, `pnpm typecheck` and `pnpm test` before committing. CI runs all three.

### Database changes

Migrations are SQL files in `src/migrations/`, named `yyyy-MM-dd-HH-mm-ss-description.sql` in UTC. The bot applies new ones in name order when it starts, and records each one in the `migrations` table. `pnpm migration:new add reviewer index` creates a correctly named empty file. Don't edit a migration that has been released, add a new one instead.

The state list in the first migration's `CHECK` constraint must match `DEPLOYMENT_STATES` in `src/tracker.ts`. A test fails if they differ.

### GitHub Actions

`.github/workflows/ci.yml` runs lint, type checks, tests and the lockfile check when a pull request is opened or pushed to. A new push cancels the checks still running for the previous one. `.github/workflows/publish.yml` runs those checks on pushes to `main` and on `v*` tags, then builds `linux/amd64` and `linux/arm64` images and pushes them to `ghcr.io/evoactivity/discord-gh-deployment-bot`.

The workflows reference actions by version tag, and `.github/workflows/actions.lock` pins each tag to an exact commit. After changing any `uses:` line, run `gh actions-lock` and commit the updated lockfile. CI fails if the lockfile doesn't match the workflows. The command comes from the `gh` extension [github/gh-actions-lock](https://github.com/github/gh-actions-lock).

Dependabot opens weekly pull requests for actions, npm packages and the Node base image, a week after each release. When it updates the Node version in the `Dockerfile`, update `.prototools` and `node-version` in `ci.yml` to match on the same pull request. Dependabot can't read those two files, and `src/node-version.test.ts` fails until all three agree.

## License

[MIT](LICENSE)
