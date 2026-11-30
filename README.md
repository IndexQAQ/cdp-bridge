# cdp-bridge

**Drive a real browser from inside a process sandbox that won't let one start.**

When plain HTTP fetching returns an empty shell, you need a real browser to
render the page. But if your process runs under a restricted token — which is
exactly what agent sandboxes, CI sandboxes and Windows job objects hand you —
Chromium refuses to start at all. This tool puts the browser *outside* the
sandbox and talks to it over the DevTools protocol, which is only HTTP and
WebSocket, and which the restricted process *is* allowed to do.

```bash
node cli.mjs start                        # launch the shared browser once
node cli.mjs fetch https://example.com    # render a page, print its text
node cli.mjs stop
```

No dependencies. Node 22+. Windows, macOS, Linux.

![Three commands: start the browser, render a page through it, stop it](docs/images/quickstart.png)

---

## The problem

You call Chrome. Instead of a browser you get this:

```
FATAL:mojo\public\cpp\platform\platform_channel.cc:112
Check failed: . : Access is denied. (0x5)
crash server failed to launch, self-terminating
```

`0x5` is `ERROR_ACCESS_DENIED` and it happens inside `CreateNamedPipe` — the
very first thing Chromium does when it wants to spawn a renderer, GPU or
network process. There is no fallback path. The browser is gone before it
draws a single pixel.

The usual guesses do not work. All of these still fail:

| Attempt | Result | Why it can't help |
|---|---|---|
| Copy `chrome.exe` into a writable directory | same `0x5` | the blocker is the **process token**, not the file location |
| Point `--user-data-dir` at a writable path | same `0x5` | profile writes are a *later* problem, this one is earlier |
| `--no-sandbox` | same `0x5` | disables Chromium's *inner* sandbox, not the outer token |
| Switch Chrome → Edge | same `0x5` | every Chromium-based browser hits the same API |
| `--single-process` | same `0x5` | still needs a mojo channel |
| `--mojo-use-tcp=...` | same `0x5` | flag does not redirect the bootstrap channel |

### What is actually wrong

Measure the token and the answer is immediate:

```
$ whoami /all
Mandatory Label\Low Mandatory Level          S-1-16-4096
PRIVILEGES INFORMATION
  SeChangeNotifyPrivilege   Bypass traverse checking   Enabled
```

Two things stand out. The process is at **Low integrity**, and it holds a
**restricted token** (4 restricted SIDs, versus 0 for a normal process). A
restricted token means every access check is evaluated twice — once against
the normal SIDs and once against the restricted SID list — and both must pass.
Chromium's bootstrap does not survive that.

A useful sanity check: creating a named pipe is *not* itself forbidden at Low
integrity. Reproducing mojo's exact call (`DUPLEX|OVERLAPPED|FIRST_PIPE_INSTANCE`,
`MESSAGE|READMESSAGE`, with a SACL) by hand returns `ERROR_IO_PENDING (997)` —
perfectly healthy. So "low integrity can't make pipes" is the wrong lesson.
The failure is specific to Chromium initialising its own sandboxing
machinery under a token it never expected.

Since the token is the problem, and you generally cannot change the token you
were given, the only move left is: **don't run the browser there.**

---

## The design

```
   ┌────────────────────────┐        CDP over 127.0.0.1        ┌──────────────┐
   │  restricted process    │  ──────────────────────────────> │    Chrome    │
   │  (Low integrity,       │   plain HTTP  +  WebSocket       │  (healthy    │
   │   restricted token)    │                                  │   token)     │
   │                        │  <────────────────────────────── │              │
   │  node cli.mjs fetch    │        JSON responses            │  renders JS  │
   └────────────────────────┘                                  └──────────────┘
          never spawns a browser                        started once, stays up
```

The restricted side only ever does two things: `fetch()` a local HTTP endpoint
to list tabs, and open a `WebSocket` to speak CDP. Neither requires privileges
the sandbox withholds.

### Startup: the one step that needs a healthy token

`start` is the only command that must run somewhere Chromium can initialise.
On a normal desktop that's just your shell. Inside a sandbox you usually need
one of:

- run `start` once outside the sandbox (from a terminal in the host session),
- or start the browser yourself and let `cli.mjs` attach to the port.

Once it is up it stays up. `status` tells you whether it is alive; only
fall back to `start` when it says `DOWN`.

### Detaching, and a bug worth knowing about

