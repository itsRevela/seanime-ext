// Run against a local Seanime instance: node tests/reanime.live.cjs [http://127.0.0.1:43211]
// The provider, requests and HLS probes execute in Seanime's native Goja runtime
// (no WebAssembly there, so this also covers the interpreted playlist-key path).
const assert = require("node:assert/strict")
const { readFileSync } = require("node:fs")
const { join } = require("node:path")

const base = process.argv[2] || "http://localhost:43211"
assert.match(base, /^http:\/\/(?:127\.0\.0\.1|localhost):\d+$/)
const source = readFileSync(join(__dirname, "../src/ReAnime/main.ts"), "utf8")
const GRAND_BLUE_DREAMING = 100922

async function run(method, inputs, code = source) {
    const response = await fetch(`${base}/api/v1/extensions/playground/run`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Origin: base },
        body: JSON.stringify({ params: { type: "onlinestream-provider", language: "typescript", code, function: method, inputs } }),
        signal: AbortSignal.timeout(120000),
    })
    const result = await response.json()
    assert.ok(response.ok, JSON.stringify(result))
    assert.equal(typeof result.data?.value, "string", JSON.stringify(result))
    assert.ok(!result.data.value.startsWith("ERROR:"), result.data.value)
    return JSON.parse(result.data.value)
}

// Walks master -> media playlist -> segment the way Seanime's proxy does:
// playlists are decoded with the key from X-Seanime-Playlist-Xor-Key, which is
// never sent upstream.
const probeCode = source + `
const resolveVideo = Provider.prototype.findEpisodeServer;
Provider.prototype.findEpisodeServer = async function(episode, server) {
    try {
        const result = await resolveVideo.call(this, episode, server);
        const video = result.videoSources[0];
        if (!video) throw new Error("No video");
        const keyB64 = result.headers["${"X-Seanime-Playlist-Xor-Key"}"];
        const upstreamHeaders = { Referer: result.headers.Referer, Origin: result.headers.Origin };
        const key = keyB64 ? this._base64ToBytes(keyB64) : null;
        const load = async url => {
            const res = await fetch(url, { headers: upstreamHeaders });
            const body = await res.text();
            if (!res.ok) throw new Error("Playlist HTTP " + res.status + " for " + url);
            if (this._isPlainPlaylist(body)) return { text: body, obfuscated: false };
            const text = key ? this._decodeObfuscatedPlaylist(body, key) : null;
            if (!text) throw new Error("Playlist could not be decoded: " + url);
            return { text, obfuscated: true };
        };
        const first = text => text.split(/\\r?\\n/).find(l => l.trim() && !l.startsWith("#")).trim();
        // Goja's URL drops a path segment when resolving "../", so resolve by hand.
        const resolve = (ref, base) => {
            if (/^https?:/.test(ref)) return ref;
            const origin = base.match(/^https?:\\/\\/[^/]+/)[0];
            if (ref.startsWith("/")) return origin + ref;
            const parts = base.substring(origin.length).split("?")[0].split("/").slice(0, -1);
            for (const part of ref.split("/")) {
                if (part === "..") parts.pop();
                else if (part !== ".") parts.push(part);
            }
            return origin + parts.join("/");
        };
        const master = await load(video.url);
        const variantUrl = resolve(first(master.text), video.url);
        const variant = await load(variantUrl);
        const segment = await fetch(resolve(first(variant.text), variantUrl), { headers: { ...upstreamHeaders, Range: "bytes=0-187" } });
        if (!segment.ok) throw new Error("Segment HTTP " + segment.status);
        result.server += " (master" + (master.obfuscated ? " decoded" : "") + ", variant" + (variant.obfuscated ? " decoded" : "") + ", segment verified)";
        return result;
    } catch (error) { throw String(error); }
};`

async function main() {
    const match = await run("search", { mediaId: GRAND_BLUE_DREAMING, dub: false })
    assert.match(match.id, /^grand-blue-dreaming-/)
    console.log("PASS automatic search:", match.id)

    const episodes = await run("findEpisodes", { mediaId: GRAND_BLUE_DREAMING, id: match.id })
    assert.equal(episodes.length, 12)
    console.log("PASS episode list:", episodes.length, "episodes")

    const result = await run("findEpisodeServer", { mediaId: GRAND_BLUE_DREAMING, episode: JSON.stringify(episodes[0]), server: "default" }, probeCode)
    assert.match(result.server, /segment verified/)
    assert.equal(result.videoSources[0].type, "m3u8")
    console.log("PASS stream:", result.server)
}

main().catch(error => { console.error(error); process.exitCode = 1 })
