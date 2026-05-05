// SPDX-License-Identifier: GPL-2.0-or-later
// SPDX-FileCopyrightText: 2026 Greg Caton

// Pexels curated-photos provider. Requires an API key (free, 200 req/hr).
// Pexels' attribution requirements: visible photographer credit + a link
// back to pexels.com (any pexels link works; we use the photo's `url`).

import {fetchJson, makeEntry} from './common.js';

const PEXELS_API = 'https://api.pexels.com/v1';

export const id = 'pexels';
export const name = 'Pexels';
export const requiresApiKey = true;
export const attributionRequired = true;
export const archiveSupported = false;        // curated endpoint — no calendar

export async function fetchAvailable({apiKey, count, session, signal}) {
    if (!apiKey)
        throw new Error('Pexels requires an API key (set in preferences)');
    // Pexels caps `per_page` at 80.
    const n = Math.max(1, Math.min(80, count | 0 || 1));
    const url = `${PEXELS_API}/curated?per_page=${n}`;
    const payload = await fetchJson(session, url, signal, {
        'Authorization': apiKey,
    });
    const photos = Array.isArray(payload?.photos) ? payload.photos : [];

    return photos
        // Filter out anything Pexels has marked as not-photo or with bad dims.
        .filter(p => p && p.src?.original && p.width && p.height && p.width >= p.height)
        .map(p => makeEntry({
            source: id,
            sourceId: String(p.id),
            title: p.alt || `Photo ${p.id}`,
            attribution: `Photo by ${p.photographer || 'Unknown'} on Pexels`,
            attributionLink: p.url || 'https://www.pexels.com',
            licenseLabel: '',
            url: p.src.original,
            thumbUrl: p.src.medium || p.src.small || p.src.original,
            width: p.width,
            height: p.height,
        }));
}
