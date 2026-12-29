// SPDX-License-Identifier: GPL-2.0-or-later
// SPDX-FileCopyrightText: 2026 Greg Caton

// Bing image-of-the-day provider. Wraps HPImageArchive.aspx — the documented
// `n=` parameter is silently capped at 8 by the API, so any caller asking
// for more gets the most recent 8.

import GLib from 'gi://GLib';

import {fetchJson, makeEntry, resolutionDims} from './common.js';

const BING_HOST = 'https://www.bing.com';
const BING_API = `${BING_HOST}/HPImageArchive.aspx?format=js&idx=0`;

// Bing serves the same urlbase with different size suffixes. The full-image
// suffix mirrors the user's resolution choice; thumbnails are 16:9 at 320x180
// to match the underlying photo aspect (a 4:3 thumbnail of a 16:9 photo is
// center-cropped and looks squashed).
const RESOLUTION_SUFFIXES = {
    'UHD': '_UHD.jpg',
    '1920x1200': '_1920x1200.jpg',
    '1920x1080': '_1920x1080.jpg',
    '1366x768': '_1366x768.jpg',
    '1280x720': '_1280x720.jpg',
    '1024x768': '_1024x768.jpg',
};
const THUMB_SUFFIX = '_320x180.jpg';

// Bing's HPImageArchive returns the literal "Info" for every image's `title`
// field; the real caption sits in `copyright`, followed by an attribution in
// parentheses. Strip the trailing "(© Photographer/Agency)" for the title.
function _displayTitle(rawTitle, copyright) {
    if (rawTitle && rawTitle !== 'Info')
        return rawTitle;
    const stripped = (copyright || '').replace(/\s*\([^()]*©[^()]*\)\s*$/, '').trim();
    return stripped || rawTitle || '';
}

// Pull the "© Photographer/Agency" credit out of the parenthetical at the end
// of `copyright`. Falls back to the full copyright string if no parenthetical
// is present so we always have *some* attribution to show.
function _attributionFrom(copyright) {
    if (!copyright)
        return '';
    const m = copyright.match(/\(([^()]*©[^()]*)\)\s*$/);
    return (m ? m[1] : copyright).trim();
}

// Resolve "auto" market by inspecting the locale. Falls back to en-US so the
// API always gets a valid value — Bing rejects unknown markets with HTTP 200
// and an empty `images` array, which is indistinguishable from a quiet day.
function _resolveMarket(market) {
    if (market && market !== 'auto')
        return market;
    for (const lang of GLib.get_language_names()) {
        if (!lang || lang === 'C' || lang === 'POSIX')
            continue;
        const base = lang.split('.')[0];
        if (base.includes('_')) {
            const [language, region] = base.split('_');
            return `${language}-${region}`;
        }
    }
    return 'en-US';
}

export const id = 'bing';
export const name = 'Bing';
export const requiresApiKey = false;
export const attributionRequired = true;
export const archiveSupported = true;
// Publishes one dated image per day, so a newer one can appear mid-day.
export const dailyFeed = true;

export async function fetchAvailable({resolution, market, count, session, signal}) {
    const n = Math.max(1, Math.min(8, count | 0 || 1));
    const resolvedMarket = _resolveMarket(market);
    const url = `${BING_API}&n=${n}&mkt=${encodeURIComponent(resolvedMarket)}`;
    const payload = await fetchJson(session, url, signal);
    const images = payload?.images ?? [];
    const dims = resolutionDims(resolution);
    const suffix = RESOLUTION_SUFFIXES[resolution] ?? RESOLUTION_SUFFIXES['UHD'];

    return images.map(img => {
        const urlbase = img.urlbase ?? '';
        const fullUrl = urlbase
            ? `${BING_HOST}${urlbase}${suffix}`
            : (img.url?.startsWith('http') ? img.url : `${BING_HOST}${img.url ?? ''}`);
        const thumbUrl = urlbase
            ? `${BING_HOST}${urlbase}${THUMB_SUFFIX}`
            : fullUrl;
        return makeEntry({
            source: id,
            sourceId: urlbase || img.url || img.startdate,
            startdate: img.startdate || '',
            title: _displayTitle(img.title, img.copyright),
            attribution: _attributionFrom(img.copyright),
            attributionLink: img.copyrightlink || '',
            licenseLabel: '',
            url: fullUrl,
            thumbUrl,
            // Bing scales to the requested suffix so we can trust dims.
            width: dims.width,
            height: dims.height,
        });
    });
}
