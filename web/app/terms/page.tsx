import type { Metadata } from "next";
import CloseButton from "../close-button";

export const metadata: Metadata = {
  title: "Terms of Service · WhaleSonar",
  description:
    "Terms governing your use of WhaleSonar, a read-only whale-trade radar for Kalshi prediction markets.",
};

export default function TermsPage() {
  return (
    <main className="ws-legal">
      <CloseButton />
      <h1>Terms of Service</h1>
      <p className="ws-legal-updated">Last updated: December 1, 2026</p>

      <h2>Acceptance of Use</h2>
      <p>
        By accessing or using WhaleSonar (the &quot;Service&quot;), you agree to
        these Terms of Service. If you do not agree, do not use the Service.
        WhaleSonar is a read-only observational tool that surfaces timing and
        size of whale trades on Kalshi prediction markets. We may update these
        terms from time to time; continued use of the Service after an update
        constitutes acceptance of the revised terms.
      </p>

      <h2>No Financial Advice</h2>
      <p>
        Nothing on this Service is financial, investment, legal, or tax advice.
        All data, charts, and metrics are provided for informational and
        observational purposes only. Whale trade activity on prediction markets
        does not predict future outcomes, and you should not make trading or
        investment decisions based on anything displayed here. Consult a
        qualified professional before making any financial decision.
      </p>

      <h2>Data Accuracy and Uptime</h2>
      <p>
        The Service aggregates market and trade data from third-party sources.
        We do not guarantee that any data is complete, accurate, timely, or
        available at any given moment. The Service may be interrupted,
        suspended, or discontinued at any time without notice, and historical
        or live figures may be delayed, revised, or removed. You use the
        Service at your own risk and should independently verify any data
        before relying on it.
      </p>

      <h2>Limitation of Liability</h2>
      <p>
        To the maximum extent permitted by law, WhaleSonar and its operators
        shall not be liable for any direct, indirect, incidental, special,
        consequential, or exemplary damages, including but not limited to
        damages for loss of profits, data, or goodwill, arising out of or in
        connection with your use of, or inability to use, the Service or any
        information provided through it. The Service is provided &quot;as
        is&quot; and &quot;as available&quot; without warranties of any kind,
        express or implied.
      </p>
    </main>
  );
}
