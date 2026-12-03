# Provider adapters

Three official SDK adapters: OpenAI Responses, Anthropic Messages, Google GenAI generateContentStream. `createAdapter(config, {apiKey, fetch?, transport?})` accepts credentials only in memory. `stream({prompt,maxOutputTokens,native?}, signal?)` yields normalized projections and the original native envelopes. Capability booleans are explicitly configured profiles, not evidence of model support or successful live verification.

No automatic retries, tool execution, provider switching or model selection. Google automatic continuation is explicitly disabled because it can initiate further billable requests. Unknown usage is null; abort means client cancellation and does not prove remote quiescence. End-of-stream without a provider terminal signal is `missing_terminal`, never normal completion. Native tool and reasoning/signature fields stay in raw envelopes; callers must persist and replay them only inside the same provider compatibility domain.

Native request bodies are for the trusted orchestrator. They cannot override the endpoint, model, token cap, stream mode or transport settings. Only client function-tool declarations are admitted; built-in hosted tools require a separate verified cost/effect profile. The adapter does not enforce task permission or monetary budgets; the kernel must admit every request first.

The standard text request pins OpenAI `service_tier: default`, Anthropic `service_tier: standard_only`, and Google `serviceTier: standard`. Native overrides cannot change these or enable fast mode. Anthropic speed is not forced because the installed SDK documents model-dependent beta requirements; the billing collector requires a supported returned tier/speed or leaves the bill unknown. Service tier and returned model identity are checked independently of request metadata.

Official endpoints are the default. Custom HTTPS and local loopback are separate explicit profiles. Redirect following is disabled, and SDK requests are restricted to the configured origin. This is not a network sandbox or complete DNS-rebinding defense; external network policy remains the execution/broker responsibility. Error summaries exclude SDK messages, headers and bodies that could contain credentials. Native model output remains untrusted task data, not instructions for the kernel.

Exact occurrences of the active API credential are redacted from emitted string fields, including an untrusted endpoint echoing it in a native error/output frame. Other native JSON fields are retained. Raw events are task data and must not be rendered as trusted HTML or instructions.

Google SDK-added `sdkHttpResponse` (including HTTP headers/cookies) is excluded before event persistence. It is transport metadata, not generated protocol state. Native error envelopes are retained before classification, so offline attribution can see errors instead of only a generic projection.

`collectModelEvidence(provider, events)` replays bounded persisted native envelopes. Affirmative `text`, `usage`, `finish` and runner summary projections cannot establish completion or cost. It validates the provider terminal boundary, cumulative Anthropic usage replacement, Google trailing usage frames, and OpenAI final text/delta agreement. Only a whole JSON object within 64 KiB can become a certificate; tools, truncation, refusal and errors do not produce a passing candidate. The caller must authenticate the spool/request/operation binding: this function does not make arbitrary imported JSON trustworthy.

`responseShapeSupported` distinguishes text/thought/client-call envelopes from hosted execution or modalities outside the pricing profile. The kernel marks the latter UNKNOWN with `UNSUPPORTED_DIMENSION`, even if visible text is a correct certificate. A late local cancellation disqualifies the candidate but cannot erase native usage already received at a valid terminal boundary. Corrupted/torn protocol evidence never establishes known billing.

Validation uses synthetic native stream fixtures and the real SDKs with injected fetch responses. No production credentials or live paid API calls are involved; these tests must not mark a connection as live verified.

Primary protocol references, read 2026-10-31:

- [OpenAI streaming events](https://developers.openai.com/api/reference/resources/responses/streaming-events)
- [Anthropic streaming messages](https://platform.claude.com/docs/en/build-with-claude/streaming)
- [Google GenerateContentConfig](https://googleapis.github.io/js-genai/release_docs/interfaces/types.GenerateContentConfig.html)
- [Google HTTP retry semantics](https://googleapis.github.io/js-genai/release_docs/interfaces/types.HttpRetryOptions.html)
