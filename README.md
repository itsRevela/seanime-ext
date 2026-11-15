# seanime-ext (itsRevela fork)

Fork of [mohaisreal/seanime-ext](https://github.com/mohaisreal/seanime-ext). The only change is a fixed **Re:ANIME** online-streaming provider (`src/ReAnime`). Every other extension is unchanged from upstream.

## Re:ANIME

Install it in Seanime under **Extensions → Add extensions → Install from URL**:

```
https://raw.githubusercontent.com/itsRevela/seanime-ext/main/src/ReAnime/manifest.json
```

It keeps the upstream id `reanime`, so an existing install keeps its episode mappings.

### What changed (1.1.0, based on upstream 1.0.5)

- **New domain:** reanime.to redirects to reanime.cz, so the provider now targets reanime.cz.
- **Search:** uses `/api/v1/search`; the old `/api/search` returns 404.
- **Episode lists:** the anime page data no longer embeds episodes and the anime node moved. The provider finds the node that carries `anime` and builds the list from the available sub/dub counts.
- **Encrypted playlists:** Flixcloud now serves every HLS playlist as `base64(playlist XOR key)`. The 32-byte key is what the player page's WASM returns from `_c()`. The provider derives it with native WebAssembly or, in Seanime's runtime (which has none), with its built-in WASM interpreter. It then sends the key to Seanime in the `X-Seanime-Playlist-Xor-Key` server header.

### Requirement

Playback needs a Seanime build whose video proxy decodes playlists using that header and never forwards it upstream: [itsRevela/seanime](https://github.com/itsRevela/seanime) 3.8.33 or later. On stock Seanime, search and episode lists work, but Flixcloud streams don't play.

## Tests

```
npm test                                          # offline unit tests (Node 22.13+)
node tests/reanime.live.cjs http://127.0.0.1:43211  # live check through a local Seanime's extension playground
```

The live test needs privileged access to the Seanime API, so run it on the Seanime host itself (loopback).

## License

Upstream has no license file. This repository is a GitHub fork, published under GitHub's terms for forking public repositories, and all credit for the original extensions goes to mohaisreal.
