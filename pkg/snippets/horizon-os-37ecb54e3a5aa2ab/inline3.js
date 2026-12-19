
export function horizon_fetch_sync(url) {
    // A page opened from disk can't XHR a held: URL ("only supported for
    // protocol schemes: … data, http, https"): the store answers those.
    const held = globalThis.horizonHeldFile?.(url);
    if (held) return held;
    try {
        const xhr = new XMLHttpRequest();
        xhr.open("GET", url, false);
        // A worker may ask for an ArrayBuffer directly; the page's thread may
        // not (the browser refuses ArrayBuffer there), so it reads a binary
        // string and copies it a character at a time.
        if (typeof WorkerGlobalScope !== "undefined" && self instanceof WorkerGlobalScope) {
            xhr.responseType = "arraybuffer";
            xhr.send();
            if (xhr.status !== 200 && xhr.status !== 0) return undefined;
            if (!xhr.response) return undefined;
            return new Uint8Array(xhr.response);
        }
        xhr.overrideMimeType("text/plain; charset=x-user-defined");
        xhr.send();
        if (xhr.status !== 200 && xhr.status !== 0) return undefined;
        const text = xhr.responseText;
        const bytes = new Uint8Array(text.length);
        for (let i = 0; i < text.length; i++) bytes[i] = text.charCodeAt(i) & 0xff;
        return bytes;
    } catch (e) {
        // A missing cache is normal: the game rebuilds it.
        return undefined;
    }
}
