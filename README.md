# Letterboxd Watchlist Matcher

A static, single-page web app that finds the films sitting on **two Letterboxd watchlists** and rolls the dice to pick what to watch tonight. Hosts cleanly on GitHub Pages — no build step, no server.

## How it works

Letterboxd has no public API and the data export endpoint only returns the *logged-in user's* watchlist (so you can't get someone else's that way). What we *can* do is scrape the public watchlist pages — every Letterboxd profile exposes their watchlist at:

```
https://letterboxd.com/<username>/watchlist/
```

This app:

1. Takes two usernames.
2. Scrapes each user's paginated public watchlist HTML through a CORS proxy.
3. Pulls film slugs (`/film/the-matrix/`, `/film/parasite-2019/`, …) and matches them — the slug is a perfect global identifier, no fuzzy matching needed.
4. Lazy-loads poster images from each film's Letterboxd page (`og:image`) and caches them in `localStorage`.
5. Shows the overlap as a poster grid plus a **Roll the dice** button to pick a random match.

It only works for **public** watchlists. If a watchlist is set to private, this app can't see it — there's no workaround short of having that user log in.

### Caching

Once a watchlist has been scraped, the films are stored in `localStorage` for 24 hours. The next match against the same person is instant. Each user card shows a small **refresh** icon when a cached entry exists — click it to force a fresh scrape (e.g. if they just added films). The cache holds up to 30 users with LRU eviction so it can't blow past the browser's storage quota.

## Files

- `index.html` — markup
- `styles.css` — dark theme inspired by the Letterboxd green/blue/orange dot palette
- `app.js` — scraping, parsing, matching, picker, poster loader

## Why is it slow?

A scrape of 600 films pages out at ~1.5–3s per page through the proxy, so a heavy account (~22 pages) takes around 60–90 seconds. Two users in parallel = the slower of the two.

The bottleneck is the public CORS proxy (`api.allorigins.win`). It's a free service, so it sometimes drops the CORS header on individual responses, and the app has to retry. Sequential fetching reuses a single warm HTTP/2 connection, which is much more reliable than trying to hit the proxy with parallel requests.

If the proxy is down or hammered, you'll see "Could not load all of @user's watchlist pages" — wait a minute and try again.

## Local development

It's plain static HTML/CSS/JS. Open `index.html` directly, or:

```bash
python3 -m http.server 8000
# then visit http://localhost:8000
```

## Deploy to GitHub Pages

1. Push to a GitHub repository.
2. **Settings → Pages → Build and deployment → Source: Deploy from a branch** → pick `main` and root.
3. Done — no build step.

## Privacy

Everything runs in your browser. The only outbound calls are to `api.allorigins.win`, which forwards GET requests to Letterboxd. No data is stored anywhere except the in-browser `localStorage` poster cache.
