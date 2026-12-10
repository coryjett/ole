<p align="center">
  <img src="docs/assets/ole-logo.png" width="128" height="128" alt="Ole">
</p>

<h1 align="center">Ole</h1>

<p align="center">
  Transcribes your calls and enriches them, live, with context from any MCP servers you connect.
</p>

<p align="center">
  <a href="https://github.com/coryjett/ole/releases"><b>Download for Mac</b></a> · beta
</p>

<p align="center">
  <sub>macOS 14.4+ (Apple Silicon) · MCP server + key · OpenAI key (optional)</sub><br><br>
  <a href="docs/getting-started.md"><b>Getting started</b></a> · <a href="#install">Install</a> · <a href="#set-up">Set up</a> · <a href="#privacy">Privacy</a> · <a href="OLE.md">Fork notes</a> · <a href="LICENSE">MIT license</a><br><br>
  A fork of <a href="https://github.com/FrigadeHQ/yogurt">Yogurt</a> by Frigade.
</p>

<p align="center">
  <img src="docs/assets/how-ole-works-story.svg" width="900" alt="A call with Ole. Before: Ole pulls a sourced briefing from your MCP servers. On the call: bullets with sources pop in while they talk, and no bot joins. After: a summary with next steps and the context from the call.">
</p>

## What it does

Ole brings the right context to a call, from whatever systems know your world. You connect them as MCP servers; Ole only ever reads from them.

| Your calls | Connect | Ole surfaces |
|---|---|---|
| Sales and solutions | a CRM, call recordings, product docs | where the deal stands, what was promised, the answer to a technical question |
| Support and success | a ticketing system, status pages, docs | open tickets, recent incidents, the known fix |
| Recruiting | an applicant tracking system | the candidate's background, feedback so far, what the role needs |
| Engineering and projects | issue trackers, docs, runbooks | the open issue, the design decision, the doc that answers it |
| Research and 1:1s | notes, a wiki, past meetings | what you discussed last time, open questions |

