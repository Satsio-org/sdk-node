# Releasing `@satsio/sdk`

Releases go to npmjs from GitHub Actions. You push a version tag, and
[`release.yml`](.github/workflows/release.yml) tests and builds it,
stages it on npm, and drafts a GitHub release with notes made from the merged
pull requests. A maintainer then approves the version on npmjs.com with 2FA.
Until then, nobody can install it.

No npm token is stored anywhere. The workflow signs in to npm with
**trusted publishing**: npm checks that the request comes from this repo's
`release.yml`. Each version also gets a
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
3. **Placeholder publish, by hand.** npm can only add a trusted publisher to a
   package that already exists, so publish a pre-release to create it. From a
   clean checkout of `main`:

   ```bash
   npm login
   npm ci
   npm test
   npm version 0.1.0-rc.0 --no-git-tag-version
   npm publish --tag next      # asks for 2FA
   git restore package.json package-lock.json
   ```

   If npm stages the version, approve it as in [Each release](#each-release).

4. **Trusted publisher.** Do this only when you are ready to release: npm drops
   a new trusted publisher that has no successful publish within 2 days.

   ```bash
   npx npm@11 trust github @satsio/sdk --file release.yml --repo Satsio-org/sdk-node --allow-stage-publish
   ```

   Or on npmjs.com, in the package's settings under *Trusted publishing*, pick
   *GitHub Actions*: organization `Satsio-org`, repository `sdk-node`, workflow
   `release.yml`, environment empty. Leave *Allow npm publish* and
   *Allow npm dist-tag* unticked: the workflow only stages versions.

   Then release 0.1.0 through the workflow:

   ```bash
   git tag v0.1.0
   git push origin v0.1.0
   ```

   Approve it as in [Each release](#each-release), within the same 2 days.

5. **Lock it down.** In the same settings, under *Publishing access*, choose
   "Require two-factor authentication and disallow tokens". From now on
   every release needs a person with 2FA.
6. **Protect tags.** In the GitHub repo settings, add a tag ruleset for `v*`
   so that only maintainers can create these tags. A pushed tag starts a release.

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

4. Watch the *Release* run in GitHub Actions. When it is green, the version is
   staged, not yet public.
5. On npmjs.com, open your account settings, then *Staged Packages*. Check the
   version and tag, then approve it with 2FA. *Approve* stays disabled while npm
   validates the package; refresh the page to update it.
6. On the repo's Releases page, publish the draft release.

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

If the *Stage on npm* step passed but *Draft GitHub release* failed, don't rerun
the job, because the version is already staged. Create the release by hand with
`gh release create vX.Y.Z --generate-notes`.

## Before the first public release

- The external API must be live where `DEFAULT_URL` points. On 2026-11-30,
  `https://api.satsio.com/api/v1/ext/time` answered 404.
- Link the SDK from the API docs at `/api/v1/ext/docs`, next to the Go SDK.
