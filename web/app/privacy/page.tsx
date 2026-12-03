import type { Metadata } from "next";
import CloseButton from "../close-button";

export const metadata: Metadata = {
  title: "Privacy Policy · WhaleSonar",
  description:
    "How WhaleSonar handles data: what we collect, the cookies we use, and how to contact us.",
};

export default function PrivacyPage() {
  return (
    <main className="ws-legal">
      <CloseButton />
      <h1>Privacy Policy</h1>
      <p className="ws-legal-updated">Last updated: December 1, 2026</p>

      <h2>Data We Collect</h2>
      <p>
        WhaleSonar uses Vercel Web Analytics to collect anonymous, aggregated
        usage statistics such as page views and referrers. This analytics data
        is not linked to your identity and is not used for advertising. If you
        sign in with Google, we receive and store your basic profile
        information (name, email address, and profile image) to create and
        maintain your account session. We do not sell your personal data.
      </p>

      <h2>Cookies</h2>
      <p>
        When you sign in, the Service sets a single signed session cookie to
        keep you logged in. The cookie value is integrity-protected with an
        HMAC secret and expires after a set period. We do not use tracking or
        advertising cookies. You can clear this cookie at any time by signing
        out or clearing your browser&apos;s cookies, which will end your
        session.
      </p>

      <h2>Contact</h2>
      <p>
        If you have questions about this Privacy Policy or how your data is
        handled, contact the site operator at support@oddsbuddy.us.
      </p>
    </main>
  );
}
