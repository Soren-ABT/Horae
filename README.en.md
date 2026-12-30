# Horae

[简体中文](README.md) · [Contributing](CONTRIBUTING.md) · [Security](SECURITY.md) · [Apache-2.0](LICENSE)

Horae is a local workspace for AI-assisted research, writing and coding. You can read a paper, draft a LaTeX document and inspect a proposed file change in the same conversation. The Electron desktop app, CLI and TypeScript SDK share a task runtime.

**[Download v0.1.0-preview.1 for Windows x64](https://github.com/Soren-ABT/Horae/releases/tag/v0.1.0-preview.1)**. This developer preview is unsigned. Before installing, run `Get-FileHash -Algorithm SHA256 .\Horae-Setup-0.1.0-preview.1-x64.exe` and compare the result with `SHA256SUMS.txt` on the release page. Back up existing data before upgrading.

![Horae in coding mode showing a new LaTeX file and a change receipt](docs/images/file-recovery.png)

_Real desktop UI from a [local simulation](tests/e2e/native-write-recovery.spec.ts). Hephaestus is the coding mode. The test interrupts a tool call, then checks the resulting file and the untouched original._

## Search your own documents

1. Import Markdown, UTF-8 text or a PDF with a text layer into the library. Select full-text search (正文) beside the search box.
2. Try a part number, a version or a phrase from the document. Open a result to inspect the text or jump to the matching physical PDF page. Scanned pages may lack searchable text.
3. Attach a knowledge collection to a task before asking the model to cite it. Tasks keep their selected version. You can [preview an index upgrade](docs/knowledge-reindex.zh-CN.md) before applying it.

**A chat API is enough.** Indexing and full-text search run locally without spending model tokens. Excerpts included in a cloud conversation go to the chat provider and count toward usage.

For optional semantic retrieval, select an embedding model in the model role pool. A cloud embedding provider receives the text it encodes. You can also connect a local service or [install the standalone ONNX tool](tools/knowledge-onnx/README.md) with your own BGE or Qwen3 weights. Model weights are separate from the installer. Horae has no Ollama requirement. See the [indexing and data flow guide](docs/knowledge-index.zh-CN.md).

## Run the demo from source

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

Launch Horae after installation. To run from source, use `pnpm desktop`. The first build downloads a checksum-verified Tectonic archive. Electron may download on first launch.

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

Run `pnpm test` for the broader [source checkout suite](vitest.config.ts). Maintainers with the frozen applications and evaluation inputs can run `pnpm test:all` for the historical comparisons as well.

## Guides

The detailed guides are currently in Chinese.

- [Streaming conversations, public summaries and tool activity](docs/流式对话与工作区.md) · [Troubleshooting](docs/流式对话故障排查.md)
- [Model selection, context windows and memory](docs/model-collaboration-and-memory.md) · [Agent instructions](docs/agentmd.md)
- [Research, the document library and LaTeX](docs/latex-and-library.md)
- [Full-text search and optional embeddings](docs/knowledge-index.zh-CN.md) · [Upgrading existing indexes](docs/knowledge-reindex.zh-CN.md)
- [CLI, SDK and integrations](docs/cli.md) · [Build and packaging](docs/building.md)

## Contributing and licensing

See [CONTRIBUTING.md](CONTRIBUTING.md) to report a bug or propose a change. Read the [security policy](SECURITY.md) before sharing security-sensitive information.

The original Horae code is licensed under the [Apache License, Version 2.0](LICENSE). See [NOTICE](NOTICE) and [third-party notices](THIRD_PARTY_NOTICES.md) for bundled material and separate terms.
