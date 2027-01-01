import Logger from '../../utils/logger';
import type { Tool, ToolContext, ToolSchema } from '../../utils/types';
import { decodePage } from './charset';
import { assertPublicHost, isPrivateAddress } from './network';
import {
    createParser,
    getParserAvailability,
    SCRAPE_TYPES,
    type ScrapeType,
} from './parsers';

const REDIRECT_STATUSES = [301, 302, 303, 307, 308];
const MAX_REDIRECTS = 10;

interface WebScrapeArgs {
    url: string;
    selector: string;
    type: ScrapeType;
    parseDom: boolean;
    timeout: number;
    userAgent: string;
}

const invalidRequest = (url: string, reason?: string) =>
    new Error(
        `Invalid scraping request for URL: ${url}${reason ? ` (${reason})` : ''}`,
    );

/**
 * WebScrapeTool for retrieving content from websites using the native fetch API.
 *
 * Parsing (jsdom / cheerio) lives in ./parsers; this class handles validation,
 * fetching, and dispatch.
 */
export class WebScrapeTool implements Tool {
    public readonly name = 'WebScrape';
    public readonly description: string =
        'Scrape content from websites with various extraction options';
    public readonly parallel = true;
    private readonly logger: Logger;
    private readonly allowedDomains: string[] | null;
    private readonly blockedDomains: string[];
    private readonly allowPrivateNetworks: boolean;
    private readonly maxResponseSize: number;
    private readonly defaultTimeout: number;
    private readonly defaultUserAgent: string;

    constructor(
        options: {
            allowedDomains?: string[];
            blockedDomains?: string[];
            /**
             * Allow addresses on this machine and its private networks.
             * Leave this off for URLs you do not control. Default: false
             */
            allowPrivateNetworks?: boolean;
            maxResponseSize?: number;
            defaultTimeout?: number;
            defaultUserAgent?: string;
            logger?: Logger;
        } = {},
    ) {
        // If allowedDomains is provided, only these domains are allowed
        // If null, all domains are allowed except those in blockedDomains
        this.allowedDomains = options.allowedDomains || null;
        if (this.allowedDomains) {
            this.description += `. ${this.describeAllowedDomains()}`;
            this.schema.description = this.description;
        }
        this.allowPrivateNetworks = options.allowPrivateNetworks ?? false;
        this.blockedDomains =
            options.blockedDomains ??
            (this.allowPrivateNetworks
                ? []
                : ['localhost', 'internal', 'private', 'local']);
        this.maxResponseSize = options.maxResponseSize || 5 * 1024 * 1024; // 5MB default
        this.defaultTimeout = options.defaultTimeout || 10000; // 10 seconds
        this.defaultUserAgent =
            options.defaultUserAgent ||
            'Mozilla/5.0 (compatible; TinyCrewBot/1.0; +https://github.com/skitsanos/tiny-crew)';
        this.logger = options.logger || new Logger('WebScrapeTool');
    }

    public readonly schema: ToolSchema = {
        name: this.name,
        description: this.description,
        parameters: {
            type: 'object',
            properties: {
                url: {
                    type: 'string',
                    description: 'The URL to scrape content from',
                },
                selector: {
                    type: 'string',
                    description:
                        'CSS selector to extract specific elements. Use "body" or "*" for all content if no specific selector needed.',
                    default: 'body',
                },
                type: {
                    type: 'string',
                    enum: [...SCRAPE_TYPES],
                    description: 'Type of content to extract',
                    default: 'text',
                },
                parseDom: {
                    type: 'boolean',
                    description: 'Whether to parse the page using DOM',
                    default: false,
                },
                timeout: {
                    type: 'number',
                    description: 'Request timeout in milliseconds',
                    default: 10000,
                },
                userAgent: {
                    type: 'string',
                    description: 'Custom User-Agent string',
                    default:
                        'Mozilla/5.0 (compatible; TinyCrewBot/1.0; +https://github.com/skitsanos/tiny-crew)',
                },
            },
            required: [
                'url',
                'selector',
                'type',
                'parseDom',
                'timeout',
                'userAgent',
            ],
        },
    };

    private describeAllowedDomains(): string {
        return `Allowed domains, including their subdomains: ${this.allowedDomains?.join(', ') || 'none'}`;
    }

    /** Why a URL may not be scraped, or undefined if it may */
    private explainInvalidUrl(url: string): string | undefined {
        if (!url) return 'The URL is missing';

        const parsedUrl = URL.parse(url);
        if (!parsedUrl) return `Not a valid URL: ${url}`;

        if (!['http:', 'https:'].includes(parsedUrl.protocol)) {
            return 'Only http and https URLs are allowed';
        }

        // The URL parser has lowercased it and normalized IP addresses
        const hostname = parsedUrl.hostname.replace(/\.$/, '');
        const isIn = (domains: string[]) =>
            domains.some(
                (domain) =>
                    hostname === domain || hostname.endsWith(`.${domain}`),
            );

        if (!this.allowPrivateNetworks && isPrivateAddress(hostname)) {
            return `${hostname} is a private network address`;
        }
        if (isIn(this.blockedDomains)) {
            return `${hostname} is a blocked domain`;
        }
        if (this.allowedDomains && !isIn(this.allowedDomains)) {
            return `${hostname} is not an allowed domain. ${this.describeAllowedDomains()}`;
        }
        return undefined;
    }

