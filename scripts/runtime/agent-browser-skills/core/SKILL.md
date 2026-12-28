---
name: core
description: How agent-browser works in Deus. Read it before your first command.
---

# agent-browser in Deus

Deus ships this CLI and prepares its session for this chat, so no command needs
a session name, a profile or a browser to connect to. This is the guide for
Deus; the CLI's other skills are not shipped. `agent-browser <command> --help`
explains a command.

## The loop

    agent-browser open <url>       # go to a page
    agent-browser snapshot -i      # its controls, each with a ref such as @e3
    agent-browser fill @e3 "Ada"   # act on a ref
    agent-browser click @e5
    agent-browser snapshot         # the page again: its text and its controls

- `snapshot -i` is for acting: it lists the controls, not the text around them.
  To read what a page says (a message, a result, a paragraph), run `snapshot`,
  or `read` for the page's text alone.
- A ref belongs to the page that printed it. After a navigation, or when a
  command says the page changed, take a new snapshot before you act.
- Join steps that belong together with `&&` in one shell command.

## Acting and waiting

- `click`, `fill` (clears the field first), `type`, `press Enter`, `select`,
  `check`, `hover`, `scroll down 600`, `upload @e4 ./file.pdf`.
- `back`, `forward`, `reload`.
- `wait --text "Saved"`, `wait --url "**/done"`, `wait "#list"`, `wait 1000`
  (milliseconds). Wait for what you expect, then take the next snapshot.
- A page inside the page: `frame "<css of the iframe>"`, then snapshot and act
  there. `frame main` goes back.
- `tab` lists this chat's tabs, `tab new <url>` opens one, `tab <id>` switches
  to one, `tab close` closes the one in use.

## Dialogs and files

- An `alert` is accepted for you. A `confirm` waits for `dialog accept` or
  `dialog dismiss`; `dialog status` says whether one is open.
- A download: click what starts it, then `agent-browser wait --download` prints
  where the file is.
- `pdf <path>` saves the page as a PDF. `screenshot [path]` takes a picture of
  what the page shows now.

## Looking inside a web app

`console`, `errors`, `network requests --filter <text>`, `eval "<js>"`,
`get text <ref>`, `get value <ref>`, `get title`, `get url`, `is visible <ref>`.

## What this session refuses

Deus refuses these in words and does nothing: `--session`, `--profile`, `--cdp`,
`--headed`, `--proxy`, `--extension`, `--restore`, `auth`, `connect`, `batch`,
`profiles`, `dashboard`, `plugin`, `record`, `session list`. Do not look for a
way around a refusal: say what you needed.

## When your tabs are in the person's Browser

Your instructions for the turn say when this is so. Then:

- The person can click and type in your tab at any time. After they do, your
  next input (a click, a key, a hover), `open` or `reload` is refused once
  ("The person just used this tab"): take a fresh snapshot and go on from what
  the page shows now.
- While the person inspects the page, leave it as it is: your input, `open` and
  `reload` are refused until they finish. Snapshots still work.
- While the person is in the page, a dialog is theirs, and your answer to it is
  refused.
- A download you start is saved for you under the name the site gives it, with
  a number if that name is taken, so `download <ref> <path>` and
  `wait --download <path>` cannot put it elsewhere: click, then
  `wait --download` with no path. While the person is in the page, a download
  is theirs.
- You can open six tabs at most.
- `screenshot --full` works when the page fits one screen. For a larger page it
  is refused in words: scroll and take a screenshot of each part.
- Cookie commands work on the page's own address only.
- Also refused in words: `trace` and `profiler`, and a PDF of a page that
  embeds another site's frame.
