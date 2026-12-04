# Build and check

[Documentation](README.md) | [Repository](../README.md)

Use Node.js 22.23.3 and npm 11.19.1, matching CI, for development and builds.
For the coding-agent build, use a Node.js version in this range: `^22.18.0 || ^24.11.0 || >=26.0.0`.
Installed packages continue to support Node.js 22.14.0 or later. Node.js 23 needs version 23.6.0 or later. From the repository root:

```sh
npm ci
npm ci --prefix src/upstream/coding-agents
npm run test:coverage
npm test --prefix src/upstream/coding-agents
npm audit --audit-level=moderate
npm audit --prefix src/upstream/coding-agents --audit-level=moderate
node scripts/verify-coding-upstream.mjs
python3 -m unittest discover -s scripts -p test_sync_upstream.py
```

Every invocation of root Vitest builds both packages from clean source before it starts test workers. This includes targeted standalone tests.
Existing `dist` directories never skip the build. CI uses only the output of that successful test invocation for package verification.
Test TypeScript checks and upstream TypeScript checks stay separate.

## Test families and CI selection

`npm test` selects only the root Vitest suite. Python, `node:test`, coding-agent tests and packaged-runtime checks have separate commands. After the two `npm ci` commands above, run the commands below from the repository root.
CI uses Node.js 22.23.3 and npm 11.19.1 for tooling. The packed minimum-runtime check separately uses exactly Node.js 22.14.0.

| Family | Command | Selection and boundary |
| --- | --- | --- |
| Root unit, integration and contract tests | `npm test` or `npm run test:coverage` | [Configuration for root Vitest](../vitest.config.ts) selects `tests/**/*.test.ts`. CI runs the coverage variant, including the root focused subsets below. |
| Composed production clients | `npm test -- tests/shared-client.test.ts tests/router-security.test.ts tests/hosted-client.test.ts tests/http-response-lifetime.test.ts` | Production client, credential, bank-guard and transport composition with synthetic HTTP responses. Distinct from live service integration. |
| Environment and dependency contracts | `npm test -- tests/authenticated-client-factory.test.ts` | Factory unit tests plus real loopback HTTP probes of Node fetch redirect behavior and the published Hindsight client's Bearer and agent headers. |
| Native process ownership | `npm test -- tests/retain-queue-locking.test.ts` | Child processes exercise native lock contention, suspended owners, killed owners and rewrite recovery. Skipped on Windows. Linux CI runs the real 11-second suspension beyond the former stale lease. |
| Queue state, recovery and retry policy | `npm test -- tests/retain-coordinator.test.ts tests/retain-quarantine.test.ts tests/retain-queue-storage.test.ts tests/retain-queue-state.test.ts tests/retain-queue-recovery.test.ts tests/retain-queue-security.test.ts` | Mocked failure and retry classification and on-disk queue invariants complement process ownership checks. |
| Root coding-agent integration and package exports | `npm test -- tests/coding-agents-upstream.test.ts tests/coding-agents-prefix.test.ts tests/package-exports.test.ts` | Managed integration, naming and built package entry points. `npm run test:coding-agents` selects only `coding-agents-upstream.test.ts`, not the vendored suite. |
| Maintained coding-agent regressions | `npm test --prefix src/upstream/coding-agents` | The [allowlist for coding-agent Vitest](../src/upstream/coding-agents/vitest.config.ts) selects regressions for runtime, lifecycle, first-turn hooks and session caches. It also selects status, seed, chat, retain cursors, stamps, usage, daemon, router, installer, branding and private state tests. Other selected tests cover turn journals, policy, transcripts, missions, UUID, JSONL and harnesses. Committed upstream tests outside this allowlist are not CI-selected. |

The loopback probes test real environment and dependency contracts. They do not prove the production router's redirect policy. Production requests use `RouterTransport` with `redirect: "error"`. The default `AuthenticatedClientFactory` composes that transport rather than constructing the published Hindsight client.

The published client remains a direct production declaration dependency and an SDK compatibility boundary. Keep these probes separate from composed-client tests and mocked retry classification. Each observes a different boundary.

### Typechecking and coverage

`npm run typecheck` checks root source, [root tests](../tsconfig.test.json) and [integration tests](../tsconfig.integration.json). The integration config covers both root coding-agent integration files and the maintained runtime, hook and session-cache tests. It uses compatible module resolution. CI explicitly checks those two test configs.

It uses the root clean build for source typechecking. It separately runs:

```sh
npm exec --prefix src/upstream/coding-agents -- tsc --noEmit -p src/upstream/coding-agents/tsconfig.json
```

Root coverage includes `src/**/*.ts`, including maintained OpenClaw queue and session-pattern modules in `src/upstream/src`. Coverage excludes Vitest's default exclusions and `src/upstream/coding-agents/**`. Selection of coding-agent tests does not add them to the root coverage gate. Lines, statements, functions and branches each retain a 90% threshold.

The Sonar job verifies the commit and content provenance of the successful CI coverage artifact before it uses it. It does not rerun Vitest.

