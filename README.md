<div align="center">

<img src="https://raw.githubusercontent.com/AkashGoenka/coldstart/main/site/logo.svg" alt="coldstart" width="76" height="76" />

<h1>coldstart</h1>

<p>
  <b>Your coding agent gets a mental map of the codebase before it starts digging.</b><br/>
  coldstart hands Claude Code, Codex and Cursor the context that matters the moment you type a prompt, and keeps guiding them while they work.
</p>

<p>
  <a href="https://www.npmjs.com/package/@cstart/coldstart"><img alt="npm version" src="https://img.shields.io/npm/v/%40cstart%2Fcoldstart?style=flat-square&amp;label=npm&amp;color=16708f&amp;labelColor=0d1520"></a>
  <img alt="node &gt;= 18" src="https://img.shields.io/badge/node-%E2%89%A5%2018-16708f?style=flat-square&amp;labelColor=0d1520">
  <a href="#license"><img alt="MIT license" src="https://img.shields.io/badge/license-MIT-16708f?style=flat-square&amp;labelColor=0d1520"></a>
  <img alt="for Claude Code, Codex, Cursor" src="https://img.shields.io/badge/for-Claude%20Code%2C%20Codex%2C%20Cursor-c26714?style=flat-square&amp;labelColor=0d1520">
</p>

<p>
  <a href="https://coldstartmcp.dev/"><b>Website</b></a> &nbsp;·&nbsp;
  <a href="https://coldstartmcp.dev/docs"><b>Docs</b></a> &nbsp;·&nbsp;
  <a href="https://coldstartmcp.dev/blog"><b>Blog</b></a> &nbsp;·&nbsp;
  <a href="https://www.npmjs.com/package/@cstart/coldstart"><b>npm</b></a>
</p>

</div>

An agent that opens an unfamiliar repo spends its first turns guessing: grep for a word, read three wrong files, grep again. Most of the tokens in a session go there, not into the actual change. coldstart gives the agent a mental model of the codebase up front, so it starts from the right files and what is already known about them.

## How it helps, in three moments

**When you type a prompt.** Before the agent makes its first tool call, coldstart puts the notes that match your prompt in front of it (what those files are for, how the flow through them works, what to watch out for), plus the code files that match, when the local embedding model is installed. It does this on the first prompt of a session, after a compaction, and whenever you change topic. On a follow-up it adds at most a one-line hint, and on a short "yes, go ahead" it stays quiet.

**While the agent works.** When the agent starts going in circles (a third grep in a row, a search that came back empty, the same file sliced again and again), coldstart nudges it toward the faster move: ask the notebook a question, open the file it already found, or stop and answer. When an edit lands, it names the files that git history says usually change together with it, so the sibling file or the matching test doesn't get forgotten.

**When the task is done.** The agent writes down what it learned as notes in the repo's notebook, so the next session starts where this one finished. Every note is tied to the files it describes. When those files change, the note is flagged as possibly out of date instead of being served as fact.

```mermaid
flowchart LR
    P["you type a prompt"] --> R["recall<br/>matching notes + files"]
    R --> A["agent works"]
    A -->|"going in circles / edit lands"| N["nudges<br/>ask the notebook, open the file,<br/>files edited together"]
    N --> A
    A -->|"task done"| C["capture<br/>agent writes notes"]
    C --> NB[("notebook<br/>notes tied to files")]
    NB --> R
    K["background keeper<br/>keeps the index current,<br/>flags notes whose files changed"] --> NB
    K --> R
    classDef cold stroke:#16708f,stroke-width:2px
    class R,N,C cold
```

Everything runs on your machine: no API key, no hosted service, no LLM calls from coldstart itself. Ranking a prompt against notes and files uses a small local embedding model that `init` offers to install; without it, coldstart falls back to keyword matching.

---

## Get started

Requires Node.js 18+ on macOS (arm64, x64), Linux (x64, arm64; glibc or musl) or Windows (x64, arm64). `find` ranks in a native module prebuilt for exactly these platforms.

```bash
npm install -g @cstart/coldstart
cd your-project
coldstart init
```

`init` asks which client you use (Claude Code, Codex, Cursor, or other), whether your agent reaches coldstart through the shell or MCP, and whether to install the local embedding model (recommended). It then writes the agent guidance where your client reads it, wires the hooks, creates the notebook, and indexes the repo, so the first prompt is already served.

### Seed the notebook

A new notebook is empty, so recall has nothing to show until agents have done some work. To have notes from the first question, run the seed skill once in your agent:

| Client      | Run           |
| ----------- | ------------- |
| Claude Code | `/seed-notes` |
| Codex       | `$seed-notes` |
| Cursor      | `/seed-notes` |

The agent maps the repo's main mechanisms, sends subagents to trace each one, and writes notes for the files that matter, the flows that connect them, and an overview of how the project is put together. A final pass re-checks every "always", "only" and default claim against the code. Seeding a large codebase can cost quite a lot of tokens, so the agent asks before it starts unless you asked for the seed yourself.

The seed covers orientation: what the system is, how a request reaches its handler, where auth lives, how to add the most common new thing. Real work fills in the rest.

### Upgrade or remove

