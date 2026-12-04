# Platform upload limits (TikTok, YouTube Shorts, Instagram Reels, Ayrshare)

Retrieved 2026-12-04 by the Source curator with WebFetch and WebSearch against each platform's own pages.

**How to read the quotes.** WebFetch passes each page through a small model, which returns short extracts. The text in quotation marks is what that tool returned as the page's words. It was not checked against the raw HTML. Where the tool paraphrased instead of quoting, the cell says "(paraphrase)". Before a number is hard-coded, open the URL and read the line.

**Pages that could not be read.** TikTok's help pages (`support.tiktok.com`, redirected to `tiktok.com/support/faq_detail`), Instagram's help pages (`help.instagram.com`) and TikTok Creator Academy returned only a page title. Their contents are NOT evidence here. Where a search snippet is the only source, it is marked "search snippet only".

## 1. TikTok

### 1.1 Content Posting API (developer docs)

| # | Fact | Quoted words | Source URL |
|---|---|---|---|
| 1 | Containers | "MP4 (recommended)", "WebM", "MOV" | https://developers.tiktok.com/doc/content-posting-api-media-transfer-guide |
| 1 | Video codecs | "H.264 (recommended)", "H.265", "VP8", "VP9" | same |
| 1 | Audio codec, profile, pixel format, scan | Not found on the pages read ("The page does not mention bitrate or audio requirements") | same |
| 2 | Resolution | "Minimum of 360 pixels for both height and width"; "Maximum of 4096 pixels for both height and width" | same |
| 2 | Aspect ratio / what counts as vertical | Not found on the TikTok developer pages read. (Ayrshare states "9:16 or 16:9", see section 4.) | same |
| 3 | Frame rate | "Minimum of 23 FPS"; "Maximum of 60 FPS" | same |
| 4 | Duration, API | "The longest video a developer can send via the initialize Upload Video endpoint is 10 minutes." The per-account maximum is returned at run time: `max_video_post_duration_sec` is "The longest video duration in seconds that the TikTok creator can post." Apps should use it to block videos that are too long. No minimum duration found. | media transfer guide; https://developers.tiktok.com/doc/content-posting-api-reference-query-creator-info |
| 5 | File size | "Maximum of 4GB" | media transfer guide |
| 5 | Chunks | "Each chunk must be at least 5 MB but no greater than 64 MB, except for the final chunk"; "Videos with a total size less than 5 MB must be uploaded as a whole"; "Videos with a total size greater than 64 MB must be uploaded in multiple chunks."; "There must be a minimum of 1 chunk and a maximum of 1000 chunks."; "File chunks must be uploaded sequentially." | same |
| 6 | Bitrate | Not found on the pages read | same |
| 7 | Delivery, direct | Initialise with source `FILE_UPLOAD`, receive an upload URL. "You must send the media binary to this URL." | same |
| 7 | Delivery, pull | Source `PULL_FROM_URL`. "Ensure that the media URL you provided belongs to a path that you own."; "The media URL must use "https" and should not redirect to another URL."; "The URL must remain accessible for the entire duration of the download process"; the download "times out one hour after the download task is initiated."; "Redirections are not followed. URLs that return HTTP 3xx are considered invalid."; "To verify domain ownership, it is recommended that you add a signature string to the domain's DNS records." | same |
| 8 | Unaudited client | "All content posted by unaudited clients will be restricted to private viewing mode." | https://developers.tiktok.com/doc/content-posting-api-reference-direct-post |
| 8 | Unaudited client | "If your API client has not been audited, the following restrictions will apply:"; "Unaudited API Clients can only post contents in `SELF_ONLY` viewership."; "Unaudited API Clients can allow up to 5 users to post in a 24 hour window." | https://developers.tiktok.com/doc/content-sharing-guidelines |
| 8 | Rate limits | "Each user access_token is limited to 6 requests per minute." Daily cap: "The daily post cap from the API is reached for the current user" (error `spam_risk_too_many_posts`). **The number of posts per day is not given on the pages read.** Also `reached_active_user_cap`: "The daily quota for active publishing users from your client is reached." | direct-post reference; query-creator-info reference |
| 8 | Privacy options | `privacy_level` "must match one of the privacy_level_options returned in the /creator_info/query/ API." Public account options: `PUBLIC_TO_EVERYONE`, `MUTUAL_FOLLOW_FRIENDS`, `SELF_ONLY`. | direct-post reference; query-creator-info reference |
| 9 | AI label | `is_aigc`: "Set to true if the video is AI generated content." | direct-post reference |
| 9 | AI label, rule | "we require creators to label AI-generated or significantly edited content that shows realistic-looking scenes or people" | https://www.tiktok.com/community-guidelines/en/integrity-authenticity |

