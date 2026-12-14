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
- `c64_mono.ttf`: SIDAmp C64 Mono (GPL), for the C64 lettering and lyrics.
- `pcm-worklet.js`: plays the uncompressed sound.

## Messages (namespace `urn:x-cast:org.sidamp.cast`, JSON)

Phone to TV:

| type | fields | meaning |
| --- | --- | --- |
| `stream` | `url`, `pcm`, `rate` | Play the live sound: `pcm` (16-bit LE stereo at `rate`, through an AudioWorklet) first, the AAC stream at `url` if that gives no sound. |
| `song` | `title`, `artist`, `credit`, `art`, `picture`, `card`, `lengthMs`, `lyricsUrl`, `at` | The song's details. `at` = the stream second of its first note: the TV switches the screen when its sound reaches that point, so a song that follows on its own changes title right on time. Leave `at` out to show it now. |
| `state` | `playing`, `positionMs`, `speed` | Play or pause, and where the song is (the TV moves the time bar between updates at `speed`). |
| `lyric` | `index`, `at` | The sung line (the song's FLG count; line n, from 1, while it is n) from stream second `at` on. |
| `screen` | `screen`, `size`, `lyricFont`, `lyricColor`, `lyricStyle` | What the TV shows (album, picture, piclyrics, card, cardlyrics, lyrics, screensaver), the screensaver size, and the phone's lyric settings (c64/modern, white/c64, highlight/markers/reverse/larger). |
| `volume` | `level` | The page's own volume, 0 to 1. |
| `flush` | | A jump on the phone (skip, seek): drop what's buffered and play from the live edge. |
| `stop` | | Casting stopped: close the page. |

TV to phone: `streaming` once a `stream` message is handled.

Planned (casting step 2): Picture, Title card and keys, Title card and lyrics, Big lyrics, SID voices,
Screensaver, Auto, Cycle and the Next up card, following the design canvas page "Casting".
