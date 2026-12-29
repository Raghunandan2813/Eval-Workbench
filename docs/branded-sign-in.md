# Eval Workbench domain and sign-in

The public site is [www.evalworkbench.com](https://www.evalworkbench.com/). Keep the original hosting alias attached to this project so old bookmarks can redirect. The app redirects the alias and the apex domain to the same public host. Keep staging credentials separate.

## Prepare the dashboards

1. In **Authentication → URL Configuration**, set Site URL to `https://www.evalworkbench.com`. Add the following return addresses to the approved list, preserving existing entries during the transition.

   - `https://www.evalworkbench.com/auth/callback?flow=google`
   - `https://www.evalworkbench.com/auth/callback?flow=signup`
   - `https://www.evalworkbench.com/auth/callback?flow=recovery`

2. Open the existing **Web application** in [Google Auth Platform → Clients](https://console.cloud.google.com/auth/clients). Add `https://www.evalworkbench.com/auth/google/callback` to its authorized redirect URIs. Keep the old provider callback while previous deployments or active sessions still use it. Keep the Google provider enabled in Auth with nonce checks enabled. Use the same client ID in both places.
3. Under [Branding](https://console.cloud.google.com/auth/branding), use **Eval Workbench**, authorized domain `evalworkbench.com`, homepage `https://www.evalworkbench.com/` and privacy policy `https://www.evalworkbench.com/privacy`. Check support contact, domain ownership and verification status. Google controls the displayed name and may require brand verification.
4. In the web project's **Production** environment, set `SITE_URL=https://www.evalworkbench.com`. Set `SUPPORT_EMAIL` to a mailbox that receives requests. Set `GOOGLE_CLIENT_ID` and `GOOGLE_CLIENT_SECRET` from the existing Google web client. Keep secrets in the hosting dashboard. The Gemini key is unrelated. Deploy the updated application with those settings.

When configured, Google returns a code directly to Eval Workbench. The server exchanges it and uses [ID token sign-in](https://supabase.com/docs/guides/auth/social-sign-in/auth-google) so existing accounts and workspace IDs stay with the same Auth project. If the web credentials are missing, the original provider redirect remains available. Keep the old flow enabled for any local installation that needs it.

## Configure account emails after deploying

1. Verify a sending domain with an SMTP provider. For example, [Resend's GoDaddy instructions](https://resend.com/docs/guides/dns/godaddy) show where to put the DNS values generated for your account. Keep the site A and www CNAME records as they are. Keep existing mailbox MX and DMARC records. Disable click tracking and URL rewriting for account messages.
2. In **Authentication → Email → SMTP Settings**, use the verified sender **Eval Workbench** `<no-reply@evalworkbench.com>`. For [Resend SMTP](https://resend.com/docs/send-with-supabase-smtp), use `smtp.resend.com`, port `465`, username `resend` and a sending-only key scoped to this domain as the password. A sender does not create an inbox.
3. Open the deployed `/auth/email?type=signup` and `/auth/email?type=recovery` pages. A direct visit without the email token should report an incomplete link. Save a private backup of the existing templates and subjects.
4. In **Authentication → Email → Templates**, paste each complete HTML file into the indicated template and set its subject.

   | Template | Subject | Body |
   | --- | --- | --- |
   | Confirm signup | Confirm your email for Eval Workbench | [signup.html](../deploy/email/signup.html) |
   | Reset password | Reset your Eval Workbench password | [recovery.html](../deploy/email/recovery.html) |

The hash in the fragment stays out of the initial HTTP request. Opening a link does not consume it. The button posts it to the app, which verifies the purpose. Confirmation leads to password sign-in. Recovery only grants a short-lived password change session. Preserve the original callback route for outstanding links.

## Check before announcing

- Open an old bookmark and confirm its path and query survive on the public host. Check the homepage social preview image.
- In a private window check Google sign-in, cancellation, and return to an existing account. Confirm that the same datasets are present.
- With a test address you control, check the sender, subject, domain, confirmation, password reset and rejection of a reused link. Never share links or codes with anyone else.
- If the application is rolled back to a version without `/auth/email`, first restore the previous email templates. To revert direct Google sign-in, remove its two web credentials from the next deployment while keeping the provider's configuration and approved callbacks intact.
