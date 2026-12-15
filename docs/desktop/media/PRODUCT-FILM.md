# Orchestra product films

**Cedar** is a fictional product team. Its launch spec says CSV only. A client asks for PDF export.

## The 25-second demo

Watch the [widescreen demo](../../../README.md#watch-orchestra) or the [vertical version](#vertical-video). Both show the same review and the missing test criteria that Agent Preflight flags after approval.

| Format | Video | English captions | Action transcript |
| --- | --- | --- | --- |
| Widescreen · 1920 × 1080 | [MP4](preview-2026-12-15/Orchestra-launch.mp4) | [SRT](preview-2026-12-15/Orchestra.en.srt) | [Read](preview-2026-12-15/Orchestra.transcript.txt) |
| Vertical · 1080 × 1920 | [MP4](preview-2026-12-15/Orchestra-vertical.mp4) | [SRT](preview-2026-12-15/Orchestra.en.srt) | [Read](preview-2026-12-15/Orchestra.transcript.txt) |

The screens were captured on 15 December 2026 from [this source revision](https://github.com/KarthikRamesh9149/Orchestra/commit/8e143cdff859edda6a444e01c7af944c11236d62). The desktop interface ran in Chromium with a test bridge to Orchestra’s local engine and a temporary PostgreSQL database. The reviewer confirmed the change in the app. The decision persisted after a reload. Preflight found no test criteria for the task, and the demo ends before calling Codex.

The edit uses close-ups, an animated pointer and on-screen text. Both cuts work with sound off. [Brag](https://github.com/latent-spaces/brag) and [Hyperframes](https://github.com/heygen-com/hyperframes) provided the video workflow. [Kenney](https://kenney.nl/) and [unicae_games](https://opengameart.org/content/keyboard-soundpack-1-typing-and-single-keystrokes) provided the CC0 sound effects. See the [file sizes and SHA-256 checksums](preview-2026-12-15/media-manifest.json).

## Narrated films

The [narrated demo and walkthrough](../../../README.md#orchestra-in-60-seconds) were recorded in the Apple Silicon desktop app on 19 November 2026, using [this source revision](https://github.com/KarthikRamesh9149/Orchestra/commit/e8d6c2c602bfdf0bc3b820c7290a9252cfd45185).

| Film | Video | English captions | Transcript |
| --- | --- | --- | --- |
| From request to decision · 1:00 | [MP4](narrated-2026-11-19/Orchestra-launch.mp4) | [SRT](narrated-2026-11-19/Orchestra-launch.en.srt) | [Read](narrated-2026-11-19/Orchestra-launch.transcript.txt) |
| Product walkthrough · 3:00 | [MP4](narrated-2026-11-19/Orchestra-walkthrough.mp4) | [SRT](narrated-2026-11-19/Orchestra-walkthrough.en.srt) | [Read](narrated-2026-11-19/Orchestra-walkthrough.transcript.txt) |

### Walkthrough chapters

| Start | What to look for |
| --- | --- |
| 0:08 | Socrates answers from the existing CSV spec. Open its citation to read the passage. |
| 0:30 | Deep Research shows what the sources say and what they leave open. The report itself is not an approval. |
| 0:42 | The PDF request appears in the Truth Inbox. Its Change Packet puts the proposed wording beside the original. |
| 1:09 | A reviewer accepts the change. The decision is recorded; implementation is still unverified. |
| 1:35 | Follow a Project Memory branch to the document section and its revision. |
| 2:04 | Prepare an engineering task and inspect its Agent Preflight pack, including the remaining blockers. |

### Recording details

Socrates and Deep Research show saved, real OpenAI output from the sample project, reopened in the new app. The review, approval, document navigation and Preflight were performed for this recording. The edit is not a continuous screen recording or a latency benchmark.

The voiceover is AI-generated from the written scripts using Kokoro’s `am_michael` voice. No microphone or user audio was used. The films include captions and are encoded at 1920 × 1080, 30 fps. [File sizes and SHA-256 checksums](narrated-2026-11-19/media-manifest.json) identify the exact web editions.

The [September recording notes](narrated-2026-09-22/PROVENANCE.md) and [earlier evidence-only demos](EVIDENCE-DEMO.md) describe previous editions. The films demonstrate the source preview; they are not downloadable installers.

## Vertical video

This phone-friendly cut shows the Mac app. [Download the vertical MP4](preview-2026-12-15/Orchestra-vertical.mp4?raw=1) or [read the transcript](preview-2026-12-15/Orchestra.transcript.txt).

https://github.com/user-attachments/assets/1c485ff3-e3c7-41f0-b1f0-68c27c319902
