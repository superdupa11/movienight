---
description: Publish Movie Night - secret-scan, verify build/tests, commit, push to GitHub, build and push the Docker image on Unraid, then update the live container and delete the old image. Use when the user asks to publish, ship, deploy, or release an update.
---

You are running the production publish flow for Movie Night. This drives a
multi-machine pipeline: local dev Mac -> GitHub -> Unraid (via the
`code-server` container, which shares Unraid's Docker socket) -> Docker Hub.
Step 6 then updates the live container, `binger`, on Unraid. Unraid has no
auto-updater, so nothing goes live until step 6 runs.

This is a shared-state operation (pushes to a public GitHub repo, publishes a
public Docker Hub image, restarts the live app). Pause for explicit user
confirmation at the two checkpoints marked below — don't push through them
silently. If this is the very first publish on a new machine, also read
"One-time machine setup" below before starting; on a machine that's already
set up, skip straight to "Steps."

## One-time machine setup (already done on the Mac mini this was built on — skip if already present)

- SSH alias `mtg-publish` in `~/.ssh/config` -> `root@10.11.10.100` (Unraid
  host). Despite the name, this is generic Unraid access, not
  MTG-project-specific — it's reused here as-is rather than adding a
  duplicate alias. If `ssh mtg-publish whoami` fails on a new machine, this
  needs to be re-bootstrapped (generate a key, add the public half to
  Unraid's `/root/.ssh/authorized_keys` via the Unraid web terminal, enable
  SSH under Unraid Settings -> Management Access).
- Docker Hub login lives inside the `code-server` container at
  `/config/.docker/config.json` (`HOME=/config` in that container, not
  `/root`) under account `brianjwalz`. It's shared across every project
  published from this container — nothing project-specific to set up here.
  If missing, run interactively from your own terminal (not via this skill,
  to avoid leaking the token to chat history):
  `ssh -t mtg-publish "docker exec -it code-server docker login -u brianjwalz"`
  using a Docker Hub access token, not the account password.
- GitHub access from inside `code-server` uses a read-only deploy key,
  **one per repo** (this project's mtg-stats siblings each have their own —
  don't reuse another project's key). For Movie Night specifically:
  - Private key: `/config/.ssh/movienight_deploy_key` (generated directly on
    Unraid via `docker exec code-server ssh-keygen ...` — it never touched
    the dev Mac).
  - Registered read-only on `superdupa11/movienight` (GitHub repo settings ->
    Deploy keys), title `unraid-code-server-movienight-readonly`.
  - Repo cloned at `/config/.local/share/code-server/movienight`, with
    `git config core.sshCommand "ssh -i /config/.ssh/movienight_deploy_key -o IdentitiesOnly=yes -o UserKnownHostsFile=/config/.ssh/known_hosts"`
    set on that clone.
  - If any of this is missing on a new machine or was wiped by a
    `code-server` container recreation (its non-`/config` filesystem state
    doesn't persist), redo it: generate the keypair on Unraid, register the
    public half with `gh repo deploy-key add <pubkey-file> --repo superdupa11/movienight --title "unraid-code-server-movienight-readonly"` (omit `--allow-write` — it must stay read-only), then re-clone with the sshCommand above.

## Key facts

| Thing | Value |
|---|---|
| Unraid SSH alias | `mtg-publish` (root@10.11.10.100) — shared, not project-specific |
| Build container | `code-server` (shares Unraid's Docker socket -> native `linux/amd64`, no cross-compile needed for the native modules in package.json) |
| Repo path inside container | `/config/.local/share/code-server/movienight` |
| GitHub repo | `superdupa11/movienight` (public) |
| Docker Hub image | `brianjwalz/movienight` |
| Unraid container | `binger`, managed from Unraid's Docker page, runs `brianjwalz/movienight:latest` |
| Deploy key | `/config/.ssh/movienight_deploy_key` inside `code-server`, read-only, registered on the GitHub repo above |

## Steps

### 1. Secret preflight — do this before anything is staged

Never trust `.gitignore` alone; verify it actively every run.

```bash
git status --porcelain=v1 -uall | grep -E '^\?\? \.env$' && echo "STOP: .env is untracked and about to be missed by review — confirm .gitignore covers it"
git check-ignore -v .env data .env.local 2>&1   # each should print a matching .gitignore rule; if any line is empty, STOP
```

Then scan every file that's about to be staged (not just changed ones — a
first-time file matters as much as a modified one) for secret-shaped values:

```bash
git add -A -n   # dry run, lists what WOULD be staged, without staging yet
git status --porcelain=v1 | awk '{print $2}' | xargs -I{} grep -lIE \
  '(PLEX_TOKEN|SESSION_SECRET|_TOKEN|_SECRET|_KEY)\s*=\s*[A-Za-z0-9_-]{12,}' {} 2>/dev/null
```

Any hit needs a human look — a placeholder like `.env.example`'s
`SESSION_SECRET=change-me-to-a-long-random-string` is fine and expected; a
real token is not. If genuinely unsure whether a match is a real secret,
stop and ask rather than deciding alone.

### 2. Verify it actually works before publishing

```bash
npm run typecheck && npm test && npm run build
```

If any of these fail, stop — don't publish a build that doesn't pass its own
gates. Fix or ask the user how to proceed; don't skip this step to save time.

### 3. Commit

```bash
git add -A
git status --short   # eyeball the full list — anything unexpected?
git commit -m "<message describing the actual change being published>"
```

If `git status` shows nothing to commit and `HEAD` already matches what's on
`origin/main`, there's nothing new to publish — confirm with the user
whether they still want to force a rebuild/republish of the current `HEAD`,
or stop here.

### 4. Push

**Checkpoint — confirm with the user before this step** (public repo).

```bash
git push origin main
```

### 5. Remote build and push (on Unraid via code-server)

**Checkpoint — confirm with the user before this step**, since it publishes
a public Docker Hub image. Ask in the same confirmation whether to go live
right after (step 6), which ends any movie night in progress, or only publish
the image and leave `binger` as it is.

```bash
ssh mtg-publish bash -s <<'REMOTE'
docker exec code-server sh -c '
  cd /config/.local/share/code-server/movienight &&
  git pull &&
  TAG=$(git rev-parse --short HEAD) &&
  docker build -t brianjwalz/movienight:latest -t brianjwalz/movienight:$TAG . &&
  docker push brianjwalz/movienight:latest &&
  docker push brianjwalz/movienight:$TAG &&
  echo "PUBLISHED_TAG=$TAG"
'
REMOTE
```

Watch for the `PUBLISHED_TAG=` line and report it — it's the rollback point
if a later image misbehaves (see step 6).

Sanity-check the architecture once, or any time a build environment change
is suspected:

```bash
ssh mtg-publish "docker exec code-server docker image inspect brianjwalz/movienight:latest --format '{{.Architecture}}/{{.Os}}'"
# expect: amd64/linux
```

### 6. Go live

Skip this and step 7 if the user chose to only publish the image. Nothing goes
live until this runs. Updating restarts `binger`, and rooms and sleep timers
live only in memory, so it ends any movie night in progress.

First see which version is running and whether this publish adds a migration.
The app applies migrations itself as it starts:

```bash
running=$(ssh mtg-publish 'docker image inspect --format "{{join .RepoTags \" \"}}" $(docker inspect --format "{{.Image}}" binger)' | tr ' ' '\n' | sed 's/.*://' | grep -vx latest | head -1)
echo "running: $running"; git diff --name-only "$running"..HEAD -- src/server/db/migrations/
```

If that lists a migration, or can't tell because `running:` is empty, back up
the database first. It's the only way back from a bad migration:

```bash
ssh mtg-publish bash -s <<'REMOTE'
docker exec binger node -e 'const D=require("better-sqlite3");new D("/data/movienight.db",{readonly:true}).backup("/data/pre-<PUBLISHED_TAG>.db").then(()=>console.log("backup ok"))'
ls -la /mnt/user/appdata/movienight/pre-<PUBLISHED_TAG>.db
REMOTE
```

Then run Unraid's own update script, the one behind the Docker page's update
button. It recreates `binger` from its saved settings. It prints nothing here,
because its output goes to the web page, so the checks after it are what count:

```bash
ssh mtg-publish bash -s <<'REMOTE'
new=$(docker image inspect --format "{{.Id}}" brianjwalz/movienight:<PUBLISHED_TAG>) || exit 1
/usr/local/emhttp/plugins/dynamix.docker.manager/scripts/update_container binger </dev/null
for i in $(seq 24); do
  health=$(docker inspect --format "{{.State.Health.Status}}" binger 2>&1)
  [ "$health" = healthy ] && break
  sleep 5
done
echo "health: $health"
echo "binger runs the new image: $([ "$(docker inspect --format "{{.Image}}" binger)" = "$new" ] && echo yes || echo no)"
docker logs --since 3m binger 2>&1 | grep -E '"level":(50|60)|Error' | tail -20
REMOTE
```

If it isn't both `healthy` and `yes`, stop: don't run step 7, show the user
the logs, and offer a rollback. To roll back, the user sets `binger`'s
Repository to `docker.io/brianjwalz/movienight:<old shortsha>` on Unraid's
Docker page, and back to `:latest` once a fixed version is published. That
doesn't undo migrations: for those, stop `binger`, copy the backup over
`movienight.db` (owner 1000:1000) and delete `movienight.db-wal` and
`movienight.db-shm`, which belong to the newer database.

### 7. Delete old images

Run this only after step 6 printed `healthy` and `yes`. Until then the old
image is the quickest rollback. Every pushed tag stays on Docker Hub, so an
image deleted here can be pulled again.

Step 6 doesn't clean up after itself. Unraid's update script looks for the old
image under the `latest` tag, and step 5's build on the same daemon has
already moved `latest` to the new one. The old image keeps its `<shortsha>`
tag and shows up as "(orphan image)" on Unraid's Docker page.

```bash
ssh mtg-publish bash -s <<'REMOTE'
img=brianjwalz/movienight
new=$(docker image inspect --format "{{.Id}}" $img:<PUBLISHED_TAG>) || exit 1
used=$(docker ps -aq | xargs docker inspect --format "{{.Image}}")
for id in $(docker images -q --no-trunc $img | sort -u); do
  [ "$id" = "$new" ] && continue
  if echo "$used" | grep -qx "$id"; then echo "kept $id: a container still uses it"; else docker rmi "$id"; fi
done
REMOTE
```

It prints nothing if there was no old image, such as after republishing the
same `HEAD`. `docker rmi` without `-f` refuses an image any container still
uses, running or stopped. If an image is kept or refused, report the container
that holds it and leave the image. Don't force it.

## Failure signatures

| Symptom | Likely cause |
|---|---|
| `npm run typecheck`/`test`/`build` fails | Real bug — fix it, don't publish around it |
| `git push` rejected (non-fast-forward) | `origin/main` has commits this checkout doesn't — `git pull --rebase` and resolve, don't force-push |
| `git pull` on Unraid fails with "could not read Username" | Deploy key / `core.sshCommand` got reset, likely because `code-server` was recreated (its non-`/config` filesystem state doesn't persist) — redo the deploy-key setup above |
| `docker login` missing inside `code-server` after a container update | Same cause as above — `/config/.docker` should survive; reconfirm before assuming a real failure |
| `docker image inspect` reports anything other than `amd64/linux` | Build ran somewhere unexpected (not natively on the Unraid host) — investigate before shipping; Unraid needs `linux/amd64` |
| Step 6 prints `no` and `binger` is still up on the old image | The update script couldn't pull `latest` from Docker Hub, so it left the container alone. Check step 5's pushes and the network, then rerun step 6 |
| `binger` is gone after step 6 (`No such object`) | The script removed the old container but couldn't start the new one. Settings are safe in `/boot/config/plugins/dockerMan/templates-user/my-binger.xml` and data in `/mnt/user/appdata/movienight`. Rerun it as `update_container binger ca_docker_run_override`, which also starts a container that wasn't running |
| Secret-shaped grep hit on a real value | Stop. Do not commit. Rotate the credential if it was ever staged/committed, even locally-only — treat as compromised. |

## After publishing

Report: the commit that was pushed, the Docker Hub tag published, the
architecture check result, whether `binger` is live on the new version and
healthy (step 6), the database backup's path if one was taken, and which old
images were deleted (step 7). If the user chose not to go live, remind them
`binger` stays on the old version until step 6 runs.
