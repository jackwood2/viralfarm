# Setting up "Sign in with Google" for Supabase

For Yesh to follow when ready. About ten minutes, free. Nothing here is needed for email and
password sign-in, which works without it.

Written 2026-12-05 from memory of both consoles, not from their pages as they are today: the
steps are right in substance, but a menu or button may be named a little differently. Where a
label does not match, look for the nearest one; if stuck, paste what the page shows.

**You need:** a Google account, and the Supabase project already created for this product.

**Never paste the client secret into a chat or commit it.** It goes into Supabase's dashboard only.

---

## Part 1. Find your Supabase callback address

1. Open the Supabase project.
2. Go to **Authentication**, then **Sign In / Providers** (older label: **Providers**).
3. Click **Google** in the list. Do not switch it on yet.
4. Copy the address shown as **Callback URL (for OAuth)**. It has this form:

   ```
   https://<your-project>.supabase.co/auth/v1/callback
   ```

   Keep this tab open. You will paste two values here in Part 4.

## Part 2. Create a Google Cloud project

1. Go to <https://console.cloud.google.com/> and sign in.
2. At the top, open the project picker and choose **New project**.
3. Name it (for example `viralfarm`) and click **Create**. Make sure it is the selected project
   afterwards.

## Part 3. Tell Google about the app, and create the client

Google asks who the app is before it issues the two values.

**3a. The consent screen** (what a customer sees when Google asks "allow this app?")

1. In the left menu: **APIs & Services**, then **OAuth consent screen**. (Google is moving this
   to a section called **Google Auth Platform**, with pages named **Branding**, **Audience**
   and **Clients**. Either leads to the same settings.)
2. App name: the product's name. Support email: yours.
3. Audience / user type: **External**.
4. Developer contact email: yours. Save.
5. Scopes: the three basic ones are enough: `openid`, `.../auth/userinfo.email`,
   `.../auth/userinfo.profile`. They need no review by Google.

**3b. Who may sign in while testing**

A new app starts in **Testing**. In that state only Google accounts you list can sign in.

- Under **Audience** (or **Test users**), add your own Google address and anyone else who
  will try the product.
- When real customers should be able to sign in, click **Publish app** on the same page. With
  only the three basic scopes, Google does not ask for a review.

**3c. The client**

1. **APIs & Services**, then **Credentials** (or **Google Auth Platform**, then **Clients**).
2. **Create credentials**, then **OAuth client ID**.
3. Application type: **Web application**. Name: anything.
4. **Authorized JavaScript origins**: add the address the web app is served from. While it
   only runs on the development machine that is `http://localhost:3000` (ask which port if
   unsure). Add the real address later, when the product has one.
5. **Authorized redirect URIs**: add the **callback address from Part 1**, exactly as copied.
   This is the one that must be exactly right.
6. Click **Create**. Google shows a **Client ID** and a **Client secret**. Leave the window
   open, or download them.

## Part 4. Give the two values to Supabase

1. Back in the Supabase tab from Part 1 (**Authentication**, **Sign In / Providers**,
   **Google**).
2. Switch **Enable Sign in with Google** on.
3. Paste the **Client ID** and the **Client secret**.
4. **Save**.

## Part 5. Tell Supabase where to send people back

1. In Supabase: **Authentication**, then **URL Configuration**.
2. **Site URL**: the address the web app is served from (the same as in step 3c.4).
3. **Redirect URLs**: add that address too, and later the real one.

## Part 6. Say it is done

Tell the Orchestrator session that Google sign-in is set up. Nothing needs to go into `.env`:
both values live in Supabase. The web app's Google button then works without a code change,
because it was built to use Supabase's sign-in service for both methods.

---

## If it does not work

| What you see | Usual cause |
|---|---|
| Google says `redirect_uri_mismatch` | The redirect address in step 3c.5 is not exactly the callback address from Part 1 |
| Google says access is blocked, or the app is not verified for this account | The app is still in Testing and this Google account is not in the test users (3b) |
| After choosing an account you land on an error page of ours, or on the wrong address | The Site URL or Redirect URLs in Part 5 do not include the address the web app runs on |
| The Google button does nothing | Google is not switched on in Supabase (Part 4), or the values were not saved |

## When the product gets a real address

Add the real address in three places, keeping the development one: Google's **Authorized
JavaScript origins** (3c.4), Supabase's **Site URL** and **Redirect URLs** (Part 5). The
callback address from Part 1 does not change.
