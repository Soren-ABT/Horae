# Horae

[简体中文](README.md) · [Contributing](CONTRIBUTING.md) · [Security](SECURITY.md) · [Apache-2.0](LICENSE)

Horae is a local workspace for AI-assisted research, writing and coding. You can read a paper, draft a LaTeX document and inspect a proposed file change in the same conversation. The Electron desktop app, CLI and TypeScript SDK share a task runtime.

**Developer preview for Windows x64.** The repository contains buildable source and a local demo. To work with a live model, bring your own provider connection. Model capabilities, cost and context limits vary by provider.

![Horae in coding mode showing a new LaTeX file and a change receipt](docs/images/file-recovery.png)

_Real desktop UI from a [local simulation](tests/e2e/native-write-recovery.spec.ts). Hephaestus is the coding mode. The test interrupts a tool call, then checks the resulting file and the untouched original._

## Try the demo

Use Git, Node.js 24.22.2, pnpm 11.25.0 and Rust 1.96.0 with the MSVC toolchain. In PowerShell, run the following commands.

```powershell
git clone https://github.com/Soren-ABT/Horae.git
cd Horae
pnpm install --frozen-lockfile
pnpm native:build
pnpm native:documents
pnpm demo
```

The demo runs four fixed tasks for coding, research, reasoning and general work. Each should report `ACCEPTED` with `PASS` evidence. The fixture runner needs no model key. Initial setup requires internet access.

## Open the desktop app

Run `pnpm desktop`. The first build downloads a checksum-verified Tectonic archive. Electron may download on first launch.

1. Open Settings, add an API connection and select a model that supports tools. Start with a disposable project and approvals enabled.
2. Ask the agent to create a new `notes.md` containing three tasks, preserve the existing files and read the result back.
3. Check the project path and proposed change before approving. Inspect the receipt and the actual file. An internal working copy may have a different destination from a linked directory.

Your configured services may receive prompts, attachment excerpts and tool results. Review [data handling and permissions](SECURITY.md) before granting access to sensitive projects.

## Verify the build

```powershell
pnpm check:public
pnpm desktop:build
pnpm desktop:test:public
pnpm demo:recovery
```

These commands check types, dependency boundaries, bundled notices and [selected regressions](scripts/check-public.mjs), exercise Electron with local test providers, and recover from two simulated crashes. The tests cover specific failure scenarios. Live-provider success rates, long-running work across providers and other operating systems need separate validation. Some historical comparison tests require snapshots outside this repository.

## Guides

The detailed guides are currently in Chinese.

- [Streaming conversations, public summaries and tool activity](docs/流式对话与工作区.md) · [Troubleshooting](docs/流式对话故障排查.md)
- [Model selection, context windows and memory](docs/model-collaboration-and-memory.md) · [Agent instructions](docs/agentmd.md)
- [Research, the document library and LaTeX](docs/latex-and-library.md)
- [CLI, SDK and integrations](docs/cli.md) · [Build and packaging](docs/building.md)

## Contributing and licensing

See [CONTRIBUTING.md](CONTRIBUTING.md) to report a bug or propose a change. Read the [security policy](SECURITY.md) before sharing security-sensitive information.

The original Horae code is licensed under the [Apache License, Version 2.0](LICENSE). See [NOTICE](NOTICE) and [third-party notices](THIRD_PARTY_NOTICES.md) for bundled material and separate terms.
