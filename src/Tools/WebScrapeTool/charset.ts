/**
 * Character encodings for WebScrapeTool: turning the bytes of a page into text.
 */

/** Browsers look for a <meta> charset in this many bytes */
const META_SCAN_BYTES = 1024;

const META_CHARSET = /<meta[^>]*?charset\s*=\s*["']?\s*([^\s"'/>;]+)/i;
const HEADER_CHARSET = /charset\s*=\s*["']?\s*([^\s"';]+)/i;

/** Bun's own types only accept the names of encodings, the DOM's any string */
type Charset = ConstructorParameters<typeof TextDecoder>[0];

/** Encoding given away by the byte order mark at the start of a page */
function markedCharset([first, second]: Uint8Array): string | undefined {
    if (first === 0xff && second === 0xfe) return 'utf-16le';
    if (first === 0xfe && second === 0xff) return 'utf-16be';
    if (first === 0xef && second === 0xbb) return 'utf-8';
    return undefined;
}

function metaCharset(bytes: Uint8Array): string | undefined {
    const start = new TextDecoder('latin1').decode(
        bytes.subarray(0, META_SCAN_BYTES),
    );
    const charset = start.match(META_CHARSET)?.[1];
    // The tag could not have been read like this if that were true
    return charset?.toLowerCase().startsWith('utf-16') ? 'utf-8' : charset;
}

/**
 * Decode a page the way browsers do: by its byte order mark, then the
 * Content-Type header, then its <meta> tag. Names that are missing or unknown
 * are skipped, ending with UTF-8.
 */
export function decodePage(
    bytes: Uint8Array,
    contentType: string | null,
): string {
    const charsets = [
        markedCharset(bytes),
        contentType?.match(HEADER_CHARSET)?.[1],
        metaCharset(bytes),
    ];
    for (const charset of charsets) {
        if (!charset) continue;
        try {
            return new TextDecoder(charset as Charset).decode(bytes);
        } catch {
            // Not an encoding this runtime knows
        }
    }
    return new TextDecoder().decode(bytes);
}