### 1.2 In-app and web upload (TikTok help)

TikTok's own help pages could not be read (see top). One search snippet, **search snippet only, not verified**: web upload (TikTok Studio) "MP4 or WebM file format, 720x1280 resolution or higher, up to 30 minutes in length, less than 10 GB", and a camera-tools page saying uploads can be up to 60 minutes. These two snippets disagree on length and cannot be relied on.

## 2. YouTube (Data API and Shorts)

| # | Fact | Quoted words | Source URL |
|---|---|---|---|
| 1 | Recommended container | "Container: MP4" | https://support.google.com/youtube/answer/1722171 |
| 1 | Edit lists | "No Edit Lists (or the video might not get processed correctly)" | same |
| 1 | moov atom | Place at the start of the file ("Fast Start"). (paraphrase) | same |
| 1 | Video codec | "Video codec: H.264" | same |
| 1 | Scan | "Progressive scan (no interlacing)" | same |
| 1 | Profile, CABAC | "High Profile", CABAC. (paraphrase) | same |
| 1 | Chroma | "Chroma subsampling: 4:2:0" | same |
| 6 | B-frames | "2 consecutive B-frames". (paraphrase) | same |
| 6 | GOP | "Closed GOP. GOP of half the frame rate." | same |
| 6 | Bitrate mode | Variable bitrate, "No bitrate limit is required". (paraphrase) | same |
| 1 | Audio codec | "Audio codec: AAC-LC or Opus or Eclipsa Audio" | same |
| 1 | Audio rate and channels | "Sample rate: 48kHz"; stereo. Audio bitrates: mono 128 kbps, stereo 384 kbps, 5.1 512 kbps. (paraphrase of the bitrates) | same |
| 6 | Video bitrate, SDR 1080p | Standard frame rate (24, 25, 30): 8 Mbps. High frame rate (48, 50, 60): 12 Mbps. (paraphrase of the table) | same |
| 3 | Frame rate | "Content should be encoded and uploaded in the same frame rate it was recorded."; common rates 24, 25, 30, 48, 50, 60, "other rates are also accepted". (paraphrase for the list) | same |
| 2 | Aspect ratio | "The standard aspect ratio for YouTube on a computer is 16:9." Vertical and square videos are also accepted. (paraphrase) | same |
| 4 | Shorts maximum | "You can now create YouTube Shorts up to three minutes in length." | https://support.google.com/youtube/answer/15424877 |
| 4 | Since when | For standard channels, "Videos uploaded after October 15, 2024." (Official Artist Channels: "uploaded after December 8, 2025".) Search results from YouTube's blog agree on 15 October 2024; earlier limit was 60 seconds (search snippet only). | same |
| 2 | What counts as a Short | Videos need a "square or vertical aspect ratio up to three minutes in length". | same |
| 2 | Shorts help page | "upload vertical videos"; "maximum resolution of 1080p". No aspect ratio number given. Minimum Short length: not found. | https://support.google.com/youtube/answer/10059070 |
| 5 | File size, API | "`256 GiB` (about 275 GB)" | https://developers.google.com/youtube/v3/docs/videos/insert |
| 1 | MIME types, API | "`video/*`, `application/octet-stream`" | same |
| 7 | Delivery | Direct upload only; the API has no pull-from-URL. The guide describes resumable upload: "The Resumable Uploads guide details the underlying HTTP resumable upload protocol." A URL source is not mentioned anywhere on the pages read. | https://developers.google.com/youtube/v3/guides/uploading_a_video |
| 8 | Quota | videos.insert "uses the dedicated Video Uploads quota bucket" and "`1` unit per call, with default limits of `100` uploads per day and `100` per minute per project". | insert reference |
| 8 | Quota, other page | "a default quota allocation of 100 `search.list` calls, 100 `videos.insert` calls, and 10,000 units per day" | https://developers.google.com/youtube/v3/determine_quota_cost |
| 8 | Unverified projects | "Videos uploaded from unverified API projects aren't restricted to private viewing mode." and "You don't need an API Compliance Audit to upload `public` or `unlisted` videos." | uploading_a_video guide |
| 9 | AI label | "We require creators to disclose AI-generated or altered content that seems realistic." Set in Studio under "Attributes", "AI use". If Yes, "we'll add a label to their video." | https://support.google.com/youtube/answer/14328491 |

