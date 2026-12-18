import { createApp } from "./app.js";
import { config } from "./config.js";
import { adminSpa } from "./web/admin-spa.js";

const dev = process.env.NODE_ENV !== "production";
const { app, ai, calendar } = createApp({ adminUi: await adminSpa({ dev }) });
app.listen(config.port, (err) => {
  // Express passes listen errors here. Exit, or this process lives on without a port while an old one keeps serving.
  if (err) {
    console.error(`Can't listen on port ${config.port}: ${err.message}`);
    process.exit(1);
  }
  calendar.start();
  console.log(`AICMS listening on http://localhost:${config.port}/admin  (AI provider: ${ai.provider.name}, admin UI: ${dev ? "vite dev" : "built"})`);
  if (ai.provider.name === "mock") console.log("No ANTHROPIC_API_KEY or OPENAI_API_KEY found: using the offline mock AI. Set one (or AI_PROVIDER) to use a real model.");
  if (!calendar.mailConfigured) console.log("SMTP_URL is not set: publication calendars work, but no emails are sent until it is.");
  if (config.stripeSecretKey)
    console.log(`Billing is on (Stripe ${config.stripeSecretKey.startsWith("sk_live") ? "live" : "test"} mode): new sites start a free trial.${config.stripeWebhookSecret ? "" : " STRIPE_WEBHOOK_SECRET is not set, so payments won't activate plans."}`);
  if (config.secretIsEphemeral) console.log("APP_SECRET is not set: sessions' CSRF tokens and tenants' stored AI API keys won't survive a restart.");
});