- **Ready before the call.** Ole asks your MCP servers about the meeting, its people and its topic, and writes a short, sourced briefing: the 3 things that matter most, then a few short sections. Home shows your next meeting and whether its briefing is ready; **Prepare for…** takes a name or topic when you want one, and **Clear** discards a briefing you don't want.
- **Prepared before you remember to.** Ole writes the briefing 5 to 15 minutes before each calendar meeting and tells you when it's ready. A call with a default title ("Meeting") is matched to the calendar event happening now, never a later one.
- **No typing needed when the call isn't matched.** A briefing from before the call is used only when it belongs to it: auto-prepared for that same calendar event, or prepared by hand in the last 15 minutes. When Ole can't match the call, the Live tab says it will pick up who it's with from the conversation: names the other side says that match one of your records show as one-click choices ("Heard: Acme · Globex"), and a click prepares the full briefing for that one. If you don't pick, Ole prepares for the first match by itself a minute later (once a call; a click still switches). **Someone else…** takes any other name.
- **Context while you talk.** Short bullets appear as the conversation moves, newest first, each naming its source. A question from the other side, or a product or name the briefing doesn't mention, gets context within about 10 seconds. When the briefing doesn't cover something, Ole looks it up with the same tools, several lookups at once, a few times a minute at most. A bullet that only rephrases one already shown is dropped. Each bullet appears as soon as the model has written it, not when the whole answer is back. When the other side names an organization, person or project the briefing doesn't cover, Ole looks it up in the background (once per name, up to 6 a call) and adds a short sourced section to the briefing for the rest of the call.
- **Remembers the whole call.** A running summary of what's been discussed, the notes you type, earlier questions you asked and everything Ole already looked up stay in context for every bullet and answer, not just the last few minutes. The summary updates in the background, so bullets never wait on it.
- **Open questions and commitments.** Questions still unanswered and who said they'd do what show under the bullets as the call goes (an answered question drops off), and stay with the meeting.
- **Live and Briefing tabs.** During a call the note page opens on **Live**: **Right now** shows the one or two bullets that change what you say next (an answer to what was just asked, a risk, a contradiction, an open issue on the topic) as large cards; earlier bullets are grouped under the call's **main topics** (collapsed, each with its time and count), with "Earlier" as before until the first topics come; then open questions. Commitments have their own **Commitments** tab with a count of open ones. The side panel beside the note shows Right now and the main topics above the chat, then open questions and the transcript. Only Right now bullets reach the floating window and the Live badge. **Briefing** sits beside Transcript and My notes; Live counts bullets that came while you were on another tab. There is one place to type during a call, **Chat**: ask a question, say "note that…" to add `- [mm:ss] your text` to My notes, tell Ole what to focus on for the rest of the call, or correct it ("it's Dana, not Donna"). One message can do several; Ole replies with what it did, each with Undo, then its answer. A correction fixes Ole's record of the call (commitments, open questions, the summary and bullets) and sticks for the rest of the call. On a bullet, 📝 opens the chat about that bullet, and 👎 also stops that topic for the rest of the call. Afterwards the note is just **Transcript**, **Summary** and **My notes**: what Ole kept of the call goes into the summary (never into My notes), and its sources sit in a collapsed section under the summary.
- **Pin and rate.** Pin a bullet and it lands in your notes and the summary. Thumbs up or down tunes what Ole surfaces on later calls.
- **Ask during the call.** Ole's Ask sits at the bottom of the call's note, on every tab, and answers from the call: the briefing, the running summary, your notes, your earlier questions and your servers, with its source linked when Ole has the link. The latest answer shows above the box (the earlier ones one click away), **Stop** cancels a question, and every answer is also listed on the Live tab and saved with the meeting. ⌘J and the Ask button jump to it during the call; outside a call they open Ask across your meetings as before.
- **Docs during the call.** Add a documentation MCP server (for example Context7 at `https://mcp.context7.com/mcp`, no key) and Ole looks up open-source docs in Prepare, live bullets and Ask.
- **Your servers set the role.** A server that publishes an MCP prompt named `prepare_for_meeting` tells Ole which tools to call and what a good briefing looks like for its world. Your own warm-up instructions in Settings refine it. Ole's own rules only cover format, sources and privacy.
- **Servers can hand Ole a meeting's context in one call.** A server with a read-only tool named `get_meeting_context` gets the meeting's title, focus and start time before the model starts, and its answer becomes the briefing's first source, so the model only looks up what is missing.
- **Meetings from your own calendars.** Auto-prepare, the Agenda and naming a default-titled call use your calendars only (Google Calendar, the Mac calendar and calendar links). Ole never asks an MCP server for your meetings; your servers supply context, and the first one in your Settings order that knows a meeting (from its title, start and the attendees' email domains) supplies it.
- **Careful with names.** Organizations and people your servers mention stay anonymous unless they're part of this meeting, and names never go to a public docs search. When nothing matches the call, bullets stay general.
- **Never caught out by a broken server.** Ole checks your MCP servers in the background and tells you (on Home and with a notification) when one can't be reached or rejects its key, before the call.
- **Hidden while you share, if you like.** Turn it on and, while a call records, Ole's windows stay out of screen sharing (and screenshots; macOS can't tell them apart). A few apps may still show them.
- **Prepare on your Mac if you like.** The briefing can run on the local model instead; live context stays on OpenAI or your own server.
- **Who said what.** Speaker names from Zoom, Teams and Meet.
- **A summary when you hang up.** Discussion, decisions, next steps and open questions, from the transcript and your own notes.
- **Ole's part in your notes.** When the call ends, a short "From Ole" section joins your notes, after any pinned bullets: the running summary, open questions, commitments and the questions you asked with their answers, so the summary and next steps include them.
- **A library of every call.** Folders, search, copy and Markdown export.
- **No bot in the meeting.** Ole records from your Mac; nobody sees an extra participant.
- **Your choice of models.** Transcription runs on your Mac or OpenAI; the briefing, bullets and summaries run on OpenAI with your own key or on any OpenAI-compatible server you run, and summaries can also run on your Mac.

## How it works

<p align="center">
  <img src="docs/assets/how-ole-works-arch.svg" width="900" alt="You and Ole on your Mac take the call audio, ask the AI model you chose (OpenAI or your own server), and look things up read-only on your MCP servers. Updates come from GitHub releases.">
</p>

1. **Prepare.** Before the call, Ole lists your MCP servers' read-only tools, reads each server's `prepare_for_meeting` prompt if it has one, adds your instructions, and lets the model gather a sourced briefing (up to 10 tool calls).
2. **Listen.** Your microphone and the call audio are recorded as two tracks and transcribed live.
3. **Surface.** About every 45 seconds of new conversation, the transcript is checked against the briefing; within about 10 seconds when the other side asks a question or names something the briefing and the bullets don't mention. The tools are only called again when something isn't there.
4. **Wrap up.** Recording stops, the summary is written, and the meeting lands in your library with its transcript, bullets and notes.

## Install

