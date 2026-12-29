// SPDX-License-Identifier: GPL-2.0-or-later
// SPDX-FileCopyrightText: 2026 Greg Caton

// Unsplash random-photo provider. Requires a developer Access Key (free,
// 50 req/hr in dev; production tier is 5000/hr). Per Unsplash API guidelines
// our attribution link must be UTM-tagged and point to the photo page on
// unsplash.com, not to the photographer's portfolio directly.

import Soup from 'gi://Soup';

import {fetchJson, makeEntry, sessionGet} from './common.js';

const UNSPLASH_API = 'https://api.unsplash.com';
const UTM = 'utm_source=daily-canvas&utm_medium=referral';

export const id = 'unsplash';
export const name = 'Unsplash';
export const requiresApiKey = true;
export const attributionRequired = true;
export const archiveSupported = false;        // random endpoint — no calendar

export async function fetchAvailable({apiKey, resolution, count, session, signal}) {
    if (!apiKey)
        throw new Error('Unsplash requires an Access Key (set in preferences)');
    // Unsplash caps `count` at 30 per request.
    const n = Math.max(1, Math.min(30, count | 0 || 1));
    const url = `${UNSPLASH_API}/photos/random?orientation=landscape&count=${n}`;
    const items = await fetchJson(session, url, signal, {
        'Authorization': `Client-ID ${apiKey}`,
        'Accept-Version': 'v1',
    });
    const list = Array.isArray(items) ? items : [items];

    return list
        .filter(it => it && it.urls?.full && it.width && it.height)
        .map(it => {
            const photographer = it.user?.name || 'Unknown';
            const portfolioUtm = it.user?.links?.html
                ? `${it.user.links.html}?${UTM}`
                : `https://unsplash.com/?${UTM}`;
            const photoUtm = it.links?.html
                ? `${it.links.html}?${UTM}`
                : portfolioUtm;
            return makeEntry({
                source: id,
                sourceId: it.id,
                title: it.description || it.alt_description || photographer,
                attribution: `Photo by ${photographer} on Unsplash`,
                attributionLink: photoUtm,
                licenseLabel: '',
                url: it.urls.full,
                thumbUrl: it.urls.small || it.urls.thumb || it.urls.regular,
                width: it.width,
                height: it.height,
                downloadLocation: it.links?.download_location,
            });
        });
}

// Unsplash requires a request to the photo's download_location, query string
// included, whenever the photo is used, e.g. set as wallpaper.
export async function reportUse({entry, apiKey, session, signal}) {
    // The prefix check keeps the API key from going to any other host.
    if (!apiKey || !entry.downloadLocation?.startsWith(`${UNSPLASH_API}/`))
        return;
    const message = Soup.Message.new('GET', entry.downloadLocation);
    message.get_request_headers().append('Authorization', `Client-ID ${apiKey}`);
    await sessionGet(session, message, signal);
}