If the browser is a child of the shell that launched it, it dies when that
shell exits — including when a job object tears the whole process group down.
On Windows the fix is `Start-Process`, which creates a new process group:

```js
spawn('powershell', ['-NoProfile', '-Command',
  `Start-Process -FilePath '${exe}' -ArgumentList ${args} -WindowStyle Hidden`,
], { stdio: 'ignore' });
```

Note what is *missing*: `detached: true`. It is tempting to add it, and it
breaks silently. `Start-Process` already detaches; marking the wrapper as
detached lets Node tear the wrapper down immediately, PowerShell never reaches
`Start-Process`, and the browser simply never appears while `start` reports a
timeout. Wait for the wrapper to exit instead — it costs about half a second.

On POSIX, `spawn(exe, args, { detached: true, stdio: [...] })` plus `unref()`
is enough, which is what creates the new session (`setsid`).

---

## How this compares to plain HTTP fetching

This is not a replacement for `fetch`. It is the expensive third rung of a
ladder, and you should climb the ladder in order.

| | Plain HTTP fetch<br>(`fetch`, `curl`, `requests`) | Headless browser<br>(this tool) |
|---|---|---|
| **Server-side rendered HTML** | ✅ perfect | ✅ works, wasteful |
| **JS-rendered SPA** | ❌ empty shell | ✅ real DOM |
| **Infinite scroll / lazy load** | ❌ first batch only | ✅ after `--wait` |
| **Needs a screenshot** | ❌ | ✅ `--shot` |
| **Speed** | ~50–600 ms | ~1–5 s |
| **Memory** | a few MB | 100–300 MB resident |
| **Setup** | zero | browser install + one-time `start` |
| **Works in a restricted sandbox** | ✅ | ✅ *only because* the browser lives outside |
| **Cookies / sessions** | you manage them | persistent profile |
| **Robots / rate limits** | cheap to be polite | easy to be a menace |

### The specific advantage

A plain fetch gives you the **bytes the server sent**. A browser gives you the
**tree the user would have seen**. Those are the same document for a blog post
and completely different documents for an SPA. Concretely, against the same
URL, plain fetch returns a shell whose visible text is roughly
`Loading...` while the browser returns the several kilobytes of content that
JavaScript assembled after boot.

![The same Taobao search URL through plain fetch and through cdp-bridge](docs/images/plain-fetch-vs-browser.png)

That capture is from a live run, not a mock-up. Same URL, same machine, same
moment: `fetch` returned 40 KB of documents containing zero product titles,
and the browser returned 48 price-sorted products — including the logged-in
nickname, which only exists because the browser carried a session the fetch did
not have.

That difference is the entire reason this tool exists. The sandbox problem is
just why it is shaped this way.

### When **not** to use this

Be honest with yourself before paying the cost:

- **`403`, login walls, CAPTCHAs.** A different browser does not defeat these.
  It is still the same IP and the same missing cookie. You will burn a browser
  launch and still get a login page.
- **The page already rendered server-side.** Check the raw fetch first. Most
  article sites, docs, and APIs need nothing more.
- **You need throughput.** Spinning a browser per URL does not scale. Reuse the
  one that's already running, and throttle.

---

## Usage

```bash
node cli.mjs start                 # launch (detached, survives this shell)
node cli.mjs status                # UP/DOWN + version + ws endpoint
node cli.mjs fetch <url> [opts]    # render and print
node cli.mjs stop                  # Browser.close over CDP
```

### `fetch` options

| Option | Meaning |
|---|---|
| `--html` | print `outerHTML` instead of `innerText` |
| `--shot=<path>` | also write a PNG screenshot |
| `--max=N` | truncate output (default 200000) |
| `--timeout=MS` | navigation timeout (default 30000) |
| `--wait=MS` | settle time after `load` (default 800) — raise for slow SPAs |
| `--json` | emit `{url,title,length,text}` instead of raw text |

### Environment

| Variable | Default |
|---|---|
| `CHROME_PATH` | auto-detected (Chrome, Chromium, Edge, Brave) |
| `CDP_PORT` | `9222` |
| `CHROME_PROFILE` | `~/.cdp-bridge/profile-<port>` |

### Exit codes

| Code | Meaning |
|---|---|
| `0` | ok |
| `1` | browser failed to start |
| `2` | bad arguments |
| `3` | browser not running (run `start`) |
| `4` | navigation or evaluation failed |

---

## Security notes

Read these before exposing this to anything.