1. Download `Ole-mac-arm64.dmg` from the latest release on the [Releases page](https://github.com/coryjett/ole/releases).
2. Drag Ole to Applications.
3. Ole is not notarized by Apple, so the first open is blocked: open **System Settings > Privacy & Security** and click **Open Anyway** next to Ole.
4. Allow the microphone, call audio and Accessibility when asked. Accessibility is how Ole reads speaker names from Zoom and Teams.

Ole updates itself: new versions download in the background (versions before 1.0 check every 15 minutes, and when the Mac wakes), and a purple **Update ready** pill appears. Click it to restart into the new version, or use **Settings > Updates**. Never while you are recording: during a call the pill offers **After the call** and stays put.

To try release candidates before everyone else, turn on **Settings > Updates > Get preview builds**. Preview builds may have bugs, and going back to a released version needs a reinstall, so export a backup first. Turning it off keeps the preview you have until the next release, which replaces it.

## Set up

In **Settings > Ole**:

| Setting | What to put there |
|---|---|
| **OpenAI key** | A platform key from platform.openai.com. Needed for the briefing and live bullets, and for OpenAI transcription or summaries. |
| **MCP servers** | Add each server's name, URL (https, usually ending in `/mcp`) and key, then **Test** to see how many read-only tools Ole can use. Move servers up or down: the first one that knows a meeting supplies its context and the meeting list. |
| **Warm-up instructions** | Optional. How you want Ole to prepare, e.g. "Look up the customer's open tickets and last incident; lead with anything overdue." or "Pull the candidate's profile and interview feedback; list what's still unknown." |
| **Transcription** | *Local* (whisper.cpp on your Mac) or *OpenAI* (`gpt-transcribe` by default; a retiring model saved earlier is moved to it). |
| **Live streaming** | With OpenAI transcription, live calls stream to `gpt-live-transcribe` so text shows within a second or two; if streaming isn't available, Ole falls back to sending the audio in chunks. On by default. |
| **Assistant** | *Local* (a model on your Mac, summaries only), *OpenAI*, or *Custom server*: any OpenAI-compatible server you run (address ending at `/v1`, optional key, model). Prepare and live context need OpenAI or a Custom server. |

Keys are encrypted with the macOS Keychain and only ever shown masked.

## Privacy

- Meetings, transcripts, notes and bullets live on your Mac in `~/Library/Application Support/Ole`.
- With **OpenAI** picked, call audio and transcript text go to OpenAI on your key. With **Local**, they never leave your Mac.
- Your MCP servers get the tool calls the model makes: the meeting title, your focus, and short search phrases from the conversation, including names the other side says (never sent to a documentation search). Ole only calls tools that read.
- Nobody on the call is told you are recording. Tell them.

<details><summary>FAQ</summary>

**Does it work without an MCP server?** Recording, transcripts, summaries and the library work without one (that part is Yogurt). The prepared context and bullets need it.

**Does it work without OpenAI?** Yes, with local models for transcription and summaries. The briefing and live bullets need an OpenAI key for now.

**How does Ole decide a tool only reads?** The server marks it read-only, or its name starts with get_, list_, search_, find_, read_, query_, fetch_, lookup_ or describe_ and it isn't marked destructive.

**Why does macOS warn me when I open it?** Ole is signed with its own certificate, not an Apple Developer ID, so Apple hasn't checked it. Updates are signed with the same certificate.

**Windows or Linux?** Not yet.

</details>

## Build from source

Needs Xcode Command Line Tools, cmake, Node and pnpm 10.7.

```bash
npx -y pnpm@10.7.0 install
cd app
npx -y pnpm@10.7.0 typecheck && npx -y pnpm@10.7.0 exec vitest run
npx -y pnpm@10.7.0 dev
```

Releasing, the fork rules and how Yogurt's updates are merged in: [OLE.md](OLE.md).

## Models

Local transcription uses Yogurt's models: Parakeet TDT 0.6B v3 (NVIDIA, CC BY 4.0) for the 25 languages it covers and Whisper for the rest, both through whisper.cpp. After a meeting, the other side's speakers can be told apart by voice with TitaNet Large (NVIDIA, CC BY 4.0) through sherpa-onnx and ONNX Runtime (a Beta setting). Local summaries use an open-weight model run through llama.cpp. Their licenses ship in the app (`resources/licenses`) and in [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).

## License

[MIT](LICENSE). Ole is built on [Yogurt](https://github.com/FrigadeHQ/yogurt), copyright 2026 Frigade. Ole's changes copyright 2026 the Ole contributors.
