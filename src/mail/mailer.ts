import nodemailer from "nodemailer";

export interface MailMessage {
  to: string;
  subject: string;
  text: string;
}

/** Sends one plain-text email; throws when the server doesn't accept it. */
export type Mailer = (msg: MailMessage) => Promise<void>;

/**
 * @param url e.g. smtps://user:password@smtp.example.com:465 (percent-encode "@" etc. in the user and password)
 * @param from sender address ('' = the SMTP user name)
 */
export function smtpMailer(url: string, from: string): Mailer {
  // Timeouts keep a dead SMTP server from stalling the scheduler.
  const parsed = new URL(url);
  for (const [key, ms] of [["connectionTimeout", 15_000], ["greetingTimeout", 15_000], ["socketTimeout", 30_000]] as const)
    if (!parsed.searchParams.has(key)) parsed.searchParams.set(key, String(ms));
  const transport = nodemailer.createTransport(parsed.toString());
  return async (msg) => {
    await transport.sendMail({ from: from || decodeURIComponent(parsed.username), to: msg.to, subject: msg.subject, text: msg.text });
  };
}
