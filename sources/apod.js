// SPDX-License-Identifier: GPL-2.0-or-later
// SPDX-FileCopyrightText: 2026 Greg Caton

// NASA Astronomy Picture of the Day provider. Uses api.nasa.gov; falls back
// to DEMO_KEY (heavily rate-limited, ~30 req/IP/hour) if the user hasn't
// supplied a personal key.
//
// APOD entries are not always images — `media_type === 'video'` is common
// (YouTube/Vimeo embeds) and gets filtered. The API does not expose intrinsic
// dimensions; the orchestrator MUST verify dims via probeJpegDimensions on
// download before applying the image.

import {fetchJson, makeEntry} from './common.js';

const APOD_API = 'https://api.nasa.gov/planetary/apod';

export const id = 'apod';
export const name = 'NASA APOD';
export const requiresApiKey = false;          // optional — DEMO_KEY fallback
export const attributionRequired = true;
export const archiveSupported = true;

export async function fetchAvailable({apiKey, count, session, signal}) {
    const key = apiKey || 'DEMO_KEY';
    // `count=N` returns N random recent images. `thumbs=true` makes APOD
    // return a thumbnail URL even for video entries (we still skip them).
    const n = Math.max(1, count | 0 || 1);
    const url = `${APOD_API}?count=${n}&thumbs=true&api_key=${encodeURIComponent(key)}`;
    const items = await fetchJson(session, url, signal);
    const list = Array.isArray(items) ? items : [items];

    return list
        .filter(it => it && it.media_type === 'image' && it.hdurl)
        .map(it => {
            const startdate = (it.date || '').replaceAll('-', '');
            return makeEntry({
                source: id,
                sourceId: it.date || it.title,
                startdate,
                title: it.title || '',
                attribution: it.copyright ? `© ${it.copyright.trim()}` : 'NASA / APOD',
                attributionLink: `https://apod.nasa.gov/apod/ap${startdate.slice(2)}.html`,
                licenseLabel: it.copyright ? '' : 'Public Domain',
                url: it.hdurl,
                thumbUrl: it.url || it.hdurl,
                // Unknown — orchestrator probes JPEG header on download.
                width: 0,
                height: 0,
            });
        });
}