## 3. Instagram Reels (Graph API)

| # | Fact | Quoted words | Source URL |
|---|---|---|---|
| 1 | Container | "MOV or MP4 (MPEG-4 Part 14), no edit lists, moov atom at the front of the file." | https://developers.facebook.com/docs/instagram-platform/instagram-graph-api/reference/ig-user/media |
| 1 | Video codec | "HEVC or H264, progressive scan, closed GOP, 4:2:0 chroma subsampling." | same |
| 1 | Audio | "AAC, 48khz sample rate maximum, 1 or 2 channels (mono or stereo)." | same |
| 2 | Resolution | "Maximum columns (horizontal pixels): 1920" | same |
| 2 | Aspect ratio | "Required aspect ratio is between 0.01:1 and 10:1 but we recommend 9:16 to avoid cropping or blank space." | same |
| 3 | Frame rate | "23-60 FPS." | same |
| 4 | Duration | "15 mins maximum, 3 seconds minimum" | same |
| 5 | File size | "300MB maximum" | same |
| 6 | Bitrate | "VBR, 25Mbps maximum"; audio "128kbps" | same |
| 7 | Delivery, pull | `video_url`: "Path to the video. We cURL the video using the passed-in URL, so it must be on a public server." Also: "the media must be hosted on a publicly accessible server at the time of the attempt." | media reference; https://developers.facebook.com/docs/instagram-platform/content-publishing |
| 7 | Delivery, upload | Resumable: `upload_type=resumable`, upload to `rupload.facebook.com`. "Only for apps that have implemented Facebook Login for Business." | content-publishing page |
| 8 | Rate limit | "Instagram accounts are limited to 100 API-published posts within a 24-hour moving period." (The same page's carousel section says "50 published posts within a 24-hour period" and does not reconcile them.) | content-publishing page |
| 8 | Access | Needs an "Instagram professional account". Permissions: `instagram_business_basic` and `instagram_business_content_publish` (Instagram Login), or `instagram_basic` and `instagram_content_publish` (Facebook Login); "Advanced Access" or "Standard Access". App Review is not described on the page read. | content-publishing page |
| 9 | AI label | `is_ai_generated`: "An optional parameter to provide a self-disclosure of AI usage in the post." | media reference |

Instagram help-centre length figures (20 minutes recorded, "over 3 minutes won't be recommended") are search snippets only and are not verified.

## 4. Ayrshare (provider in A2)

| Fact | Quoted words | Source URL |
|---|---|---|
| Social-video standard | "1080 x 1920 px" portrait, "60 seconds", "50 MB", "MP4". "For files over 50 MB, the page recommends scheduling the post with `scheduleDate`." (paraphrase) "approximately 5 minutes" is the download timeout. | https://www.ayrshare.com/docs/media-guidelines/overview |
| URL rule | "The video URL path must end in an accepted extension such as .mp4 or .mov". Post API: "URLs must be secure and begin with `https://`." Videos require a paid plan. | overview; https://www.ayrshare.com/docs/apis/post/post |
| How a video is taken | `mediaUrls` on `/post` (a URL Ayrshare fetches). Two ways to get a URL: (a) `POST /api/media/upload`, "Maximum file size: 30 MB."; (b) `GET /api/media/uploadUrl`, PUT the file, then use the `accessUrl`. "Maximum file upload size 5 GB."; "Upload presigned URL valid for 1 hour after being generated."; "Access URL available for 30 days after uploaded." | https://www.ayrshare.com/docs/apis/media/upload-media ; https://www.ayrshare.com/docs/apis/media/upload-large-media |
| TikTok | "Max video size: 10 GB."; "Supported formats: MP4, MOV, and WebM."; "Duration Max: 600 seconds." "Duration Min: 3 seconds."; width and height "360 px - 4096 px."; "Video aspect ratio: 9:16 or 16:9."; "minimum frame rate ... 23 FPS, and maximum frame rate is 60 FPS." Codecs and bitrate: not stated. | https://www.ayrshare.com/docs/media-guidelines/tiktok.md |
| TikTok, other | "TikTok limits the API video publishing to 6 videos per minute with an upper limit of 15 videos per day." `isAIGenerated`: video "will be labeled as "Creator labeled as AI-generated" once posted and can't be changed." "Private posts will remain in a status `pending` and no TikTok webhook will be sent until the post is made public." The page does not mention unaudited status. | https://www.ayrshare.com/docs/apis/post/social-networks/tiktok |
| Instagram Reels | "Max video size: 1 GB."; "Container: MOV or MP4 (MPEG-4 Part 14), no edit lists, moov atom at the front of the file."; "Video codec: HEVC or H264, progressive scan, closed GOP, 4:2:0 chroma subsampling."; "Audio codec: AAC, 48khz sample rate maximum, 1 or 2 channels (mono or stereo)."; "Frame rate: 23-60 FPS."; "Duration max: 15 minutes." "Duration min: 3 seconds."; "Recommended Resolution: 1080 x 1920 px. Minimum is 540 x 960 px."; "Video bitrate: VBR, 25Mbps maximum."; "Audio bitrate: 128kbps."; "Meta's crawler must be allowed to fetch your URLs". | https://www.ayrshare.com/docs/media-guidelines/instagram.md |
| Instagram, other | "Only 50 Instagram posts are allowed over a 24 hour period."; `isAIGenerated`: "Boolean set to `true` to add Instagram's AI info label to the post." ... "a self-disclosure only." | https://www.ayrshare.com/docs/apis/post/social-networks/instagram |
| YouTube | "Supported formats: MP4 and MOV."; "Recommended format MP4 with H.264 video codec and AAC audio codec."; "Max video size: 4 GB."; frame rates "24, 25, 30, 48, 50, 60"; Shorts: "should have a 9:16 aspect ratio." "Dimensions: 1080x1920 px." "Duration: 3 minutes or less."; "YouTube will not show the video as a Short if the aspect ratio is not 9:16, if it's a portrait video, and if the video is over 3 minutes in length." | https://www.ayrshare.com/docs/media-guidelines/youtube.md |
| YouTube, other | "YouTube videos are `private` by default". `containsSyntheticMedia` boolean "to disclose realistic Altered or Synthetic content". "YouTube limits how many videos a channel can upload in a 24-hour period via the YouTube API." (no number). | https://www.ayrshare.com/docs/apis/post/social-networks/youtube |

Ayrshare's TikTok-app approval claim is already in `docs/evidence/ayrshare.md`. This page read nothing from Ayrshare that says whether posts through it are public on TikTok. That is not found on the pages read.

## 5. Conflicts between sources

| Item | Source A | Source B | Note |
|---|---|---|---|
| Instagram Reels file size | Meta: "300MB maximum" | Ayrshare: "Max video size: 1 GB." | Meta is the platform. Use 300 MB. |
| Instagram posts per day | Meta: 100 in 24 h (carousel line: 50) | Ayrshare: 50 | Meta's own page disagrees with itself. |
| Instagram max width | Meta: 1920 | Ayrshare: 1920 wide, 3600 high; Meta text read gave only the width | Not a conflict for 1080 x 1920. |
| TikTok app length | Search snippet: 30 min (web) | Search snippet: 60 min (app) | Both unverified. |
| YouTube unverified API projects | Docs read: "aren't restricted to private viewing mode." | Ayrshare: videos "private by default" | Different things (our own app against Ayrshare's default). Test with the real channel. |
| YouTube upload quota | One page: "1 unit per call, ... 100 uploads per day" | Other page: "100 quota per day. Each call costs 1 quota." | The extracts look garbled. Read the pages before relying on the quota. |
| TikTok API "upload" vs "post" | Creator-info duration per account | 10 minutes in transfer guide | Use the per-account value at run time. |

## 6. Would our file be accepted?

Our file: H.264 High, 1080 x 1920, 30 fps, yuv420p, AAC 48 kHz stereo, MP4 with the index at the front, about 17.8 Mbps video, 15 to 90 seconds.

| Platform | Accepted? | Reasons, from the quoted facts |
|---|---|---|
| TikTok (API) | **Yes** for container, codec, resolution, frame rate, size and length. **Not stated:** audio codec, profile, pixel format, bitrate, aspect ratio. The per-account maximum duration is only known at run time. | MP4, H.264, 360 to 4096, 23 to 60 fps, 4 GB, 10 min. Ayrshare adds 3 s minimum and 9:16. A real post will be private (`SELF_ONLY`) unless our client is audited. |
| YouTube Shorts | **Yes.** Matches the recommended settings on container, codec, profile, 4:2:0, progressive, audio and fast start. **Not stated by us:** B-frames, closed GOP, no edit lists (encoder settings to check). | Vertical, 90 s is under 3 min, 256 GiB limit. 17.8 Mbps is above the 8 Mbps suggestion but the page says "No bitrate limit is required". Shorts minimum length not found. |
| Instagram Reels | **Yes** if the encode is progressive, closed GOP and has no edit lists (the file's GOP and edit lists are not stated by us). | 9:16 recommended, 1080 width is under 1920, 30 fps in 23 to 60, 17.8 Mbps under 25 Mbps VBR maximum, 90 s inside 3 s to 15 min, size under 300 MB (below). Audio bitrate "128kbps" is a Meta figure; ours is not stated. |
| Ayrshare, per network | **Yes** on all three, but upload route matters (below). | Ayrshare's own numbers: TikTok 10 GB, Instagram 1 GB, YouTube 4 GB. |

### Largest file (our arithmetic, decimal megabytes, size = Mbps x seconds / 8)

Assumed audio: 0.128 Mbps (our assumption, 128 kbps AAC, matching Meta's audio figure). Container overhead ignored.

| Length | Video (17.8 Mbps) | Audio | Total |
|---|---|---|---|
| 15 s | 17.8 x 15 / 8 = 33.4 MB | 0.24 MB | about 33.6 MB |
| 90 s | 17.8 x 90 / 8 = 200.3 MB | 1.44 MB | about 201.7 MB |

| Limit | Value | 90 s file (201.7 MB) fits? |
|---|---|---|
| TikTok API | 4 GB | Yes |
| YouTube API | 256 GiB | Yes |
| Instagram Reels, Meta | 300 MB | Yes, 98 MB to spare |
| Ayrshare TikTok / YouTube / Instagram | 10 GB / 4 GB / 1 GB | Yes |
| Ayrshare `/media/upload` | 30 MB | **No**, even the 15 s file (33.6 MB) is over |
| Ayrshare `/media/uploadUrl` | 5 GB | Yes |
| Ayrshare "standard" | 50 MB | **No** past about 22 s (50 / 17.93 x 8 = 22.3 s) |
| Ayrshare download timeout | about 5 minutes | 201.7 MB x 8 / 300 s = 5.4 Mbps needed from our storage URL |
| Supabase free plan (`docs/evidence/supabase.md`, 50 MB) | 50 MB | **No** past about 22 s |

A 60 s file is 133.9 MB, so the 133 MB in `DECISIONS-PENDING.md` row 36 matches.

## 7. Facts not found on the pages read

- TikTok: audio codec, bitrate, profile, pixel format, aspect-ratio rule and minimum duration on the developer pages; the posts-per-day number; any figure from TikTok's own help pages for in-app or web upload.
- YouTube: general (non-API) upload file-size and length help page (the page fetched held other content); minimum Short length; whether our own API project needs an audit to post public (pages read say no, but they are not the insert reference note).
- Instagram: any figure from Instagram's own help centre; whether our app needs App Review (no description on the pages read); whether Meta's Reels specs apply to `video_url` in the same way as to resumable uploads.
- Ayrshare: whether a TikTok post made through Ayrshare is public or private; the YouTube per-day upload count; the plan needed for video (stated only as "paid plan").

## 8. Not checked

TikTok Creator Rewards or YouTube Partner thresholds; Facebook Reels; scheduled-post rules; any live API call (no account, no upload was attempted); the HTML of the pages (the extracts came through a summarising tool).
