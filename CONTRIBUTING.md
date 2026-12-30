# Contributing to Horae

中文或英文均可。Issues and pull requests are welcome in Chinese or English.

## Reproduce a problem

Start with a disposable project and sample data. Include the commit, operating system, entry point, model protocol, workspace type, permission setting, expected result and actual result. For a failed write, describe the last visible receipt and whether the file changed on disk. For a streaming issue, a short synthetic sequence of chunks is especially useful.

Remove API keys, account identifiers, document contents, absolute paths and private endpoints. Check [SECURITY.md](SECURITY.md) before reporting a sensitive issue.

## Build and test

Use Windows x64 for the native helper and desktop checks. The [quick start](README.en.md) lists the tested toolchain. More details are available in the [build guide](docs/building.md).

```powershell
pnpm install --frozen-lockfile
pnpm native:build
pnpm native:documents
pnpm check:public
pnpm desktop:build
pnpm desktop:test:public
```

- [Public checks](scripts/check-public.mjs) cover types and import boundaries via the package script, verify staged resource bytes, then run selected Vitest suites. The [Windows workflow](.github/workflows/verify.yml) also runs the desktop scenarios.
- Run a focused test after building, for example `pnpm exec vitest run tests/tool-lifecycle-continuity.test.ts` or `pnpm desktop:test permission-request.spec.ts`.
- Use `pnpm test` for the broader suite available from a public checkout. The [test configuration](vitest.config.ts) lists the eight suites that load frozen applications. Individual tests in mixed suites also identify when they require historical inputs. The checkout still exercises live storage restore, application recovery, local HTTP and the current task runtime.
- With the original versioned snapshots and evaluation inputs in `research/`, use `pnpm test:all` to include the comparisons. The maintainer command `pnpm check` also verifies internal evidence. Neither command substitutes current source for a frozen baseline. Keep private snapshots and local run reports out of commits.
- Use deterministic fixtures and local test servers. Keep paid calls, credentials and production messaging endpoints out of automated checks. [G0](evals/g0/README.md) describes the demo tasks and their limits.

## Where to make a change

| Area                                        | Location                                                                                                                |
| ------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------- |
| Desktop, CLI and daemon                     | [apps](apps)                                                                                                            |
| Public contracts and SDK                    | [contracts](packages/contracts), [sdk](packages/sdk)                                                                    |
| Task admission, state and recovery          | [kernel](packages/kernel), [storage](packages/storage), [control](packages/control)                                     |
| Model transports and tool streams           | [providers](packages/providers)                                                                                         |
| Workspace changes, local host and execution | [workspaces](packages/workspaces), [host](packages/host), [execution](packages/execution), [native helper](native/host) |
| Research and document handling              | [knowledge](packages/knowledge), [documents](packages/documents)                                                        |
| Verification and test scenarios             | [verification](packages/verification), [tests](tests), [evals](evals)                                                   |

## Submit a change

Branch from `main`. Keep each change focused, include a regression test for a bug and list the commands you ran. Describe any new data access, network call, permission or persistent state change. Include a screenshot with fictitious data for visible UI changes and keep localized text in sync.

For tool changes, test denied access, interrupted input and repeated delivery of the same result. Check the resulting file or other observable effect, including whether it happened twice. Preserve explicit user decisions and avoid replaying an operation with an unknown outcome.

Submit only material you have the right to contribute. Horae uses [Apache-2.0](LICENSE). For new third-party materials include their license, attribution, source revision and an entry in [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).
