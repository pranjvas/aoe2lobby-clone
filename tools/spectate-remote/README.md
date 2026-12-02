# AoE2 spectator remote

Controls the game you're spectating in Age of Empires II: DE from outside it: **go live**, **go to any later moment**,
pause, replay speed, the player to watch, fog of war, view lock and all visible. Windows only; needs Node.js. Nothing is
installed.

Start it with `start.cmd` (or `node tools/spectate-remote/remote.js`), then spectate a game in AoE2 as usual. A bar sits
over the game:

| | |
|---|---|
| **GO LIVE** (Ctrl+Alt+L) | fastest speed until the view catches up with the game, then normal speed |
| Timeline | click anywhere ahead to go there; gold is where you are, red is the estimated live moment. A click close to the red mark (it lights up and says GO LIVE) goes live: live moves on while you catch up, so a point just short of it would leave you minutes behind |
| **Go to...** (Ctrl+Alt+J) | type a time: `12:30`, `1:02:03`, or minutes (`25`) |
| +1 min (Ctrl+Alt+]) | a minute on |
| Pause, Slower, Faster, Normal | the game's own replay controls |
| Watch | the player whose view to follow (Gaia, 1-8) |
| Fog, View lock, All visible | the spectator panel's checkboxes |
| Hide (Ctrl+Alt+S) / Quit | |

While it's going somewhere, the bar says how fast the game really plays and about how long is left.

## What the game doesn't allow

- **Going back.** The game turns its Restart button off while you spectate, and it can only play forward, so the
  remote can only go forward. (A finished game's replay, opened from the game's Replays menu, can be restarted, but
  the game writes no recording then, so the remote can't follow it.)
- **Unlimited speed.** Fast-forward is as fast as your PC can play the game. Tested on 3 Dec 2026: an 8-player game
  two hours in played at about 1.8x normal at the fastest setting, so catching up 35 minutes there takes a long time.

## How it works

- **Where the view is.** The game writes its recording of the game you watch as it plays it, a sync step every
  60-125 ms. `clock.js` reads only the new bytes of the newest recording, so it always knows the in-game time.
- **Pressing for you.** `input.ps1` presses the game's spectator hotkeys (read from your hotkey profile, so your own
  bindings are used) and clicks the spectator panel, bringing the game to the front first. It also draws the bar,
  which never takes the keyboard from the game.
- **Going somewhere.** Fastest replay speed until the recording reaches the time, then normal speed. Live: fastest
  speed until playback falls back to the game's own pace, which means it has caught up with what the game has
  received (spectators stay the lobby's delay behind, often 2 minutes). That pace held for 8 seconds counts as live
  even when the estimate of live is off, and the estimate is then corrected: pauses and lag make it run ahead (2
  minutes after 1:50 of an 8-player game). More than 10 minutes behind the estimate, a slow stretch is taken to be the
  PC, not live: late in a big game it can play barely faster than the game itself.
- **How far behind live** comes from aoe2lobby.online's list of games in progress (when the game started); `--no-site`
  turns that off.

## Safety

It only presses anything while you **spectate**. A recording of a game you play holds camera records; the remote
checks the newest recording right before every key and refuses when it's a game you're playing, when no game is being
spectated, or when the game has ended.

## Checking it without touching the game

`node tools/spectate-remote/remote.js --dry` follows the recording and prints what it sees, and what it would press
for actions typed into it (`live`, `forward`, `back`, `goto 12:30`, `pause`, `watch 3`, ...).
