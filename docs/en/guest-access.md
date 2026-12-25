# Guest access: sign-in, vouchers, payments and Facebook

**English** · [Nederlands](../nl/gasttoegang.md)

Under **Captive portals → Access & sign-in** you choose how guests get online. Switch on one or more ways; with more than one, guests see tabs on the portal.

| Way | What the guest does | What you get |
| --- | --- | --- |
| **Free with one tap** | Accepts the terms and taps *Connect*. | Device and time of the visit. |
| **Register with e-mail** | Fills in an e-mail address, and optionally name and phone number. | Contact details in **Guests** (CSV export). |
| **Voucher code** | Types a code you handed out. | Control over who gets online and for how long. |
| **Pay for access** | Chooses a package and pays with Mollie or Stripe. | The money, straight into your own account. |
| **Text message code** | Types a mobile number and the code from the text. | A confirmed phone number. See [SMS and social login](sms-social-login.md). |
| **Room number and surname** | Types the room number and surname. | Hotel guests online until departure. See [Hotel login](hotel-login.md). |
| **Ask for access** | Gives a name and waits while someone you chose approves or rejects by e-mail. | A say over every new device. See [Ask for access](#ask-for-access). |
| **Continue with Facebook** | Signs in with Facebook. | Name and e-mail address from Facebook. |
| **Continue with Google, Apple or Microsoft** | Signs in with that account. | Name and e-mail address. See [SMS and social login](sms-social-login.md). |

On the same page you set the terms (per language), whether accepting them is required, the default time online, data and speed limits, and the page guests go to afterwards.

## E-mail registration

- **Name** and **Phone number** can each be *not asked*, *optional* or *required*.
- **Ask permission for news and offers** adds a separate, unticked checkbox. Only guests who tick it have *opt-in* in the guest list; use only those for marketing.
- **Send a welcome e-mail** sends the *Welcome for guests* e-mail; you can change it under **Guest e-mails**.
- **Confirm e-mail address** checks that the address is real. The guest is online for a short time (10 minutes by default, 2 to 60) and gets the *Confirm e-mail address* e-mail. Access continues with your normal limits once they click **Confirm** on the page the link opens; without confirming, access ends when the short time is up. A device gets one short window per day: signing up again (with another address or after reconnecting) only gets what is left of it, so the time limit can't be dodged. A device that confirmed the same address in the last 30 days is not asked again. Confirmation mails are limited to 3 per guest page and 6 per device per hour, and only go out once the device is found on your network. The newsletter opt-in and the welcome e-mail only count after confirmation. In the guest list such guests show *Awaiting confirmation* until they confirm.

## Finding a guest by device (MAC address)

Spotted a device with abusive or excessive traffic in the UniFi dashboard? Copy its MAC address and paste it into the search field at the top of **Guests** (press `/` to jump there). The search covers every session ever stored, not just the latest ones, and matches:

- the device MAC in any notation (`AA:BB:CC:DD:EE:FF`, `aa-bb-cc-dd-ee-ff`, `aabb.ccdd.eeff`) or a part of at least 4 characters, such as the last half;
- the name, e-mail address and phone number the guest entered.

Narrow it down by status (online, awaiting confirmation, not completed, failed, expired) and arrival dates. The search is part of the page address, so you can bookmark or share a search. **Export CSV** downloads every match (customer admins only). Through the API: `GET /api/guests?q=…&status=…&from=…&to=…`.

> UniFi itself is not updated: the official UniFi Network API (which the portal uses, also through Site Manager) has no way to set a device's name or note. The search above is the way to go from a device to a guest.

## Ask for access

The guest asks to be let in, and people you choose decide by e-mail. Use it for a private network where you want to know every device.

**Setting it up**, under **Access & sign-in**:

1. Switch on **Ask for access**.
2. Under **Approvers**, enter one e-mail address per line (at most 20).
3. Choose whether to **Remember approved devices** (see below) and click **Save**.

The requests go out with the platform's outgoing mail, so [SMTP](smtp.md) must be set up. Until there is at least one approver and working mail, guests do not see *Ask for access*.

**What happens:**

1. The guest fills in a name, and optionally an e-mail address and a message, and taps *Ask for access*.
2. Every approver gets the e-mail *Access request (approvers)* with the name, message, network and device, and a personal link. You can change this e-mail under **Guest e-mails**.
3. The guest sees a waiting page that checks by itself every few seconds.
4. The approver opens the link and clicks **Approve** or **Reject**. Opening the link alone decides nothing, so mail scanners that follow links cannot approve a request. The first decision counts; the other approvers see who decided.
5. **Approved**: the device goes online for the default time online, with the limits of the portal. **Rejected**: the guest is told so.

A request that nobody decides within 24 hours expires, and the guest can ask again.

**Remember approved devices**

- **On** (default): an approved device is let in by itself on later visits, without asking again, until you revoke the approval.
- **Off**: the guest asks again on every visit.

**Managing requests**

The list **Access requests** on the same page shows every request with its status and who decided. The latest request of a device decides what happens to it.

| Button | Effect |
| --- | --- |
| **Approve** / **Reject** | Decides a waiting request, just like the link in the e-mail. |
| **Revoke** | Ends the remembered approval. The device keeps its current access until it ends, then has to ask again. |
| **Unblock** | Lifts a rejection, so the device can ask again. |

A rejected device sees no way to connect, whatever sign-in method it tries, until you unblock it.

**Good to know**

- Removing a guest in UniFi (for example in Hotspot Manager) ends its current access, but with *Remember approved devices* on, the portal lets the device straight back in on its next visit. To keep a device out, **Revoke** or **Reject** it here.
- For a hard block, independent of the portal, open the client in UniFi Network and choose **Block**. UniFi then refuses the device at the Wi-Fi level; undo it in UniFi too.
- Phones often use a different random device address (MAC) per Wi-Fi network, and some change it over time. A device with a new address counts as a new device and has to ask again.
- Whether the phone's sign-in window closes by itself after approval is up to the phone. The guest can close it once they see they are connected.

## Vouchers

Open **Captive portals → Vouchers** and click **Create vouchers**:

1. Choose how many codes, a batch name (for example *Reception October*), the time online per code and how many times a code may be used.
2. Optionally give the codes an expiry date and their own data and speed limits.
3. Click **Print** for a sheet with cut-out cards, ready to hand out.

Codes have 8 characters without look-alikes (no 0/O or 1/I). Guests may type them in lower case and with or without the dash. A code that is used up, revoked or expired is refused with a clear message.

## Paid access (Mollie or Stripe)

Guests pay you directly; the platform never holds the money. Under **Captive portals → Payments**:

1. **Provider settings**: choose Mollie or Stripe and paste your API key.
   - **Mollie**: Dashboard → Developers → API keys. Use a `test_` key first. The webhook address is set automatically.
   - **Stripe**: Developers → API keys (secret key `sk_…`). Then add a webhook in Stripe for the event `checkout.session.completed` (and optionally `checkout.session.expired`) with the address shown on the screen, and paste its signing secret (`whsec_…`).
2. Click **Test connection**.
3. **Packages**: create one or more packages, for example *Day pass, €4.95, 1 day*. A package can have its own data and speed limits.
4. Switch on **Pay for access** under **Access & sign-in**.

**Transactions** lists every payment with its status and the totals for this month.

### Time to pay

A guest who wants to pay is not online yet, so the payment page and the banking app cannot load. That is why the guest first gets a short, slow internet access (2 Mbit/s) to complete the payment:

1. The guest chooses a package and taps *Pay*.
2. The guest gets the set number of minutes of internet to pay.
3. As soon as the payment is confirmed, the guest gets the full package.

You set this time yourself under **Payments → Provider settings → Time to pay** (0 to 30 minutes, default 10). Ten minutes is long enough for iDEAL and banking apps and short enough to prevent abuse. If the guest does not pay, access simply ends.

With the time set to **0**, guests can only reach the hosts you allow in UniFi pre-authorization (see below), which often fails with banking apps. We recommend keeping a few minutes.

## Facebook login

Guests sign in with their Facebook account. You use your **own** Facebook app, so the Facebook screen shows your company name.

1. Go to [developers.facebook.com](https://developers.facebook.com), create an app of the type *Consumer* (or *Authenticate and request data from users*) and add the product **Facebook Login**.
2. Under **Facebook Login → Settings → Valid OAuth Redirect URIs**, paste the address shown under **Access & sign-in → Facebook login**. It uses your own portal hostname once that is active, so add your hostname first.
3. Copy the **App ID** and **App secret** from **App settings → Basic**, paste them on the platform and click **Test**.
4. Put the Facebook app *Live* (Facebook asks for a privacy policy link; use your website).

Like paying, logging in with Facebook needs internet before the guest is connected. **Time to log in** (0 to 15 minutes, default 5) gives the guest slow internet to sign in. The guest only gets full access after Facebook confirms the login.

Note: some phones open the portal in a small "captive portal" window. Facebook login works there in most cases; if a guest gets stuck, they can open the portal in the normal browser.

## UniFi pre-authorization

Hosts in the pre-authorization list of your Hotspot are reachable before a guest is connected. Besides the platform IP and your portal hostname (see [Connecting a UniFi console](unifi-setup.md)) you can add:

| For | Hosts |
| --- | --- |
| Mollie | `mollie.com`, `*.mollie.com`, `*.mollie.nl`, `ideal.nl`, `*.ideal.nl` |
| Stripe | `stripe.com`, `*.stripe.com`, `*.stripe.network`, `stripecdn.com`, `*.stripecdn.com` |
| Facebook | `facebook.com`, `*.facebook.com`, `*.fbcdn.net`, `*.facebook.net` |
| Google | `accounts.google.com`, `*.gstatic.com`, `oauth2.googleapis.com`, `fonts.googleapis.com`, `accounts.youtube.com` |
| Apple | `appleid.apple.com`, `idmsa.apple.com`, `*.apple.com`, `*.cdn-apple.com` |
| Microsoft | `login.microsoftonline.com`, `login.live.com`, `account.live.com`, `*.msauth.net`, `*.msftauth.net` |

This is optional when *time to pay* and *time to log in* are switched on.

Designed by [RHIS](https://rhis.nl).