- **The debugging port is a loaded gun.** Anyone who can reach the CDP
  endpoint controls the browser, including its cookies, saved passwords, and
  every page it can reach. This tool passes
  `--remote-debugging-address=127.0.0.1` so it binds to loopback only. Do not
  remove that flag, and do not put this behind a port forward.
- **The profile is a real browser profile.** It persists cookies between runs
  by design, which is convenient and also means it accumulates identity. Treat
  `~/.cdp-bridge/profile-<port>` as sensitive; delete it to reset.
- **`--no-sandbox` is deliberately not used** by default. If you add it, you
  are disabling Chromium's own renderer sandbox, which is a much bigger deal
  than the sandbox this tool works around.
- **Respect the sites you fetch.** Rate limits and robots rules still apply.
  Running a real browser does not grant permission.

---

## How to verify it yourself

The claims above are testable, and you should test them rather than trust
them. On Windows:

```bash
# 1. Confirm the token is the problem: inside the sandbox
chrome --headless=new --dump-dom "data:text/html,<h1>hi</h1>"
#    -> FATAL platform_channel.cc:112, 0x5

# 2. Confirm it is the token and not the path: try a writable profile
chrome --headless=new --user-data-dir=C:\writable\profile --dump-dom ...
#    -> identical FATAL

# 3. Confirm the token shape
whoami /all
#    -> Mandatory Label\Low, and a restricted-SID list

# 4. Confirm the bridge works anyway
node cli.mjs start && node cli.mjs status
```

The interesting part of step 2 is that it fails *identically*. If moving the
binary or the profile were the answer, that command would succeed.

---

## Limitations

- **Chromium only.** Firefox's remote protocol is not CDP and is not supported.
- **No interaction.** This renders and dumps. No clicking, typing, or scripted
  flows. Extend `fetchPage` if you need more CDP domains.
- **One shared profile.** Concurrent `fetch` calls each open their own tab, so
  they work, but they share cookies.
- **`start` needs a healthy token.** By design. That is the whole premise.
- **Keep the profile off a low-integrity directory.** See below — this is the
  single most confusing failure mode in practice.

### Pitfall: the profile directory inherits sandbox restrictions

`start` can fail with a plain "did not come up" even when it worked a minute
ago, purely because of *where the profile lives*.

On Windows a directory can carry a **mandatory integrity label**. If the
workspace root is marked Low — which is exactly what some sandboxes do to
confine writes — then anything created under it inherits that label:

```
> icacls D:\your\workspace
    Mandatory Label\Low Mandatory Level:(OI)(CI)(NW)
```

Chromium wants to write a profile that a *less*-restricted process can read
back, so it tries to set a higher label on its own files. Under an inherited
Low label that is denied, the browser exits during startup, and all you see is
a timeout. Nothing about the error mentions integrity.

Symptom: `start` times out for `--user-data-dir=D:\workspace\...\_profile`
but succeeds for the default (`~/.cdp-bridge/profile-<port>`).

Fix: leave `CHROME_PROFILE` unset so the profile lands in your home directory,
or point it somewhere without a restrictive label:

```bash
CHROME_PROFILE=%LOCALAPPDATA%\cdp-bridge\profile node cli.mjs start
```

This is also why the workspace root is a bad place for a browser profile in
general: it is, by construction, the directory your sandbox is most
aggressive about.

### Pitfall: an orphaned timer can stall the process for the full timeout

`fetchPage` waits for either the load event or a timeout:

```js
await Promise.race([loadP, sleep(timeout)]);
```

`Promise.race` resolves with whichever settles first, but it does **not**
cancel the loser. The `sleep(timeout)` timer keeps running after the load
event wins, and Node will not let the process exit while a timer is pending —
so work that finished in 0.9 s keeps the process alive for the full 30 s
timeout instead.

This repository's CLI already calls `process.exit()` at the end of every path,
which hides the symptom completely. A sibling tool without that forced exit
measured **30.2 s for a page that loaded in 0.9 s**, with `loaded=true` the
whole time — nothing else about the run looked wrong.

`fetchPage` therefore uses a cancellable sleep and clears the loser:

```js
const bail = sleepCancellable(timeout);
await Promise.race([loadP, bail]);
bail.cancel();
```

If you copy `fetchPage` into your own script and your script ends by letting
the event loop drain naturally (rather than calling `process.exit`), keep this
clearing step. Otherwise you will inherit the stall and it will look like the
network is slow.

## License

MIT.
