// legacy/editor/model.js:35-37.

// A catch without logging is fine here: an invalid URL is expected input,
// not an error.
export function coverUrl(value: unknown): string | null {
    try {
        const url = new URL(String(value));
        return url.protocol === 'https:' &&
            url.hostname === 'assets.ppy.sh' &&
            /^\/beatmaps\/\d+\/covers\/[\w@.-]+$/.test(url.pathname)
            ? url.href
            : null;
    } catch {
        return null;
    }
}
