# SIDAmp on TV

The page a Chromecast loads when [SIDAmp for Android](https://github.com/chriskewl/sidamp-android) casts to it,
registered in the Google Cast SDK Developer Console as a Custom Receiver at
`https://www.chriskewl.com/sidamp-cast/`.

The phone plays the SID and streams the sound as live AAC from its own small web server on the same Wi-Fi;
nothing leaves the home network. This page fetches that stream itself and feeds it to the player (Media Source), starting after about half a
second of sound and staying about 0.9 s behind the newest sound (skipping ahead within what it holds), so pause,
skip and seek reach the TV in about a second. If the TV won't let the page fetch from the phone, it hands the
address to the player instead (steady, but it waits for its own cushion first and catches up by playing slightly
faster, never by seeking).

- `index.html`: the screen (Album and title).
- `receiver.js`: messages, sound and screen.
- `c64_mono.ttf`: SIDAmp C64 Mono (GPL), for the C64-font screens to come.

## Messages (namespace `urn:x-cast:org.sidamp.cast`, JSON)

Phone to TV:

| type | fields | meaning |
| --- | --- | --- |
| `stream` | `url` | Play this live AAC stream (from the start of a cast, or after the phone restarts it). |
| `song` | `title`, `artist`, `credit`, `art`, `lengthMs`, `at` | The song's details. `at` = the stream second of its first note: the TV switches the screen when its sound reaches that point, so a song that follows on its own changes title right on time. Leave `at` out to show it now. |
| `state` | `playing`, `positionMs`, `speed` | Play or pause, and where the song is (the TV moves the time bar between updates at `speed`). |
| `flush` | | A jump on the phone (skip, seek): drop what's buffered and play from the live edge. |
| `stop` | | Casting stopped: close the page. |

TV to phone: `streaming` once a `stream` message is handled.

Planned (casting step 2): Picture, Title card and keys, Title card and lyrics, Big lyrics, SID voices,
Screensaver, Auto, Cycle and the Next up card, following the design canvas page "Casting".