    /**
     * Says why validateInput() rejects arguments
     */
    public explainInvalidInput({
        url,
        type,
    }: WebScrapeArgs): string | undefined {
        const reason = this.explainInvalidUrl(url);
        if (reason) return reason;

        if (type && !SCRAPE_TYPES.includes(type)) {
            return `Unknown type: ${type}. Use one of: ${SCRAPE_TYPES.join(', ')}`;
        }
        return undefined;
    }

    /**
     * Validates all input arguments
     */
    public validateInput(args: WebScrapeArgs): boolean {
        const reason = this.explainInvalidInput(args);
        if (reason) this.logger.warn(reason);
        return !reason;
    }

    /**
     * Returns the capabilities of this tool
     */
    public getCapabilities(): string[] {
        return ['web_scraping', 'data_extraction', 'content_analysis'];
    }

    /**
     * Check if WebScrapeTool dependencies are available
     */
    public static isAvailable(): { available: boolean; missing: string[] } {
        return getParserAvailability();
    }

    /**
     * Fetch the page HTML, until the signal aborts or it gets too large.
     */
    private async fetchHtml(
        url: string,
        signal: AbortSignal,
        userAgent: string,
    ): Promise<{ html: string; finalUrl: string }> {
        const init: RequestInit = {
            headers: {
                'User-Agent': userAgent || this.defaultUserAgent,
                Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
                'Accept-Language': 'en-US,en;q=0.5',
            },
            // Covers all redirects and reading the body
            signal,
        };

        const { response, finalUrl } = await this.followRedirects(url, init);
        if (!response.ok) {
            throw new Error(
                `HTTP error ${response.status}: ${response.statusText}`,
            );
        }
        return { html: await this.readBody(response), finalUrl };
    }

    /**
     * Fetch a URL, applying the same rules to every redirect target as to the
     * URL itself.
     */
    private async followRedirects(
        startUrl: string,
        init: RequestInit,
    ): Promise<{ response: Response; finalUrl: string }> {
        let url = startUrl;
        for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
            const reason = this.explainInvalidUrl(url);
            if (reason) throw invalidRequest(url, reason);
            if (!this.allowPrivateNetworks) {
                await assertPublicHost(new URL(url).hostname);
            }

            const response = await fetch(url, { ...init, redirect: 'manual' });
            const location = response.headers.get('location');
            if (!REDIRECT_STATUSES.includes(response.status) || !location) {
                return { response, finalUrl: url };
            }

            await response.body?.cancel();
            url = new URL(location, url).href;
        }
        throw new Error(`Too many redirects, starting from ${startUrl}`);
    }

    /** Read a response body, giving up as soon as it exceeds the size limit */
    private async readBody(response: Response): Promise<string> {
        const tooLarge = () =>
            new Error(
                `Response size exceeds maximum allowed size (${this.maxResponseSize} bytes)`,
            );

        const contentLength = Number(response.headers.get('content-length'));
        if (contentLength > this.maxResponseSize) {
            await response.body?.cancel();
            throw tooLarge();
        }

        const chunks: Uint8Array[] = [];
        let size = 0;
        for await (const chunk of response.body ?? []) {
            size += chunk.byteLength;
            if (size > this.maxResponseSize) throw tooLarge();
            chunks.push(chunk);
        }
        return decodePage(
            Buffer.concat(chunks),
            response.headers.get('content-type'),
        );
    }

    /**
     * Extract content from a URL with various options using native fetch.
     */
    public async use(
        {
            url,
            selector = 'body',
            type = 'text',
            parseDom = false,
            timeout,
            userAgent = this.defaultUserAgent,
        }: WebScrapeArgs,
        context?: ToolContext,
    ): Promise<unknown> {
        this.logger.debug(`Scraping URL: ${url}`);
        const timeoutMs = timeout > 0 ? timeout : this.defaultTimeout;

        const args = {
            url,
            selector,
            type,
            parseDom,
            timeout: timeoutMs,
            userAgent,
        };
        if (!this.validateInput(args)) {
            throw invalidRequest(url, this.explainInvalidInput(args));
        }

        const parse = await createParser({
            type,
            selector,
            parseDom,
            logger: this.logger,
        });

        const timeLimit = AbortSignal.timeout(timeoutMs);
        try {
            const { html, finalUrl } = await this.fetchHtml(
                url,
                context
                    ? AbortSignal.any([context.signal, timeLimit])
                    : timeLimit,
                userAgent,
            );
            return parse(html, finalUrl);
        } catch (error: any) {
            context?.signal.throwIfAborted();
            this.logger.error(`Error scraping ${url}: ${error}`);
            throw this.normalizeError(error, url, timeoutMs);
        }
    }

    /** Map low-level fetch/parse failures to clearer error messages */
    private normalizeError(error: any, url: string, timeout: number): Error {
        if (error instanceof TypeError && error.message.includes('fetch')) {
            return new Error(
                `Network error while fetching ${url}: ${error.message}`,
            );
        }
        if (error.name === 'TimeoutError' || error.name === 'AbortError') {
            return new Error(`Request timeout after ${timeout}ms`);
        }
        if (error instanceof DOMException && error.name === 'SyntaxError') {
            return new Error(`Error parsing HTML from ${url}`);
        }
        return error;
    }
}

export default WebScrapeTool;
