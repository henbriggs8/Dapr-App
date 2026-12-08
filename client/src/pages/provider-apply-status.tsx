import { useQuery } from "@tanstack/react-query";
import { Redirect } from "wouter";
import { apiRequest } from "@/lib/queryClient";
import { useAuth } from "@/hooks/use-auth";
import { marketingHome } from "@/components/pro-website-frame";
const STATUS_CONFIG: Record<string, { heading: string; body: string }> = {
  draft: {

    heading: "Your application is incomplete",
    body: "You have an unfinished application. Continue where you left off.",
  },
  submitted: {

    heading: "Application received",
    body: "We've received your application to become a Dapr Pro. Our team will review your information and contact you about verification and next steps.",
  },
  under_review: {

    heading: "We're reviewing your application",
    body: "Our team is looking over your information. We'll be in touch soon.",
  },
  verification_requested: {

    heading: "Verification needed",
    body: "We need a bit more information to verify your application. Our team will contact you with details.",
  },
  verification_submitted: {

    heading: "Verification submitted",
    body: "We're reviewing your verification documents. We'll be in touch shortly.",
  },
  approved_needs_setup: {

    heading: "You're approved — finish setting up your Dapr Pro account",
    body: "Congratulations! Download the Dapr Pro app to complete your account setup and start accepting jobs.",
  },
  rejected: {

    heading: "Application not approved",
    body: "Thank you for applying. Unfortunately your application wasn't approved at this time. If you have questions, contact us at support@autodapr.com.",
  },
  active_provider: {

    heading: "You're ready to earn with Dapr",
    body: "Your Dapr Pro account is active. Open the Dapr Pro app to go online and start accepting jobs.",
  },
  withdrawn: {

    heading: "Application withdrawn",
    body: "Your application has been withdrawn. You're welcome to apply again in the future.",
  },
};

export default function ProviderApplyStatus() {
  const { user, isLoading: authLoading } = useAuth();

  const { data: app, isLoading, isError, refetch } = useQuery({
    queryKey: ["/api/provider-applications/me"],
    queryFn: async () => {
      const res = await apiRequest("GET", "/api/provider-applications/me");
      return res.json();
    },
    enabled: !!user,
    retry: false,
  });

  if (authLoading || (user && isLoading)) {
    return <p className="pw-state" role="status">Loading your application status…</p>;
  }

  if (!user) {
    return <section className="pw-message">
      <h1>Sign in to view your application</h1>
      <p>Use the account you applied with to check your status.</p>
      <a className="pw-primary" href="/auth?redirect=/providers/apply/status">Sign in</a>
    </section>;
  }

  if (isError) {
    return <section className="pw-message">
      <h1>We couldn’t load your application status.</h1>
      <button className="pw-primary" onClick={() => refetch()}>Try again</button>
    </section>;
  }

  if (!app?.exists) {
    return <section className="pw-message">
      <h1>No application found</h1>
      <p>You can start a Pro application with this account.</p>
      <a className="pw-primary" href="/providers/apply">Start application</a>
    </section>;
  }

  if (app.applicationStatus === "draft") return <Redirect to="/providers/apply" replace />;

  const status = STATUS_CONFIG[app.applicationStatus] || STATUS_CONFIG.submitted;
  return <section className="pw-message">
    <h1>{status.heading}</h1>
    <p>{status.body}</p>
    <dl className="pw-details">
      <div><dt>Application reference</dt><dd>#{app.id}</dd></div>
      {app.city && <div><dt>City</dt><dd>{app.city}</dd></div>}
      {app.submittedAt && <div><dt>Submitted</dt><dd>
        {new Date(app.submittedAt).toLocaleDateString(undefined, { month: "short", day: "numeric", year: "numeric" })}
      </dd></div>}
    </dl>
    <div className="pw-actions">
      <a className="pw-text-link" href={marketingHome}>Back to Dapr</a>
      <a className="pw-text-link" href="mailto:support@autodapr.com">Email support</a>
    </div>
  </section>;
}