### Python and node:test automation tests

These run separately from Vitest. Install the release-tool dependencies with `npm ci --prefix .github/scripts --ignore-scripts --no-audit --no-fund` before the automation tests. The Sonar Python suites use only the standard library. The release-policy and trusted scanner boundary suites also need Python 3 with PyYAML.
Before you run those suites, install PyYAML in your active Python virtual environment:

```sh
python3 -m pip install PyYAML
```

| Family | Command | CI workflow |
| --- | --- | --- |
| Sonar finding rendering and tracker behavior | `python3 -m unittest tests/test_sonar_finding_sync.py` | [trusted-ci.yml](../.github/workflows/trusted-ci.yml) |
| Sonar privacy, redaction, authenticated redirects and masking order | `python3 -m unittest discover -s tests -p test_sonar_privacy.py` | [trusted-ci.yml](../.github/workflows/trusted-ci.yml) |
| Policy for releases | `python3 .github/scripts/release-policy.test.py` | [trusted-ci.yml](../.github/workflows/trusted-ci.yml) |
| Vendored-file verification | `node --test scripts/verify-vendored-files.test.mjs` | [trusted-ci.yml](../.github/workflows/trusted-ci.yml) |
| Release, combination resolution, cleanup and coverage provenance | `node --test .github/scripts/release.test.cjs .github/scripts/combination.test.cjs .github/scripts/release-cleanup.test.cjs .github/scripts/coverage-artifact.test.cjs` | [trusted-ci.yml](../.github/workflows/trusted-ci.yml) |
| PR branch updater | `node --test .github/scripts/pr-branch-updater.test.cjs` | [trusted-ci.yml](../.github/workflows/trusted-ci.yml) |
| npm audit tooling | `node --test .github/scripts/npm-audit.test.cjs` | [trusted-ci.yml](../.github/workflows/trusted-ci.yml) |
| Trusted scanner boundaries | `node --test .github/trusted-ci/*.test.cjs` | [trusted-ci.yml](../.github/workflows/trusted-ci.yml) |
| Dependabot merge policy | `node --test .github/scripts/dependabot-auto-merge.test.cjs` | `dependabot-policy-tests.yml` |
| Dependabot preparation | `node --test .github/scripts/dependabot-preparation.test.cjs` | `dependabot-policy-tests.yml` |

Run the trusted scanner glob in a Unix-like environment with symlink support. It skips two Gitleaks binary cases unless `GITLEAKS_BINARY` points to the verified pinned Gitleaks 8.24.3 executable. Those cases also need Git and Bash. The security job downloads and verifies the pinned binary before explicitly running `gitleaks.test.cjs` with `GITLEAKS_BINARY` set.

The finding-sync suite checks finding-body rendering for all three finding kinds.
Each keeps diagnostic fields and public commit and workflow links, without Sonar links. Tests cover configured and absent servers. The privacy suite separately checks final redaction on creation and editing of configured and advertised endpoints.
It also checks authenticated redirect rejection, mask escaping, endpoint discovery failures and workflow masking order.

### SonarQube masking helper

The router repository owns `.github/scripts/mask-sonar-context.py`. This repository keeps an exact copy.
Do not edit the copy here. Change the helper and its tests in the router repository.

`compat/router-ci.json` records the router commit and the SHA-256 of the copy.
A commit SHA does not change. Thus, a change in the router reaches this repository only through a reviewed PR here.

To get a router change:

1. Merge the change in the router repository. Record the full SHA of the merge commit.
2. Run `python3 scripts/sync-router-ci.py <commit SHA>`. The script replaces the copy and updates `compat/router-ci.json`.
3. Run `python3 -m unittest discover -s tests -p test_sonar_privacy.py`. Open a PR with the two changed files.

The privacy suite fails when the copy does not agree with `compat/router-ci.json`.
In CI, the suite also compares the copy with the file at the recorded router commit.
`python3 scripts/sync-router-ci.py --check --upstream` does the same comparison on your computer.

### Packed artifacts and service integration

These need prepared artifacts or services in addition to installed dependencies:

| Check | Command | Prerequisites and CI boundary |
| --- | --- | --- |
| Packed coding-agent installation | `node --test .github/scripts/coding-installer-smoke.mjs` | Coding-agent package built and packed into `packages/`, with matching `PACKAGE_SHA256`. Tests installation from a verified local tarball and loopback URL. Runs in [trusted-ci.yml](../.github/workflows/trusted-ci.yml) after package verification. |
| Minimum supported runtime and consumer types | `node scripts/verify-runtime-contract.mjs` | Run with exactly Node.js 22.14.0 and a freshly packed OpenClaw tarball. Installs into an isolated consumer and checks CommonJS and ESM exports, hosted entry point and production declaration dependencies. Requires npm registry access. |
| Packaged clients with router and Hindsight | `bash .github/scripts/combination-smoke.sh` | The `release combination` job in [trusted-ci.yml](../.github/workflows/trusted-ci.yml) prepares pinned packages. It creates a checkout of the matching router harness in `.router`. It sets the resolved image, version and runner environment. Requires Docker Compose, OpenSSL and image and registry access. See [release verification](RELEASING.md). This is the live service boundary, separate from synthetic client tests and `combination.test.cjs`. |

