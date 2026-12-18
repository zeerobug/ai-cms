import { useState } from "react";
import { Link, useLoaderData, useSearchParams, type LoaderFunctionArgs } from "react-router";
import type { BillingData, BillingInterval, BillingPlan, PlanId } from "../../../src/web/admin-types";
import { api, load } from "../api";
import { useAction } from "../ui";

export const loader = ({ request }: LoaderFunctionArgs) => load<BillingData>("/billing", request);

const euros = (cents: number) => `€${(cents / 100).toLocaleString("en", { maximumFractionDigits: 0 })}`;
const date = (sql: string | null) => (sql ? new Date(sql.replace(" ", "T") + "Z").toLocaleDateString() : "");
const limit = (n: number, unit: string) => (n === 0 ? `Unlimited ${unit}` : `${n} ${unit}`);

const STATUS_LABELS: Record<string, string> = {
  trial: "Free trial",
  expired: "Trial ended",
  none: "No plan yet",
  active: "Active",
  trialing: "Active",
  past_due: "Payment failed",
  canceled: "Cancelled",
  unpaid: "Unpaid",
  incomplete: "Waiting for payment",
  incomplete_expired: "Payment not completed",
  paused: "Paused",
};

export function Component() {
  const b = useLoaderData() as BillingData;
  const [params] = useSearchParams();
  const [interval, setPeriod] = useState<BillingInterval>(b.account?.interval ?? "month");
  const [busy, run] = useAction();
  const go = (path: string, body: unknown) =>
    run(async () => {
      const { url } = await api<{ url: string }>(path, { body });
      window.location.assign(url);
    });

  if (!b.enabled || !b.account)
    return (
      <>
        <h1>Billing</h1>
        <div className="panel muted">Billing isn't used for your account on this server, so your sites have no plan limits.</div>
      </>
    );

  const a = b.account;
  const current = b.plans.find((p) => p.id === a.plan)!;
  return (
    <>
      <h1>Billing</h1>
      {params.get("checkout") === "success" && !a.subscribed && (
        <div className="flash">Thanks! Stripe is confirming your payment; refresh this page in a few seconds.</div>
      )}
      {b.notice && <div className={`flash ${a.active ? "" : "warn"}`}>{b.notice}</div>}

      <div className="panel">
        <h2>Your plan</h2>
        <p>
          <strong>{current.name}</strong> · {STATUS_LABELS[a.status] ?? a.status}
          {a.trial && a.trialEndsAt && <> · ends {date(a.trialEndsAt)}</>}
          {a.subscribed && a.interval && <> · {euros(current.price[a.interval])} per {a.interval}, excl. VAT</>}
        </p>
        {a.subscribed && a.cancelAt && <p className="warn flash">Cancelled: your plan stays active until {date(a.cancelAt)}.</p>}
        {a.subscribed && !a.cancelAt && a.periodEnd && <p className="muted">Renews on {date(a.periodEnd)}.</p>}
        <p className="muted">
          This month across your sites: {b.usage.articles} AI article{b.usage.articles === 1 ? "" : "s"}
          {current.limits.articles ? ` of ${a.trial ? `${b.trial.articles} (trial)` : current.limits.articles}` : ""}, {b.usage.images} AI image{b.usage.images === 1 ? "" : "s"}
          {current.limits.images ? ` of ${current.limits.images}` : ""}, {b.usage.seo} SEO job{b.usage.seo === 1 ? "" : "s"}
          {current.limits.seo ? ` of ${current.limits.seo}` : ""}.
        </p>
        <p className="muted">
          Sites on this plan ({b.sites.length}{current.limits.sites ? ` of ${current.limits.sites}` : ""}):{" "}
          {b.sites.length ? b.sites.map((s, i) => <span key={s.slug}>{i > 0 && ", "}<Link to={`/${s.slug}`}>{s.name}</Link></span>) : "none yet"}
        </p>
        {a.hasCustomer && (
          <div className="actions">
            <button className="sec" disabled={busy} onClick={() => go("/billing/portal", {})}>Manage billing</button>
            <span className="muted">Card, invoices, plan changes and cancelling, on Stripe.</span>
          </div>
        )}
      </div>

      {!a.subscribed && (
        <>
          <h2>Choose a plan</h2>
          <div className="actions mb-3">
            <button className={interval === "month" ? "" : "sec"} onClick={() => setPeriod("month")}>Monthly</button>
            <button className={interval === "year" ? "" : "sec"} onClick={() => setPeriod("year")}>Yearly (2 months free)</button>
          </div>
          <div className="themes">
            {b.plans.map((p) => (
              <PlanCard key={p.id} plan={p} interval={interval} busy={busy} onChoose={(id) => go("/billing/checkout", { plan: id, interval })} />
            ))}
          </div>
          <p className="muted">Prices exclude VAT. Payment is handled by Stripe; you can cancel any time.</p>
        </>
      )}
    </>
  );
}

function PlanCard({ plan, interval, busy, onChoose }: { plan: BillingPlan; interval: BillingInterval; busy: boolean; onChoose: (id: PlanId) => void }) {
  const l = plan.limits;
  const yes = (on: boolean, text: string) => <li className={on ? "" : "muted line-through"}>{text}</li>;
  return (
    <div className="panel">
      <h2>{plan.name}</h2>
      <p className="text-2xl font-semibold">
        {euros(plan.price[interval])}
        <span className="muted"> / {interval}</span>
      </p>
      <ul className="my-3 list-disc pl-5 text-sm">
        <li>{limit(l.sites, l.sites === 1 ? "site" : "sites")}</li>
        <li>{limit(l.members, "team members")} per site</li>
        <li>{limit(l.articles, "AI articles")} a month</li>
        <li>{limit(l.images, "AI images")} a month</li>
        <li>{limit(l.seo, "AI SEO jobs")} a month</li>
        <li>Social: {l.networks.map((n) => ({ linkedin: "LinkedIn", x: "X", facebook: "Facebook" })[n]).join(", ")}</li>
        {yes(l.recurring, "Recurring calendar prompts")}
        {yes(l.netlify, "Static hosting on Netlify")}
        {yes(l.api, "REST API")}
        {yes(l.ownKey, "Use your own AI key")}
      </ul>
      <button disabled={busy} onClick={() => onChoose(plan.id)}>Choose {plan.name}</button>
    </div>
  );
}
