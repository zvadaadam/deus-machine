# Artifact sharing — plan for the next build

_Written 2026-12-10, when PR #528 deleted the Share prototype. Nothing here is built: today an
artifact leaves Deus only as a downloaded file. Read this before building external sharing again._

## What the prototype was

- A Cloudflare Worker, `deus-artifact-share` (`apps/artifact-share`), serving baked HTML snapshots
  from the R2 bucket `deus-shared-artifacts` on `artifacts.deusmachine.ai` and
  `*.artifacts.deusmachine.ai`, with one manifest of versions per share
  (`shares/<id>/manifest.json`; `?v=N` pins a version).
- The desktop uploaded with a bearer token from `DEUS_ARTIFACT_SHARE_TOKEN`, checked against the
  Worker's one `UPLOAD_TOKEN`. With no `DEUS_ARTIFACT_SHARE_URL` it handed out
  `http://127.0.0.1:<port>/s/<id>` instead, served by the backend's `/s/` route.
- Nothing deployed the Worker and `artifacts.deusmachine.ai` has no DNS, so every link a person
  ever got was the loopback one: it opens only on that Mac, and only until the port changes at the
  next launch. Share never worked in any build.

The code stays readable at tag `v0.3.34` (`git show v0.3.34:<path>`):

- `apps/artifact-share/src/index.ts`: the Worker, its manifest and its headers. Start from it.
- `apps/backend/src/services/artifacts/share.ts`: bake and upload.
- `apps/backend/src/routes/shared-artifacts.ts`: the loopback route. Do not bring it back.

## Rules

**Its own apex domain.** Never serve a person's or an agent's HTML under `deusmachine.ai`. One
phishing page can get a domain flagged by Google Safe Browsing or blocked by company firewalls, and
`deusmachine.ai` carries the landing page and web app (`deusmachine.ai`, `app.deusmachine.ai`),
sign-in (`cloud.deusmachine.ai`), the platform API (`api.deusmachine.ai`), the relay
(`relay.deusmachine.ai`) and the iPhone app's universal links (`applinks:deusmachine.ai`). Use a
domain for user content only (for example `deususercontent.com` or `deusartifacts.com`), one
subdomain per share (`<slug>.<domain>`), and these headers on every page (the prototype's Worker
already sent all five):

- `Content-Security-Policy` from `artifactContentSecurityPolicy()`, which includes
  `sandbox allow-scripts`
- `Permissions-Policy` from `artifactPermissionsPolicy()`
- `Origin-Agent-Cluster: ?1`
- `Referrer-Policy: no-referrer`
- `X-Robots-Tag: noindex, nofollow`

**The person's own account, not a shared secret.** A secret shipped in the desktop app or its
environment is public: whoever reads the prototype's `UPLOAD_TOKEN` can publish anything on the
domain. Publish and unpublish go through Deus Cloud with the person's own session (WorkOS) and
organization. Deus Cloud enforces size and rate limits per account, lets the owner and the
organization's admins take a share down, and gives each share one of two visibilities: the
organization only (viewers sign in) or anyone with the link, as Conductor's team sharing does.

**Reuse the bake and the versions.** `bakeStaticArtifactHtml` (`shared/artifacts/theme.ts`), which
Download uses, makes one standalone file with the theme baked in and no Deus bridges. A shared
version is that file, immutable, numbered like `artifact_versions`.

**No loopback link, ever.** Show Share only when a deployed external endpoint is configured; never
offer a `127.0.0.1:<port>/s/<slug>` link. Keep share fields optional on the wire. The iPhone app
(deus-ios #43) already reads `share.shareUrl` and `shareUrl` as optional and offers its public-link
menu only for an http(s) link that is not loopback, `localhost`, private or link-local
(`ArtifactShareLink.publicURL`).
