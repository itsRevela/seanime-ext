const assert = require("node:assert/strict")
const { readFileSync } = require("node:fs")
const { stripTypeScriptTypes } = require("node:module")
const { join } = require("node:path")
const test = require("node:test")
const vm = require("node:vm")

const source = stripTypeScriptTypes(readFileSync(join(__dirname, "../src/ReAnime/main.ts"), "utf8"))
const wasmFixture = JSON.parse(readFileSync(join(__dirname, "fixtures/flixcloud-player-wasm.json"), "utf8"))
const baseUrl = "https://reanime.cz"
const KEY_HEADER = "X-Seanime-Playlist-Xor-Key"

function provider(fetch = async () => ({ ok: false })) {
    return vm.runInNewContext(`${source}\nnew Provider()`, {
        fetch, URL, URLSearchParams, TextDecoder, TextEncoder, Buffer,
    })
}

function json(data) {
    return { ok: true, json: async () => data, text: async () => JSON.stringify(data) }
}

function xorObfuscate(text, key) {
    const plain = Buffer.from(text, "utf8")
    return Buffer.from(plain.map((byte, i) => byte ^ key[i % key.length])).toString("base64")
}

// SvelteKit page data as reanime.cz serves it now: layout node first, a skipped
// node, then the page node, with no episode list embedded.
function animePageData({ subbed = 12, dubbed = 0, episodesTotal = 12, lastEpisode = 12 } = {}) {
    return {
        type: "data",
        nodes: [
            { type: "data", data: [{ isAuthed: 1 }, false] },
            null,
            {
                type: "data",
                data: [
                    { anime: 1 },
                    { anime_id: 2, anilist_id: 3, subbed: 4, dubbed: 5, episodes_total: 6, last_episode: 7 },
                    "grand-blue-dreaming-95fgvc", 100922, subbed, dubbed, episodesTotal, lastEpisode,
                ],
            },
        ],
    }
}

const MASTER = "#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=5184,RESOLUTION=1920x1080\n../abc/video.m3u8\n"

test("searches the reanime.cz v1 endpoint and maps results", async () => {
    const requested = []
    const p = provider(async url => {
        requested.push(url)
        return json({ results: [{ anime_id: "grand-blue-dreaming-95fgvc", anilist_id: 100922, title: { english: "Grand Blue Dreaming" }, subbed: 12, dubbed: 0 }] })
    })

    const results = await p.search({ query: "Grand Blue Dreaming", dub: false, year: 2018 })

    assert.match(requested[0], /^https:\/\/reanime\.cz\/api\/v1\/search\?q=Grand\+Blue\+Dreaming&limit=10&offset=0&year=2018$/)
    assert.equal(results.length, 1)
    assert.equal(results[0].id, "grand-blue-dreaming-95fgvc")
    assert.equal(results[0].url, `${baseUrl}/anime/grand-blue-dreaming-95fgvc`)
    assert.equal(results[0].subOrDub, "sub")
})

test("builds the episode list from page data when episodes are not embedded", async () => {
    const p = provider(async url => {
        if (url === `${baseUrl}/anime/grand-blue-dreaming-95fgvc/__data.json`) return json(animePageData())
        return { ok: false, status: 404 }
    })

    const episodes = await p.findEpisodes("grand-blue-dreaming-95fgvc")

    assert.equal(episodes.length, 12)
    assert.equal(episodes[0].id, "grand-blue-dreaming-95fgvc|1|100922")
    assert.equal(episodes[11].number, 12)
    assert.equal(episodes[0].url, `${baseUrl}/watch/grand-blue-dreaming-95fgvc?ep=1`)
})

test("episode count prefers available counters and falls back to the total", () => {
    const p = provider()
    const count = data => p._availableEpisodeCount(p._animeDataRoot(data))

    assert.equal(count(animePageData({ subbed: 5, dubbed: 3, episodesTotal: 12, lastEpisode: 5 })), 5)
    assert.equal(count(animePageData({ subbed: 1180, dubbed: 1159, episodesTotal: 0, lastEpisode: 0 })), 1180)
    assert.equal(count(animePageData({ subbed: 0, dubbed: 0, episodesTotal: 24, lastEpisode: 0 })), 24)
    assert.equal(p._animeDataRoot({ nodes: [null, { type: "data", data: [{ seo: 1 }, "x"] }] }), null)
})

test("interpreted WASM playlist key matches the native _c() export", async () => {
    const wasmBytes = new Uint8Array(Buffer.from(wasmFixture.w_payload, "base64"))
    const { instance } = await WebAssembly.instantiate(wasmBytes, {})
    const pointer = instance.exports._c()
    const expected = Array.from(new Uint8Array(instance.exports.memory.buffer).slice(pointer, pointer + 32))

    const p = provider()
    const interpreted = p._interpretedWasmPlaylistKey(wasmBytes)

    assert.ok(interpreted, "interpreter must derive a key")
    assert.deepEqual(Array.from(interpreted), expected)
    assert.deepEqual(Array.from(p._flixCloudPlaylistKey(wasmBytes)), expected)
})

