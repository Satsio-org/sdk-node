# Releasing `@satsio/sdk`

Releases go to npmjs from GitHub Actions. You push a version tag, and
[`release.yml`](.github/workflows/release.yml) tests, builds and publishes it,
then creates a GitHub release with notes made from the merged pull requests.

No npm token is stored anywhere. The workflow signs in to npm with
**trusted publishing**: npm checks that the request comes from this repo's
`release.yml`, and nothing else can publish. Each version also gets a
**provenance** statement on npmjs, which shows users which commit and workflow
built it.

## Versions

We follow semver. While the version is `0.x`:

- `0.x.y` → `0.x.(y+1)`: fixes, and new methods or fields.
- `0.x` → `0.(x+1).0`: anything that can break a user's code, such as a
  renamed method, a changed type or a removed field.

Move to `1.0.0` once the external API is live on production and the SDK has
been used against it for a while. After `1.0.0`, a breaking change means a new
major version.

Pre-releases such as `0.2.0-rc.1` are published under the npm dist-tag
`next`. `npm install @satsio/sdk` skips them. Install one with
`npm install @satsio/sdk@next`.

## One-time setup

Do these once, in this order.

1. **GitHub repo.** Create `Satsio-org/sdk-node`, push this folder to `main`,
   and add it as a submodule in the root repo next to `sdk-go`. The URL must
   match `repository.url` in `package.json`, or npm refuses the provenance.
2. **npm org.** On npmjs.com, create the free org `satsio`, so the `@satsio`
   scope is ours. Add the people who may manage the package, all with 2FA on.
3. **First publish, by hand.** npm can only add a trusted publisher to a
   package that already exists. From a clean checkout of `main`:

   ```bash
   npm ci && npm test
   npm publish            # 0.1.0; asks for your 2FA code
   git tag v0.1.0 && git push origin v0.1.0
   ```

   The tag push also starts `release.yml`. Its publish step fails, because
   0.1.0 is already on npm, and so no GitHub release is made. Create that
   one by hand: `gh release create v0.1.0 --generate-notes`.
4. **Trusted publisher.** On npmjs.com, open the package's settings, then
   *Trusted publishing*, then *GitHub Actions*: organization `Satsio-org`,
   repository `sdk-node`, workflow file `release.yml`, environment left empty.
5. **Lock it down.** In the same settings, under *Publishing access*, choose
   "Require two-factor authentication and disallow tokens". From now on
   only the workflow can publish.
6. **Protect tags.** In the GitHub repo settings, add a tag ruleset for `v*`
   so that only maintainers can create these tags. A pushed tag is a release.

## Each release

1. Make sure CI is green on `main`.
2. If the release touches signing, streams or money handling, run the SDK
   once against the API with a read-only key.
3. Bump the version, which makes a commit and a matching tag, and push both:

   ```bash
   git switch main && git pull
   npm version patch      # or minor, or 0.2.0-rc.1
   git push --follow-tags
   ```

4. Watch the *Release* run in GitHub Actions. When it is green, the version
   is on npmjs and on the repo's Releases page.

If the tag does not match the `version` in `package.json`, the workflow stops
before publishing. So always bump the version with `npm version`; don't
create the tag by hand.

## When a release is bad

npm versions cannot be replaced. Unpublishing is only allowed within 72 hours
and breaks anyone who already installed that version, so avoid it.

1. Fix the bug and release the next patch version.
2. Point users away from the bad version:
   `npm deprecate @satsio/sdk@0.2.0 "broken withdraw signing; use 0.2.1"`.
3. If the bad version is still `latest`, move the tag back while the fix is
   on its way: `npm dist-tag add @satsio/sdk@0.1.3 latest`.

If the *Publish to npm* step passed but *GitHub release* failed, don't rerun
the job, because the publish would now fail. Create the release by hand with
`gh release create vX.Y.Z --generate-notes`.

## Before the first public release

- The external API must be live where `DEFAULT_URL` points. On 2026-11-30,
  `https://api.satsio.com/api/v1/ext/time` answered 404.
- Link the SDK from the API docs at `/api/v1/ext/docs`, next to the Go SDK.
