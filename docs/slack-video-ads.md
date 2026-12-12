# Video ads from Slack (/kado-ad)

Make a Meta video ad from a client's internal Slack channel instead of Ads Manager.

## How to use it

1. In the client's **#gcg-&lt;brand&gt;** channel, type `/kado-ad`, or mention Kado with "new ad" (for example `@Kado new ad`). A mention gets you a button, visible only to you, that opens the form.
2. Fill in the form:
   - **Video:** upload an MP4 or MOV, or paste a link to the video (not both).
   - **Ad name** (suggested), **Primary text**, **Headline**, **Description** (optional), **Button**.
   - **Landing page URL:** filled in with the last landing page Kado used for this client.
   - **URL tags:** Kado's standard tags. Keep them, or Kado can't credit sales to the ad.
   - **Where it goes:**
     - *Add to an existing ad set:* pick the campaign, then the ad set.
     - *New ad set in an existing campaign:* pick the campaign, name the ad set, set the daily budget (hidden when the campaign uses a campaign budget), and tick the audience: Cold (broad), Retargeting (pick the custom audiences), Exclude purchasers (purchaser audiences are picked for you).
   - **Status:** Create paused (the default) or Launch now.
3. Press **Make the ad**. Anything missing or wrong is shown on the field itself.
4. Kado posts "Uploading..." in the channel, uploads the video to Meta, waits for Meta to process it, makes the ad (and the ad set, if you asked for one), then updates that post with the ad name, where it went, budget, status and a link to Ads Manager. If Meta says no, the post shows what Meta said and what to fix.

Rules:

- Only works in a client's internal **#gcg-** channel. It's refused in **#client-** channels and for Slack guests.
- Only people with a Kado login (same email as Slack) and edit access on that client (media buyer, admin or owner).
- Separate from creative testing. Ads only go into Kado's TEST_ campaigns if you pick one.
- New ad sets are set up like Kado's test ad sets: conversions on the client's pixel (purchase, lead or booked call by business type), lowest cost, 7-day click / 1-day view, Advantage+ placements.
- Every launch is saved in the `slack_video_ads` table (migration 087), including what was made in Meta when something fails half way.

## Slack app settings (Kado app, api.slack.com/apps)

1. **Slash Commands > Create New Command**
   - Command: `/kado-ad`
   - Request URL: `https://internal-client-dashboard-for-ad-tracking-production.up.railway.app/slack/commands`
   - Short description: `Make a Meta video ad`
   - Usage hint: (leave empty)
2. **OAuth & Permissions > Bot Token Scopes**, add:
   - `commands`
   - `files:read` (to download the uploaded video)
   - `app_mentions:read`
   - Already there and still needed: `chat:write`, `users:read`, `users:read.email`
3. **Event Subscriptions > Subscribe to bot events**, add `app_mention`. The Request URL stays `https://internal-client-dashboard-for-ad-tracking-production.up.railway.app/slack/events`.
4. **Interactivity & Shortcuts:** already on with Request URL `https://internal-client-dashboard-for-ad-tracking-production.up.railway.app/slack/interactions`. Nothing new to add (no Options Load URL needed).
5. **Reinstall the app** to the workspace so the new scopes take effect.
6. Kado must be a member of each #gcg- channel (it is in the ones it made; otherwise `/invite @Kado`).

## Meta permissions

The client's Meta connection in Kado (Integrations > Facebook Ads) is used. Its token needs:

- `ads_management`: upload the video (`/act_<id>/advideos`), make the creative, ad set and ad.
- `ads_read`: list campaigns, ad sets and custom audiences for the form.
- `pages_show_list` and `pages_read_engagement`: find the client's Facebook page (or set the page in Kado's Creative settings).
- `instagram_basic`: find the client's Instagram account (optional; without it the ad runs on Facebook's page identity).

In the client's Business Manager the connected user needs: the ad account (manage campaigns), the Facebook page (create ads), the Instagram account, and the pixel. A new ad set also needs the pixel saved in Kado (Integrations > Facebook Conversions API, or Creative settings).
