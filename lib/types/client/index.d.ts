/**
 * Client-half type surface for dsh-wave-cheaper (web platform).
 *
 * The runtime bundle is `lib/client.js` (hand-authored module-loader
 * format); this file only mirrors its exports for TypeScript consumers.
 */
/** Services this client plugin waits for before activating. */
export declare const inject: string[];
/** Mount the composer status pill. */
export declare function apply(ctx: unknown): void;
