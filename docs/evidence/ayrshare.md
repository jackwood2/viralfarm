# Ayrshare — posting API

Captured 2026-12-03, WebFetch of Ayrshare's own docs/pricing pages.

| Claim | Source | Note |
|---|---|---|
| End users connect their TikTok account via OAuth through Ayrshare's platform; TikTok must be reauthorized yearly | [Ayrshare TikTok API docs](https://www.ayrshare.com/docs/apis/post/social-networks/tiktok) | Ayrshare holds the platform-level TikTok app approval — we do **not** need our own TikTok developer app review to post on a connected user's behalf |
| TikTok rate limit: 6 videos/minute, 15 videos/day per account | [Ayrshare TikTok API docs](https://www.ayrshare.com/docs/apis/post/social-networks/tiktok) | Fine for Day-1 scope (one demo post, one autopilot "run now" post) |
| Plans: Premium $149/mo, Launch $299/mo, Business $599/mo, Enterprise custom; Launch has a 28-day free trial | [Ayrshare pricing](https://www.ayrshare.com/pricing/) | No plan confirmed as permanently free. Trial terms (card required?) not stated on the page fetched — **confirm by actually signing up before relying on this for the demo** |
| TikTok posting is included from the Premium tier up (not an extra add-on) | [Ayrshare pricing](https://www.ayrshare.com/pricing/) | Resolves prior open question about whether TikTok needs a higher tier |

## Open risk

No confirmed way to post live to TikTok without either (a) an Ayrshare trial/paid account signed
up in advance, or (b) a different provider. **Must sign up for the Ayrshare trial before the
hackathon starts**, not during — if sign-up requires a card or has friction, decide on a fallback
(e.g. YouTube Shorts API directly, which doesn't need a third-party posting broker) before
committing `REQ-TECH` rows to Ayrshare specifically.