```bash
npm install -g @cstart/coldstart@latest   # upgrade; re-run `coldstart init` to pick up new guidance
coldstart unwire                          # unwire this repo, keeping the notebook (--purge deletes it)
npm uninstall -g @cstart/coldstart
```

---

## What the agent calls

coldstart's guidance teaches the agent four commands. They answer in milliseconds from a local index of file paths, symbol names, imports and calls.

| Command                               | Answers                                                                                                  |
| ------------------------------------- | -------------------------------------------------------------------------------------------------------- |
| `coldstart find <terms...>`           | Which files are relevant to this concept? Ranked, with why each file ranked and any note's summary.      |
| `coldstart gs <file>`                 | What is in this file, who imports it, who calls each symbol, and which files are usually edited with it? |
| `coldstart kb search "<question>"`    | What does the notebook know about this? Matching notes plus the code files ranked for the question.      |
| `coldstart kb lookup <path> [symbol]` | Everything the notebook knows at one exact address, before editing it.                                   |

Agents without a shell (Claude Desktop, for example) get the same commands as MCP tools, with identical output. The full command reference is in the [docs](https://coldstartmcp.dev/docs).

## Why you can trust the notes

- **Written by the agent that did the work.** A note is written right after a real task, by the agent that just read the code, citing the files and symbols it rests on. That is meaning written after a question was answered, not guessed before anyone asked one.
- **Flagged when the code moves.** Each note records a content hash of the files it cites. When one of them changes, the note shows `[evidence changed: <path>]` and the agent is told to re-check it. A stale note becomes a labelled hypothesis, not a confident wrong answer.
- **Corrected in the session that finds the mistake.** An agent that finds a note wrong is told to fix or retract it there and then, while the evidence is in front of it.

The notebook lives in `.coldstart/notebook/`. Its log merges cleanly across branches, so a team can share it through git (`coldstart kb commit`). It works on any language; where coldstart's index parses the language, notes also track freshness per symbol.

---

## Measured

Two repositories, each run more than once, with the CLI. Each question is asked in two arms that
differ only in whether coldstart is installed: the baseline is plain Claude Code using the search
tools it ships with. Sonnet 5 on both sides, one fresh session per question.

| Repository | Language        | Tokens vs. baseline | Recall | Questions |
| ---------- | --------------- | ------------------- | ------ | --------- |
| Arches     | Python / Django | −64%                | +2 pts | 27        |
| JMRI       | Java            | −31%                | parity | 25        |

The questions come from closed issue reports, which are written before anyone knows where the
fault lives, so they describe a symptom rather than naming a file. The correct answer is the set
of source files in the commit that closed the issue, so ground truth comes from git history rather
than from anyone's judgement.

Those two numbers are not averaged. Per-turn cost differs by language, and the saving comes from
removing turns, so a question an agent can settle in two or three turns has little to give back.
An earlier benchmark on Kafka, Django and Mastodon was discarded: the model has read all three, and
that contaminated both arms. The full method, including what was thrown out and why, is at
[coldstartmcp.dev/benchmark](https://coldstartmcp.dev/benchmark/). The harness itself is a separate
project, [coldbench](https://github.com/AkashGoenka/coldbench), and works on any repository with
git history, including private ones. Both question sets are published with their gold file lists
and the issue number behind each question, at
[coldbench/examples](https://github.com/AkashGoenka/coldbench/tree/main/examples).

## Writing

Longer pieces on the problems behind this tool: what agent sessions actually cost, and what
happened to the design when the measurements disagreed with the plan.

- [Where the tokens go in an agent session](https://coldstartmcp.dev/blog/where-the-tokens-go)
  — session cost is roughly turns × resident context, and output is a rounding error. How to
  decompose your own transcripts instead of trusting anyone's published numbers.
- [An index cannot answer the same question twice](https://coldstartmcp.dev/blog/an-index-cannot-answer-twice)
  — a code graph makes each hop cheaper without reducing how many hops you take, and ranking by
  in-degree makes leaf files structurally unrankable.
- [The tool the agent doesn't call](https://coldstartmcp.dev/blog/the-tool-the-agent-doesnt-call)
  — availability, documentation, and an explicit instruction still don't add up to adoption.
  Including the times our own agents bypassed our own command.
- [From four tools to two](https://coldstartmcp.dev/blog/from-four-tools-to-two)
  — which tools got deleted, which capability genuinely went with them, and why the surface
  stayed small afterwards.
- [Notes about code should be written by whoever read the code](https://coldstartmcp.dev/blog/notes-should-be-written-by-whoever-read-the-code)
  — why the notebook captures in-session rather than summarizing transcripts later.

## More

- [Docs](https://coldstartmcp.dev/docs): every command and flag, the notebook, how the index stays fresh, supported languages, MCP setup.
- [ARCHITECTURE.md](./ARCHITECTURE.md): the index pipeline, the background keeper, caching and notebook internals.
- [TROUBLESHOOTING.md](./TROUBLESHOOTING.md): when something feels stale or a hook doesn't fire.

Development: `npm install && npm run build && npm test`. Run a query from your build with `node dist/index.js find auth --root .`.

## License

MIT — see [LICENSE](./LICENSE).

---

[![coldstart MCP server](https://glama.ai/mcp/servers/AkashGoenka/coldstart/badges/card.svg)](https://glama.ai/mcp/servers/AkashGoenka/coldstart)
