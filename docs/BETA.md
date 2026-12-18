# Ole beta

**A Mac app that records your calls, briefs you before them, and pops up context while you talk.** Beta: expect rough edges.

## Get started (10 minutes)

1. **Download** `Ole-mac-arm64.dmg` from the [latest release](https://github.com/solo-io/ole/releases/latest) and drag Ole to Applications. Needs Apple silicon and macOS 14.4+.
2. **Open it once,** then **System Settings › Privacy & Security › Open Anyway** (the app isn't notarized yet).
3. **Paste your OpenAI key** when asked. Roughly $1 to $2 per hour of calls.
4. **Connect your calendar:** Settings › Ole › Google Calendar, or allow the Mac Calendar.
5. **Add your MCP servers** (optional): Settings › Ole › MCP servers. They're where briefings and live context come from.
6. **Join a call** and click **Take notes**. Tell people you're recording.

## More detail

<details>
<summary><b>What Ole is</b></summary>

- **Records your calls.** Your voice and the call audio, transcribed as people talk, with a summary afterwards.
- **Briefs you and helps live.** A briefing before each calendar meeting, and Right now cards during the call.
- **Uses your MCP servers for context.** It can look up anything your MCP servers' read-only tools cover (docs, tickets, code, a CRM, a wiki), for briefings, cards and chat answers. Ask outside calls (the Chat page) uses them too when Live runs on OpenAI or your own server: "what is Example Corp's deal size?" comes back with the amount and the source it came from.
- **Keeps everything encrypted on your Mac.** Database, recordings and saved keys are encrypted at rest.

</details>

<details>
<summary><b>Install</b></summary>

**Needs:** a Mac with Apple silicon and macOS 14.4 or later.

1. **Download** `Ole-mac-arm64.dmg` from the newest release at https://github.com/solo-io/ole/releases.
2. **Install:** open the DMG and drag Ole to Applications.
3. **First launch is blocked** because the app is not notarized. Open Ole once, then go to **System Settings › Privacy & Security** and click **Open Anyway**.
   - **Older macOS:** Control-click Ole in Applications, choose **Open**, then **Open** again.
4. **Keychain prompt:** if macOS asks about **"Ole Safe Storage"**, choose **Always Allow**. That keychain entry holds the key to your encrypted data.
5. **Updates install themselves** after that. Each release is signed so your copy accepts it, so new versions download in the background and install when you quit.
   - **Keychain prompt after an update:** macOS may ask about **"Ole Safe Storage"** again. Enter your login password and choose **Always Allow**. Once releases are signed with an Apple Developer ID, it asks one last time, then stops.
   - **Restart sooner:** Settings › Updates › **Restart ¡ole!**, or **Check for updates** in the menu bar menu.
   - **Preview builds:** Settings › Updates › **Get preview builds** installs release candidates too. They may have bugs and going back needs a reinstall, so export a backup first. Turning it off keeps the preview until the next release replaces it.

**macOS permissions it asks for** (Settings › What ¡ole! can use shows each one and its status):

- **Microphone:** your side of the call.
- **Call audio:** the other side. System Settings › Privacy & Security › Screen & System Audio Recording, under **System Audio Recording Only**. Audio only, no screen capture.
- **Calendar:** meeting titles and attendees from the Mac Calendar app.
- **Notifications:** a prompt to record when a call starts.
- **Accessibility** (shown as **Names from your calls**): speaker names from supported call apps.
- **Automation:** macOS may ask once per app. Ole reads your browser's tab name to spot a browser call, and pauses Music or Spotify while it records.

</details>

<details>
<summary><b>Models and cost</b></summary>

**Paste your OpenAI key** during first run (**Connect OpenAI**), or later in **Settings › Ole › OpenAI key**, then click **Test**.

- **First run** has **Also use OpenAI for transcription and summaries** ticked: that switches Transcription and Assistant to OpenAI.
- **From Settings:** a key that tests green switches them to OpenAI too, with an **Undo**.
- **Out of the box,** before any key, both are **Local**.

**What uses the key** (the defaults in Settings › Ole):

- **Live transcription:** `gpt-live-transcribe`, streamed while people talk (**Live streaming**, on by default). About $0.017 per minute of speech.
- **Transcription model:** `gpt-transcribe`, used when Live streaming is off or can't connect. About $0.0045 per minute.
- **Live bullets and summaries model:** `gpt-5.6-luna`, for Right now cards, the Live tab, notes and chat.
- **Prepare model:** `gpt-5.6-terra`, for the briefing before a call.
- **Rough total:** about $1 to $2 per hour of calls.

**Local option (free, on-device, slower):**

- **Where:** Settings › Ole › **Transcription** and **Assistant**, choose **Local**.
- **Live words** come from Apple's on-device speech (macOS 26 or later); the saved transcript uses Whisper on your Mac.
- **Notes** are written by a local notes model, downloaded once.
- **Trade-off:** with Assistant on Local, Prepare and live context are off and your MCP servers are not used.
- **Middle ground:** **Prepare runs on › This Mac** writes briefings with the local model and keeps live context on the Assistant.

</details>

<details>
<summary><b>Your own server or gateway (key from a command)</b></summary>

If your models sit behind a gateway or server that only accepts short-lived keys:

1. **At first run,** choose **Use my own server instead** on the OpenAI step: an OpenAI-compatible server or gateway, with a key or a command that prints one. It shows the same fields as steps 2 to 5 below, and **Continue** (after a passing **Test**) sets Live and Notes to **Same connection as Prepare**, and Transcription too when your server lists a transcription model (otherwise Transcription stays on this Mac). Or choose **Not now** and set it up in Settings:
2. **Settings › ¡ole! › Prepare › Runs on:** Custom server, and enter its address (ending in `/v1`).
3. **Key:** choose **Get the key from a command**, and enter the program that prints a fresh key, for example `~/.local/bin/key-helper token`. It must print only the key.
4. Click **Test command**. Ole shows whether it got a key, its length and, for a JWT, when it expires. The key itself is never shown or saved.
5. Pick your **Model** and click **Test**.
6. For **Live, Notes and Transcription**, choose **Same connection as Prepare** to use the same server and key.

Ole runs the command again before the key expires (a JWT a minute early; other keys every 60 seconds, which you can change), and once more if the server refuses a key. The command runs without a shell, so pipes and `;` don't work; put anything complex in a script.

</details>

<details>
<summary><b>Calendar</b></summary>

**Google Calendar, one click:**

1. Open **Settings › Ole › Google Calendar** and click **Connect Google Calendar**.
2. Your browser opens Google's sign-in. If it shows **"Google hasn't verified this app"**, click **Advanced**, then **Go to ole!**.
3. Allow read access and close the tab. The row says **Connected as** your address.

- **Read-only:** Ole asks only for read access to events (`calendar.events.readonly`).
- **More calendars:** add their IDs under **Other calendars**, separated by commas. Your primary calendar is always read.
- **Workspace admin blocked it?** Add the Google account to macOS Calendar (System Settings › Internet Accounts) instead.

**Mac Calendar also works:** allow the Calendar permission and Ole reads the calendars in the Calendar app. Turn individual calendars on or off under **Settings › Calendars**.

**What the calendar drives:** the menu bar schedule, **Take notes** on the Agenda, and automatic briefings (**Settings › Ole › Calls › Prepare before calendar meetings**, 10 minutes before by default).

</details>

<details>
<summary><b>MCP servers for briefings and lookups</b></summary>

**Where:** **Settings › Ole › MCP servers › Add server**: name, URL, **Add**, then paste the key, **Save**, and **Test**. First run offers the same list (**Add your MCP server**).

- **Green test** reads **Connected: N read-only tools**. **Show tools** lists them.
- **Order matters:** use the arrows to put the server that knows your customers first.
- **Switch** a server off without removing it.
- **Any MCP server** you already use works, on any topic; none is required.
- **Read-only:** Ole only calls tools the server marks read-only, or that are named like a read (`get_`, `list_`, `search_`) and not marked destructive. During a call it uses only lookup tools (search, get, find, list and similar).

**What Ole uses them for:**

- **Context only:** matching a meeting to the organization it is with, the briefing, Right now cards, **Go deeper** and chat answers.
- **Never your calendar:** meetings come only from Google Calendar or the Mac Calendar, never from an MCP server.
- **Read-only tools only.**
- **Needs OpenAI or a Custom server** as the Assistant. With Local, Ole doesn't call these servers.

**Keeping calls fast with several servers:**

- **Every server costs time.** During a call each card update sends the model the lookup tools of every server that is on, so more tools make every update bigger and slower.
- **Add a server for topics your calls actually cover.** One you rarely need still costs time on every update.
- **Prefer a few broad search tools** over dozens of narrow ones. **Connected: N read-only tools** with a large N is a warning sign.
- **Put the server that knows your customers first.** Ole tries servers in list order.
- **Switch off** servers you only need now and then; a switched-off server costs nothing.
- **A slow server shows** as "Source was slow" on cards. Live lookups wait about 2.5 seconds; briefings wait up to 15 seconds for the slowest server.
- **Find the slow one:** the end-of-call line in `~/Library/Application Support/Ole/logs/main.log` starting `ole timing:` names it (`mcp ... worst p95 Xs (tool)`, `timeouts`). A tool regularly over 2.5 seconds is slowing your cards.

**Privacy rule for names:**

- **Names and email domains** (a person or company said on the call, attendees' domains, invite hints) go only to tools allowed to receive them.
- **Allowed:** a tool its server marks closed-world (`openWorldHint: false`), or one named like a record lookup.
- **Never allowed:** tools marked open-world, or anything that looks like a web or docs search.
- **No toggle:** this is decided per tool from what the server declares.

</details>

<details>
<summary><b>During a call</b></summary>

- **Menu bar:** shows the meeting on now ("Standup • 7m left") or the next one within the hour. Click it for today's and tomorrow's schedule, **Join and record**, and **Open note**.
  - **Hide the name:** Settings › Ole › Calls › **Show the meeting name in the menu bar**. Screen sharing shows the menu bar.
- **Start:** **Take notes** on the meeting in the Agenda, or **Join and record** from the menu bar. Tell people you're recording.
- **Live tab:** the call in a nutshell: topics, decisions, open questions, key statements, and the commitments count.
- **Briefing tab:** the full pre-call briefing. **Commitments** lists who promised what.
- **Right now cards:** short, actionable context in the side panel. Hover a card for its actions:
  - **📌 Pin:** keeps it in the notes and summary.
  - **🔎 Go deeper:** asks Ole for the detail behind it; the answer lands in the chat.
  - **More (…):** Helpful, Not helpful, Add note.
- **Ask:** **⌘J** asks Ole about the call.
- **Hide Ole while sharing your screen:** Settings › Ole › Calls. Off by default. Applies only while a call records; Ole also can't be screenshotted then.

</details>

<details>
<summary><b>Read your calls from other AI apps</b></summary>

Ole has a built-in MCP server, so AI apps on your Mac (Claude Code, Claude Desktop or any MCP client) can read your meetings. Handy right after a call, before the recording reaches anything else.

- **Turn it on:** Settings › AI apps › **Let AI apps read your meetings**. Off by default.
- **Connect an app:** copy the **MCP command** shown there and add it as a local (stdio) MCP server in your AI app. For Claude Code: `claude mcp add ole -- "<the copied command>"`.
- **What apps can use:** `list_meetings`, `get_meeting`, `get_transcript`, `search` (across titles, transcripts and notes) and `get_audio`.
- **Example:** "List my meetings from today, then summarize the transcript of the last one."
- **Who can connect:** only apps running as you on this Mac. Settings shows which apps are connected.
- **Privacy:** what an app reads goes to that app's AI, if it uses an online one.

</details>

<details>
<summary><b>Privacy and data</b></summary>

- **Encrypted at rest:** the database (meetings, transcripts, notes, chats, people), call audio, briefings and Ole's per-meeting files.
- **The data key** lives in your macOS keychain (**Ole Safe Storage**); so do your OpenAI and MCP keys.
- **Where it lives:** your Mac only, in `~/Library/Application Support/Ole`.
- **What leaves your Mac:**
  - **OpenAI:** call audio for transcription, and transcript text, briefing and lookups for cards, notes and Prepare (only when set to OpenAI).
  - **Your MCP servers:** the lookups for briefings and cards, under the names rule above.
  - **Google:** only the read-only calendar request.
  - **Usage stats (only if you opt in):** counts and timings under a random id, such as how many cards a call had, how fast they came, and which models Ole is set to use. Never transcripts, titles, names, emails, notes, card text, or anything from your MCP servers.
- **Usage stats:** off unless you choose **Share**: on the welcome screen, in the one-time prompt on Home, or in **Settings › ¡ole! › Privacy**. **See what's sent** there shows the last few payloads exactly as sent. Turning it off stops sending at once and deletes the random id.
- **Backups:** **Settings › Backup › Export backup**, sealed with a passphrase (8 characters or more). Ole can't recover a lost passphrase. **Import notes** restores one.
- **Retention:** **Settings › Ole › Local data › Keep account data for**, 90 days by default (1 to 365). Covers records fetched from your MCP servers, not your notes or transcripts.
- **Recordings:** **Settings › General › Keep audio recordings after meetings** decides whether call audio is kept.

</details>

<details>
<summary><b>Getting help and giving feedback</b></summary>

- **Where:** a Slack DM to Cory Jett. Not GitHub issues: the repo is public.
- **Include your Ole version:** Settings › Updates shows **Version …**; the menu bar menu shows it too.
- **Helpful extras:** what you clicked, what you expected, and the time of the call.
- **Never paste** customer transcripts or briefings into Slack or an issue.

</details>

<details>
<summary><b>Known limits</b></summary>

- **Mac only** for the beta. Windows and Linux builds exist but encrypted recording is untested with a real mic.
- **Not notarized:** the Open Anyway step is needed once per install.
- **Google sign-in is unverified:** the warning screen stays, and the app is capped at 100 Google users until Google verifies it.
- **Live cards are being tuned:** expect some misses and some noise. Helpful and Not helpful feedback on cards helps.

</details>