### Router route permissions

`compat/router-routes.json` lists each bank route of the router.
Each entry gives the router scope and the client classification: `read`, `write` or `excluded`.
The client denies an `excluded` route. These exclusions are intentional.

The router scope decides the classification. The HTTP method and the facade read flag do not.

- `POST /mental-models/{mental_model_id}/dry-run-refresh` needs `memory.recall`. It is a read.
- `POST /memories/dry-run-extract` needs `memory.retain`. It is a write.
- `GET /operations/{operation_id}` needs `bank.config.read`. With `include_payload`, it needs `memory.recall`.
  The client sends the two requests. The router enforces the scope.

`tests/route-permissions.test.ts` compares the client with the table.
A failure shows the method, the route and the expected classification.
The `release combination` job compares the table and the packaged client with the resolved router.
It fails when a scope changes, when the router adds a route or when the router removes a route.
It also sends these requests through the packaged client to the live router.
When the router changes a route, update the table and the client in the same PR.

CI verifies provenance with `node scripts/verify-coding-upstream.mjs` and `node scripts/verify-openclaw-overlay.mjs`.
It checks package inventory with `node .github/scripts/verify-package-inventory.cjs`.
It also compares the bytes of repeat packs and checks SHA-256 and Nix pins. 

The [trusted CI workflow](../.github/workflows/trusted-ci.yml) implements artifact preparation and security gates. [main.yml](../.github/workflows/main.yml) and [pr-validation.yml](../.github/workflows/pr-validation.yml) call it at a pinned commit. [ci.yml](../.github/workflows/ci.yml) is a pinned reusable-workflow wrapper. The [Dependabot workflow](../.github/workflows/dependabot-policy-tests.yml) also probes pinned upstream metadata with a repository token.

CI builds packages from source (`npm pack`) and attaches them to the GitHub release.
`PACKAGE_SHA256` pins their SHA-256 hashes. `PACKAGE_NIX_HASHES` pins their Nix hashes. Do not commit tarballs. Git ignores `packages/`. OpenClaw provenance: `UPSTREAM_VERSION`.

Coding-agents provenance: `integrations/coding-agents/UPSTREAM.json`. Local revisions are independent of upstream versions. Upgrade either integration separately. For each package with changed dependency files, Dependabot preparation increments the patch version.

Before the existing PR checks run, it regenerates the package shrinkwrap, provenance and hash pins.



Coding-agent provenance and deviations live in [`UPSTREAM.json`](../integrations/coding-agents/UPSTREAM.json), [`LOCAL_CHANGES.json`](../integrations/coding-agents/LOCAL_CHANGES.json), [`router.patch`](../integrations/coding-agents/router.patch) and [vendored deviations](../src/upstream/coding-agents/DEVIATIONS.md). After intentional vendored edits, run `npm run upstream:accept`. CI rejects unrecorded drift. During re-vendoring, vendored dependencies move with upstream's tested lockfile. Dependabot excludes these dependencies.

See [upstream upgrades](UPGRADING.md), [deviations](DEVIATIONS.md), [dependency updates](dependabot.md) and [releasing](RELEASING.md).

## Dependency inventory

| Package | Direct runtime declarations | Development declarations |
| --- | --- | --- |
| OpenClaw | `@vectorize-io/hindsight-agent-sdk`, `@vectorize-io/hindsight-client`, `fs-native-extensions` | `@biomejs/biome`, `@types/node`, `@vitest/coverage-v8`, `aislop`, `typescript`, `vitest` |
| Coding agents | `@modelcontextprotocol/sdk`, `@napi-rs/keyring`, `fs-native-extensions`, `jsonc-parser`, `smol-toml`, `zod` | `@opencode-ai/plugin`, `@opencode-ai/sdk`, `@opencode/plugin`, `@types/node`, `tsup`, `typescript`, `vitest` |

OpenClaw declares `@vectorize-io/hindsight-client@1.2.0` as a direct production dependency. Its exported TypeScript declarations import client types. The repository also overrides the SDK's transitive client to `1.1.0`. Coding-agent overrides cover these dependencies:

- `@opencode/plugin > @opentelemetry/core`
- `@opencode-ai/plugin > effect` (4.0.0-beta.103)
- `@opencode-ai/plugin > zod`
- `esbuild`
- `fast-uri`
- `hono`
- `http-cache-semantics`
- `ip-address`
- `postcss`
- `vite`

See their ranges in [vendored deviations](../src/upstream/coding-agents/DEVIATIONS.md). Bundled JavaScript and platform-native secure-storage dependencies have different packaging requirements. Consult the manifests and shrinkwraps for current declared ranges and resolved transitive and platform packages.