test("decodes obfuscated playlists and rejects wrong keys", () => {
    const p = provider()
    const key = new Uint8Array(Buffer.from("0123456789abcdef0123456789abcdef"))
    const wrongKey = new Uint8Array(Buffer.from("fedcba9876543210fedcba9876543210"))
    const obfuscated = xorObfuscate(MASTER, key)

    assert.equal(p._decodeObfuscatedPlaylist(obfuscated, key), MASTER)
    assert.equal(p._decodeObfuscatedPlaylist(obfuscated, wrongKey), null)
    assert.equal(p._isPlainPlaylist(String.fromCharCode(0xfeff) + MASTER), true)
    assert.equal(p._isPlainPlaylist(obfuscated), false)
    assert.equal(p._bytesToBase64(key), Buffer.from(key).toString("base64"))
})

test("HLS check reports obfuscated playlists as playable only with the key", async () => {
    const key = new Uint8Array(Buffer.from("0123456789abcdef0123456789abcdef"))
    const body = xorObfuscate(MASTER, key)
    const p = provider(async () => ({ ok: true, text: async () => body }))

    const withKey = await p._checkHls("https://fetch.example/master.m3u8", "https://flixcloud.cc/e/x", key)
    const withoutKey = await p._checkHls("https://fetch.example/master.m3u8", "https://flixcloud.cc/e/x", null)
    const plain = await provider(async () => ({ ok: true, text: async () => MASTER }))
        ._checkHls("https://fetch.example/master.m3u8", "https://flixcloud.cc/e/x", null)

    assert.deepEqual({ ...withKey }, { playable: true, obfuscated: true })
    assert.deepEqual({ ...withoutKey }, { playable: false, obfuscated: false })
    assert.deepEqual({ ...plain }, { playable: true, obfuscated: false })
})

test("Flixcloud requests declare their real browser context instead of a page visit", async () => {
    const seen = []
    const p = provider(async (url, options) => {
        seen.push({ url, headers: options?.headers || {} })
        return { ok: false, status: 404, text: async () => "" }
    })

    await p._resolveSource("https://flixcloud.cc/e/abc?v=2")
    await p._checkHls("https://fetch.example/master.m3u8", "https://flixcloud.cc/e/abc?v=2", null)

    const player = seen.find(r => r.url.startsWith("https://flixcloud.cc/e/"))
    assert.equal(player.headers["Sec-Fetch-Dest"], "iframe")
    assert.equal(player.headers["Sec-Fetch-Mode"], "navigate")
    assert.equal(player.headers["Sec-Fetch-Site"], "cross-site")
    assert.equal(player.headers.Referer, `${baseUrl}/`)

    const playlist = seen.find(r => r.url.endsWith("master.m3u8"))
    assert.equal(playlist.headers["Sec-Fetch-Dest"], "empty")
    assert.equal(playlist.headers["Sec-Fetch-Mode"], "cors")
})

test("server headers carry the playlist key and stop at the first keyed source", async () => {
    const p = provider()
    p._getAvailability = async () => ({ hasContent: true, subbed: 12, dubbed: 0 })
    p._findFlixServers = async () => [
        { serverName: "HD-2", dataType: "sub", dataLink: "https://flixcloud.cc/e/a?v=2" },
        { serverName: "HD-1", dataType: "sub", dataLink: "https://flixcloud.cc/e/a?v=1" },
    ]
    const resolved = []
    p._toVideoSource = async link => {
        resolved.push(link.serverName)
        return { source: { url: `https://fetch.example/${link.serverName}/master.m3u8`, type: "m3u8", quality: link.serverName, subtitles: [] }, playlistKey: "a2V5" }
    }

    const server = await p.findEpisodeServer({ id: "grand-blue-dreaming-95fgvc|1|100922", number: 1, url: "" }, "default")

    assert.deepEqual(resolved, ["HD-2"])
    assert.equal(server.videoSources.length, 1)
    assert.equal(server.headers[KEY_HEADER], "a2V5")
    assert.equal(server.headers.Referer, "https://flixcloud.cc/")
})

test("server headers omit the playlist key for plain sources", async () => {
    const p = provider()
    p._getAvailability = async () => ({ hasContent: true, subbed: 12, dubbed: 0 })
    p._findFlixServers = async () => [{ serverName: "HD-2", dataType: "sub", dataLink: "https://cdn.example/e/a" }]
    p._toVideoSource = async () => ({ source: { url: "https://cdn.example/master.m3u8", type: "m3u8", quality: "HD-2", subtitles: [] } })

    const server = await p.findEpisodeServer({ id: "x|1|1", number: 1, url: "" }, "default")

    assert.equal(server.headers[KEY_HEADER], undefined)
    assert.equal(server.videoSources.length, 1)
})
