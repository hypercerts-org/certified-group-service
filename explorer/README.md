# CGS endpoint explorer

Build the static site from this checkout. From the repository root, using the
service's Node version and pnpm with package-manager version switching enabled:

```sh
pnpm install --frozen-lockfile
pnpm client:build
cd explorer
pnpm install --frozen-lockfile
pnpm build
pnpm test
pnpm preview
```

The explorer has a separate lockfile, like the demo. It uses the API repository's
`docs` directory at a pinned commit for OpenAPI conversion, typed calls, Scalar
and brand assets. The explorer pins a newer pnpm to [preserve that subdirectory
on cold installs](https://github.com/pnpm/pnpm/pull/12344). To upgrade the
explorer, change the commit in `package.json`, run `pnpm install` here and
commit the updated lockfile too. No package release is needed.

`generate.mjs` reads the service Lexicons and adds CGS-specific permissions and
usage notes. `samples.mjs` supplies illustrative request data. Add a policy
entry for each new method and examples for new required fields. The build fails
on missing policies, example values or unresolved references.

`dist/openapi.json` covers public client methods. The five `com.atproto.repo.*`
aliases are documented on the corresponding `app.certified.group.repo.*`
operations. Health checks, operator-only `admin.setOwner` and the PDS helper
`com.atproto.server.getServiceAuth` are outside the catalog. See the
[full reference](../docs/api-reference.md) for operational details.

CI checks the catalog against that reference, compiles every TypeScript sample
against the built bindings, and runs representative calls against local CGS
handlers with in-memory databases and a simulated PDS. The site does not offer
live requests. Copy the code into your own application with a signed-in session.

After checks pass on `production`, CI deploys only the tested static artifact
to the `cgs-endpoints` Vercel project. Set `CGS_REFERENCE_VERCEL_TOKEN` in
the production-branch-only `cgs-reference` GitHub environment. Re-run the
deployment job to retry a failed publication while the artifact is available.

The release bot's service and bindings GitHub Releases also trigger
`reference.yml`. It generates the contract at the release tag, checks every
example in a temporary project against the exact published npm bindings, then
attaches `openapi.json` to the release. Retry a failed check if npm is still
propagating. This does not change the live site or deploy the service.
